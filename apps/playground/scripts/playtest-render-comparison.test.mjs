import assert from 'node:assert/strict';
import { test } from 'node:test';
import { comparePlaytestRender } from '../src/workbench/playtest-render-comparison.ts';

function evidence(runId) {
  return {
    releaseId: 'release', run: { runId, buildKey: 'build' },
    viewport: { width: 300, height: 200, dpr: 1 },
    tree: { status: 'sampled', truncated: false, nodes: [
      { path: '/root', name: 'root', type: 'Window', parentPath: null, instanceId: runId + ':1' },
      { path: '/root/Panel', name: 'Panel', type: 'Control', parentPath: '/root', instanceId: runId + ':2' },
    ] },
    properties: [{ path: '/root/Panel', property: 'position', status: 'value', value: { x: 10, y: 12 }, instanceId: runId + ':2' }],
  };
}

test('render comparison ignores remount IDs and detects structural and property differences', () => {
  const left = evidence('left'), right = evidence('right');
  assert.deepEqual(comparePlaytestRender(left, right), { status: 'match', differenceCount: 0, differences: [] });
  right.tree.nodes[1].type = 'Label';
  right.properties[0].value.x = 4;
  assert.deepEqual(comparePlaytestRender(left, right), { status: 'mismatch', differenceCount: 2, differences: [
    { kind: 'node', path: '/root/Panel' }, { kind: 'property', path: '/root/Panel:position' },
  ] });
});

test('comparison requires independent runs with matching viewport and complete sampled trees', () => {
  const left = evidence('left'), right = evidence('right');
  assert.deepEqual(comparePlaytestRender(left, left), { status: 'unavailable', reason: 'run-identity' });
  const incomplete = runId => ({ ...evidence(runId), buildKey: 'build', run: { runId } });
  assert.deepEqual(comparePlaytestRender(incomplete('left'), incomplete('right')), { status: 'unavailable', reason: 'run-identity' });
  right.viewport.dpr = 2;
  assert.deepEqual(comparePlaytestRender(left, right), { status: 'unavailable', reason: 'viewport' });
  right.viewport.dpr = 1;
  right.tree.truncated = true;
  assert.deepEqual(comparePlaytestRender(left, right), { status: 'unavailable', reason: 'tree-coverage' });
  right.tree.nodes.pop();
  right.properties[0].value.x = 4;
  assert.deepEqual(comparePlaytestRender(left, right), { status: 'mismatch', differenceCount: 1, differences: [
    { kind: 'property', path: '/root/Panel:position' },
  ] });
});

test('missing property evidence blocks a match but preserves observed differences', () => {
  const left = evidence('left'), right = evidence('right');
  const velocity = { path: '/root/Panel', property: 'linear_velocity', status: 'unavailable', reason: 'unsupported_property' };
  left.properties.push(velocity);
  right.properties.push(velocity);
  assert.deepEqual(comparePlaytestRender(left, right), { status: 'unavailable', reason: 'property-coverage' });
  right.properties.pop();
  assert.deepEqual(comparePlaytestRender(left, right), { status: 'unavailable', reason: 'property-coverage' });
  right.properties[0].value.x = 4;
  assert.deepEqual(comparePlaytestRender(left, right), { status: 'mismatch', differenceCount: 1, differences: [
    { kind: 'property', path: '/root/Panel:position' },
  ] });
});

test('first draw checks transforms only along the sampled local property path', () => {
  const left = evidence('left'), right = evidence('right');
  for (const sample of [left, right]) {
    sample.tree.nodes[1].type = 'Node2D';
    sample.tree.nodes.push({ path: '/root/Panel/Timer', name: 'Timer', type: 'Timer', parentPath: '/root/Panel', instanceId: '3' });
  }
  assert.equal(comparePlaytestRender(left, right, true).status, 'match');
  for (const sample of [left, right]) {
    sample.tree.nodes.push({ path: '/root/Panel/Icon', name: 'Icon', type: 'Sprite2D', parentPath: '/root/Panel', instanceId: '4' });
    sample.properties.push({ path: '/root/Panel/Icon', property: 'visible', status: 'value', value: true, instanceId: '4' });
  }
  assert.equal(comparePlaytestRender(left, right, true).status, 'match');
  right.properties[1].value = false;
  assert.equal(comparePlaytestRender(left, right, true).status, 'mismatch');
});

test('a local property below a transformable parent cannot prove equal first draws', () => {
  const left = evidence('left'), right = evidence('right');
  for (const sample of [left, right]) {
    sample.tree.nodes.push({ path: '/root/Panel/Child', name: 'Child', type: 'Node2D', parentPath: '/root/Panel', instanceId: '3' });
    sample.properties[0].path = '/root/Panel/Child';
    sample.properties[0].instanceId = '3';
  }
  assert.deepEqual(comparePlaytestRender(left, right, true), { status: 'unavailable', reason: 'parent-transform-coverage' });
});
