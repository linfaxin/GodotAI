import { Engine, InputEvent, InputEventKey, Node } from 'godot';
import { PLAYTEST_GROUP, type PlaytestController } from './Playtest';

export default class Driver extends Node {
  playtest!: Pick<PlaytestController, 'nativeKeyState' | 'input' | 'releaseInput' | 'advance' | 'budget' | 'postStep'>;
  keys!: ReadonlyMap<number, string>;
  private readonly held = new Set<number>();

  _ready() {
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.add_to_group(PLAYTEST_GROUP);
  }

  _input(event: InputEvent) {
    if (!(event instanceof InputEventKey) || event.echo) return;
    const code = Number(event.physical_keycode);
    const action = this.keys.get(code);
    if (!action) return;
    if (event.pressed) {
      const state = this.playtest.nativeKeyState(action);
      if (state === 'ignore') return;
      // A script can release one action while its old physical key is still down.
      if (state === 'free') {
        for (const key of this.held) if (this.keys.get(key) === action) this.held.delete(key);
      }
    }
    if (this.held.has(code) === event.pressed) return;
    if (event.pressed) this.held.add(code);
    else this.held.delete(code);
    for (const key of this.held) if (key !== code && this.keys.get(key) === action) return;
    this.playtest.input(action, event.pressed);
  }

  releaseKeys(origin?: 'native-focus') {
    this.held?.clear();
    this.playtest?.releaseInput(origin);
  }

  _notification(what: number) {
    if (what === Node.NOTIFICATION_APPLICATION_FOCUS_OUT || what === Node.NOTIFICATION_WM_WINDOW_FOCUS_OUT)
      this.releaseKeys('native-focus');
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
