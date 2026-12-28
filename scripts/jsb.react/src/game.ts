import * as React from 'react';
import type { NativeScene } from './internal/scene';
import {
  EngineNode, createRoot, getCurrentEngineRoot, useGameStore, usePlaytestPresentation,
  type EngineEntryCapability, type EngineRuntimeHost, type GameStoreReader,
} from './engine';
import type { PlaytestInput } from '@godot-js/engine/playtest/game' with { 'resolution-mode': 'import' };

// The private CJS bundle contains the controller and its Store constructor together.
type Runtime = typeof import('@godot-js/engine/playtest/game', { with: { 'resolution-mode': 'import' } });
type Scroll = typeof import('@godot-js/engine/playtest/scroll', { with: { 'resolution-mode': 'import' } });
declare function require(name: './internal/game-runtime.js'): Pick<Scroll, 'bindPlaytestScroll'> & Pick<Runtime,
  'ControlledPlaytestStore' | 'PlaytestController' | 'PLAYTEST_GROUP' | 'PLAYTEST_TICK_RATE' | 'requireSynchronous'>;
const { ControlledPlaytestStore, PlaytestController, PLAYTEST_GROUP, PLAYTEST_TICK_RATE, requireSynchronous, bindPlaytestScroll } =
  require('./internal/game-runtime.js');

type Value = null | number | boolean | string | Value[] | { [field: string]: Value };
type State = Record<string, Value>;
type Snapshot<S> = { readonly [K in keyof S]: Snapshot<S[K]> };
const bindingKey = Symbol('gameStore');
type Initial<S> = S | ((storage: Readonly<Record<string, unknown>>) => S);
type Binding<S> = {
  readonly [bindingKey]: { initial: Initial<S>; context: React.Context<GameStoreReader<Snapshot<S>> | null> };
};

export function createGameStore<S extends State>(initial: Initial<S>) {
  const context = React.createContext<GameStoreReader<Snapshot<S>> | null>(null);
  function useStore<T>(select: (state: Snapshot<S>) => T) {
    const reader = React.useContext(context);
    if (!reader) throw Error('useStore requires the matching bindStore');
    return useGameStore(reader, select);
  }
  const bindStore: Binding<S> = { [bindingKey]: { initial, context } };
  return { useStore, bindStore };
}

// Use the active root's constructors. Loading the SDK never requires a native engine.
function useGodot() {
  const root = getCurrentEngineRoot();
  if (!root) throw Error('Game components require an engine root');
  return root.godot;
}

function gameColor(color: string | undefined, Color: new (value: string) => object, node: 'Text' | 'Rect') {
  if (color === undefined) return undefined;
  if (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)) throw Error(node + '.color expects #RRGGBB');
  return new Color(color);
}

export function Rect({ x, y, width, height, color }: {
  x: number; y: number; width: number; height: number; color?: string;
}): React.ReactElement {
  const { ColorRect, Vector2, Color } = useGodot();
  return React.createElement(EngineNode, {
    ctor: ColorRect,
    native: {
      position: new Vector2(x, y), size: new Vector2(width, height),
      color: gameColor(color, Color, 'Rect'),
    },
  });
}

export function Text({ x, y, text, color, fontSize }: {
  x: number; y: number; text: string; color?: string; fontSize?: number;
}): React.ReactElement {
  if (fontSize !== undefined && (!Number.isInteger(fontSize) || fontSize < 1 || fontSize > 0x7fffffff))
    throw Error('Text.fontSize expects an integer in 1..2147483647');
  const { Label, Vector2, Color } = useGodot();
  return React.createElement(EngineNode, {
    ctor: Label,
    native: {
      position: new Vector2(x, y), text,
      'theme_override_colors/font_color': gameColor(color, Color, 'Text'),
      'theme_override_font_sizes/font_size': fontSize,
    },
  });
}

const keyNames = {
  ArrowLeft: 'KEY_LEFT', ArrowRight: 'KEY_RIGHT', ArrowUp: 'KEY_UP', ArrowDown: 'KEY_DOWN',
  KeyA: 'KEY_A', KeyD: 'KEY_D', KeyW: 'KEY_W', KeyS: 'KEY_S',
  KeyJ: 'KEY_J', KeyR: 'KEY_R', Space: 'KEY_SPACE', Enter: 'KEY_ENTER',
  // These bindings are sampled by the capture host rather than Godot Key.
  'Gamepad0.Button0': null, 'Gamepad0.Button13': null, 'Gamepad0.Button14': null, 'Gamepad0.Button15': null,
} as const;
type Code = keyof typeof keyNames;
type Actions = Record<string, readonly [Code, ...Code[]]>;

function keyboard(actions: Actions, Key: Record<NonNullable<typeof keyNames[Code]>, number | bigint>) {
  const keys: Record<string, string> = {};
  const native = new Map<number, string>();
  for (const [action, bindings] of Object.entries(actions)) {
    if (!Array.isArray(bindings) || !bindings.length) throw Error('Missing keys for actions.' + action);
    for (const code of bindings) {
      if (typeof code !== 'string' || !Object.hasOwn(keyNames, code)) throw Error('Unknown key in actions.' + action + ': ' + code);
      if (Object.hasOwn(keys, code)) throw Error('Duplicate key in actions.' + action + ': ' + code);
      keys[code] = action;
      const name = keyNames[code as Code];
      if (name === null) continue;
      const key = Number(Key[name]);
      if (!Number.isSafeInteger(key)) throw Error('Missing native key in actions.' + action + ': ' + code);
      if (native.has(key)) throw Error('Duplicate key in actions.' + action + ': ' + code);
      native.set(key, action);
    }
  }
  return { keys, native };
}

type Pointer = {
  device: 'mouse' | 'touch'; id: number; phase: 'down' | 'move' | 'up' | 'cancel'; x: number; y: number;
};
type Step<S, A extends string> = {
  readonly input: { held(action: A): boolean };
  read(): Snapshot<S>;
  commitChange(reason: string, recipe: (draft: S) => undefined): void;
  /** Requires a fixed seed in renderGame, e.g. seed: 1. */
  random(name: string): number;
  /** Requires storage in renderGame. An empty object is valid. */
  readStorage(key: string): unknown;
  /** Requires storage in renderGame. An empty object is valid. */
  writeStorage(key: string, value: Value | undefined): void;
};
type WithEdges<A extends string> = {
  readonly input: {
    readonly edges: readonly { readonly action: A; readonly pressed: boolean; readonly cause?: 'focus-lost' | 'takeover' }[];
  };
};
type Tick = {
  schedule(name: string, dueStep: number): void;
  timerDue(name: string): boolean;
  readonly step: number;
  readonly delta: number;
  /** Active contacts after this tick's events. Requires pointers: true. */
  activePointers(): readonly Readonly<Pick<Pointer, 'device' | 'id' | 'x' | 'y'>>[];
  /** Ordered changes for this tick. Requires pointers: true. */
  pointerEvents(): readonly Readonly<Pointer>[];
};
type Options<S, M> = {
  bindStore: Binding<S>;
  stateVersion: string;
  seed?: number;
  pointers?: true;
  storage?: State;
  actions: M;
  /** Opt into frame viewing and restore only when the Store contains the entire simulation. */
  validateStoreCheckpoint?(state: Readonly<Record<string, unknown>>): boolean;
  assertions: Record<string, {
    kind: 'target' | 'checkpoint' | 'invariant';
    test(state: Snapshot<NoInfer<S>>, native: Readonly<Record<string, unknown>>): boolean;
  }>;
};
type InputRules<S, A extends string> = {
  onInput(step: Step<S, A> & WithEdges<A>): undefined;
} & ({ pointers?: never; tick?: never } | { tick(step: Step<S, A> & Tick): undefined });
type TickRules<S, A extends string> = {
  onInput?: never;
  tick(step: Step<S, A> & Tick & WithEdges<A>): undefined;
};
type Offset = { x: number; y: number };
type Start<S> = (ctx: {
  mount: object; godot: object; entry?: EngineEntryCapability; host?: EngineRuntimeHost;
  /** @internal Scene integration supplied by the template entry, never by a rule. */
  scene?: {
    warmup?(): boolean;
    probes?: { path: string; property: 'position' | 'rotation' | 'global_position' | 'linear_velocity' | 'sleeping' }[];
    scroll?: {
      effect: string;
      select(state: Snapshot<S>): Offset;
      bindingKey(state: Snapshot<S>): string;
      viewport: {
        read(): Offset;
        write(value: Readonly<Offset>): void;
        subscribe(change: () => void): () => void;
      };
    };
    apply?(state: Snapshot<S>): void;
    settled?(state: Snapshot<S>): void;
    observe(state: Snapshot<S>): State;
    takeover?: 'rebuild' | 'in-place';
    validate?(state: Readonly<Record<string, unknown>>): boolean;
    present?(state: Snapshot<S>, native?: Readonly<Record<string, unknown>>): void;
    rebuild?(state: Snapshot<S>, native: Readonly<Record<string, unknown>>): boolean | void;
  };
}) => Promise<() => Promise<void>>;

interface Driver {
  controlled: boolean;
  group: string;
  pointers: boolean;
  consumeKeys: boolean;
  warmup?: () => boolean;
  settled?: () => void;
  keys: ReadonlyMap<number, string>;
  playtest: unknown;
  get_tree(): { paused: boolean };
  get_parent(): { remove_child(child: Driver): void } | null;
  queue_free(): void;
  releaseKeys(): void;
  _godotai_playtest_settled(): void;
}

// Contextually type tick without edges when onInput owns edge delivery.
export function renderGame<S extends State, const M extends Actions>(
  Scene: React.ComponentType, options: Options<S, M> & InputRules<NoInfer<S>, NoInfer<keyof M & string>>,
): Start<S>;
export function renderGame<S extends State, const M extends Actions>(
  Scene: React.ComponentType, options: Options<S, M> & TickRules<NoInfer<S>, NoInfer<keyof M & string>>,
): Start<S>;
export function renderGame<S extends State, const M extends Actions>(
  Scene: React.ComponentType,
  options: Options<S, M> & (InputRules<S, keyof M & string> | TickRules<S, keyof M & string>),
): Start<S> {
  return async function start(ctx) {
    const { bindStore, stateVersion, seed, actions, onInput, tick, assertions, validateStoreCheckpoint, storage, pointers } = options;
    const scene: NativeScene<NonNullable<typeof ctx.scene>> | undefined = ctx.scene;
    const contact = scene?.contact;
    const motion = scene?.motion;
    if ((contact || motion) && !tick) throw Error('Native contacts and motion require tick');
    if (contact && (typeof contact.listen === 'function') === (typeof contact.inside === 'function'))
      throw Error('Provide exactly one contact source: listen or inside');
    if (scene && validateStoreCheckpoint) throw Error('A native scene must validate its own checkpoints');
    const validate = scene?.validate ?? validateStoreCheckpoint;
    const takeover = validateStoreCheckpoint ? 'in-place' : scene?.takeover;
    const inPlace = takeover === 'in-place';
    if (scene && (!!scene.validate !== !!scene.present || (scene.rebuild && !scene.validate)
        || (takeover && !scene.rebuild)))
      throw Error('Incomplete scene checkpoint configuration');
    if (validateStoreCheckpoint !== undefined && typeof validateStoreCheckpoint !== 'function')
      throw Error('validateStoreCheckpoint must be a function');
    const controlled = !!ctx.entry?.bindReactPlaytest;
    if (!onInput && !tick) throw Error('Provide onInput or tick');
    if (pointers && !tick) throw Error('Pointer input requires tick');
    if (onInput !== undefined && typeof onInput !== 'function') throw Error('onInput must be a function');
    if (tick !== undefined && typeof tick !== 'function') throw Error('tick must be a function');
    if (!bindStore?.[bindingKey]) throw Error('Use bindStore from createGameStore');
    const { initial, context } = bindStore[bindingKey];
    const godot = ctx.godot as {
      Key: Parameters<typeof keyboard>[1];
      ResourceLoader: { load(path: string): { instantiate(): Driver | null } | null };
    };
    const actionNames = Object.keys(actions);
    if (!pointers && !actionNames.length) throw Error('actions must be non-empty unless pointers is true');
    const checks = Object.entries(assertions);
    if (!checks.length) throw Error('assertions must be non-empty');
    const { keys, native } = keyboard(actions, godot.Key);
    const store = new ControlledPlaytestStore<S>(stateVersion, initial, seed, { storage });
    let scroll: ReturnType<typeof bindPlaytestScroll<S>> | undefined;

    // Keep the rule name visible when the controller aborts the step.
    function ruleError(name: string, error: unknown): never {
      const message = name + ': ' + (error instanceof Error ? error.message : 'callback failed');
      if (!ctx.host?.reportDiagnostic({ kind: 'caught', message })) console.error(message);
      throw error;
    }

    function objectScope(key: string) {
      return store.createScope(state => {
        const target = state[key];
        if (!Object.hasOwn(state, key) || !target || typeof target !== 'object' || Array.isArray(target))
          throw Error('Invalid native target: ' + key);
        return target;
      });
    }

    type Action = keyof M & string;
    function run(step: number, edges: PlaytestInput[], held: ReadonlySet<string>, delta?: number) {
      // A native move may already have happened even if the rule catches its error.
      let motionFailure: Error | undefined;
      function motionSampler(key: string, check: () => void) {
        let sampling = false;
        return function sampleMotion<T extends object>(previous: T, sample: () => T): T {
          check();
          if (motionFailure) throw motionFailure;
          try {
            if (sampling) throw Error('Reentrant sampling');
            sampling = true;
            const scope = objectScope(key);
            const target = scope.read();
            if (!target || target !== previous) throw Error('Stale target');
            const pose = sample();
            requireSynchronous(pose, 'Sample');
            if (!pose || typeof pose !== 'object' || Array.isArray(pose)) throw Error('Invalid native sample');
            if (scope.read() !== target) throw Error('Stale target');
            scope.writeback(pose, { expectedTarget: target });
            return pose;
          } catch (error) {
            motionFailure ??= Error('Motion ' + key + ': ' + (error instanceof Error ? error.message : 'sampling failed'), { cause: error });
            throw motionFailure;
          } finally { sampling = false; }
        };
      }

      function invoke(name: string, callback: (scope: Step<S, Action>, check: () => void) => undefined) {
        let active = true;
        const check = () => { if (!active) throw Error(name + ' has ended'); };
        try {
          callback({
            input: { held(action) { check(); return held.has(action); } },
            read() { check(); return store.read(); },
            commitChange(reason, recipe) { check(); store.commitChange(reason, recipe); },
            random(name) { check(); return store.random(name); },
            readStorage(key) {
              check();
              if (!storage) throw Error('readStorage requires storage');
              return store.readStorage(key);
            },
            writeStorage(key, value) {
              check();
              if (!storage) throw Error('writeStorage requires storage');
              store.writeStorage(key, value);
            },
          }, check);
        } catch (error) { ruleError(name, error); }
        finally { active = false; }
      }
      const withEdges = (scope: Step<S, Action>) => ({
        ...scope, input: { ...scope.input, edges: edges as (PlaytestInput & { action: Action })[] },
      });
      if (onInput && edges.length) invoke('onInput', scope => {
        requireSynchronous(onInput(withEdges(scope)), 'onInput');
      });
      if (delta === undefined) return;
      if (tick) invoke('tick', (scope, check) => {
        const clock: Tick = {
          step, delta,
          schedule(name, due) { check(); store.schedule(name, due); },
          timerDue(name) { check(); return store.timerDue(name); },
          activePointers() {
            check();
            const active = store.activePointers();
            if (!active) throw Error('activePointers requires pointers: true');
            return active.map(({ device, id, x, y }) => ({ device, id, x, y }));
          },
          pointerEvents() {
            check();
            if (!pointers) throw Error('pointerEvents requires pointers: true');
            return store.pointerEvents();
          },
        };
        // Only a physical tick can consume contacts or generate a new occupancy edge.
        const inside = contact?.inside?.(store.read());
        try {
          if (contact) contact.count = store.external(contact.name, 'native').length;
          if (motion) motion.run = motionSampler(motion.key, check);
          const result = onInput ? tick({ ...scope, ...clock }) : tick({ ...withEdges(scope), ...clock });
          requireSynchronous(result, 'tick');
          if (motionFailure) throw motionFailure;
          if (contact?.inside && !inside && contact.inside(store.read()) && !store.enqueue(contact.name, 1, 'native'))
            throw Error('Contact rejected: ' + contact.name);
        } finally {
          if (contact) contact.count = undefined;
          if (motion) motion.run = undefined;
        }
      });
      scroll?.advance();
    }

    // Solver-driven bodies are sampled together, after prepare and before observation.
    const sample = scene?.afterSolve;
    function afterSolve() {
      let field = '';
      try {
        const values = sample!(store.read());
        requireSynchronous(values, 'Scene writeback');
        if (!values || typeof values !== 'object' || Array.isArray(values)) throw Error('Expected a sample object');
        for (const [key, value] of Object.entries(values)) {
          field = ' ' + key;
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid native sample');
          objectScope(key).writeback(value);
        }
      } catch (error) { ruleError('Scene writeback' + field, error); }
    }

    let driver: Driver | undefined;
    // A pure input frame cannot deliver pointer events or tick-owned edges.
    const inputFrames = !!onInput && !pointers;
    const playtest = new PlaytestController<S>({
      store, staged: {
        apply(state) {
          scroll?.present(state);
          return scene?.apply?.(state);
        },
        writeback: sample ? afterSolve : undefined,
      },
      inputMap: { keys, ...(pointers && { canvasPointers: true }) },
      ...(inPlace && { trial: true as const }), // The host still checks the exact build.
      ...(validate && {
        restore: {
          validate(state: Readonly<Record<string, unknown>>) {
            const valid = validate(state);
            requireSynchronous(valid, 'Checkpoint validation');
            return valid === true;
          },
          // Store-only games have no native simulation to rebuild.
          rebuild: scene ? scene.rebuild : () => {},
          present(state: Snapshot<S>, native?: Readonly<Record<string, unknown>>) {
            scroll?.present(state);
            requireSynchronous(scene?.present?.(state, native), 'Scene presentation');
            return binding.present();
          },
        },
      }),
      contract: {
        version: 1, stateVersion, tickRate: PLAYTEST_TICK_RATE, ...(inputFrames && { inputFrames: true }),
        ...(seed !== undefined && { seed, randomAlgorithm: 'xorshift32-v1' as const }),
        ...(pointers && { pointers: true as const }),
        ...(storage && { storage: true as const }),
        ...(scene?.probes && { probes: scene.probes }),
        ...(validate && { checkpointVersion: 1 as const }),
        ...(takeover && { checkpointTakeover: true as const }),
        ...(inPlace && {
          historyRequirement: 'diagnostic',
          checkpointRetention: true, checkpointInPlace: true,
        } as const),
        actions: actionNames,
        assertions: Object.fromEntries(checks.map(([name, check]) => [name, check.kind])),
      },
      observe(state) {
        const native = scene?.observe(state) ?? {};
        const assertions = Object.fromEntries(checks.map(([name, check]) => {
          try {
            const result = check.test(state, native);
            if (typeof result !== 'boolean') {
              requireSynchronous(result, 'assertions.' + name);
              throw Error('assertions.' + name + ' must return a boolean');
            }
            return [name, result];
          } catch (error) { return ruleError('assertions.' + name, error); }
        }));
        return { native, assertions };
      },
      advance: (step, input, held, delta) => run(step, input, held, delta),
      ...(inputFrames && { applyInput: (step, input, held) => run(step, input, held) }),
      pause: paused => { driver!.get_tree()!.paused = paused; },
      publish(message) {
        // The Worker retires the sampler here. Its final keyups won't reach the native driver.
        const event = message as { kind?: string; command?: string; captureSeek?: boolean };
        if (event.kind === 'capture-ended' ||
            (event.kind === 'ack' && event.command === 'end-recording' && !event.captureSeek))
          driver?.releaseKeys();
        return binding.emit(message);
      },
    });

    let failure: unknown;
    const root = createRoot(ctx.mount, {
      godot, entry: ctx.entry, runtimeHost: ctx.host,
      onError(error, info) {
        if (info.kind === 'uncaught' || info.kind === 'runtime') {
          failure ??= error;
          root.requestShutdown();
        }
        ctx.host?.reportDiagnostic({ ...info, message: error instanceof Error ? error.message : 'React callback failed' });
      },
    });
    let binding: ReturnType<typeof root.bindPlaytest>;
    function Screen() {
      usePlaytestPresentation(binding);
      React.useLayoutEffect(() => { if (!scene?.warmup) playtest.ready({ pause: !!scene && controlled }); }, []);
      return React.createElement(context.Provider, { value: store.reader }, React.createElement(Scene));
    }

    let closing: Promise<void> | undefined;
    async function close() {
      try {
        scroll?.dispose();
        if (driver) {
          try { driver.get_parent()?.remove_child(driver); }
          finally { driver.queue_free(); }
        }
      } finally {
        const result = await root.close();
        if (result.status !== 'complete') throw Error('React cleanup ' + result.status);
      }
    }
    const cleanup = () => closing ??= close();
    try {
      if (scene?.scroll) {
        scroll = bindPlaytestScroll<S>({ ...scene.scroll, store, playtest });
        scroll.present(store.read());
      }
      contact?.listen?.(() => {
        if (!closing) store.enqueue(contact.name, 1, 'native');
      });
      if (scene?.apply) requireSynchronous(scene.apply(store.read()), 'Initial scene projection');
      binding = root.bindPlaytest(store.reader, value => { playtest.command(value); });
      const instance = godot.ResourceLoader.load('res://driver.tscn')?.instantiate();
      if (!instance) throw Error('Unable to instantiate res://driver.tscn');
      driver = instance;
      if (sample && typeof driver._godotai_playtest_settled !== 'function')
        throw Error('Scene writeback requires a post-solve driver');
      if (sample && !controlled) throw Error('Scene writeback requires a runtime with a post-solve hook');
      driver.controlled = controlled;
      driver.pointers = !!pointers;
      driver.consumeKeys = !!scene?.scroll;
      driver.warmup = scene?.warmup;
      if (scene?.settled) {
        let step = store.step;
        driver.settled = () => {
          if (step === store.step) return;
          step = store.step;
          requireSynchronous(scene.settled!(store.value), 'Scene settlement');
        };
      }
      driver.group = PLAYTEST_GROUP;
      driver.keys = native;
      driver.playtest = playtest;
      (ctx.mount as { add_child(child: Driver): void }).add_child(driver);
      root.render(React.createElement(Screen));
      await binding.ready;
      if (failure || ctx.entry?.lifetime.cancelled) throw failure ?? Error('Startup cancelled');
      return cleanup;
    } catch (error) {
      await cleanup().catch(cleanupError => console.error(cleanupError));
      throw failure ?? error;
    }
  };
}
