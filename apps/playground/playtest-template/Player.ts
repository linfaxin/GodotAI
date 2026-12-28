import {
  Area2D, Callable, CharacterBody2D, Node, NodePath,
  PhysicsServer2D, RigidBody2D, Transform2D, Vector2,
} from 'godot';

export default class Player extends CharacterBody2D {
  private body!: RigidBody2D;
  private warm = 0;
  private warmY = -1;
  private disconnectZone?: () => void;

  _ready() {
    this.body = this.get_parent()!.get_node(new NodePath('FallingBody')) as RigidBody2D;
  }

  onZoneEntered(enter: () => void) {
    const zone = this.get_parent()!.get_node(new NodePath('Zone')) as Area2D;
    const callback = Callable.create((body: Node) => {
      if (body.get_instance_id() === this.body.get_instance_id()) enter();
    });
    zone.body_entered.connect(callback);
    this.disconnectZone = () => zone.body_entered.disconnect(callback);
  }

  _exit_tree() {
    this.disconnectZone?.();
    this.disconnectZone = undefined;
  }

  // Establish the same grounded pose before recording frame zero in every run.
  warmup() {
    this.movePlayer(0, 120);
    const y = this.position.y;
    this.warm = y === this.warmY && this.is_on_floor() ? this.warm + 1 : 0;
    this.warmY = y;
    return this.warm >= 4;
  }

  releaseBody() { this.body.freeze = false; }

  movePlayer(vx: number, vy: number) {
    this.velocity = new Vector2(vx, vy);
    this.move_and_slide();
  }

  observe() {
    const rid = this.body.get_rid();
    const transform = PhysicsServer2D.body_get_state(rid, PhysicsServer2D.BodyState.BODY_STATE_TRANSFORM) as Transform2D;
    const velocity = PhysicsServer2D.body_get_state(rid, PhysicsServer2D.BodyState.BODY_STATE_LINEAR_VELOCITY) as Vector2;
    return {
      player: { x: this.position.x, y: this.position.y, vx: this.velocity.x, vy: this.velocity.y, grounded: this.is_on_floor() },
      fallingBody: { x: transform.origin.x, y: transform.origin.y, vx: velocity.x, vy: velocity.y },
    };
  }
}
