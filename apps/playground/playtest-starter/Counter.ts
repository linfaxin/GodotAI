import { Engine, InputEvent, InputEventKey, Key, Node } from 'godot';
import { ControlledPlaytestStore, PLAYTEST_GROUP, PlaytestController } from './Playtest';

export default class Counter extends Node {
  private readonly store = new ControlledPlaytestStore('counter-v1', { count: 0 }, 1);
  private count = 0;
  private waitingForNativeHook = true;
  private firstPhysicsFrame?: number;
  private readonly observers = new Set<() => void>();
  publish: (value: object) => boolean = () => false;

  readonly getCount = () => this.count;
  readonly subscribe = (observe: () => void) => {
    this.observers.add(observe);
    return () => { this.observers.delete(observe); };
  };

  readonly playtest = new PlaytestController({
    contract: {
      version: 1, stateVersion: this.store.stateVersion, seed: this.store.seed,
      tickRate: 60, randomAlgorithm: 'xorshift32-v1', checkpointVersion: 1,
      actions: ['increment'], assertions: { counted: 'target', validCount: 'invariant' },
    },
    store: this.store,
    pause: paused => { this.get_tree()!.paused = paused; },
    observe: () => ({
      native: {},
      assertions: { counted: this.store.value.count >= 1, validCount: this.validCount(this.store.value.count) },
    }),
    advance: (_step, input) => {
      const count = this.store.value.count + input.filter(edge => edge.action === 'increment' && edge.pressed).length;
      this.store.commit({ count });
      this.present(count);
    },
    publish: value => this.publish(value),
    restore: {
      validate: state => this.validCount(state.count),
      present: state => this.present(Number(state.count)),
    },
  });

  _ready() {
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.add_to_group(PLAYTEST_GROUP);
  }

  _input(event: InputEvent) {
    if (event instanceof InputEventKey && event.physical_keycode === Key.KEY_SPACE)
      this.playtest.input('increment', event.pressed, event.echo);
  }

  _notification(what: number) {
    if (what === Node.NOTIFICATION_APPLICATION_FOCUS_OUT || what === Node.NOTIFICATION_WM_WINDOW_FOCUS_OUT)
      this.playtest?.releaseInput();
  }

  _physics_process(delta: number) {
    if (this.get_tree()?.paused) return;
    if (this.waitingForNativeHook) {
      const frame = Number(Engine.get_physics_frames());
      if (this.firstPhysicsFrame === undefined) this.firstPhysicsFrame = frame;
      // The native post-step hook runs after the first step on a recording-capable release.
      if (frame === this.firstPhysicsFrame) return;
      this.waitingForNativeHook = false;
      this.playtest.ready({ pause: false });
    }
    this.playtest.advance(delta);
  }

  _godotai_playtest_budget() { return this.playtest.budget(); }

  _godotai_playtest_settled() {
    if (this.waitingForNativeHook) {
      this.waitingForNativeHook = false;
      this.playtest.ready();
    }
    this.playtest.postStep({
      physicsFrame: Number(Engine.get_physics_frames()),
      iteration: Number(Engine.get_process_frames()),
      rendersBeforeStep: Number(Engine.get_frames_drawn()),
    }, Number(Engine.physics_ticks_per_second), Number(this.get_tree()?.get_node_count_in_group(PLAYTEST_GROUP)), Engine.time_scale);
  }

  private validCount(value: unknown) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }

  private present(count: number) {
    if (this.count === count) return;
    this.count = count;
    for (const observe of this.observers) observe();
  }
}
