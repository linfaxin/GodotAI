import { GArray, PhysicsServer2D, type Joint2D, type PhysicsBody2D } from 'godot';

export function supportsPhysicsCheckpoint2D() {
  return PhysicsServer2D.has_method('playtest_capture_solver') && PhysicsServer2D.has_method('playtest_restore_solver');
}

function handles(nodes: readonly (PhysicsBody2D | Joint2D)[]) {
  const result = new GArray();
  for (const node of nodes) result.push_back(node.get_rid());
  return result;
}

/** The scope uses the same scene paths and order each time, even when RIDs are different. */
export function capturePhysicsCheckpoint2D(bodies: readonly PhysicsBody2D[], joints: readonly Joint2D[]) {
  const value = PhysicsServer2D.call('playtest_capture_solver', handles(bodies), handles(joints));
  return typeof value === 'string' && value ? value : undefined;
}

export function restorePhysicsCheckpoint2D(bodies: readonly PhysicsBody2D[], joints: readonly Joint2D[], snapshot: string) {
  return PhysicsServer2D.call('playtest_restore_solver', handles(bodies), handles(joints), snapshot) === true;
}
