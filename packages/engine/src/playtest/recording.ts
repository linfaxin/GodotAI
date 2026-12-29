import type { PlaytestContract, PlaytestFrame, PlaytestRecordingBudget } from './game.js';
import { freezePlaytestData, playtestBytes, playtestJSON } from './playtest-data.js';
import { CAPTURE_FRAME_BYTES, CAPTURE_STAGING_BYTES, CaptureCapacityError, splitCaptureFrame } from './capture-transfer.js';
import { MAX_PLAYTEST_APPEND_FRAMES, PlaytestHeadChangedError } from './archive.js';

export interface PlaytestRecordingResult {
  reason: string;
  budget?: PlaytestRecordingBudget;
  acceptedThrough: number;
  /** Contiguous confirmed prefix; never the head observed from a different writer. */
  committedThrough: number;
  /** Explicit name for the compatible committedThrough field. */
  confirmedThrough: number;
  publishedThrough: number;
  publicationError?: string;
  /** Set when a conflicting acknowledgement also reports a later archive head. */
  observedHead?: number;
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
  /** Legacy captures reported both byte limits as queue-capacity. */
  readonly contractVersion?: PlaytestContract['version'];
  /** Chunked writers receive immutable snapshots for both append and publication. */
  readonly chunked?: boolean;
  /** Ordered irreversible effects are released only after a matching durable receipt. */
  publish?(frame: PlaytestFrame, barrier: boolean, progress: boolean): void | Promise<void>;
  append(path: string, frames: readonly PlaytestFrame[], receiptOnly: boolean): Promise<{ through: number }>;
  finish(path: string, state: string, through: number, receiptOnly: boolean): Promise<void | { state: string; through: number }>;
  /** After an uncertain first write, only look up the receipt. Never repeat the timeline edit. */
  appendInitial?(path: string, cut: number, frame: PlaytestFrame, receiptOnly: boolean): Promise<{ through: number }>;
  /** Reopen the same archive to query the original operation without repeating its mutation. */
  reopen?(): Promise<void>;
}

export class PlaytestRecording {
  private queue: { step: number; json: string; bytes: number; barrier: boolean; progress: boolean }[] = [];
  private bytes = 0;
  private queuedAt = 0;
  private active = 0;
  private acceptedThrough: number;
  private committedThrough: number;
  private publishedThrough: number;
  private observedHead?: number;
  private readonly writeWaiters = new Set<{ through: number; resolve: (confirmed: boolean) => void }>();
  private terminal?: Omit<PlaytestRecordingResult, 'acceptedThrough' | 'committedThrough' | 'confirmedThrough' | 'publishedThrough'>;
  private settle!: (result: PlaytestRecordingResult) => void;
  private finalizing = false;
  readonly result = new Promise<PlaytestRecordingResult>(resolve => { this.settle = resolve; });
  private readonly clock: ReturnType<typeof setInterval>;

  constructor(private readonly writer: PlaytestFrameWriter, private readonly path: string, private readonly cut = 0,
    private readonly stopSource?: () => void) {
    this.acceptedThrough = this.committedThrough = this.publishedThrough = cut;
    this.clock = setInterval(() => this.flush(), 20);
  }

  get receivedThrough() { return this.acceptedThrough; }
  get writtenThrough() { return this.committedThrough; }
  get stopping() { return this.terminal !== undefined; }

  /** Confirm a prefix of the open recording without finalizing its timeline. */
  waitForCommit(through: number): Promise<boolean> {
    if (this.terminal || !Number.isSafeInteger(through) || through < this.cut || through > this.acceptedThrough)
      return Promise.resolve(false);
    if (through <= this.publishedThrough) return Promise.resolve(true);
    return new Promise(resolve => {
      this.writeWaiters.add({ through, resolve });
      this.flush();
    });
  }

  frame(frame: PlaytestFrame, barrier = false, progress = false) {
    if (this.terminal) return;
    if (frame.step !== this.acceptedThrough + 1) { this.end('sequence-gap'); return; }
    const available = (this.writer.chunked ? CAPTURE_STAGING_BYTES : 512 * 1024) - this.bytes;
    let json: string;
    let bytes: number;
    try {
      if (this.writer.chunked) {
        // Clock fields may have been added by the host since the game published the frame.
        const encoded = splitCaptureFrame(frame, CAPTURE_FRAME_BYTES);
        json = encoded.pieces.join('');
        bytes = encoded.bytes;
      } else {
        json = playtestJSON(frame);
        bytes = playtestBytes(json);
      }
    } catch (error) {
      if (error instanceof CaptureCapacityError) this.end(this.writer.contractVersion === 2 ? 'frame-capacity' : 'queue-capacity');
      else this.end('invalid-frame', String(error));
      return;
    }
    if (bytes > available || this.queue.length + this.active >= 96) { this.end('queue-capacity'); return; }
    if (!this.queue.length) this.queuedAt = performance.now();
    this.queue.push({ step: frame.step, json, bytes, barrier, progress });
    this.bytes += bytes;
    this.acceptedThrough = frame.step;
    this.flush();
  }

  end(reason = 'complete', error?: string, budget?: PlaytestRecordingBudget): Promise<PlaytestRecordingResult> {
    if (!this.terminal) {
      this.terminal = { reason, firstMissing: reason === 'complete' ? null : this.acceptedThrough + 1,
        ...(error === undefined ? {} : { error }),
        ...(budget?.step === this.acceptedThrough + 1 && { budget }) };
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
    // Start a write while there is still room to admit the next large frame.
    const roomForNext = !this.writer.chunked || CAPTURE_STAGING_BYTES - this.bytes >= CAPTURE_FRAME_BYTES;
    if (!initial && !this.queue.at(-1)?.barrier && !this.terminal && !this.writeWaiters.size
      && roomForNext && this.queue.length < 8 && performance.now() - this.queuedAt < 50) return;
    // Keep the normal flush threshold and amortize commits when a delayed write leaves a backlog.
    const batch = this.queue.splice(0, initial ? 1 : MAX_PLAYTEST_APPEND_FRAMES);
    this.active = batch.length;
    void this.write(batch, initial);
  }

  private async write(batch: typeof this.queue, initial: boolean) {
    const through = batch.at(-1)!.step;
    // Reuse one immutable batch across the write, receipt lookup and publication.
    // Legacy writers may mutate their copy, so re-read the admitted JSON for them.
    const decode = (item: typeof batch[number]) => JSON.parse(item.json) as PlaytestFrame;
    try {
      const snapshot = this.writer.chunked && freezePlaytestData(batch.map(decode));
      const receipt = await this.commit(async retry => {
        const frames = snapshot || batch.map(decode);
        const receipt = initial
          ? await this.writer.appendInitial!(this.path, this.cut, frames[0], retry)
          : await this.writer.append(this.path, frames, retry);
        if (!Number.isSafeInteger(receipt?.through) || receipt.through < through)
          throw new PlaytestWriteUnconfirmedError('Unexpected playtest commit acknowledgement');
        return receipt;
      });
      if (receipt.through > through) {
        this.observedHead = receipt.through;
        throw new PlaytestHeadChangedError('The durable playtest path advanced past the captured batch');
      }
      this.committedThrough = through;
      try {
        for (const [index, item] of batch.entries()) {
          if (this.writer.publish) await this.writer.publish(snapshot ? snapshot[index] : decode(item), item.barrier, item.progress);
          else if (item.barrier) throw Error('Capture confirmation is unavailable');
          this.publishedThrough = item.step;
        }
      } catch (error) {
        this.failWrite('publish-failed', error);
        this.terminal!.publicationError = String(error);
        if (through === this.acceptedThrough) this.terminal!.firstMissing = null;
        return;
      }
      for (const waiter of this.writeWaiters) {
        if (waiter.through > through) continue;
        this.writeWaiters.delete(waiter);
        waiter.resolve(true);
      }
    } catch (error) {
      const reason = writeConflict(error) ? 'write-conflict'
        : error instanceof PlaytestWriteUnconfirmedError ? 'write-unconfirmed' : 'write-failed';
      this.failWrite(reason, error);
    } finally {
      this.bytes -= batch.reduce((sum, item) => sum + item.bytes, 0);
      this.active = 0;
      this.flush();
    }
  }

  private failWrite(reason: string, error: unknown) {
    const { reason: sourceReason, budget } = this.terminal ?? {};
    this.end(reason);
    this.terminal = { reason, firstMissing: this.committedThrough + 1, error: String(error),
      ...(budget && { budget }),
      ...(this.observedHead !== undefined && { observedHead: this.observedHead }),
      ...(sourceReason && sourceReason !== 'complete' ? { sourceReason } : {}) };
    for (const item of this.queue) this.bytes -= item.bytes;
    this.queue.length = 0;
  }

  private async commit<T>(write: (retry: boolean) => Promise<T>): Promise<T> {
    try { return await write(false); }
    catch (error) {
      if (!this.writer.reopen || !(error instanceof PlaytestWriteUnconfirmedError)) throw error;
      try {
        await this.writer.reopen();
        return await write(true);
      } catch (failure) {
        if (writeConflict(failure) || failure instanceof PlaytestWriteUnconfirmedError) throw failure;
        throw new PlaytestWriteUnconfirmedError('Could not confirm the original write', { cause: failure });
      }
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
        await this.commit(async retry => {
          const receipt = await this.writer.finish(this.path, terminal.reason, this.committedThrough, retry);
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
        acceptedThrough: this.acceptedThrough, committedThrough: this.committedThrough,
        confirmedThrough: this.committedThrough, publishedThrough: this.publishedThrough });
      return;
    }
    this.settle({ ...terminal, acceptedThrough: this.acceptedThrough, committedThrough: this.committedThrough,
        confirmedThrough: this.committedThrough, publishedThrough: this.publishedThrough });
  }
}

function writeConflict(error: unknown) {
  if (!(error instanceof Error) || !('code' in error)) return false;
  return error.code === 'E_PLAYTEST_HEAD_CHANGED' || error.code === 'E_PLAYTEST_WRITE_CONFLICT'
    || error.code === 'E_PLAYTEST_CAPTURE_CHANGED';
}
