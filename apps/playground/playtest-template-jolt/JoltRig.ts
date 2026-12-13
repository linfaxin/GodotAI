import {
  Basis, Camera3D, Engine, InputEvent, InputEventKey, Key, Node, Node3D, NodePath, PhysicsServer3D, RigidBody3D, Transform3D, Vector3,
} from 'godot';
import { ControlledPlaytestStore, PLAYTEST_GROUP, PlaytestController, type PlaytestNativeSnapshot, type PlaytestObject } from './Playtest';

type Phase = 'ready' | 'latched' | 'moving';
type Pose = { x: number; y: number; z: number; basis: number[]; spin: number; frozen: boolean };
type Sample = { left: Pose; right: Pose; block: Pose; pin: { x: number; y: number } | null; solver?: string };
const { BODY_STATE_TRANSFORM, BODY_STATE_ANGULAR_VELOCITY } = PhysicsServer3D.BodyState;
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function isPose(value: unknown): value is Pose {
  if (!value || typeof value !== 'object') return false;
  const pose = value as Partial<Pose>;
  return [pose.x, pose.y, pose.z, pose.spin].every(finite) && typeof pose.frozen === 'boolean'
    && Array.isArray(pose.basis) && pose.basis.length === 9 && pose.basis.every(finite);
}

export default class JoltRig extends Node3D {
  private readonly store = new ControlledPlaytestStore<{ phase: Phase }>('jolt-rig-v1', { phase: 'ready' });
  private readonly solverAvailable = PhysicsServer3D.has_method('playtest_capture_jolt') && PhysicsServer3D.has_method('playtest_restore_jolt');
  private left!: RigidBody3D;
  private right!: RigidBody3D;
  private block!: RigidBody3D;
  private views!: readonly Node3D[];
  private visual?: Sample;
  publish: (message: PlaytestObject) => boolean = () => false;

  readonly playtest = new PlaytestController({
    inputMap: { keys: { Space: 'latch', ArrowRight: 'push', 'Gamepad0.Button0': 'latch', 'Gamepad0.Button15': 'push' } },
    contract: { version: 1, stateVersion: this.store.stateVersion, tickRate: 60, checkpointVersion: 1,
      ...(this.solverAvailable && { checkpointTakeover: true }),
      actions: ['latch', 'push'], assertions: { connected: 'checkpoint', driven: 'target' } },
    store: this.store,
    staged: {},
    pause: paused => { const tree = this.get_tree(); if (tree) tree.paused = paused; },
    observe: state => {
      const sample = this.sample(state.phase);
      return { native: sample, assertions: { connected: !!sample.pin,
        driven: state.phase === 'moving' && Math.abs(sample.right.y - 1.3) > 0.05 } };
    },
    advance: (_step, input) => {
      this.visual = undefined;
      let { phase } = this.store.value;
      for (const edge of input) {
        if (!edge.pressed) continue;
        if (edge.action === 'latch' && phase === 'ready') phase = 'latched';
        else if (edge.action === 'push' && phase === 'latched') {
          this.left.freeze = false;
          this.right.freeze = false;
          this.block.freeze = false;
          this.left.apply_impulse(new Vector3(0, -3.5, 1), new Vector3(0.2, 0, 0));
          this.block.apply_central_impulse(new Vector3(0.8, -0.4, 0));
          phase = 'moving';
        }
      }
      this.store.commit({ phase });
    },
    publish: message => this.publish(message as PlaytestObject),
    restore: {
      validate: state => state.phase === 'ready' || state.phase === 'latched' || state.phase === 'moving',
      present: (state, native) => {
        const sample = this.readSample(state.phase, native);
        if (!sample) throw Error('Missing Jolt rig observation');
        this.visual = sample;
        this.draw(sample);
      },
      rebuild: (state, native) => {
        const sample = this.readSample(state.phase, native);
        const space = this.get_world_3d()?.space;
        if (!sample?.solver || !space || !this.solverAvailable) return false;
        this.left.freeze = sample.left.frozen;
        this.right.freeze = sample.right.frozen;
        this.block.freeze = sample.block.frozen;
        return PhysicsServer3D.call('playtest_restore_jolt', space, sample.solver) === true;
      },
    },
  });

  _ready() {
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.add_to_group(PLAYTEST_GROUP);
    this.left = this.get_node(new NodePath('Left')) as RigidBody3D;
    this.right = this.get_node(new NodePath('Right')) as RigidBody3D;
    this.block = this.get_node(new NodePath('Block')) as RigidBody3D;
    this.views = ['LeftMesh', 'RightMesh', 'BlockMesh'].map(name => this.get_node(new NodePath(name)) as Node3D);
    const camera = this.get_node(new NodePath('Camera')) as Camera3D;
    camera.look_at(new Vector3(0, 0.8, 0));
    this.draw(this.sample('ready', false));
  }

  _input(event: InputEvent) {
    if (!(event instanceof InputEventKey)) return;
    const action = event.physical_keycode === Key.KEY_SPACE ? 'latch' : event.physical_keycode === Key.KEY_RIGHT ? 'push' : undefined;
    if (action) this.playtest.input(action, event.pressed, event.echo);
  }

  _notification(what: number) {
    if (what === Node.NOTIFICATION_APPLICATION_FOCUS_OUT || what === Node.NOTIFICATION_WM_WINDOW_FOCUS_OUT) this.playtest?.releaseInput('native-focus');
  }

  _physics_process(delta: number) { if (!this.get_tree()?.paused) this.playtest.advance(delta); }
  _godotai_playtest_budget() { return this.playtest.budget(); }

  _godotai_playtest_settled() {
    this.playtest.postStep({ physicsFrame: Number(Engine.get_physics_frames()), iteration: Number(Engine.get_process_frames()),
      rendersBeforeStep: Number(Engine.get_frames_drawn()) }, Number(Engine.physics_ticks_per_second),
    Number(this.get_tree()?.get_node_count_in_group(PLAYTEST_GROUP)), Engine.time_scale);
    this.draw(this.visual ?? this.sample(this.store.value.phase, false));
  }

  private readSample(phase: Phase, native: PlaytestNativeSnapshot | undefined): Sample | undefined {
    if (!native || !isPose(native.left) || !isPose(native.right) || !isPose(native.block)
      || native.solver !== undefined && typeof native.solver !== 'string') return undefined;
    if ([native.left, native.right, native.block].some(pose => pose.frozen !== (phase !== 'moving'))) return undefined;
    // Pin is the recorded phase marker. Only the solver payload can rebuild the actual constraint.
    const pin = native.pin as Sample['pin'] | undefined;
    if (phase === 'ready' ? pin !== null : pin?.x !== -1 || pin.y !== 1.3) return undefined;
    return native as Sample;
  }

  private pose(body: RigidBody3D): Pose {
    const rid = body.get_rid();
    const transform = PhysicsServer3D.body_get_state(rid, BODY_STATE_TRANSFORM) as Transform3D;
    const velocity = PhysicsServer3D.body_get_state(rid, BODY_STATE_ANGULAR_VELOCITY) as Vector3;
    return { x: transform.origin.x, y: transform.origin.y, z: transform.origin.z, spin: velocity.length(), frozen: body.freeze,
      basis: [transform.basis.x, transform.basis.y, transform.basis.z].flatMap(axis => [axis.x, axis.y, axis.z]) };
  }

  private sample(phase: Phase, capture = true): Sample {
    const space = this.get_world_3d()?.space;
    const solver = capture && space && this.solverAvailable ? PhysicsServer3D.call('playtest_capture_jolt', space) : undefined;
    return { left: this.pose(this.left), right: this.pose(this.right), block: this.pose(this.block),
      pin: phase === 'ready' ? null : { x: -1, y: 1.3 }, ...(typeof solver === 'string' && solver && { solver }) };
  }

  private draw(sample: Sample) {
    [sample.left, sample.right, sample.block].forEach((pose, index) => {
      const [xx, xy, xz, yx, yy, yz, zx, zy, zz] = pose.basis;
      const basis = new Basis(new Vector3(xx, xy, xz), new Vector3(yx, yy, yz), new Vector3(zx, zy, zz));
      this.views[index].transform = new Transform3D(basis, new Vector3(pose.x, pose.y, pose.z));
    });
  }
}
