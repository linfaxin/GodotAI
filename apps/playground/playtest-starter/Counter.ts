import { Engine, InputEvent, InputEventKey, Key, Node } from 'godot';
import { ControlledPlaytestStore, PLAYTEST_GROUP, PlaytestController, type PlaytestInput } from './Playtest';

export default class Counter extends Node {
  private readonly store = new ControlledPlaytestStore('counter-v1', { count: 0 });
  readonly reader = this.store.reader;
  publish: (value: object) => boolean = () => false;
  present: () => void | Promise<void> = () => {};

  readonly playtest = new PlaytestController({
    trial: true,
    inputMap: {keys:{ Space:'increment', 'Gamepad0.Button0':'increment' }},
    contract: {
      version: 1, stateVersion: this.store.stateVersion, tickRate: 60, checkpointVersion: 1, checkpointTakeover: true,
      historyRequirement: 'diagnostic', checkpointRetention: true, checkpointInPlace: true, inputFrames: true,
      actions: ['increment'], assertions: { counted: 'target', validCount: 'invariant' },
    },
    store: this.store,
    staged: {},
    pause: paused => { this.get_tree()!.paused = paused; },
    observe: state => ({
      native: {},
      assertions: { counted: state.count >= 1, validCount: this.validCount(state.count) },
    }),
    setPhysicsTimeScale: scale => { Engine.time_scale = scale; },
    advance: (_step, input) => this.applyButtons(input),
    applyInput: (_step, input) => this.applyButtons(input),
    publish: value => this.publish(value),
    restore: {
      validate: state => this.validCount(state.count),
      // The counter's complete simulation state is restored by the Store.
      rebuild: () => {},
      present: () => this.present(),
    },
  });

  private applyButtons(input: readonly PlaytestInput[]) {
    const count = input.filter(edge => edge.action === 'increment' && edge.pressed).length;
    this.store.update(draft => { draft.count += count; });
  }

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
      this.playtest?.releaseInput('native-focus');
  }

  _physics_process(delta: number) {
    if (this.get_tree()?.paused) return;
    this.playtest.advance(delta);
  }

  _godotai_playtest_budget() { return this.playtest.budget(); }

  _godotai_playtest_settled() {
    this.playtest.postStep({
      physicsFrame: Number(Engine.get_physics_frames()),
      iteration: Number(Engine.get_process_frames()),
      rendersBeforeStep: Number(Engine.get_frames_drawn()),
    }, Number(Engine.physics_ticks_per_second), Number(this.get_tree()?.get_node_count_in_group(PLAYTEST_GROUP)), Engine.time_scale);
  }

  private validCount(value: unknown) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }
}
