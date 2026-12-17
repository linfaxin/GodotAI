import { Engine, InputEvent, InputEventKey, Key, Node } from 'godot';
import { ControlledPlaytestStore, PLAYTEST_GROUP, PlaytestController } from './Playtest';
import { retain } from './scenario';

export default class Coin extends Node {
  private readonly store = new ControlledPlaytestStore('coin-v7', { count: 0, score: 0 }, 17,
    { storage: { score: 0 }, maxHistoryDuration: 1000 });
  readonly reader = this.store.reader;
  publish: (value: object) => boolean = () => false;
  present: () => void = () => {};

  readonly playtest = new PlaytestController({
    inputMap: { keys: { KeyZ: 'toss' } },
    contract: {
      version: 2, stateVersion: this.store.stateVersion, tickRate: 60,
      checkpointVersion: 1, checkpointTakeover: true, checkpointInPlace: true,
      archiveProtocol: 9, storeHistoryMode: 'dense', storage: true,
      historyRequirement: retain ? { commits: 3, retain: true } : { commits: 3 },
      seed: 17, randomAlgorithm: 'xorshift32-v1',
      actions: ['toss'], assertions: { scored: 'target' },
    },
    store: this.store,
    staged: {},
    pause: paused => { this.get_tree()!.paused = paused; },
    observe: state => ({ native: {}, assertions: { scored: state.score > 0 } }),
    advance: (step, input) => {
      if (this.store.timerDue('bonus')) {
        this.store.random('award');
        const history = this.store.storeHistory;
        const score = history.getFrameInfoAt(history.getCurrentFrameIndex() - 3)?.state.count ?? -1;
        this.store.writeStorage('score', score);
        this.store.commitChange('score', draft => { draft.score = score; });
      }
      for (const edge of input) if (edge.action === 'toss' && edge.pressed) {
        this.store.random('toss');
        this.store.schedule('bonus', step + (retain ? 62 : 2));
        for (let i = 0; i < 129; i++) this.store.commitChange('coin', draft => { draft.count++; });
      }
    },
    publish: event => this.publish(event),
    restore: {
      validate: state => Number.isSafeInteger(state.count) && Number.isSafeInteger(state.score),
      rebuild: () => {},
      present: () => this.present(),
    },
  });

  _ready() {
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.add_to_group(PLAYTEST_GROUP);
  }

  _input(event: InputEvent) {
    if (event instanceof InputEventKey && event.physical_keycode === Key.KEY_Z)
      this.playtest.input('toss', event.pressed, event.echo);
  }

  _notification(what: number) {
    if (what === Node.NOTIFICATION_APPLICATION_FOCUS_OUT || what === Node.NOTIFICATION_WM_WINDOW_FOCUS_OUT)
      this.playtest?.releaseInput('native-focus');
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
