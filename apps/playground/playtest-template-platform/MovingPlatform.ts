import {
  AnimatableBody2D, CharacterBody2D, Color, Engine, InputEvent, InputEventKey, Key, Node, Node2D,
  NodePath, PhysicsServer2D, PhysicsTestMotionParameters2D, PhysicsTestMotionResult2D, Rect2, Transform2D, Vector2,
} from 'godot';
import { ControlledPlaytestStore, PLAYTEST_GROUP, PlaytestController, playtestJSON, type PlaytestObject } from './Playtest';

const platformPath = 'Platform';
const startX = 128;
const platformY = 220;
const trackSteps = 80;
const { BODY_STATE_TRANSFORM, BODY_STATE_LINEAR_VELOCITY } = PhysicsServer2D.BodyState;
const { BODY_MODE_STATIC, BODY_MODE_KINEMATIC } = PhysicsServer2D.BodyMode;

type Motion = { x: number; y: number; vx: number; vy: number };
type FloorContact = { path: typeof platformPath; nx: number; ny: number; vx: number; vy: number };
type Rider = Motion & { contact: FloorContact | null };
type State = { platform: Motion; rider: Rider };

function isMotion(value: unknown): value is Motion {
  if (!value || typeof value !== 'object') return false;
  const { x, y, vx, vy } = value as Partial<Motion>;
  return [x, y, vx, vy].every(Number.isFinite);
}

function isRider(value: unknown): value is Rider {
  if (!isMotion(value)) return false;
  const { contact } = value as Partial<Rider>;
  return contact === null || (!!contact && contact.path === platformPath
    && [contact.nx, contact.ny, contact.vx, contact.vy].every(Number.isFinite));
}

export default class MovingPlatform extends Node2D {
  private readonly store = new ControlledPlaytestStore<State>('moving-platform-v1', {
    platform: { x: startX, y: platformY, vx: 0, vy: 0 },
    rider: { x: startX, y: 108, vx: 0, vy: 0, contact: null },
  });
  private readonly platformScope = this.store.createScope(state => state.platform);
  private readonly riderScope = this.store.createScope(state => state.rider);
  private readonly floorProbe = new PhysicsTestMotionParameters2D();
  private readonly floorResult = new PhysicsTestMotionResult2D();
  private platform!: AnimatableBody2D;
  private rider!: CharacterBody2D;
  private shown?: Readonly<State>;
  private seededVelocity = false;
  publish: (message: PlaytestObject) => boolean = () => false;

  readonly playtest = new PlaytestController({
    inputMap: { keys: { Space: 'jump', 'Gamepad0.Button0': 'jump' } },
    contract: { version: 1, checkpointVersion: 1, checkpointTakeover: true, stateVersion: this.store.stateVersion, tickRate: 60,
      actions: ['jump'], assertions: { inheritsVelocity: 'target' } },
    store: this.store,
    staged: { writeback: () => {
      const { platform, rider } = this.sample();
      this.platformScope.writeback(platform);
      this.riderScope.writeback(rider);
    } },
    pause: paused => { const tree = this.get_tree(); if (tree) tree.paused = paused; },
    observe: () => {
      const native = this.sample();
      return { native, assertions: { inheritsVelocity: native.rider.contact === null && native.rider.vx !== 0 } };
    },
    advance: (step, input, _held, delta) => this.advance(step, input.some(edge => edge.pressed), delta),
    publish: message => this.publish(message as PlaytestObject),
    restore: {
      validate: state => isMotion(state.platform) && isRider(state.rider),
      rebuild: state => this.rebuild(state),
      present: (state, native) => {
        if (!native || playtestJSON(native) !== playtestJSON(state)) throw Error('Moving platform pose differs from Store');
        this.shown = state;
        this.queue_redraw();
      },
    },
  });

  _ready() {
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.add_to_group(PLAYTEST_GROUP);
    this.platform = this.get_node(new NodePath(platformPath)) as AnimatableBody2D;
    this.rider = this.get_node(new NodePath('Rider')) as CharacterBody2D;
    this.floorProbe.motion = new Vector2(0, 1);
    this.floorProbe.recovery_as_collision = true;
    this.floorProbe.collide_separation_ray = true;
  }

  _input(event: InputEvent) {
    if (event instanceof InputEventKey && event.physical_keycode === Key.KEY_SPACE)
      this.playtest.input('jump', event.pressed, event.echo);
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
    this.queue_redraw();
  }

  _draw() {
    const { platform, rider } = this.shown ?? this.store.value;
    this.draw_rect(new Rect2(platform.x - 60, platform.y - 6, 120, 12), new Color(0.19, 0.50, 0.69));
    this.draw_rect(new Rect2(rider.x - 8, rider.y - 8, 16, 16), new Color(0.91, 0.67, 0.31));
  }

  private sample(): State {
    const rid = this.platform.get_rid();
    const { origin } = PhysicsServer2D.body_get_state(rid, BODY_STATE_TRANSFORM) as Transform2D;
    const velocity = PhysicsServer2D.body_get_state(rid, BODY_STATE_LINEAR_VELOCITY) as Vector2;
    const { global_position: position, velocity: riderVelocity } = this.rider;
    return {
      platform: { x: origin.x, y: origin.y, vx: velocity.x, vy: velocity.y },
      rider: { x: position.x, y: position.y, vx: riderVelocity.x, vy: riderVelocity.y, contact: this.contact() },
    };
  }

  private contact(): FloorContact | null {
    if (!this.rider.is_on_floor()) return null;
    // Floor snap restores the native contact without adding a slide collision.
    this.floorProbe.from = this.rider.global_transform;
    if (!PhysicsServer2D.body_test_motion(this.rider.get_rid(), this.floorProbe, this.floorResult)
      || this.floorResult.get_collider() !== this.platform) throw Error('Unexpected moving-platform floor contact');
    const normal = this.rider.get_floor_normal();
    const velocity = this.rider.get_platform_velocity();
    return { path: platformPath, nx: normal.x, ny: normal.y, vx: velocity.x, vy: velocity.y };
  }

  private rebuild(state: Readonly<State>) {
    const { platform, rider } = state;
    const position = new Vector2(platform.x, platform.y);
    const rid = this.platform.get_rid();
    this.platform.global_position = position;
    // Re-enter kinematic mode so the recorded pose becomes the current transform,
    // rather than a pending move from the platform's spawn position.
    PhysicsServer2D.body_set_mode(rid, BODY_MODE_STATIC);
    PhysicsServer2D.body_set_mode(rid, BODY_MODE_KINEMATIC);
    PhysicsServer2D.body_set_state(rid, BODY_STATE_TRANSFORM, new Transform2D(0, position));
    this.rider.global_position = new Vector2(rider.x, rider.y);
    this.rider.velocity = new Vector2(rider.vx, rider.vy);
    if (rider.contact) {
      // The character caches contact velocity before the platform's solve.
      this.platform.constant_linear_velocity = new Vector2(rider.contact.vx, rider.contact.vy);
      this.rider.apply_floor_snap();
    }
    this.platform.constant_linear_velocity = new Vector2(platform.vx, platform.vy);
    this.seededVelocity = true;
    return playtestJSON(this.sample()) === playtestJSON(state);
  }

  private advance(step: number, jump: boolean, delta: number) {
    this.shown = undefined;
    const grounded = this.rider.is_on_floor();
    const velocity = this.rider.velocity;
    this.rider.velocity = new Vector2(grounded ? 0 : velocity.x, grounded && jump ? -240 : Math.min(720, velocity.y + 980 * delta));
    this.rider.move_and_slide();
    if (this.seededVelocity) {
      // The first resumed rider step consumed the saved platform velocity. The
      // next physics solve derives velocity from the platform's own motion.
      this.platform.constant_linear_velocity = Vector2.ZERO;
      this.seededVelocity = false;
    }
    const phase = step % (2 * trackSteps);
    this.platform.global_position = new Vector2(startX + 2 * Math.min(phase, 2 * trackSteps - phase), platformY);
  }
}
