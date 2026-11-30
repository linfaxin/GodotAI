import { playtestBytes, playtestJSON, type PlaytestFrame } from './game.js';

export interface PlaytestRecordingResult {
  reason: string;
  acceptedThrough: number;
  committedThrough: number;
  firstMissing: number | null;
  error?: string;
}

export interface PlaytestFrameWriter {
  append(path: string, frames: readonly PlaytestFrame[]): Promise<{ through: number }>;
  finish(path: string, state: string): Promise<void>;
}

export class PlaytestRecording {
  private queue: { frame: PlaytestFrame; bytes: number }[] = [];
  private bytes = 0;
  private queuedAt = 0;
  private active = 0;
  private acceptedThrough: number;
  private committedThrough: number;
  private terminal?: Pick<PlaytestRecordingResult, 'reason' | 'firstMissing' | 'error'>;
  private settle!: (result: PlaytestRecordingResult) => void;
  private finalizing = false;
  readonly result = new Promise<PlaytestRecordingResult>(resolve => { this.settle = resolve; });
  private readonly clock = setInterval(() => this.flush(), 20);

  constructor(private readonly writer: PlaytestFrameWriter, private readonly path: string, cut = 0,
    private readonly stopSource?: () => void) {
    this.acceptedThrough = this.committedThrough = cut;
  }

  get receivedThrough() { return this.acceptedThrough; }

  frame(frame: PlaytestFrame) {
    if (this.terminal) return;
    if (frame.step !== this.acceptedThrough + 1) { this.end('sequence-gap'); return; }
    let bytes: number;
    try { bytes = playtestBytes(playtestJSON(frame)); }
    catch { this.end('invalid-frame'); return; }
    if (this.queue.length + this.active >= 96 || this.bytes + bytes > 512 * 1024) {
      this.end('queue-capacity');
      return;
    }
    if (!this.queue.length) this.queuedAt = performance.now();
    this.queue.push({ frame, bytes });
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
    if (!this.terminal && this.queue.length < 8 && performance.now() - this.queuedAt < 50) return;
    const batch = this.queue.splice(0, 8);
    this.active = batch.length;
    void this.write(batch);
  }

  private async write(batch: typeof this.queue) {
    try {
      const result = await this.writer.append(this.path, batch.map(item => item.frame));
      if (result.through !== batch.at(-1)!.frame.step) throw Error('Unexpected playtest commit acknowledgement');
      this.committedThrough = result.through;
    } catch (error) {
      this.end('write-failed');
      this.terminal = { reason: 'write-failed', firstMissing: this.committedThrough + 1, error: String(error) };
      this.queue.length = 0;
      this.bytes = batch.reduce((sum, item) => sum + item.bytes, 0);
    } finally {
      this.bytes -= batch.reduce((sum, item) => sum + item.bytes, 0);
      this.active = 0;
      this.flush();
    }
  }

  private async complete() {
    this.finalizing = true;
    clearInterval(this.clock);
    const terminal = this.terminal!;
    try {
      if (terminal.reason !== 'write-failed') await this.writer.finish(this.path, terminal.reason);
    } catch (error) {
      this.settle({ ...terminal, reason: 'finalize-failed', error: String(error),
        acceptedThrough: this.acceptedThrough, committedThrough: this.committedThrough });
      return;
    }
    this.settle({ ...terminal, acceptedThrough: this.acceptedThrough, committedThrough: this.committedThrough });
  }
}
