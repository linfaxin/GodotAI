import { playtestJSON } from '@godot-js/engine/playtest/game';
import type { GameProbeResult } from '@godot-js/engine/browser/dedicated/worker-runner';

type Probe = Extract<GameProbeResult, { ok: true }>['result'];
type SceneSample = Pick<Probe, 'run' | 'releaseId' | 'tree' | 'properties'> & {
  viewport: { width: number; height: number; dpr: number };
};

/** Compare the observed scene, independently of transient node instance IDs. */
export function comparePlaytestRender(before: SceneSample, after: SceneSample) {
  if (before.releaseId !== after.releaseId || before.run.buildKey !== after.run.buildKey || before.run.runId === after.run.runId)
    return { status: 'unavailable' as const, reason: 'run-identity' as const };
  if (before.viewport.width !== after.viewport.width || before.viewport.height !== after.viewport.height
    || before.viewport.dpr !== after.viewport.dpr)
    return { status: 'unavailable' as const, reason: 'viewport' as const };
  if (before.tree.status !== 'sampled' || after.tree.status !== 'sampled' || before.tree.truncated || after.tree.truncated)
    return { status: 'unavailable' as const, reason: 'tree-coverage' as const };

  const scene = (tree: Extract<SceneSample['tree'], { status: 'sampled' }>) => {
    const siblingCount = new Map<string | null, number>();
    return new Map(tree.nodes.map(({ path, name, type, parentPath }) => {
      const sibling = siblingCount.get(parentPath) ?? 0;
      siblingCount.set(parentPath, sibling + 1);
      return [path, { name, type, parentPath, sibling }];
    }));
  };
  const properties = (sample: SceneSample) => new Map(sample.properties.map(property => [
    property.path + ':' + property.property, property.status === 'value' ? property.value : { unavailable: property.reason },
  ]));
  const differences: { kind: 'node' | 'property'; path: string }[] = [];
  let differenceCount = 0;
  function compare(kind: 'node' | 'property', left: ReadonlyMap<string, unknown>, right: ReadonlyMap<string, unknown>) {
    for (const path of new Set([...left.keys(), ...right.keys()])) {
      if (left.has(path) && right.has(path) && playtestJSON(left.get(path)) === playtestJSON(right.get(path))) continue;
      differenceCount++;
      if (differences.length < 32) differences.push({ kind, path });
    }
  }
  compare('node', scene(before.tree), scene(after.tree));
  compare('property', properties(before), properties(after));
  return { status: differenceCount ? 'mismatch' as const : 'match' as const, differenceCount, differences };
}
