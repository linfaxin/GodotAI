/** GodotPhysics2D checkpoint hooks for the controlled, threadless Web runtime. */
export const PLAYTEST_PHYSICS_2D_PATCH = 'godotjs-playtest-physics-2d-v1';

const declarations = `
	virtual String playtest_capture_solver(const Array &p_bodies, const Array &p_joints) { return String(); }
	virtual bool playtest_restore_solver(const Array &p_bodies, const Array &p_joints, const String &p_snapshot) { return false; }
`;
const overrides = declarations.replaceAll('virtual ', '').replace(' { return String(); }', ' override;').replace(' { return false; }', ' override;');
const friend = name => [`class ${name} {`, `class ${name} {\n\tfriend struct GodotPlaytestPhysics2D;`];
const changes = {
  'servers/physics_2d/physics_server_2d.h': [
    ['\tvirtual PhysicsDirectBodyState2D *body_get_direct_state(RID p_body) = 0;', '\tvirtual PhysicsDirectBodyState2D *body_get_direct_state(RID p_body) = 0;\n' + declarations],
  ],
  'servers/physics_2d/physics_server_2d.cpp': [
    ['void PhysicsServer2D::_bind_methods() {', `void PhysicsServer2D::_bind_methods() {
	ClassDB::bind_method(D_METHOD("playtest_capture_solver", "bodies", "joints"), &PhysicsServer2D::playtest_capture_solver);
	ClassDB::bind_method(D_METHOD("playtest_restore_solver", "bodies", "joints", "snapshot"), &PhysicsServer2D::playtest_restore_solver);
`],
  ],
  'servers/physics_2d/physics_server_2d_wrap_mt.h': [
    ['\t/* JOINT API */', `	String playtest_capture_solver(const Array &p_bodies, const Array &p_joints) override {
		return !create_thread && Thread::is_main_thread() ? physics_server_2d->playtest_capture_solver(p_bodies, p_joints) : String();
	}

	bool playtest_restore_solver(const Array &p_bodies, const Array &p_joints, const String &p_snapshot) override {
		return !create_thread && Thread::is_main_thread() && physics_server_2d->playtest_restore_solver(p_bodies, p_joints, p_snapshot);
	}

	/* JOINT API */`],
  ],
  'modules/godot_physics_2d/godot_physics_server_2d.h': [
    ['\tvirtual void step(real_t p_step) override;', overrides + '\n\tvirtual void step(real_t p_step) override;'],
  ],
  'modules/godot_physics_2d/godot_physics_server_2d.cpp': [
    ['#include "godot_collision_solver_2d.h"', '#include "godot_collision_solver_2d.h"\n#include "modules/GodotJS/impl/web/playtest-physics-2d.inc"'],
  ],
  'modules/godot_physics_2d/godot_body_2d.h': [
    friend('GodotBody2D : public GodotCollisionObject2D'),
  ],
  'modules/godot_physics_2d/godot_joints_2d.h': [
    ...['GodotPinJoint2D', 'GodotGrooveJoint2D', 'GodotDampedSpringJoint2D'].map(name => friend(name + ' : public GodotJoint2D')),
  ],
  'modules/godot_physics_2d/godot_constraint_2d.h': [
    ['class GodotConstraint2D {', 'class GodotBodyPair2D;\n\nclass GodotConstraint2D {'],
    ['\tvirtual bool setup(real_t p_step) = 0;', '\tvirtual GodotBodyPair2D *playtest_body_pair() { return nullptr; }\n\n\tvirtual bool setup(real_t p_step) = 0;'],
  ],
  'modules/godot_physics_2d/godot_body_pair_2d.h': [
    friend('GodotBodyPair2D : public GodotConstraint2D'),
    ['\tvirtual bool setup(real_t p_step) override;', '\tGodotBodyPair2D *playtest_body_pair() override { return this; }\n\n\tvirtual bool setup(real_t p_step) override;'],
  ],
};

export const PLAYTEST_PHYSICS_2D_PATHS = Object.keys(changes);
export function patchPlaytestPhysics2D(path, source, enabled) {
  for (const [before, after] of enabled ? changes[path] : [...changes[path]].reverse()) {
    if (!enabled) source = source.replace(after, before);
    else if (!source.includes(after)) {
      if (source.split(before).length !== 2) throw Error('E_PLAYTEST_PHYSICS_2D_PATCH: ' + path + ' ' + before);
      source = source.replace(before, after);
    }
  }
  return source;
}
