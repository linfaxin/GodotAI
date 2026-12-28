import {
  Basis, Camera3D, Node3D, NodePath, PhysicsServer3D, RigidBody3D, Transform3D, Vector3,
} from 'godot';

type Phase = 'ready' | 'latched' | 'moving';
export type RigState = { phase: Phase };
type Pose = { x: number; y: number; z: number; basis: number[]; spin: number; frozen: boolean };
export type RigSample = { left: Pose; right: Pose; block: Pose; pin: { x: number; y: number } | null; solver?: string };
const { BODY_STATE_TRANSFORM, BODY_STATE_ANGULAR_VELOCITY } = PhysicsServer3D.BodyState;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function isPose(value: unknown): value is Pose {
  if (!value || typeof value !== 'object') return false;
  const pose = value as Partial<Pose>;
  return [pose.x, pose.y, pose.z, pose.spin].every(finite) && typeof pose.frozen === 'boolean'
    && Array.isArray(pose.basis) && pose.basis.length === 9 && pose.basis.every(finite);
}

export default class JoltRig extends Node3D {
  readonly solverAvailable = PhysicsServer3D.has_method('playtest_capture_jolt') && PhysicsServer3D.has_method('playtest_restore_jolt');
  private left!: RigidBody3D;
  private right!: RigidBody3D;
  private block!: RigidBody3D;
  private views!: readonly Node3D[];

  present(state: RigState, native?: Readonly<Record<string, unknown>>) {
    const sample = this.readSample(state.phase, native);
    if (!sample) throw Error('Missing Jolt rig observation');
    this.draw(sample);
  }

  rebuild(state: RigState, native: Readonly<Record<string, unknown>>) {
    const sample = this.readSample(state.phase, native);
    const space = this.get_world_3d()?.space;
    if (!sample?.solver || !space || !this.solverAvailable) return false;
    this.left.freeze = sample.left.frozen;
    this.right.freeze = sample.right.frozen;
    this.block.freeze = sample.block.frozen;
    return PhysicsServer3D.call('playtest_restore_jolt', space, sample.solver) === true;
  }

  _ready() {
    this.left = this.get_node(new NodePath('Left')) as RigidBody3D;
    this.right = this.get_node(new NodePath('Right')) as RigidBody3D;
    this.block = this.get_node(new NodePath('Block')) as RigidBody3D;
    this.views = ['LeftMesh', 'RightMesh', 'BlockMesh'].map(name => this.get_node(new NodePath(name)) as Node3D);
    const camera = this.get_node(new NodePath('Camera')) as Camera3D;
    camera.look_at(new Vector3(0, 0.8, 0));
    this.draw(this.sample('ready', false));
  }

  push(impulseY: number) {
    this.left.freeze = false;
    this.right.freeze = false;
    this.block.freeze = false;
    this.left.apply_impulse(new Vector3(0, impulseY, 1), new Vector3(0.2, 0, 0));
    this.block.apply_central_impulse(new Vector3(0.8, -0.4, 0));
  }

  settled(state: RigState) {
    this.draw(this.sample(state.phase, false));
  }

  private readSample(phase: Phase, native: Readonly<Record<string, unknown>> | undefined): RigSample | undefined {
    if (!native || !isPose(native.left) || !isPose(native.right) || !isPose(native.block)
      || native.solver !== undefined && typeof native.solver !== 'string') return undefined;
    if ([native.left, native.right, native.block].some(pose => pose.frozen !== (phase !== 'moving'))) return undefined;
    // Pin is the recorded phase marker. Only the solver payload can rebuild the actual constraint.
    const pin = native.pin as RigSample['pin'] | undefined;
    if (phase === 'ready' ? pin !== null : pin?.x !== -1 || pin.y !== 1.3) return undefined;
    return native as RigSample;
  }

  private pose(body: RigidBody3D): Pose {
    const rid = body.get_rid();
    const transform = PhysicsServer3D.body_get_state(rid, BODY_STATE_TRANSFORM) as Transform3D;
    const velocity = PhysicsServer3D.body_get_state(rid, BODY_STATE_ANGULAR_VELOCITY) as Vector3;
    return { x: transform.origin.x, y: transform.origin.y, z: transform.origin.z, spin: velocity.length(), frozen: body.freeze,
      basis: [transform.basis.x, transform.basis.y, transform.basis.z].flatMap(axis => [axis.x, axis.y, axis.z]) };
  }

  sample(phase: Phase, capture = true): RigSample {
    const space = this.get_world_3d()?.space;
    const solver = capture && space && this.solverAvailable ? PhysicsServer3D.call('playtest_capture_jolt', space) : undefined;
    return { left: this.pose(this.left), right: this.pose(this.right), block: this.pose(this.block),
      pin: phase === 'ready' ? null : { x: -1, y: 1.3 }, ...(typeof solver === 'string' && solver && { solver }) };
  }

  private draw(sample: RigSample) {
    [sample.left, sample.right, sample.block].forEach((pose, index) => {
      const [xx, xy, xz, yx, yy, yz, zx, zy, zz] = pose.basis;
      const basis = new Basis(new Vector3(xx, xy, xz), new Vector3(yx, yy, yz), new Vector3(zx, zy, zz));
      this.views[index].transform = new Transform3D(basis, new Vector3(pose.x, pose.y, pose.z));
    });
  }
}
