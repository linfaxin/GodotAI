// Included by the threadless Web build of JoltPhysicsServer3D.
#include "core/core_bind.h"
#include "core/io/json.h"
#include "Jolt/Physics/Body/BodyPair.h"
#include "Jolt/Physics/Collision/Shape/CompoundShape.h"
#include "Jolt/Physics/Collision/Shape/DecoratedShape.h"
#include "Jolt/Physics/Collision/Shape/SubShapeIDPair.h"
#include "Jolt/Physics/Constraints/TwoBodyConstraint.h"
#include "Jolt/Physics/StateRecorder.h"

namespace {
constexpr int MAX_STATE_BYTES = 12 * 1024;
constexpr int MAX_BODIES = 64;
constexpr int MAX_JOINTS = 64;
constexpr int MAX_CONTACTS = 256;
constexpr char FORMAT[] = "jolt-v1:";

class PlaytestJoltStream final : public JPH::StateRecorder {
	PackedByteArray data;
	int cursor = 0;
	bool failed = false;

public:
	PlaytestJoltStream() = default;
	explicit PlaytestJoltStream(const PackedByteArray &p_data) : data(p_data) {}

	void WriteBytes(const void *p_source, size_t p_bytes) override {
		if (failed || p_bytes > size_t(MAX_STATE_BYTES - data.size())) {
			failed = true;
			return;
		}
		const int offset = data.size();
		data.resize(offset + int(p_bytes));
		memcpy(data.ptrw() + offset, p_source, p_bytes);
	}

	void ReadBytes(void *r_target, size_t p_bytes) override {
		if (failed || p_bytes > size_t(data.size() - cursor)) {
			failed = true;
			memset(r_target, 0, p_bytes);
			return;
		}
		memcpy(r_target, data.ptr() + cursor, p_bytes);
		cursor += int(p_bytes);
	}

	bool IsEOF() const override { return failed; }
	bool IsFailed() const override { return failed; }
	bool consumed() const { return !failed && cursor == data.size(); }
	const PackedByteArray &bytes() const { return data; }
};

struct PlaytestJoltTopology {
	Vector<const JPH::Body *> bodies;
	JPH::Constraints joints;
	String fingerprint;

	const JPH::Body *find(JPH::BodyID p_id) const {
		for (const JPH::Body *body : bodies) {
			if (body->GetID() == p_id) {
				return body;
			}
		}
		return nullptr;
	}
};

Array vector_key(JPH::Vec3Arg p_vector) {
	Array key;
	key.push_back(p_vector.GetX());
	key.push_back(p_vector.GetY());
	key.push_back(p_vector.GetZ());
	return key;
}

Array anchor_key(const JPH::Mat44 &p_matrix) {
	Array key;
	for (int i = 0; i < 4; ++i) {
		const auto column = p_matrix.GetColumn4(i);
		key.push_back(vector_key(JPH::Vec3(column.GetX(), column.GetY(), column.GetZ())));
	}
	return key;
}

bool supported_joint(const JPH::Constraint &p_joint) {
	if (p_joint.GetType() != JPH::EConstraintType::TwoBodyConstraint) {
		return false;
	}
	switch (p_joint.GetSubType()) {
		case JPH::EConstraintSubType::Point:
		case JPH::EConstraintSubType::Fixed:
		case JPH::EConstraintSubType::Hinge:
		case JPH::EConstraintSubType::Slider:
		case JPH::EConstraintSubType::SwingTwist:
		case JPH::EConstraintSubType::SixDOF:
			return true;
		default:
			return false;
	}
}

bool read_topology(JoltSpace3D &p_space, PlaytestJoltTopology &r_topology) {
	JPH::PhysicsSystem &system = p_space.get_physics_system();
	if (!p_space.is_active() || p_space.is_stepping() || system.GetNumBodies() > MAX_BODIES) {
		return false;
	}
	// A fresh playtest is paused before its first dynamic step. Install the
	// scene's queued broad-phase bodies without advancing the simulation.
	p_space.flush_pending_objects();
	JPH::BodyIDVector ids;
	system.GetBodies(ids);
	// BodyManager writes its body array in index order, independently of sequence numbers.
	std::sort(ids.begin(), ids.end(), [](JPH::BodyID a, JPH::BodyID b) { return a.GetIndex() < b.GetIndex(); });
	Array body_keys;
	for (JPH::BodyID id : ids) {
		const JPH::Body *body = p_space.try_get_jolt_body(id);
		if (!body || !body->IsInBroadPhase() || !body->IsRigidBody() ||
				(!p_space.try_get_body(id) && body != p_space.get_default_area()->get_jolt_body())) {
			return false;
		}
		const auto *motion = body->GetMotionPropertiesUnchecked();
		const auto *shape = body->GetShape();
		Array key;
		key.push_back(int64_t(id.GetIndexAndSequenceNumber()));
		key.push_back(int(body->GetMotionType()));
		key.push_back(int(body->GetObjectLayer()));
		key.push_back(int(shape->GetSubType()));
		key.push_back(int(shape->GetSubShapeIDBitsRecursive()));
		key.push_back(vector_key(shape->GetLocalBounds().mMin));
		key.push_back(vector_key(shape->GetLocalBounds().mMax));
		key.push_back(vector_key(shape->GetCenterOfMass()));
		key.push_back(motion ? int(motion->GetMotionQuality()) : -1);
		body_keys.push_back(key);
		r_topology.bodies.push_back(body);
	}
	if (r_topology.bodies.is_empty()) {
		return false;
	}
	r_topology.joints = system.GetConstraints();
	if (r_topology.joints.size() > MAX_JOINTS) {
		return false;
	}
	Array joint_keys;
	for (const JPH::Constraint *constraint : r_topology.joints) {
		if (!supported_joint(*constraint)) {
			return false;
		}
		const auto &joint = static_cast<const JPH::TwoBodyConstraint &>(*constraint);
		Array key;
		key.push_back(int(joint.GetSubType()));
		key.push_back(int64_t(joint.GetBody1()->GetID().GetIndexAndSequenceNumber()));
		key.push_back(int64_t(joint.GetBody2()->GetID().GetIndexAndSequenceNumber()));
		key.push_back(anchor_key(joint.GetConstraintToBody1Matrix()));
		key.push_back(anchor_key(joint.GetConstraintToBody2Matrix()));
		joint_keys.push_back(key);
	}
	Array topology;
	topology.push_back(body_keys);
	topology.push_back(joint_keys);
	r_topology.fingerprint = JSON::stringify(topology, "", true, true).sha256_text();
	return true;
}

template <typename T>
bool scalars(PlaytestJoltStream &p_stream, int p_count) {
	for (int i = 0; i < p_count; ++i) {
		T value = 0;
		p_stream.Read(value);
		if (p_stream.IsFailed() || !Math::is_finite(value) || Math::abs(value) > T(1.0e12)) {
			return false;
		}
	}
	return true;
}

bool flag(PlaytestJoltStream &p_stream, bool p_can_set = true) {
	JPH::uint8 value = 0;
	p_stream.Read(value);
	return !p_stream.IsFailed() && value <= (p_can_set ? 1 : 0);
}

bool rotation(PlaytestJoltStream &p_stream) {
	JPH::Quat value;
	p_stream.Read(value);
	return !p_stream.IsFailed() && value.IsNormalized();
}

bool check_body(PlaytestJoltStream &p_stream, const JPH::Body &p_body) {
	JPH::BodyID id;
	p_stream.Read(id);
	const auto *motion = p_body.GetMotionPropertiesUnchecked();
	if (id != p_body.GetID() || !flag(p_stream, motion && !p_body.IsStatic()) || !scalars<JPH::Real>(p_stream, 3) || !rotation(p_stream)) {
		return false;
	}
	if (!motion) {
		return true;
	}
	// MotionProperties writes four vectors, three sleep test spheres, the timer and a bool.
	if (!scalars<float>(p_stream, 12)) {
		return false;
	}
#ifdef JPH_DOUBLE_PRECISION
	if (!scalars<double>(p_stream, 3)) {
		return false;
	}
#endif
	return scalars<float>(p_stream, 13) && flag(p_stream);
}

bool check_subshape(const JPH::Shape *p_shape, JPH::SubShapeID p_id) {
	for (int depth = 0; depth < 16; ++depth) {
		if (p_shape->GetSubShapeIDBitsRecursive() == 0) {
			return p_id.IsEmpty();
		}
		if (p_shape->GetType() == JPH::EShapeType::Decorated) {
			p_shape = static_cast<const JPH::DecoratedShape *>(p_shape)->GetInnerShape();
		} else if (p_shape->GetType() == JPH::EShapeType::Compound) {
			const auto *compound = static_cast<const JPH::CompoundShape *>(p_shape);
			if (!compound->IsSubShapeIDValid(p_id)) {
				return false;
			}
			JPH::SubShapeID remaining;
			p_shape = compound->GetSubShape(compound->GetSubShapeIndexFromID(p_id, remaining)).mShape;
			p_id = remaining;
		} else {
			return false;
		}
	}
	return false;
}

bool check_manifold(const PlaytestJoltTopology &p_topology, const JPH::SubShapeIDPair &p_key) {
	const JPH::Body *a = p_topology.find(p_key.GetBody1ID());
	const JPH::Body *b = p_topology.find(p_key.GetBody2ID());
	return a && b && a != b && !a->IsSensor() && !b->IsSensor() && (!a->IsStatic() || !b->IsStatic()) &&
			check_subshape(a->GetShape(), p_key.GetSubShapeID1()) && check_subshape(b->GetShape(), p_key.GetSubShapeID2());
}

bool check_contacts(PlaytestJoltStream &p_stream, const PlaytestJoltTopology &p_topology, bool *r_has_contact = nullptr) {
	JPH::uint32 count = 0;
	p_stream.Read(count);
	if (p_stream.IsFailed() || count > MAX_CONTACTS) {
		return false;
	}
	Vector<JPH::SubShapeIDPair> keys;
	JPH::BodyPair previous;
	for (JPH::uint32 i = 0; i < count; ++i) {
		JPH::BodyPair pair;
		p_stream.Read(pair);
		if ((i && !(previous < pair)) || !p_topology.find(pair.mBodyA) || !p_topology.find(pair.mBodyB) ||
				pair.mBodyA == pair.mBodyB || !scalars<float>(p_stream, 6)) {
			return false;
		}
		previous = pair;
		JPH::uint32 manifolds = 0;
		p_stream.Read(manifolds);
		if (p_stream.IsFailed() || manifolds > JPH::uint32(MAX_CONTACTS - keys.size())) {
			return false;
		}
		for (JPH::uint32 j = 0; j < manifolds; ++j) {
			JPH::SubShapeIDPair key;
			JPH::uint16 points = 0;
			p_stream.Read(key);
			p_stream.Read(points);
			if (p_stream.IsFailed() || key.GetBody1ID() != pair.mBodyA || key.GetBody2ID() != pair.mBodyB ||
					!check_manifold(p_topology, key) || keys.has(key) || points > 4 || !scalars<float>(p_stream, 3 + points * 9)) {
				return false;
			}
			keys.push_back(key);
			if (r_has_contact && points > 0) {
				*r_has_contact = true;
			}
		}
	}
	JPH::uint32 ccd = 0;
	p_stream.Read(ccd);
	if (p_stream.IsFailed() || ccd > JPH::uint32(MAX_CONTACTS - keys.size())) {
		return false;
	}
	for (JPH::uint32 i = 0; i < ccd; ++i) {
		JPH::SubShapeIDPair key;
		p_stream.Read(key);
		if (p_stream.IsFailed() || !check_manifold(p_topology, key) || keys.has(key)) {
			return false;
		}
		keys.push_back(key);
	}
	return true;
}

bool motors(PlaytestJoltStream &p_stream, int p_count) {
	for (int i = 0; i < p_count; ++i) {
		JPH::uint32 value = 0;
		p_stream.Read(value);
		if (p_stream.IsFailed() || value > 2) {
			return false;
		}
	}
	return true;
}

bool check_joint(PlaytestJoltStream &p_stream, const JPH::Constraint &p_joint) {
	if (!flag(p_stream)) {
		return false;
	}
	using Kind = JPH::EConstraintSubType;
	switch (p_joint.GetSubType()) {
		case Kind::Point:
			return scalars<float>(p_stream, 3);
		case Kind::Fixed:
			return scalars<float>(p_stream, 6);
		case Kind::Hinge:
		case Kind::Slider:
			return scalars<float>(p_stream, 7) && motors(p_stream, 1) && scalars<float>(p_stream, 2);
		case Kind::SwingTwist:
			return scalars<float>(p_stream, 9) && motors(p_stream, 2) && scalars<float>(p_stream, 3) && rotation(p_stream);
		case Kind::SixDOF:
			return scalars<float>(p_stream, 18) && motors(p_stream, 6) && scalars<float>(p_stream, 9) && rotation(p_stream);
		default:
			return false;
	}
}

// Archives are untrusted. The stock Jolt decoder assumes native input. Check
// every record and the current topology before calling it on a running scene.
bool validate(const PackedByteArray &p_bytes, const PlaytestJoltTopology &p_topology, bool *r_has_contact = nullptr) {
	if (p_bytes.is_empty() || p_bytes.size() > MAX_STATE_BYTES) {
		return false;
	}
	PlaytestJoltStream stream(p_bytes);
	JPH::uint8 mask = 0;
	float step = 0;
	stream.Read(mask);
	stream.Read(step);
	if (mask != JPH::uint8(JPH::EStateRecorderState::All) || !(step >= 0 && step <= 1) || !scalars<float>(stream, 3)) {
		return false;
	}
	JPH::uint32 bodies = 0;
	stream.Read(bodies);
	if (bodies != JPH::uint32(p_topology.bodies.size())) {
		return false;
	}
	for (const JPH::Body *body : p_topology.bodies) {
		if (!check_body(stream, *body)) {
			return false;
		}
	}
	if (!check_contacts(stream, p_topology, r_has_contact)) {
		return false;
	}
	JPH::uint32 joints = 0;
	stream.Read(joints);
	if (joints != p_topology.joints.size()) {
		return false;
	}
	for (JPH::uint32 i = 0; i < joints; ++i) {
		JPH::uint32 slot = 0;
		stream.Read(slot);
		if (slot != i || !check_joint(stream, *p_topology.joints[i])) {
			return false;
		}
	}
	return stream.consumed();
}
} // namespace

String JoltPhysicsServer3D::playtest_capture_jolt(RID p_space) {
	JoltSpace3D *space = space_owner.get_or_null(p_space);
	PlaytestJoltTopology topology;
	if (on_separate_thread || flushing_queries || !space || !read_topology(*space, topology)) {
		return String();
	}
	PlaytestJoltStream snapshot;
	space->get_physics_system().SaveState(snapshot);
	bool contact = false;
	if (snapshot.IsFailed() || !validate(snapshot.bytes(), topology, &contact)) {
		return String();
	}
	return String(FORMAT) + topology.fingerprint + (contact ? ":1:" : ":0:") + CoreBind::Marshalls::get_singleton()->raw_to_base64(snapshot.bytes());
}

bool JoltPhysicsServer3D::playtest_restore_jolt(RID p_space, const String &p_snapshot) {
	JoltSpace3D *space = space_owner.get_or_null(p_space);
	PlaytestJoltTopology topology;
	if (on_separate_thread || flushing_queries || !space || p_snapshot.length() > (MAX_STATE_BYTES / 3) * 4 + 80 ||
			!read_topology(*space, topology)) {
		return false;
	}
	const String prefix = String(FORMAT) + topology.fingerprint;
	if (!p_snapshot.begins_with(prefix + ":0:") && !p_snapshot.begins_with(prefix + ":1:")) {
		return false;
	}
	const String payload = p_snapshot.substr(prefix.length() + 3);
	const PackedByteArray snapshot = CoreBind::Marshalls::get_singleton()->base64_to_raw(payload);
	bool contact = false;
	if (!validate(snapshot, topology, &contact) || contact != p_snapshot.begins_with(prefix + ":1:") ||
			payload != CoreBind::Marshalls::get_singleton()->raw_to_base64(snapshot)) {
		return false;
	}
	JPH::PhysicsSystem &system = space->get_physics_system();
	PlaytestJoltStream previous;
	system.SaveState(previous);
	if (previous.IsFailed()) {
		return false;
	}
	PlaytestJoltStream input(snapshot);
	if (system.RestoreState(input) && input.consumed()) {
		return true;
	}
	PlaytestJoltStream rollback(previous.bytes());
	system.RestoreState(rollback);
	return false;
}
