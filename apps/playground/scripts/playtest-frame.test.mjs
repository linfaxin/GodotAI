import assert from 'node:assert/strict';
import test from 'node:test';
import { diffStoreValues } from '../../../packages/engine/src/playtest/frame-selection.ts';
import { selectStoreValue } from '../../../packages/engine/src/playtest/store.ts';

const original = { 'a/b~c': { items: [null, 2] }, removed: true };
const branch = { 'a/b~c': { items: [null, { value: 3 }, 4] }, added: null };

test('Store field queries distinguish null, missing values and escaped array paths', () => {
  const query = field => selectStoreValue(original, field);
  assert.equal(query('/a~1b~0c/items/0'), null);
  for (const field of ['/a~1b~0c/items/01', '/a~1b~0c/items/length', '/__proto__', '/missing'])
    assert.equal(query(field), undefined);
  assert.throws(() => query('/bad~2'), /JSON Pointer/);
});

test('Store diff identifies changed, added and deleted paths across timelines', () => {
  const diff = field => diffStoreValues(selectStoreValue(original, field), selectStoreValue(branch, field), field);
  assert.deepEqual(diff(''), [
    { path: '/a~1b~0c/items/1', kind: 'changed', before: 2, after: { value: 3 } },
    { path: '/a~1b~0c/items/2', kind: 'added', after: 4 },
    { path: '/added', kind: 'added', after: null },
    { path: '/removed', kind: 'removed', before: true },
  ]);
  assert.deepEqual(diff('/a~1b~0c/items/0'), []);
  assert.deepEqual(diff('/removed'), [
    { path: '/removed', kind: 'removed', before: true },
  ]);
});
