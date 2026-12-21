import { readGameProbeQuery, readGameProbeSequence, readGameProbeWireResult } from '../packages/engine/dist/browser/dedicated/worker-game-probe.js';
import { playtestJSON } from '../packages/engine/dist/playtest/game.js';

// Use the same limits and sample parser as the worker, including the combined
// size of a hit + tree + properties request. Hit tests are state-only.
export function sceneQuery(render, point) {
  if (!render?.tree || Object.keys(render).some(key => key !== 'tree' && key !== 'props')) return;
  return readGameProbeQuery({ ...render, ...(point && { hit: point }), screenshot: false });
}

const comparable = probe => ['visible', 'position', 'rotation'].includes(probe?.property);
export function stepSceneQuery(contract, props = contract.probes?.filter(comparable) ?? []) {
  const query = readGameProbeQuery({ tree: { depth: 4 }, props, screenshot: true, maxDimension: 16 });
  if (!query || !query.props.every(comparable))
    throw Error('Expected up to 16 unique render probes with path and property (visible, position or rotation)');
  return query;
}

// The native Web hit uses viewport.position + Vector2(x,y) * viewport.size.
// Its receipt omits the origin. Accept only points consistent with zero origin
// at Vector2 precision, without interpreting CSS size or DPR as root geometry.
export function matchesRootPoint(normalized, hit) {
  return ['x', 'y'].every(axis => {
    const size = hit.viewport[axis], actual = hit.point[axis];
    const expected = Math.fround(Math.fround(normalized[axis]) * Math.fround(size));
    return actual >= 0 && actual < size && expected < size
      && Math.abs(actual - expected) <= 8 * Number.EPSILON * Math.abs(expected);
  });
}

export function verifiedScene(query, raw, { step, run, header }, hit) {
  if (query.screenshot && Array.isArray(raw?.image?.bytes))
    raw = { ...raw, image: { ...raw.image, bytes: Uint8Array.from(raw.image.bytes).buffer } };
  const parsed = readGameProbeWireResult(query, { ok: true, result: raw });
  const viewport = parsed?.ok && (parsed.result.mode === 'rendered' ? parsed.result.image.geometry : parsed.result.viewport);
  if (!viewport || raw.step !== step ||
      parsed.result.tree.status === 'sampled' && parsed.result.tree.nodes[0]?.path !== (query.tree.path ?? '/root'))
    throw Error('Missing or mismatched scene result');
  if (!run?.runId || !raw.run?.buildKey || raw.run.buildKey !== header.buildKey || raw.releaseId !== header.releaseId
      || ['runId', 'workerId', 'runConfigurationHash'].some(key => !run[key] || raw.run[key] !== run[key])
      || !readGameProbeSequence(raw.requestId, run.runId))
    throw Error('Scene run identity differs');
  const { hit: observed, ...scene } = parsed.result;
  if (query.hit && (!observed || playtestJSON(observed) !== playtestJSON(hit) || !matchesRootPoint(query.hit, observed)))
    throw Error('Hit point does not match the requested root viewport position');
  return { ...scene, viewport, step, run: raw.run, releaseId: raw.releaseId, requestId: raw.requestId };
}
