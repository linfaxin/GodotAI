import {
  Color, Node2D, NodePath, PhysicsServer2D,
  RigidBody2D, Transform2D, Vector2,
} from 'godot';

type Pose = {
  x: number; y: number; angle: number; vx: number; vy: number; spin: number; frozen: boolean; sleeping: boolean;
};

function validPose(value: unknown): value is Pose {
  if (!value || typeof value !== 'object') return false;
  const { x, y, angle, vx, vy, spin, frozen, sleeping } = value as Partial<Pose>;
  return [x, y, angle, vx, vy, spin].every(Number.isFinite)
    && typeof frozen === 'boolean' && typeof sleeping === 'boolean';
}

function samePose(a: Pose, b: Pose) {
  return a.x === b.x && a.y === b.y && a.angle === b.angle && a.vx === b.vx && a.vy === b.vy
    && a.spin === b.spin && a.frozen === b.frozen && a.sleeping === b.sleeping;
}

type Phase = 'ready' | 'armed' | 'moving';
type Pair = { left: Pose; right: Pose };
type PairState = Pair & { phase: Phase; trackRight: boolean };
const startPose = (x: number, y: number): Pose => ({ x, y, angle: 0, vx: 0, vy: 0, spin: 0, frozen: true, sleeping: true });
const { BODY_STATE_TRANSFORM, BODY_STATE_LINEAR_VELOCITY, BODY_STATE_ANGULAR_VELOCITY, BODY_STATE_SLEEPING } = PhysicsServer2D.BodyState;

export const initial: PairState = {
  phase: 'ready', trackRight: true, left: startPose(132, 180), right: startPose(256, 186),
};

export function validState(state: Readonly<Record<string, unknown>>): state is PairState {
  return (state.phase === 'ready' || state.phase === 'armed' || state.phase === 'moving')
    && typeof state.trackRight === 'boolean' && validPose(state.left) && validPose(state.right);
}

function validPair(state: PairState, value?: Readonly<Record<string, unknown>>): value is Pair {
  const frozen = state.phase !== 'moving';
  return !!value && validPose(value.left) && validPose(value.right)
    && value.left.frozen === frozen && value.right.frozen === frozen
    && samePose(value.left, state.left) && (!state.trackRight || samePose(value.right, state.right));
}

export default class RigidPair extends Node2D {
  private left!: RigidBody2D;
  private right!: RigidBody2D;
  private shown?: Pair;

  present(state: PairState, native?: Readonly<Record<string, unknown>>) {
    if (!validPair(state, native)) throw Error('Missing rigid-body observations');
    this.shown = native;
    this.queue_redraw();
  }

  rebuild(state: PairState, native: Readonly<Record<string, unknown>>) {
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
    this.place(this.left, native.left);
    this.place(this.right, native.right);
    return true;
  }

  _ready() {
    this.left = this.get_node(new NodePath('Left')) as RigidBody2D;
    this.right = this.get_node(new NodePath('Right')) as RigidBody2D;
  }

  launch(speed: number) {
    this.left.freeze = this.right.freeze = false;
    this.left.apply_central_impulse(new Vector2(speed, 0));
  }

  settled() {
    this.shown = undefined;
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

  sample(): Pair {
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
    if (!pose.frozen) PhysicsServer2D.body_set_state(rid, BODY_STATE_SLEEPING, pose.sleeping);
  }
}
