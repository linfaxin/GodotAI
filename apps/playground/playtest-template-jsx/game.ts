import * as React from 'react';
import {
  createRoot, useGameStore, usePlaytestPresentation,
  type EngineEntryCapability, type EngineRuntimeHost, type GameStoreReader,
} from '@godot-js/react/engine';
import { Key, PackedScene, ResourceLoader, type Node } from 'godot';
import {
  ControlledPlaytestStore, PlaytestController, PLAYTEST_TICK_RATE,
  type PlaytestContract, type PlaytestInput, type PlaytestObject,
} from './Playtest';
import { requireSynchronous, type StoreRecipe, type StoreSnapshot } from './store';
import type Driver from './Driver';

type Binding<S> = { initial: S; context: React.Context<GameStoreReader<StoreSnapshot<S>> | null> };
type Step<S, A extends string> = {
  readonly input: {
    readonly edges: readonly Readonly<PlaytestInput & { action: A }>[];
    held(action: A): boolean;
  };
  read(): StoreSnapshot<S>;
  commitChange(reason: string, recipe: StoreRecipe<S>): void;
};
type Assertion<S> = {
  kind: PlaytestContract['assertions'][string];
  test(state: StoreSnapshot<S>): boolean;
};
type Actions = Record<string, readonly string[]>;

export function createGameStore<S extends PlaytestObject>(initial: S) {
  const context = React.createContext<GameStoreReader<StoreSnapshot<S>> | null>(null);
  function useStore<T>(select: (state: StoreSnapshot<S>) => T) {
    const reader = React.useContext(context);
    if (!reader) throw Error('useStore requires the matching bindStore');
    return useGameStore(reader, select);
  }
  return { useStore, bindStore: { initial, context } };
}

const codes = new Map([
  ['ArrowLeft', Key.KEY_LEFT], ['ArrowRight', Key.KEY_RIGHT],
  ['KeyA', Key.KEY_A], ['KeyD', Key.KEY_D], ['KeyJ', Key.KEY_J], ['Space', Key.KEY_SPACE],
]);

function keyboard(actions: Actions) {
  const keys: Record<string, string> = {};
  const native = new Map<number, string>();
  for (const [action, bindings] of Object.entries(actions)) {
    if (!Array.isArray(bindings) || !bindings.length) throw Error('Missing keys for actions.' + action);
    for (const code of bindings) {
      const key = codes.get(code);
      if (key === undefined) throw Error('Unknown key in actions.' + action + ': ' + code);
      if (Object.hasOwn(keys, code)) throw Error('Duplicate key in actions.' + action + ': ' + code);
      keys[code] = action;
      native.set(Number(key), action);
    }
  }
  return { keys, native };
}

export function renderGame<S extends PlaytestObject, const M extends Actions>(
  Scene: React.ComponentType,
  options: {
    bindStore: Binding<S>;
    stateVersion: string;
    actions: M;
    onInput?(step: Step<NoInfer<S>, NoInfer<keyof M & string>>): void;
    tick?(step: Step<NoInfer<S>, NoInfer<keyof M & string>> & { readonly step: number; readonly delta: number }): void;
    assertions: Record<string, Assertion<NoInfer<S>>>;
  },
) {
  return async function start(ctx: { mount: Node; entry?: EngineEntryCapability; host?: EngineRuntimeHost }) {
    const { bindStore, stateVersion, actions, onInput, tick, assertions } = options;
    if (!onInput && !tick) throw Error('Provide onInput or tick');
    const { keys, native } = keyboard(actions);
    const checks = Object.entries(assertions);
    const store = new ControlledPlaytestStore<S>(stateVersion, bindStore.initial);

    // Keep the rule name visible when the controller aborts the step.
    function ruleError(name: string, error: unknown): never {
      const message = name + ': ' + (error instanceof Error ? error.message : 'callback failed');
      if (!ctx.host?.reportDiagnostic({ kind: 'caught', message })) console.error(message);
      throw error;
    }

    type Action = keyof M & string;
    function run(step: number, edges: PlaytestInput[], held: ReadonlySet<string>, delta?: number) {
      // Each callback borrows its own access to the current transaction.
      function invoke(name: string, callback: (context: Step<S, Action>) => void) {
        let active = true;
        const check = () => { if (!active) throw Error(name + ' has ended'); };
        try {
          requireSynchronous(callback({
            input: { edges: edges as (PlaytestInput & { action: Action })[], held: action => held.has(action) },
            read() { check(); return store.read(); },
            commitChange(reason, recipe) { check(); store.commitChange(reason, recipe); },
          }), name);
        } catch (error) { ruleError(name, error); }
        finally { active = false; }
      }
      if (onInput && edges.length) invoke('onInput', onInput);
      if (tick && delta !== undefined) invoke('tick', context => tick({ ...context, step, delta }));
    }

    let driver: Driver | undefined;
    const playtest: PlaytestController<S> = new PlaytestController<S>({
      store, staged: {}, inputMap: { keys },
      contract: {
        version: 1, stateVersion, tickRate: PLAYTEST_TICK_RATE, inputFrames: true,
        actions: Object.keys(actions),
        assertions: Object.fromEntries(checks.map(([name, check]) => [name, check.kind])),
      },
      observe: state => ({
        native: {},
        assertions: Object.fromEntries(checks.map(([name, check]) => {
          try {
            const result = check.test(state);
            if (typeof result !== 'boolean') {
              requireSynchronous(result, 'assertions.' + name);
              throw Error('assertions.' + name + ' must return a boolean');
            }
            return [name, result];
          } catch (error) { return ruleError('assertions.' + name, error); }
        })),
      }),
      advance: (step, input, held, delta) => run(step, input, held, delta),
      applyInput: (step, input, held) => run(step, input, held),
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
      entry: ctx.entry, runtimeHost: ctx.host,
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
      React.useLayoutEffect(() => playtest.ready({ pause: false }), []);
      return React.createElement(bindStore.context.Provider, { value: store.reader }, React.createElement(Scene));
    }

    let closing: Promise<void> | undefined;
    async function close() {
      try {
        if (driver) {
          driver.get_parent()?.remove_child(driver);
          driver.queue_free();
        }
      } finally {
        const result = await root.close();
        if (result.status !== 'complete') throw Error('React cleanup ' + result.status);
      }
    }
    const cleanup = () => closing ??= close();
    try {
      binding = root.bindPlaytest(store.reader, value => { playtest.command(value); });
      driver = (ResourceLoader.load('res://driver.tscn') as PackedScene).instantiate() as Driver;
      driver.keys = native;
      driver.playtest = playtest;
      ctx.mount.add_child(driver);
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
