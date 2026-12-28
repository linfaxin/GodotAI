import {
  Engine, InputEvent, InputEventKey, InputEventMouseButton, InputEventMouseMotion,
  InputEventScreenDrag, InputEventScreenTouch, Node, type Vector2,
} from 'godot';

type Phase = 'down' | 'move' | 'up' | 'cancel';

interface PlaytestPort {
  ready(options?: { pause: boolean }): void;
  pointer(event: { device: 'mouse' | 'touch'; id: number; phase: Phase; x: number; y: number }): void;
  nativeKeyState(action: string): 'ignore' | 'held' | 'free';
  input(action: string, pressed: boolean): void;
  releaseInput(origin?: 'native-focus'): void;
  advance(delta: number): void;
  budget(): number;
  postStep(clock: { physicsFrame: number; iteration: number; rendersBeforeStep: number },
    tickRate: number, driverCount: number, timeScale: number): void;
}

export default class Driver extends Node {
  // renderGame supplies these before the driver enters the scene tree.
  group!: string;
  controlled = false;
  pointers = false;
  consumeKeys = false;
  warmup?: () => boolean;
  settled?: () => void;
  private baseline = false;
  keys!: ReadonlyMap<number, string>;
  playtest!: PlaytestPort;
  private readonly held = new Set<number>();

  _ready() {
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.add_to_group(this.group);
  }

  _input(event: InputEvent) {
    if (!(event instanceof InputEventKey)) {
      // Godot can synthesize a second mouse event for the same touch (or vice versa).
      if (!this.pointers || Number(event.device) === Number(InputEvent.DEVICE_ID_EMULATION)) return;
      if (event instanceof InputEventMouseButton && event.button_index === 1)
        this.pointer('mouse', 0, event.pressed ? 'down' : 'up', event.position);
      else if (event instanceof InputEventMouseMotion) this.pointer('mouse', 0, 'move', event.position);
      else if (event instanceof InputEventScreenTouch)
        this.pointer('touch', Number(event.index), event.canceled ? 'cancel' : event.pressed ? 'down' : 'up', event.position);
      else if (event instanceof InputEventScreenDrag) this.pointer('touch', Number(event.index), 'move', event.position);
      return;
    }
    const code = Number(event.physical_keycode);
    const action = this.keys.get(code);
    if (!action) return;
    if (this.consumeKeys) this.get_viewport()?.set_input_as_handled();
    if (event.echo) return;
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

  private pointer(device: 'mouse' | 'touch', id: number, phase: Phase, position: Vector2) {
    const size = this.get_viewport()?.get_visible_rect().size;
    if (!size || size.x <= 0 || size.y <= 0) return;
    const unit = (value: number) => Math.max(0, Math.min(1, Math.round(value * 10000) / 10000));
    this.playtest.pointer({ device, id, phase, x: unit(position.x / size.x), y: unit(position.y / size.y) });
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
    if (this.get_tree()?.paused) return;
    if (this.warmup) {
      this.baseline = this.warmup();
      if (this.baseline && !this.controlled) {
        this.warmup = undefined;
        this.playtest.ready({ pause: false });
      }
      return;
    }
    this.playtest.advance(delta);
    if (!this.controlled) this.settled?.();
  }

  _godotai_playtest_budget() { return this.playtest.budget(); }

  _godotai_playtest_settled() {
    if (this.warmup) {
      if (!this.baseline) return false;
      this.warmup = undefined;
      this.playtest.ready();
    }
    this.playtest.postStep({
      physicsFrame: Number(Engine.get_physics_frames()),
      iteration: Number(Engine.get_process_frames()),
      rendersBeforeStep: Number(Engine.get_frames_drawn()),
    }, Number(Engine.physics_ticks_per_second), Number(this.get_tree()?.get_node_count_in_group(this.group)), Engine.time_scale);
    this.settled?.();
  }
}
