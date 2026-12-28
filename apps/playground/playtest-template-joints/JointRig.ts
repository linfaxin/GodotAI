import {
  Color, Node2D, NodePath, PhysicsServer2D,
  PinJoint2D, RigidBody2D, StaticBody2D, Transform2D, Vector2,
} from 'godot';
import { capturePhysicsCheckpoint2D, restorePhysicsCheckpoint2D, supportsPhysicsCheckpoint2D } from './PhysicsCheckpoint2D';

type Phase = 'ready' | 'latched' | 'moving';
export type RigState = { phase: Phase };
type Pose = { x: number; y: number; angle: number; vx: number; vy: number; spin: number; frozen: boolean };
export type RigSample = { left: Pose; right: Pose; block: Pose; pin: { x: number; y: number } | null; solver?: string };

const { BODY_STATE_TRANSFORM, BODY_STATE_LINEAR_VELOCITY, BODY_STATE_ANGULAR_VELOCITY } = PhysicsServer2D.BodyState;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
function validPose(value: unknown): value is Pose {
  if (!value || typeof value !== 'object') return false;
  const pose = value as Partial<Pose>;
  return [pose.x, pose.y, pose.angle, pose.vx, pose.vy, pose.spin].every(finite) && typeof pose.frozen === 'boolean';
}
function validSample(phase: Phase, value: Readonly<Record<string, unknown>> | undefined): value is RigSample {
  if (!value || !validPose(value.left) || !validPose(value.right) || !validPose(value.block)
    || value.solver !== undefined && typeof value.solver !== 'string') return false;
  if ([value.left, value.right, value.block].some(pose => pose.frozen !== (phase !== 'moving'))) return false;
  if (phase === 'ready' || value.pin === null) return phase === 'ready' && value.pin === null;
  const point = value.pin as Partial<NonNullable<RigSample['pin']>> | undefined;
  return finite(point?.x) && finite(point?.y);
}

export default class JointRig extends Node2D {
  private left!: RigidBody2D;
  private right!: RigidBody2D;
  private block!: RigidBody2D;
  private floor!: StaticBody2D;
  readonly activeCheckpoints = supportsPhysicsCheckpoint2D();
  private joint?: PinJoint2D;
  private shown?: RigSample;

  present(state: RigState, native?: Readonly<Record<string, unknown>>) {
    if (!validSample(state.phase, native)) throw Error('Missing joint rig observation');
    this.shown = native;
    this.queue_redraw();
  }

  rebuild(state: RigState, native: Readonly<Record<string, unknown>>) {
    if (!validSample(state.phase, native)) return false;
    if (this.activeCheckpoints && native.solver) {
      this.left.freeze = native.left.frozen;
      this.right.freeze = native.right.frozen;
      this.block.freeze = native.block.frozen;
      if (native.pin && !this.joint) this.pin(native.pin.x, native.pin.y);
      else if (!native.pin && this.joint) {
        this.remove_child(this.joint);
        this.joint.queue_free();
        this.joint = undefined;
      }
      return restorePhysicsCheckpoint2D(this.physicsBodies(), this.joint ? [this.joint] : [], native.solver);
    }
    if (state.phase !== 'latched' || !native.pin || !native.left.frozen || !native.right.frozen || this.joint) return false;
    this.place(this.left, native.left);
    this.place(this.right, native.right);
    this.pin(native.pin.x, native.pin.y);
    return true;
  }

  _ready() {
    this.left = this.get_node(new NodePath('Left')) as RigidBody2D;
    this.right = this.get_node(new NodePath('Right')) as RigidBody2D;
    this.block = this.get_node(new NodePath('Block')) as RigidBody2D;
    this.floor = this.get_node(new NodePath('Floor')) as StaticBody2D;
  }

  settled() {
    this.shown = undefined;
    this.queue_redraw();
  }

  _draw() {
    if (!this.left || !this.right) return;
    const { left, right, block, pin } = this.shown ?? this.sample(false);
    const a = new Vector2(left.x, left.y), b = new Vector2(right.x, right.y);
    if (pin) this.draw_line(a, b, new Color(0.72, 0.78, 0.84), 3, true);
    this.drawBody(a, left.angle, new Color(0.36, 0.8, 0.95));
    this.drawBody(b, right.angle, new Color(0.95, 0.68, 0.36));
    this.draw_line(new Vector2(460, 210), new Vector2(600, 210), new Color(0.72, 0.78, 0.84), 3, true);
    this.drawBody(new Vector2(block.x, block.y), block.angle, new Color(0.60, 0.91, 0.69));
  }

  private drawBody(center: Vector2, angle: number, color: Color) {
    this.draw_circle(center, 14, color, true, -1, true);
    const edge = new Vector2(center.x + 11 * Math.cos(angle), center.y + 11 * Math.sin(angle));
    this.draw_line(center, edge, new Color(0.14, 0.17, 0.22), 2, true);
  }

  private pose(body: RigidBody2D): Pose {
    const rid = body.get_rid();
    const transform = PhysicsServer2D.body_get_state(rid, BODY_STATE_TRANSFORM) as Transform2D;
    const velocity = PhysicsServer2D.body_get_state(rid, BODY_STATE_LINEAR_VELOCITY) as Vector2;
    return { x: transform.origin.x, y: transform.origin.y, angle: transform.get_rotation(),
      vx: velocity.x, vy: velocity.y, spin: PhysicsServer2D.body_get_state(rid, BODY_STATE_ANGULAR_VELOCITY) as number,
      frozen: body.freeze };
  }

  private physicsBodies() { return [this.left, this.right, this.block, this.floor]; }

  sample(capture = true): RigSample {
    const solver = capture && this.activeCheckpoints
      ? capturePhysicsCheckpoint2D(this.physicsBodies(), this.joint ? [this.joint] : []) : undefined;
    return { left: this.pose(this.left), right: this.pose(this.right), block: this.pose(this.block),
      pin: this.joint ? { x: this.joint.position.x, y: this.joint.position.y } : null, ...(solver && { solver }) };
  }

  private place(body: RigidBody2D, pose: Pose) {
    // Keep the scene transform and the paused physics server in agreement.
    const transform = new Transform2D(pose.angle, new Vector2(pose.x, pose.y));
    body.transform = transform;
    const rid = body.get_rid();
    PhysicsServer2D.body_set_state(rid, BODY_STATE_TRANSFORM, transform);
    PhysicsServer2D.body_set_state(rid, BODY_STATE_LINEAR_VELOCITY, new Vector2(pose.vx, pose.vy));
    PhysicsServer2D.body_set_state(rid, BODY_STATE_ANGULAR_VELOCITY, pose.spin);
  }

  private pin(x: number, y: number) {
    const joint = new PinJoint2D();
    joint.position = new Vector2(x, y);
    joint.node_a = new NodePath('../Left');
    joint.node_b = new NodePath('../Right');
    joint.disable_collision = true;
    this.add_child(joint);
    this.joint = joint;
  }

  latch() {
    this.place(this.left, { ...this.pose(this.left), x: 280 });
    this.place(this.right, { ...this.pose(this.right), x: 360 });
    this.pin(320, 180);
  }

  push(impulseY: number) {
    this.left.freeze = false;
    this.right.freeze = false;
    this.block.freeze = false;
    this.block.apply_impulse(new Vector2(100, 50), new Vector2(-4, 0));
    this.left.apply_impulse(new Vector2(0, impulseY), new Vector2(-10, 0));
  }
}
