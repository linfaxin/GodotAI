/** Project-side playtest protocol. Also shipped as source in the Godot template. */
import { PlaytestInputLifecycle, validPlaytestInputEvidence, validPlaytestInputMap,
  type PlaytestInputBatch, type PlaytestInputEvidence, type PlaytestInputMap } from './input-lifecycle.js';
export type { PlaytestInputEvidence, PlaytestInputMap, PlaytestInputSample } from './input-lifecycle.js';
import { applyStoreBatch, applyStoreRecipe, createGameStoreScope, createStorePublisher, MAX_STORE_OPERATIONS, readStoreOperations, readStoreScope, requireSynchronous, selectStoreValue, snapshotStore, storeRecipeOperations,
  type GameStoreReader, type GameStoreScope, type StageStoreWriteback, type StoreMutation, type StoreObject, type StoreOperation, type StorePath, type StoreRecipe,
  type StoreScope, type StoreSelector, type StoreSnapshot, type StoreWritebackReceipt, type StoreWritebackResult } from './store.js';
import { CAPTURE_FRAME_BYTES, CaptureEventReceiver, frameChecksum, splitCaptureFrame } from './capture-frame-parts.js';
import { freezePlaytestData, playtestBytes, playtestJSON, type PlaytestObject, type PlaytestValue } from './playtest-data.js';
import { LIVE_STORE_CHANNEL, MAX_LIVE_STORE_BYTES, MAX_PENDING_INPUTS, liveStoreError, liveStoreJSON, liveStorePredicateJSON, liveStoreSequence, readLiveStoreCommand,
  playtestList, validPlaytestCondition, validPlaytestInput, validPlaytestPointer, type PlaytestCondition, type PlaytestPointer,
  type LiveStoreCapabilities, type LiveStoreCommand, type LiveStoreHistoryWireEntry, type LiveStoreOperation, type LiveStoreWireResult } from './live.js';
export { PLAYTEST_CONDITION_FIELDS, validPlaytestCondition, validPlaytestPointer, type PlaytestCondition, type PlaytestPointer } from './live.js';
import { decodePlaytestStore, encodePlaytestStore } from './archive-store-codec.js';
import { CHECKPOINT_HISTORY_CHUNK_CHARS, CheckpointHistory, firstRetainedHistoryIndex, fixedHistoryCutoffStep, MAX_CHECKPOINT_HISTORY_BYTES,
  MAX_DENSE_STORE_COMMITS_PER_STEP, MAX_DENSE_STORE_HISTORY_BYTES, MAX_DETAILED_STORE_COMMITS_PER_STEP, MAX_STORE_COMMITS_PER_STEP,
  MAX_STORE_HISTORY_FRAMES, StoreHistory, type StoreCommit, type StoreHistoryDump } from './store-history.js';
export { MAX_PLAYTEST_DATA_DEPTH, playtestBytes, playtestJSON, type PlaytestObject, type PlaytestValue } from './playtest-data.js';
export type { StoreHistoryDump, StoreHistoryFrame, StoreHistorySlice } from './store-history.js';
export { requireSynchronous, selectStoreValue as readPlaytestStoreField } from './store.js';
export type { GameStoreScope, StoreSelector, StoreWritebackOptions, StoreWritebackReceipt, StoreWritebackResult } from './store.js';

export const PLAYTEST_CHANNEL = 'godotai.playtest/1';
export const PLAYTEST_GROUP = '__godotai_playtest_v1';
export const PLAYTEST_TICK_RATE = 60;
export const PLAYTEST_TRIAL_STATE_VERSION = 'pointer-save-v1';
const defaultDeltaMs = 1000 / PLAYTEST_TICK_RATE;
// Only the controller can stage a replacement of an already committed Store.
const replaceParkedCheckpoint = Symbol('replaceParkedCheckpoint');
export const MAX_PLAYTEST_DELTA_MS = 1000;
const validPlaytestDelta = (value: unknown) => typeof value === 'number' && Number.isFinite(value)
  && value > 0 && value <= MAX_PLAYTEST_DELTA_MS;
/** Full captures and replay from step zero keep a bounded input history. */
export const MAX_PLAYTEST_STEPS = 36_000;
export const MAX_FRAME_BYTES = 32_768;
export function playtestFrameBudget(contract?: PlaytestContract) {
  return contract?.archiveProtocol === 9 ? CAPTURE_FRAME_BYTES : MAX_FRAME_BYTES;
}
export const MAX_CAPTURE_STEP_BATCH = 120;

type NativeSnapshotValue = null | boolean | number | string | readonly NativeSnapshotValue[] | PlaytestNativeSnapshot;
export type PlaytestNativeSnapshot = { readonly [field: string]: NativeSnapshotValue };
/** Local capability supplied to native start() entries by a playtest host. */
export interface PlaytestEntry {
  bindPlaytest?(command: (value: PlaytestObject) => void): {
    ready(): void;
    emit(value: PlaytestObject): boolean;
    dispose(): void;
  };
}
export type PlaytestInput = { action: string; pressed: boolean; cause?: 'focus-lost' | 'takeover' };
const pointerEffect = 'playtest-pointer';
const storageEffect = 'playtest-storage-kv';

function pointerIdentity(pointer: PlaytestPointer) { return pointer.device + ':' + pointer.id; }

function pointerSnapshot(value: unknown, logicalTouch: boolean): value is PlaytestPointer[] {
  return Array.isArray(value) && value.length <= 8
    && value.every(pointer => validPlaytestPointer(pointer, logicalTouch) && pointer.phase === 'down')
    && new Set(value.map(pointerIdentity)).size === value.length;
}

function applyPointers(active: readonly PlaytestPointer[], events: readonly PlaytestPointer[], logicalTouch: boolean) {
  const next = new Map(active.map(pointer => [pointerIdentity(pointer), pointer]));
  for (const pointer of events) {
    const id = pointerIdentity(pointer);
    if (pointer.phase === 'down') {
      if (next.has(id) ? !logicalTouch || pointer.device !== 'touch' : next.size >= 8) return;
      next.set(id, pointer);
    } else {
      if (!next.has(id)) return;
      if (pointer.phase === 'move') next.set(id, { ...pointer, phase: 'down' });
      else next.delete(id);
    }
  }
  return Array.from(next.values());
}

function pointerEvents(effects: readonly PlaytestEffect[]): PlaytestPointer[] {
  return effects.flatMap(effect => effect.name === pointerEffect && validPlaytestPointer(effect.value, true) ? [effect.value] : []);
}

/** Without a predecessor a retained root cannot prove a gesture in progress. */
export function playtestPointerRoot(frame: PlaytestFrame): boolean {
  return !frame.pointers?.length && !frame.effects.some(effect => effect.name === pointerEffect)
    && !frame.checkpoint?.pending.some(effect => effect.name === pointerEffect);
}

/** Frames are shape-checked before this check. Pending effects belong to a later frame. */
export function assertPlaytestPointerFrame(contract: PlaytestContract, initial: PlaytestState, frame: PlaytestFrame, previous?: PlaytestFrame) {
  if (contract.version !== 2 || !contract.pointers) return;
  if (!previous && frame.step > 1 && playtestPointerRoot(frame)) return;
  const before = previous ? previous.step + 1 === frame.step && previous.pointers : frame.step === 1 && initial.pointers;
  const expected = before && applyPointers(before, pointerEvents(frame.effects), true);
  if (!expected || playtestJSON(expected) !== playtestJSON(frame.pointers))
    throw Error('Invalid playtest pointer sequence at step ' + frame.step);
}

export interface PlaytestStepRequest {
  steps: number;
  inputOnly?: true;
  inputTimeMs?: number;
  deltaMs?: number;
  input?: { action: string; pressed: boolean }[];
  pointers?: PlaytestPointer[];
  storage?: PlaytestStorageChange[];
  until?: PlaytestCondition;
}

export const PLAYTEST_STEP_FIELDS: readonly string[] = Object.freeze([
  'steps', 'input', 'pointers', 'storage', 'inputOnly', 'inputTimeMs', 'deltaMs', 'until',
]);

export function validPlaytestStep(value: unknown, logicalTouch = false): value is PlaytestStepRequest {
  if (!isObject(value) || !Object.keys(value).every(key => PLAYTEST_STEP_FIELDS.includes(key))
    || !Number.isSafeInteger(value.steps) || Number(value.steps) < 1 || Number(value.steps) > MAX_CAPTURE_STEP_BATCH
    || value.input !== undefined && !validPlaytestInput(value.input)
    || value.pointers !== undefined && (!playtestList(value.pointers, 24)
      || !value.pointers.every(pointer => validPlaytestPointer(pointer, logicalTouch)))
    || value.storage !== undefined && (!playtestList(value.storage, 24) || !value.storage.every(validStorageChange))
    || value.inputTimeMs !== undefined && (value.steps !== 1 || !Number.isSafeInteger(value.inputTimeMs) || Number(value.inputTimeMs) < 0)
    || value.deltaMs !== undefined && (!validPlaytestDelta(value.deltaMs) || value.inputOnly === true)
    || value.inputOnly !== undefined && (value.inputOnly !== true || value.steps !== 1
      || !(value.inputTimeMs !== undefined || Array.isArray(value.input) && value.input.length || Array.isArray(value.pointers) && value.pointers.length
        || Array.isArray(value.storage) && value.storage.length))) return false;
  return value.until === undefined || validPlaytestCondition(value.until);
}

/** Classify the original intent before takeover removes any redundant input edges. */
export function playtestStepHasAction(advance: PlaytestStepRequest): boolean {
  return !!(advance.input?.length || advance.pointers?.length || advance.storage?.length
    || advance.inputTimeMs !== undefined || advance.inputOnly);
}

// Own the validated target once per batch. The observed subtree can be much larger.
function prepareCondition(until: PlaytestCondition) {
  return { path: until.path, expected: playtestJSON(until.equals), not: until.not === true };
}

function checkCondition(store: PlaytestObject, condition: ReturnType<typeof prepareCondition>): 'matched' | 'missing' | 'wait' {
  const value = selectStoreValue<PlaytestValue>(store, condition.path);
  if (value === undefined) return 'missing';
  const actual = liveStorePredicateJSON(value);
  // A value outside the comparison budget proves neither equality nor inequality.
  if (actual === undefined) return 'wait';
  const matched = condition.not ? actual !== condition.expected : actual === condition.expected;
  return matched ? 'matched' : 'wait';
}

export function playtestCondition(store: PlaytestObject, until: PlaytestCondition) {
  return checkCondition(store, prepareCondition(until));
}

export type PlaytestClock = { physicsFrame: number; iteration: number; rendersBeforeStep: number; source?: 'worker' };
export type PlaytestEffect = { kind: 'timer' | 'random' | 'native' | 'external'; name: string; value: PlaytestValue };
export const MAX_PLAYTEST_EFFECTS = 64;
export type PlaytestRecordingBudget = {
  step: number;
  simulationStep: number;
  actual: number;
  limit: number;
} & (
  | { kind: 'effects'; storeCommit: 'aborted'; counts: Record<PlaytestEffect['kind'], number> }
  | { kind: 'frameBytes'; storeCommit: 'aborted' | 'committed' }
);

class EffectBudgetError extends Error {
  readonly counts = { random: 0, timer: 0, native: 0, external: 0 };
  readonly actual: number;
  constructor(events: readonly PlaytestEffect[]) {
    super('Controlled effects exceed budget');
    this.actual = events.length;
    for (const event of events) this.counts[event.kind]++;
  }
}
export interface PlaytestCheckpoint {
  rng?: number;
  timers: [string, number][];
  pending: PlaytestEffect[];
  heldOrder: string[];
}
export interface PlaytestState {
  store: PlaytestObject;
  native: PlaytestObject;
  assertions: PlaytestObject;
  storage?: PlaytestObject;
  pointers?: PlaytestPointer[];
}
export interface PlaytestFrame extends PlaytestState {
  inputEvidence?: PlaytestInputEvidence;
  step: number;
  kind?: 'tick' | 'input-only';
  storageOnly?: true;
  simulationStep?: number;
  simulationTimeMs?: number;
  deltaMs?: number;
  inputTimeMs?: number;
  input: PlaytestInput[];
  held: string[];
  clock: PlaytestClock;
  effects: PlaytestEffect[];
  nativeSource?: 'project';
  checkpoint?: PlaytestCheckpoint;
  /** Settled writes in submission order, when available. */
  storeCommits?: PlaytestStoreCommit[];
}
export const playtestSimulationStep = (frame: Pick<PlaytestFrame, 'step' | 'simulationStep'>) => frame.simulationStep ?? frame.step;

export const playtestSimulationTimeMs = (frame: Pick<PlaytestFrame, 'step' | 'simulationStep' | 'simulationTimeMs'>) =>
  frame.simulationTimeMs ?? playtestSimulationStep(frame) * defaultDeltaMs;

export function followsPlaytestFrame(frame: PlaytestFrame, priorSimulationStep: number, priorInputTimeMs: number,
  priorSimulationTimeMs = priorSimulationStep * defaultDeltaMs) {
  return frame.kind === undefined || (frame.simulationStep === priorSimulationStep + (frame.kind === 'tick' ? 1 : 0)
    && frame.inputTimeMs! >= priorInputTimeMs
    && (frame.simulationTimeMs === undefined || frame.simulationTimeMs === priorSimulationTimeMs + frame.deltaMs!));
}
export type PlaytestStoreCommit = { reason: string; timestamp: number; state?: ReturnType<typeof encodePlaytestStore>;
  operations?: readonly StoreOperation[] };

export function readPlaytestStoreCommits(frame: PlaytestFrame) {
  if (frame.storeCommits === undefined) return undefined;
  if (!frame.storeCommits.length) return [];
  const final = JSON.stringify(frame.store);
  return frame.storeCommits.map(({ reason, timestamp, state, operations }, index) => ({
    index, reason, timestamp, tickedTimeMs: playtestSimulationTimeMs(frame),
    store: state ? decodePlaytestStore(state.kind, state.json, final) : JSON.parse(final) as PlaytestObject,
    ...(operations !== undefined && { operations: readStoreOperations(operations) }),
  }));
}

function storeCommitLimit(mode: PlaytestContract['storeHistoryMode'], version: PlaytestContract['version'] = 1) {
  if (version === 2) return MAX_STORE_HISTORY_FRAMES;
  if (mode === 'dense') return MAX_DENSE_STORE_COMMITS_PER_STEP;
  return mode === 'detailed' ? MAX_DETAILED_STORE_COMMITS_PER_STEP : MAX_STORE_COMMITS_PER_STEP;
}

function validStoreCommits(frame: PlaytestFrame, contract: PlaytestContract) {
  const commits = frame.storeCommits;
  // Staged observations and replay output are validated before attaching any journal.
  if (commits === undefined) return true;
  if (!Array.isArray(commits) || commits.length > storeCommitLimit(contract.storeHistoryMode, contract.version)) return false;
  if (!commits.length) return true;
  try {
    const final = JSON.stringify(frame.store);
    let expandedBytes = 2; // Array delimiters.
    for (const [index, commit] of commits.entries()) {
      if (!isObject(commit) || typeof commit.reason !== 'string' || !commit.reason.length || commit.reason.length > 128
        || !Number.isSafeInteger(commit.timestamp) || Number(commit.timestamp) < 0) return false;
      if (commit.operations !== undefined) readStoreOperations(commit.operations);
      let state = frame.store;
      if (index === commits.length - 1) {
        if (Object.hasOwn(commit, 'state')) return false;
      } else {
        if (!isObject(commit.state) || typeof commit.state.json !== 'string' || playtestBytes(commit.state.json) > playtestFrameBudget(contract))
          return false;
        state = decodePlaytestStore(commit.state.kind, commit.state.json, final);
      }
      // Small patches can each expand to a full copy of the settled Store.
      if (contract.storeHistoryMode === 'dense') {
        expandedBytes += playtestBytes(JSON.stringify({ ...commit, state })) + (index ? 1 : 0);
        if (expandedBytes > MAX_DENSE_STORE_HISTORY_BYTES) return false;
      }
    }
    return true;
  } catch { return false; }
}
export type PlaytestHistoryRequirement = 'diagnostic' | 'full' | { commits: number; retain?: true } | { durationMs: number };

/** Only an explicit two-key declaration survives serialization as a retention policy. */
export function retainedCommits(value: unknown) {
  if (!isObject(value) || value.retain !== true || typeof value.commits !== 'number'
    || !Number.isSafeInteger(value.commits) || value.commits < 1 || value.commits >= MAX_STORE_HISTORY_FRAMES) return 0;
  const keys = Object.keys(value);
  return keys.length === 2 && keys.includes('retain') && keys.includes('commits') ? value.commits : 0;
}

function validHistoryRequirement(value: unknown, version: number) {
  if (version === 2 && retainedCommits(value)) return true;
  return value === undefined || value === 'diagnostic' || value === 'full' || isObject(value)
    && Object.keys(value).length === 1 && (typeof value.commits === 'number' && Number.isSafeInteger(value.commits)
      && value.commits > 0 && value.commits < MAX_STORE_HISTORY_FRAMES || typeof value.durationMs === 'number'
      && Number.isFinite(value.durationMs) && value.durationMs > 0);
}

function historyCutoffMs(time: number, duration: number, fixedStep?: number) {
  return fixedStep === undefined ? time - duration
    : fixedHistoryCutoffStep(fixedStep, duration, PLAYTEST_TICK_RATE) * defaultDeltaMs;
}

/** Complete coverage qualifies even early in a run. Its initial state is never an extra undo. */
function historySatisfies(requirement: PlaytestHistoryRequirement | undefined, cursor: number, start: number,
  baselineTime: number, time: number, fixedStep?: number) {
  if (!requirement || requirement === 'diagnostic' || start === -1) return true;
  if (requirement === 'full') return false;
  if ('commits' in requirement) return cursor - start >= requirement.commits;
  return baselineTime <= historyCutoffMs(time, requirement.durationMs, fixedStep);
}

/** Supplying strictInitial also requires the entire window visible to gameplay.
 * Legacy callers only check the project's declared minimum. */
export function checkpointHistorySatisfies(requirement: PlaytestHistoryRequirement | undefined,
  history: unknown, step: number, retentionMs?: number, fixedStep?: number, strictInitial?: PlaytestObject) {
  return !checkpointHistoryError(requirement, history, step, retentionMs, fixedStep, strictInitial);
}

/** Pass the independently selected checkpoint identity for all installation requests. */
export function checkpointHistoryError(requirement: PlaytestHistoryRequirement | undefined,
  history: unknown, step: number, retentionMs?: number, fixedStep?: number, strictInitial?: PlaytestObject,
  target?: { expectedFrameId?: unknown; contractVersion?: PlaytestContract['version'] }) {
  const insufficient = 'checkpoint-history-insufficient';
  const diagnostic = !strictInitial && (!requirement || requirement === 'diagnostic');
  if (diagnostic && target?.expectedFrameId === undefined) return;
  const dump = CheckpointHistory.read(history)?.dump;
  if (diagnostic) {
    // Malformed diagnostic histories still fail at installation.
    const id = dump?.coverage?.toFrameId;
    if (id !== undefined && id !== target?.expectedFrameId) return 'invalid-checkpoint-history';
    return;
  }
  if (dump == null) return insufficient;
  const retained = retainedCommits(requirement);
  try {
    const { frames, coverage, tickedTimeMs, initialState, currentFrameIndex } = dump;
    // Only v1 archives with no ID on either side may use positional restore.
    // A coverage-only query (no target) never authorizes an installation.
    if (target) {
      const id = target.expectedFrameId;
      const needsId = target.contractVersion === 2 || retained > 0 || id !== undefined || coverage?.toFrameId !== undefined;
      if (needsId && (typeof id !== 'string' || !id || coverage?.toFrameId !== id)) return 'invalid-checkpoint-history';
    }
    if (!coverage || coverage.toStep !== step || !Array.isArray(frames) || !frames.length
      || coverage.entries !== frames.length || currentFrameIndex !== frames.length - 1
      || coverage.fromStep === undefined || !Number.isSafeInteger(coverage.fromStep) || coverage.fromStep < 0 || coverage.fromStep > step
      || coverage.fromIndex === undefined || !Number.isSafeInteger(coverage.fromIndex) || coverage.fromIndex < 0
      || !Array.isArray(coverage.gaps) || coverage.gaps.some((gap: number) =>
        !Number.isSafeInteger(gap) || gap > coverage.fromStep! || gap >= step)) return insufficient;
    // Installing a checkpoint immediately settles the Store at the target time.
    const cutoff = historyCutoffMs(tickedTimeMs, retentionMs ?? Infinity, fixedStep);
    const first = firstRetainedHistoryIndex(frames, currentFrameIndex, cutoff, retained);
    if (strictInitial) {
      const baseline = frames[first].tickedTimeMs;
      if (frames.length > MAX_STORE_HISTORY_FRAMES || !Number.isFinite(tickedTimeMs)
        || !Number.isFinite(baseline) || baseline < 0 || baseline > tickedTimeMs
        || playtestJSON(initialState) !== playtestJSON(strictInitial)) return insufficient;
      // A gap or an idle clip root supplies only a settled snapshot. It ceases to
      // matter when a later real commit becomes the natural retention baseline.
      if (!first && (coverage.synthetic || coverage.gaps.includes(coverage.fromStep))) return insufficient;
      if (coverage.fromStep !== 0 && baseline > cutoff && frames.length - first < MAX_STORE_HISTORY_FRAMES) return insufficient;
    }
    if (coverage.fromStep === 0) {
      const base = frames[0];
      if (coverage.fromIndex !== 0 || coverage.gaps.length || base.reason !== 'init' || base.tickedTimeMs !== 0
        || playtestJSON(base.state) !== playtestJSON(initialState)) return insufficient;
    }
    return historySatisfies(requirement, currentFrameIndex, coverage.fromStep === 0 && first === 0 ? -1 : first,
      frames[first].tickedTimeMs, tickedTimeMs, fixedStep) ? undefined : insufficient;
  } catch { return insufficient; }
}

export interface PlaytestContract {
  version: 1 | 2;
  stateVersion: string;
  actions: string[];
  tickRate: 60;
  assertions: Record<string, 'target' | 'checkpoint' | 'invariant'>;
  seed?: number;
  randomAlgorithm?: 'xorshift32-v1';
  storage?: true;
  scopedStorage?: true;
  pointers?: true;
  /** Input deliveries can settle a frame without advancing the simulation clock. */
  inputFrames?: true;
  variableDelta?: true;
  checkpointVersion?: number;
  /** Detailed accepts 128 small commits. Dense requires v9 and a complete journal per recorded step. */
  storeHistoryMode?: 'detailed' | 'dense';
  /** Declare the undo window required before executing from a checkpoint. */
  historyRequirement?: PlaytestHistoryRequirement;
  /** Opt in to the experimental archive format and bounded large-frame transport. */
  archiveProtocol?: 9;
  /** The project can accept new input immediately after rebuilding a checkpoint. */
  checkpointTakeover?: true;
  /** Every recorded checkpoint can rebuild the simulation without earlier inputs. */
  checkpointRetention?: true;
  /** Rebuild can replace and roll back the native state of an already parked runtime. */
  checkpointInPlace?: true;
  probes?: {path: string; property: 'position' | 'rotation' | 'global_position' | 'linear_velocity' | 'sleeping'}[];
}

export interface PlaytestGame<State extends PlaytestObject = PlaytestObject> {
  /** @internal Built-in previews must also be approved by the host before startup. */
  trial?: true;
  inputMap?: PlaytestInputMap;
  contract: PlaytestContract;
  store: ControlledPlaytestStore<State>;
  pause(paused: boolean): void;
  setPhysicsTimeScale?(scale: number): void;
  observe(state: StoreSnapshot<State>): Omit<PlaytestState, 'store' | 'storage' | 'pointers'>;
  advance(step: number, input: PlaytestInput[], held: ReadonlySet<string>, delta: number, inputTimeMs?: number, inputEvidence?: PlaytestInputEvidence): void;
  applyInput?(step: number, input: PlaytestInput[], held: ReadonlySet<string>, inputTimeMs: number, inputEvidence?: PlaytestInputEvidence): void;
  publish(message: object): boolean;
  staged?: {
    /** Apply the prepared snapshot before solve. */
    apply?(state: StoreSnapshot<State>): void;
    /** Stage scoped native samples after solve and before observation or publication. */
    writeback?(step: number): void;
  };
  restore?: {
    validate(state: PlaytestObject): boolean;
    present(state: StoreSnapshot<State>, native?: PlaytestNativeSnapshot): void | Promise<void>;
    /** Rebuild the paused simulation from archived observations. Return false to require input replay. */
    rebuild?(state: StoreSnapshot<State>, native: PlaytestNativeSnapshot): boolean | void;
  };
}

/** A private host KV binding. A failed replacement must leave its expected snapshot intact. */
export interface PlaytestStorageBinding {
  snapshot(): PlaytestObject;
  replace(next: Readonly<PlaytestObject>, expected: Readonly<PlaytestObject>): void;
}

export type PlaytestStorageChange = { scope: string; op: 'set'; key: string; value: PlaytestValue }
  | { scope: string; op: 'delete'; key: string }
  | { scope: string; op: 'clear' }
  | { op: 'clear-all' }
  | { op: 'replace-all'; value: PlaytestObject };

function validStorageChange(value: unknown): value is PlaytestStorageChange {
  if (!isObject(value)) return false;
  if (value.op === 'clear-all') return Object.keys(value).length === 1;
  if (value.op === 'replace-all') return Object.keys(value).length === 2 && validPlaytestStorage(value.value) && validScopedStorage(value.value);
  if (typeof value.scope !== 'string' || !idPattern.test(value.scope)) return false;
  if (value.op === 'clear') return Object.keys(value).length === 2;
  if (typeof value.key !== 'string' || !idPattern.test(value.key)) return false;
  if (value.op === 'delete') return Object.keys(value).length === 3;
  if (value.op !== 'set' || Object.keys(value).length !== 4 || !Object.hasOwn(value, 'value')) return false;
  try { return playtestBytes(playtestJSON(value.value)) <= 8 * 1024; }
  catch { return false; }
}

function isObject(value: unknown): value is PlaytestObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const idPattern = /^[A-Za-z0-9_.-]{1,80}$/;
export const MAX_PLAYTEST_ACTIONS = 32;
export const MAX_PLAYTEST_ASSERTIONS = 32;
export function validPlaytestIdentifier(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value);
}

export function validPlaytestAssertionKind(value: unknown): value is PlaytestContract['assertions'][string] {
  return value === 'target' || value === 'checkpoint' || value === 'invariant';
}

function validRandomState(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

export function validPlaytestContract(value: unknown): value is PlaytestContract {
  if (!isObject(value)) return false;
  return (value.version === 1 || value.version === 2 && value.archiveProtocol === 9 && value.storeHistoryMode === 'dense')
    && value.tickRate === PLAYTEST_TICK_RATE && validPlaytestIdentifier(value.stateVersion)
    && Array.isArray(value.actions) && value.actions.length <= MAX_PLAYTEST_ACTIONS
    && (value.actions.length > 0 || value.pointers === true)
    && new Set(value.actions).size === value.actions.length
    && value.actions.every(validPlaytestIdentifier)
    && isObject(value.assertions) && Object.keys(value.assertions).length > 0 && Object.keys(value.assertions).length <= MAX_PLAYTEST_ASSERTIONS
      && Object.entries(value.assertions).every(([name, rule]) => validPlaytestIdentifier(name) && validPlaytestAssertionKind(rule))
    && (!Object.hasOwn(value, 'seed') && !Object.hasOwn(value, 'randomAlgorithm')
      || validRandomState(value.seed) && value.randomAlgorithm === 'xorshift32-v1')
    && (value.storage === undefined || value.storage === true)
    && (value.scopedStorage === undefined || value.scopedStorage === true && value.storage === true)
    && (value.pointers === undefined || value.pointers === true)
    && (value.inputFrames === undefined || value.inputFrames === true)
    && (value.variableDelta === undefined || value.variableDelta === true && value.inputFrames === true)
    && (value.archiveProtocol === undefined || value.archiveProtocol === 9)
    && validHistoryRequirement(value.historyRequirement, value.version)
    && (value.storeHistoryMode === undefined || value.storeHistoryMode === 'detailed'
      || value.archiveProtocol === 9 && value.storeHistoryMode === 'dense')
    && (value.checkpointVersion === undefined || typeof value.checkpointVersion === 'number'
      && Number.isSafeInteger(value.checkpointVersion) && value.checkpointVersion > 0)
    && (value.checkpointTakeover === undefined || value.checkpointTakeover === true && value.checkpointVersion === 1)
    && (value.version === 1 || value.checkpointRetention === undefined || value.checkpointRetention === true && value.checkpointTakeover === true)
    && (value.checkpointInPlace === undefined || value.checkpointInPlace === true && value.checkpointTakeover === true)
    && (value.probes === undefined || Array.isArray(value.probes) && value.probes.length <= 16
      && value.probes.every(probe => isObject(probe) && typeof probe.path === 'string' && probe.path.startsWith('/root/')
        && probe.path.length <= 512 && ['position', 'rotation', 'global_position', 'linear_velocity', 'sleeping'].includes(String(probe.property))));
}

export function requiresCommitComparison(contract?: PlaytestContract) {
  return !!contract?.historyRequirement && contract.historyRequirement !== 'diagnostic';
}

export function declaresCheckpointRetention(contract: PlaytestContract) {
  return contract.checkpointTakeover === true && contract.checkpointRetention === true;
}

// Strict recording also keeps the Store window needed by the recovery checkpoint.
export function supportsStrictPlaytestRetention(contract: PlaytestContract) {
  const requirement = contract.historyRequirement;
  return contract.version === 2 && contract.storeHistoryMode === 'dense' && !contract.variableDelta
    && declaresCheckpointRetention(contract) && typeof requirement === 'object'
    && 'commits' in requirement && requirement.commits === 3 && !retainedCommits(requirement);
}

export function supportsPlaytestRetention(contract: PlaytestContract) {
  return declaresCheckpointRetention(contract)
    && (contract.historyRequirement === undefined || contract.historyRequirement === 'diagnostic' || supportsStrictPlaytestRetention(contract));
}

export function compatiblePlaytestCandidate(source: PlaytestContract, candidate: PlaytestContract): boolean {
  return source.version === candidate.version && source.tickRate === candidate.tickRate
    && source.variableDelta === candidate.variableDelta && source.seed === candidate.seed
    && source.randomAlgorithm === candidate.randomAlgorithm && source.storage === candidate.storage && source.pointers === candidate.pointers
    && source.inputFrames === candidate.inputFrames && source.scopedStorage === candidate.scopedStorage
    && playtestJSON([...source.actions].sort()) === playtestJSON([...candidate.actions].sort())
    && playtestJSON(source.assertions) === playtestJSON(candidate.assertions);
}

export function validPlaytestStorage(value: unknown): value is PlaytestObject {
  if (!isObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length > 64 || keys.some(key => !idPattern.test(key))) return false;
  try { return playtestBytes(playtestJSON(value)) <= 8 * 1024; }
  catch { return false; }
}

function validScopedStorage(value: PlaytestObject) {
  let size = 0;
  return Object.values(value).every(scope => isObject(scope) && Object.keys(scope).length > 0
    && (size += Object.keys(scope).length) <= 64 && Object.keys(scope).every(key => idPattern.test(key)));
}

export function validPlaytestState(value: unknown, contract?: PlaytestContract): value is PlaytestState {
  return isObject(value) && isObject(value.store) && isObject(value.native) && isObject(value.assertions)
    && (value.storage === undefined || validPlaytestStorage(value.storage) && (!contract?.scopedStorage || validScopedStorage(value.storage)))
    && (value.pointers === undefined || pointerSnapshot(value.pointers, contract?.version === 2))
    && (contract === undefined || (contract.storage === true) === (value.storage !== undefined)
      && (contract.pointers === true) === (value.pointers !== undefined));
}

export function validPlaytestFrame(value: unknown, contract: PlaytestContract, step: number): value is PlaytestFrame {
  if (!validPlaytestState(value, contract)) return false;
  const frame = value as PlaytestFrame;
  return frame.step === step && Number.isSafeInteger(step) && step > 0
    && (contract.inputFrames ? (frame.kind === 'tick' || frame.kind === 'input-only')
      && Number.isSafeInteger(frame.inputTimeMs) && frame.inputTimeMs! >= 0
      && Number.isSafeInteger(frame.simulationStep) && frame.simulationStep! >= (frame.kind === 'tick' ? 1 : 0)
      && frame.simulationStep! <= step - (frame.kind === 'input-only' ? 1 : 0)
      : frame.kind === undefined && frame.simulationStep === undefined && frame.inputTimeMs === undefined)
    && (contract.variableDelta ? typeof frame.simulationTimeMs === 'number' && Number.isFinite(frame.simulationTimeMs)
      && (frame.kind === 'input-only' ? frame.deltaMs === 0 : validPlaytestDelta(frame.deltaMs)) && frame.simulationTimeMs >= frame.deltaMs!
      : frame.simulationTimeMs === undefined && frame.deltaMs === undefined)
    && Array.isArray(frame.input) && frame.input.length <= 64 && frame.input.every(input =>
      isObject(input) && typeof input.pressed === 'boolean' && contract.actions.includes(input.action)
      && (input.cause === undefined || !input.pressed && (input.cause === 'focus-lost' || input.cause === 'takeover')))
    && Array.isArray(frame.held) && new Set(frame.held).size === frame.held.length
    && frame.held.every(action => contract.actions.includes(action))
    && (frame.inputEvidence === undefined || validPlaytestInputEvidence(frame.inputEvidence, contract.actions, !!contract.pointers)
      && frame.inputEvidence.held.every(s => s.action !== undefined ? frame.held.includes(s.action)
        : frame.pointers?.some(p => p.device === s.device && p.id === s.pointerId)))
    && validClock(frame.clock) && validStoreCommits(frame, contract) && Array.isArray(frame.effects)
      && frame.effects.length <= MAX_PLAYTEST_EFFECTS && frame.effects.every(effect => isObject(effect)
        && ['timer', 'random', 'native', 'external'].includes(effect.kind) && typeof effect.name === 'string'
        && idPattern.test(effect.name) && effect.value !== undefined
        && (effect.name !== pointerEffect || contract.pointers !== true || effect.kind === 'external' && validPlaytestPointer(effect.value, contract.version === 2))
        && (!contract.scopedStorage || effect.name !== storageEffect || effect.kind === 'external' && validStorageChange(effect.value))
        && (effect.kind !== 'random' || contract.seed !== undefined && validRandomState(effect.value)))
      && Object.keys(frame.assertions).length === Object.keys(contract.assertions).length
      && (frame.kind !== 'input-only' || !frame.effects.some(effect => effect.kind === 'timer'))
      && (frame.storageOnly === undefined || frame.storageOnly === true && frame.kind === 'input-only'
        && contract.scopedStorage === true && !frame.input.length && !!frame.effects.length
        && frame.effects.every(effect => effect.kind === 'external' && effect.name === storageEffect))
      && Object.keys(contract.assertions).every(name => typeof frame.assertions[name] === 'boolean');
}

export function validPlaytestCheckpointFields(frame: PlaytestFrame, contract?: PlaytestContract): boolean {
  const value = frame.checkpoint;
  return isObject(value) && (!Object.hasOwn(value, 'rng') || validRandomState(value.rng))
    && (contract === undefined || (value.rng !== undefined) === (contract.seed !== undefined))
    && Array.isArray(value.timers) && value.timers.length <= 64
    && value.timers.every(timer => Array.isArray(timer) && timer.length === 2 && typeof timer[0] === 'string'
      && idPattern.test(timer[0]) && Number.isSafeInteger(timer[1]) && timer[1] > playtestSimulationStep(frame))
    && new Set(value.timers.map(timer => timer[0])).size === value.timers.length
    && Array.isArray(value.pending) && value.pending.length <= 64
    && value.pending.every(effect => isObject(effect) && (effect.kind === 'native' || effect.kind === 'external')
      && typeof effect.name === 'string' && idPattern.test(effect.name) && effect.value !== undefined
      && (effect.name !== storageEffect || contract?.scopedStorage !== true)
      && (effect.name !== pointerEffect || frame.pointers === undefined
        || effect.kind === 'external' && validPlaytestPointer(effect.value, contract?.version === 2)))
    && Array.isArray(frame.held) && Array.isArray(value.heldOrder) && value.heldOrder.length === frame.held.length
    && new Set(value.heldOrder).size === frame.held.length && value.heldOrder.every(action => frame.held.includes(action));
}

export function validPlaytestCheckpoint(frame: PlaytestFrame, contract?: PlaytestContract): boolean {
  if (!validPlaytestCheckpointFields(frame, contract)) return false;
  try { return playtestBytes(playtestJSON(frame)) <= playtestFrameBudget(contract); }
  catch { return false; }
}

function validClock(clock: PlaytestClock | undefined): boolean {
  return !!clock && [clock.physicsFrame, clock.iteration, clock.rendersBeforeStep].every(
    value => Number.isSafeInteger(value) && value >= 0);
}

const clone = <T extends PlaytestValue>(value: T): T => freezePlaytestData(JSON.parse(playtestJSON(value)) as T);

type PendingStoreWriteback<State> = {
  check(staged: StoreSnapshot<State>, published: StoreSnapshot<State>): boolean;
  settle(result: StoreWritebackResult): void;
  result?: StoreWritebackResult;
};

/** Gameplay changes commit once in the current step. The controller owns the step and its side effects. */
export class ControlledPlaytestStore<State extends PlaytestObject> {
  #value: StoreSnapshot<State>;
  #compatQueue?: StoreMutation<State>[];
  #storeRevision = 0;
  #presentation: ReturnType<typeof createStorePublisher<State>>;
  #native: Readonly<PlaytestObject> = Object.freeze({});
  #draft?: {
    step: number;
    value: StoreSnapshot<State>;
    timers: Map<string, number>;
    events: PlaytestEffect[];
    pending: PlaytestEffect[];
    storage?: PlaytestObject;
    pointers?: PlaytestPointer[];
    rng?: number;
    written: boolean;
    commits: StoreCommit<State>[] | undefined;
    historyGap?: boolean;
    replacement: boolean;
    preparing: boolean;
    prepared?: StoreSnapshot<State>;
    writingBack?: boolean;
    wroteBack?: boolean;
    failure?: { error: unknown };
    writebacks?: PendingStoreWriteback<State>[];
  };
  #step = 0;
  #restoredCheckpoint = false;
  #timers = new Map<string, number>();
  #pending: PlaytestEffect[] = [];
  #storage?: PlaytestObject;
  readonly #fromStorage?: (storage: Readonly<PlaytestObject>) => State;
  #storageBinding?: PlaytestStorageBinding;
  #captureStorage?: { published: PlaytestObject; dirty: boolean };
  readonly scopedStorage: boolean;
  #pointers?: PlaytestPointer[];
  #rng?: number;
  #publishing = false;
  #projecting = false;
  #observing = false;
  #effectEpoch = 0;
  private pendingEffectsChanged?: () => void;
  readonly seed?: number;
  readonly stateVersion: string;
  readonly reader: GameStoreReader<State>;
  readonly storeHistory: Pick<StoreHistory<State>, 'getTickedTimeMs' | 'getCurrentFrameIndex' | 'getCurrentStateDetail'
    | 'getInitialState' | 'getHistoryLength' | 'getPruneEpoch' | 'getHistoryDuration' | 'getFrameInfoAt' | 'dump'
    | 'dumpRange' | 'onSeek' | 'travelToIndex' | 'restoreFromDump' | 'mergeFrom' | 'retentionMs'>;
  #history: StoreHistory<State>;
  #recordOperations: boolean;
  #historyMode?: PlaytestContract['storeHistoryMode'];
  #version: PlaytestContract['version'] = 1;
  #variableDelta = false;
  #retained = 0;
  #lastCommits: StoreCommit<State>[] | undefined = [];
  #lastHistoryGap = false;
  #canSeekLocally?: () => boolean;

  constructor(stateVersion: string, initial: State | ((storage: Readonly<PlaytestObject>) => State), seed?: number,
    options?: { storage?: PlaytestObject; scopedStorage?: true; storageBinding?: PlaytestStorageBinding; maxHistoryDuration?: number; recordOperations?: boolean }) {
    if (!validPlaytestIdentifier(stateVersion)) throw Error('Invalid controlled store identity');
    if (seed !== undefined && !validRandomState(seed))
      throw Error('GAME_SEED /seed Use an integer from 1 to 4294967295.');
    const binding = options?.storageBinding;
    if (binding && options?.storage !== undefined) throw Error('Playtest storage already has a host binding');
    this.scopedStorage = options?.scopedStorage === true;
    this.#recordOperations = options?.recordOperations === true;
    const storage = binding ? binding.snapshot() : options?.storage ?? (this.scopedStorage ? {} : undefined);
    if ((binding || storage !== undefined) && !this.validStorage(storage))
      throw Error('GAME_STORAGE /storage Use JSON data with up to 64 valid keys and 8192 UTF-8 bytes.');
    this.#storageBinding = binding;
    this.#storage = storage && clone(storage);
    this.stateVersion = stateVersion;
    this.seed = this.#rng = seed;
    if (typeof initial === 'function') {
      this.#fromStorage = initial;
      initial = initial(this.#storage ?? {});
    }
    this.#value = snapshotStore(initial);
    this.#presentation = createStorePublisher<State>(this.#value);
    this.reader = this.#presentation.reader;
    this.#history = new StoreHistory(this.#value, state => {
      this.installValue(state);
      this.#lastCommits = [];
      this.publish(state);
    }, () => {
      if (this.#canSeekLocally?.() === false || this.#draft || this.#projecting || this.#publishing || this.#observing)
        throw Error('Store history writes require a settled Store outside capture or replay');
    }, options?.maxHistoryDuration, () => this.#version === 2);
    this.storeHistory = this.#history;
  }

  /** @internal The controller owns full-state positioning once gameplay is bound. */
  bindController(canSeekLocally: () => boolean, historyMode?: PlaytestContract['storeHistoryMode'], variableDelta = false,
    version: PlaytestContract['version'] = 1, requirement?: PlaytestHistoryRequirement) {
    this.#retained = retainedCommits(requirement);
    this.#canSeekLocally = canSeekLocally;
    this.#historyMode = historyMode;
    this.#variableDelta = variableDelta;
    this.#version = version;
  }

  // A local seek or dump restore can move history independently of the simulation.
  private fixedHistoryStep(time: number) {
    return !this.#variableDelta && time === this.#step * defaultDeltaMs ? this.#step : undefined;
  }

  /** @internal Recheck the actual installed or replayed window, including local gaps. */
  hasRequiredHistory(requirement?: PlaytestHistoryRequirement) {
    const history = this.#history, start = history.getContinuousStart(), time = history.getTickedTimeMs();
    return historySatisfies(requirement, history.getCurrentFrameIndex(), start,
      history.peekFrame(Math.max(0, start))!.tickedTimeMs, time, this.fixedHistoryStep(time));
  }

  /** @internal A preview may have locally sought or imported history since ready(). */
  hasOriginalHistory(initial: PlaytestObject) {
    const history = this.#history, first = history.peekFrame(0), expected = playtestJSON(initial);
    return this.#step === 0 && history.getTickedTimeMs() === 0 && history.getContinuousStart() === -1
      && history.getHistoryLength() === 1 && history.getCurrentFrameIndex() === 0
      && first?.reason === 'init' && first.tickedTimeMs === 0 && playtestJSON(first.state) === expected
      && playtestJSON(history.getInitialState()) === expected && playtestJSON(this.#value) === expected;
  }

  /** @internal Compare the settled batch before any frame transport omissions.
   * A number counts verified commits (including zero), undefined marks a gap. */
  compareStoreCommits(expected: PlaytestFrame): number | string | undefined {
    const actual = this.#lastCommits, recorded = expected.storeCommits;
    if (!actual || !recorded) return this.#version === 2 ? 'storeCommits.gap' : undefined;
    if (playtestSimulationTimeMs(expected) !== this.#history.getTickedTimeMs()) return 'storeCommits.time';
    const common = Math.min(actual.length, recorded.length);
    const final = recorded.length > 1 ? JSON.stringify(expected.store) : undefined;
    for (let i = 0; i < common; i++) {
      const { state, reason } = recorded[i];
      if (actual[i].reason !== reason) return 'storeCommits.reason-' + i;
      const value = state ? decodePlaytestStore(state.kind, state.json, final) : expected.store;
      if (playtestJSON(actual[i].state) !== playtestJSON(value)) return 'storeCommits.state-' + i;
    }
    return actual.length === recorded.length ? common : 'storeCommits.count-' + common;
  }

  /** @internal Returns undefined if the step cannot carry a complete journal. */
  frameStoreCommits(settled: StoreSnapshot<State>, draft = false, budget = MAX_FRAME_BYTES): PlaytestStoreCommit[] | undefined {
    if (draft && this.#draft?.historyGap) return;
    const commits = draft ? this.#draft!.commits : this.#lastCommits;
    if (!commits || budget < 2) return;
    const encoded: PlaytestStoreCommit[] = [];
    let size = 2; // Array delimiters.
    for (const { reason, timestamp, state, operations } of commits) {
      const commit = { reason, timestamp, ...(this.#historyMode && operations && { operations }), ...(encoded.length === commits.length - 1 ? {} : {
        state: encodePlaytestStore(state as PlaytestObject, settled as PlaytestObject),
      }) };
      size += playtestBytes(JSON.stringify(commit)) + (encoded.length ? 1 : 0);
      if (size > budget) return;
      encoded.push(commit);
    }
    return encoded;
  }

  get value(): StoreSnapshot<State> { return this.#value; }
  get storeRevision(): number { return this.#storeRevision; }
  /** @internal A failed compatibility queue left edits without a commit. */
  get hasJournalGap() { return this.#lastHistoryGap; }
  /** @internal Keep host queries independent of gameplay's pending prefix. */
  settledHistoryPosition() { return this.#history.settledPosition(); }

  private installValue(value: StoreSnapshot<State>) {
    if (value !== this.#value) this.#storeRevision++;
    this.#value = value;
  }

  /** @internal Project only the requested field of an owned history frame. */
  liveHistoryEntry(index:number,path:string): LiveStoreHistoryWireEntry | undefined {
    const frame = this.#history.peekFrame(index);
    if (!frame) return;
    const value = selectStoreValue<PlaytestValue>(frame.state as PlaytestObject,path);
    const json = value === undefined ? undefined : liveStoreJSON(value);
    if (value !== undefined && json === undefined) return;
    return {index,reason:frame.reason,timestamp:frame.timestamp,tickedTimeMs:frame.tickedTimeMs,
      operationsAvailable:frame.operations !== undefined,found:value !== undefined,...(json !== undefined && {json})};
  }

  get step(): number { return this.#step; }
  get native(): Readonly<PlaytestObject> { return this.#native; }
  get hasPendingEffects() { return this.#pending.length > 0; }
  get pendingEffectCount() { return (this.#draft?.pending ?? this.#pending).length; }
  get nextTickEffectCount() {
    let count = this.#pending.length;
    for (const due of this.#timers.values()) if (due === this.#step + 1) count++;
    return count;
  }

  /** The provider belongs to this run. Only a host can persist the returned snapshot. */
  storageSnapshot(): PlaytestObject | undefined { return this.#draft?.storage ?? this.#storage; }

  /** Check both the local projection and the host binding before publishing a fork. */
  matchesParkedStorage(expected?: PlaytestObject) {
    if (this.#draft) return false;
    const encoded = playtestJSON(expected ?? null);
    if (playtestJSON(this.#storage ?? null) !== encoded) return false;
    if (!this.#storageBinding) return true;
    const host = this.#storageBinding.snapshot();
    return this.validStorage(host) && playtestJSON(host) === encoded;
  }

  private validStorage(storage: unknown): storage is PlaytestObject {
    return validPlaytestStorage(storage) && (!this.scopedStorage || validScopedStorage(storage));
  }

  seedStorage(storage: PlaytestObject) {
    if (this.#step || this.#draft || this.#storage === undefined || !this.validStorage(storage))
      throw Error('Playtest storage requires a fresh compatible run');
    const saved = clone(storage);
    const state = this.#fromStorage ? snapshotStore(this.#fromStorage(saved), this.#value) : this.#value;
    this.applyStorage(saved);
    if (state === this.#value) return;
    // A loaded save defines frame zero. It must not create a move or an undo entry.
    this.#history.install({ initial: state, cursor: 0, time: 0,
      frames: [{ state, reason: 'init', tickedTimeMs: 0, timestamp: Date.now() }] }, true);
    this.installValue(state);
    this.publish(state);
  }

  /** A recording owns its private projection until the matching frame is durable. */
  stageCaptureStorage() {
    if (this.#storageBinding && this.#storage) this.#captureStorage = { published: this.#storage, dirty: false };
  }

  get captureStoragePending() { return this.#captureStorage?.dirty === true; }

  confirmCaptureStorage() {
    const host = this.#captureStorage;
    if (!host?.dirty) return;
    requireSynchronous(this.#storageBinding!.replace(clone(this.#storage!), clone(host.published)), 'Playtest host storage replacement');
    host.published = this.#storage!;
    host.dirty = false;
  }

  closeCaptureStorage() {
    if (this.#captureStorage) this.#storage = this.#captureStorage.published;
    this.#captureStorage = undefined;
  }

  private applyStorage(storage: PlaytestObject | undefined) {
    if (storage && this.#storageBinding && storage !== this.#storage && playtestJSON(storage) !== playtestJSON(this.#storage)) {
      if (this.#captureStorage) this.#captureStorage.dirty = true;
      else requireSynchronous(this.#storageBinding.replace(clone(storage), clone(this.#storage!)), 'Playtest host storage replacement');
    }
    this.#storage = storage;
  }

  readStorage(key: string): PlaytestValue | undefined {
    if (this.scopedStorage) return this.storageScope('default').get(key);
    const snapshot = this.storageSnapshot();
    if (snapshot === undefined || !idPattern.test(key)) throw Error('Invalid playtest storage read');
    return Object.hasOwn(snapshot, key) ? snapshot[key] : undefined;
  }

  /** Set a key, or pass undefined to remove it, at the current controlled step. */
  writeStorage(key: string, value: PlaytestValue | undefined) {
    if (this.scopedStorage) {
      this.patchStorage(value === undefined ? { scope: 'default', op: 'delete', key } : { scope: 'default', op: 'set', key, value });
      return;
    }
    const draft = this.#draft;
    if (!draft?.storage || draft.prepared || draft.preparing || draft.failure || this.#observing || !idPattern.test(key))
      throw Error('Playtest storage writes require a writable step');
    const next = { ...draft.storage };
    if (value === undefined) delete next[key];
    else Object.defineProperty(next, key, { value, enumerable: true });
    if (!validPlaytestStorage(next)) throw Error('Playtest storage exceeds its data budget');
    draft.storage = clone(next);
  }

  storageScope(scope: string) {
    if (!this.scopedStorage || typeof scope !== 'string' || !idPattern.test(scope)) throw Error('Invalid playtest storage scope');
    const read = () => {
      const storage = this.storageSnapshot()!;
      return Object.hasOwn(storage, scope) ? storage[scope] as PlaytestObject : {};
    };
    return Object.freeze({
      get(key: string) {
        if (typeof key !== 'string' || !idPattern.test(key)) throw Error('Invalid playtest storage key');
        const values = read();
        return Object.hasOwn(values, key) ? values[key] : undefined;
      },
      keys: () => Object.keys(read()).sort(),
      set: (key: string, value: PlaytestValue) => this.patchStorage({ scope, op: 'set', key, value }),
      delete: (key: string) => this.patchStorage({ scope, op: 'delete', key }),
      clear: () => this.patchStorage({ scope, op: 'clear' }),
    });
  }

  clearAllStorage() {
    this.patchStorage({ op: 'clear-all' });
  }

  replaceAllStorage(storage: PlaytestObject) {
    this.patchStorage({ op: 'replace-all', value: storage });
  }

  private patchStorage(change: PlaytestStorageChange) {
    const draft = this.#draft;
    if (!this.scopedStorage || !draft?.storage || draft.prepared || draft.preparing || draft.failure
      || this.#observing || !validStorageChange(change)) throw Error('Scoped storage requires a writable step');
    if (change.op === 'clear-all' || change.op === 'replace-all') {
      draft.storage = clone(change.op === 'replace-all' ? change.value : {});
      return;
    }
    const next = { ...draft.storage };
    const { scope } = change;
    if (change.op === 'clear') delete next[scope];
    else {
      const values = Object.hasOwn(next, scope) ? { ...(next[scope] as PlaytestObject) } : {};
      if (change.op === 'set') Object.defineProperty(values, change.key, { value: change.value, enumerable: true });
      else delete values[change.key];
      if (Object.keys(values).length) Object.defineProperty(next, scope, { value: values, enumerable: true });
      else delete next[scope];
    }
    if (!this.validStorage(next)) throw Error('Scoped storage exceeds its data budget');
    draft.storage = clone(next);
  }

  /** @internal Only a self-contained preview may enter a trial. */
  get hasMemoryStorage() { return !!this.#storage && !this.#storageBinding; }

  enablePointers() { this.#pointers = []; }

  activePointers(): PlaytestPointer[] | undefined {
    const active = this.#draft?.pointers ?? this.#pointers;
    return active?.map(pointer => ({ ...pointer }));
  }

  get hasPendingPointer() { return this.#pending.some(effect => effect.name === pointerEffect); }

  get hasPendingPointerPress() {
    return this.#pending.some(effect => effect.name === pointerEffect
      && validPlaytestPointer(effect.value, this.#version === 2) && effect.value.phase === 'down');
  }

  queuePointers(events: readonly PlaytestPointer[], release = false, logicalTouch = false) {
    if (!this.#pointers || this.#projecting || this.#publishing || this.#observing || this.#draft?.writingBack
      || logicalTouch && this.#version !== 2 || !events.every(pointer => validPlaytestPointer(pointer, logicalTouch))) return false;
    const pending = this.#draft?.pending ?? this.#pending;
    const queued = pointerEvents(pending);
    if (queued.length + events.length > (release ? 32 : 24) || pending.length + events.length > (release ? 64 : 56)
      || !applyPointers(this.#draft?.pointers ?? this.#pointers, [...queued, ...events], logicalTouch)) return false;
    for (const pointer of events) pending.push(Object.freeze({ kind: 'external', name: pointerEffect, value: clone(pointer) }));
    if (events.length) this.pendingEffectsChanged?.();
    return true;
  }

  releasePointers(takeover = false, retained?: ReadonlySet<string>) {
    if (!this.#pointers) return;
    const pending = this.#draft?.pending ?? this.#pending;
    if (takeover) this.#pending = pending.filter(effect => effect.name !== pointerEffect);
    const active = applyPointers(this.#draft?.pointers ?? this.#pointers, takeover ? [] : pointerEvents(pending), this.#version === 2);
    const releases = active?.filter(pointer => !retained?.has(pointerIdentity(pointer))).map(pointer => ({ ...pointer, phase: 'cancel' as const })) ?? [];
    if (releases.length && !this.queuePointers(releases, true, this.#version === 2)) throw Error('Playtest pointer release exceeds the input budget');
    if (takeover) {
      // Only undo our own queue replacement. A later effect or a consumed frame owns
      // its queue now, so it must never be overwritten by a cancelled handoff.
      const issued = this.#pending, length = issued.length;
      return () => {
        if (this.#draft || this.#pending !== issued || issued.length !== length) return false;
        this.#pending = pending;
        return true;
      };
    }
  }

  pointerEvents(): readonly PlaytestPointer[] {
    if (!this.#draft) throw Error('Pointer input requires a controlled step');
    return pointerEvents(this.#draft.events).map(pointer => ({ ...pointer }));
  }

  observePendingEffects(listener: () => void) {
    this.pendingEffectsChanged = listener;
  }

  captureCheckpoint(held: ReadonlySet<string>): PlaytestCheckpoint {
    if (this.#draft) throw Error('Checkpoint requires a settled Store');
    return this.checkpoint(held);
  }

  checkpoint(held: ReadonlySet<string>): PlaytestCheckpoint {
    const draft = this.#draft;
    const rng = draft ? draft.rng : this.#rng;
    return { ...(rng === undefined ? {} : { rng }),
      timers: [...(draft?.timers ?? this.#timers)], pending: (draft?.pending ?? this.#pending).slice(), heldOrder: [...held] };
  }

  /** Read-only history presentation leaves the gameplay baseline unchanged. */
  viewSnapshot(state: State) {
    if (this.#draft) throw Error('History presentation requires a settled Store');
    const next = snapshotStore(state, this.reader.getSnapshot());
    this.publish(next);
    return next;
  }

  /** Suppress projection feedback and invalidate ingress bound to a prior phase. */
  beginProjection() {
    if (this.#projecting || this.#draft) throw Error('Store projection cannot reenter');
    this.#projecting = true;
    this.#effectEpoch++;
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      this.#projecting = false;
      this.#effectEpoch++;
    };
  }

  /** Capture before scheduling deferred work so projection-origin work cannot revive later. */
  bindEffect(origin: 'native' | 'external' = 'external') {
    const epoch = this.#effectEpoch;
    const admitted = !this.#projecting && !this.#publishing && !this.#observing && !this.#draft?.writingBack;
    return (name: string, value: PlaytestValue) => admitted && epoch === this.#effectEpoch && this.enqueue(name, value, origin);
  }

  observe<T>(read: () => T): T {
    if (this.#observing) throw Error('Store observation cannot reenter');
    this.#observing = true;
    try { return read(); }
    finally { this.#observing = false; }
  }

  /** Install a checkpoint already validated by the controller. */
  restoreCheckpoint(step: number, state: State, checkpoint: PlaytestCheckpoint, native?: PlaytestObject,
    storage?: PlaytestObject, pointers?: PlaytestPointer[], history?: unknown, time = step * defaultDeltaMs) {
    if (this.#draft || this.#step !== 0 || this.#restoredCheckpoint) throw Error('Checkpoint needs a fresh Store');
    this[replaceParkedCheckpoint](step, state, checkpoint, native, storage, pointers, history, time)();
  }

  /** Validate and own the complete target before projecting it. No authoritative writes until commit. */
  [replaceParkedCheckpoint](step: number, state: State, checkpoint: PlaytestCheckpoint, native: PlaytestObject | undefined,
    storage: PlaytestObject | undefined, pointers: PlaytestPointer[] | undefined, history: unknown, time: number) {
    if (this.#draft || this.#observing || this.#publishing) throw Error('Checkpoint requires a settled Store');
    // A new installation invalidates old gameplay samples even when the reader
    // continues presenting an identical value.
    const value = snapshotStore(state, this.#version === 2 ? undefined : this.reader.getSnapshot());
    let preparedHistory: ReturnType<StoreHistory<State>['prepareRestore']> | undefined;
    let includesInitial = false;
    if (history !== undefined) {
      const dump = CheckpointHistory.read(history)?.dump;
      if (!dump) throw Error('Invalid checkpoint Store history');
      includesInitial = dump.coverage?.fromStep === 0;
      preparedHistory = this.#history.prepareRestore(dump as StoreHistoryDump<State>);
      if (preparedHistory.time !== time || preparedHistory.cursor !== preparedHistory.frames.length - 1
        || includesInitial && JSON.stringify(preparedHistory.initial) !== JSON.stringify(this.#history.getInitialState())
        || preparedHistory.frames.at(-1)!.tickedTimeMs > time
        || playtestJSON(preparedHistory.frames[preparedHistory.cursor].state) !== playtestJSON(value))
        throw Error('Store history does not match checkpoint');
    }
    const nextStorage = storage === undefined ? undefined : clone(storage);
    if ((nextStorage === undefined) !== (this.#storage === undefined) || nextStorage && !this.validStorage(nextStorage))
      throw Error('Incompatible checkpoint storage');
    if ((pointers === undefined) !== (this.#pointers === undefined) || pointers && !pointerSnapshot(pointers, this.#version === 2))
      throw Error('Incompatible checkpoint pointers');
    const pending = checkpoint.pending.map(effect => clone(effect));
    const timers = new Map(checkpoint.timers);
    const observation = native && clone(native);
    const restored = { ...(checkpoint.rng === undefined ? {} : { rng: checkpoint.rng }),
      pending, timers: [...timers], heldOrder: [...checkpoint.heldOrder] };
    if (playtestJSON(restored) !== playtestJSON(checkpoint)) throw Error('Checkpoint readback differs');
    const nextPointers = pointers?.map(pointer => ({ ...pointer }));
    return () => {
      // Host storage replacement is synchronous and must compare against the previous snapshot.
      this.applyStorage(nextStorage);
      this.#pending = pending;
      this.#pointers = nextPointers;
      this.installValue(value);
      this.#step = step;
      this.#restoredCheckpoint = true;
      this.#rng = restored.rng;
      this.#timers = timers;
      if (observation) this.#native = observation;
      this.#lastCommits = [];
      if (preparedHistory) {
        const cutoff = historyCutoffMs(time, this.#history.retentionMs, this.fixedHistoryStep(time));
        // settle mutates the owned array. Retain only the expected boundary and
        // length, not a second copy of the potentially large window.
        const first = firstRetainedHistoryIndex(preparedHistory.frames, preparedHistory.cursor, cutoff, this.#retained);
        const baseline = preparedHistory.frames[first].state;
        const length = preparedHistory.frames.length - first;
        this.#history.install(preparedHistory, includesInitial);
        this.#history.settle([], time, cutoff, false, this.#retained);
        if (this.#history.getHistoryLength() !== length || this.#history.getCurrentFrameIndex() !== length - 1
          || this.#history.peekFrame(0)?.state !== baseline || this.#history.getTickedTimeMs() !== time)
          throw Error('Installed Store history does not match checkpoint');
      } else this.#history.reset(value, time);
      this.publish(value);
    };
  }

  restorePendingEvents(pending: readonly PlaytestEffect[]) {
    if (this.#draft) throw Error('Pending events require a settled Store');
    this.#pending = pending.map(effect => clone(effect));
  }

  attachNative(observation: PlaytestObject) {
    if (this.#draft) throw Error('Native observation must follow the controlled commit');
    this.#native = clone(observation);
    return this.#native;
  }

  begin(step: number, replay?: PlaytestEffect[], inputEffects: readonly PlaytestEffect[] = [], inputOnly = false, storageOnly = false) {
    if (this.#draft || this.#projecting || this.#publishing || step !== this.#step + (inputOnly ? 0 : 1))
      throw Error('Invalid controlled store step');
    const timers = new Map(this.#timers);
    const events: PlaytestEffect[] = [];
    for (const [name, due] of timers) {
      if (!inputOnly && due === step) { timers.delete(name); events.push({ kind: 'timer', name, value: due }); }
    }
    // Give native signals and recorded host results the same ordering on both paths.
    const deferred = inputOnly ? this.#pending.filter(effect => storageOnly || effect.name !== pointerEffect) : [];
    const external = (replay ?? this.#pending).filter(effect => effect.kind === 'external' && (!inputOnly || !storageOnly && effect.name === pointerEffect || replay));
    if (!inputOnly) events.push(...this.#pending.filter(effect => effect.kind === 'native'));
    events.push(...(replay ? external.map(effect => clone(effect)) : external));
    if (!replay) events.push(...inputEffects);
    const pointers = this.#pointers && applyPointers(this.#pointers, pointerEvents(events), this.#version === 2);
    if (this.#pointers && !pointers) throw Error('Invalid controlled pointer sequence');
    this.#draft = { step, value: this.#value, rng: this.#rng, timers, events, pending: deferred, storage: this.#storage, pointers,
      written: false, replacement: false, preparing: false, commits: [] };
    for (const effect of events) {
      if (!this.scopedStorage || effect.name !== storageEffect) continue;
      if (!validStorageChange(effect.value)) throw Error('Invalid recorded scoped storage operation');
      this.patchStorage(effect.value);
    }
  }

  commit(value: State, reason = 'replace') {
    const draft = this.#draft;
    if (!draft || draft.prepared || draft.written || draft.preparing) throw Error('Controlled store requires one commit per step');
    const next = snapshotStore(value, this.#value);
    this.trackCommit(next, reason, this.#recordOperations ? [{ kind: 'set', path: [], value: next }] : undefined);
    draft.value = next;
    draft.replacement = draft.written = true;
  }

  /** Stage another synchronous write; uncommitted snapshots never reach subscribers. */
  update(recipe: StoreRecipe<State>) {
    this.edit(draft => recipe(draft));
  }

  commitChange(reason: string, recipe: StoreRecipe<State>) {
    this.edit(draft => recipe(draft), reason);
  }

  /** Opt-in 1game batching. Reads see the preceding successful batch, subscribers see only settlement. */
  commitChangeCompat(reason: string, recipe: StoreRecipe<State>) {
    const change: StoreMutation<State> = draft => recipe(draft);
    if (this.#compatQueue) return this.enqueueCompat(change);
    const draft = this.#draft;
    if (!draft || draft.prepared || draft.replacement || draft.preparing || draft.failure)
      throw Error('Compatibility commits require a writable step');
    const origin = draft.value;
    let queue = [change];
    let count = 0;
    const operations: StoreOperation[] = [];
    let exact = this.#recordOperations;
    draft.preparing = true;
    try {
      while (queue.length) {
        this.#compatQueue = [];
        let next = draft.value;
        // In v2 siblings edit one draft. In v1 each still reconciles against
        // the preceding sibling's result without publishing it to read().
        const batches = this.#version === 2 ? [queue] : queue.map(edit => [edit]);
        for (const batch of batches) {
          count += batch.length;
          if (count > 1024) throw Error('Nested Store commit limit exceeded');
          const before = next;
          next = applyStoreBatch(before, batch, this.#recordOperations, this.#version === 2);
          if (exact && next !== before) {
            const log = storeRecipeOperations(before, next);
            if (!log || operations.length + log.length > MAX_STORE_OPERATIONS) exact = false;
            else operations.push(...log);
          }
        }
        draft.value = next;
        draft.written = true;
        queue = this.#compatQueue;
      }
      const final = draft.value;
      draft.value = origin;
      this.trackCommit(final, reason, exact ? operations : undefined);
      draft.value = final;
    } catch (error) {
      // The current batch is discarded. A caught nested error can still leave earlier
      // batches visible, so no journal delta may bridge this step on disk.
      if (draft.value !== origin) draft.historyGap = true;
      throw error;
    } finally {
      draft.preparing = false;
      this.#compatQueue = undefined;
    }
  }

  private enqueueCompat(change: StoreMutation<State>) {
    if (this.#compatQueue!.length >= 1024) throw Error('Nested Store commit limit exceeded');
    this.#compatQueue!.push(change);
  }

  /** Keep a slice across steps and resolve each write in the current root transaction. */
  createScope<Slice extends object>(select: StoreSelector<State, Slice>): GameStoreScope<Slice> {
    return createGameStoreScope<State, Slice>(this.#presentation.published, () => this.read(), (change, reason) => this.edit(change, reason),
      stage => this.writeback(stage), select, this.#recordOperations, () => this.#version === 2);
  }

  scope<U extends object = StoreObject>(path: StorePath): StoreScope<U> {
    const owner = this.#draft;
    if (!owner || owner.prepared) throw Error('Store scopes require a writable step');
    const keys = [...path];
    const assertOwner = () => {
      if (owner !== this.#draft || owner.prepared) throw Error('Store scope has expired');
    };
    const update = (recipe: StoreRecipe<U>, reason?: string) => {
      assertOwner();
      this.edit(draft => recipe(readStoreScope<U>(draft, keys) as U), reason);
    };
    return Object.freeze({
      read: () => { assertOwner(); return readStoreScope<U>(owner.value, keys); },
      update: (recipe: StoreRecipe<U>) => update(recipe),
      commitChange: (reason: string, recipe: StoreRecipe<U>) => update(recipe, reason),
    });
  }

  /** For reducers that need to read a prior write from the same step. */
  read(): StoreSnapshot<State> {
    const draft = this.#draft;
    if (!draft) return this.#value;
    return draft.writingBack ? draft.value : draft.prepared ?? draft.value;
  }

  private trackCommit(next: StoreSnapshot<State>, reason: string, explicit?: readonly StoreOperation[]) {
    const draft = this.#draft!;
    if (!draft.commits || next === draft.value) return;
    if (draft.commits.length >= storeCommitLimit(this.#historyMode, this.#version) || typeof reason !== 'string' || !reason.length || reason.length > 128) {
      draft.commits = undefined;
      return;
    }
    const operations = this.#recordOperations && !draft.historyGap ? explicit ?? storeRecipeOperations(draft.value, next) : undefined;
    draft.commits.push({ reason, state: next, timestamp: Date.now(), ...(operations && { operations }) });
  }

  private edit(change: StoreMutation<State>, reason?: string) {
    if (this.#compatQueue) return this.enqueueCompat(change);
    // Ordinary selectors see the same object identities as read().
    this.stageChange(value => applyStoreRecipe<State>(value, draft => change(draft, select => select(value)),
      this.#recordOperations, this.#version === 2), false, reason);
  }

  private stageChange(change: (snapshot: StoreSnapshot<State>) => StoreSnapshot<State> | undefined, writeback = false,
    reason = writeback ? 'native-writeback' : 'update') {
    const draft = this.#draft;
    if (!draft || draft.prepared && !(writeback && draft.writingBack)) throw Error('Store writes require a writable step');
    if (draft.failure) throw draft.failure.error;
    try {
      if (draft.preparing || draft.replacement && !draft.writingBack)
        throw Error('Store recipes cannot reenter or join a full commit');
      draft.preparing = true;
      const next = change(draft.value);
      if (next === undefined) return;
      this.trackCommit(next, reason);
      draft.value = next;
      draft.written = true;
    } catch (error) {
      draft.failure ??= { error };
      throw error;
    } finally {
      draft.preparing = false;
    }
  }

  private writeback(stage: StageStoreWriteback<State>): StoreWritebackReceipt {
    let status: StoreWritebackReceipt['status'] = 'pending';
    let settle!: (result: StoreWritebackResult) => void;
    const settled = new Promise<StoreWritebackResult>(resolve => {
      settle = result => {
        status = result.status;
        resolve(Object.freeze(result));
      };
    });
    this.stageChange(snapshot => {
      const staged = stage(snapshot);
      if (!staged) {
        settle({ status: 'superseded' });
        return;
      }
      (this.#draft!.writebacks ??= []).push({ check: staged.check, settle });
      return staged.value;
    }, true);
    return Object.freeze({ get status() { return status; }, settled });
  }

  /** Called by the controller at the native settle boundary. Only scoped writebacks are writable here. */
  writeAfterSolve(write: () => void) {
    const draft = this.#draft;
    if (!draft?.prepared || draft.preparing || draft.wroteBack || this.#observing)
      throw Error('Post-solve writeback requires a prepared Store step');
    const before = draft.value;
    draft.wroteBack = draft.writingBack = true;
    try {
      requireSynchronous(write(), 'Post-solve Store writeback');
      if (draft.failure) throw draft.failure.error;
      if (draft.value !== before) draft.prepared = this.#version === 2 ? draft.value : snapshotStore(draft.value as State, this.#value);
    } catch (error) {
      draft.failure ??= { error };
      throw error;
    } finally {
      draft.writingBack = false;
    }
  }

  prepare(allowNoop = false): StoreSnapshot<State> {
    const draft = this.#draft;
    if (!draft || !draft.written && !allowNoop) throw Error('Controlled store step did not commit');
    if (draft.preparing || draft.writingBack) throw Error('Controlled Store step cannot prepare during a write');
    if (draft.failure) throw draft.failure.error;
    if (draft.events.length > MAX_PLAYTEST_EFFECTS) throw new EffectBudgetError(draft.events);
    // v2 carries gameplay identity through native writeback and settlement.
    return draft.prepared ??= this.#version === 2 || draft.replacement ? draft.value : snapshotStore(draft.value as State, this.#value);
  }

  private historyClock(step: number, deltaMs?: number) {
    const priorTime = this.#history.getTickedTimeMs();
    const fixedStep = deltaMs === undefined && this.fixedHistoryStep(priorTime) !== undefined ? step : undefined;
    const time = fixedStep === undefined
      ? priorTime + (deltaMs ?? (step === this.#step ? 0 : defaultDeltaMs)) : fixedStep * defaultDeltaMs;
    return { time, fixedStep };
  }

  /** @internal The controller limits pending reads to synchronous gameplay. */
  withGameplayReads<T>(deltaMs: number | undefined, run: () => T): T {
    if (this.#version !== 2) return run();
    const draft = this.#draft!;
    const { time } = this.historyClock(draft.step, deltaMs);
    return this.#history.withGameplayReads(draft, time, run);
  }

  finish(allowNoop = false, native?: PlaytestObject, settle?: () => void, deltaMs?: number): PlaytestEffect[] {
    const value = this.prepare(allowNoop);
    const draft = this.#draft!;
    const observation = native && clone(native);
    this.applyStorage(draft.storage);
    for (const writeback of draft.writebacks ?? []) {
      try { writeback.result = { status: writeback.check(draft.value, value) ? 'confirmed' : 'superseded' }; }
      catch (error) { writeback.result = { status: 'failed', error }; }
    }
    const { time, fixedStep } = this.historyClock(draft.step, deltaMs);
    this.installValue(value);
    this.#step = draft.step;
    this.#rng = draft.rng;
    this.#timers = draft.timers;
    this.#pending = draft.pending;
    this.#pointers = draft.pointers;
    this.#draft = undefined;
    this.#lastCommits = draft.historyGap ? undefined : draft.commits;
    this.#lastHistoryGap = !!draft.historyGap;
    // Transport can omit a large but intact journal. Only a local loss of commits
    // breaks continuity. Keep completed diagnostic writes and anchor at the true end.
    const gap = this.#lastCommits === undefined;
    const commits = draft.commits ?? [];
    if (gap && (!commits.length || JSON.stringify(commits.at(-1)!.state) !== JSON.stringify(value)))
      commits.push({ state: value, reason: 'checkpoint', timestamp: Date.now() });
    this.#history.settle(commits, time, historyCutoffMs(time, this.#history.retentionMs, fixedStep), gap, this.#retained);
    if (observation) this.#native = observation;
    try { settle?.(); }
    finally {
      this.publish(value);
      for (const writeback of draft.writebacks ?? []) writeback.settle(writeback.result!);
    }
    return draft.events;
  }

  preparedEffects(): PlaytestEffect[] {
    if (!this.#draft?.prepared) throw Error('Store step has not prepared');
    return this.#draft.events.slice();
  }

  abort(error: unknown = Error('Controlled Store step aborted')) {
    const draft = this.#draft;
    this.#draft = undefined;
    this.#effectEpoch++;
    for (const writeback of draft?.writebacks ?? []) writeback.settle({ status: 'failed', error });
  }

  private publish(value: StoreSnapshot<State>) {
    this.#publishing = true;
    try { this.#presentation.publish(value, this.#version === 2); }
    finally { this.#publishing = false; }
  }

  schedule(name: string, due: number) {
    const draft = this.#draft;
    if (!draft || draft.prepared || !idPattern.test(name) || !Number.isSafeInteger(due) || due <= draft.step
        || draft.timers.size >= 64 && !draft.timers.has(name))
      throw Error('Invalid controlled timer');
    draft.timers.set(name, due);
  }

  timerDue(name: string) {
    return !!this.#draft?.events.some(effect => effect.kind === 'timer' && effect.name === name);
  }

  random(name: string): number {
    const draft = this.#draft;
    if (!draft || draft.prepared || !idPattern.test(name)) throw Error('Invalid controlled random read');
    let value = draft.rng;
    if (value === undefined) throw Error('Controlled random requires a configured seed');
    value ^= value << 13;
    value ^= value >>> 17;
    draft.rng = (value ^ (value << 5)) >>> 0;
    draft.events.push({ kind: 'random', name, value: draft.rng });
    return draft.rng;
  }

  /** Queue native signals and host results for consumption at the next logical step. */
  enqueue(name: string, value: PlaytestValue, origin: 'native' | 'external' = 'external') {
    if (this.#projecting || this.#publishing || this.#observing || this.#draft?.writingBack) return false;
    const pending = this.#draft?.pending ?? this.#pending;
    if (!idPattern.test(name) || this.scopedStorage && name === storageEffect || this.#pointers && name === pointerEffect
      || pending.length >= (this.#pointers ? 56 : 64)) throw Error('Controlled external effects exceed budget');
    pending.push(Object.freeze({ kind: origin, name, value: snapshotStore<unknown>(value) as PlaytestValue }));
    this.pendingEffectsChanged?.();
    return true;
  }

  external(name: string, origin?: 'native' | 'external'): readonly PlaytestValue[] {
    if (!this.#draft) throw Error('External results must be consumed in a controlled step');
    // A signal emitted by Godot must be observed again. Only explicitly supplied host results are injected.
    return this.#draft.events.filter(effect => effect.name === name
      && (effect.kind === 'external' || effect.kind === 'native') && (origin === undefined || effect.kind === origin))
      .map(effect => effect.value);
  }
}

const comparedFields = ['input', 'held', 'store', 'native', 'assertions', 'effects', 'storage', 'pointers', 'kind', 'storageOnly', 'simulationStep', 'simulationTimeMs', 'deltaMs', 'inputTimeMs'] as const;
export function playtestDifferences(expected: PlaytestFrame, actual: PlaytestFrame): string[] {
  return comparedFields.filter(field => playtestJSON(expected[field] ?? null) !== playtestJSON(actual[field] ?? null));
}

type Mode = 'idle' | 'presenting' | 'viewing' | 'live' | 'record' | 'preparing' | 'replay' | 'buffering' | 'parked' | 'takeover' | 'branch' | 'failed';
export type PlaytestCaptureStatus = 'waiting-input' | 'recording' | 'pausing' | 'paused';
type LiveMutation = Exclude<LiveStoreCommand, {kind:'read' | 'history' | 'operation'}>;
type LiveOperation = {
  intent: string;
  receipt: LiveStoreOperation;
  target: number;
  kind: 'pause' | 'resume' | 'step';
  inputTimeMs?: number;
  until?: ReturnType<typeof prepareCondition>;
  firstInput?: { at: number; keys: PlaytestInput[]; pointers: boolean };
};

type PendingStep = {
  inputEvidence?: PlaytestInputEvidence;
  step: number;
  simulationStep: number;
  deltaMs: number;
  inputTimeMs: number;
  input: PlaytestInput[];
  held: Set<string>;
  consumedInput: number;
};

export function isPlaytestReplayRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0.25 && value <= 4;
}

export class PlaytestController<State extends PlaytestObject = PlaytestObject> {
  private mode: Mode = 'idle';
  private step = 0;
  private inputTimeMs = 0;
  private simulationTimeMs = 0;
  private physicsScale = 1;
  private lastDeltaMs = defaultDeltaMs;
  private lastClock?: PlaytestClock;
  private target = 0;
  private settled = 0;
  private held = new Set<string>();
  private physical?: PlaytestInputLifecycle;
  private appliedEvidence?: PlaytestInputEvidence;
  private physicalCapture = 0;
  private physicalClock?: {start:number; restored:number};
  private readonly physicalHeld = new Set<string>();
  private inputs: PlaytestInput[] = [];
  private inputEffects = new Map<string, PlaytestEffect>();
  private applied: PlaytestInput[] = [];
  private source: PlaytestFrame[] = [];
  private sourceThrough = 0;
  private sourceEnd = 0;
  private configured = false;
  private stepped = false;
  private single = false;
  private verifiedThrough = 0;
  // Only negotiated runs track the contiguous verified suffix, including its baseline.
  private covered?: number;
  private pauseReplay = false;
  private readonly commandParts = new CaptureEventReceiver();
  private commandDeadline = 0;
  private contractConfirmed = false;
  private checkpointHistoryParts: string[] = [];
  private checkpointHistorySize = 0;
  private checkpointHistoryPosition?: number;
  private positionId = 0;
  private lastPositionRequest = 0;
  private replacement?: {
    id: number; origin: PlaytestFrame; frame: PlaytestFrame; steps: number;
    install(): void; endProjection(): void; ready: boolean; compareCommits: boolean;
  };
  private playbackRate = 1;
  private replayAnchor = { ms: 0, step: 0, simulationTimeMs: 0 };
  private replayGate = false;
  private effects: PlaytestEffect[] = [];
  private initial?: PlaytestState;
  private fast = false;
  private compareModel = false;
  private trial = false;
  private streamFailed = false;
  private transfer = false;
  private waitingForFirstInput = false;
  private manualCapture = false;
  // Distinguishes two script continuations even when both start at the same parked frame.
  private takeoverRequest?: number;
  private firstCommitBarrier = false;
  // At most one append batch can be in flight without a receipt. Periodic
  // acknowledgements let ordinary simulation run without a per-frame round trip.
  private confirmedCaptureStep?: number;
  private waitingCommit?: number;
  private capturePaused = false;
  private captureStateQueued = false;
  private capturePauseRequest?: { request: unknown };
  private captureLimit = MAX_PLAYTEST_STEPS;
  private captureStep?: { request: number; command: 'capture-step' | 'capture-input-frame'; end: number;
    inputTimeMs?: number; deltaMs?: number; until?: ReturnType<typeof prepareCondition> };
  private storageChanges: readonly PlaytestEffect[] = [];
  private storageWrite?: { request: number; effects: PlaytestEffect[] };
  private pendingStep?: PendingStep;
  private parkedFrame?: PlaytestFrame;
  private parkedEffects?: readonly PlaytestEffect[];
  private undoPointerTransfer?: () => boolean;
  private settling = false;
  private liveOwner = 0;
  private liveOperationHead = 0;
  private livePaused = false;
  private liveOperations = new Map<number, LiveOperation>();
  private activeLiveOperation?: LiveOperation;

  constructor(private readonly game: PlaytestGame<State>) {
    if (!validPlaytestContract(game.contract) || game.contract.variableDelta && !game.setPhysicsTimeScale || !(game.store instanceof ControlledPlaytestStore)
      || game.store.stateVersion !== game.contract.stateVersion || game.store.seed !== game.contract.seed
      || (game.store.storageSnapshot() !== undefined) !== (game.contract.storage === true)
      || game.store.scopedStorage !== (game.contract.scopedStorage === true))
      throw Error('Invalid playtest project contract');
    if (game.inputMap !== undefined && (!validPlaytestInputMap(game.inputMap)
      || game.inputMap.canvasPointers && !game.contract.pointers
      || Object.values(game.inputMap.keys).some(action => !game.contract.actions.includes(action))))
      throw Error('Invalid playtest input map');
    if (game.contract.checkpointVersion === 1 && !game.restore) throw Error('Checkpoint-capable projects require a scene presenter');
    if (game.contract.checkpointTakeover && typeof game.restore?.rebuild !== 'function')
      throw Error('Checkpoint takeover requires a simulation rebuild');
    if (game.contract.pointers) game.store.enablePointers();
    game.store.bindController(() => (this.mode === 'idle' || this.mode === 'live') && !this.settling,
      game.contract.storeHistoryMode, game.contract.variableDelta, game.contract.version, game.contract.historyRequirement);
    game.store.observePendingEffects(() => this.notifyCaptureState());
  }

  private notifyCaptureState() {
    if (this.captureStateQueued || this.manualCapture || this.streamFailed
      || !['record', 'branch', 'takeover'].includes(this.mode)) return;
    this.captureStateQueued = true;
    void Promise.resolve().then(() => {
      this.captureStateQueued = false;
      if (!this.manualCapture && !this.streamFailed && ['record', 'branch', 'takeover'].includes(this.mode))
        this.emit('capture-state-changed');
    });
  }

  private captureTransfer = 0;
  private emit(kind: string, fields: object = {}) {
    if (kind === 'ack' && this.game.contract.version === 2) fields = { ...fields, contractVersion: 2 };
    const scoped = this.positionId && ['source-needed', 'parked', 'replay-ended', 'replay-progress'].includes(kind);
    if (this.game.contract.archiveProtocol === 9) {
      const body = fields as Record<string, unknown>;
      const key = body.frame ? 'frame' : body.initial ? 'initial' : undefined;
      if (key) {
        const { pieces } = splitCaptureFrame(body[key], CAPTURE_FRAME_BYTES);
        if (pieces.length > 1) {
          const id = ++this.captureTransfer;
          for (let index = 0; index < pieces.length; index++) {
            if (!this.game.publish({ channel: PLAYTEST_CHANNEL, kind: 'capture-fragment', id, index,
              count: pieces.length, text: pieces[index], ...(this.game.contract.version === 2 && { contractVersion: 2 }) })) return false;
          }
          const { [key]: _payload, ...metadata } = body;
          fields = { ...metadata, transferId: id, transferField: key, transferChecksum: frameChecksum(pieces) };
        }
      }
    }
    return this.game.publish({ channel: PLAYTEST_CHANNEL, kind, ...(scoped && { positionId: this.positionId }), ...fields });
  }

  /** Capture the initial state. Ordinary project previews may keep running. */
  ready({ pause = true } = {}) {
    if (this.initial) return;
    this.initial = JSON.parse(playtestJSON(this.observe())) as PlaytestState;
    // Hold the native world at step zero while the host prepares recording or replay.
    this.waitingForFirstInput = pause;
    if (pause) this.game.pause(true);
    this.emit('ready', { contract: this.game.contract, initial: this.initial, ...(this.supportsTrial && { trial: true }) });
    this.game.publish({ channel: LIVE_STORE_CHANNEL, kind: 'ready' });
  }

  private admitsInput(releasing = false) {
    return !!this.initial && !this.manualCapture && ['idle', 'live', 'record', 'takeover', 'branch'].includes(this.mode)
      && (releasing || !this.livePaused && this.activeLiveOperation?.kind !== 'pause');
  }

  /** @internal Check ownership before a native driver remembers another key for this action. */
  nativeKeyState(action: string): 'ignore' | 'held' | 'free' {
    const sampled = this.physical && !this.streamFailed && ['record', 'branch', 'takeover'].includes(this.mode);
    if (sampled || !this.admitsInput()) return 'ignore';
    return this.physicalHeld.has(action) ? 'held' : 'free';
  }

  input(action: string, pressed: boolean, repeated = false) {
    if (!this.admitsInput(!pressed) || repeated || !this.game.contract.actions.includes(action)) return;
    if (!this.physicalHeld.has(action)) {
      if (!pressed) return;
      // A scripted hold owns the action until release. Takeover clears inherited replay holds.
      let held = !this.transfer && this.mode !== 'takeover' && this.held.has(action);
      for (let index = this.inputs.length - 1; index >= 0; index--) {
        const edge = this.inputs[index];
        if (edge.action !== action) continue;
        held = edge.pressed;
        break;
      }
      if (held) return;
    }
    const consumed = this.pendingStep?.consumedInput ?? 0;
    // While paused only releases can arrive. They queue behind any admitted step inputs.
    if (!this.livePaused && this.inputs.length - consumed >= MAX_PENDING_INPUTS) {
      // Keep previously admitted input intact while the recording is paused.
      if (this.capturePaused || this.capturePauseRequest) return;
      if ((this.mode === 'record' || this.mode === 'branch') && !this.streamFailed) {
        this.emit('capture-ended', { through: this.settled, reason: 'input-capacity' });
        this.streamFailed = true;
      }
      const releases = new Set(this.physicalHeld);
      for (const edge of this.inputs.slice(consumed))
        if (!edge.pressed) releases.add(edge.action);
      this.inputs.splice(consumed, this.inputs.length - consumed,
        ...Array.from(releases, action => ({ action, pressed: false })));
      this.physicalHeld.clear();
    }
    if (pressed) this.physicalHeld.add(action);
    else this.physicalHeld.delete(action);
    this.inputs.push({ action, pressed });
    if (this.mode === 'takeover') this.parkedEffects = undefined;
    this.notifyCaptureState();
  }

  /** Admit the latest resolved intent for this name. Replay supplies the recorded value. */
  inputEffect(name: string, value: PlaytestValue): boolean {
    if (!this.admitsInput() || this.settling) return false;
    if (!idPattern.test(name) || name === pointerEffect || this.game.contract.scopedStorage && name === storageEffect)
      throw Error('Invalid controlled input effect name');
    if (this.inputEffects.size >= 64 && !this.inputEffects.has(name)) return false;
    this.inputEffects.set(name, Object.freeze({
      kind: 'external', name, value: snapshotStore<unknown>(value) as PlaytestValue,
    }));
    if (this.mode === 'takeover') this.parkedEffects = undefined;
    this.notifyCaptureState();
    return true;
  }

  cancelInputEffect(name: string) {
    if (this.inputEffects.delete(name)) this.notifyCaptureState();
  }

  pointer(input: PlaytestPointer) {
    const releasing = input.phase === 'up' || input.phase === 'cancel';
    const accepted = this.admitsInput(releasing) && this.game.store.queuePointers([input], releasing);
    if (accepted && this.mode === 'takeover') this.parkedEffects = undefined;
    return accepted;
  }

  private queueScriptedInput(input: readonly PlaytestInput[]) {
    for (const edge of input) {
      this.physicalHeld.delete(edge.action);
      this.inputs.push({ ...edge });
    }
  }

  private hasInput() {
    return (this.mode === 'takeover' && !!this.physical?.hasRetainedInput)
      || this.inputEffects.size > 0 || this.inputs.some(input => input.pressed) || this.game.store.hasPendingPointerPress;
  }

  releaseInput(origin?: 'native-focus') {
    // The trial host sends actual keyups on focus loss. A forced mouse
    // cancellation can also issue this notification with keys still held.
    if (origin === 'native-focus' && this.trial) {
      this.game.store.releasePointers();
      return;
    }
    // A canvas blur can produce a native window-focus notification. For an
    // opted-in capture the host has already cancelled exactly the lost devices.
    if (origin === 'native-focus' && this.physical && ['record','branch','takeover'].includes(this.mode)) return;
    if (this.manualCapture || !['idle', 'live', 'record', 'branch', 'takeover'].includes(this.mode)) return;
    this.physical?.clear();
    this.game.store.releasePointers();
    const hadPhysicalInput = this.physicalHeld.size > 0;
    if (this.mode === 'takeover' && !this.capturePaused && !this.capturePauseRequest) {
      this.inputs = [];
      this.inputEffects.clear();
    } else {
      for (const action of this.physicalHeld) this.inputs.push({ action, pressed: false, cause: 'focus-lost' });
    }
    this.physicalHeld.clear();
    if (hadPhysicalInput || this.mode === 'takeover') this.notifyCaptureState();
  }

  private observe(value = this.game.store.value, attach = true): PlaytestState {
    const read = () => this.game.observe(value);
    const { native, assertions } = this.game.staged ? this.game.store.observe(read) : read();
    const storage = this.game.store.storageSnapshot(), pointers = this.game.store.activePointers();
    return { store: value as PlaytestObject, ...(storage && { storage }), ...(pointers && { pointers }),
      native: attach ? this.game.store.attachNative(native) : clone(native),
      assertions: this.game.staged ? clone(assertions) : assertions };
  }

  /** Native presenters can complete synchronously. React waits for its commit. */
  private present(state: StoreSnapshot<State>, success: () => void, failure: () => void, options: {
    native?: PlaytestNativeSnapshot; before?: () => void; projectState?: boolean;
  }) {
    const endProjection = this.game.store.beginProjection();
    this.mode = 'presenting';
    const failed = () => {
      endProjection();
      this.mode = 'failed';
      failure();
    };
    const completed = () => {
      try { success(); }
      catch { failed(); }
      finally { endProjection(); }
    };
    try {
      options.before?.();
      if (options.projectState) this.game.store.viewSnapshot(state as State);
      const result = this.game.restore!.present(state, options.native);
      if (result === undefined) completed();
      else void Promise.resolve(result).then(completed, failed);
    } catch { failed(); }
  }

  private liveCapabilities(): LiveStoreCapabilities {
    const qualified = !!this.game.staged && this.configured && (this.mode === 'idle' || this.mode === 'live');
    return { interpreted: true, pause: qualified, physics: qualified,
      pointers: qualified && this.game.contract.pointers === true,
      inputOnly: qualified && this.game.contract.inputFrames === true && !!this.game.applyInput };
  }

  private commandLive(command: LiveStoreCommand): LiveStoreWireResult {
    if (!this.initial) return liveStoreError('not_ready');
    const owner = command.owner;
    if (!owner) return liveStoreError('owner_changed');
    if (owner < this.liveOwner) return liveStoreError('owner_changed');
    if (owner !== this.liveOwner) {
      if (this.activeLiveOperation) this.completeLive('failed', 'project_step_failed');
      this.liveOwner = owner;
      this.liveOperationHead = 0;
      this.liveOperations.clear();
    }
    if (command.kind === 'read') {
      const store = this.game.store;
      const path = command.path ?? '';
      const value = selectStoreValue<PlaytestValue>(store.value as PlaytestObject, path);
      const json = value === undefined ? undefined : liveStoreJSON(value);
      if (value !== undefined && json === undefined) return liveStoreError('too_large');
      return {ok:true,result:{kind:'snapshot',owner,path,found:value !== undefined,step:this.settled,
        simulationStep:store.step,storeRevision:store.storeRevision,capabilities:this.liveCapabilities(),
        ...(this.game.contract.inputFrames && {inputTimeMs: this.inputTimeMs}),
        ...(this.livePaused && !this.activeLiveOperation && {paused: true}),
        history:store.settledHistoryPosition(), ...(json !== undefined && {json})}};
    }

    if (command.kind === 'history') {
      const { pruneEpoch, length } = this.game.store.settledHistoryPosition();
      const first = command.cursor?.index ?? 0, path = command.path ?? '';
      if (command.cursor && (command.cursor.pruneEpoch !== pruneEpoch || first > length))
        return liveStoreError('invalid_cursor');
      const entries:LiveStoreHistoryWireEntry[] = [];
      let remaining = MAX_LIVE_STORE_BYTES - 2;
      for (let index = first; index < Math.min(length,first + (command.limit ?? 8)); index++) {
        const entry = this.game.store.liveHistoryEntry(index,path);
        const encoded = entry && liveStoreJSON(entry,remaining);
        if (!encoded || !entry) {
          if (!entries.length) return liveStoreError('too_large');
          break;
        }
        remaining -= playtestBytes(encoded)+1;
        entries.push(entry);
      }
      return {ok:true,result:{kind:'history',owner,path,entries,length,next:{pruneEpoch,index:first+entries.length}}};
    }

    const operationId = command.operationId;
    const previous = this.liveOperations.get(operationId);
    if (command.kind === 'operation') return previous ? {ok:true,result:previous.receipt}
      : liveStoreError(operationId <= this.liveOperationHead ? 'operation_expired' : 'not_found');
    const mutation = command as LiveMutation;
    const until = mutation.kind === 'step' && mutation.until ? prepareCondition(mutation.until) : undefined;
    const intent = playtestJSON(until ? { ...mutation, until } : mutation);
    if (previous) return previous.intent === intent ? {ok:true,result:previous.receipt} : liveStoreError('operation_conflict');
    if (operationId <= this.liveOperationHead) return liveStoreError('operation_expired');
    const capabilities = this.liveCapabilities();
    if (!capabilities.pause) return liveStoreError('unsupported');
    if (this.activeLiveOperation || this.settling || this.pendingStep && mutation.kind !== 'pause') return liveStoreError('busy');

    let precheck;
    if (mutation.kind === 'step') {
      const { pointers } = mutation;
      if (pointers?.length && !capabilities.pointers) return liveStoreError('unsupported');
      if (!this.livePaused || mutation.inputOnly && !capabilities.inputOnly)
        return liveStoreError('not_ready');
      if (mutation.input?.some(edge => !this.game.contract.actions.includes(edge.action)) ||
        mutation.inputTimeMs !== undefined && (!this.game.contract.inputFrames || mutation.inputTimeMs < this.inputTimeMs) ||
        mutation.input?.length && mutation.input.length + this.inputs.length > MAX_PENDING_INPUTS ||
        this.step > Number.MAX_SAFE_INTEGER - mutation.steps)
        return liveStoreError('invalid_input');
      if (until && !playtestStepHasAction(mutation)) precheck = checkCondition(this.game.store.value as PlaytestObject, until);
      const store = this.game.store;
      if ((!precheck || precheck === 'wait') && !mutation.inputOnly
        && store.nextTickEffectCount + this.inputEffects.size + (pointers?.length ?? 0) > 64)
        return liveStoreError('invalid_input');
      if (pointers?.length) {
        // Never finish a human gesture or leave a scripted one for a physical release.
        if (store.hasPendingPointer || store.activePointers()?.length) return liveStoreError('busy');
        const logicalTouch = this.game.contract.version === 2;
        if (applyPointers([], pointers, logicalTouch)?.length !== 0 || !store.queuePointers(pointers, false, logicalTouch))
          return liveStoreError('invalid_input');
      }
    }
    const operation: LiveOperation = { intent, kind:mutation.kind, target: this.pendingStep?.step ?? this.settled, receipt: {kind:'operation',owner,operationId,
      from:this.settled,through:this.settled,simulationStep:this.game.store.step,paused:this.livePaused,status:'pending'} };
    this.liveOperationHead = operationId;
    this.liveOperations.set(operationId, operation);
    if (this.liveOperations.size > 64) this.liveOperations.delete(this.liveOperations.keys().next().value!);
    this.activeLiveOperation = operation;

    if (mutation.kind === 'pause' || mutation.kind === 'resume') {
      this.waitingForFirstInput = false;
      if (this.mode === 'idle') this.mode = 'live';
      if (!this.pendingStep) this.completeLive(mutation.kind === 'pause' ? 'paused' : 'resumed');
    } else if (mutation.kind === 'step') {
      operation.until = until;
      if (precheck === 'matched' || precheck === 'missing') this.completeLive(precheck === 'missing' ? 'path_missing' : 'matched');
      else {
        operation.target = this.settled + mutation.steps;
        operation.inputTimeMs = mutation.inputTimeMs ?? this.inputTimeMs;
        if (mutation.input?.length || mutation.pointers?.length)
          operation.firstInput = { at: this.inputs.length, keys: mutation.input ?? [], pointers: !!mutation.pointers?.length };
        if (mutation.inputOnly) this.consumeInputFrame(this.lastClock!);
        else {
          try {
            this.game.pause(false);
            operation.receipt = {...operation.receipt,paused:false};
          } catch { this.completeLive('failed','project_step_failed'); }
        }
      }
    }
    return {ok:true,result:operation.receipt};
  }

  private completeLive(status: LiveStoreOperation['status'], reason?: LiveStoreOperation['reason']) {
    const operation = this.activeLiveOperation;
    if (!operation) return;
    // Before the first step, the only queued pointers belong to this closed gesture.
    // No physical press was active at admission and paused previews reject new presses.
    if (operation.firstInput?.pointers) this.game.store.releasePointers(true);
    operation.firstInput = undefined;
    this.activeLiveOperation = undefined;
    this.livePaused = status !== 'resumed';
    operation.receipt = { ...operation.receipt, status, through:this.settled, simulationStep:this.game.store.step,
      paused:this.livePaused, ...(reason && {reason}) };
    try { this.game.pause(this.livePaused); }
    catch {
      this.livePaused = false;
      operation.receipt = {...operation.receipt, status:'failed',paused:false,reason:'project_step_failed'};
    }
  }

  private takeCheckpointHistory(message: PlaytestObject) {
    const history = message.stagedHistory === true
      ? this.checkpointHistoryParts.length && this.checkpointHistoryPosition === message.positionId ? this.checkpointHistoryParts.join('') : null
      : message.history;
    this.clearCheckpointHistory();
    return history;
  }

  private clearCheckpointHistory() {
    this.checkpointHistoryParts = [];
    this.checkpointHistorySize = 0;
    this.checkpointHistoryPosition = undefined;
  }

  private get canReplaceCheckpoint() {
    return this.game.contract.checkpointInPlace === true && !!this.game.staged && !!this.game.restore?.rebuild;
  }

  private markParked(frame: PlaytestFrame) {
    const checkpoint = this.game.store.captureCheckpoint(this.held);
    this.parkedFrame = frame;
    // Replay can reissue native effects even when the source has no checkpoint.
    this.parkedEffects = checkpoint.pending;
    this.mode = 'parked';
    return checkpoint;
  }

  private confirmCheckpoint(frame: PlaytestFrame, compareCommits: boolean) {
    const checkpoint = this.markParked(frame);
    this.covered = compareCommits ? this.game.store.storeHistory.getHistoryLength() : undefined;
    if (playtestJSON(checkpoint) !== playtestJSON(frame.checkpoint)
      || compareCommits && (this.takeoverRefusal() || playtestJSON(this.game.store.native) !== playtestJSON(frame.native)))
      throw Error('Checkpoint readback differs');
  }

  private takeoverRefusal({ initial, requireIdle, compareCommits }: {
    initial?: boolean; requireIdle?: boolean; compareCommits?: boolean;
  } = {}): string | undefined {
    const store = this.game.store, frame = this.parkedFrame;
    const expected = initial ? this.initial : frame;
    const changed = 'takeover-state-changed';
    try {
      if (!expected || this.activeLiveOperation || this.step !== this.settled || this.captureStep || this.storageWrite
        || (requireIdle || !initial) && (this.inputs.length || this.inputEffects.size)
        || requireIdle && store.hasPendingEffects || !store.matchesParkedStorage(expected.storage)
        || playtestJSON(store.value) !== playtestJSON(expected.store)) return changed;
      if (initial) {
        if (store.step || this.step) return changed;
      } else {
        if (!frame || frame.step !== this.step || store.step !== playtestSimulationStep(frame)
          || playtestJSON(store.activePointers() ?? null) !== playtestJSON(frame.pointers ?? null)) return changed;
        const pending = store.captureCheckpoint(this.held).pending;
        const parked = this.parkedEffects;
        if (!parked || parked.length !== pending.length || pending.some((effect, i) => effect !== parked[i])
          || frame.pointers && frame.pointers.length + pending.filter(effect => effect.name !== pointerEffect).length > 64)
          return changed;
      }
      if (compareCommits && this.covered === undefined
        || this.covered !== undefined && this.covered < store.storeHistory.getHistoryLength()
        || !store.hasRequiredHistory(this.game.contract.historyRequirement)) return 'checkpoint-history-insufficient';
    } catch { return changed; }
  }

  private get supportsTrial() {
    const { trial, contract, inputMap, store } = this.game;
    if (trial !== true || !this.canReplaceCheckpoint || !inputMap) return false;
    if (contract.stateVersion === PLAYTEST_TRIAL_STATE_VERSION)
      return inputMap.canvasPointers === true && store.hasMemoryStorage;
    return contract.stateVersion === 'counter-v1' && !contract.storage && !contract.pointers
      && inputMap.keys.Space === 'increment';
  }

  // Hold projection feedback closed across the asynchronous React commit and the Worker's draw fence.
  // The old Store, action state and replay window remain authoritative until the host commits.
  private async projectReplacement(frame: PlaytestFrame) {
    const state = snapshotStore(frame.store as State, this.game.store.value);
    const native = clone(frame.native);
    const presenter = this.game.restore!;
    const rebuilt = presenter.rebuild!(state, native);
    requireSynchronous(rebuilt, 'Playtest checkpoint rebuild');
    if (rebuilt === false) throw Error('Playtest checkpoint declined');
    this.game.store.viewSnapshot(state as State);
    await presenter.present(state, native);
    const observed = this.observe(state, false);
    if (playtestJSON([observed.store, observed.native, observed.assertions])
      !== playtestJSON([frame.store, frame.native, frame.assertions])) throw Error('Checkpoint readback differs');
  }

  private receivePhysicalInput(value: unknown): boolean {
    const map = this.game.inputMap;
    if (!map || this.manualCapture || this.streamFailed || !['record','branch','takeover'].includes(this.mode)
      || !validPlaytestInputEvidence(value, this.game.contract.actions, !!this.game.contract.pointers, true)) return false;
    const batch = value as PlaytestInputBatch;
    if (![...batch.samples, ...batch.held].every(s => s.action !== undefined
      ? map.keys[s.control] === s.action : map.canvasPointers)) return false;
    if (batch.handoff) {
      if (this.physical || batch.captureId <= this.physicalCapture) return false;
      this.physicalCapture = batch.captureId;
      this.physical = new PlaytestInputLifecycle(batch.source, batch.captureId);
      if (this.mode === 'takeover' && !this.capturePaused && !this.capturePauseRequest) {
        this.physical.restore(batch, this.parkedFrame?.inputEvidence);
        for (const action of this.physical.retained) this.physicalHeld.add(action);
        const initial = this.undoPointerTransfer;
        const handoff = this.game.store.releasePointers(true, new Set(this.physical.active.keys()));
        if (handoff) this.undoPointerTransfer = () => handoff() && (!initial || initial());
      }
    }
    const lifecycle = this.physical;
    if (!lifecycle || lifecycle.source !== batch.source || batch.captureId !== lifecycle.captureId) return false;
    if (lifecycle.pendingCount + batch.samples.length > 64) {
      this.streamFailed = true;
      this.emit('capture-ended', { through: this.settled, reason: 'input-capacity' });
      return false;
    }
    lifecycle.apply(batch, this.inputTimeMs, sample => {
      if (sample.action) {
        const before = this.inputs.length;
        this.input(sample.action, sample.phase === 'down');
        if (before === this.inputs.length) return false;
        if (sample.phase === 'cancel') this.inputs[this.inputs.length - 1].cause = 'focus-lost';
        return true;
      }
      return (sample.device === 'touch' || sample.device === 'mouse') && this.pointer({
        device: sample.device, id: sample.pointerId!, x: sample.x!, y: sample.y!, phase: sample.phase,
      });
    });
    return true;
  }

  command(packet: unknown): boolean {
    if (!isObject(packet)) return false;
    let message = packet;
    if (message.channel === PLAYTEST_CHANNEL + '/physical') return this.receivePhysicalInput(message.batch);
    if (message.channel === LIVE_STORE_CHANNEL) {
      if (!liveStoreSequence(message.request)) return false;
      const command = readLiveStoreCommand(message.command);
      const result = command ? this.commandLive(command) : liveStoreError('invalid_input');
      return this.game.publish({channel: LIVE_STORE_CHANNEL, kind: 'reply', request: message.request, result});
    }
    if (message.channel !== PLAYTEST_CHANNEL) return false;
    const command = message.command;
    const { contract } = this.game;
    const reject = (reason: string) => {
      if (contract.version === 2 && (command === 'checkpoint-history-chunk' || command === 'restore-checkpoint'
        || command === 'command-payload-part' || message.transferId !== undefined)) {
        this.commandParts.withdraw(this);
        this.clearCheckpointHistory();
      }
      return this.emit('rejected', { command, request: message.request ?? null, reason, step: this.step });
    };
    const acknowledge = (fields: object = {}) => this.emit('ack', { command, request: message.request ?? null, ...fields });
    if (message.contractVersion !== contract.version && (message.contractVersion !== undefined
      || contract.version === 2 && (command !== 'describe' || this.contractConfirmed))) {
      reject('incompatible-contract'); return true;
    }
    if (contract.version === 2 && (typeof message.request !== 'number' || !Number.isSafeInteger(message.request) || message.request < 1)) {
      reject('invalid-request'); return true;
    }
    if (!this.initial) { reject('baseline-unavailable'); return true; }
    this.contractConfirmed = true;
    if (this.trial && command !== 'describe') { reject('trial-active'); return true; }
    if (message.inputHandoff !== undefined && (command !== 'takeover' || message.inputHandoff !== 'script'
      || message.manual !== true || typeof message.request !== 'number' || !Number.isSafeInteger(message.request) || message.request < 1)) {
      reject('invalid-input-handoff'); return true;
    }
    if ((command === 'capture-step' || command === 'end-recording') && message.takeoverRequest !== this.takeoverRequest) {
      reject('stale-capture'); return true;
    }
    if (command === 'end-recording' && this.takeoverRequest !== undefined && this.captureStep) {
      reject('capture-input-pending'); return true;
    }
    if (command === 'command-payload-part' || message.transferId !== undefined) {
      if (this.game.contract.archiveProtocol !== 9) { reject('unsupported-transfer'); return true; }
      if (command === 'command-payload-part') {
        if (message.index === 0) this.commandDeadline = Date.now() + 30_000;
        if (Date.now() > this.commandDeadline || !this.commandParts.accept(this, message))
          reject('invalid-command-part');
        else acknowledge({ index: message.index });
        return true;
      }
      const body = this.commandParts.consumePayload(this, message.transferId, message.transferChecksum);
      if (Date.now() > this.commandDeadline || !isObject(body)) { reject('invalid-command-transfer'); return true; }
      if (command === 'restore-checkpoint' && isObject(message.frame) && body.step === message.frame.step)
        message = { ...message, frame: body };
      else if (command === 'source') message = { ...message, frames: [body] };
      else if (command === 'prepare') message = { ...message, initial: body };
      else if (command === 'view-frame') message = { ...message, store: body.store, native: body.native };
      else { reject('invalid-command-transfer'); return true; }
    }
    if (this.mode === 'presenting' && command !== 'describe') { reject('presentation-pending'); return true; }
    if (this.replacement && !['describe', 'commit-checkpoint', 'rollback-checkpoint'].includes(String(command))) {
      reject('checkpoint-pending'); return true;
    }
    if (['source', 'source-ready', 'source-failed'].includes(String(command)) && (message.positionId ?? 0) !== this.positionId) {
      reject('source-replaced'); return true;
    }
    if ((this.pendingStep || this.settling) && command !== 'describe' && command !== 'pause-replay' && command !== 'pause-capture'
      && command !== 'capture-state' && command !== 'capture-storage'
      && !(command === 'confirm-capture' && message.progress === true)
      && command !== 'set-replay-rate') { reject('step-settling'); return true; }
    if (this.mode === 'viewing' && command !== 'describe' && command !== 'view-frame') { reject('view-only'); return true; }
    if (contract.version === 2 && !contract.checkpointTakeover
      && (command === 'restore-checkpoint' || command === 'checkpoint-history-chunk')) {
      reject('checkpoint-unavailable'); return true;
    }
    if (contract.version === 2 && requiresCommitComparison(contract) && message.compareCommits !== true
      && (command === 'record' || command === 'takeover' || command === 'verify-parked-fork'
        || command === 'restore-checkpoint' || command === 'prepare' && message.mode !== 'candidate')) {
      reject('store-commit-comparison-required'); return true;
    }
    const rollingCapture = supportsPlaytestRetention(this.game.contract);
    switch (command) {
      case 'describe':
        acknowledge({ contract: this.game.contract, initial: this.initial, step: this.step, mode: this.mode, compareCommits: true,
          inputHandoff: 'script',
          ...(this.supportsTrial && { trial: true }),
          controlled: this.configured, playbackRate: this.playbackRate, captureSeek: true, capturePause: true,
          pendingEventCount: this.inputs.length + this.inputEffects.size,
          capturePaused: this.capturePaused, captureStorage: true, parkedDraw: true, checkpointHistory: true, takeoverValidation: true,
          ...(this.canReplaceCheckpoint && { checkpointInPlace: true, positionId: this.positionId,
            ...(this.replacement && { pendingPosition: this.replacement.id }) }),
          storeHistoryLength: this.game.store.settledHistoryPosition().length,
          storeHistoryDurationMs: this.game.store.storeHistory.retentionMs, ...(rollingCapture && { rollingCapture: true }) });
        break;
      case 'trial': {
        const initial = this.step === 0;
        if (!this.supportsTrial || !this.configured || this.compareModel || this.livePaused
          || this.mode !== (initial ? 'idle' : 'parked') || message.step !== this.step) {
          reject('trial-unavailable'); break;
        }
        const reason = this.takeoverRefusal({ initial, requireIdle: true });
        if (reason) { reject(reason); break; }
        if (!initial) {
          this.game.store.releasePointers(true);
          this.transfer = true;
          this.mode = 'live';
        }
        this.trial = this.waitingForFirstInput = true;
        this.game.pause(true);
        acknowledge({ trial: true, step: this.step });
        break;
      }
      case 'seed-storage': {
        if (this.mode !== 'idle' || this.step || this.inputs.length || this.inputEffects.size
          || this.game.contract.storage !== true || !validPlaytestStorage(message.storage)
          || this.game.contract.scopedStorage && !validScopedStorage(message.storage)) {
          reject('storage-unavailable'); break;
        }
        const previous = this.game.store.value;
        this.game.store.seedStorage(message.storage);
        if (this.game.store.value !== previous) {
          requireSynchronous(this.game.staged?.apply?.(this.game.store.value), 'Initial scene projection');
          this.initial = JSON.parse(playtestJSON(this.observe())) as PlaytestState;
        } else this.initial = { ...this.initial, storage: this.game.store.storageSnapshot() };
        acknowledge({ step: 0 });
        break;
      }
      case 'view-frame': {
        const presenter = this.game.restore;
        const { step, store, native } = message;
        if (this.game.contract.checkpointVersion !== 1 || !presenter || !this.configured
          || (this.mode !== 'idle' && this.mode !== 'viewing') || this.step || this.inputs.length || this.inputEffects.size
          || typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0
          || !isObject(store) || native !== undefined && !isObject(native)) { reject('view-unavailable'); break; }
        try {
          const state = clone(store);
          if (!presenter.validate(state)) { reject('view-unavailable'); break; }
          this.game.pause(true);
          this.present(state as StoreSnapshot<State>, () => {
            this.mode = 'viewing';
            acknowledge({ step, afterDraw: true });
          }, () => reject('view-failed'), { native: native === undefined ? undefined : clone(native), projectState: !!this.game.staged });
        } catch {
          this.mode = 'failed';
          reject('view-failed');
        }
        break;
      }
      // The driver remains parked throughout the host transaction. Neither a live
      // input nor a simulation tick can alter this checked projection before takeover.
      case 'verify-parked-fork': {
        const frame = this.parkedFrame;
        if (this.mode !== 'parked' || this.compareModel || this.step !== message.step || frame?.step !== this.step
          || (message.positionId === undefined ? 0 : message.positionId) !== this.positionId
          || this.inputs.length || this.inputEffects.size || this.captureStep || this.storageWrite || this.game.store.hasPendingEffects) {
          reject('fork-unavailable'); break;
        }
        const reason = this.takeoverRefusal({ requireIdle: true, compareCommits: message.compareCommits === true });
        if (reason) { reject(reason === 'takeover-state-changed' ? 'fork-state-changed' : reason); break; }
        acknowledge({ step: this.step, mode: this.mode, positionId: this.positionId,
          ...(message.compareCommits === true && { compareCommits: true }) });
        break;
      }
      case 'present-parked':
        if (this.mode !== 'parked' || message.step !== this.step || !this.parkedFrame) { reject('not-parked'); break; }
        acknowledge({ step: this.step, afterDraw: true });
        break;
      case 'checkpoint-history-chunk': {
        const { chunk, index, positionId } = message;
        if (!['idle', 'parked'].includes(this.mode) || typeof chunk !== 'string' || !chunk.length
          || positionId !== undefined && (typeof positionId !== 'number' || !Number.isSafeInteger(positionId)
            || positionId <= this.lastPositionRequest || !this.canReplaceCheckpoint)
          || chunk.length > CHECKPOINT_HISTORY_CHUNK_CHARS || !Number.isSafeInteger(index)) {
          reject('checkpoint-history-unavailable'); break;
        }
        if (index === 0) {
          this.checkpointHistoryPosition = positionId;
          this.checkpointHistoryParts = [];
          this.checkpointHistorySize = 0;
        }
        const size = playtestBytes(chunk);
        if (positionId !== this.checkpointHistoryPosition || index !== this.checkpointHistoryParts.length
          || size + this.checkpointHistorySize > MAX_CHECKPOINT_HISTORY_BYTES) {
          reject('invalid-checkpoint-history'); break;
        }
        this.checkpointHistoryParts.push(chunk);
        this.checkpointHistorySize += size;
        acknowledge(positionId === undefined ? {} : { positionId });
        break;
      }
      case 'rollback-checkpoint': {
        const previous = this.replacement;
        if (!previous || previous.id !== message.positionId || previous.origin.step !== message.step) {
          reject('checkpoint-unavailable'); break;
        }
        this.mode = 'presenting';
        void this.projectReplacement(previous.origin).then(() => {
          previous.endProjection();
          this.replacement = undefined;
          this.mode = 'parked';
          acknowledge({ step: this.step, afterDraw: true, positionId: previous.id });
        }, () => {
          previous.endProjection();
          this.replacement = undefined;
          this.mode = 'failed';
          reject('checkpoint-rollback-failed');
        });
        break;
      }
      case 'commit-checkpoint': {
        const replacement = this.replacement;
        if (!replacement?.ready || replacement.id !== message.positionId || !this.configured) {
          reject('checkpoint-unavailable'); break;
        }
        const { frame, steps, id } = replacement;
        // A failed external KV commit can leave the host in an unknown state. Retire this run.
        try {
          replacement.install();
          this.held = new Set(frame.checkpoint!.heldOrder);
          this.physicalHeld.clear();
          this.source = [];
          this.sourceEnd = steps;
          this.inputTimeMs = frame.inputTimeMs ?? 0;
          this.simulationTimeMs = playtestSimulationTimeMs(frame);
          this.step = this.settled = this.sourceThrough = this.target = frame.step;
          this.verifiedThrough = 0;
          this.fast = this.single = this.pauseReplay = this.replayGate = this.transfer = false;
          this.playbackRate = 1;
          this.applied = [];
          this.effects = [];
          this.positionId = id;
          this.confirmCheckpoint(frame, replacement.compareCommits);
        } catch {
          this.mode = 'failed';
          reject('checkpoint-commit-failed'); break;
        } finally {
          this.replacement = undefined;
          replacement.endProjection();
        }
        acknowledge({ step: frame.step, positionId: id, ...(replacement.compareCommits && { compareCommits: true }) });
        break;
      }
      case 'restore-checkpoint': {
        const presenter = this.game.restore;
        const { frame, steps } = message;
        const staged = this.checkpointHistoryParts.length > 0;
        const rawHistory = this.takeCheckpointHistory(message);
        if (contract.version === 2 && (staged || message.stagedHistory === true || message.historyChecksum !== undefined)
          && (message.stagedHistory !== true || typeof rawHistory !== 'string' || message.historyChecksum !== frameChecksum([rawHistory]))) {
          reject('invalid-checkpoint-history'); break;
        }
        const compareCommits = message.compareCommits === true;
        if (compareCommits && playtestJSON(this.initial.store) !== playtestJSON(this.game.store.storeHistory.getInitialState())) {
          reject('baseline-differs'); break;
        }
        const history = rawHistory === undefined ? undefined : CheckpointHistory.read(rawHistory) ?? null;
        if (isObject(frame) && typeof frame.step === 'number') {
          const error = checkpointHistoryError(contract.historyRequirement, history, frame.step, this.game.store.storeHistory.retentionMs,
            contract.variableDelta ? undefined : typeof frame.simulationStep === 'number' ? frame.simulationStep : frame.step,
            compareCommits ? this.initial.store : undefined, { contractVersion: contract.version, expectedFrameId: message.expectedFrameId });
          if (error) { reject(error); break; }
        }
        if (message.positionId !== undefined) {
          const id = message.positionId, origin = this.parkedFrame;
          if (!this.canReplaceCheckpoint || !this.configured || !presenter || this.mode !== 'parked'
            || this.compareModel || this.captureStep || this.storageWrite || this.inputs.length || this.inputEffects.size
            || this.activeLiveOperation || this.step !== this.settled || !origin || origin.step !== this.step
            || message.fromStep !== this.step || message.previousPosition !== this.positionId
            || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= this.lastPositionRequest
            || !isObject(frame) || typeof frame.step !== 'number' || typeof steps !== 'number' || !Number.isSafeInteger(steps)
            || steps < frame.step || !validPlaytestFrame(frame, this.game.contract, frame.step)
            || !validPlaytestCheckpoint(frame, this.game.contract) || !validPlaytestCheckpoint(origin, this.game.contract)) {
            reject('checkpoint-unavailable'); break;
          }
          this.lastPositionRequest = id;
          try {
            const next = clone(frame);
            if (!presenter.validate(next.store)) { reject('checkpoint-unavailable'); break; }
            const install = this.game.store[replaceParkedCheckpoint](playtestSimulationStep(next), next.store as State,
              next.checkpoint!, next.native, next.storage, next.pointers, history, playtestSimulationTimeMs(next));
            this.game.pause(true);
            const endProjection = this.game.store.beginProjection();
            this.replacement = { id, origin, frame: next, steps, install, endProjection, ready: false, compareCommits };
            this.mode = 'presenting';
            void this.projectReplacement(next).then(() => {
              this.replacement!.ready = true;
              this.mode = 'parked';
              acknowledge({ step: next.step, afterDraw: true, positionId: id, ...(compareCommits && { compareCommits: true }) });
            }, () => {
              this.mode = 'parked';
              reject('checkpoint-failed');
            });
          } catch { reject('checkpoint-unavailable'); }
          break;
        }
        if (this.game.contract.checkpointVersion !== 1 || !presenter || !this.configured
          || this.mode !== 'idle' || this.step || this.inputs.length || this.inputEffects.size
          || !isObject(frame) || typeof frame.step !== 'number' || typeof steps !== 'number'
          || !Number.isSafeInteger(steps) || steps < frame.step
          || !validPlaytestFrame(frame, this.game.contract, frame.step) || !validPlaytestCheckpoint(frame, this.game.contract)) {
          reject('checkpoint-unavailable'); break;
        }
        try {
          if (!presenter.validate(frame.store)) { reject('checkpoint-unavailable'); break; }
          this.game.pause(true);
          const state = snapshotStore(frame.store as State, this.game.store.value);
          const native = clone(frame.native);
          const held = new Set(frame.checkpoint!.heldOrder);
          let declined = false;
          this.present(state, () => {
            const observed = this.observe(state, !this.game.staged);
            const expected = { store: frame.store, native: frame.native, assertions: frame.assertions };
            const { storage: _storage, pointers: _pointers, ...observedState } = observed;
            if (playtestJSON(observedState) !== playtestJSON(expected)) throw Error('Checkpoint readback differs');
            if (this.game.staged)
              this.game.store.restoreCheckpoint(playtestSimulationStep(frame), frame.store as State, frame.checkpoint!, observed.native, frame.storage, frame.pointers, history, playtestSimulationTimeMs(frame));
            this.held = held;
            this.step = this.settled = this.sourceThrough = frame.step;
            this.inputTimeMs = frame.inputTimeMs ?? 0;
            this.simulationTimeMs = playtestSimulationTimeMs(frame);
            this.sourceEnd = steps;
            this.confirmCheckpoint(frame, compareCommits);
            acknowledge({ step: this.step, afterDraw: true, ...(compareCommits && { compareCommits: true }) });
          }, () => reject(declined ? 'checkpoint-unavailable' : 'checkpoint-failed'), {
            native, projectState: !!this.game.staged,
            before: () => {
              const rebuilt = presenter.rebuild?.(state, native);
              requireSynchronous(rebuilt, 'Playtest checkpoint rebuild');
              if (rebuilt === false) {
                declined = true;
                throw Error('Project requires input replay at this step');
              }
              if (!this.game.staged) this.game.store.restoreCheckpoint(playtestSimulationStep(frame), frame.store as State, frame.checkpoint!, undefined, frame.storage, frame.pointers, history, playtestSimulationTimeMs(frame));
            },
          });
        } catch {
          this.mode = 'failed';
          reject('checkpoint-failed');
        }
        break;
      }
      case 'record': {
        if (this.step || this.mode !== 'idle') { reject('recording-needs-new-run'); break; }
        if (!this.configured) { reject('unqualified-clock'); break; }
        if (message.rolling === true && !rollingCapture) { reject('rolling-capture-unavailable'); break; }
        const compareCommits = message.compareCommits === true;
        if (compareCommits && !this.game.store.hasOriginalHistory(this.initial.store)) {
          reject('baseline-differs'); break;
        }
        const refusal = this.takeoverRefusal({ initial: true });
        if (refusal) { reject(refusal); break; }
        this.captureLimit = message.rolling === true ? Number.MAX_SAFE_INTEGER : MAX_PLAYTEST_STEPS;
        this.mode = 'record';
        this.covered = compareCommits ? 1 : undefined;
        this.armCommitBarrier(message);
        this.manualCapture = message.manual === true;
        this.waitingForFirstInput = !this.manualCapture;
        if (this.manualCapture) {
          this.inputs = [];
          this.physicalHeld.clear();
          this.inputEffects.clear();
        }
        this.game.pause(true);
        acknowledge({ ...(compareCommits && { compareCommits: true }), ...(this.manualCapture ? { manual: true }
          : validPlaytestInputMap(this.game.inputMap) ? { inputMap: this.game.inputMap } : {}) });
        break;
      }
      case 'read-storage': {
        const { scope, key } = message;
        if (!this.game.contract.scopedStorage || typeof scope !== 'string' || !idPattern.test(scope)
          || key !== undefined && (typeof key !== 'string' || !idPattern.test(key))) { reject('storage-unavailable'); break; }
        const storage = this.game.store.storageScope(scope);
        const value = typeof key === 'string' ? storage.get(key) : undefined;
        acknowledge({ step: this.settled, ...(key === undefined ? { keys: storage.keys() } : {
          found: value !== undefined, ...(value === undefined ? {} : { value }),
        }) });
        break;
      }
      case 'confirm-capture': {
        if (message.progress === true) {
          const step = message.step;
          if (this.confirmedCaptureStep === undefined || typeof step !== 'number' || !Number.isSafeInteger(step)
            || step <= this.confirmedCaptureStep || step > this.settled || step % 16 !== 0
            || this.waitingCommit !== undefined && step >= this.waitingCommit) {
            reject('capture-commit-changed'); break;
          }
          this.confirmedCaptureStep = step;
          acknowledge({ step });
          break;
        }
        if (!this.waitingCommit || message.step !== this.waitingCommit || this.waitingCommit !== this.settled) {
          reject('capture-commit-changed'); break;
        }
        try { this.game.store.confirmCaptureStorage(); }
        catch { reject('capture-storage-conflict'); break; }
        this.waitingCommit = undefined;
        this.firstCommitBarrier = false;
        if (this.confirmedCaptureStep !== undefined) this.confirmedCaptureStep = this.settled;
        acknowledge({ step: this.settled });
        if (!this.capturePaused && !this.capturePauseRequest && !this.waitingForFirstInput) this.game.pause(false);
        this.flushStorageWrite();
        break;
      }
      case 'capture-storage': {
        const { request, changes } = message;
        if (!this.configured || !this.game.contract.inputFrames || !this.game.contract.scopedStorage || !this.lastClock
          || this.manualCapture || this.streamFailed || !['record', 'branch', 'takeover'].includes(this.mode)
          || this.step >= this.captureLimit || this.storageWrite || this.captureStep) {
          reject('capture-storage-unavailable'); break;
        }
        if (typeof request !== 'number' || !Number.isSafeInteger(request) || request < 1 || !playtestList(changes, 24)
          || !changes.length || !changes.every(validStorageChange)) {
          reject('invalid-storage-write'); break;
        }
        this.storageWrite = { request, effects: changes.map(change => ({ kind: 'external', name: storageEffect, value: clone(change) })) };
        if (!this.pendingStep && !this.settling) this.flushStorageWrite();
        break;
      }
      case 'capture-step':
      case 'capture-input-frame': {
        const live = command === 'capture-input-frame';
        if ((live ? this.manualCapture || !this.capturePaused || this.capturePauseRequest : !this.manualCapture)
          || !['record', 'branch', 'takeover'].includes(this.mode) || this.streamFailed || !this.configured
          || this.captureStep || this.waitingCommit) { reject('capture-step-unavailable'); break; }
        const { advance, request } = message;
        const logicalTouch = !live && this.game.contract.version === 2;
        if (typeof request !== 'number' || !Number.isSafeInteger(request) || request < 1 || !validPlaytestStep(advance, logicalTouch)
          || advance.steps > this.captureLimit - this.step || advance.input?.some(edge => !this.game.contract.actions.includes(edge.action))
          || advance.storage?.length && !this.game.contract.scopedStorage
          || advance.deltaMs !== undefined && !this.game.contract.variableDelta
          || live && (!advance.inputOnly || this.inputs.length + (advance.input?.length ?? 0) > MAX_PENDING_INPUTS)) {
          reject('invalid-capture-step'); break;
        }
        if (advance.inputOnly && (!this.game.contract.inputFrames || !this.lastClock)) { reject('input-frame-unavailable'); break; }
        if (advance.inputTimeMs !== undefined && (!this.game.contract.inputFrames || advance.inputTimeMs < this.inputTimeMs)) {
          reject('invalid-input-time'); break;
        }
        let input = advance.input ?? [];
        if (this.takeoverRequest !== undefined) {
          if (message.fromStep !== this.step) { reject('stale-step'); break; }
          // Test the entire batch against inherited holds before admitting any pointer.
          const held = new Set(this.held);
          input = input.filter(({ action, pressed }) => {
            if (held.has(action) === pressed) return false;
            if (pressed) held.add(action);
            else held.delete(action);
            return true;
          });
        }
        // A clock-only request can also consume live input or releases from takeover.
        if (advance.inputOnly && !this.game.applyInput && (input.length || advance.pointers?.length
          || live && this.inputs.length || this.game.store.hasPendingPointer || this.takeoverReleases().length)) {
          reject('input-frame-unavailable'); break;
        }
        // Check the combined first frame before mutating the pointer or keyboard queues.
        // Input-only frames consume queued pointers, but defer timers and other pending effects.
        if (!advance.inputOnly && this.game.store.nextTickEffectCount + this.inputEffects.size
            + (advance.pointers?.length ?? 0) + (advance.storage?.length ?? 0) > 64
          || !live && this.transfer && this.takeoverRequest === undefined && this.held.size + input.length > 64) {
          reject('input-capacity'); break;
        }
        if (advance.pointers?.length && !this.game.store.queuePointers(advance.pointers, false, logicalTouch)) {
          reject('invalid-pointer-sequence'); break;
        }
        if (!live) this.inputs = [];
        else this.physical?.override(advance.input?.map(edge => edge.action) ?? [], advance.pointers?.map(pointerIdentity) ?? []);
        this.queueScriptedInput(input);
        if (live && this.waitingForFirstInput && this.hasInput()) this.waitingForFirstInput = false;
        this.storageChanges = (advance.storage ?? []).map(change => ({ kind: 'external', name: storageEffect, value: change }));
        this.captureStep = { request, command, end: this.step + advance.steps, inputTimeMs: advance.inputTimeMs, deltaMs: advance.deltaMs,
          ...(advance.until && { until: prepareCondition(advance.until) }) };
        if (this.mode === 'takeover') { this.mode = 'branch'; this.transfer = true; }
        if (this.transfer) this.emit('started-branch', { step: this.step });
        if (advance.inputOnly) this.consumeInputFrame(this.lastClock!);
        else { this.setPhysicsDelta(advance.deltaMs); this.game.pause(false); }
        break;
      }
      case 'capture-state':
      case 'pause-capture':
      case 'resume-capture': {
        if (!['record', 'branch', 'takeover'].includes(this.mode) || this.manualCapture || this.streamFailed) {
          reject('capture-not-active'); break;
        }
        if (command === 'capture-state') {
          const captureStatus: PlaytestCaptureStatus = this.capturePaused ? 'paused' : this.capturePauseRequest ? 'pausing'
            : this.mode === 'takeover' || this.waitingForFirstInput ? 'waiting-input' : 'recording';
          // The current solve has already consumed its input even before its frame is published.
          const pendingEventCount = this.inputs.length - (this.pendingStep?.consumedInput ?? 0)
            + this.inputEffects.size + this.game.store.pendingEffectCount;
          acknowledge({ step: this.settled, captureStatus, pendingEventCount });
          break;
        }
        if (this.capturePauseRequest) { reject('capture-pause-pending'); break; }
        if (command === 'pause-capture') {
          this.physical?.releaseRestored(sample => {
            if (sample.action) {
              if (this.mode === 'takeover') {
                this.physicalHeld.delete(sample.action);
                this.physical!.retained.delete(sample.action);
              } else this.input(sample.action, false);
            } else if (sample.device === 'mouse' || sample.device === 'touch') {
              this.pointer({device:sample.device,id:sample.pointerId!,phase:'cancel',x:sample.x!,y:sample.y!});
            }
          });
          this.capturePauseRequest = { request: message.request ?? null };
          this.notifyCaptureState();
          // Preserve the native solve and publish its frame before acknowledging the pause.
          if (!this.pendingStep && !this.settling && this.step === this.settled) this.settleCapturePause();
          break;
        }
        if (this.capturePaused) {
          this.capturePaused = false;
          if (!this.waitingCommit && this.mode !== 'takeover' && !this.waitingForFirstInput) this.game.pause(false);
        }
        acknowledge({ step: this.settled, capturePaused: false });
        break;
      }
      case 'end-recording':
        if (this.waitingCommit && message.cancelCommit !== true) { reject('capture-commit-pending'); break; }
        if (message.forSeek === true) {
          if (!['record', 'branch', 'takeover'].includes(this.mode)) { reject('capture-not-active'); break; }
          if (this.step !== this.settled) { reject('step-settling'); break; }
          if (this.inputs.length || this.inputEffects.size || this.captureStep || this.storageWrite || this.game.store.hasPendingEffects) {
            reject('capture-input-pending'); break;
          }
          this.closeCommitBarrier();
          this.manualCapture = this.transfer = this.waitingForFirstInput = false;
          this.capturePaused = false;
          this.mode = 'parked';
          this.physical = undefined;
          this.game.pause(true);
          acknowledge({ step: this.settled, captureSeek: true });
          break;
        }
        if (this.mode === 'record' || this.mode === 'branch') {
          if (this.manualCapture) this.endManualCapture('recording-ended', false);
          this.mode = 'live';
          if (this.waitingCommit || this.capturePaused || this.game.store.step === 0 && this.waitingForFirstInput) {
            this.waitingForFirstInput = false;
            this.game.pause(false);
          }
        }
        if (this.mode === 'takeover') {
          if (this.undoPointerTransfer && this.parkedEffects && !this.undoPointerTransfer()) this.parkedEffects = undefined;
          this.undoPointerTransfer = undefined;
          this.inputs = [];
          this.physicalHeld.clear();
          this.inputEffects.clear();
          this.mode = 'parked';
        }
        this.closeCommitBarrier();
        this.capturePaused = false;
        this.physical = undefined;
        this.flushStorageWrite('recording-ended');
        acknowledge({ step: this.settled });
        break;
      case 'prepare':
        if (this.step || this.mode !== 'idle') { reject('replay-needs-new-run'); break; }
        if (!validPlaytestContract(message.contract) || (message.mode === 'candidate'
          ? !compatiblePlaytestCandidate(message.contract, this.game.contract)
          : playtestJSON(message.contract) !== playtestJSON(this.game.contract))) { reject('incompatible-contract'); break; }
        if (message.mode !== 'candidate' && (playtestJSON(message.initial) !== playtestJSON(this.initial)
          || message.compareCommits === true && !this.game.store.hasOriginalHistory(this.initial.store))) {
          reject('baseline-differs'); break;
        }
        if (!this.configured) { reject('unqualified-clock'); break; }
        if (typeof message.steps !== 'number' || !Number.isSafeInteger(message.steps)
          || message.steps < 1 || message.steps > MAX_PLAYTEST_STEPS) { reject('source-range'); break; }
        this.sourceEnd = message.steps;
        this.inputs = [];
        this.physicalHeld.clear();
        this.inputEffects.clear();
        this.mode = 'preparing';
        this.game.pause(true);
        this.compareModel = message.mode === 'candidate';
        this.covered = message.compareCommits === true && !this.compareModel ? 1 : undefined;
        acknowledge({ streaming: true, ...(this.covered !== undefined && { compareCommits: true }) });
        break;
      case 'source': {
        if (!['preparing', 'buffering'].includes(this.mode) || !Array.isArray(message.frames) || !message.frames.length || message.frames.length > 32) {
          reject('invalid-source-batch'); break;
        }
        const start = this.sourceThrough + 1;
        const frames = message.frames;
        const tail = this.source.at(-1);
        let simulationStep = tail ? playtestSimulationStep(tail) : this.game.store.step;
        let inputTimeMs = tail?.inputTimeMs ?? this.inputTimeMs;
        let simulationTimeMs = tail ? playtestSimulationTimeMs(tail) : this.simulationTimeMs;
        if (!frames.every((frame, index) => {
          if (!validPlaytestFrame(frame, this.game.contract, start + index)
            || !followsPlaytestFrame(frame, simulationStep, inputTimeMs, simulationTimeMs)) return false;
          simulationStep = playtestSimulationStep(frame);
          simulationTimeMs = playtestSimulationTimeMs(frame);
          inputTimeMs = frame.inputTimeMs ?? 0;
          return true;
        })) {
          reject('source-gap'); break;
        }
        // A v9 transfer already validated one frame against CAPTURE_FRAME_BYTES.
        if (this.source.length + frames.length > 32 || this.sourceThrough + frames.length > this.sourceEnd
          || message.transferId === undefined && playtestBytes(JSON.stringify(frames)) > 192 * 1024) {
          reject('source-capacity'); break;
        }
        this.source.push(...frames as unknown as PlaytestFrame[]);
        this.sourceThrough += frames.length;
        acknowledge({ step: this.sourceThrough });
        break;
      }
      case 'seek':
        if (this.mode !== 'preparing' || typeof message.step !== 'number' || !Number.isSafeInteger(message.step)
            || message.step < 1 || message.step > this.sourceEnd || !this.source.length) {
          reject('source-range'); break;
        }
        this.target = message.step;
        this.fast = message.fast !== false;
        this.single = message.single === true;
        this.startReplay();
        acknowledge();
        break;
      case 'resume':
        if (this.mode !== 'parked' || this.step >= this.sourceEnd) { reject('source-ended'); break; }
        if (!this.parkedEffects) { reject('takeover-state-changed'); break; }
        this.target = this.sourceEnd;
        this.fast = false;
        this.startReplay();
        acknowledge();
        break;
      case 'pause-replay':
        if (this.compareModel || this.mode !== 'replay' && this.mode !== 'buffering') { reject('replay-not-playing'); break; }
        this.pauseReplay = true;
        acknowledge();
        break;
      case 'set-replay-rate':
        if (this.compareModel || !['idle', 'preparing', 'parked', 'replay', 'buffering'].includes(this.mode)) {
          reject('replay-rate-unavailable'); break;
        }
        if (!isPlaytestReplayRate(message.rate)) { reject('invalid-replay-rate'); break; }
        if (this.playbackRate !== message.rate) {
          this.playbackRate = message.rate;
          this.replayAnchor = { ms: Date.now(), step: this.game.store.step, simulationTimeMs: this.simulationTimeMs };
        }
        acknowledge({ playbackRate: this.playbackRate });
        break;
      case 'source-ready':
        if (this.mode !== 'buffering' || !this.source.length) { reject('source-range'); break; }
        this.startReplay();
        acknowledge();
        break;
      case 'source-failed':
        if (this.mode === 'buffering') this.fail(typeof message.reason === 'string' ? message.reason : 'source-unavailable');
        acknowledge();
        break;
      case 'takeover': {
        const script = message.inputHandoff === 'script';
        if (this.mode !== 'parked' || this.compareModel || script && !this.step
          || (message.positionId === undefined ? 0 : message.positionId) !== this.positionId
          || (script || this.positionId !== 0 || message.step !== undefined) && message.step !== this.step) {
          reject('takeover-unavailable'); break;
        }
        if (script && this.parkedEffects?.some(effect => effect.name === pointerEffect)) {
          reject('capture-input-pending'); break;
        }
        if (message.manual === true && !this.configured) { reject('unqualified-clock'); break; }
        if (message.rolling === true && !rollingCapture) { reject('rolling-capture-unavailable'); break; }
        const limit = message.rolling === true ? Number.MAX_SAFE_INTEGER : MAX_PLAYTEST_STEPS;
        if (this.step >= limit) { reject('step-capacity'); break; }
        const refusal = this.takeoverRefusal({ compareCommits: message.compareCommits === true });
        if (refusal) { reject(refusal); break; }
        this.captureLimit = limit;
        this.armCommitBarrier(message);
        this.inputs = [];
        this.physicalHeld.clear();
        this.physical = undefined;
        this.physicalClock = undefined;
        this.takeoverRequest = script ? Number(message.request) : undefined;
        const undo = script ? undefined : this.game.store.releasePointers(true);
        const position = { step: this.step, positionId: this.positionId, ...(message.compareCommits === true && { compareCommits: true }) };
        if (message.manual === true) {
          this.manualCapture = true;
          this.transfer = true;
          this.mode = 'branch';
          acknowledge({ ...position, manual: true, ...(script && { inputHandoff: 'script' }) });
        } else {
          this.undoPointerTransfer = undo;
          this.mode = 'takeover';
          acknowledge({ ...position, ...(validPlaytestInputMap(this.game.inputMap) && { inputMap: this.game.inputMap }) });
        }
        break;
      }
      default:
        reject('unsupported-command');
    }
    return true;
  }

  private setPhysicsDelta(deltaMs = defaultDeltaMs) {
    const scale = deltaMs / defaultDeltaMs;
    if (!this.game.contract.variableDelta || scale === this.physicsScale) return;
    this.game.setPhysicsTimeScale!(scale);
    this.physicsScale = scale;
  }

  private startReplay() {
    if (this.source.length) {
      this.mode = 'replay';
      this.replayAnchor = { ms: Date.now(), step: this.game.store.step, simulationTimeMs: this.simulationTimeMs };
      if (this.source[0].kind === 'input-only') this.drainInputReplay();
      else { this.setPhysicsDelta(this.source[0].deltaMs); this.game.pause(false); }
    } else {
      this.mode = 'buffering';
      this.setPhysicsDelta();
      this.game.pause(true);
      if (!this.emit('source-needed', { step: this.step, through: Math.min(this.target, this.step + 32), verifiedThrough: this.verifiedThrough })) this.fail('transport-capacity');
    }
  }

  budget(): number {
    if (this.captureStep || this.activeLiveOperation && this.activeLiveOperation.target > this.settled) return 1;
    if (this.mode !== 'replay') return 0;
    const variable = this.game.contract.variableDelta === true;
    if (this.single || this.fast) return Math.min(this.target - this.step, this.source.length, this.single || variable ? 1 : 24);
    if (!variable && this.playbackRate === 1) return 0;
    const now = Date.now();
    if (now < this.replayAnchor.ms) this.replayAnchor = { ms: now, step: this.game.store.step, simulationTimeMs: this.simulationTimeMs };
    const elapsed = (now - this.replayAnchor.ms) * this.playbackRate;
    if (variable) {
      if (this.source.length && playtestSimulationTimeMs(this.source[0]) <= this.replayAnchor.simulationTimeMs + elapsed) return 1;
    } else {
      const due = Math.floor(elapsed * PLAYTEST_TICK_RATE / 1000) - (this.game.store.step - this.replayAnchor.step);
      if (due > 0) return Math.min(due, this.target - this.step, this.source.length, 24);
    }
    // A positive budget reserves one native tick. Holding the tree through its solve leaves the world unchanged.
    this.replayGate = true;
    this.game.pause(true);
    return 1;
  }

  advance(delta: number) {
    if (this.trial && this.waitingForFirstInput && !this.hasInput()) return;
    if (this.waitingCommit || this.replayGate || this.settling || this.capturePaused || this.capturePauseRequest || !this.initial
      || ['presenting', 'viewing', 'preparing', 'buffering', 'parked', 'takeover', 'failed'].includes(this.mode)) return;
    if (this.manualCapture && !this.captureStep) return;
    if (this.livePaused && (!this.activeLiveOperation || this.activeLiveOperation.target <= this.settled)) return;
    if (this.step === 0 && this.mode !== 'replay' && !this.captureStep && !this.activeLiveOperation && !this.hasInput()) return;
    if (this.mode === 'idle') this.mode = 'live';
    if (this.step >= this.captureLimit && (this.mode === 'record' || this.mode === 'branch')) {
      this.closeCommitBarrier();
      this.emit('capture-ended', { through: this.settled, reason: 'step-capacity' });
      this.mode = 'live';
    }
    if (this.step === Number.MAX_SAFE_INTEGER) { this.game.pause(true); return; }
    if (this.pendingStep) { this.failStep('controlled-step-unsettled'); return; }
    const source = this.mode === 'replay' ? this.source[0] : undefined;
    if (source?.kind === 'input-only') { this.fail('input-frame-not-settled'); return; }
    const staged = this.game.staged;
    // A preview without a settle hook cannot safely run a physics writeback.
    if (staged?.writeback && !this.configured) { this.failStep('unqualified-clock'); return; }
    const pending = this.prepareInput(this.game.store.step + 1, source);
    const { input, held, simulationStep } = pending;
    if (this.game.contract.variableDelta && Math.abs(delta * 1000 - pending.deltaMs) > 1e-6) {
      this.failStep('physics-delta-unconfirmed');
      return;
    }
    if (staged) this.pendingStep = pending;
    else this.acceptStep(pending);
    try {
      const effects = [...this.inputEffects.values(), ...this.takeStorageChanges()];
      this.inputEffects.clear();
      this.game.store.begin(simulationStep, source?.effects, effects);
      const historyDelta = this.game.contract.variableDelta ? pending.deltaMs : undefined;
      if (!staged) {
        const result = this.game.store.withGameplayReads(historyDelta, () => this.game.advance(simulationStep,
          input, held, delta, this.game.contract.inputFrames ? pending.inputTimeMs : undefined,
          pending.inputEvidence && clone(pending.inputEvidence)));
        if (this.game.contract.version === 2) requireSynchronous(result, 'Gameplay step');
        this.effects = this.game.store.finish(false, undefined, undefined, historyDelta);
        this.stepped = true;
        return;
      }
      const result = this.game.store.withGameplayReads(historyDelta, () => this.game.advance(simulationStep,
        input.map(edge => ({ ...edge })), new Set(held), delta, this.game.contract.inputFrames ? pending.inputTimeMs : undefined,
        pending.inputEvidence && clone(pending.inputEvidence)));
      requireSynchronous(result, 'Gameplay step');
      const prepared = this.game.store.prepare(true);
      requireSynchronous(staged.apply?.(prepared), 'Native step application');
      // Ordinary previews can play without the debug post-solve hook.
      if (!this.configured) this.finishStep(pending);
    } catch (error) { this.failStep('controlled-step-invalid', error, this.effectBudget(error, pending)); }
  }

  private effectBudget(error: unknown, pending: PendingStep): PlaytestRecordingBudget | undefined {
    if (this.mode !== 'record' || !(error instanceof EffectBudgetError)) return;
    return { kind: 'effects', step: pending.step, simulationStep: pending.simulationStep, storeCommit: 'aborted',
      limit: MAX_PLAYTEST_EFFECTS, actual: error.actual, counts: error.counts };
  }

  private sampledInputTime() {
    const sampled = this.physical?.time(this.inputTimeMs);
    if (sampled !== undefined) return sampled;
    const now = Date.now();
    if (this.transfer && !this.physicalClock) this.physicalClock = {start: now, restored: this.inputTimeMs};
    return Math.max(this.inputTimeMs, this.physicalClock ? this.physicalClock.restored + now - this.physicalClock.start : now);
  }

  private takeoverReleases() {
    if ((!this.transfer && this.mode !== 'takeover') || this.takeoverRequest !== undefined) return [];
    return Array.from(this.held).filter(action => !this.physical?.retained.has(action))
      .map(action => ({ action, pressed: false, cause: 'takeover' as const }));
  }

  private prepareInput(simulationStep: number, source?: PlaytestFrame): PendingStep {
    const live = this.activeLiveOperation;
    if (live?.firstInput) {
      const { at, keys } = live.firstInput;
      live.firstInput = undefined;
      // Take ownership only when the step starts. Later physical releases stay behind the script.
      const releases = this.inputs.splice(at);
      this.queueScriptedInput(keys);
      for (const edge of releases) if (!keys.some(key => key.action === edge.action)) this.inputs.push(edge);
    }
    const inputLimit = live?.kind === 'step' ? MAX_PENDING_INPUTS : this.inputs.length;
    const input = source ? source.input.slice() : this.inputs.slice(0, inputLimit);
    const consumedInput = source ? 0 : input.length;
    if (this.transfer) input.unshift(...this.takeoverReleases());
    const held = new Set(this.held);
    for (const edge of input) {
      if (edge.pressed) held.add(edge.action);
      else held.delete(edge.action);
    }
    const scriptedInputTime = this.captureStep
      ? this.captureStep.inputTimeMs ?? this.inputTimeMs : this.activeLiveOperation?.inputTimeMs;
    const inputTimeMs = this.game.contract.inputFrames
      ? source?.inputTimeMs ?? scriptedInputTime ?? this.sampledInputTime() : 0;
    const deltaMs = simulationStep === this.game.store.step ? 0 : source?.deltaMs ?? this.captureStep?.deltaMs ?? defaultDeltaMs;
    const inputEvidence = source ? source.inputEvidence : this.physical?.snapshot();
    return { step: this.step + 1, simulationStep, deltaMs, inputTimeMs, input, held, consumedInput, inputEvidence };
  }

  private frameTiming(kind: 'tick' | 'input-only', simulationStep: number, inputTimeMs: number, deltaMs: number, settled = false) {
    return this.game.contract.inputFrames ? { kind, simulationStep, inputTimeMs,
      ...(this.game.contract.variableDelta && { deltaMs, simulationTimeMs: settled ? this.simulationTimeMs : this.simulationTimeMs + deltaMs }),
    } : {};
  }

  private takeStorageChanges() {
    const changes = this.storageChanges;
    this.storageChanges = [];
    return changes;
  }

  private flushStorageWrite(reason?: string) {
    if (!reason && this.waitingCommit) return;
    const pending = this.storageWrite;
    if (!pending) return;
    this.storageWrite = undefined;
    const response = { command: 'capture-storage', request: pending.request };
    const written = !reason && this.step < this.captureLimit && this.consumeInputFrame(this.lastClock!, undefined, pending.effects);
    if (written && !this.streamFailed) this.emit('ack', { ...response, step: this.settled, capturePaused: this.capturePaused });
    else this.emit('rejected', { ...response, step: this.settled, reason: reason ?? 'storage-write-failed' });
  }

  private consumeInputFrame(clock: PlaytestClock, source?: PlaytestFrame, writes?: PlaytestEffect[]) {
    const storageOnly = writes !== undefined || source?.storageOnly === true;
    const pending: PendingStep = storageOnly ? { step: this.step + 1, simulationStep: this.game.store.step, inputTimeMs: this.inputTimeMs, deltaMs: 0,
      input: [], held: new Set(this.held), consumedInput: 0 } : this.prepareInput(this.game.store.step, source);
    let frame: PlaytestFrame;
    let budget: PlaytestRecordingBudget | undefined;
    try {
      this.game.store.begin(pending.simulationStep, source?.effects, writes ?? this.takeStorageChanges(), true, storageOnly);
      if (!storageOnly) {
        const result = this.game.store.withGameplayReads(this.game.contract.variableDelta ? pending.deltaMs : undefined,
          () => this.game.applyInput?.(pending.simulationStep, pending.input.map(edge => ({ ...edge })), new Set(pending.held),
            pending.inputTimeMs, pending.inputEvidence && clone(pending.inputEvidence)));
        requireSynchronous(result, 'Input delivery');
      }
      const prepared = this.game.store.prepare(true);
      if (!storageOnly) requireSynchronous(this.game.staged?.apply?.(prepared), 'Native input projection');
      const state = this.observe(prepared, false);
      frame = { step: pending.step, ...this.frameTiming('input-only', pending.simulationStep, pending.inputTimeMs, pending.deltaMs),
        input: pending.input, held: [...pending.held].sort(), ...state, ...(pending.inputEvidence && {inputEvidence: pending.inputEvidence}), clock, effects: this.game.store.preparedEffects(),
        ...(storageOnly && { storageOnly: true }), nativeSource: 'project',
        ...(this.game.contract.checkpointVersion === 1 ? { checkpoint: this.game.store.checkpoint(pending.held) } : {}) };
      if (!validPlaytestFrame(frame, this.game.contract, pending.step)) throw Error('Invalid input frame');
      if (!this.activeLiveOperation) {
        const actual = playtestBytes(playtestJSON(frame)), limit = playtestFrameBudget(this.game.contract);
        if (actual > limit) {
          if (this.mode === 'record' && !writes) budget = { kind: 'frameBytes', actual, limit,
            step: pending.step, simulationStep: pending.simulationStep, storeCommit: 'aborted' };
          throw Error('Invalid input frame');
        }
      }
      this.addFrameHistory(frame, true);
      const retainedTransfer = this.transfer;
      this.finishStep(pending, state.native);
      if (writes) {
        this.transfer = retainedTransfer || this.mode === 'takeover';
        if (this.mode === 'takeover') {
          this.mode = 'branch';
          this.waitingForFirstInput = true;
          this.emit('started-branch', { step: pending.step - 1 });
        }
      }
    } catch (error) {
      this.game.store.abort(error);
      if (source) this.fail('controlled-input-invalid');
      else if (!writes) this.failStep('controlled-input-invalid', error, budget ?? this.effectBudget(error, pending));
      return false;
    }
    this.publishFrame(frame);
    return true;
  }

  private drainInputReplay() {
    if (!this.lastClock) { this.fail('unqualified-clock'); return; }
    this.game.pause(true);
    while (this.mode === 'replay' && this.source[0]?.kind === 'input-only')
      this.consumeInputFrame(this.lastClock, this.source[0]);
    if (this.mode === 'replay') this.game.pause(false);
  }

  private acceptStep(pending: PendingStep) {
    this.undoPointerTransfer = undefined;
    this.inputs.splice(0, pending.consumedInput);
    this.transfer = false;
    this.step = pending.step;
    this.inputTimeMs = pending.inputTimeMs;
    this.lastDeltaMs = pending.deltaMs;
    this.simulationTimeMs = this.game.contract.variableDelta
      ? this.simulationTimeMs + pending.deltaMs : pending.simulationStep * defaultDeltaMs;
    this.held = pending.held;
    this.applied = pending.input;
    this.appliedEvidence = pending.inputEvidence;
  }

  private finishStep(pending: PendingStep, native?: PlaytestObject) {
    this.settling = true;
    try {
      this.effects = this.game.store.finish(true, native, () => {
        this.acceptStep(pending);
        this.settled = pending.step;
        this.pendingStep = undefined;
      }, this.game.contract.variableDelta ? pending.deltaMs : undefined);
    } finally { this.settling = false; }
  }

  private failStep(reason: string, error?: unknown, budget?: PlaytestRecordingBudget) {
    this.pendingStep = undefined;
    this.game.store.abort(error ?? Error(reason));
    if (this.activeLiveOperation) this.completeLive('failed', reason === 'unqualified-clock' ? 'unqualified_clock' : 'project_step_failed');
    if (this.mode === 'replay' || this.mode === 'buffering') { this.fail(reason); return; }
    if (!this.game.staged) { this.interruptCapture(reason, true, budget); return; }
    this.closeCommitBarrier();
    this.mode = 'failed';
    this.streamFailed = true;
    this.rejectCaptureStep(reason, budget);
    this.flushStorageWrite(reason);
    this.settleCapturePause(reason);
    try { this.game.pause(true); }
    finally { this.emit('capture-ended', { through: this.settled, reason, ...(budget && { budget }) }); }
  }

  /** Called by Godot after each physics solve, including a paused iteration. */
  postStep(clock: PlaytestClock, tickRate = 60, driverCount = 1, timeScale = 1) {
    if (this.settling) return;
    const gated = this.replayGate;
    this.replayGate = false;
    this.configured = validClock(clock) && tickRate === PLAYTEST_TICK_RATE && driverCount === 1 && Math.abs(timeScale - this.physicsScale) <= 1e-7;
    if (!this.configured) {
      if (this.pendingStep || this.activeLiveOperation || (this.game.staged?.writeback && this.initial && this.mode !== 'failed'))
        this.failStep('unqualified-clock');
      else if (this.mode === 'replay' || this.mode === 'buffering') this.fail('unqualified-clock');
      else if (this.mode === 'record' || this.mode === 'branch') this.interruptCapture('unqualified-clock', true);
      return;
    }
    this.lastClock = clock;
    if (this.waitingCommit) return;
    if (gated) {
      if (this.mode === 'replay') this.game.pause(false);
      return;
    }
    if (!this.capturePaused && !this.capturePauseRequest && this.mode === 'takeover' && this.hasInput()) {
      this.transfer = true;
      this.mode = 'branch';
      this.game.pause(false);
      this.emit('started-branch', { step: this.step });
    } else if (!this.capturePaused && !this.capturePauseRequest && this.waitingForFirstInput
      && ['idle', 'record', 'live', 'branch'].includes(this.mode) && this.hasInput()) {
      this.waitingForFirstInput = false;
      this.game.pause(false);
    }
    let frame: PlaytestFrame;
    const pending = this.pendingStep;
    if (pending) {
      try {
        const staged = this.game.staged;
        if (staged?.writeback) this.game.store.writeAfterSolve(() => staged.writeback?.(pending.simulationStep));
        const state = this.observe(this.game.store.read(), false);
        frame = {
          step: pending.step, ...this.frameTiming('tick', pending.simulationStep, pending.inputTimeMs, pending.deltaMs),
          input: pending.input, held: [...pending.held].sort(), ...state, ...(pending.inputEvidence && {inputEvidence: pending.inputEvidence}),
          clock, effects: this.game.store.preparedEffects(), nativeSource: 'project',
          ...(this.game.contract.checkpointVersion === 1 ? { checkpoint: this.game.store.checkpoint(pending.held) } : {}),
        };
        if ((this.mode !== 'live' || this.activeLiveOperation) && !validPlaytestFrame(frame, this.game.contract, pending.step))
          throw Error('Invalid controlled observation');
        this.addFrameHistory(frame, true);
        this.finishStep(pending, state.native);
      } catch (error) { this.failStep('controlled-observation-invalid', error); return; }
    } else {
      if (!this.stepped || this.step === this.settled) return;
      this.stepped = false;
      this.settled = this.step;
      const state = this.observe();
      frame = {
        step: this.step, ...this.frameTiming('tick', this.game.store.step, this.inputTimeMs, this.lastDeltaMs, true),
        input: this.applied, held: [...this.held].sort(), ...state, ...(this.appliedEvidence && {inputEvidence: this.appliedEvidence}),
        clock, effects: this.effects, nativeSource: 'project',
        ...(this.game.contract.checkpointVersion === 1 ? { checkpoint: this.game.store.captureCheckpoint(this.held) } : {}),
      };
    }
    if (!pending) this.addFrameHistory(frame);
    this.publishFrame(frame);
    this.flushStorageWrite(this.streamFailed ? 'capture-ended' : undefined);
    if (this.mode === 'replay' && this.source[0]?.kind === 'input-only') this.drainInputReplay();
  }

  private addFrameHistory(frame: PlaytestFrame, draft = false) {
    if (this.mode === 'live' || this.mode === 'replay' && !this.compareModel) return;
    // Allow the existing frame budget to cover the settled state first.
    try {
      const budget = playtestFrameBudget(this.game.contract) - playtestBytes(playtestJSON(frame)) - ',"storeCommits":'.length;
      const commits = this.game.store.frameStoreCommits(frame.store as StoreSnapshot<State>, draft, budget);
      if (commits) frame.storeCommits = commits;
    } catch { /* publishFrame handles missing history according to the recording contract. */ }
  }

  private publishFrame(frame: PlaytestFrame) {
    const live = this.activeLiveOperation;
    if (live) {
      const state = live.until && checkCondition(frame.store, live.until);
      if (state === 'matched') this.completeLive('matched');
      else if (state === 'missing') this.completeLive('path_missing');
      else if (this.settled === live.target) this.completeLive(live.until ? 'condition_not_met' : live.kind === 'pause' ? 'paused' : 'advanced');
      else live.receipt = {...live.receipt, through:this.settled,simulationStep:this.game.store.step};
    }
    if (this.mode === 'live' || this.streamFailed && (this.mode === 'record' || this.mode === 'branch')) return;
    const dense = this.game.contract.storeHistoryMode === 'dense' && (this.mode === 'record' || this.mode === 'branch');
    let actual: number | undefined;
    const limit = playtestFrameBudget(this.game.contract);
    try {
      let valid = (!dense || frame.storeCommits !== undefined) && validPlaytestFrame(frame, this.game.contract, this.step);
      if (!dense && !valid && frame.storeCommits !== undefined) {
        delete frame.storeCommits;
        valid = validPlaytestFrame(frame, this.game.contract, this.step);
      }
      if (valid) actual = playtestBytes(playtestJSON(frame));
    }
    catch { /* The live step remains committed when its evidence cannot be encoded. */ }
    if (actual === undefined || actual > limit) {
      const budget: PlaytestRecordingBudget | undefined = this.mode === 'record' && actual !== undefined
        ? { kind: 'frameBytes', actual, limit, step: frame.step, simulationStep: playtestSimulationStep(frame), storeCommit: 'committed' }
        : undefined;
      if (this.mode === 'replay') this.fail('frame-capacity');
      else this.interruptCapture(this.game.contract.version === 2 && this.game.store.hasJournalGap
        ? 'store-history-gap' : 'frame-capacity', dense, budget);
      return;
    }
    // The terminal candidate frame already travels in parked. Sending it twice
    // in one turn can exhaust the Worker port before it can return any credits.
    const parking = this.mode === 'replay' && (this.step >= this.target || this.pauseReplay);
    const candidateFrame = parking && this.compareModel && this.game.contract.version === 2;
    if (this.mode === 'record' || this.mode === 'branch' || this.compareModel && !candidateFrame) {
      let accepted = false;
      // Do not let another native solve overwrite a private, unpublished host projection.
      const bounded = this.confirmedCaptureStep !== undefined;
      if (this.firstCommitBarrier || this.game.store.captureStoragePending || bounded && frame.step - this.confirmedCaptureStep! >= 64) {
        this.waitingCommit = frame.step;
        this.game.pause(true);
      }
      try {
        accepted = this.emit('frame', { frame, ...(this.waitingCommit && { commitBarrier: true }),
          ...(bounded && !this.waitingCommit && frame.step % 16 === 0 && { commitProgress: true }) });
      }
      catch { /* Transport failure does not undo the live step. */ }
      if (!accepted) {
        if (this.compareModel) this.fail('transport-capacity');
        else this.interruptCapture('transport-capacity');
        return;
      }
    }
    this.settleCapturePause();
    const captureStep = this.captureStep;
    if (captureStep) {
      if (this.step === captureStep.end || captureStep.until && checkCondition(frame.store, captureStep.until) !== 'wait') {
        this.captureStep = undefined;
        this.setPhysicsDelta();
        this.game.pause(true);
        this.emit('ack', { command: captureStep.command, request: captureStep.request, step: this.step });
      }
    }
    if (this.mode !== 'replay') return;
    const expected = this.source.shift()!;
    if (!this.compareModel) {
      const differences = playtestDifferences(expected, frame);
      if (this.covered !== undefined) {
        const commits = this.game.store.compareStoreCommits(expected);
        if (typeof commits === 'string') differences.push(commits);
        else this.covered = commits === undefined ? 0
          : Math.min(this.covered + commits, this.game.store.storeHistory.getHistoryLength());
      }
      if (frame.checkpoint && expected.checkpoint && validPlaytestCheckpoint(expected, this.game.contract)) {
        // Host effects are supplied at their recorded consumption step. Their
        // arrival time between two live steps is not replayed.
        const replayable = (checkpoint: PlaytestCheckpoint) =>
          ({ ...checkpoint, pending: checkpoint.pending.filter(effect => effect.kind === 'native') });
        if (playtestJSON(replayable(frame.checkpoint)) !== playtestJSON(replayable(expected.checkpoint))) differences.push('checkpoint');
        if (!differences.length && (this.step === this.target || this.pauseReplay)) {
          // A branch can consume pending host effects without a next source frame.
          this.game.store.restorePendingEvents(expected.checkpoint.pending);
          frame.checkpoint.pending = expected.checkpoint.pending;
        }
      }
      if (differences.length) { this.fail('diverged', differences); return; }
      this.verifiedThrough = this.step;
      // Progress is advisory. Paused and terminal events still carry the exact boundary.
      if (this.step % 8 === 0 && this.step < this.target && !this.pauseReplay) {
        try { this.emit('replay-progress', { verifiedThrough: this.verifiedThrough }); }
        catch { /* An unavailable observer must not interrupt verified input replay. */ }
      }
    }
    if (parking) {
      const paused = this.pauseReplay;
      this.pauseReplay = false;
      this.setPhysicsDelta();
      this.game.pause(true);
      this.markParked(frame);
      if (!this.emit('parked', { step: this.step, frame, sourceEnd: this.step === this.sourceEnd,
        ...(candidateFrame && { candidateFrame: true }), ...(paused && { reason: 'paused' }) })) this.fail('transport-capacity');
    } else if (!this.source.length) this.startReplay();
    else if (this.source[0].kind !== 'input-only') this.setPhysicsDelta(this.source[0].deltaMs);
  }

  private fail(reason: string, differences?: string[]) {
    this.mode = 'failed';
    this.setPhysicsDelta();
    this.game.pause(true);
    this.emit('replay-ended', { reason, step: this.step, verifiedThrough: this.verifiedThrough,
      ...(differences ? { differences } : {}) });
  }

  private armCommitBarrier(message: { commitBarrier?: unknown; commitProgress?: unknown; manual?: unknown }) {
    this.firstCommitBarrier = message.commitBarrier === true && message.manual !== true;
    this.confirmedCaptureStep = this.firstCommitBarrier && message.commitProgress === true ? this.settled : undefined;
    if (this.firstCommitBarrier) this.game.store.stageCaptureStorage();
  }

  private closeCommitBarrier() {
    this.takeoverRequest = undefined;
    this.waitingCommit = undefined;
    this.firstCommitBarrier = false;
    this.confirmedCaptureStep = undefined;
    this.game.store.closeCaptureStorage();
  }

  private interruptCapture(reason: string, contractFailed = false, budget?: PlaytestRecordingBudget) {
    if (this.waitingCommit && !contractFailed) this.game.pause(false);
    this.closeCommitBarrier();
    if (this.manualCapture) this.endManualCapture(reason, contractFailed, budget);
    else if (this.captureStep) this.rejectCaptureStep(reason, budget);
    this.flushStorageWrite(reason);
    this.settleCapturePause(reason);
    this.mode = contractFailed ? 'failed' : 'live';
    this.streamFailed = true;
    // An input-only frame can fail before an unstaged controller advances this.step.
    const through = (budget?.step ?? this.step) - 1;
    this.emit('capture-ended', { through, reason, ...(budget && { budget }) });
  }

  private settleCapturePause(reason?: string) {
    const pending = this.capturePauseRequest;
    if (!pending) return;
    this.capturePauseRequest = undefined;
    const address = { command: 'pause-capture', request: pending.request, step: this.settled };
    if (reason) {
      this.emit('rejected', { ...address, reason });
      return;
    }
    this.game.pause(true);
    this.capturePaused = true;
    this.emit('ack', { ...address, capturePaused: true });
  }

  private endManualCapture(reason: string, paused: boolean, budget?: PlaytestRecordingBudget) {
    this.rejectCaptureStep(reason, budget);
    this.manualCapture = false;
    this.transfer = false;
    this.inputs = Array.from(this.held, action => ({ action, pressed: false }));
    this.game.pause(paused);
  }

  private rejectCaptureStep(reason: string, budget?: PlaytestRecordingBudget) {
    const pending = this.captureStep;
    this.captureStep = undefined;
    this.setPhysicsDelta();
    this.storageChanges = [];
    if (pending) this.emit('rejected', { command: pending.command, request: pending.request, step: this.settled, reason,
      ...(budget && pending.command === 'capture-step' && { budget }) });
  }
}
