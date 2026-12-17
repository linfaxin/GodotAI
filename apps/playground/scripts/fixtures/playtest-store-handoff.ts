import { Engine, Node } from 'godot';
import { ControlledPlaytestStore, PLAYTEST_GROUP, PlaytestController } from './Playtest';
import { commits, extra, replaceEqual, version } from './scenario';

// Mounted by the native starter. The label's count is the number of releases.
export default class Counter extends Node {
  private readonly store = new ControlledPlaytestStore('handoff-v' + version,
    { v: 0, obj: { x: 1 }, count: 0, score: 0, history: 0, initial: 0 }, undefined,
    { storage: { score: 0 }, maxHistoryDuration: 10_000 });
  readonly reader = this.store.reader;
  publish: (value: object) => boolean = () => false;
  present: () => void | Promise<void> = () => {};

  readonly playtest = new PlaytestController({
    contract: {
      version, tickRate: 60, stateVersion: this.store.stateVersion,
      checkpointVersion: 1, checkpointTakeover: true, checkpointInPlace: true,
      historyRequirement: { commits: 3 }, storage: true, pointers: true, inputFrames: true,
      ...((version === 2 || commits > 64) && { archiveProtocol: 9 as const, storeHistoryMode: 'dense' as const }),
      ...(extra >= 0 && { variableDelta: true as const }),
      actions: ['hold'], assertions: { releases: 'invariant', scored: 'target' },
    },
    store: this.store,
    staged: {},
    pause: paused => { this.get_tree()!.paused = paused; },
    setPhysicsTimeScale: scale => { Engine.time_scale = scale; },
    observe: state => ({
      native: {},
      assertions: {
        releases: state.count <= (version === 2 && replaceEqual ? 2 : 1),
        scored: state.count > 0 && state.score === (state.count === 2 ? 1
          : Math.max(-1, commits + Math.max(0, extra) + Number(version === 2 && replaceEqual) - 3)),
      },
    }),
    advance: () => this.consume(),
    applyInput: () => this.consume(),
    publish: event => this.publish(event),
    restore: {
      validate: state => typeof state.v === 'number' && Number.isInteger(state.v),
      rebuild: () => {},
      present: () => this.present(),
    },
  });

  private consume() {
    for (const pointer of this.store.pointerEvents()) {
      if (pointer.phase === 'down') {
        const first = this.store.read().count === 0;
        for (let v = 1; v <= (first ? commits : 4); v++)
          this.store.commitChange('write', draft => { draft.v = v; });
        if (first && replaceEqual) this.store.commitChange('replace', draft => { draft.obj = { x: 1 }; });
      } else if (pointer.phase === 'move') {
        for (let v = 1; v <= extra; v++)
          this.store.commitChange('write', draft => { draft.v = commits + v; });
      } else if (pointer.phase === 'up') {
        const history = this.store.storeHistory;
        const score = history.getFrameInfoAt(history.getCurrentFrameIndex() - 3)?.state.v ?? -1;
        this.store.commitChange('release', draft => {
          draft.history = history.getHistoryLength();
          draft.initial = history.getInitialState().v;
          draft.score = score;
          draft.count++;
        });
        this.store.writeStorage('score', score);
      }
    }
  }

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
