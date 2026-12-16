import { Color, Engine, InputEvent, InputEventKey, InputEventMouseButton, InputEventMouseMotion, InputEventScreenDrag,
  InputEventScreenTouch, Key, Label, Node, Node2D, NodePath, Rect2, Vector2 } from 'godot';
import { ControlledPlaytestStore, PLAYTEST_GROUP, PLAYTEST_TRIAL_STATE_VERSION, PlaytestController, type PlaytestObject, type PlaytestPointer } from './Playtest';

type State = { count: number; x: number; y: number };
const center = { count: 0, x: 0.5, y: 0.5 };

export default class SavePointer extends Node2D {
  private readonly store = new ControlledPlaytestStore<State>(PLAYTEST_TRIAL_STATE_VERSION, center, undefined, { storage: { slot: 0 } });
  private shown: Readonly<State> = center;
  private label!: Label;
  publish: (message: PlaytestObject) => boolean = () => false;

  readonly playtest = new PlaytestController({
    trial: true,
    inputMap: {keys:{ Space:'inspect', 'Gamepad0.Button0':'inspect' }, canvasPointers:true},
    contract: { version: 1, tickRate: 60, stateVersion: this.store.stateVersion, storage: true, pointers: true,
      checkpointVersion: 1, historyRequirement: 'diagnostic', checkpointRetention: true, checkpointTakeover: true, checkpointInPlace: true,
      actions: ['inspect'], assertions: { saved: 'target' } },
    store: this.store,
    staged: { apply: state => this.present(state) },
    pause: paused => { const tree = this.get_tree(); if (tree) tree.paused = paused; },
    observe: state => ({ native: { marker: { x: this.shown.x, y: this.shown.y } }, assertions: { saved: state.count > 0 } }),
    advance: () => {
      let state = this.store.read();
      for (const event of this.store.pointerEvents()) {
        if (event.phase === 'cancel') continue;
        const saved = Number(this.store.readStorage('slot') ?? 0);
        const count = event.phase === 'up' ? saved + (event.x >= 0.5 ? 1 : 2) : state.count;
        if (event.phase === 'up') this.store.writeStorage('slot', count);
        state = { count, x: event.x, y: event.y };
      }
      this.store.commit({ ...state });
    },
    publish: value => this.publish(value as PlaytestObject),
    restore: {
      validate: state => typeof state.count === 'number' && Number.isSafeInteger(state.count) && state.count >= 0
        && typeof state.x === 'number' && state.x >= 0 && state.x <= 1
        && typeof state.y === 'number' && state.y >= 0 && state.y <= 1,
      rebuild: (state, native) => this.matchesMarker(state, native.marker),
      present: (state, native) => {
        if (!this.matchesMarker(state, native?.marker)) throw Error('Pointer checkpoint marker differs');
        this.present(state);
      },
    },
  });

  private matchesMarker(state: Readonly<State>, marker: unknown) {
    return !!marker && typeof marker === 'object' && 'x' in marker && 'y' in marker
      && marker.x === state.x && marker.y === state.y;
  }

  private present(state: Readonly<State>) {
    this.shown = state;
    this.label.text = 'Click or drag · saved ' + state.count + '\nLeft adds two · right adds one';
    this.queue_redraw();
  }

  _ready() {
    this.label = this.get_node(new NodePath('Status')) as Label;
    this.present(center);
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.add_to_group(PLAYTEST_GROUP);
  }

  _input(event: InputEvent) {
    if (event instanceof InputEventKey && event.physical_keycode === Key.KEY_SPACE)
      this.playtest.input('inspect', event.pressed, event.echo);
    if (event instanceof InputEventMouseButton && event.button_index === 1)
      this.pointer('mouse', 0, event.pressed ? 'down' : 'up', event.position);
    if (event instanceof InputEventMouseMotion)
      this.pointer('mouse', 0, 'move', event.position);
    if (event instanceof InputEventScreenTouch)
      this.pointer('touch', Number(event.index), event.canceled ? 'cancel' : event.pressed ? 'down' : 'up', event.position);
    if (event instanceof InputEventScreenDrag)
      this.pointer('touch', Number(event.index), 'move', event.position);
  }

  private pointer(device: PlaytestPointer['device'], id: number, phase: PlaytestPointer['phase'], position: Vector2) {
    const size = this.get_viewport_rect().size;
    const clamp = (value: number) => Math.max(0, Math.min(1, Math.round(value * 10000) / 10000));
    this.playtest.pointer({ device, id, phase, x: clamp(position.x / size.x), y: clamp(position.y / size.y) });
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

  _draw() {
    const size = this.get_viewport_rect().size;
    this.draw_rect(new Rect2(new Vector2(0, 0), size), new Color(0.07, 0.12, 0.17));
    this.draw_rect(new Rect2(new Vector2(size.x / 2, 0), new Vector2(size.x / 2, size.y)), new Color(0.09, 0.22, 0.25));
    this.draw_circle(new Vector2(this.shown.x * size.x, this.shown.y * size.y), 16, new Color(0.4, 1, 0.76));
  }
}
