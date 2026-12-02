import assert from 'node:assert/strict';
import test from 'node:test';
import { diffPlaytestFrames, queryPlaytestFrame } from '../../../scripts/playtest-frame.mjs';

const from = { timeline: 'original', step: 0 };
const to = { timeline: 'branch', step: 1 };
const archive = {
  header: { initial: { store: { 'a/b~c': { items: [null, 2] }, removed: true } } },
  paths: () => [{ id: 'original' }, { id: 'branch' }],
  frames(timeline, first, last) {
    assert.deepEqual([timeline, first, last], ['branch', 1, 1]);
    return [{ store: { 'a/b~c': { items: [null, { value: 3 }, 4] }, added: null } }];
  },
};

test('Store field queries distinguish null, missing values and escaped array paths', () => {
  const query = field => queryPlaytestFrame(archive, from.timeline, from.step, field);
  assert.deepEqual(query('/a~1b~0c/items/0'), {
    ok: true, ...from, field: '/a~1b~0c/items/0', found: true, value: null,
  });
  for (const field of ['/a~1b~0c/items/01', '/a~1b~0c/items/length', '/__proto__', '/missing'])
    assert.deepEqual(query(field), { ok: true, ...from, field, found: false });
  assert.throws(() => query('/bad~2'), /JSON Pointer/);
  assert.throws(() => queryPlaytestFrame(archive, 'unknown', 0, ''), /Unknown playtest path/);
});

test('Store diff identifies changed, added and deleted paths across timelines', () => {
  assert.deepEqual(diffPlaytestFrames(archive, from, to, '').changes, [
    { path: '/a~1b~0c/items/1', kind: 'changed', before: 2, after: { value: 3 } },
    { path: '/a~1b~0c/items/2', kind: 'added', after: 4 },
    { path: '/added', kind: 'added', after: null },
    { path: '/removed', kind: 'removed', before: true },
  ]);
  assert.deepEqual(diffPlaytestFrames(archive, from, to, '/a~1b~0c/items/0').changes, []);
  assert.deepEqual(diffPlaytestFrames(archive, from, to, '/removed').changes, [
    { path: '/removed', kind: 'removed', before: true },
  ]);
});
