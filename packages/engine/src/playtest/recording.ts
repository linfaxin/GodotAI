import { playtestBytes, playtestJSON, type PlaytestFrame } from './game.js';
import { MAX_PLAYTEST_APPEND_FRAMES, PlaytestHeadChangedError } from './archive.js';

export interface PlaytestRecordingResult {
  reason: string;
  acceptedThrough: number;
  committedThrough: number;
  firstMissing: number | null;
  error?: string;
  sourceReason?: string;
  finalizationError?: string;
}

/** The caller did not receive a response establishing whether the write committed. */
export class PlaytestWriteUnconfirmedError extends Error {
  override name = 'PlaytestWriteUnconfirmedError';
}

export interface PlaytestFrameWriter {
  append(path: string, frames: readonly PlaytestFrame[]): Promise<{ through: number }>;
  finish(path: string, state: string, through: number): Promise<void | { state: string; through: number }>;
  /** After an uncertain first write, only look up the receipt. Never repeat the timeline edit. */
  appendInitial?(path: string, cut: number, frame: PlaytestFrame, receiptOnly: boolean): Promise<{ through: number }>;
  /** Reopen the same archive so a write with an unknown outcome can be retried once. */
  reopen?(): Promise<void>;
}

export class PlaytestRecording {
  private queue: { step: number; json: string; bytes: number }[] = [];
  private bytes = 0;
  private queuedAt = 0;
  private active = 0;
  private acceptedThrough: number;
  private committedThrough: number;
  private readonly writeWaiters = new Set<{ through: number; resolve: (confirmed: boolean) => void }>();
  private terminal?: Omit<PlaytestRecordingResult, 'acceptedThrough' | 'committedThrough'>;
  private settle!: (result: PlaytestRecordingResult) => void;
  private finalizing = false;
  readonly result = new Promise<PlaytestRecordingResult>(resolve => { this.settle = resolve; });
  private readonly clock: ReturnType<typeof setInterval>;

  constructor(private readonly writer: PlaytestFrameWriter, private readonly path: string, private readonly cut = 0,
    private readonly stopSource?: () => void) {
    this.acceptedThrough = this.committedThrough = cut;
    this.clock = setInterval(() => this.flush(), 20);
  }

  get receivedThrough() { return this.acceptedThrough; }
  get writtenThrough() { return this.committedThrough; }
  get stopping() { return this.terminal !== undefined; }

  /** Confirm a prefix of the open recording without finalizing its timeline. */
  waitForCommit(through: number): Promise<boolean> {
    if (this.terminal || !Number.isSafeInteger(through) || through < this.cut || through > this.acceptedThrough)
      return Promise.resolve(false);
    if (through <= this.committedThrough) return Promise.resolve(true);
    return new Promise(resolve => {
      this.writeWaiters.add({ through, resolve });
      this.flush();
    });
  }

  frame(frame: PlaytestFrame) {
    if (this.terminal) return;
    if (frame.step !== this.acceptedThrough + 1) { this.end('sequence-gap'); return; }
    let json: string;
    try { json = playtestJSON(frame); }
    catch (error) { this.end('invalid-frame', String(error)); return; }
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

  end(reason = 'complete', error?: string): Promise<PlaytestRecordingResult> {
    if (!this.terminal) {
      this.terminal = { reason, firstMissing: reason === 'complete' ? null : this.acceptedThrough + 1,
        ...(error === undefined ? {} : { error }) };
      for (const waiter of this.writeWaiters) waiter.resolve(false);
      this.writeWaiters.clear();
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
    const initial = !!this.writer.appendInitial && this.committedThrough === this.cut;
    if (!initial && !this.terminal && !this.writeWaiters.size && this.queue.length < 8 && performance.now() - this.queuedAt < 50) return;
    // Keep the normal flush threshold and amortize commits when a delayed write leaves a backlog.
    const batch = this.queue.splice(0, initial ? 1 : MAX_PLAYTEST_APPEND_FRAMES);
    this.active = batch.length;
    void this.write(batch, initial);
  }

  private async write(batch: typeof this.queue, initial: boolean) {
    const through = batch.at(-1)!.step;
    // A retry sends the same admitted frames even if the first writer held on to them.
    const frames = () => batch.map(item => JSON.parse(item.json) as PlaytestFrame);
    try {
      const receipt = await this.commit(async retry => {
        const receipt = initial
          ? await this.writer.appendInitial!(this.path, this.cut, frames()[0], retry)
          : await this.writer.append(this.path, frames());
        if (!Number.isSafeInteger(receipt?.through) || receipt.through < through)
          throw new PlaytestWriteUnconfirmedError('Unexpected playtest commit acknowledgement');
        return receipt;
      });
      this.committedThrough = receipt.through;
      if (receipt.through > through) throw Error('The durable playtest path advanced past the captured batch');
      for (const waiter of this.writeWaiters) {
        if (waiter.through > through) continue;
        this.writeWaiters.delete(waiter);
        waiter.resolve(true);
      }
    } catch (error) {
      const reason = this.committedThrough > through || writeConflict(error) ? 'write-conflict'
        : error instanceof PlaytestWriteUnconfirmedError ? 'write-unconfirmed' : 'write-failed';
      this.failWrite(reason, error);
    } finally {
      this.bytes -= batch.reduce((sum, item) => sum + item.bytes, 0);
      this.active = 0;
      this.flush();
    }
  }

  private failWrite(reason: string, error: unknown) {
    const sourceReason = this.terminal?.reason;
    this.end(reason);
    this.terminal = { reason, firstMissing: this.committedThrough + 1, error: String(error),
      ...(sourceReason && sourceReason !== 'complete' ? { sourceReason } : {}) };
    for (const item of this.queue) this.bytes -= item.bytes;
    this.queue.length = 0;
  }

  private async commit<T>(write: (retry: boolean) => Promise<T>): Promise<T> {
    try { return await write(false); }
    catch (error) {
      if (!this.writer.reopen || !(error instanceof PlaytestWriteUnconfirmedError)) throw error;
      await this.writer.reopen();
      return write(true);
    }
  }

  private async complete() {
    this.finalizing = true;
    clearInterval(this.clock);
    const terminal = this.terminal!;
    try {
      const emptyInitial = this.writer.appendInitial && this.committedThrough === this.cut;
      // An unconfirmed write can still be pending, and a conflict may belong to another writer.
      if (!emptyInitial && terminal.reason !== 'write-unconfirmed' && terminal.reason !== 'write-conflict')
        await this.commit(async () => {
          const receipt = await this.writer.finish(this.path, terminal.reason, this.committedThrough);
          if (receipt === undefined) return; // Legacy in-process writers confirm by completing their call.
          if (!Number.isSafeInteger(receipt.through) || typeof receipt.state !== 'string')
            throw new PlaytestWriteUnconfirmedError('Unexpected playtest finalization acknowledgement');
          if (receipt.state !== terminal.reason || receipt.through !== this.committedThrough)
            throw new PlaytestHeadChangedError('The durable playtest path changed before finalization');
        });
    } catch (error) {
      const failure = terminal.reason === 'complete'
        ? { ...terminal, reason: 'finalize-failed', error: String(error) }
        : { ...terminal, finalizationError: String(error) };
      this.settle({ ...failure,
        acceptedThrough: this.acceptedThrough, committedThrough: this.committedThrough });
      return;
    }
    this.settle({ ...terminal, acceptedThrough: this.acceptedThrough, committedThrough: this.committedThrough });
  }
}

function writeConflict(error: unknown) {
  if (!(error instanceof Error) || !('code' in error)) return false;
  return error.code === 'E_PLAYTEST_HEAD_CHANGED' || error.code === 'E_PLAYTEST_WRITE_CONFLICT'
    || error.code === 'E_PLAYTEST_CAPTURE_CHANGED';
}
