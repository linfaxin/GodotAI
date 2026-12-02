import { playtestBytes, playtestJSON, type PlaytestFrame } from './game.js';

export interface PlaytestRecordingResult {
  reason: string;
  acceptedThrough: number;
  committedThrough: number;
  firstMissing: number | null;
  error?: string;
}

export interface PlaytestWriteReceipt {
  /** Last step acknowledged from this request. */
  through: number;
  /** Durable tail when a matching retry found the path had advanced. */
  committedThrough?: number;
}

/** The caller did not receive a response establishing whether the write committed. */
export class PlaytestWriteUnconfirmedError extends Error {
  override name = 'PlaytestWriteUnconfirmedError';
}

export interface PlaytestFrameWriter {
  append(path: string, frames: readonly PlaytestFrame[]): Promise<PlaytestWriteReceipt>;
  finish(path: string, state: string): Promise<void>;
  appendInitial?(path: string, cut: number, frame: PlaytestFrame): Promise<PlaytestWriteReceipt>;
  /** Confirm matching durable data. Return null only when the bound transaction did not commit. */
  confirmInitial?(path: string, cut: number, frame: PlaytestFrame): Promise<PlaytestWriteReceipt | null>;
  confirmAppend?(path: string, frames: readonly PlaytestFrame[]): Promise<PlaytestWriteReceipt | null>;
}

export interface PlaytestRecordingOptions {
  /** Do not create or finalize a path until its first frame is committed. */
  initial?: 'first-frame';
}

export class PlaytestRecording {
  private queue: { step: number; json: string; bytes: number }[] = [];
  private bytes = 0;
  private queuedAt = 0;
  private active = 0;
  private acceptedThrough: number;
  private committedThrough: number;
  private terminal?: Pick<PlaytestRecordingResult, 'reason' | 'firstMissing' | 'error'>;
  private settle!: (result: PlaytestRecordingResult) => void;
  private finalizing = false;
  private readonly firstFrameOnly: boolean;
  readonly result = new Promise<PlaytestRecordingResult>(resolve => { this.settle = resolve; });
  private readonly clock: ReturnType<typeof setInterval>;

  constructor(private readonly writer: PlaytestFrameWriter, private readonly path: string, private readonly cut = 0,
    private readonly stopSource?: () => void, options: PlaytestRecordingOptions = {}) {
    this.firstFrameOnly = options.initial === 'first-frame';
    if (this.firstFrameOnly && (!writer.appendInitial || !writer.confirmInitial))
      throw Error('First-frame recording requires an initial writer and readback');
    this.acceptedThrough = this.committedThrough = cut;
    this.clock = setInterval(() => this.flush(), 20);
  }

  get receivedThrough() { return this.acceptedThrough; }

  frame(frame: PlaytestFrame) {
    if (this.terminal) return;
    if (frame.step !== this.acceptedThrough + 1) { this.end('sequence-gap'); return; }
    let json: string;
    try { json = playtestJSON(frame); }
    catch { this.end('invalid-frame'); return; }
    const bytes = playtestBytes(json);
    if (this.queue.length + this.active >= 96 || this.bytes + bytes > 512 * 1024) {
      this.end('queue-capacity');
      return;
    }
    if (!this.queue.length) this.queuedAt = performance.now();
    this.queue.push({ step: frame.step, json, bytes });
    this.bytes += bytes;
    this.acceptedThrough = frame.step;
    this.flush();
  }

  end(reason = 'complete'): Promise<PlaytestRecordingResult> {
    if (!this.terminal) {
      this.terminal = { reason, firstMissing: reason === 'complete' ? null : this.acceptedThrough + 1 };
      try { this.stopSource?.(); } catch { /* The durable queue still needs to drain. */ }
    }
    this.flush();
    return this.result;
  }

  private flush() {
    if (this.active || this.finalizing) return;
    if (!this.queue.length) {
      if (this.terminal) void this.complete();
      return;
    }
    const initial = this.firstFrameOnly && this.committedThrough === this.cut;
    if (!initial && !this.terminal && this.queue.length < 8 && performance.now() - this.queuedAt < 50) return;
    const batch = this.queue.splice(0, initial ? 1 : 8);
    this.active = batch.length;
    void this.write(batch, initial);
  }

  private async write(batch: typeof this.queue, initial: boolean) {
    const through = batch.at(-1)!.step;
    // Keep the admitted JSON so readback and retry cannot observe a mutated frame.
    const frames = () => batch.map(item => JSON.parse(item.json) as PlaytestFrame);
    const append = initial
      ? () => this.writer.appendInitial!(this.path, this.cut, frames()[0])
      : () => this.writer.append(this.path, frames());
    const confirm = initial
      ? () => this.writer.confirmInitial!(this.path, this.cut, frames()[0])
      : this.writer.confirmAppend && (() => this.writer.confirmAppend!(this.path, frames()));
    try {
      this.committedThrough = await this.commit(through, append, confirm);
      if (this.committedThrough > through)
        this.failWrite('write-conflict', Error('The durable playtest path advanced past the captured batch'));
    } catch (error) {
      this.failWrite(error instanceof PlaytestWriteUnconfirmedError ? 'write-unconfirmed' : 'write-failed', error);
    } finally {
      this.bytes -= batch.reduce((sum, item) => sum + item.bytes, 0);
      this.active = 0;
      this.flush();
    }
  }

  private failWrite(reason: string, error: unknown) {
    this.end(reason);
    this.terminal = { reason, firstMissing: this.committedThrough + 1, error: String(error) };
    for (const item of this.queue) this.bytes -= item.bytes;
    this.queue.length = 0;
  }

  private async commit(through: number, append: () => Promise<PlaytestWriteReceipt>,
    confirm?: () => Promise<PlaytestWriteReceipt | null>) {
    const durableTail = (receipt: PlaytestWriteReceipt) => {
      const tail = receipt?.committedThrough ?? receipt?.through;
      if (receipt?.through !== through || !Number.isSafeInteger(tail) || tail < through)
        throw new PlaytestWriteUnconfirmedError('Unexpected playtest commit acknowledgement');
      return tail;
    };
    try { return durableTail(await append()); }
    catch (error) {
      if (!confirm || !(error instanceof PlaytestWriteUnconfirmedError)) throw error;
    }
    const recorded = await confirm();
    if (recorded !== null) return durableTail(recorded);

    try { return durableTail(await append()); }
    catch (error) {
      if (!(error instanceof PlaytestWriteUnconfirmedError)) throw error;
      const recorded = await confirm();
      if (recorded !== null) return durableTail(recorded);
      throw Error('The retried playtest write did not commit', { cause: error });
    }
  }

  private async complete() {
    this.finalizing = true;
    clearInterval(this.clock);
    const terminal = this.terminal!;
    try {
      const emptyInitial = this.firstFrameOnly && this.committedThrough === this.cut;
      const writeFailed = ['write-failed', 'write-unconfirmed', 'write-conflict'].includes(terminal.reason);
      if (!emptyInitial && !writeFailed) await this.writer.finish(this.path, terminal.reason);
    } catch (error) {
      this.settle({ ...terminal, reason: 'finalize-failed', error: String(error),
        acceptedThrough: this.acceptedThrough, committedThrough: this.committedThrough });
      return;
    }
    this.settle({ ...terminal, acceptedThrough: this.acceptedThrough, committedThrough: this.committedThrough });
  }
}
