import { MAX_PLAYTEST_STEPS, PLAYTEST_CHANNEL, playtestBytes, type PlaytestContract, type PlaytestFrame, type PlaytestState } from './game.js';
import type { PlaytestHeader } from './archive.js';

export interface PlaytestSessionEvent {
  channel: typeof PLAYTEST_CHANNEL;
  kind: string;
  request?: number;
  reason?: string;
  step?: number;
  frame?: PlaytestFrame;
  initial?: PlaytestState;
  contract?: PlaytestContract;
  sourceEnd?: boolean;
  verifiedThrough?: number;
  differences?: string[];
  mode?: string;
  streaming?: boolean;
  controlled?: boolean;
  through?: number;
}

export type PlaytestRunnerEvent = { type: string; runId?: string; state?: string; report?: { runId?: string }; data?: unknown };
export interface PlaytestTransport {
  command(data: Record<string, unknown>): boolean;
  subscribe(listener: (event: PlaytestRunnerEvent) => void): () => void;
}

export class PlaytestSession {
  private nextRequest = 0;
  private cancelled = false;
  private readonly unbind: () => void;
  private readonly pending = new Map<number, { finish: (message?: PlaytestSessionEvent) => void }>();
  private readonly listeners = new Set<(event: PlaytestSessionEvent) => void>();

  constructor(private readonly runner: PlaytestTransport, private readonly runId: string) {
    this.unbind = runner.subscribe(event => {
      if ((event.type === 'exit' ? event.report?.runId : event.runId) !== runId) return;
      if (event.type === 'exit' || event.type === 'state' && event.state === 'exited') {
        for (const observe of this.listeners) observe({ channel: PLAYTEST_CHANNEL, kind: 'run-exited' });
        this.close();
        return;
      }
      const message = event.data as PlaytestSessionEvent | null;
      if (event.type !== 'project' || message?.channel !== PLAYTEST_CHANNEL || typeof message.kind !== 'string') return;
      if (typeof message.request === 'number' && ['ack', 'rejected'].includes(message.kind))
        this.pending.get(message.request)?.finish(message);
      for (const observe of this.listeners) observe(message);
    });
  }

  close() {
    if (this.cancelled) return;
    this.cancelled = true;
    this.unbind();
    for (const call of this.pending.values()) call.finish();
    this.listeners.clear();
  }

  subscribe(listener: (event: PlaytestSessionEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  send(command: string, payload: Record<string, unknown> = {}, timeout = 3000): Promise<PlaytestSessionEvent> {
    if (this.cancelled) return Promise.reject(Error('Playtest run has ended'));
    const request = ++this.nextRequest;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(), timeout);
      const finish = (message?: PlaytestSessionEvent) => {
        clearTimeout(timer);
        this.pending.delete(request);
        if (!message || message.kind === 'rejected') reject(Error(message?.reason ?? 'Playtest command unconfirmed'));
        else resolve(message);
      };
      this.pending.set(request, { finish });
      try {
        if (!this.runner.command({ ...payload, channel: PLAYTEST_CHANNEL, command, request })) finish();
      } catch (error) {
        finish({ channel: PLAYTEST_CHANNEL, kind: 'rejected', reason: String(error) });
      }
    });
  }

  async prepare(header: Pick<PlaytestHeader, 'contract' | 'initial'>, steps: number, target: number,
    read: (first: number, last: number) => Promise<PlaytestFrame[]>, options: { candidate?: boolean; fast?: boolean; single?: boolean; signal?: AbortSignal; progress?: (step: number, target: number) => void } = {}) {
    if (!Number.isSafeInteger(steps) || steps > MAX_PLAYTEST_STEPS || !Number.isSafeInteger(target) || target < 1 || target > steps) throw Error('Target is outside the recorded prefix');
    options.signal?.throwIfAborted();
    const declaration = await this.send('prepare', {
      contract: header.contract, initial: header.initial, mode: options.candidate ? 'candidate' : 'verify', steps,
    });
    if (!declaration.streaming) throw Error('Playtest execution requires a driver with windowed replay');
    let sent = 0;
    const load = async (through: number) => {
      while (sent < through) {
        options.signal?.throwIfAborted();
        const first = sent + 1;
        const end = Math.min(first + 31, through);
        const frames = await read(first, end);
        if (frames.length !== end - first + 1 || frames.some((frame, index) => frame.step !== first + index))
          throw Error('Incomplete playtest source');
        let packet: PlaytestFrame[] = [];
        let size = 0;
        const flush = async () => {
          options.signal?.throwIfAborted();
          const receipt = await this.send('source', { frames: packet });
          sent += packet.length;
          if (receipt.step !== sent) throw Error('Unexpected playtest source acknowledgement');
          packet = [];
          size = 0;
        };
        for (const frame of frames) {
          const length = playtestBytes(JSON.stringify(frame)) + 1;
          if (size + length > 120 * 1024 || packet.length >= 24) await flush();
          packet.push(frame);
          size += length;
        }
        if (packet.length) await flush();
      }
    };
    this.subscribe(event => {
      if (event.kind !== 'source-needed') return;
      const through = event.through;
      if (event.step !== sent || !Number.isSafeInteger(through) || through! <= sent || through! > Math.min(steps, sent + 32)) {
        void this.send('source-failed').catch(() => {});
        return;
      }
      options.progress?.(sent, sent >= target ? steps : target);
      void load(through!).then(() => this.send('source-ready')).catch(() => this.send('source-failed').catch(() => {}));
    });
    await load(Math.min(32, target));
    options.signal?.throwIfAborted();
    await this.send('seek', { step: target, fast: options.fast !== false, single: options.single === true });
  }
}
