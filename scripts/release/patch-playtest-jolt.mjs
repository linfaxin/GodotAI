/** Checked Jolt state-recorder bindings for Full Web debug playtest builds. */
export const PLAYTEST_JOLT_PATCH = 'godotjs-playtest-jolt-v1';

const bodyState = '\tvirtual PhysicsDirectBodyState3D *body_get_direct_state(RID p_body) = 0;';
const bindMethods = 'void PhysicsServer3D::_bind_methods() {';
const jointAPI = '\t/* JOINT API */';
const step = '\tvirtual void step(real_t p_step) override;';
const includes = '#include "spaces/jolt_space_3d.h"';
const changes = {
  'servers/physics_3d/physics_server_3d.h': [bodyState, `${bodyState}

	virtual String playtest_capture_jolt(RID p_space) { return String(); }
	virtual bool playtest_restore_jolt(RID p_space, const String &p_snapshot) { return false; }`],
  'servers/physics_3d/physics_server_3d.cpp': [bindMethods, `${bindMethods}
	ClassDB::bind_method(D_METHOD("playtest_capture_jolt", "space"), &PhysicsServer3D::playtest_capture_jolt);
	ClassDB::bind_method(D_METHOD("playtest_restore_jolt", "space", "snapshot"), &PhysicsServer3D::playtest_restore_jolt);
`],
  'servers/physics_3d/physics_server_3d_wrap_mt.h': [jointAPI, `	String playtest_capture_jolt(RID p_space) override {
		return !create_thread && Thread::is_main_thread() ? physics_server_3d->playtest_capture_jolt(p_space) : String();
	}

	bool playtest_restore_jolt(RID p_space, const String &p_snapshot) override {
		return !create_thread && Thread::is_main_thread() && physics_server_3d->playtest_restore_jolt(p_space, p_snapshot);
	}

${jointAPI}`],
  'modules/jolt_physics/jolt_physics_server_3d.h': [step, `	String playtest_capture_jolt(RID p_space) override;
	bool playtest_restore_jolt(RID p_space, const String &p_snapshot) override;

${step}`],
  'modules/jolt_physics/jolt_physics_server_3d.cpp': [includes, `${includes}
#include "modules/GodotJS/impl/web/playtest-jolt.inc"`],
};

export const PLAYTEST_JOLT_PATHS = Object.keys(changes);
export function patchPlaytestJolt(path, source, enabled) {
  const [before, after] = changes[path];
  if (!enabled) return source.replace(after, before);
  if (source.includes(after)) return source;
  if (source.split(before).length !== 2) throw Error('E_PLAYTEST_JOLT_PATCH: ' + path + ' ' + before);
  return source.replace(before, after);
}
