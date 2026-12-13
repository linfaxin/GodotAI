import {
  Area2D, Callable, CharacterBody2D, Engine, InputEvent, InputEventKey, Key, Node, NodePath,
  PhysicsServer2D, RigidBody2D, Transform2D, Vector2,
} from 'godot';
import { PLAYTEST_GROUP, ControlledPlaytestStore, PlaytestController, type PlaytestInput } from './Playtest';

// Enable this change in a candidate and replay the original two Space presses.
const allowDoubleJump = false;

type JumpState = {
  jumps: number; rng: number; score: number; due: number; entered: number;
  reachedTarget: boolean; jumpHeld: boolean;
};

export default class Player extends CharacterBody2D {
  private readonly store = new ControlledPlaytestStore<JumpState>('jump-store-v2',
    { jumps: 0, rng: 27931, score: 0, due: 0, entered: 0, reachedTarget: false, jumpHeld: false }, 27931);
  readonly reader = this.store.reader;
  private body!: RigidBody2D;
  private warm = 0;
  private warmY = -1;
  private baselineReady = false;
  publish: (message: object) => boolean = () => false;
  presentReact: () => void | Promise<void> = () => {};

  readonly playtest = new PlaytestController({
    inputMap: { keys: { ArrowLeft: 'left', ArrowRight: 'right', Space: 'jump', 'Gamepad0.Button0': 'jump', 'Gamepad0.Button14': 'left', 'Gamepad0.Button15': 'right' } },
    contract: {
      version: 1, stateVersion: 'jump-store-v2', actions: ['left', 'right', 'jump'], tickRate: 60, seed: this.store.seed,
      randomAlgorithm: 'xorshift32-v1',
      assertions: { reachedTarget: 'target', checkpoint: 'checkpoint' },
      probes: [
        { path: '/root/PlaygroundEngineBootstrap/PlaytestJump/Player', property: 'position' },
        { path: '/root/PlaygroundEngineBootstrap/PlaytestJump/FallingBody', property: 'linear_velocity' },
      ],
    },
    store: this.store,
    staged: {},
    pause: paused => { const tree = this.get_tree(); if (tree) tree.paused = paused; },
    observe: state => {
      const transform = PhysicsServer2D.body_get_state(this.body.get_rid(), PhysicsServer2D.BodyState.BODY_STATE_TRANSFORM) as Transform2D;
      const velocity = PhysicsServer2D.body_get_state(this.body.get_rid(), PhysicsServer2D.BodyState.BODY_STATE_LINEAR_VELOCITY) as Vector2;
      return {
        native: {
          player: { x: this.position.x, y: this.position.y, vx: this.velocity.x, vy: this.velocity.y, grounded: this.is_on_floor() },
          fallingBody: { x: transform.origin.x, y: transform.origin.y, vx: velocity.x, vy: velocity.y },
        },
        assertions: { reachedTarget: state.reachedTarget, checkpoint: state.entered > 0 },
      };
    },
    advance: (step, input, held, delta) => this.advance(step, input, held, delta),
    publish: message => this.publish(message),
  });

  _ready() {
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.add_to_group(PLAYTEST_GROUP);
    const root = this.get_parent()!;
    this.body = root.get_node(new NodePath('FallingBody')) as RigidBody2D;
    const zone = root.get_node(new NodePath('Zone')) as Area2D;
    zone.body_entered.connect(Callable.create((body: Node) => {
      if (body.get_instance_id() === this.body.get_instance_id()) this.store.enqueue('checkpoint-entered', 1, 'native');
    }));
  }

  _notification(what: number) {
    if (what === Node.NOTIFICATION_APPLICATION_FOCUS_OUT || what === Node.NOTIFICATION_WM_WINDOW_FOCUS_OUT)
      this.playtest?.releaseInput('native-focus');
  }

  _input(event: InputEvent) {
    if (!(event instanceof InputEventKey)) return;
    const code = event.physical_keycode;
    const action = code === Key.KEY_LEFT ? 'left' : code === Key.KEY_RIGHT ? 'right' : code === Key.KEY_SPACE ? 'jump' : undefined;
    if (action) this.playtest.input(action, event.pressed, event.echo);
  }

  _physics_process(delta: number) {
    const tree = this.get_tree();
    if (tree?.paused) return;
    if (this.baselineReady) {
      this.playtest.advance(delta);
      return;
    }
    this.velocity = new Vector2(0, 120);
    this.move_and_slide();
    const y = this.position.y;
    this.warm = y === this.warmY && this.is_on_floor() ? this.warm + 1 : 0;
    this.warmY = y;
  }

  _godotai_playtest_budget() { return this.playtest.budget(); }

  _godotai_playtest_settled() {
    if (!this.baselineReady && this.warm >= 4) {
      this.baselineReady = true;
      this.playtest.ready();
    }
    if (this.baselineReady) this.playtest.postStep({
      physicsFrame: Number(Engine.get_physics_frames()), iteration: Number(Engine.get_process_frames()),
      rendersBeforeStep: Number(Engine.get_frames_drawn()),
    }, Number(Engine.physics_ticks_per_second), Number(this.get_tree()?.get_node_count_in_group(PLAYTEST_GROUP)), Engine.time_scale);
  }

  private advance(step: number, input: PlaytestInput[], held: ReadonlySet<string>, delta: number) {
    let { jumps, rng, score, due, entered, reachedTarget, jumpHeld } = this.store.value;
    let jump = false;
    for (const edge of input) {
      if (edge.action !== 'jump') continue;
      if (edge.pressed && !jumpHeld && (this.is_on_floor() || allowDoubleJump && jumps === 1)) jump = true;
      jumpHeld = edge.pressed;
    }
    if (jump) {
      jumps++;
      if (jumps === 1) {
        due = step + 12;
        this.store.schedule('reward', due);
        this.body.freeze = false;
      }
    }
    if (this.store.timerDue('reward')) {
      rng = this.store.random('reward');
      score += 1 + rng % 7;
      due = 0;
    }
    entered += this.store.external('checkpoint-entered').length;
    const horizontal = Number(held.has('right')) - Number(held.has('left'));
    const vertical = jump ? -342 : this.is_on_floor() ? 18 : Math.min(720, this.velocity.y + 1080 * delta);
    this.velocity = new Vector2(horizontal * 300, vertical);
    this.move_and_slide();
    reachedTarget ||= this.position.y < 160;
    this.store.commit({ jumps, rng, score, due, entered, reachedTarget, jumpHeld });
  }
}
