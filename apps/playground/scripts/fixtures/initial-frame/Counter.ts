import { Engine, Node } from 'godot';
import { ControlledPlaytestStore, PLAYTEST_GROUP, PlaytestController } from './Playtest';

export default class Counter extends Node {
  private readonly store = new ControlledPlaytestStore('initial-frame', { count: 0, ticks: 0 });
  readonly reader = this.store.reader;
  publish: (value: object) => boolean = () => false;
  present: () => void = () => {};

  readonly playtest = new PlaytestController({
    contract: {
      version: 1, stateVersion: this.store.stateVersion, tickRate: 60, checkpointVersion: 1,
      checkpointTakeover: true, historyRequirement: 'diagnostic',
      actions: ['increment'], assertions: { counted: 'target' },
    },
    store: this.store,
    staged: {},
    pause: paused => { this.get_tree()!.paused = paused; },
    observe: state => ({ native: {}, assertions: { counted: state.count > 0 } }),
    advance: (_step, input) => this.store.update(draft => {
      draft.ticks++;
      if (input.some(edge => edge.action === 'increment' && edge.pressed)) draft.count++;
    }),
    publish: event => this.publish(event),
    restore: {
      validate: state => Number.isSafeInteger(state.ticks) && Number.isSafeInteger(state.count),
      rebuild() {},
      present: () => this.present(),
    },
  });

  _ready() {
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.add_to_group(PLAYTEST_GROUP);
  }

  _physics_process(delta: number) {
    if (!this.get_tree()?.paused) this.playtest.advance(delta);
  }

  _godotai_playtest_budget() { return this.playtest.budget(); }

  _godotai_playtest_settled() {
    this.playtest.postStep({
      physicsFrame: Number(Engine.get_physics_frames()),
      iteration: Number(Engine.get_process_frames()),
      rendersBeforeStep: Number(Engine.get_frames_drawn()),
    }, Number(Engine.physics_ticks_per_second), Number(this.get_tree()?.get_node_count_in_group(PLAYTEST_GROUP)), Engine.time_scale);
  }
}
