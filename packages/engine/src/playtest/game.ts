/** The project side of playtest v1. Also shipped as source in the Godot template. */
export const PLAYTEST_CHANNEL = 'godotai.playtest/1';
export const PLAYTEST_GROUP = '__godotai_playtest_v1';
export const PLAYTEST_TICK_RATE = 60;
export const MAX_PLAYTEST_STEPS = 36_000;
export const MAX_FRAME_BYTES = 32_768;

export type PlaytestValue = null | boolean | number | string | PlaytestValue[] | { [field: string]: PlaytestValue };
export type PlaytestObject = { [field: string]: PlaytestValue };
export type PlaytestInput = { action: string; pressed: boolean; cause?: 'focus-lost' | 'takeover' };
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
  checkpointVersion?: number;
  probes?: {path: string; property: 'position' | 'global_position' | 'linear_velocity' | 'sleeping'}[];
}

export interface PlaytestGame {
  contract: PlaytestContract;
  store: ControlledPlaytestStore<PlaytestObject>;
  pause(paused: boolean): void;
  observe(): Omit<PlaytestState, 'store'>;
  advance(step: number, input: PlaytestInput[], held: ReadonlySet<string>, delta: number): void;
  publish(message: object): boolean;
  restore?: {
    validate(state: PlaytestObject): boolean;
    present(state: Readonly<PlaytestObject>): void;
  };
}

export function playtestJSON(value: unknown): string {
  function sort(item: unknown, depth: number): unknown {
    if (depth > 16) throw Error('Playtest data nested too deeply');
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
    && (value.checkpointVersion === undefined || typeof value.checkpointVersion === 'number'
      && Number.isSafeInteger(value.checkpointVersion) && value.checkpointVersion > 0)
    && (value.probes === undefined || Array.isArray(value.probes) && value.probes.length <= 16
      && value.probes.every(probe => isObject(probe) && typeof probe.path === 'string' && probe.path.startsWith('/root/')
        && probe.path.length <= 512 && ['position', 'global_position', 'linear_velocity', 'sleeping'].includes(String(probe.property))));
}

export function compatiblePlaytestCandidate(source: PlaytestContract, candidate: PlaytestContract): boolean {
  return source.tickRate === candidate.tickRate && source.seed === candidate.seed
    && source.randomAlgorithm === candidate.randomAlgorithm
    && playtestJSON([...source.actions].sort()) === playtestJSON([...candidate.actions].sort())
    && playtestJSON(source.assertions) === playtestJSON(candidate.assertions);
}

export function validPlaytestState(value: unknown): value is PlaytestState {
  return isObject(value) && isObject(value.store) && isObject(value.native) && isObject(value.assertions);
}

export function validPlaytestFrame(value: unknown, contract: PlaytestContract, step: number): value is PlaytestFrame {
  if (!validPlaytestState(value)) return false;
  const frame = value as PlaytestFrame;
  return frame.step === step && Number.isSafeInteger(step) && step > 0 && step <= MAX_PLAYTEST_STEPS
    && Array.isArray(frame.input) && frame.input.length <= 64 && frame.input.every(input =>
      isObject(input) && typeof input.pressed === 'boolean' && contract.actions.includes(input.action)
      && (input.cause === undefined || !input.pressed && (input.cause === 'focus-lost' || input.cause === 'takeover')))
    && Array.isArray(frame.held) && new Set(frame.held).size === frame.held.length
    && frame.held.every(action => contract.actions.includes(action))
    && validClock(frame.clock) && Array.isArray(frame.effects)
      && frame.effects.length <= 64 && frame.effects.every(effect => isObject(effect)
        && ['timer', 'random', 'native', 'external'].includes(effect.kind) && typeof effect.name === 'string'
        && idPattern.test(effect.name) && effect.value !== undefined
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
      && typeof effect.name === 'string' && idPattern.test(effect.name) && effect.value !== undefined)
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

/** Gameplay changes commit once in the current step. The controller owns the step and its side effects. */
export class ControlledPlaytestStore<State extends PlaytestObject> {
  #value: State;
  #native: Readonly<PlaytestObject> = Object.freeze({});
  #next?: State;
  #step = 0;
  #active = false;
  #timers = new Map<string, number>();
  #events: PlaytestEffect[] = [];
  #pending: PlaytestEffect[] = [];
  #rng?: number;
  readonly seed?: number;
  readonly stateVersion: string;

  constructor(stateVersion: string, initial: State, seed?: number) {
    if (!idPattern.test(stateVersion) || seed !== undefined && !validRandomState(seed))
      throw Error('Invalid controlled store identity');
    this.stateVersion = stateVersion;
    this.seed = this.#rng = seed;
    this.#value = clone(initial);
  }

  get value(): Readonly<State> { return this.#value; }
  get step(): number { return this.#step; }
  get native(): Readonly<PlaytestObject> { return this.#native; }

  captureCheckpoint(held: ReadonlySet<string>): PlaytestCheckpoint {
    if (this.#active) throw Error('Checkpoint requires a settled Store');
    return { ...(this.#rng === undefined ? {} : { rng: this.#rng }),
      timers: [...this.#timers], pending: this.#pending.slice(), heldOrder: [...held] };
  }

  restoreCheckpoint(step: number, state: State, checkpoint: PlaytestCheckpoint) {
    if (this.#active || this.#step !== 0) throw Error('Checkpoint needs a fresh Store');
    if ((checkpoint.rng === undefined) !== (this.seed === undefined)
      || checkpoint.rng !== undefined && !validRandomState(checkpoint.rng))
      throw Error('Checkpoint random state does not match the Store');
    const value = clone(state);
    this.restorePendingEvents(checkpoint.pending);
    this.#value = value;
    this.#step = step;
    this.#rng = checkpoint.rng;
    this.#timers = new Map(checkpoint.timers);
  }

  restorePendingEvents(pending: readonly PlaytestEffect[]) {
    if (this.#active) throw Error('Pending events require a settled Store');
    this.#pending = pending.map(effect => clone(effect));
  }

  attachNative(observation: PlaytestObject) {
    if (this.#active) throw Error('Native observation must follow the controlled commit');
    this.#native = clone(observation);
    return this.#native;
  }

  begin(step: number, replay?: PlaytestEffect[]) {
    if (this.#active || step !== this.#step + 1) throw Error('Invalid controlled store step');
    this.#active = true;
    this.#step = step;
    this.#events = [];
    for (const [name, due] of this.#timers) {
      if (due === step) { this.#timers.delete(name); this.#events.push({ kind: 'timer', name, value: due }); }
    }
    // Give native signals and recorded host results the same ordering on both paths.
    this.#events.push(...this.#pending.filter(effect => effect.kind === 'native'),
      ...(replay ?? this.#pending).filter(effect => effect.kind === 'external'));
    this.#pending = [];
  }

  commit(value: State) {
    if (!this.#active || this.#next) throw Error('Controlled store requires one commit per step');
    this.#next = clone(value);
  }

  finish(): PlaytestEffect[] {
    if (!this.#active || !this.#next) throw Error('Controlled store step did not commit');
    if (this.#events.length > 64) throw Error('Controlled effects exceed budget');
    this.#value = this.#next;
    this.#next = undefined;
    this.#active = false;
    return this.#events;
  }

  schedule(name: string, due: number) {
    if (!this.#active || !idPattern.test(name) || !Number.isSafeInteger(due) || due <= this.#step || this.#timers.size >= 64)
      throw Error('Invalid controlled timer');
    this.#timers.set(name, due);
  }

  timerDue(name: string) {
    return this.#active && this.#events.some(effect => effect.kind === 'timer' && effect.name === name);
  }

  random(name: string): number {
    if (!this.#active || !idPattern.test(name)) throw Error('Invalid controlled random read');
    let value = this.#rng;
    if (value === undefined) throw Error('Controlled random requires a configured seed');
    value ^= value << 13;
    value ^= value >>> 17;
    this.#rng = (value ^ (value << 5)) >>> 0;
    this.#events.push({ kind: 'random', name, value: this.#rng });
    return this.#rng;
  }

  /** Queue native signals and host results for consumption at the next logical step. */
  enqueue(name: string, value: PlaytestValue, origin: 'native' | 'external' = 'external') {
    if (!idPattern.test(name) || this.#pending.length >= 64) throw Error('Controlled external effects exceed budget');
    this.#pending.push({ kind: origin, name, value: clone(value) });
  }

  external(name: string): readonly PlaytestValue[] {
    if (!this.#active) throw Error('External results must be consumed in a controlled step');
    // A signal emitted by Godot must be observed again. Only explicitly supplied host results are injected.
    return this.#events.filter(effect => (effect.kind === 'external' || effect.kind === 'native') && effect.name === name).map(effect => effect.value);
  }
}

const comparedFields = ['input', 'held', 'store', 'native', 'assertions', 'effects'] as const;
export function playtestDifferences(expected: PlaytestFrame, actual: PlaytestFrame): string[] {
  return comparedFields.filter(field => playtestJSON(expected[field] ?? null) !== playtestJSON(actual[field] ?? null));
}

type Mode = 'idle' | 'viewing' | 'live' | 'record' | 'preparing' | 'replay' | 'buffering' | 'parked' | 'takeover' | 'branch' | 'failed';

export class PlaytestController {
  private mode: Mode = 'idle';
  private step = 0;
  private target = 0;
  private settled = 0;
  private held = new Set<string>();
  private inputs: PlaytestInput[] = [];
  private applied: PlaytestInput[] = [];
  private source: PlaytestFrame[] = [];
  private sourceThrough = 0;
  private sourceEnd = 0;
  private configured = false;
  private stepped = false;
  private single = false;
  private verifiedThrough = 0;
  private effects: PlaytestEffect[] = [];
  private initial?: PlaytestState;
  private fast = false;
  private compareModel = false;
  private streamFailed = false;
  private transfer = false;
  private waitingForFirstInput = false;

  constructor(private readonly game: PlaytestGame) {
    if (!validPlaytestContract(game.contract) || !(game.store instanceof ControlledPlaytestStore)
      || game.store.stateVersion !== game.contract.stateVersion || game.store.seed !== game.contract.seed)
      throw Error('Invalid playtest project contract');
    if (game.contract.checkpointVersion === 1 && !game.restore) throw Error('Checkpoint-capable projects require a scene presenter');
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
    if (!this.initial || repeated || !this.game.contract.actions.includes(action)) return;
    if (!['idle', 'live', 'record', 'takeover', 'branch'].includes(this.mode)) return;
    // A release from before takeover must not start the new input session.
    if (this.mode === 'takeover' && !pressed && !this.inputs.length) return;
    if (this.inputs.length >= 48) {
      if ((this.mode === 'record' || this.mode === 'branch') && !this.streamFailed) {
        this.emit('capture-ended', { through: this.settled, reason: 'input-capacity' });
        this.streamFailed = true;
      }
      this.inputs = Array.from(this.held, held => ({ action: held, pressed: false }));
    }
    this.inputs.push({ action, pressed });
  }

  releaseInput() {
    if (!['idle', 'live', 'record', 'branch', 'takeover'].includes(this.mode)) return;
    const held = new Set(this.held);
    for (const edge of this.inputs) {
      if (edge.pressed) held.add(edge.action);
      else held.delete(edge.action);
    }
    if (this.mode === 'takeover') { this.inputs = []; return; }
    for (const action of held) this.inputs.push({ action, pressed: false, cause: 'focus-lost' });
  }

  private observe(): PlaytestState {
    const { native, assertions } = this.game.observe();
    return { store: this.game.store.value, native: this.game.store.attachNative(native), assertions };
  }

  command(message: unknown): boolean {
    if (!isObject(message) || message.channel !== PLAYTEST_CHANNEL) return false;
    const command = message.command;
    const reject = (reason: string) => this.emit('rejected', { command, request: message.request ?? null, reason, step: this.step });
    const acknowledge = (fields: object = {}) => this.emit('ack', { command, request: message.request ?? null, ...fields });
    if (!this.initial) { reject('baseline-unavailable'); return true; }
    if (this.mode === 'viewing' && command !== 'describe' && command !== 'view-frame') { reject('view-only'); return true; }
    switch (command) {
      case 'describe':
        acknowledge({ contract: this.game.contract, initial: this.initial, step: this.step, mode: this.mode, controlled: this.configured });
        break;
      case 'view-frame': {
        const presenter = this.game.restore;
        const { step, store } = message;
        if (this.game.contract.checkpointVersion !== 1 || !presenter || !this.configured
          || (this.mode !== 'idle' && this.mode !== 'viewing') || this.step || this.inputs.length
          || typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0 || step > MAX_PLAYTEST_STEPS
          || !isObject(store)) { reject('view-unavailable'); break; }
        try {
          const state = clone(store);
          if (!presenter.validate(state)) { reject('view-unavailable'); break; }
          this.mode = 'viewing';
          this.game.pause(true);
          presenter.present(state);
          acknowledge({ step, afterDraw: true });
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
          || this.mode !== 'idle' || this.step || this.inputs.length
          || !isObject(frame) || typeof frame.step !== 'number' || typeof steps !== 'number'
          || !Number.isSafeInteger(steps) || steps < frame.step || steps > MAX_PLAYTEST_STEPS
          || !validPlaytestFrame(frame, this.game.contract, frame.step) || !validPlaytestCheckpoint(frame, this.game.contract)) {
          reject('checkpoint-unavailable'); break;
        }
        try {
          if (!presenter.validate(frame.store)) { reject('checkpoint-unavailable'); break; }
          this.game.pause(true);
          this.game.store.restoreCheckpoint(frame.step, frame.store, frame.checkpoint!);
          this.held = new Set(frame.checkpoint!.heldOrder);
          presenter.present(this.game.store.value);
          const observed = this.observe();
          const expected = { store: frame.store, native: frame.native, assertions: frame.assertions };
          if (playtestJSON(observed) !== playtestJSON(expected)
            || playtestJSON(this.game.store.captureCheckpoint(this.held)) !== playtestJSON(frame.checkpoint)) throw Error('Checkpoint readback differs');
          this.step = this.settled = this.sourceThrough = frame.step;
          this.sourceEnd = steps;
          this.mode = 'parked';
          acknowledge({ step: this.step, afterDraw: true });
        } catch {
          this.mode = 'failed';
          reject('checkpoint-failed');
        }
        break;
      }
      case 'record':
        if (this.step || this.mode !== 'idle') { reject('recording-needs-new-run'); break; }
        if (!this.configured) { reject('unqualified-clock'); break; }
        this.mode = 'record';
        this.waitingForFirstInput = true;
        this.game.pause(true);
        acknowledge();
        break;
      case 'end-recording':
        if (this.mode === 'record' || this.mode === 'branch') {
          this.mode = 'live';
          if (this.step === 0 && this.waitingForFirstInput) {
            this.waitingForFirstInput = false;
            this.game.pause(false);
          }
        }
        if (this.mode === 'takeover') {
          this.inputs = [];
          this.mode = 'parked';
        }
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
      case 'source-ready':
        if (this.mode !== 'buffering' || !this.source.length) { reject('source-range'); break; }
        this.startReplay();
        acknowledge();
        break;
      case 'source-failed':
        if (this.mode === 'buffering') this.fail('source-unavailable');
        acknowledge();
        break;
      case 'takeover':
        if (this.mode !== 'parked' || this.compareModel) { reject('takeover-unavailable'); break; }
        this.inputs = [];
        this.mode = 'takeover';
        acknowledge();
        break;
      default:
        reject('unsupported-command');
    }
    return true;
  }

  private startReplay() {
    if (this.source.length) {
      this.mode = 'replay';
      this.game.pause(false);
    } else {
      this.mode = 'buffering';
      this.game.pause(true);
      if (!this.emit('source-needed', { step: this.step, through: Math.min(this.target, this.step + 32), verifiedThrough: this.verifiedThrough })) this.fail('transport-capacity');
    }
  }

  budget(): number {
    if (this.mode !== 'replay' || !this.fast && !this.single) return 0;
    return Math.min(this.target - this.step, this.source.length, this.single ? 1 : 24);
  }

  advance(delta: number) {
    if (!this.initial || ['viewing', 'preparing', 'buffering', 'parked', 'takeover', 'failed'].includes(this.mode)) return;
    if (this.step === 0 && this.mode !== 'replay' && !this.inputs.some(input => input.pressed)) return;
    if (this.mode === 'idle') this.mode = 'live';
    if (this.step === MAX_PLAYTEST_STEPS && (this.mode === 'record' || this.mode === 'branch')) {
      this.emit('capture-ended', { through: this.settled, reason: 'step-capacity' });
      this.mode = 'live';
    }
    const input = this.mode === 'replay' ? this.source[0].input : this.inputs.splice(0);
    if (this.transfer) {
      input.unshift(...Array.from(this.held, action => ({ action, pressed: false, cause: 'takeover' as const })));
      this.transfer = false;
    }
    for (const edge of input) {
      if (edge.pressed) this.held.add(edge.action);
      else this.held.delete(edge.action);
    }
    this.applied = input;
    this.step++;
    try {
      this.game.store.begin(this.step, this.mode === 'replay' ? this.source[0].effects : undefined);
      this.game.advance(this.step, input, this.held, delta);
      this.effects = this.game.store.finish();
      this.stepped = true;
    } catch {
      if (this.mode === 'replay') this.fail('controlled-step-invalid');
      else this.interruptCapture('controlled-step-invalid', true);
    }
  }

  /** Called by Godot after each physics solve, including a paused iteration. */
  postStep(clock: PlaytestClock, tickRate = 60, driverCount = 1, timeScale = 1) {
    this.configured = validClock(clock) && tickRate === PLAYTEST_TICK_RATE && driverCount === 1 && timeScale === 1;
    if (!this.configured) {
      if (this.mode === 'replay' || this.mode === 'buffering') this.fail('unqualified-clock');
      else if (this.mode === 'record' || this.mode === 'branch') this.interruptCapture('unqualified-clock', true);
      return;
    }
    if (this.mode === 'takeover' && this.inputs.some(input => input.pressed)) {
      this.transfer = true;
      this.mode = 'branch';
      this.game.pause(false);
      this.emit('started-branch', { step: this.step });
    } else if (this.waitingForFirstInput && this.step === 0
      && ['idle', 'record', 'live'].includes(this.mode) && this.inputs.some(input => input.pressed)) {
      this.waitingForFirstInput = false;
      this.game.pause(false);
    }
    if (!this.stepped || this.step === this.settled) return;
    this.stepped = false;
    this.settled = this.step;
    const state = this.observe();
    if (this.mode === 'live' || this.streamFailed && (this.mode === 'record' || this.mode === 'branch')) return;
    const frame: PlaytestFrame = {
      step: this.step, input: this.applied, held: [...this.held].sort(), ...state,
      clock, effects: this.effects, nativeSource: 'project',
      ...(this.game.contract.checkpointVersion === 1 ? { checkpoint: this.game.store.captureCheckpoint(this.held) } : {}),
    };
    if (!validPlaytestFrame(frame, this.game.contract, this.step) || playtestBytes(playtestJSON(frame)) > MAX_FRAME_BYTES) {
      if (this.mode === 'replay') this.fail('frame-capacity');
      else this.interruptCapture('frame-capacity');
      return;
    }
    if (this.mode === 'record' || this.mode === 'branch' || this.compareModel) {
      if (!this.emit('frame', { frame })) {
        if (this.compareModel) this.fail('transport-capacity');
        else this.interruptCapture('transport-capacity');
        return;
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
        if (!differences.length && this.step === this.target) {
          // A branch can consume pending host effects without a next source frame.
          this.game.store.restorePendingEvents(expected.checkpoint.pending);
          frame.checkpoint.pending = expected.checkpoint.pending;
        }
      }
      if (differences.length) { this.fail('diverged', differences); return; }
      this.verifiedThrough = this.step;
    }
    if (this.step >= this.target) {
      this.mode = 'parked';
      this.game.pause(true);
      this.emit('parked', { step: this.step, frame, sourceEnd: this.step === this.sourceEnd });
    } else if (!this.source.length) this.startReplay();
  }

  private fail(reason: string, differences?: string[]) {
    this.mode = 'failed';
    this.game.pause(true);
    this.emit('replay-ended', { reason, step: this.step, verifiedThrough: this.verifiedThrough,
      ...(differences ? { differences } : {}) });
  }

  private interruptCapture(reason: string, contractFailed = false) {
    this.mode = contractFailed ? 'failed' : 'live';
    this.streamFailed = true;
    this.emit('capture-ended', { through: this.step - 1, reason });
  }
}
