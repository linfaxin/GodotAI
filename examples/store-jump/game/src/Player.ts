import {
  CharacterBody2D, CollisionShape2D, Engine, InputEvent, InputEventKey, Key, Label, Node, NodePath,
  PhysicsServer2D, PhysicsShapeQueryParameters2D, PhysicsTestMotionParameters2D, PhysicsTestMotionResult2D,
  Transform2D, Vector2,
} from 'godot';
import { ControlledPlaytestStore, PLAYTEST_GROUP, PlaytestController, type PlaytestInput, type PlaytestObject } from './Playtest';

type Pose = { x: number; y: number; vx: number; vy: number; grounded: boolean };
type JumpState = {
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

function validState(state: Readonly<PlaytestObject>): state is JumpState {
  return validPose(state.player) && validPose(state.body)
    && [state.dropActive, state.zoneInside, state.jumpHeld, state.reachedTarget].every(value => typeof value === 'boolean')
    && [state.entered, state.jumps, state.score].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

function newRound(): JumpState {
  return {
    player: pose(64, 232, true), body: pose(350, 50, false), dropActive: false, zoneInside: false,
    entered: 0, jumps: 0, jumpHeld: false, score: 0, reachedTarget: false,
  };
}

export default class Player extends CharacterBody2D {
  private readonly store = new ControlledPlaytestStore<JumpState>('store-jump-v2', newRound(), 27931);
  private readonly bodyScope = this.store.createScope(state => state.body);
  readonly reader = this.store.reader;
  private readonly motion = new PhysicsTestMotionParameters2D();
  private readonly contact = new PhysicsTestMotionResult2D();
  private readonly area = new PhysicsShapeQueryParameters2D();
  private body!: CharacterBody2D;
  private reward?: Label;
  private baselineReady = false;
  publish: (message: object) => boolean = () => false;
  presentReact: () => void | Promise<void> = () => {};

  readonly playtest = new PlaytestController({
    inputMap: { keys: { ArrowLeft: 'left', ArrowRight: 'right', Space: 'jump', KeyR: 'restart', 'Gamepad0.Button0': 'jump', 'Gamepad0.Button14': 'left', 'Gamepad0.Button15': 'right' } },
    contract: {
      version: 1, checkpointVersion: 1, stateVersion: this.store.stateVersion, tickRate: 60, seed: this.store.seed,
      checkpointTakeover: true,
      actions: ['left', 'right', 'jump', 'restart'], randomAlgorithm: 'xorshift32-v1',
      assertions: { reachedTarget: 'target', checkpoint: 'checkpoint' },
    },
    store: this.store,
    staged: { apply: state => this.present(state) },
    pause: paused => { const tree = this.get_tree(); if (tree) tree.paused = paused; },
    observe: state => {
      const body = this.sampleBody();
      const floorNormal = body.grounded ? this.body.get_floor_normal() : null;
      return {
        native: {
          player: { x: this.position.x, y: this.position.y },
          body: { ...body, floorNormal: floorNormal ? { x: floorNormal.x, y: floorNormal.y } : null },
          rewardExists: !!this.reward,
        },
        assertions: { reachedTarget: state.reachedTarget, checkpoint: state.entered > 0 },
      };
    },
    advance: (step, input, held, delta) => this.advance(step, input, held, delta),
    publish: message => this.publish(message),
    restore: {
      validate: validState,
      rebuild: state => this.rebuildBody(state.body),
      present: (state, native) => {
        const player = native?.player as { x?: number; y?: number } | undefined;
        const body = native?.body as (Pose & { floorNormal?: { x: number; y: number } | null }) | undefined;
        // The player integrates in JS, then Godot quantizes the pose to Vector2 precision.
        const position = new Vector2(state.player.x, state.player.y);
        if (player?.x !== position.x || player?.y !== position.y || native?.rewardExists !== (state.score > 0)
          || !validPose(body) || body.x !== state.body.x || body.y !== state.body.y
          || body.vx !== state.body.vx || body.vy !== state.body.vy || body.grounded !== state.body.grounded
          || (body.grounded ? !body.floorNormal || ![body.floorNormal.x, body.floorNormal.y].every(Number.isFinite)
            : body.floorNormal !== null)) throw Error('Jump observation differs from Store');
        this.present(state);
        return this.presentReact();
      },
    },
  });

  _ready() {
    this.process_mode = Node.ProcessMode.PROCESS_MODE_ALWAYS;
    this.add_to_group(PLAYTEST_GROUP);
    this.body = this.get_parent()!.get_node(new NodePath('FallingBody')) as CharacterBody2D;
    this.area.shape = (this.body.get_node(new NodePath('Collision')) as CollisionShape2D).shape;
    this.area.collision_mask = 2;
    this.area.collide_with_areas = true;
    this.area.collide_with_bodies = false;
    this.motion.margin = 0.01;
    this.present(this.store.value);
  }

  _input(event: InputEvent) {
    if (!(event instanceof InputEventKey)) return;
    const code = event.physical_keycode;
    const action = code === Key.KEY_LEFT ? 'left' : code === Key.KEY_RIGHT ? 'right' :
      code === Key.KEY_SPACE ? 'jump' : code === Key.KEY_R ? 'restart' : undefined;
    if (action) this.playtest.input(action, event.pressed, event.echo);
  }

  _notification(what: number) {
    if (what === Node.NOTIFICATION_APPLICATION_FOCUS_OUT || what === Node.NOTIFICATION_WM_WINDOW_FOCUS_OUT)
      this.playtest?.releaseInput('native-focus');
  }

  _physics_process(delta: number) {
    if (!this.baselineReady || this.get_tree()?.paused) return;
    this.playtest.advance(delta);
  }

  _godotai_playtest_budget() { return this.playtest.budget(); }

  _godotai_playtest_settled() {
    if (!this.baselineReady) {
      this.baselineReady = true;
      this.playtest.ready();
    }
    this.playtest.postStep({
      physicsFrame: Number(Engine.get_physics_frames()), iteration: Number(Engine.get_process_frames()),
      rendersBeforeStep: Number(Engine.get_frames_drawn()),
    }, Number(Engine.physics_ticks_per_second), Number(this.get_tree()?.get_node_count_in_group(PLAYTEST_GROUP)), Engine.time_scale);
  }

  private testMotion(body: CharacterBody2D, x: number, y: number, dx: number, dy: number) {
    this.motion.from = transform(x, y);
    this.motion.motion = new Vector2(dx, dy);
    const hit = PhysicsServer2D.body_test_motion(body.get_rid(), this.motion, this.contact);
    const travel = hit ? this.contact.get_travel() : this.motion.motion;
    return { x: x + travel.x, y: y + travel.y, hit, grounded: hit && this.contact.get_collision_normal().y < -0.5 };
  }

  private move(body: CharacterBody2D, previous: Pose, vx: number, vy: number, delta: number): Pose {
    const horizontal = this.testMotion(body, previous.x, previous.y, vx * delta, 0);
    const vertical = this.testMotion(body, horizontal.x, horizontal.y, 0, vy * delta);
    return { x: vertical.x, y: vertical.y, vx: horizontal.hit ? 0 : vx, vy: vertical.hit ? 0 : vy, grounded: vertical.grounded };
  }

  private sampleBody(): Pose {
    const { position, velocity } = this.body;
    return { x: position.x, y: position.y, vx: velocity.x, vy: velocity.y, grounded: this.body.is_on_floor() };
  }

  private rebuildBody({ x, y, vx, vy, grounded }: Readonly<Pose>) {
    this.body.position = new Vector2(x, y);
    this.body.velocity = new Vector2(vx, vy);
    // The template has a single fixed floor. Snapping rebuilds the solver contact;
    // a checkpoint is usable only if the body still has the exact recorded pose.
    if (grounded) this.body.apply_floor_snap();
    const restored = this.sampleBody();
    return restored.x === x && restored.y === y && restored.vx === vx && restored.vy === vy && restored.grounded === grounded;
  }

  private advance(step: number, input: PlaytestInput[], held: ReadonlySet<string>, delta: number) {
    if (input.some(edge => edge.action === 'restart' && edge.pressed)) {
      const initial = newRound();
      initial.jumpHeld = held.has('jump');
      this.body.position = new Vector2(initial.body.x, initial.body.y);
      this.body.velocity = new Vector2(0, 0);
      this.body.move_and_slide(); // Clear the previous floor contact at the spawn point.
      this.store.commit(initial, 'restart');
      return;
    }
    const previous = this.store.value;
    const next = { ...previous };
    let jump = false;
    for (const edge of input) {
      if (edge.action !== 'jump') continue;
      if (edge.pressed && !next.jumpHeld && previous.player.grounded) jump = true;
      next.jumpHeld = edge.pressed;
    }
    if (jump && ++next.jumps === 1) {
      next.dropActive = true;
      this.store.schedule('reward', step + 12);
    }
    // First jump replaces the named timer. A timer due before or on that jump belongs to an old round.
    if (previous.jumps > 0 && this.store.timerDue('reward')) next.score += 1 + this.store.random('reward') % 7;
    next.entered += this.store.external('checkpoint-entered').length;
    const direction = Number(held.has('right')) - Number(held.has('left'));
    const vx = direction > 0 && previous.player.grounded && !jump ? 360 : direction * 300;
    const vy = jump ? -342 : Math.min(720, previous.player.vy + 1080 * delta);
    next.player = this.move(this, previous.player, vx, vy, delta);
    if (next.dropActive) {
      this.body.velocity = new Vector2(0, Math.min(720, previous.body.vy + 980 * delta));
      this.body.move_and_slide();
      next.body = this.sampleBody();
    }
    this.area.transform = transform(next.body.x, next.body.y);
    next.zoneInside = !this.get_world_2d()!.direct_space_state!.intersect_shape(this.area, 1).is_empty();
    if (next.zoneInside && !previous.zoneInside) this.store.enqueue('checkpoint-entered', 1, 'native');
    next.reachedTarget ||= next.player.y < 160;
    const { body, ...gameplay } = next;
    if (body !== previous.body) this.bodyScope.writeback(body, { expectedTarget: previous.body });
    this.store.update(draft => { Object.assign(draft, gameplay); });
  }

  private present({ player, body, score }: Readonly<JumpState>) {
    this.position = new Vector2(player.x, player.y);
    this.body.position = new Vector2(body.x, body.y);
    if (score > 0 && !this.reward) {
      this.reward = new Label();
      this.reward.position = new Vector2(24, 72);
      this.get_parent()!.add_child(this.reward);
    } else if (!score && this.reward) {
      this.reward.get_parent()!.remove_child(this.reward);
      this.reward.queue_free();
      this.reward = undefined;
    }
    if (this.reward) this.reward.text = 'Score ' + score;
  }
}
