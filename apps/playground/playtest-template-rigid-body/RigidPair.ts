import {
  Color, Engine, InputEvent, InputEventKey, Key, Node, Node2D, NodePath, PhysicsServer2D,
  RigidBody2D, Transform2D, Vector2,
} from 'godot';
import {
  ControlledPlaytestStore, PLAYTEST_GROUP, PlaytestController, playtestJSON, type PlaytestInput, type PlaytestNativeSnapshot, type PlaytestObject,
} from './Playtest';
import { createPlaytestRigidBody2DWriteback, isPlaytestRigidBody2DPose, type PlaytestRigidBody2DPose as Pose } from './rigid-body';

type Phase = 'ready' | 'armed' | 'moving';
type Pair = { left: Pose; right: Pose };
type PairState = Pair & { phase: Phase; trackRight: boolean };
const startPose = (x: number, y: number): Pose => ({ x, y, angle: 0, vx: 0, vy: 0, spin: 0, frozen: true, sleeping: true });
const { BODY_STATE_TRANSFORM, BODY_STATE_LINEAR_VELOCITY, BODY_STATE_ANGULAR_VELOCITY, BODY_STATE_SLEEPING } = PhysicsServer2D.BodyState;

function validPair(state: Readonly<PairState>, value: PlaytestNativeSnapshot | undefined): value is Pair {
  // Legacy captures omitted sleep on both bodies. This project disables automatic sleep.
  const hasSleep = state.left.sleeping !== undefined;
  const frozen = state.phase !== 'moving';
  // Unbinding stops Store writeback. The second native body continues moving.
  return !!value && isPlaytestRigidBody2DPose(value.left) && isPlaytestRigidBody2DPose(value.right)
    && [state.right, value.left, value.right].every(pose => hasSleep
      ? typeof pose.sleeping === 'boolean' : !('sleeping' in pose))
    && value.left.frozen === frozen && value.right.frozen === frozen
    && playtestJSON(value.left) === playtestJSON(state.left)
    && (!state.trackRight || playtestJSON(value.right) === playtestJSON(state.right));
}

export default class RigidPair extends Node2D {
  private readonly store = new ControlledPlaytestStore<PairState>('rigid-pair-v2', {
    phase: 'ready', trackRight: true, left: startPose(132, 180), right: startPose(256, 186),
  });
  private readonly bodies = createPlaytestRigidBody2DWriteback(this.store);
  private left!: RigidBody2D;
  private right!: RigidBody2D;
  private unbindRight?: () => void;
  private shown?: Pair;
  publish: (message: PlaytestObject) => boolean = () => false;

  readonly playtest = new PlaytestController({
    inputMap: { keys: { Space: 'arm', ArrowRight: 'launch', ArrowDown: 'right-binding', 'Gamepad0.Button0': 'arm', 'Gamepad0.Button15': 'launch', 'Gamepad0.Button13': 'right-binding' } },
    contract: { version: 1, checkpointVersion: 1, checkpointTakeover: true, stateVersion: this.store.stateVersion, tickRate: 60,
      actions: ['arm', 'launch', 'right-binding'], assertions: { collision: 'target' } },
    store: this.store,
    staged: { writeback: () => { this.bodies.writeback(); } },
    pause: paused => { const tree = this.get_tree(); if (tree) tree.paused = paused; },
    observe: state => {
      const sample = this.sample();
      return { native: sample, assertions: { collision: state.phase === 'moving' && sample.right.vx > 1 } };
    },
    advance: (_step, input) => this.advancePair(input),
    publish: message => this.publish(message as PlaytestObject),
    restore: {
      validate: state => (state.phase === 'ready' || state.phase === 'armed' || state.phase === 'moving')
        && typeof state.trackRight === 'boolean' && isPlaytestRigidBody2DPose(state.left) && isPlaytestRigidBody2DPose(state.right)
        && ('sleeping' in state.left) === ('sleeping' in state.right),
      present: (state, native) => {
        if (!validPair(state, native)) throw Error('Missing rigid-body observations');
        this.shown = native;
        this.queue_redraw();
      },
      rebuild: (state, native) => {
        if (!validPair(state, native)) return false;
        const { left, right } = native;
        const frozen = state.phase !== 'moving' && left.frozen && right.frozen;
        // The demo has only two circles, no gravity, and sleep disabled. Keep a margin
        // around contact, where cached impulses are not part of the exposed body pose.
        const separated = state.phase === 'moving' && !left.frozen && !right.frozen
          && Math.hypot(left.x - right.x, left.y - right.y) > 40;
        if (!frozen && !separated) return false;
        this.left.freeze = left.frozen;
        this.right.freeze = right.frozen;
        if (!state.trackRight) this.unbindRight?.();
        this.place(this.left, native.left);
        this.place(this.right, native.right);
      },
    },
  });

  _ready() {
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.add_to_group(PLAYTEST_GROUP);
    this.left = this.get_node(new NodePath('Left')) as RigidBody2D;
    this.right = this.get_node(new NodePath('Right')) as RigidBody2D;
    this.bodies.bind('left', state => state.left, () => this.pose(this.left));
    this.bindRight();
  }

  _input(event: InputEvent) {
    if (!(event instanceof InputEventKey)) return;
    const key = event.physical_keycode;
    const action = key === Key.KEY_SPACE ? 'arm' : key === Key.KEY_RIGHT ? 'launch'
      : key === Key.KEY_DOWN ? 'right-binding' : undefined;
    if (action) this.playtest.input(action, event.pressed, event.echo);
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
    this.playtest.postStep({ physicsFrame: Number(Engine.get_physics_frames()),
      iteration: Number(Engine.get_process_frames()), rendersBeforeStep: Number(Engine.get_frames_drawn()) },
    Number(Engine.physics_ticks_per_second), Number(this.get_tree()?.get_node_count_in_group(PLAYTEST_GROUP)), Engine.time_scale);
    this.queue_redraw();
  }

  _draw() {
    if (!this.left || !this.right) return;
    const { left, right } = this.shown ?? this.sample();
    this.drawBody(left, new Color(0.28, 0.66, 0.88));
    this.drawBody(right, new Color(0.92, 0.64, 0.36));
  }

  private drawBody(pose: Pose, color: Color) {
    const center = new Vector2(pose.x, pose.y);
    this.draw_circle(center, 18, color);
    this.draw_line(center, new Vector2(pose.x + 15 * Math.cos(pose.angle), pose.y + 15 * Math.sin(pose.angle)),
      new Color(0.14, 0.19, 0.25), 2, true);
  }

  private pose(body: RigidBody2D): Pose {
    const rid = body.get_rid();
    const transform = PhysicsServer2D.body_get_state(rid, BODY_STATE_TRANSFORM) as Transform2D;
    const velocity = PhysicsServer2D.body_get_state(rid, BODY_STATE_LINEAR_VELOCITY) as Vector2;
    return { x: transform.origin.x, y: transform.origin.y, angle: transform.get_rotation(),
      vx: velocity.x, vy: velocity.y, spin: PhysicsServer2D.body_get_state(rid, BODY_STATE_ANGULAR_VELOCITY) as number,
      frozen: body.freeze, sleeping: PhysicsServer2D.body_get_state(rid, BODY_STATE_SLEEPING) as boolean };
  }

  private sample(): Pair {
    return { left: this.pose(this.left), right: this.pose(this.right) };
  }

  private place(body: RigidBody2D, pose: Pose) {
    const transform = new Transform2D(pose.angle, new Vector2(pose.x, pose.y));
    body.transform = transform;
    const rid = body.get_rid();
    PhysicsServer2D.body_set_state(rid, BODY_STATE_TRANSFORM, transform);
    PhysicsServer2D.body_set_state(rid, BODY_STATE_LINEAR_VELOCITY, new Vector2(pose.vx, pose.vy));
    PhysicsServer2D.body_set_state(rid, BODY_STATE_ANGULAR_VELOCITY, pose.spin);
    // Set this last. Changing velocity wakes a sleeping dynamic body.
    if (!pose.frozen) PhysicsServer2D.body_set_state(rid, BODY_STATE_SLEEPING, pose.sleeping ?? false);
  }

  private bindRight() {
    this.unbindRight = this.bodies.bind('right', state => state.right, () => this.pose(this.right));
  }

  private advancePair(input: PlaytestInput[]) {
    this.shown = undefined;
    let { phase, trackRight } = this.store.value;
    for (const edge of input) {
      if (!edge.pressed) continue;
      if (edge.action === 'arm' && phase === 'ready') phase = 'armed';
      if (edge.action === 'launch' && phase === 'armed') {
        this.left.freeze = this.right.freeze = false;
        this.left.apply_central_impulse(new Vector2(290, 0));
        phase = 'moving';
      }
      if (edge.action === 'right-binding' && phase === 'moving') {
        trackRight = !trackRight;
        if (trackRight) this.bindRight();
        else this.unbindRight?.();
      }
    }
    this.store.update(draft => { draft.phase = phase; draft.trackRight = trackRight; });
  }
}
