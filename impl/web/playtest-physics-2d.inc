// Compiled inside GodotPhysics2D only in builds with the controlled playtest hook.
#include "modules/godot_physics_2d/godot_body_pair_2d.h"
#include "core/io/json.h"
#if __has_include("core/object/callable_mp.h")
#include "core/object/callable_mp.h"
#else
#include "core/object/callable_method_pointer.h"
#endif

struct GodotPlaytestPhysics2D {
#ifndef PS2DE
	// Godot 4.8 defines PS2DE for enums previously declared on PhysicsServer2D.
	using PS2DE = PhysicsServer2D;
#endif

	static constexpr int MAX_BODIES = 64;
	static constexpr int MAX_PAIRS = 96;
	static constexpr int MAX_SNAPSHOT = 16 * 1024;

	static Array row(std::initializer_list<Variant> p_values) {
		Array values;
		for (const Variant &value : p_values) {
			values.push_back(value);
		}
		return values;
	}

	static void append(Array &r_values, Vector2 p_value) {
		r_values.push_back(p_value.x);
		r_values.push_back(p_value.y);
	}

	static void append(Array &r_values, const Transform2D &p_value) {
		for (int column = 0; column < 3; ++column) {
			append(r_values, p_value[column]);
		}
	}

	static bool numbers(const Array &p_values, int p_count) {
		if (p_values.size() != p_count) {
			return false;
		}
		for (const Variant &value : p_values) {
			if ((value.get_type() != Variant::INT && value.get_type() != Variant::FLOAT) ||
					!Math::is_finite(real_t(double(value)))) {
				return false;
			}
		}
		return true;
	}

	static int index(const Variant &p_value, int p_limit) {
		if (p_value.get_type() != Variant::INT && p_value.get_type() != Variant::FLOAT) {
			return -1;
		}
		const double value = p_value;
		return value >= 0 && value < p_limit && value == int(value) ? int(value) : -1;
	}

	static Vector2 vector(const Array &p_values, int p_offset) {
		return Vector2(p_values[p_offset], p_values[p_offset + 1]);
	}

	static Transform2D transform(const Array &p_values, int p_offset) {
		return Transform2D(vector(p_values, p_offset), vector(p_values, p_offset + 2), vector(p_values, p_offset + 4));
	}

	static Array save_body(const GodotBody2D &p_body) {
		Array values = row({ int(p_body.get_mode()), int(p_body.is_active()), p_body.still_time });
		append(values, p_body.get_transform());
		append(values, p_body.get_linear_velocity());
		values.push_back(p_body.get_angular_velocity());
		append(values, p_body.prev_linear_velocity);
		values.push_back(p_body.prev_angular_velocity);
		append(values, p_body.applied_force);
		values.push_back(p_body.applied_torque);
		append(values, p_body.constant_force);
		values.push_back(p_body.constant_torque);
		append(values, p_body.new_transform);
		append(values, p_body.constant_linear_velocity);
		values.push_back(p_body.constant_angular_velocity);
		return values;
	}

	static void load_body(GodotBody2D &r_body, const Array &p_values) {
		const Transform2D pose = transform(p_values, 3);
		r_body._set_transform(pose);
		r_body._set_inv_transform(r_body.get_mode() <= PS2DE::BODY_MODE_KINEMATIC ? pose.affine_inverse() : pose.inverse());
		r_body._update_transform_dependent();
		r_body.linear_velocity = vector(p_values, 9);
		r_body.angular_velocity = p_values[11];
		r_body.still_time = p_values[2];
		r_body.prev_linear_velocity = vector(p_values, 12);
		r_body.prev_angular_velocity = p_values[14];
		r_body.applied_force = vector(p_values, 15);
		r_body.applied_torque = p_values[17];
		r_body.constant_force = vector(p_values, 18);
		r_body.constant_torque = p_values[20];
		r_body.new_transform = transform(p_values, 21);
		r_body.constant_linear_velocity = vector(p_values, 27);
		r_body.constant_angular_velocity = p_values[29];
		r_body.set_active(int(p_values[1]) != 0);
	}

	static Array save_joint(const GodotJoint2D &p_joint, int p_first, int p_second) {
		Array values = row({ int(p_joint.get_type()), p_first, p_second });
		switch (p_joint.get_type()) {
			case PS2DE::JOINT_TYPE_PIN: {
				const auto &joint = static_cast<const GodotPinJoint2D &>(p_joint);
				append(values, joint.anchor_A);
				append(values, joint.anchor_B);
				append(values, joint.P);
				values.push_back(joint.initial_angle);
				values.push_back(joint.j_acc);
			} break;
			case PS2DE::JOINT_TYPE_GROOVE: {
				const auto &joint = static_cast<const GodotGrooveJoint2D &>(p_joint);
				append(values, joint.A_groove_1);
				append(values, joint.A_groove_2);
				append(values, joint.A_groove_normal);
				append(values, joint.B_anchor);
				append(values, joint.jn_acc);
			} break;
			case PS2DE::JOINT_TYPE_DAMPED_SPRING: {
				const auto &joint = static_cast<const GodotDampedSpringJoint2D &>(p_joint);
				append(values, joint.anchor_A);
				append(values, joint.anchor_B);
			} break;
			default:
				return Array();
		}
		return values;
	}

	static void load_joint(GodotJoint2D &r_joint, const Array &p_values) {
		switch (r_joint.get_type()) {
			case PS2DE::JOINT_TYPE_PIN: {
				auto &joint = static_cast<GodotPinJoint2D &>(r_joint);
				joint.anchor_A = vector(p_values, 3);
				joint.anchor_B = vector(p_values, 5);
				joint.P = vector(p_values, 7);
				joint.initial_angle = p_values[9];
				joint.j_acc = p_values[10];
			} break;
			case PS2DE::JOINT_TYPE_GROOVE: {
				auto &joint = static_cast<GodotGrooveJoint2D &>(r_joint);
				joint.A_groove_1 = vector(p_values, 3);
				joint.A_groove_2 = vector(p_values, 5);
				joint.A_groove_normal = vector(p_values, 7);
				joint.B_anchor = vector(p_values, 9);
				joint.jn_acc = vector(p_values, 11);
			} break;
			case PS2DE::JOINT_TYPE_DAMPED_SPRING: {
				auto &joint = static_cast<GodotDampedSpringJoint2D &>(r_joint);
				joint.anchor_A = vector(p_values, 3);
				joint.anchor_B = vector(p_values, 5);
			} break;
			default:
				break;
		}
	}

	struct Scope {
		Vector<GodotBody2D *> bodies;
		Vector<GodotJoint2D *> joints;
		GodotSpace2D *space = nullptr;
	};

	static bool collect_pairs(const Scope &p_scope, Vector<GodotBodyPair2D *> &r_pairs) {
		for (GodotBody2D *body : p_scope.bodies) {
			for (const Pair<GodotConstraint2D *, int> &constraint : body->get_constraint_list()) {
				GodotBodyPair2D *pair = constraint.first->playtest_body_pair();
				if (!pair) {
					bool known_joint = false;
					for (GodotJoint2D *joint : p_scope.joints) {
						known_joint |= constraint.first == joint;
					}
					if (!known_joint) {
						return false;
					}
					continue;
				}
				const bool outside = p_scope.bodies.find(constraint.second == 0 ? pair->B : pair->A) < 0;
				if (outside && (pair->collided || pair->contact_count || pair->oneway_disabled)) {
					return false;
				}
				if (!outside && constraint.second == 0) {
					if (r_pairs.size() >= MAX_PAIRS) {
						return false;
					}
					r_pairs.push_back(pair);
				}
			}
		}
		return true;
	}

	static Array save_pair(const Scope &p_scope, const GodotBodyPair2D &p_pair) {
		const int a = p_scope.bodies.find(p_pair.A), b = p_scope.bodies.find(p_pair.B);
		const bool flip = a > b;
		Array values = row({ flip ? b : a, flip ? a : b, flip ? p_pair.shape_B : p_pair.shape_A,
			flip ? p_pair.shape_A : p_pair.shape_B, int(p_pair.collided), int(p_pair.oneway_disabled) });
		append(values, flip ? -p_pair.sep_axis : p_pair.sep_axis);
		Array contacts;
		for (int i = 0; i < p_pair.contact_count; ++i) {
			const auto &c = p_pair.contacts[i];
			Array saved;
			append(saved, flip ? c.local_B : c.local_A);
			append(saved, flip ? c.local_A : c.local_B);
			append(saved, flip ? -c.normal : c.normal);
			for (real_t impulse : { c.acc_normal_impulse, c.acc_tangent_impulse, c.acc_bias_impulse, c.acc_bias_impulse_center_of_mass }) {
				saved.push_back(impulse);
			}
			saved.push_back(int(c.used));
			contacts.push_back(saved);
		}
		values.push_back(contacts);
		return values;
	}

	static bool pair_before(const Array &p_a, const Array &p_b) {
		for (int i = 0; i < 4; ++i) {
			if (int(p_a[i]) != int(p_b[i])) {
				return int(p_a[i]) < int(p_b[i]);
			}
		}
		return false;
	}

	static void load_pair(GodotBodyPair2D &p_pair, const Array &p_values, bool p_flipped) {
		p_pair.collided = int(p_values[4]) != 0;
		p_pair.oneway_disabled = int(p_values[5]) != 0;
		p_pair.sep_axis = p_flipped ? -vector(p_values, 6) : vector(p_values, 6);
		const Array contacts = p_values[8];
		p_pair.contact_count = contacts.size();
		for (int i = 0; i < contacts.size(); ++i) {
			const Array saved = contacts[i];
			auto &c = p_pair.contacts[i];
			c = {};
			c.local_A = vector(saved, p_flipped ? 2 : 0);
			c.local_B = vector(saved, p_flipped ? 0 : 2);
			c.normal = p_flipped ? -vector(saved, 4) : vector(saved, 4);
			c.acc_normal_impulse = saved[6];
			c.acc_tangent_impulse = saved[7];
			c.acc_bias_impulse = saved[8];
			c.acc_bias_impulse_center_of_mass = saved[9];
			c.used = int(saved[10]) != 0;
		}
	}

	static bool resolve_bodies(Scope &r_scope, const Array &p_bodies, RID_PtrOwner<GodotBody2D, true> &p_owner) {
		if (p_bodies.is_empty() || p_bodies.size() > MAX_BODIES) {
			return false;
		}
		for (const Variant &value : p_bodies) {
			GodotBody2D *body = value.get_type() == Variant::RID ? p_owner.get_or_null(value) : nullptr;
			if (!body || !body->get_space() || r_scope.bodies.has(body) || (r_scope.space && r_scope.space != body->get_space())) {
				return false;
			}
			r_scope.space = body->get_space();
			r_scope.bodies.push_back(body);
		}
		return !r_scope.space->is_locked();
	}

	static bool resolve_joints(Scope &r_scope, const Array &p_joints, RID_PtrOwner<GodotJoint2D, true> &p_owner) {
		if (p_joints.size() > MAX_BODIES) {
			return false;
		}
		for (const Variant &value : p_joints) {
			GodotJoint2D *joint = value.get_type() == Variant::RID ? p_owner.get_or_null(value) : nullptr;
			if (!joint || r_scope.joints.has(joint) || joint->get_type() == PS2DE::JOINT_TYPE_MAX) {
				return false;
			}
			for (int i = 0; i < joint->get_body_count(); ++i) {
				if (!r_scope.bodies.has(joint->get_body_ptr()[i])) {
					return false;
				}
			}
			r_scope.joints.push_back(joint);
		}
		return true;
	}
};

String GodotPhysicsServer2D::playtest_capture_solver(const Array &p_bodies, const Array &p_joints) {
	using State = GodotPlaytestPhysics2D;
	State::Scope scope;
	Vector<GodotBodyPair2D *> pairs;
	if (flushing_queries || !State::resolve_bodies(scope, p_bodies, body_owner) ||
			!State::resolve_joints(scope, p_joints, joint_owner) || !State::collect_pairs(scope, pairs)) {
		return String();
	}
	Array bodies, joints, contacts;
	for (const GodotBody2D *body : scope.bodies) {
		bodies.push_back(State::save_body(*body));
	}
	for (const GodotJoint2D *joint : scope.joints) {
		const auto references = joint->get_body_ptr();
		joints.push_back(State::save_joint(*joint, scope.bodies.find(references[0]),
				joint->get_body_count() == 2 ? scope.bodies.find(references[1]) : -1));
	}
	// Stable body/shape keys keep pairs independent of RID allocation and traversal order.
	for (const GodotBodyPair2D *pair : pairs) {
		Array saved = State::save_pair(scope, *pair);
		if (int(saved[4]) || int(saved[5]) || !Array(saved[8]).is_empty()) {
			contacts.push_back(saved);
		}
	}
	contacts.sort_custom(callable_mp_static(State::pair_before));
	const String result = JSON::stringify(State::row({ 1, bodies, joints, contacts }), "", true, true);
	return result.length() <= State::MAX_SNAPSHOT ? result : String();
}

bool GodotPhysicsServer2D::playtest_restore_solver(const Array &p_bodies, const Array &p_joints, const String &p_snapshot) {
	using State = GodotPlaytestPhysics2D;
	State::Scope scope;
	if (flushing_queries || p_snapshot.is_empty() || p_snapshot.length() > State::MAX_SNAPSHOT ||
			!State::resolve_bodies(scope, p_bodies, body_owner) || !State::resolve_joints(scope, p_joints, joint_owner)) {
		return false;
	}
	const Variant decoded = JSON::parse_string(p_snapshot);
	if (decoded.get_type() != Variant::ARRAY) {
		return false;
	}
	const Array root = decoded;
	if (root.size() != 4 || State::index(root[0], 2) != 1 || root[1].get_type() != Variant::ARRAY ||
			root[2].get_type() != Variant::ARRAY || root[3].get_type() != Variant::ARRAY) {
		return false;
	}
	const Array bodies = root[1], joints = root[2], contacts = root[3];
	if (bodies.size() != scope.bodies.size() || joints.size() != scope.joints.size() || contacts.size() > State::MAX_PAIRS) {
		return false;
	}
	for (int i = 0; i < bodies.size(); ++i) {
		const Array values = bodies[i];
		if (!State::numbers(values, 30) || State::index(values[0], 4) != int(scope.bodies[i]->get_mode()) || State::index(values[1], 2) < 0) {
			return false;
		}
		for (int offset : { 3, 21 }) {
			const real_t determinant = State::transform(values, offset).determinant();
			if (!Math::is_finite(determinant) || Math::is_zero_approx(determinant)) {
				return false;
			}
		}
	}
	for (int i = 0; i < joints.size(); ++i) {
		const auto *joint = scope.joints[i];
		const auto references = joint->get_body_ptr();
		const int a = scope.bodies.find(references[0]), b = joint->get_body_count() == 2 ? scope.bodies.find(references[1]) : -1;
		const Array expected = State::save_joint(*joint, a, b), values = joints[i];
		if (expected.is_empty() || !State::numbers(values, expected.size()) || double(values[0]) != int(joint->get_type()) ||
				double(values[1]) != a || double(values[2]) != b) {
			return false;
		}
	}
	for (const Variant &value : contacts) {
		const Array pair = value;
		if (pair.size() != 9 || pair[8].get_type() != Variant::ARRAY) {
			return false;
		}
		const int a = State::index(pair[0], bodies.size()), b = State::index(pair[1], bodies.size());
		if (a < 0 || b <= a || State::index(pair[2], scope.bodies[a]->get_shape_count()) < 0 ||
				State::index(pair[3], scope.bodies[b]->get_shape_count()) < 0 || State::index(pair[4], 2) < 0 ||
				State::index(pair[5], 2) < 0 || !State::numbers(State::row({ pair[6], pair[7] }), 2)) {
			return false;
		}
		const Array cached = pair[8];
		if (cached.size() > 2) {
			return false;
		}
		for (const Variant &contact : cached) {
			const Array fields = contact;
			if (!State::numbers(fields, 11) || State::index(fields[10], 2) < 0) {
				return false;
			}
		}
	}
	for (int i = 0; i < bodies.size(); ++i) {
		State::load_body(*scope.bodies[i], bodies[i]);
	}
	_update_shapes();
	scope.space->update();
	Vector<GodotBodyPair2D *> pairs;
	if (!State::collect_pairs(scope, pairs)) {
		return false;
	}
	// Match every saved manifold before installing any constraint cache. The
	// enclosing Store restore reapplies the previous frame on topology failure.
	Vector<int> matched;
	matched.resize(pairs.size());
	matched.fill(-1);
	for (int i = 0; i < contacts.size(); ++i) {
		const Array saved = contacts[i];
		int target = -1;
		for (int j = 0; j < pairs.size(); ++j) {
			const Array key = State::save_pair(scope, *pairs[j]);
			if (int(saved[0]) == int(key[0]) && int(saved[1]) == int(key[1]) &&
					int(saved[2]) == int(key[2]) && int(saved[3]) == int(key[3])) {
				target = j;
				break;
			}
		}
		if (target < 0 || matched[target] >= 0) {
			return false;
		}
		matched.write[target] = i;
	}
	for (int i = 0; i < pairs.size(); ++i) {
		if (matched[i] >= 0) {
			const bool flip = scope.bodies.find(pairs[i]->get_body_ptr()[0]) > scope.bodies.find(pairs[i]->get_body_ptr()[1]);
			State::load_pair(*pairs[i], contacts[matched[i]], flip);
		} else {
			const Array key = State::save_pair(scope, *pairs[i]);
			State::load_pair(*pairs[i], State::row({ key[0], key[1], key[2], key[3], 0, 0, 0, 0, Array() }), false);
		}
	}
	for (int i = 0; i < joints.size(); ++i) {
		State::load_joint(*scope.joints[i], joints[i]);
	}
	return true;
}
