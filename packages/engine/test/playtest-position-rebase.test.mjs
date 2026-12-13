import assert from 'node:assert/strict';
import test from 'node:test';
import { rebasePlaytestPosition as rebase } from '../dist/playtest/archive.js';

test('rebase requires the full retained intersection and never substitutes frames for an exact address', () => {
  const path = (revision, start, ids) => ({ archiveId: 'a', timeline: 'p', revision,
    frames: ids.map((frameId, i) => ({ frameId, step: start + i })) });
  const before = path('r1', 10, ['11', '15', '19']), after = path('r2', 11, ['15', '19', '23']);
  assert.deepEqual(rebase(before, after, 2, 'exact'), { archiveId: 'a', timeline: 'p', revision: 'r2',
    step: 12, index: 1, frameId: '19', clamped: false });
  assert.throws(() => rebase(before, after, 2));
  assert.throws(() => rebase(before, after, 0, 'exact'));
  assert.equal(rebase(before, after, 0, 'slider').frameId, '15');
  for (const bad of [{ ...after, archiveId: 'other' }, { ...after, timeline: 'fork' }, { ...after, revision: 'r1' },
    path('r2', 11, ['15', '20', '23']), path('r2', 11, ['15', '19', '11']), path('r2', 11, ['15', '', '23'])])
    assert.throws(() => rebase(before, bad, 2, 'slider'));
});
