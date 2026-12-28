import {
  CharacterBody2D, CollisionShape2D, NodePath, PhysicsServer2D, PhysicsShapeQueryParameters2D,
  PhysicsTestMotionParameters2D, PhysicsTestMotionResult2D, Transform2D, Vector2,
} from 'godot';

type Pose = { x: number; y: number; vx: number; vy: number; grounded: boolean };
export type JumpState = {
  player: Pose; body: Pose; dropActive: boolean; zoneInside: boolean;
  entered: number; jumps: number; jumpHeld: boolean; score: number; reachedTarget: boolean;
};
const pose = (x: number, y: number, grounded: boolean): Pose => ({ x, y, vx: 0, vy: 0, grounded });
const transform = (x: number, y: number) => new Transform2D(new Vector2(1, 0), new Vector2(0, 1), new Vector2(x, y));

function validPose(value: unknown): value is Pose {
  if (!value || typeof value !== 'object') return false;
  const point = value as Pose;
  return [point.x, point.y, point.vx, point.vy].every(number => Number.isFinite(number)) && typeof point.grounded === 'boolean';
}

export function validState(state: Readonly<Record<string, unknown>>): state is JumpState {
  return validPose(state.player) && validPose(state.body)
    && [state.dropActive, state.zoneInside, state.jumpHeld, state.reachedTarget].every(value => typeof value === 'boolean')
    && [state.entered, state.jumps, state.score].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

export function newRound(): JumpState {
  return {
    player: pose(64, 232, true), body: pose(350, 50, false), dropActive: false, zoneInside: false,
    entered: 0, jumps: 0, jumpHeld: false, score: 0, reachedTarget: false,
  };
}

// Godot owns the bodies and queries. Only the shared Driver advances the simulation.
export default class Player extends CharacterBody2D {
  private readonly motion = new PhysicsTestMotionParameters2D();
  private readonly contact = new PhysicsTestMotionResult2D();
  private readonly area = new PhysicsShapeQueryParameters2D();
  private body!: CharacterBody2D;

  _ready() {
    this.body = this.get_parent()!.get_node(new NodePath('FallingBody')) as CharacterBody2D;
    this.area.shape = (this.body.get_node(new NodePath('Collision')) as CollisionShape2D).shape;
    this.area.collision_mask = 2;
    this.area.collide_with_areas = true;
    this.area.collide_with_bodies = false;
    this.motion.margin = 0.01;
  }

  observe() {
    const body = this.sampleBody();
    const floorNormal = body.grounded ? this.body.get_floor_normal() : null;
    return {
      player: { x: this.position.x, y: this.position.y },
      body: { ...body, floorNormal: floorNormal ? { x: floorNormal.x, y: floorNormal.y } : null },
    };
  }

  presentFrame(state: Readonly<JumpState>, native?: Readonly<Record<string, unknown>>) {
    const player = native?.player as { x?: number; y?: number } | undefined;
    const body = native?.body as (Pose & { floorNormal?: { x: number; y: number } | null }) | undefined;
    // The player integrates in JS, then Godot quantizes the pose to Vector2 precision.
    const position = new Vector2(state.player.x, state.player.y);
    if (player?.x !== position.x || player?.y !== position.y
      || !validPose(body) || body.x !== state.body.x || body.y !== state.body.y
      || body.vx !== state.body.vx || body.vy !== state.body.vy || body.grounded !== state.body.grounded
      || (body.grounded ? !body.floorNormal || ![body.floorNormal.x, body.floorNormal.y].every(Number.isFinite)
        : body.floorNormal !== null)) throw Error('Jump observation differs from Store');
    this.present(state);
  }

  resetBody(body: Pose) {
    this.body.position = new Vector2(body.x, body.y);
    this.body.velocity = new Vector2(0, 0);
    this.body.move_and_slide(); // Clear the previous floor contact at the spawn point.
  }

  drop(previous: Pose, delta: number) {
    this.body.velocity = new Vector2(0, Math.min(720, previous.vy + 980 * delta));
    this.body.move_and_slide();
    return this.sampleBody();
  }

  inZone(body: Pose) {
    this.area.transform = transform(body.x, body.y);
    return !this.get_world_2d()!.direct_space_state!.intersect_shape(this.area, 1).is_empty();
  }

  private testMotion(body: CharacterBody2D, x: number, y: number, dx: number, dy: number) {
    this.motion.from = transform(x, y);
    this.motion.motion = new Vector2(dx, dy);
    const hit = PhysicsServer2D.body_test_motion(body.get_rid(), this.motion, this.contact);
    const travel = hit ? this.contact.get_travel() : this.motion.motion;
    return { x: x + travel.x, y: y + travel.y, hit, grounded: hit && this.contact.get_collision_normal().y < -0.5 };
  }

  movePlayer(previous: Pose, vx: number, vy: number, delta: number): Pose {
    const horizontal = this.testMotion(this, previous.x, previous.y, vx * delta, 0);
    const vertical = this.testMotion(this, horizontal.x, horizontal.y, 0, vy * delta);
    return { x: vertical.x, y: vertical.y, vx: horizontal.hit ? 0 : vx, vy: vertical.hit ? 0 : vy, grounded: vertical.grounded };
  }

  private sampleBody(): Pose {
    const { position, velocity } = this.body;
    return { x: position.x, y: position.y, vx: velocity.x, vy: velocity.y, grounded: this.body.is_on_floor() };
  }

  rebuildBody({ x, y, vx, vy, grounded }: Readonly<Pose>) {
    this.body.position = new Vector2(x, y);
    this.body.velocity = new Vector2(vx, vy);
    // The template has a single fixed floor. Snapping rebuilds the solver contact;
    // a checkpoint is usable only if the body still has the exact recorded pose.
    if (grounded) this.body.apply_floor_snap();
    const restored = this.sampleBody();
    return restored.x === x && restored.y === y && restored.vx === vx && restored.vy === vy && restored.grounded === grounded;
  }

  present({ player, body }: Readonly<JumpState>) {
    this.position = new Vector2(player.x, player.y);
    this.body.position = new Vector2(body.x, body.y);
  }
}
