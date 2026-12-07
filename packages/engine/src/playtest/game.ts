/** The project side of playtest v1. Also shipped as source in the Godot template. */
import { applyStoreRecipe, createGameStoreScope, createStorePublisher, readStoreScope, requireSynchronous, selectStoreValue, snapshotStore, updateStoreScope,
  type GameStoreReader, type GameStoreScope, type StageStoreWriteback, type StoreObject, type StorePath, type StoreRecipe,
  type StoreScope, type StoreSelector, type StoreSnapshot, type StoreWritebackReceipt, type StoreWritebackResult } from './store.js';
export { selectStoreValue as readPlaytestStoreField } from './store.js';
export type { GameStoreScope, StoreSelector, StoreWritebackOptions, StoreWritebackReceipt, StoreWritebackResult } from './store.js';

export const PLAYTEST_CHANNEL = 'godotai.playtest/1';
export const PLAYTEST_GROUP = '__godotai_playtest_v1';
export const PLAYTEST_TICK_RATE = 60;
/** Full captures and replay from step zero keep a bounded input history. */
export const MAX_PLAYTEST_STEPS = 36_000;
export const MAX_FRAME_BYTES = 32_768;
export const MAX_PLAYTEST_DATA_DEPTH = 16;
export const MAX_CAPTURE_STEP_BATCH = 120;

export type PlaytestValue = null | boolean | number | string | PlaytestValue[] | { [field: string]: PlaytestValue };
export type PlaytestObject = { [field: string]: PlaytestValue };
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
export type PlaytestPointer = {
  device: 'mouse' | 'touch';
  id: number;
  phase: 'down' | 'move' | 'up' | 'cancel';
  x: number;
  y: number;
};
const pointerEffect = 'playtest-pointer';

export function validPlaytestPointer(value: unknown): value is PlaytestPointer {
  if (!isObject(value)) return false;
  const { device, id, phase, x, y } = value;
  return Object.keys(value).length === 5 && (device === 'mouse' || device === 'touch')
    && typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 && id <= 65535
    && (device === 'touch' || id === 0)
    && (phase === 'down' || phase === 'move' || phase === 'up' || phase === 'cancel')
    && typeof x === 'number' && x >= 0 && x <= 1 && typeof y === 'number' && y >= 0 && y <= 1;
}

function pointerIdentity(pointer: PlaytestPointer) { return pointer.device + ':' + pointer.id; }

function pointerSnapshot(value: unknown): value is PlaytestPointer[] {
  return Array.isArray(value) && value.length <= 8
    && value.every(pointer => validPlaytestPointer(pointer) && pointer.phase === 'down')
    && new Set(value.map(pointerIdentity)).size === value.length;
}

function applyPointers(active: readonly PlaytestPointer[], events: readonly PlaytestPointer[]) {
  const next = new Map(active.map(pointer => [pointerIdentity(pointer), pointer]));
  for (const pointer of events) {
    const id = pointerIdentity(pointer);
    if (pointer.phase === 'down') {
      if (next.has(id) || next.size >= 8) return;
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
  return effects.flatMap(effect => effect.name === pointerEffect && validPlaytestPointer(effect.value) ? [effect.value] : []);
}

export interface PlaytestStepRequest {
  steps: number;
  input?: { action: string; pressed: boolean }[];
  pointers?: PlaytestPointer[];
  until?: { field: string; equals: PlaytestValue };
}

export function validPlaytestStep(value: unknown): value is PlaytestStepRequest {
  if (!isObject(value) || !Number.isSafeInteger(value.steps) || Number(value.steps) < 1 || Number(value.steps) > MAX_CAPTURE_STEP_BATCH
    || value.input !== undefined && (!Array.isArray(value.input) || value.input.length > 48 || !value.input.every(edge =>
      isObject(edge) && typeof edge.action === 'string' && idPattern.test(edge.action) && typeof edge.pressed === 'boolean'
      && Object.keys(edge).length === 2))
    || value.pointers !== undefined && (!Array.isArray(value.pointers) || value.pointers.length > 24
      || !value.pointers.every(validPlaytestPointer))) return false;
  const until = value.until;
  if (until === undefined) return true;
  if (!isObject(until) || typeof until.field !== 'string' || until.field.length > 512
    || until.field !== '' && (!until.field.startsWith('/') || /~(?![01])/.test(until.field)) || !Object.hasOwn(until, 'equals')) return false;
  try { return playtestBytes(playtestJSON(until.equals)) <= MAX_FRAME_BYTES; }
  catch { return false; }
}

function matchesStoreValue(store: PlaytestObject, condition: NonNullable<PlaytestStepRequest['until']>) {
  const value = selectStoreValue<PlaytestValue>(store, condition.field);
  return value !== undefined && playtestJSON(value) === playtestJSON(condition.equals);
}
export type PlaytestClock = { physicsFrame: number; iteration: number; rendersBeforeStep: number; source?: 'worker' };
export type PlaytestEffect = { kind: 'timer' | 'random' | 'native' | 'external'; name: string; value: PlaytestValue };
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
  step: number;
  input: PlaytestInput[];
  held: string[];
  clock: PlaytestClock;
  effects: PlaytestEffect[];
  nativeSource?: 'project';
  checkpoint?: PlaytestCheckpoint;
}
export interface PlaytestContract {
  version: 1;
  stateVersion: string;
  actions: string[];
  tickRate: 60;
  assertions: Record<string, 'target' | 'checkpoint' | 'invariant'>;
  seed?: number;
  randomAlgorithm?: 'xorshift32-v1';
  storage?: true;
  pointers?: true;
  checkpointVersion?: number;
  /** The project can accept new input immediately after rebuilding a checkpoint. */
  checkpointTakeover?: true;
  /** Every recorded checkpoint can rebuild the simulation without earlier inputs. */
  checkpointRetention?: true;
  probes?: {path: string; property: 'position' | 'global_position' | 'linear_velocity' | 'sleeping'}[];
}

export interface PlaytestGame<State extends PlaytestObject = PlaytestObject> {
  contract: PlaytestContract;
  store: ControlledPlaytestStore<State>;
  pause(paused: boolean): void;
  observe(state: StoreSnapshot<State>): Omit<PlaytestState, 'store' | 'storage' | 'pointers'>;
  advance(step: number, input: PlaytestInput[], held: ReadonlySet<string>, delta: number): void;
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

export function playtestJSON(value: unknown): string {
  function sort(item: unknown, depth: number): unknown {
    if (depth > MAX_PLAYTEST_DATA_DEPTH) throw Error('Playtest data nested too deeply');
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (Array.isArray(item)) return item.map(child => sort(child, depth + 1));
    if (item && typeof item === 'object' && (Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, child]) => [key, sort(child, depth + 1)]));
    }
    throw Error('Invalid playtest data');
  }
  return JSON.stringify(sort(value, 0));
}

function isObject(value: unknown): value is PlaytestObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const idPattern = /^[A-Za-z0-9_.-]{1,80}$/;
function validRandomState(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 0xffffffff;
}

export function validPlaytestContract(value: unknown): value is PlaytestContract {
  if (!isObject(value)) return false;
  return value.version === 1 && value.tickRate === PLAYTEST_TICK_RATE && typeof value.stateVersion === 'string'
    && idPattern.test(value.stateVersion) && Array.isArray(value.actions) && value.actions.length > 0 && value.actions.length <= 32
    && new Set(value.actions).size === value.actions.length
    && value.actions.every(action => typeof action === 'string' && idPattern.test(action))
    && isObject(value.assertions) && Object.keys(value.assertions).length > 0 && Object.keys(value.assertions).length <= 32
      && Object.entries(value.assertions).every(([name, rule]) => idPattern.test(name)
        && (rule === 'target' || rule === 'checkpoint' || rule === 'invariant'))
    && (!Object.hasOwn(value, 'seed') && !Object.hasOwn(value, 'randomAlgorithm')
      || validRandomState(value.seed) && value.randomAlgorithm === 'xorshift32-v1')
    && (value.storage === undefined || value.storage === true)
    && (value.pointers === undefined || value.pointers === true)
    && (value.checkpointVersion === undefined || typeof value.checkpointVersion === 'number'
      && Number.isSafeInteger(value.checkpointVersion) && value.checkpointVersion > 0)
    && (value.checkpointTakeover === undefined || value.checkpointTakeover === true && value.checkpointVersion === 1)
    && (value.probes === undefined || Array.isArray(value.probes) && value.probes.length <= 16
      && value.probes.every(probe => isObject(probe) && typeof probe.path === 'string' && probe.path.startsWith('/root/')
        && probe.path.length <= 512 && ['position', 'global_position', 'linear_velocity', 'sleeping'].includes(String(probe.property))));
}

export function compatiblePlaytestCandidate(source: PlaytestContract, candidate: PlaytestContract): boolean {
  return source.tickRate === candidate.tickRate && source.seed === candidate.seed
    && source.randomAlgorithm === candidate.randomAlgorithm && source.storage === candidate.storage && source.pointers === candidate.pointers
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

export function validPlaytestState(value: unknown, contract?: PlaytestContract): value is PlaytestState {
  return isObject(value) && isObject(value.store) && isObject(value.native) && isObject(value.assertions)
    && (value.storage === undefined || validPlaytestStorage(value.storage))
    && (value.pointers === undefined || pointerSnapshot(value.pointers))
    && (contract === undefined || (contract.storage === true) === (value.storage !== undefined)
      && (contract.pointers === true) === (value.pointers !== undefined));
}

export function validPlaytestFrame(value: unknown, contract: PlaytestContract, step: number): value is PlaytestFrame {
  if (!validPlaytestState(value, contract)) return false;
  const frame = value as PlaytestFrame;
  return frame.step === step && Number.isSafeInteger(step) && step > 0
    && Array.isArray(frame.input) && frame.input.length <= 64 && frame.input.every(input =>
      isObject(input) && typeof input.pressed === 'boolean' && contract.actions.includes(input.action)
      && (input.cause === undefined || !input.pressed && (input.cause === 'focus-lost' || input.cause === 'takeover')))
    && Array.isArray(frame.held) && new Set(frame.held).size === frame.held.length
    && frame.held.every(action => contract.actions.includes(action))
    && validClock(frame.clock) && Array.isArray(frame.effects)
      && frame.effects.length <= 64 && frame.effects.every(effect => isObject(effect)
        && ['timer', 'random', 'native', 'external'].includes(effect.kind) && typeof effect.name === 'string'
        && idPattern.test(effect.name) && effect.value !== undefined
        && (effect.name !== pointerEffect || contract.pointers !== true || effect.kind === 'external' && validPlaytestPointer(effect.value))
        && (effect.kind !== 'random' || contract.seed !== undefined && validRandomState(effect.value)))
      && Object.keys(frame.assertions).length === Object.keys(contract.assertions).length
      && Object.keys(contract.assertions).every(name => typeof frame.assertions[name] === 'boolean');
}

export function validPlaytestCheckpointFields(frame: PlaytestFrame, contract?: PlaytestContract): boolean {
  const value = frame.checkpoint;
  return isObject(value) && (!Object.hasOwn(value, 'rng') || validRandomState(value.rng))
    && (contract === undefined || (value.rng !== undefined) === (contract.seed !== undefined))
    && Array.isArray(value.timers) && value.timers.length <= 64
    && value.timers.every(timer => Array.isArray(timer) && timer.length === 2 && typeof timer[0] === 'string'
      && idPattern.test(timer[0]) && Number.isSafeInteger(timer[1]) && timer[1] > frame.step)
    && new Set(value.timers.map(timer => timer[0])).size === value.timers.length
    && Array.isArray(value.pending) && value.pending.length <= 64
    && value.pending.every(effect => isObject(effect) && (effect.kind === 'native' || effect.kind === 'external')
      && typeof effect.name === 'string' && idPattern.test(effect.name) && effect.value !== undefined
      && (effect.name !== pointerEffect || frame.pointers === undefined
        || effect.kind === 'external' && validPlaytestPointer(effect.value)))
    && Array.isArray(frame.held) && Array.isArray(value.heldOrder) && value.heldOrder.length === frame.held.length
    && new Set(value.heldOrder).size === frame.held.length && value.heldOrder.every(action => frame.held.includes(action));
}

export function validPlaytestCheckpoint(frame: PlaytestFrame, contract?: PlaytestContract): boolean {
  if (!validPlaytestCheckpointFields(frame, contract)) return false;
  try { return playtestBytes(playtestJSON(frame)) <= MAX_FRAME_BYTES; }
  catch { return false; }
}

function validClock(clock: PlaytestClock | undefined): boolean {
  return !!clock && [clock.physicsFrame, clock.iteration, clock.rendersBeforeStep].every(
    value => Number.isSafeInteger(value) && value >= 0);
}

export function playtestBytes(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const point = character.codePointAt(0)!;
    bytes += point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4;
  }
  return bytes;
}

function freeze<T extends PlaytestValue>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

const clone = <T extends PlaytestValue>(value: T): T => freeze(JSON.parse(playtestJSON(value)) as T);

type PendingStoreWriteback<State> = {
  check(staged: StoreSnapshot<State>, published: StoreSnapshot<State>): boolean;
  settle(result: StoreWritebackResult): void;
  result?: StoreWritebackResult;
};

/** Gameplay changes commit once in the current step. The controller owns the step and its side effects. */
export class ControlledPlaytestStore<State extends PlaytestObject> {
  #value: StoreSnapshot<State>;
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
    replacement: boolean;
    preparing: boolean;
    prepared?: StoreSnapshot<State>;
    writingBack?: boolean;
    wroteBack?: boolean;
    failure?: { error: unknown };
    writebacks?: PendingStoreWriteback<State>[];
  };
  #step = 0;
  #timers = new Map<string, number>();
  #pending: PlaytestEffect[] = [];
  #storage?: PlaytestObject;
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

  constructor(stateVersion: string, initial: State, seed?: number, options?: { storage: PlaytestObject }) {
    if (!idPattern.test(stateVersion) || seed !== undefined && !validRandomState(seed))
      throw Error('Invalid controlled store identity');
    if (options !== undefined && !validPlaytestStorage(options.storage)) throw Error('Invalid playtest storage');
    this.#storage = options && clone(options.storage);
    this.stateVersion = stateVersion;
    this.seed = this.#rng = seed;
    this.#value = snapshotStore(initial);
    this.#presentation = createStorePublisher<State>(this.#value);
    this.reader = this.#presentation.reader;
  }

  get value(): StoreSnapshot<State> { return this.#value; }
  get step(): number { return this.#step; }
  get native(): Readonly<PlaytestObject> { return this.#native; }
  get hasPendingEffects() { return this.#pending.length > 0; }
  get pendingEffectCount() { return (this.#draft?.pending ?? this.#pending).length; }

  /** The provider belongs to this run. Only a host can persist the returned snapshot. */
  storageSnapshot(): PlaytestObject | undefined { return this.#draft?.storage ?? this.#storage; }

  seedStorage(storage: PlaytestObject) {
    if (this.#step || this.#draft || this.#storage === undefined || !validPlaytestStorage(storage))
      throw Error('Playtest storage requires a fresh compatible run');
    this.#storage = clone(storage);
  }

  readStorage(key: string): PlaytestValue | undefined {
    const snapshot = this.storageSnapshot();
    if (snapshot === undefined || !idPattern.test(key)) throw Error('Invalid playtest storage read');
    return Object.hasOwn(snapshot, key) ? snapshot[key] : undefined;
  }

  /** Set a key, or pass undefined to remove it, at the current controlled step. */
  writeStorage(key: string, value: PlaytestValue | undefined) {
    const draft = this.#draft;
    if (!draft?.storage || draft.prepared || draft.preparing || draft.failure || this.#observing || !idPattern.test(key))
      throw Error('Playtest storage writes require a writable step');
    const next = { ...draft.storage };
    if (value === undefined) delete next[key];
    else Object.defineProperty(next, key, { value, enumerable: true });
    if (!validPlaytestStorage(next)) throw Error('Playtest storage exceeds its data budget');
    draft.storage = clone(next);
  }

  enablePointers() { this.#pointers = []; }

  activePointers(): PlaytestPointer[] | undefined {
    const active = this.#draft?.pointers ?? this.#pointers;
    return active?.map(pointer => ({ ...pointer }));
  }

  get hasPendingPointerPress() {
    return this.#pending.some(effect => effect.name === pointerEffect
      && validPlaytestPointer(effect.value) && effect.value.phase === 'down');
  }

  queuePointers(events: readonly PlaytestPointer[], release = false) {
    if (!this.#pointers || this.#projecting || this.#publishing || this.#observing || this.#draft?.writingBack
      || !events.every(validPlaytestPointer)) return false;
    const pending = this.#draft?.pending ?? this.#pending;
    const queued = pointerEvents(pending);
    if (queued.length + events.length > (release ? 32 : 24) || pending.length + events.length > (release ? 64 : 56)
      || !applyPointers(this.#draft?.pointers ?? this.#pointers, [...queued, ...events])) return false;
    for (const pointer of events) pending.push({ kind: 'external', name: pointerEffect, value: clone(pointer) });
    if (events.length) this.pendingEffectsChanged?.();
    return true;
  }

  releasePointers(takeover = false) {
    if (!this.#pointers) return;
    const pending = this.#draft?.pending ?? this.#pending;
    if (takeover) this.#pending = pending.filter(effect => effect.name !== pointerEffect);
    const active = applyPointers(this.#draft?.pointers ?? this.#pointers, takeover ? [] : pointerEvents(pending));
    const releases = active?.map(pointer => ({ ...pointer, phase: 'cancel' as const })) ?? [];
    if (releases.length && !this.queuePointers(releases, true)) throw Error('Playtest pointer release exceeds the input budget');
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
  restoreCheckpoint(step: number, state: State, checkpoint: PlaytestCheckpoint, native?: PlaytestObject, storage?: PlaytestObject, pointers?: PlaytestPointer[]) {
    if (this.#draft || this.#step !== 0) throw Error('Checkpoint needs a fresh Store');
    const value = snapshotStore(state, this.reader.getSnapshot());
    const nextStorage = storage === undefined ? undefined : clone(storage);
    if ((nextStorage === undefined) !== (this.#storage === undefined) || nextStorage && !validPlaytestStorage(nextStorage))
      throw Error('Incompatible checkpoint storage');
    if ((pointers === undefined) !== (this.#pointers === undefined) || pointers && !pointerSnapshot(pointers))
      throw Error('Incompatible checkpoint pointers');
    const pending = checkpoint.pending.map(effect => clone(effect));
    const timers = new Map(checkpoint.timers);
    const observation = native && clone(native);
    const restored = { ...(checkpoint.rng === undefined ? {} : { rng: checkpoint.rng }),
      pending, timers: [...timers], heldOrder: [...checkpoint.heldOrder] };
    if (playtestJSON(restored) !== playtestJSON(checkpoint)) throw Error('Checkpoint readback differs');
    this.#pending = pending;
    this.#storage = nextStorage;
    this.#pointers = pointers?.map(pointer => ({ ...pointer }));
    this.#value = value;
    this.#step = step;
    this.#rng = checkpoint.rng;
    this.#timers = timers;
    if (observation) this.#native = observation;
    this.publish(value);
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

  begin(step: number, replay?: PlaytestEffect[], inputEffects: readonly PlaytestEffect[] = []) {
    if (this.#draft || this.#projecting || this.#publishing || step !== this.#step + 1) throw Error('Invalid controlled store step');
    const timers = new Map(this.#timers);
    const events: PlaytestEffect[] = [];
    for (const [name, due] of timers) {
      if (due === step) { timers.delete(name); events.push({ kind: 'timer', name, value: due }); }
    }
    // Give native signals and recorded host results the same ordering on both paths.
    const external = (replay ?? this.#pending).filter(effect => effect.kind === 'external');
    events.push(...this.#pending.filter(effect => effect.kind === 'native'), ...(replay ? external.map(effect => clone(effect)) : external));
    if (!replay) events.push(...inputEffects);
    const pointers = this.#pointers && applyPointers(this.#pointers, pointerEvents(events));
    if (this.#pointers && !pointers) throw Error('Invalid controlled pointer sequence');
    this.#draft = { step, value: this.#value, rng: this.#rng, timers, events, pending: [], storage: this.#storage, pointers,
      written: false, replacement: false, preparing: false };
  }

  commit(value: State) {
    const draft = this.#draft;
    if (!draft || draft.prepared || draft.written || draft.preparing) throw Error('Controlled store requires one commit per step');
    draft.value = snapshotStore(value, this.#value);
    draft.replacement = draft.written = true;
  }

  /** Stage another synchronous write; uncommitted snapshots never reach subscribers. */
  update(recipe: StoreRecipe<State>) {
    this.edit(value => applyStoreRecipe(value, recipe));
  }

  /** Keep a slice across steps and resolve each write in the current root transaction. */
  createScope<Slice extends object>(select: StoreSelector<State, Slice>): GameStoreScope<Slice> {
    return createGameStoreScope<State, Slice>(this.reader, () => this.read(), change => this.edit(change),
      stage => this.writeback(stage), select);
  }

  scope<U extends object = StoreObject>(path: StorePath): StoreScope<U> {
    const owner = this.#draft;
    if (!owner || owner.prepared) throw Error('Store scopes require a writable step');
    const keys = [...path];
    const assertOwner = () => {
      if (owner !== this.#draft || owner.prepared) throw Error('Store scope has expired');
    };
    return Object.freeze({
      read: () => { assertOwner(); return readStoreScope<U>(owner.value, keys); },
      update: (recipe: StoreRecipe<U>) => {
        assertOwner();
        this.edit(value => updateStoreScope(value, keys, recipe));
      },
    });
  }

  /** For reducers that need to read a prior write from the same step. */
  read(): StoreSnapshot<State> {
    const draft = this.#draft;
    if (!draft) return this.#value;
    return draft.writingBack ? draft.value : draft.prepared ?? draft.value;
  }

  private edit(change: (snapshot: StoreSnapshot<State>) => StoreSnapshot<State> | undefined, writeback = false) {
    const draft = this.#draft;
    if (!draft || draft.prepared && !(writeback && draft.writingBack)) throw Error('Store writes require a writable step');
    if (draft.failure) throw draft.failure.error;
    try {
      if (draft.preparing || draft.replacement && !draft.writingBack)
        throw Error('Store recipes cannot reenter or join a full commit');
      draft.preparing = true;
      const next = change(draft.value);
      if (next === undefined) return;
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
    this.edit(snapshot => {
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
      if (draft.value !== before) draft.prepared = snapshotStore(draft.value as State, this.#value);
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
    if (draft.events.length > 64) throw Error('Controlled effects exceed budget');
    // Keep draft identity for receipts while the native stage consumes a reconciled snapshot.
    return draft.prepared ??= draft.replacement ? draft.value : snapshotStore(draft.value as State, this.#value);
  }

  finish(allowNoop = false, native?: PlaytestObject, settle?: () => void): PlaytestEffect[] {
    const value = this.prepare(allowNoop);
    const draft = this.#draft!;
    const observation = native && clone(native);
    for (const writeback of draft.writebacks ?? []) {
      try { writeback.result = { status: writeback.check(draft.value, value) ? 'confirmed' : 'superseded' }; }
      catch (error) { writeback.result = { status: 'failed', error }; }
    }
    this.#value = value;
    this.#step = draft.step;
    this.#rng = draft.rng;
    this.#timers = draft.timers;
    this.#pending = draft.pending;
    this.#storage = draft.storage;
    this.#pointers = draft.pointers;
    this.#draft = undefined;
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
    try { this.#presentation.publish(value); }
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
    if (!idPattern.test(name) || this.#pointers && name === pointerEffect || pending.length >= (this.#pointers ? 56 : 64)) throw Error('Controlled external effects exceed budget');
    pending.push(Object.freeze({ kind: origin, name, value: snapshotStore<unknown>(value) as PlaytestValue }));
    this.pendingEffectsChanged?.();
    return true;
  }

  external(name: string): readonly PlaytestValue[] {
    if (!this.#draft) throw Error('External results must be consumed in a controlled step');
    // A signal emitted by Godot must be observed again. Only explicitly supplied host results are injected.
    return this.#draft.events.filter(effect => (effect.kind === 'external' || effect.kind === 'native') && effect.name === name).map(effect => effect.value);
  }
}

const comparedFields = ['input', 'held', 'store', 'native', 'assertions', 'effects', 'storage', 'pointers'] as const;
export function playtestDifferences(expected: PlaytestFrame, actual: PlaytestFrame): string[] {
  return comparedFields.filter(field => playtestJSON(expected[field] ?? null) !== playtestJSON(actual[field] ?? null));
}

type Mode = 'idle' | 'presenting' | 'viewing' | 'live' | 'record' | 'preparing' | 'replay' | 'buffering' | 'parked' | 'takeover' | 'branch' | 'failed';
export type PlaytestCaptureStatus = 'waiting-input' | 'recording' | 'pausing' | 'paused';

type PendingStep = {
  step: number;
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
  private target = 0;
  private settled = 0;
  private held = new Set<string>();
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
  private pauseReplay = false;
  private playbackRate = 1;
  private replayAnchor = { ms: 0, step: 0 };
  private replayGate = false;
  private effects: PlaytestEffect[] = [];
  private initial?: PlaytestState;
  private fast = false;
  private compareModel = false;
  private streamFailed = false;
  private transfer = false;
  private waitingForFirstInput = false;
  private manualCapture = false;
  private capturePaused = false;
  private captureStateQueued = false;
  private capturePauseRequest?: { request: unknown };
  private captureLimit = MAX_PLAYTEST_STEPS;
  private captureStep?: { request: number; end: number; until?: NonNullable<PlaytestStepRequest['until']> };
  private pendingStep?: PendingStep;
  private settling = false;

  constructor(private readonly game: PlaytestGame<State>) {
    if (!validPlaytestContract(game.contract) || !(game.store instanceof ControlledPlaytestStore)
      || game.store.stateVersion !== game.contract.stateVersion || game.store.seed !== game.contract.seed
      || (game.store.storageSnapshot() !== undefined) !== (game.contract.storage === true))
      throw Error('Invalid playtest project contract');
    if (game.contract.checkpointVersion === 1 && !game.restore) throw Error('Checkpoint-capable projects require a scene presenter');
    if (game.contract.checkpointTakeover && typeof game.restore?.rebuild !== 'function')
      throw Error('Checkpoint takeover requires a simulation rebuild');
    if (game.contract.pointers) game.store.enablePointers();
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

  private emit(kind: string, fields: object = {}) {
    return this.game.publish({ channel: PLAYTEST_CHANNEL, kind, ...fields });
  }

  /** Capture the initial state. Ordinary project previews may keep running. */
  ready({ pause = true } = {}) {
    if (this.initial) return;
    this.initial = JSON.parse(playtestJSON(this.observe())) as PlaytestState;
    // Hold the native world at step zero while the host prepares recording or replay.
    this.waitingForFirstInput = pause;
    if (pause) this.game.pause(true);
    this.emit('ready', { contract: this.game.contract, initial: this.initial });
  }

  input(action: string, pressed: boolean, repeated = false) {
    if (!this.initial || this.manualCapture || repeated || !this.game.contract.actions.includes(action)) return;
    if (!['idle', 'live', 'record', 'takeover', 'branch'].includes(this.mode)) return;
    // A release from before takeover must not start the new input session.
    if (this.mode === 'takeover' && !pressed && !this.inputs.length) return;
    if (this.inputs.length >= 48) {
      // Keep previously admitted input intact while the recording is paused.
      if (this.capturePaused || this.capturePauseRequest) return;
      if ((this.mode === 'record' || this.mode === 'branch') && !this.streamFailed) {
        this.emit('capture-ended', { through: this.settled, reason: 'input-capacity' });
        this.streamFailed = true;
      }
      this.inputs = Array.from(this.held, held => ({ action: held, pressed: false }));
    }
    this.inputs.push({ action, pressed });
    this.notifyCaptureState();
  }

  /** Admit the latest resolved intent for this name. Replay supplies the recorded value. */
  inputEffect(name: string, value: PlaytestValue): boolean {
    if (!this.initial || this.manualCapture || this.settling
        || !['idle', 'live', 'record', 'takeover', 'branch'].includes(this.mode)) return false;
    if (!idPattern.test(name) || name === pointerEffect) throw Error('Invalid controlled input effect name');
    if (this.inputEffects.size >= 64 && !this.inputEffects.has(name)) return false;
    this.inputEffects.set(name, Object.freeze({
      kind: 'external', name, value: snapshotStore<unknown>(value) as PlaytestValue,
    }));
    this.notifyCaptureState();
    return true;
  }

  cancelInputEffect(name: string) {
    if (this.inputEffects.delete(name)) this.notifyCaptureState();
  }

  pointer(input: PlaytestPointer) {
    if (!this.initial || this.manualCapture || !['idle', 'live', 'record', 'takeover', 'branch'].includes(this.mode))
      return false;
    return this.game.store.queuePointers([input], input.phase === 'up' || input.phase === 'cancel');
  }

  private hasInput() {
    return this.inputEffects.size > 0 || this.inputs.some(input => input.pressed) || this.game.store.hasPendingPointerPress;
  }

  releaseInput() {
    if (this.manualCapture || !['idle', 'live', 'record', 'branch', 'takeover'].includes(this.mode)) return;
    this.game.store.releasePointers();
    const held = new Set(this.held);
    for (const edge of this.inputs) {
      if (edge.pressed) held.add(edge.action);
      else held.delete(edge.action);
    }
    if (this.mode === 'takeover' && !this.capturePaused && !this.capturePauseRequest) {
      this.inputs = [];
      this.inputEffects.clear();
      this.notifyCaptureState();
      return;
    }
    for (const action of held) this.inputs.push({ action, pressed: false, cause: 'focus-lost' });
    if (held.size) this.notifyCaptureState();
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

  command(message: unknown): boolean {
    if (!isObject(message) || message.channel !== PLAYTEST_CHANNEL) return false;
    const command = message.command;
    const reject = (reason: string) => this.emit('rejected', { command, request: message.request ?? null, reason, step: this.step });
    const acknowledge = (fields: object = {}) => this.emit('ack', { command, request: message.request ?? null, ...fields });
    if (!this.initial) { reject('baseline-unavailable'); return true; }
    if (this.mode === 'presenting' && command !== 'describe') { reject('presentation-pending'); return true; }
    if ((this.pendingStep || this.settling) && command !== 'describe' && command !== 'pause-replay' && command !== 'pause-capture'
      && command !== 'capture-state'
      && command !== 'set-replay-rate') { reject('step-settling'); return true; }
    if (this.mode === 'viewing' && command !== 'describe' && command !== 'view-frame') { reject('view-only'); return true; }
    const rollingCapture = this.game.contract.checkpointTakeover === true && this.game.contract.checkpointRetention === true;
    switch (command) {
      case 'describe':
        acknowledge({ contract: this.game.contract, initial: this.initial, step: this.step, mode: this.mode,
          controlled: this.configured, playbackRate: this.playbackRate, captureSeek: true, capturePause: true,
          capturePaused: this.capturePaused, ...(rollingCapture && { rollingCapture: true }) });
        break;
      case 'seed-storage':
        if (this.mode !== 'idle' || this.step || this.inputs.length || this.inputEffects.size
          || this.game.contract.storage !== true || !validPlaytestStorage(message.storage)) {
          reject('storage-unavailable'); break;
        }
        this.game.store.seedStorage(message.storage);
        this.initial = { ...this.initial, storage: this.game.store.storageSnapshot() };
        acknowledge({ step: 0 });
        break;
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
      case 'restore-checkpoint': {
        const presenter = this.game.restore;
        const { frame, steps } = message;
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
              this.game.store.restoreCheckpoint(frame.step, frame.store as State, frame.checkpoint!, observed.native, frame.storage, frame.pointers);
            if (playtestJSON(this.game.store.captureCheckpoint(held)) !== playtestJSON(frame.checkpoint)) throw Error('Checkpoint readback differs');
            this.held = held;
            this.step = this.settled = this.sourceThrough = frame.step;
            this.sourceEnd = steps;
            this.mode = 'parked';
            acknowledge({ step: this.step, afterDraw: true });
          }, () => reject(declined ? 'checkpoint-unavailable' : 'checkpoint-failed'), {
            native, projectState: !!this.game.staged,
            before: () => {
              const rebuilt = presenter.rebuild?.(state, native);
              requireSynchronous(rebuilt, 'Playtest checkpoint rebuild');
              if (rebuilt === false) {
                declined = true;
                throw Error('Project requires input replay at this step');
              }
              if (!this.game.staged) this.game.store.restoreCheckpoint(frame.step, frame.store as State, frame.checkpoint!, undefined, frame.storage, frame.pointers);
            },
          });
        } catch {
          this.mode = 'failed';
          reject('checkpoint-failed');
        }
        break;
      }
      case 'record':
        if (this.step || this.mode !== 'idle') { reject('recording-needs-new-run'); break; }
        if (!this.configured) { reject('unqualified-clock'); break; }
        if (message.rolling === true && !rollingCapture) { reject('rolling-capture-unavailable'); break; }
        this.captureLimit = message.rolling === true ? Number.MAX_SAFE_INTEGER : MAX_PLAYTEST_STEPS;
        this.mode = 'record';
        this.manualCapture = message.manual === true;
        this.waitingForFirstInput = !this.manualCapture;
        if (this.manualCapture) {
          this.inputs = [];
          this.inputEffects.clear();
        }
        this.game.pause(true);
        acknowledge(this.manualCapture ? { manual: true } : {});
        break;
      case 'capture-step': {
        if (!this.manualCapture || !['record', 'branch'].includes(this.mode) || this.streamFailed || !this.configured
          || this.captureStep) { reject('capture-step-unavailable'); break; }
        const { advance, request } = message;
        if (typeof request !== 'number' || !Number.isSafeInteger(request) || request < 1 || !validPlaytestStep(advance)
          || advance.steps > this.captureLimit - this.step || advance.input?.some(edge => !this.game.contract.actions.includes(edge.action))) {
          reject('invalid-capture-step'); break;
        }
        if (advance.pointers?.length && !this.game.store.queuePointers(advance.pointers)) {
          reject('invalid-pointer-sequence'); break;
        }
        this.inputs = (advance.input ?? []).map(edge => ({ action: edge.action, pressed: edge.pressed }));
        this.captureStep = { request, end: this.step + advance.steps, ...(advance.until && { until: clone(advance.until) }) };
        if (this.transfer) this.emit('started-branch', { step: this.step });
        this.game.pause(false);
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
          this.capturePauseRequest = { request: message.request ?? null };
          this.notifyCaptureState();
          // Preserve the native solve and publish its frame before acknowledging the pause.
          if (!this.pendingStep && !this.settling && this.step === this.settled) this.settleCapturePause();
          break;
        }
        if (this.capturePaused) {
          this.capturePaused = false;
          if (this.mode !== 'takeover' && !this.waitingForFirstInput) this.game.pause(false);
        }
        acknowledge({ step: this.settled, capturePaused: false });
        break;
      }
      case 'end-recording':
        if (message.forSeek === true) {
          if (!['record', 'branch', 'takeover'].includes(this.mode)) { reject('capture-not-active'); break; }
          if (this.step !== this.settled) { reject('step-settling'); break; }
          if (this.inputs.length || this.inputEffects.size || this.captureStep || this.game.store.hasPendingEffects) {
            reject('capture-input-pending'); break;
          }
          this.manualCapture = this.transfer = this.waitingForFirstInput = false;
          this.capturePaused = false;
          this.mode = 'parked';
          this.game.pause(true);
          acknowledge({ step: this.settled, captureSeek: true });
          break;
        }
        if (this.mode === 'record' || this.mode === 'branch') {
          if (this.manualCapture) this.endManualCapture('recording-ended', false);
          this.mode = 'live';
          if (this.capturePaused || this.step === 0 && this.waitingForFirstInput) {
            this.waitingForFirstInput = false;
            this.game.pause(false);
          }
        }
        if (this.mode === 'takeover') {
          this.inputs = [];
          this.inputEffects.clear();
          this.mode = 'parked';
        }
        this.capturePaused = false;
        acknowledge({ step: this.settled });
        break;
      case 'prepare':
        if (this.step || this.mode !== 'idle') { reject('replay-needs-new-run'); break; }
        if (!validPlaytestContract(message.contract) || (message.mode === 'candidate'
          ? !compatiblePlaytestCandidate(message.contract, this.game.contract)
          : playtestJSON(message.contract) !== playtestJSON(this.game.contract))) { reject('incompatible-contract'); break; }
        if (message.mode !== 'candidate' && playtestJSON(message.initial) !== playtestJSON(this.initial)) {
          reject('baseline-differs'); break;
        }
        if (!this.configured) { reject('unqualified-clock'); break; }
        if (typeof message.steps !== 'number' || !Number.isSafeInteger(message.steps)
          || message.steps < 1 || message.steps > MAX_PLAYTEST_STEPS) { reject('source-range'); break; }
        this.sourceEnd = message.steps;
        this.inputs = [];
        this.inputEffects.clear();
        this.mode = 'preparing';
        this.game.pause(true);
        this.compareModel = message.mode === 'candidate';
        acknowledge({ streaming: true });
        break;
      case 'source': {
        if (!['preparing', 'buffering'].includes(this.mode) || !Array.isArray(message.frames) || !message.frames.length || message.frames.length > 32) {
          reject('invalid-source-batch'); break;
        }
        const start = this.sourceThrough + 1;
        const frames = message.frames;
        if (!frames.every((frame, index) => validPlaytestFrame(frame, this.game.contract, start + index))) {
          reject('source-gap'); break;
        }
        const bytes = playtestBytes(JSON.stringify(frames));
        if (bytes > 192 * 1024 || this.source.length + frames.length > 32
          || this.sourceThrough + frames.length > this.sourceEnd) { reject('source-capacity'); break; }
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
          this.replayAnchor = { ms: Date.now(), step: this.settled };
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
        if (this.mode !== 'parked' || this.compareModel) { reject('takeover-unavailable'); break; }
        if (message.manual === true && !this.configured) { reject('unqualified-clock'); break; }
        if (message.rolling === true && !rollingCapture) { reject('rolling-capture-unavailable'); break; }
        const limit = message.rolling === true ? Number.MAX_SAFE_INTEGER : MAX_PLAYTEST_STEPS;
        if (this.step >= limit) { reject('step-capacity'); break; }
        this.captureLimit = limit;
        this.inputs = [];
        this.game.store.releasePointers(true);
        if (message.manual === true) {
          this.manualCapture = true;
          this.transfer = true;
          this.mode = 'branch';
          acknowledge({ manual: true, step: this.step });
        } else {
          this.mode = 'takeover';
          acknowledge();
        }
        break;
      }
      default:
        reject('unsupported-command');
    }
    return true;
  }

  private startReplay() {
    if (this.source.length) {
      this.mode = 'replay';
      this.replayAnchor = { ms: Date.now(), step: this.step };
      this.game.pause(false);
    } else {
      this.mode = 'buffering';
      this.game.pause(true);
      if (!this.emit('source-needed', { step: this.step, through: Math.min(this.target, this.step + 32), verifiedThrough: this.verifiedThrough })) this.fail('transport-capacity');
    }
  }

  budget(): number {
    if (this.captureStep) return 1;
    if (this.mode !== 'replay') return 0;
    if (this.single || this.fast) return Math.min(this.target - this.step, this.source.length, this.single ? 1 : 24);
    if (this.playbackRate === 1) return 0;
    const now = Date.now();
    if (now < this.replayAnchor.ms) this.replayAnchor = { ms: now, step: this.step };
    const due = Math.floor((now - this.replayAnchor.ms) * this.playbackRate * PLAYTEST_TICK_RATE / 1000)
      - (this.step - this.replayAnchor.step);
    if (due > 0) return Math.min(due, this.target - this.step, this.source.length, 24);
    // A positive budget reserves one native tick. Holding the tree through its solve leaves the world unchanged.
    this.replayGate = true;
    this.game.pause(true);
    return 1;
  }

  advance(delta: number) {
    if (this.replayGate || this.settling || this.capturePaused || this.capturePauseRequest || !this.initial
      || ['presenting', 'viewing', 'preparing', 'buffering', 'parked', 'takeover', 'failed'].includes(this.mode)) return;
    if (this.manualCapture && !this.captureStep) return;
    if (this.step === 0 && this.mode !== 'replay' && !this.captureStep && !this.hasInput()) return;
    if (this.mode === 'idle') this.mode = 'live';
    if (this.step >= this.captureLimit && (this.mode === 'record' || this.mode === 'branch')) {
      this.emit('capture-ended', { through: this.settled, reason: 'step-capacity' });
      this.mode = 'live';
    }
    if (this.step === Number.MAX_SAFE_INTEGER) { this.game.pause(true); return; }
    if (this.pendingStep) { this.failStep('controlled-step-unsettled'); return; }
    const staged = this.game.staged;
    const source = this.mode === 'replay' ? this.source[0] : undefined;
    const consumedInput = source ? 0 : this.inputs.length;
    const input = source && !staged ? source.input : (source?.input ?? this.inputs).slice();
    if (this.transfer) input.unshift(...Array.from(this.held, action => ({ action, pressed: false, cause: 'takeover' as const })));
    const held = staged ? new Set(this.held) : this.held;
    for (const edge of input) {
      if (edge.pressed) held.add(edge.action);
      else held.delete(edge.action);
    }
    const pending = { step: this.step + 1, input, held, consumedInput };
    if (staged) this.pendingStep = pending;
    else this.acceptStep(pending);
    try {
      const effects = Array.from(this.inputEffects.values());
      this.inputEffects.clear();
      this.game.store.begin(pending.step, source?.effects, effects);
      if (!staged) {
        this.game.advance(pending.step, input, held, delta);
        this.effects = this.game.store.finish();
        this.stepped = true;
        return;
      }
      requireSynchronous(this.game.advance(pending.step, input.map(edge => ({ ...edge })), new Set(held), delta), 'Gameplay step');
      const prepared = this.game.store.prepare(true);
      requireSynchronous(staged.apply?.(prepared), 'Native step application');
      // Ordinary previews can play without the debug post-solve hook.
      if (!this.configured) this.finishStep(pending);
    } catch (error) { this.failStep('controlled-step-invalid', error); }
  }

  private acceptStep(pending: PendingStep) {
    this.inputs.splice(0, pending.consumedInput);
    this.transfer = false;
    this.step = pending.step;
    this.held = pending.held;
    this.applied = pending.input;
  }

  private finishStep(pending: PendingStep, native?: PlaytestObject) {
    this.settling = true;
    try {
      this.effects = this.game.store.finish(true, native, () => {
        this.acceptStep(pending);
        this.settled = pending.step;
        this.pendingStep = undefined;
      });
    } finally { this.settling = false; }
  }

  private failStep(reason: string, error?: unknown) {
    this.pendingStep = undefined;
    this.game.store.abort(error ?? Error(reason));
    if (this.mode === 'replay' || this.mode === 'buffering') { this.fail(reason); return; }
    if (!this.game.staged) { this.interruptCapture(reason, true); return; }
    this.mode = 'failed';
    this.streamFailed = true;
    this.rejectCaptureStep(reason);
    this.settleCapturePause(reason);
    try { this.game.pause(true); }
    finally { this.emit('capture-ended', { through: this.settled, reason }); }
  }

  /** Called by Godot after each physics solve, including a paused iteration. */
  postStep(clock: PlaytestClock, tickRate = 60, driverCount = 1, timeScale = 1) {
    if (this.settling) return;
    const gated = this.replayGate;
    this.replayGate = false;
    this.configured = validClock(clock) && tickRate === PLAYTEST_TICK_RATE && driverCount === 1 && timeScale === 1;
    if (!this.configured) {
      if (this.pendingStep) this.failStep('unqualified-clock');
      else if (this.mode === 'replay' || this.mode === 'buffering') this.fail('unqualified-clock');
      else if (this.mode === 'record' || this.mode === 'branch') this.interruptCapture('unqualified-clock', true);
      return;
    }
    if (gated) {
      if (this.mode === 'replay') this.game.pause(false);
      return;
    }
    if (!this.capturePaused && !this.capturePauseRequest && this.mode === 'takeover' && this.hasInput()) {
      this.transfer = true;
      this.mode = 'branch';
      this.game.pause(false);
      this.emit('started-branch', { step: this.step });
    } else if (!this.capturePaused && !this.capturePauseRequest && this.waitingForFirstInput && this.step === 0
      && ['idle', 'record', 'live'].includes(this.mode) && this.hasInput()) {
      this.waitingForFirstInput = false;
      this.game.pause(false);
    }
    let frame: PlaytestFrame;
    const pending = this.pendingStep;
    if (pending) {
      try {
        const staged = this.game.staged;
        if (staged?.writeback) this.game.store.writeAfterSolve(() => staged.writeback?.(pending.step));
        const state = this.observe(this.game.store.read(), false);
        frame = {
          step: pending.step, input: pending.input, held: [...pending.held].sort(), ...state,
          clock, effects: this.game.store.preparedEffects(), nativeSource: 'project',
          ...(this.game.contract.checkpointVersion === 1 ? { checkpoint: this.game.store.checkpoint(pending.held) } : {}),
        };
        if (this.mode !== 'live' && !validPlaytestFrame(frame, this.game.contract, pending.step))
          throw Error('Invalid controlled observation');
        this.finishStep(pending, state.native);
      } catch (error) { this.failStep('controlled-observation-invalid', error); return; }
    } else {
      if (!this.stepped || this.step === this.settled) return;
      this.stepped = false;
      this.settled = this.step;
      const state = this.observe();
      frame = {
        step: this.step, input: this.applied, held: [...this.held].sort(), ...state,
        clock, effects: this.effects, nativeSource: 'project',
        ...(this.game.contract.checkpointVersion === 1 ? { checkpoint: this.game.store.captureCheckpoint(this.held) } : {}),
      };
    }
    if (this.mode === 'live' || this.streamFailed && (this.mode === 'record' || this.mode === 'branch')) return;
    let frameFits = false;
    try { frameFits = validPlaytestFrame(frame, this.game.contract, this.step) && playtestBytes(playtestJSON(frame)) <= MAX_FRAME_BYTES; }
    catch { /* The live step remains committed when its evidence cannot be encoded. */ }
    if (!frameFits) {
      if (this.mode === 'replay') this.fail('frame-capacity');
      else this.interruptCapture('frame-capacity');
      return;
    }
    if (this.mode === 'record' || this.mode === 'branch' || this.compareModel) {
      let accepted = false;
      try { accepted = this.emit('frame', { frame }); }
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
      const matched = captureStep.until !== undefined && matchesStoreValue(frame.store, captureStep.until);
      if (matched || this.step === captureStep.end) {
        this.captureStep = undefined;
        this.game.pause(true);
        this.emit('ack', { command: 'capture-step', request: captureStep.request, step: this.step, matched });
      }
    }
    if (this.mode !== 'replay') return;
    const expected = this.source.shift()!;
    if (!this.compareModel) {
      const differences = playtestDifferences(expected, frame);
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
    if (this.step >= this.target || this.pauseReplay) {
      const paused = this.pauseReplay;
      this.pauseReplay = false;
      this.mode = 'parked';
      this.game.pause(true);
      this.emit('parked', { step: this.step, frame, sourceEnd: this.step === this.sourceEnd, ...(paused && { reason: 'paused' }) });
    } else if (!this.source.length) this.startReplay();
  }

  private fail(reason: string, differences?: string[]) {
    this.mode = 'failed';
    this.game.pause(true);
    this.emit('replay-ended', { reason, step: this.step, verifiedThrough: this.verifiedThrough,
      ...(differences ? { differences } : {}) });
  }

  private interruptCapture(reason: string, contractFailed = false) {
    if (this.manualCapture) this.endManualCapture(reason, contractFailed);
    this.settleCapturePause(reason);
    this.mode = contractFailed ? 'failed' : 'live';
    this.streamFailed = true;
    this.emit('capture-ended', { through: this.step - 1, reason });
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

  private endManualCapture(reason: string, paused: boolean) {
    this.rejectCaptureStep(reason);
    this.manualCapture = false;
    this.transfer = false;
    this.inputs = Array.from(this.held, action => ({ action, pressed: false }));
    this.game.pause(paused);
  }

  private rejectCaptureStep(reason: string) {
    const pending = this.captureStep;
    this.captureStep = undefined;
    if (pending) this.emit('rejected', { command: 'capture-step', request: pending.request, step: this.settled, reason });
  }
}
