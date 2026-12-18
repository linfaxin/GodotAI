#pragma once

#include "jsb_engine_version_comparison.h"

#if GODOT_4_8_OR_NEWER
#include "modules/tilemap/tile_map_layer.h"
using JSBAnimationNames = LocalVector<StringName>;
#else
#include "scene/2d/tile_map_layer.h"
using JSBAnimationNames = List<StringName>;
#endif

#ifndef PHYSICS_2D_DISABLED
#if GODOT_4_8_OR_NEWER
#include "servers/physics_2d/physics_server_2d_types.h"
namespace JSBPhysics2D = PhysicsServer2DTypes;
#else
class PhysicsDirectSpaceState2D;
using JSBPhysics2D = PhysicsDirectSpaceState2D;
#endif
#endif

#if !defined(PHYSICS_3D_DISABLED) && !defined(_3D_DISABLED)
#if GODOT_4_8_OR_NEWER
#include "servers/physics_3d/physics_server_3d_types.h"
namespace JSBPhysics3D = PhysicsServer3DTypes;
#else
class PhysicsDirectSpaceState3D;
using JSBPhysics3D = PhysicsDirectSpaceState3D;
#endif
#endif
