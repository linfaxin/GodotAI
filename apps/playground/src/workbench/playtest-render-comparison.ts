import { playtestJSON } from '@godot-js/engine/playtest/game';
import type { GameProbeResult } from '@godot-js/engine/browser/dedicated/worker-runner';

type Probe = Extract<GameProbeResult, { ok: true }>['result'];
type SceneSample = Pick<Probe, 'run' | 'releaseId' | 'tree' | 'properties'> & {
  viewport: { width: number; height: number; dpr: number };
};

/** Compare the observed scene, independently of transient node instance IDs. */
export function comparePlaytestRender(before: SceneSample, after: SceneSample, firstDraw = false) {
  if (!before.releaseId || !before.run.buildKey || !before.run.runId || !after.run.runId
    || before.releaseId !== after.releaseId || before.run.buildKey !== after.run.buildKey || before.run.runId === after.run.runId)
    return { status: 'unavailable' as const, reason: 'run-identity' as const };
  if (before.viewport.width !== after.viewport.width || before.viewport.height !== after.viewport.height
    || before.viewport.dpr !== after.viewport.dpr)
    return { status: 'unavailable' as const, reason: 'viewport' as const };
  const scene = (tree: Extract<SceneSample['tree'], { status: 'sampled' }>) => {
    const siblingCount = new Map<string | null, number>();
    return new Map(tree.nodes.map(({ path, name, type, parentPath }) => {
      const sibling = siblingCount.get(parentPath) ?? 0;
      siblingCount.set(parentPath, sibling + 1);
      return [path, { name, type, parentPath, sibling }];
    }));
  };
  const properties = (sample: SceneSample) => new Map(sample.properties.map(property => [property.path + ':' + property.property, property]));
  const differences: { kind: 'node' | 'property'; path: string }[] = [];
  let differenceCount = 0;
  function recordDifference(kind: 'node' | 'property', path: string) {
    differenceCount++;
    if (differences.length < 32) differences.push({ kind, path });
  }
  const beforeTree = before.tree, afterTree = after.tree;
  const completeTree = beforeTree.status === 'sampled' && afterTree.status === 'sampled' && !beforeTree.truncated && !afterTree.truncated;
  if (firstDraw && !completeTree) return { status: 'unavailable' as const, reason: 'tree-coverage' as const };
  const beforeNodes = completeTree ? scene(beforeTree) : undefined;
  if (completeTree && beforeNodes) {
    const afterNodes = scene(afterTree);
    for (const path of new Set([...beforeNodes.keys(), ...afterNodes.keys()])) {
      if (playtestJSON(beforeNodes.get(path) ?? null) !== playtestJSON(afterNodes.get(path) ?? null))
        recordDifference('node', path);
    }
  }
  const beforeProperties = properties(before), afterProperties = properties(after);
  let missingProperty = false;
  for (const path of new Set([...beforeProperties.keys(), ...afterProperties.keys()])) {
    const left = beforeProperties.get(path), right = afterProperties.get(path);
    if (left?.status !== 'value' || right?.status !== 'value') missingProperty = true;
    else if (playtestJSON(left.value) !== playtestJSON(right.value)) recordDifference('property', path);
  }
  if (differenceCount) return { status: 'mismatch' as const, differenceCount, differences };
  if (!beforeNodes) return { status: 'unavailable' as const, reason: 'tree-coverage' as const };
  if (missingProperty) return { status: 'unavailable' as const, reason: 'property-coverage' as const };
  if (firstDraw) {
    // ABI 1 cannot prove ancestor scale for local transforms. Only the
    // sampled node's ancestors matter, and visibility is independent of scale.
    for (const { path, property } of before.properties) {
      let node = beforeNodes.get(path);
      if (!node) return { status: 'unavailable' as const, reason: 'property-coverage' as const };
      if (property !== 'position' && property !== 'rotation') continue;
      while (node.parentPath !== null) {
        node = beforeNodes.get(node.parentPath);
        if (!node || (node.type !== 'Node' && node.type !== 'Window'))
          return { status: 'unavailable' as const, reason: 'parent-transform-coverage' as const };
      }
    }
  }
  return { status: 'match' as const, differenceCount, differences };
}
