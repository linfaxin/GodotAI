import { isProjectData } from '../browser/protocol.js';
import { CAPTURE_FRAME_BYTES, frameChecksum, splitCaptureFrame } from './capture-frame-parts.js';
import { CHECKPOINT_HISTORY_CHUNK_CHARS, CheckpointHistory, MAX_CHECKPOINT_HISTORY_INLINE_BYTES } from './store-history.js';
import { retainedCommits, checkpointHistoryError, playtestSimulationStep, MAX_PLAYTEST_STEPS, PLAYTEST_CHANNEL, playtestBytes, playtestDifferences, playtestJSON,
  playtestCondition, playtestStepHasAction, requiresCommitComparison, validPlaytestCheckpoint, validPlaytestContract, validPlaytestStep,
  type PlaytestStepRequest,
  type PlaytestCaptureStatus, type PlaytestContract, type PlaytestFrame, type PlaytestState, type PlaytestValue } from './game.js';
export { requiresCommitComparison };
import type { PlaytestHeader } from './archive.js';
import { diffStoreValues } from './frame-selection.js';

export interface PlaytestSessionEvent {
  channel: typeof PLAYTEST_CHANNEL;
  contractVersion?: PlaytestContract['version'];
  checkpointHistory?: true;
  takeoverValidation?: true;
  compareCommits?: true;
  inputHandoff?: 'script';
  trial?: true;
  trialReady?: true;
  checkpointInPlace?: true;
  checkpointDrawCommit?: true;
  positionId?: number;
  pendingPosition?: number;
  afterDraw?: true;
  captureStorage?: true;
  commitBarrier?: true;
  commitProgress?: true;
  storeHistoryLength?: number;
  storeHistoryDurationMs?: number;
  kind: string;
  command?: string;
  captureId?: number;
  request?: number;
  reason?: string;
  step?: number;
  frame?: PlaytestFrame;
  candidateFrame?: true;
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
  parkedDraw?: boolean;
  captureStatus?: PlaytestCaptureStatus;
  pendingEventCount?: number;
  playbackRate?: number;
  recording?: 'pending' | 'eligible' | 'unsupported';
  through?: number;
  iteration?: number;
  renderSerial?: number;
  geometryEpoch?: number;
  manual?: boolean;
  found?: boolean;
  keys?: string[];
  value?: PlaytestValue;
}

export type PlaytestRunnerEvent = { type: string; runId?: string; state?: string; report?: { runId?: string }; data?: unknown };
export interface PlaytestTransport {
  command(data: Record<string, unknown>): boolean;
  subscribe(listener: (event: PlaytestRunnerEvent) => void): () => void;
  stop?(): Promise<unknown>;
}

type ReadFrames = (first: number, last: number) => Promise<PlaytestFrame[]>;
type SourceOptions = {
  /** ID from the independently selected checkpoint. Required for strict history except ID-less v1 archives. */
  expectedFrameId?: string;
  signal?: AbortSignal;
  progress?: (step: number, target: number) => void;
  history?: string;
  compareCommits?: boolean;
};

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

export class PlaytestCheckpointRolledBack extends Error {
  constructor(readonly receipt: PlaytestSessionEvent, cause: unknown) {
    super('checkpoint-rolled-back', { cause });
  }
}

/** Only a correlated negative reply establishes that a command was refused.
 * A timeout, a transport error or a stale acknowledgement leaves its outcome unknown. */
export class PlaytestCommandRejected extends Error {}

/** Check the first live declaration before seeding private storage. */
export function checkPlaytestWrite(driver: PlaytestSessionEvent,
  header?: Pick<PlaytestHeader, 'contract' | 'storeHistoryDurationMs'>, inputHandoff?: 'script') {
  if (!driver.contract || header && playtestJSON(driver.contract) !== playtestJSON(header.contract))
    throw new PlaytestCommandRejected('baseline-differs');
  if (inputHandoff && driver.inputHandoff !== inputHandoff)
    throw new PlaytestCommandRejected('input-handoff-unavailable');
  const strict = requiresCommitComparison(driver.contract);
  if (strict && (driver.compareCommits !== true || !Number.isFinite(driver.storeHistoryDurationMs) || driver.storeHistoryDurationMs! < 0))
    throw new PlaytestCommandRejected('store-commit-comparison-unavailable');
  const needsDuration = retainedCommits(driver.contract.historyRequirement) > 0;
  if (strict && header && (needsDuration || header.storeHistoryDurationMs !== undefined) && driver.storeHistoryDurationMs !== header.storeHistoryDurationMs)
    throw new PlaytestCommandRejected('store-history-duration-mismatch');
  return strict;
}

export class PlaytestSession {
  private nextRequest = 0;
  private cancelled = false;
  private readonly unbind?: () => void;
  private captureRequest?: number;
  private readonly pending = new Map<number, (message?: PlaytestSessionEvent) => boolean>();
  private readonly listeners = new Set<(event: PlaytestSessionEvent) => void>();
  private source?: { end: number; compareCommits: boolean; release(): void; retain(): void };
  private positionId = 0;
  private nextPosition = 0;
  private replacing = false;
  private archiveProtocol?: 9;
  private contract?: PlaytestContract;
  private transfer = 0;

  get comparingCommits() { return this.source?.compareCommits === true; }
  get replaySourceEnd() { return this.source?.end; }

  constructor(private readonly runner: PlaytestTransport, private readonly runId: string) {
    this.unbind = runner.subscribe(event => {
      if (this.cancelled || (event.type === 'exit' ? event.report?.runId : event.runId) !== runId) return;
      if (event.type === 'exit' || event.type === 'state' && event.state === 'exited') return this.runExited();
      const message = event.data as PlaytestSessionEvent | null;
      if (event.type !== 'project' || message?.channel !== PLAYTEST_CHANNEL || typeof message.kind !== 'string') return;
      if (message.kind === 'ready' && !this.acceptContract(message)) return this.abortTransport();
      if (message.kind === 'frame' && this.captureRequest !== undefined) return this.abortTransport();
      if (['source-needed', 'parked', 'replay-ended', 'replay-progress'].includes(message.kind)
        && (message.positionId ?? 0) !== this.positionId) return;
      if (message.kind === 'ack' || message.kind === 'rejected') {
        const pending = typeof message.request === 'number' && this.pending.get(message.request);
        if (!pending) {
          if (this.captureRequest !== undefined && (message.command === 'record' || message.command === 'takeover')) this.abortTransport();
          return;
        }
        // An observer may bind a capture ID and consume a frame in the same turn.
        if (!pending(message)) return this.abortTransport();
      }
      // Preserve the candidate stream's frame-before-parked order from one wire payload.
      if (this.contract?.version === 2 && message.kind === 'parked' && message.candidateFrame === true
        && message.frame && message.frame.step === message.step) {
        const frame = { channel: PLAYTEST_CHANNEL, kind: 'frame', frame: message.frame } as const;
        for (const observe of this.listeners) observe(frame);
      }
      for (const observe of this.listeners) observe(message);
    });
    if (this.cancelled) this.unbind();
  }

  private runExited() {
    // Detach first so stopping the runner cannot deliver a second terminal event.
    const observers = [...this.listeners];
    this.close();
    for (const observe of observers) observe({ channel: PLAYTEST_CHANNEL, kind: 'run-exited' });
  }

  private abortTransport() {
    if (this.cancelled) return;
    try { this.runExited(); }
    finally { void this.runner.stop?.().catch(() => {}); }
  }

  close() {
    if (this.cancelled) return;
    this.cancelled = true;
    this.source?.release();
    this.source = undefined;
    this.unbind?.();
    for (const finish of this.pending.values()) finish();
    this.listeners.clear();
  }

  subscribe(listener: (event: PlaytestSessionEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Once the host publishes the parked run, its source belongs to this session. */
  retainReplaySource() {
    this.source?.retain();
  }

  private acceptContract(message: PlaytestSessionEvent) {
    const { contract, contractVersion } = message;
    if (!validPlaytestContract(contract) || this.contract && playtestJSON(this.contract) !== playtestJSON(contract)
      || contractVersion !== undefined && contractVersion !== contract.version
      || message.kind === 'ack' && contract.version === 2 && contractVersion !== 2) return false;
    // Observers receive the live event. Pin a separate copy for future version checks.
    this.contract ??= JSON.parse(playtestJSON(contract)) as PlaytestContract;
    this.archiveProtocol = contract.archiveProtocol;
    return true;
  }

  private acceptsReceipt(message: PlaytestSessionEvent) {
    if (message.command === 'describe' && (message.recording !== 'unsupported' || message.contract || this.contract))
      return this.acceptContract(message);
    return this.contract?.version === 2 ? message.contractVersion === 2
      : message.contractVersion === undefined || message.contractVersion === 1;
  }

  private packet(command: string, payload: Record<string, unknown>, request = this.nextRequest + 1) {
    return { ...payload, channel: PLAYTEST_CHANNEL, command, request, ...(this.contract?.version === 2 && { contractVersion: 2 }) };
  }

  private async sendLarge(command: string, payload: Record<string, unknown>, timeout: number) {
    const { initial, frame, frames, store, native, ...envelope } = payload;
    const body = command === 'source' ? (frames as PlaytestFrame[])[0]
      : command === 'view-frame' ? { store, ...(native !== undefined && { native }) } : frame ?? initial;
    const { pieces } = splitCaptureFrame(body, CAPTURE_FRAME_BYTES);
    if (pieces.length === 1) {
      if (isProjectData(this.packet(command, payload)))
        return this.dispatch(command, payload, timeout);
      // A small frame can exceed the channel depth/node budget once wrapped in a command.
      // The existing receiver requires two non-empty parts. The opening JSON brace is ASCII.
      const json = pieces[0];
      pieces.splice(0, 1, json.slice(0, 1), json.slice(1));
    }
    const id = ++this.transfer;
    for (const [index, text] of pieces.entries()) {
      await this.dispatch('command-payload-part', { id, index, count: pieces.length, text }, timeout);
    }
    // Preserve the draw target for the Worker presentation gate.
    return this.dispatch(command, { ...envelope, ...(frame ? { frame: { step: (frame as PlaytestFrame).step } } : {}),
      transferId: id, transferChecksum: frameChecksum(pieces) }, timeout);
  }

  send(command: string, payload: Record<string, unknown> = {}, timeout = 3000): Promise<PlaytestSessionEvent> {
    if (command === 'trial') {
      const { step } = payload;
      if (this.replacing) return Promise.reject(Error('presentation-unconfirmed'));
      if (typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0 ||
        (step === 0 ? !!this.source : !this.source || step > this.source.end))
        return Promise.reject(Error('replay-source-unavailable'));
      return this.dispatch(command, { step }, timeout).then(receipt => {
        if (receipt.command !== command || receipt.trial !== true || receipt.step !== step || receipt.captureId !== undefined)
          throw Error('trial-unconfirmed');
        return receipt;
      });
    }
    if (this.archiveProtocol === 9 && (command === 'prepare' || command === 'view-frame'
      || command === 'restore-checkpoint' || command === 'source' && Array.isArray(payload.frames) && payload.frames.length === 1))
      return this.sendLarge(command, payload, timeout);
    return this.dispatch(command, payload, timeout);
  }

  private dispatch(command: string, payload: Record<string, unknown>, timeout: number): Promise<PlaytestSessionEvent> {
    if (this.cancelled) return Promise.reject(Error('Playtest run has ended'));
    if (command === 'takeover' && (this.replacing || !this.source))
      return Promise.reject(Error(this.replacing ? 'presentation-unconfirmed' : 'replay-source-unavailable'));
    const request = ++this.nextRequest;
    if (this.contract?.version === 2 && (command === 'record' || command === 'takeover')) this.captureRequest = request;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(), timeout);
      const finish = (message?: PlaytestSessionEvent) => {
        clearTimeout(timer);
        this.pending.delete(request);
        const capture = this.captureRequest === request;
        if (capture) this.captureRequest = undefined;
        if (!message || message.command !== command || message.request !== request) {
          reject(Error('Playtest command unconfirmed'));
          if (capture) this.abortTransport();
          return false;
        }
        if (message.kind === 'rejected') {
          if (message.contractVersion !== undefined && message.contractVersion !== this.contract?.version) {
            reject(Error('incompatible-contract'));
            return false;
          }
          reject(new PlaytestCommandRejected(message.reason ?? 'playtest-command-rejected'));
          return true;
        }
        if (payload.manual === true && message.manual !== true || capture && payload.manual !== true && message.manual === true
          || capture && message.captureId !== undefined && (!Number.isSafeInteger(message.captureId) || message.captureId < 1)
          || capture && command === 'takeover' && (payload.step !== undefined && message.step !== payload.step
            || payload.positionId !== undefined && message.positionId !== payload.positionId)
          || payload.compareCommits === true && message.compareCommits !== true
          || payload.inputHandoff === 'script' && message.inputHandoff !== 'script') {
          reject(Error(command === 'prepare' ? 'store-commit-comparison-unconfirmed' : 'playtest-capability-unconfirmed'));
          return false;
        }
        if (!this.acceptsReceipt(message)) {
          reject(Error('incompatible-contract'));
          return false;
        }
        resolve(message);
        return true;
      };
      this.pending.set(request, finish);
      try {
        if (!this.runner.command(this.packet(command, payload, request))) finish();
      } catch (error) {
        finish({ channel: PLAYTEST_CHANNEL, kind: 'rejected', reason: String(error) });
      }
    });
  }

  async confirmCapture(captureId: number, step: number) {
    const receipt = await this.send('confirm-capture', { captureId, step });
    if (receipt.command !== 'confirm-capture' || receipt.captureId !== captureId || receipt.step !== step) throw Error('capture-commit-changed');
  }

  async endCapture(captureId: number, recording: { receivedThrough: number; waitForCommit(through: number): Promise<boolean> }, forSeek = false) {
    const stop = async () => {
      const ack = await this.send('end-recording', { captureId, forSeek });
      // Older workers enforce the capture generation on dispatch without echoing it.
      if (ack.command !== 'end-recording' || ack.captureId !== undefined && ack.captureId !== captureId
        || !Number.isSafeInteger(ack.step) || forSeek && ack.captureSeek !== true) throw Error('capture-stop-unconfirmed');
      return ack;
    };
    try { return await stop(); }
    catch (error) {
      // A seek can race an already consumed input. A pause acknowledgement waits for
      // that solve to publish its frame, without advancing an extra physics step.
      if (!(error instanceof PlaytestCommandRejected) || error.message !== 'capture-commit-pending'
        && !(forSeek && error.message === 'step-settling')) throw error;
      const alreadyPaused = forSeek && (await this.send('capture-state', { captureId })).captureStatus === 'paused';
      if (!alreadyPaused) await this.send('pause-capture', { captureId });
      if (!await recording.waitForCommit(recording.receivedThrough)) throw Error('capture-commit-unconfirmed');
      try { return await stop(); }
      catch (failure) {
        // A queued release needs a running tick before the player can try again.
        if (forSeek && !alreadyPaused && failure instanceof Error && failure.message === 'capture-input-pending')
          await this.send('resume-capture', { captureId });
        throw failure;
      }
    }
  }

  async prepare(header: Pick<PlaytestHeader, 'contract' | 'initial'>, steps: number, target: number,
    read: ReadFrames, options: SourceOptions & { candidate?: boolean; fast?: boolean; single?: boolean; beforeSeek?: () => void } = {}) {
    if (!Number.isSafeInteger(steps) || steps > MAX_PLAYTEST_STEPS || !Number.isSafeInteger(target) || target < 1 || target > steps) throw Error('Target is outside the recorded prefix');
    options.signal?.throwIfAborted();
    if (this.replacing || this.source) throw Error('replay-source-already-installed');
    this.replacing = true;
    try {
      if (!this.contract && header.contract.version === 2) await this.send('describe');
      if (this.contract && header.contract.version !== this.contract.version) throw Error('incompatible-contract');
      this.archiveProtocol = this.contract?.archiveProtocol ?? header.contract.archiveProtocol;
      const compareCommits = !options.candidate && (options.compareCommits === true
        || header.contract.version === 2 && requiresCommitComparison(header.contract));
      const declaration = await this.send('prepare', {
        ...(compareCommits && { compareCommits }),
        contract: header.contract, initial: header.initial, mode: options.candidate ? 'candidate' : 'verify', steps,
      });
      if (!declaration.streaming) throw Error('Playtest execution requires a driver with windowed replay');
      const load = this.attachSource(0, steps, target, read, { ...options, compareCommits });
      await load(Math.min(32, target));
      options.signal?.throwIfAborted();
      options.beforeSeek?.();
      await this.send('seek', { step: target, fast: options.fast !== false, single: options.single === true });
      options.signal?.throwIfAborted();
    } catch (error) {
      this.close();
      throw error;
    } finally { this.replacing = false; }
  }

  async captureStep(advance: PlaytestStepRequest, script?: { takeoverRequest: number; fromStep: number }) {
    const receipt = await this.send('capture-step', { advance, ...script }, 15_000);
    if (receipt.command !== 'capture-step' || receipt.reason !== undefined
      || typeof receipt.step !== 'number' || !Number.isSafeInteger(receipt.step) || receipt.step < 1)
      throw Error('Invalid playtest step receipt');
    return { step: receipt.step };
  }

  private async show(command: 'view-frame' | 'restore-checkpoint' | 'present-parked' | 'rollback-checkpoint', step: number, payload: Record<string, unknown>) {
    const receipt = await this.send(command, payload, 8000);
    if (receipt.step !== step || receipt.positionId !== payload.positionId || !Number.isSafeInteger(receipt.renderSerial) || receipt.renderSerial! < 1
      || !Number.isSafeInteger(receipt.geometryEpoch) || receipt.geometryEpoch! < 0) throw Error('Playtest frame was not drawn');
    return receipt;
  }

  confirmParkedDraw(step: number) {
    return this.show('present-parked', step, { step });
  }

  view(step: number, store: PlaytestState['store'], native?: PlaytestState['native']) {
    return this.show('view-frame', step, { step, store, ...(native === undefined ? {} : { native }) });
  }

  private async checkpointHistoryPayload(frame: PlaytestFrame, options: SourceOptions, driver?: PlaytestSessionEvent, positionId?: number) {
    const { history, signal, expectedFrameId } = options;
    if (options.compareCommits) {
      driver ??= await this.send('describe');
      checkPlaytestWrite(driver);
      const contract = driver.contract!;
      if (!driver.checkpointHistory || !driver.initial) throw new PlaytestCommandRejected('checkpoint-history-insufficient');
      const error = checkpointHistoryError(contract.historyRequirement, history, frame.step, driver.storeHistoryDurationMs,
        contract.variableDelta ? undefined : playtestSimulationStep(frame), driver.initial.store,
        { contractVersion: contract.version, expectedFrameId });
      if (error) throw new PlaytestCommandRejected(error);
    }
    if (history === undefined) return {};
    const identity = expectedFrameId === undefined ? {} : { expectedFrameId };
    // Explicit comparison above already bounded and decoded the history.
    if (!options.compareCommits) {
      const requirement = this.contract?.historyRequirement;
      if (expectedFrameId !== undefined || requirement && requirement !== 'diagnostic') {
        const parsed = CheckpointHistory.read(history);
        if (!parsed) throw Error('Invalid checkpoint Store history');
        const error = checkpointHistoryError(requirement, parsed, frame.step,
          undefined, undefined, undefined, { expectedFrameId });
        if (error === 'invalid-checkpoint-history') throw new PlaytestCommandRejected(error);
      } else if (!CheckpointHistory.fits(history)) throw Error('Invalid checkpoint Store history');
    }
    if (history.length <= MAX_CHECKPOINT_HISTORY_INLINE_BYTES &&
      playtestBytes(JSON.stringify(history)) <= MAX_CHECKPOINT_HISTORY_INLINE_BYTES) return { history, ...identity };
    const capabilities = driver ?? await this.send('describe');
    if (capabilities.checkpointHistory !== true) return {};
    let index = 0;
    for (let start = 0; start < history.length;) {
      signal?.throwIfAborted();
      let end = Math.min(start + CHECKPOINT_HISTORY_CHUNK_CHARS, history.length);
      // Keep surrogate pairs in one message so the payload's UTF-8 length stays exact.
      if (end < history.length && /[\uD800-\uDBFF]/.test(history[end - 1])) end--;
      const chunk = history.slice(start, end);
      const ack = await this.send('checkpoint-history-chunk', { index, chunk,
        ...(positionId !== undefined && { positionId }) });
      if (ack.positionId !== positionId) throw Error('Checkpoint history belongs to another position');
      start = end;
      index++;
    }
    return { stagedHistory: true, ...identity, ...(this.contract?.version === 2 && { historyChecksum: frameChecksum([history]) }) };
  }

  restore(frame: PlaytestFrame, steps: number, read: ReadFrames, options: SourceOptions = {}) {
    return this.installCheckpoint(frame, steps, read, options, true);
  }

  /** Stage projection, confirm its draw, then swap simulation state and the replay source exactly once. */
  async restoreInPlace(fromStep: number, frame: PlaytestFrame, steps: number, read: ReadFrames,
    options: SourceOptions & { beforeCommit?: () => Promise<void> } = {}) {
    if (this.replacing || !this.source || !frame || !Number.isSafeInteger(frame.step)
      || frame.step < 1 || !Number.isSafeInteger(steps) || steps < frame.step) throw Error('checkpoint-unavailable');
    this.replacing = true;
    try {
      options.signal?.throwIfAborted();
      const driver = await this.send('describe');
      if (!validPlaytestCheckpoint(frame, driver.contract) || driver.mode !== 'parked' || driver.step !== fromStep || driver.pendingPosition !== undefined ||
        !driver.checkpointInPlace || !driver.checkpointDrawCommit || driver.positionId !== this.positionId ||
        !driver.contract?.checkpointInPlace || driver.controlled !== true) throw Error('checkpoint-unavailable');
      const positionId = ++this.nextPosition;
      if (driver.contract.version === 2 && requiresCommitComparison(driver.contract)) options = { ...options, compareCommits: true };
      const history = await this.checkpointHistoryPayload(frame, options, driver, positionId);
      options.signal?.throwIfAborted();
      let drawn: PlaytestSessionEvent;
      try {
        drawn = await this.show('restore-checkpoint', frame.step, { frame, steps, ...history,
          fromStep, previousPosition: this.positionId, positionId, ...(options.compareCommits && { compareCommits: true }) });
        options.signal?.throwIfAborted();
        await options.beforeCommit?.();
        options.signal?.throwIfAborted();
      } catch (error) {
        // The driver hasn't staged a replacement, but the Worker is awaiting a draw.
        if (error instanceof PlaytestCommandRejected && ['checkpoint-history-insufficient', 'checkpoint-unavailable',
          'invalid-checkpoint-history', 'baseline-differs'].includes(error.message)) {
          if (driver.contract.version === 2) await this.confirmParkedDraw(fromStep);
          throw error;
        }
        let previous: PlaytestSessionEvent;
        try { previous = await this.show('rollback-checkpoint', fromStep, { step: fromStep, positionId }); }
        catch {
          this.close();
          throw Error('checkpoint-rollback-unconfirmed', { cause: error });
        }
        throw new PlaytestCheckpointRolledBack(previous, error);
      }
      // Once submitted, finish the source swap even if the caller cancels during the acknowledgement.
      try {
        const committed = await this.send('commit-checkpoint', { positionId,
          ...(this.contract?.version === 2 && options.compareCommits && { compareCommits: true }) });
        if (committed.positionId !== positionId || committed.step !== frame.step || options.compareCommits && !committed.compareCommits) throw Error('checkpoint-commit-unconfirmed');
        this.positionId = positionId;
        this.attachSource(frame.step, steps, frame.step, read, options);
      } catch (error) {
        this.close();
        throw error;
      }
      return drawn;
    } finally { this.replacing = false; }
  }

  /** Native logic hosts confirm the settled state even when no display is available. */
  restoreState(frame: PlaytestFrame, steps: number, read: ReadFrames, options: SourceOptions = {}) {
    return this.installCheckpoint(frame, steps, read, options, false);
  }

  private async installCheckpoint(frame: PlaytestFrame, steps: number, read: ReadFrames, options: SourceOptions, requireDraw: boolean) {
    options.signal?.throwIfAborted();
    if (!frame || !Number.isSafeInteger(frame.step) || frame.step < 1 || !Number.isSafeInteger(steps)
      || steps < frame.step) throw Error('Invalid playtest checkpoint');
    const driver = options.compareCommits || !this.contract || !validPlaytestCheckpoint(frame) ? await this.send('describe') : undefined;
    if (this.contract?.version === 2) {
      if (!this.contract.checkpointTakeover) throw new PlaytestCommandRejected('checkpoint-unavailable');
      if (requiresCommitComparison(this.contract)) options = { ...options, compareCommits: true };
    }
    if (driver && (!driver.contract || !validPlaytestCheckpoint(frame, driver.contract))) throw Error('Invalid playtest checkpoint');
    options.signal?.throwIfAborted();
    if (this.replacing || this.source) throw Error('checkpoint-unavailable');
    this.replacing = true;
    let submitted = false;
    try {
      const history = await this.checkpointHistoryPayload(frame, options, driver);
      options.signal?.throwIfAborted();
      const payload = { frame, steps, ...history, ...(options.compareCommits && { compareCommits: true }) };
      submitted = true;
      const receipt = requireDraw ? await this.show('restore-checkpoint', frame.step, payload)
        : await this.send('restore-checkpoint', payload, 8000);
      if (this.cancelled || receipt.step !== frame.step || options.compareCommits && !receipt.compareCommits || !requireDraw && receipt.afterDraw !== true)
        throw Error('Playtest checkpoint did not settle');
      options.signal?.throwIfAborted();
      this.attachSource(frame.step, steps, frame.step, read, options);
      return receipt;
    } catch (error) {
      // An unstaged driver may already have changed private KV even when the draw failed.
      if (submitted) this.close();
      throw error;
    } finally { this.replacing = false; }
  }

  private attachSource(start: number, steps: number, target: number, read: ReadFrames, options: SourceOptions & { candidate?: boolean }) {
    const compareCommits = options.compareCommits === true;
    this.source?.release();
    const position = this.positionId ? { positionId: this.positionId } : {};
    let current = true;
    let sent = start;
    let preparation: Pick<SourceOptions, 'signal' | 'progress'> | undefined = {
      signal: options.signal, progress: options.progress,
    };
    const check = () => {
      preparation?.signal?.throwIfAborted();
      if (!current) throw Error('Playtest source replaced');
    };
    const paceInputs = options.candidate && this.contract?.version === 2 && this.contract.inputFrames;
    let pending: PlaytestFrame[] = [];
    const load = async (through: number) => {
      check();
      const first = sent + 1;
      if (!pending.length) {
        pending = await read(first, through);
        if (pending.length !== through - sent || pending.some((frame, index) => frame.step !== first + index))
          throw Error('Incomplete playtest source');
      }
      // The driver drains input-only frames synchronously. Give each candidate result
      // a host round trip to return fragment credit, while reading the archive by page.
      const input = paceInputs ? pending.findIndex(frame => frame.kind === 'input-only') : -1;
      const count = Math.min(through - sent, input < 0 ? pending.length : Math.max(1, input));
      const frames = pending.slice(0, count);
      pending = pending.slice(count);
      let packet: PlaytestFrame[] = [];
      let size = 0;
      const flush = async () => {
        const fits = packet.length === 1 || isProjectData(this.packet('source', { frames: packet, ...position }));
        for (const batch of fits ? [packet] : packet.map(frame => [frame])) {
          check();
          if (this.archiveProtocol !== 9 && batch.length === 1
            && !isProjectData(this.packet('source', { frames: batch, ...position })))
            throw Error('playtest-source-capacity');
          const receipt = await this.send('source', { frames: batch, ...position });
          sent += batch.length;
          if (receipt.step !== sent) throw Error('Unexpected playtest source acknowledgement');
        }
        packet = [];
        size = 0;
      };
      // Keep diagnostic history in the archive so pinned drivers also verify settled frames.
      for (const original of frames) {
        const frame = compareCommits ? original : { ...original };
        if (!compareCommits) delete frame.storeCommits;
        const length = playtestBytes(JSON.stringify(frame)) + 1;
        if (packet.length && (size + length > 120 * 1024 || packet.length >= 24)) await flush();
        packet.push(frame);
        size += length;
      }
      if (packet.length) await flush();
    };
    const unsubscribe = this.subscribe(event => {
      if (event.kind !== 'source-needed') return;
      const through = event.through;
      if (event.step !== sent || !Number.isSafeInteger(through) || through! <= sent || through! > Math.min(steps, sent + 32)) {
        void this.send('source-failed', position).catch(() => {});
        return;
      }
      preparation?.progress?.(sent, sent >= target ? steps : target);
      void load(through!).then(async () => { if (current) await this.send('source-ready', position); }).catch(error => {
        if (current) void this.send('source-failed', { ...position, reason: error instanceof Error ? error.message.slice(0, 256) : 'source-unavailable' }).catch(() => {});
      });
    });
    this.source = {
      end: steps, compareCommits,
      retain() { preparation = undefined; },
      release() { current = false; unsubscribe(); },
    };
    return load;
  }
}

// A locator is resolved against the last committed UI frame by the browser host.
type ScriptStep = PlaytestStepRequest | { click: string; expectHit?: string };

/** Validate the whole request before any input or output, including steps after a wait. */
export function checkPlaytestAdvances(advances: readonly ScriptStep[], contract: PlaytestContract) {
  let total = 0;
  for (const [index, step] of advances.entries()) {
    const click = 'click' in step;
    total += click ? 1 : step.steps;
    if (total > MAX_PLAYTEST_STEPS) throw Error('Script exceeds the playtest step budget');
    if ((click || step.pointers?.length) && !contract.pointers) throw Error('Pointer input unavailable at step ' + index);
    if (click) continue;
    if (!validPlaytestStep(step, contract.version === 2)) throw Error('Invalid controlled step ' + index);
    if (step.input?.some(edge => !contract.actions.includes(edge.action))) throw Error('Script contains an undeclared playtest action at step ' + index);
    if (step.deltaMs !== undefined && !contract.variableDelta) throw Error('Millisecond steps require a project that enables variableDelta');
    if ((step.inputOnly || step.inputTimeMs !== undefined) && !contract.inputFrames) throw Error('Input frames unavailable at step ' + index);
    if (step.storage?.length && !contract.scopedStorage) throw Error('Scoped storage unavailable at step ' + index);
  }
}

/** Skip satisfied waits on the verified start frame before record/takeover resets input. */
export function precheckPlaytestSteps(advances: readonly ScriptStep[], store: PlaytestState['store']) {
  let index = 0;
  for (const step of advances) {
    if ('click' in step || !step.until || playtestStepHasAction(step)) break;
    const state = playtestCondition(store, step.until);
    if (state === 'missing') return { index, missing: true };
    if (state !== 'matched') break;
    index++;
  }
  return { index, missing: false };
}

export function playtestMissingField(index: number, path: string) {
  return { code: 'path_missing' as const, index, path };
}

/** The subscribed frame stream must be contiguous. An ack alone proves no condition. */
export function playtestStepOutcome(advance: PlaytestStepRequest, from: number, receiptStep: number,
  last: Pick<PlaytestFrame, 'step' | 'store'> | undefined) {
  const count = receiptStep - from;
  if (!last || last.step !== receiptStep || !Number.isSafeInteger(count) || count < 1 || count > advance.steps)
    throw Error('Invalid playtest step progress');
  if (advance.until) {
    const state = playtestCondition(last.store, advance.until);
    if (state === 'matched') return 'complete';
    if (state === 'missing') return 'missing';
  }
  if (count !== advance.steps) throw Error('Playtest step ended before its budget');
  return advance.until ? 'exhausted' : 'complete';
}
