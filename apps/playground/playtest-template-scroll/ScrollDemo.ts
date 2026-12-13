import { Callable, Control, Engine, InputEvent, InputEventKey, Key, Label, Node, NodePath, ScrollContainer } from 'godot';
import { ControlledPlaytestStore, PLAYTEST_GROUP, PlaytestController, type PlaytestObject } from './Playtest';
import { bindPlaytestScroll, isPlaytestScrollOffset, type PlaytestScrollOffset } from './scroll';

type ScrollState = {
  active: 'first' | 'second';
  revision: number;
  first: PlaytestScrollOffset;
  second: PlaytestScrollOffset;
};

function validState(state: PlaytestObject): state is ScrollState {
  return (state.active === 'first' || state.active === 'second')
    && Number.isSafeInteger(state.revision) && Number(state.revision) >= 0
    && isPlaytestScrollOffset(state.first) && isPlaytestScrollOffset(state.second);
}

export default class ScrollDemo extends Control {
  private readonly store = new ControlledPlaytestStore<ScrollState>('scroll-v1', {
    active: 'first', revision: 0, first: { x: 0, y: 0 }, second: { x: 0, y: 0 },
  });
  private viewport!: ScrollContainer;
  private label!: Label;
  private scroll!: ReturnType<typeof bindPlaytestScroll<ScrollState>>;
  publish: (message: PlaytestObject) => boolean = () => false;

  readonly playtest = new PlaytestController({
    inputMap: { keys: { Space: 'switch-pane', 'Gamepad0.Button0': 'switch-pane' } },
    contract: { version: 1, checkpointVersion: 1, stateVersion: this.store.stateVersion,
      tickRate: 60, actions: ['switch-pane'], assertions: { scrolled: 'target' } },
    store: this.store,
    staged: { apply: state => this.present(state) },
    pause: paused => { const tree = this.get_tree(); if (tree) tree.paused = paused; },
    observe: state => ({
      native: { offset: this.readOffset() },
      assertions: { scrolled: state[state.active].x !== 0 || state[state.active].y !== 0 },
    }),
    advance: (_step, input) => {
      for (const edge of input) {
        if (!edge.pressed) continue;
        this.store.update(draft => {
          draft.active = draft.active === 'first' ? 'second' : 'first';
          draft.revision++;
        });
      }
      this.scroll.advance();
    },
    publish: message => this.publish(message as PlaytestObject),
    restore: {
      validate: validState,
      present: (state, native) => {
        const offset = native?.offset;
        const expected = state[state.active];
        if (!isPlaytestScrollOffset(offset) || offset.x !== expected.x || offset.y !== expected.y)
          throw Error('Scroll offset differs from active pane');
        this.present(state);
        const actual = this.readOffset();
        if (actual.x !== offset.x || actual.y !== offset.y) throw Error('Scroll viewport clamped the recorded offset');
      },
    },
  });

  _ready() {
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.add_to_group(PLAYTEST_GROUP);
    this.viewport = this.get_node(new NodePath('Viewport')) as ScrollContainer;
    this.label = this.get_node(new NodePath('ActivePane')) as Label;
    const horizontal = this.viewport.get_h_scroll_bar();
    const vertical = this.viewport.get_v_scroll_bar();
    if (!horizontal || !vertical) throw Error('Scroll viewport requires both scroll bars');
    this.scroll = bindPlaytestScroll({
      store: this.store,
      playtest: this.playtest,
      effect: 'viewport-scroll',
      select: state => state[state.active],
      bindingKey: state => state.active + '-' + state.revision,
      viewport: {
        read: () => this.readOffset(),
        write: offset => {
          // A projection also ends any native thumb drag or content inertia.
          for (const bar of [horizontal, vertical]) {
            if (!bar.visible) continue;
            bar.hide();
            bar.show();
          }
          this.viewport.scroll_horizontal = offset.x;
          this.viewport.scroll_vertical = offset.y;
        },
        subscribe(change) {
          const callback = Callable.create((_value: number) => change());
          horizontal.value_changed.connect(callback);
          vertical.value_changed.connect(callback);
          return () => {
            horizontal.value_changed.disconnect(callback);
            vertical.value_changed.disconnect(callback);
          };
        },
      },
    });
    this.present(this.store.value);
  }

  _exit_tree() { this.scroll?.dispose(); }

  _input(event: InputEvent) {
    if (event instanceof InputEventKey && event.physical_keycode === Key.KEY_SPACE) {
      this.playtest.input('switch-pane', event.pressed, event.echo);
      this.get_viewport()?.set_input_as_handled();
    }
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
    this.playtest.postStep({ physicsFrame: Number(Engine.get_physics_frames()), iteration: Number(Engine.get_process_frames()),
      rendersBeforeStep: Number(Engine.get_frames_drawn()) }, Number(Engine.physics_ticks_per_second),
    Number(this.get_tree()?.get_node_count_in_group(PLAYTEST_GROUP)), Engine.time_scale);
  }

  private readOffset(): PlaytestScrollOffset {
    return { x: Number(this.viewport.scroll_horizontal), y: Number(this.viewport.scroll_vertical) };
  }

  private present(state: Readonly<ScrollState>) {
    this.scroll.present(state);
    this.label.text = state.active === 'first' ? 'Pane A' : 'Pane B';
  }
}
