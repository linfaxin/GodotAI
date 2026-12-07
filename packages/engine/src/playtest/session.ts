import { MAX_PLAYTEST_STEPS, PLAYTEST_CHANNEL, playtestBytes, playtestDifferences, playtestJSON, validPlaytestCheckpoint, type PlaytestCaptureStatus, type PlaytestContract, type PlaytestFrame, type PlaytestState, type PlaytestValue } from './game.js';
import type { PlaytestHeader } from './archive.js';
import { diffStoreValues } from './frame-selection.js';

export interface PlaytestSessionEvent {
  channel: typeof PLAYTEST_CHANNEL;
  kind: string;
  command?: string;
  captureId?: number;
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
  rollingCapture?: boolean;
  captureSeek?: boolean;
  capturePause?: boolean;
  capturePaused?: boolean;
  captureStatus?: PlaytestCaptureStatus;
  pendingEventCount?: number;
  playbackRate?: number;
  recording?: 'pending' | 'eligible' | 'unsupported';
  through?: number;
  renderSerial?: number;
  geometryEpoch?: number;
  manual?: boolean;
  matched?: boolean;
}

export type PlaytestRunnerEvent = { type: string; runId?: string; state?: string; report?: { runId?: string }; data?: unknown };
export interface PlaytestTransport {
  command(data: Record<string, unknown>): boolean;
  subscribe(listener: (event: PlaytestRunnerEvent) => void): () => void;
}

type ReadFrames = (first: number, last: number) => Promise<PlaytestFrame[]>;
type SourceOptions = { signal?: AbortSignal; progress?: (step: number, target: number) => void };

export type PlaytestCandidateMode = 'regression' | 'repair';

const initialFields = ['store', 'native', 'assertions', 'storage', 'pointers'] as const;
const MAX_CANDIDATE_DIFFERENCE_BYTES = 16 * 1024;
type ComparedState = PlaytestState & Partial<Pick<PlaytestFrame, 'input' | 'held' | 'effects'>>;

interface CandidateDifference {
  path: string;
  beforeFound: boolean;
  afterFound: boolean;
  before?: PlaytestValue;
  after?: PlaytestValue;
  valuesOmitted?: true;
}

export class PlaytestCandidateComparison {
  private readonly expected = new Map<number, PlaytestFrame>();
  private initialCompared = false;
  private gap = false;
  private last?: PlaytestFrame;
  private lastOriginal?: PlaytestFrame;
  private firstDifference: number | null = null;
  private firstDifferenceFields: string[] = [];
  private firstDifferenceDetail: CandidateDifference | null = null;
  private firstAssertionMismatch: { step: number; names: string[]; values: Record<string, { expected: unknown; actual: unknown }> } | null = null;

  constructor(private readonly assertion: string, private readonly preserveThrough: number,
    private readonly mode: PlaytestCandidateMode = 'regression') {}

  get through() { return this.last?.step ?? 0; }

  compareInitial(original: PlaytestState, candidate: PlaytestState) {
    if (this.initialCompared || this.last) throw Error('Candidate baseline has already been compared');
    const differences = initialFields.filter(field => playtestJSON(original[field] ?? null) !== playtestJSON(candidate[field] ?? null));
    this.compareState(0, original, candidate, differences);
    this.initialCompared = true;
  }

  expect(frames: readonly PlaytestFrame[]) {
    for (const frame of frames) this.expected.set(frame.step, frame);
  }

  receive(frame: PlaytestFrame) {
    const original = this.expected.get(frame.step);
    if (!original || frame.step !== this.through + 1) { this.gap = true; return; }
    this.compareState(frame.step, original, frame,
      this.firstDifference === null ? playtestDifferences(original, frame) : []);
    this.expected.delete(frame.step);
    this.lastOriginal = original;
    this.last = frame;
  }

  private compareState(step: number, original: ComparedState, candidate: ComparedState,
    differences: readonly string[]) {
    if (this.firstDifference === null && differences.length) {
      const field = differences[0] as keyof ComparedState;
      this.firstDifference = step;
      this.firstDifferenceFields = [...differences];
      const [change] = diffStoreValues(original[field], candidate[field], '/' + field, 1);
      if (change) {
        const location = { path: change.path, beforeFound: 'before' in change, afterFound: 'after' in change };
        const detail = { ...location, before: 'before' in change ? change.before : null, after: 'after' in change ? change.after : null };
        if (playtestBytes(playtestJSON(detail)) <= MAX_CANDIDATE_DIFFERENCE_BYTES) this.firstDifferenceDetail = detail;
        else if (playtestBytes(playtestJSON(location)) <= MAX_CANDIDATE_DIFFERENCE_BYTES)
          this.firstDifferenceDetail = { ...location, valuesOmitted: true };
      }
    }
    if (!this.firstAssertionMismatch) {
      const names = Object.keys(original.assertions)
        .filter(name => name !== this.assertion && original.assertions[name] !== candidate.assertions[name]);
      if (names.length) this.firstAssertionMismatch = {
        step, names,
        values: Object.fromEntries(names.map(name => [name, { expected: original.assertions[name], actual: candidate.assertions[name] ?? null }])),
      };
    }
  }

  report(target: number, parked: number | undefined) {
    const complete = !this.gap && this.through === target && parked === target && !!this.last;
    const original = this.lastOriginal?.assertions[this.assertion] ?? null;
    const candidate = this.last?.assertions[this.assertion] ?? null;
    let failure: 'original-target-already-met' | 'original-target-unavailable' | 'candidate-target-not-met'
      | 'non-target-assertion-changed' | 'preserved-prefix-changed' | null = null;
    if (complete) {
      if (this.mode === 'repair' && original !== false) failure = original === true ? 'original-target-already-met' : 'original-target-unavailable';
      else if (candidate !== true) failure = 'candidate-target-not-met';
      else if (this.firstAssertionMismatch) failure = 'non-target-assertion-changed';
      else if (this.firstDifference !== null && this.firstDifference <= this.preserveThrough) failure = 'preserved-prefix-changed';
    }
    const passed = complete && failure === null;
    const outcome = !complete ? 'insufficient-evidence' : passed ? 'verified' : 'mismatch';
    return { outcome, passed, mode: this.mode, failure, through: this.through, assertion: this.assertion, preserveThrough: this.preserveThrough,
      assertionValues: { step: this.last?.step ?? null, original, candidate },
      firstDifference: this.firstDifference, firstDifferenceFields: this.firstDifferenceFields, firstDifferenceDetail: this.firstDifferenceDetail,
      firstAssertionMismatch: this.firstAssertionMismatch, candidateAssertions: this.last?.assertions ?? null } as const;
  }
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
    read: ReadFrames, options: SourceOptions & { candidate?: boolean; fast?: boolean; single?: boolean } = {}) {
    if (!Number.isSafeInteger(steps) || steps > MAX_PLAYTEST_STEPS || !Number.isSafeInteger(target) || target < 1 || target > steps) throw Error('Target is outside the recorded prefix');
    options.signal?.throwIfAborted();
    const declaration = await this.send('prepare', {
      contract: header.contract, initial: header.initial, mode: options.candidate ? 'candidate' : 'verify', steps,
    });
    if (!declaration.streaming) throw Error('Playtest execution requires a driver with windowed replay');
    const load = this.attachSource(0, steps, target, read, options);
    await load(Math.min(32, target));
    options.signal?.throwIfAborted();
    await this.send('seek', { step: target, fast: options.fast !== false, single: options.single === true });
  }

  async captureStep(advance: import('./game.js').PlaytestStepRequest) {
    const receipt = await this.send('capture-step', { advance }, 15_000);
    if (typeof receipt.step !== 'number' || !Number.isSafeInteger(receipt.step) || receipt.step < 1
      || typeof receipt.matched !== 'boolean') throw Error('Invalid playtest step receipt');
    return { step: receipt.step, matched: receipt.matched };
  }

  private async show(command: 'view-frame' | 'restore-checkpoint', step: number, payload: Record<string, unknown>) {
    const receipt = await this.send(command, payload, 8000);
    if (receipt.step !== step || !Number.isSafeInteger(receipt.renderSerial) || receipt.renderSerial! < 1
      || !Number.isSafeInteger(receipt.geometryEpoch) || receipt.geometryEpoch! < 0) throw Error('Playtest frame was not drawn');
    return receipt;
  }

  view(step: number, store: PlaytestState['store'], native?: PlaytestState['native']) {
    return this.show('view-frame', step, { step, store, ...(native === undefined ? {} : { native }) });
  }

  async restore(frame: PlaytestFrame, steps: number, read: ReadFrames, options: SourceOptions = {}) {
    if (!validPlaytestCheckpoint(frame) || !Number.isSafeInteger(frame.step) || frame.step < 1
      || !Number.isSafeInteger(steps) || steps < frame.step)
      throw Error('Invalid playtest checkpoint');
    options.signal?.throwIfAborted();
    const receipt = await this.show('restore-checkpoint', frame.step, { frame, steps });
    options.signal?.throwIfAborted();
    this.attachSource(frame.step, steps, frame.step, read, options);
    return receipt;
  }

  private attachSource(start: number, steps: number, target: number, read: ReadFrames, options: SourceOptions) {
    let sent = start;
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
      void load(through!).then(() => this.send('source-ready')).catch(error =>
        this.send('source-failed', { reason: error instanceof Error ? error.message.slice(0, 256) : 'source-unavailable' }).catch(() => {}));
    });
    return load;
  }
}
