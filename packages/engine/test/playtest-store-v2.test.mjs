import assert from 'node:assert/strict';
import test from 'node:test';
import { ControlledPlaytestStore } from '../dist/playtest/game.js';

function create(initial, recordOperations = false, version = 2) {
  const store = new ControlledPlaytestStore('store-test', initial, undefined, { recordOperations });
  store.bindController(() => true, 'dense', false, version);
  return store;
}

test('v2 a pending fork hides future commits only after an effective write and never publishes on abort', () => {
  const store = create({ count: 0 });
  const history = store.storeHistory;
  store.begin(1);
  for (let n = 1; n <= 4; n++) store.update(draft => { draft.count = n; });
  store.finish();
  history.travelToIndex(2);
  const previous = history.dump();
  store.begin(2);
  assert.throws(() => store.withGameplayReads(undefined, () => {
    store.update(draft => { draft.count = 2; });
    assert.equal(history.getHistoryLength(), 5);
    store.commitChange('fork', draft => { draft.count = 7; });
    const slice = history.dumpRange(2);
    assert.deepEqual([slice.fromIndex, slice.currentFrameIndex, slice.length], [2, 3, 4]);
    assert.deepEqual(slice.frames.map(frame => frame.state.count), [2, 7]);
    assert.equal(history.getHistoryDuration(), 2 * 1000 / 60);
    assert.equal(history.getFrameInfoAt(4), undefined);
    slice.frames[1].state.count = -1;
    assert.equal(history.getFrameInfoAt(3).state.count, 7);
    for (const change of [() => history.travelToIndex(0), () => history.onSeek(0),
      () => history.restoreFromDump(previous), () => history.mergeFrom(previous)]) assert.throws(change, /settled/);
    throw Error('rollback');
  }), /rollback/);
  assert.deepEqual(history.dump(), previous);
  store.abort();
  assert.equal(store.value.count, 2);
});

for (const recordOperations of [false, true]) {
  test('v2 counts net edits per compatibility round, operations=' + recordOperations, () => {
    const initial = { count: 0, rows: [{ hp: 1 }, { hp: 1 }] };
    const store = create(initial, recordOperations);
    const first = store.createScope(root => root.rows[0]);
    store.begin(1);
    store.commitChangeCompat('cancel', draft => {
      const before = draft.rows[0];
      draft.rows[0] = { hp: 1 };
      draft.rows[0] = before;
      draft.rows.reverse();
      draft.rows.reverse();
      first.update(row => { row.hp++; });
      store.scope(['rows', 0]).update(row => { row.hp--; });
    });
    store.commitChangeCompat('two rounds', draft => {
      draft.count++;
      store.update(next => { next.count--; });
    });
    store.commitChange('swap', draft => { draft.rows.reverse(); });
    store.commitChange('replace', draft => { draft.rows[0] = { hp: 1 }; });
    store.update(draft => { draft.count++; });
    store.update(draft => { draft.count--; });
    store.finish();
    assert.deepEqual(store.value, initial);
    const frames = store.storeHistory.dumpRange(1).frames;
    assert.deepEqual(frames.map(frame => frame.reason), ['two rounds', 'swap', 'replace', 'update', 'update']);
    assert.equal(frames[0].operations?.length, recordOperations ? 2 : undefined);
    assert.equal(frames[1].operations?.[0].kind, recordOperations ? 'array' : undefined);
    const legacy = create(initial, recordOperations, 1);
    legacy.begin(1);
    legacy.update(draft => { draft.rows[0] = { hp: 1 }; });
    legacy.finish();
    assert.equal(legacy.storeHistory.getHistoryLength(), 1);
  });

  test('v2 shallow list edits preserve an untouched target and true replacements invalidate it, operations=' + recordOperations, () => {
    for (const [kind, update] of Object.entries({
      copy: d => { d.rows = [...d.rows]; },
      map: d => { d.rows = d.rows.map(row => row.id === 2 ? { ...row } : row); },
      filter: d => { d.rows = d.rows.filter(row => row.id === 1); },
      replace: d => { d.rows[0] = { ...d.rows[0] }; },
    })) {
      const store = new ControlledPlaytestStore('store-test', { rows: [{ id: 1, hp: 10 }, { id: 2, hp: 10 }] },
        undefined, { recordOperations });
      // Projects can create reusable scopes before binding the controller.
      const hero = store.createScope(d => d.rows).createScope(rows => rows.find(row => row.id === 1));
      store.bindController(() => true, 'dense', false, 2);
      const old = hero.read();
      let updates = 0;
      hero.reader.subscribe(() => updates++);
      store.begin(1);
      store.update(update);
      const fresh = hero.read();
      assert.equal(old === fresh, kind !== 'replace', kind);
      assert.equal(store.prepare().rows[0], fresh);
      store.finish();
      assert.equal(hero.read(), fresh);
      assert.equal(hero.reader.getSnapshot(), old);
      assert.equal(updates, 0);
      assert.equal(store.storeHistory.getCurrentFrameIndex(), 1);
      store.begin(2);
      store.prepare(true);
      let receipt;
      store.writeAfterSolve(() => { receipt = hero.writeback({ hp: 30 }, { expectedTarget: old }); });
      store.finish(true);
      assert.equal(receipt.status, kind === 'replace' ? 'superseded' : 'confirmed', kind);
      assert.equal(hero.read().hp, kind === 'replace' ? 10 : 30);
      assert.equal(updates, kind === 'replace' ? 0 : 1);
    }
  });
}

test('v2 scopes can select an unchanged object by reference in ordinary and batched writes', () => {
  for (const mode of ['ordinary', 'batched', 'after sibling edit']) {
    const store = create({ rows: [{ hp: 10 }, { hp: 10 }] });
    const target = store.read().rows[1];
    const hero = store.createScope(root => root.rows.find(row => row === target));
    const hit = () => hero.update(row => { row.hp++; });
    store.begin(1);
    if (mode === 'ordinary') hit();
    else store.commitChangeCompat('hit', () => {
      if (mode === 'after sibling edit') store.update(draft => { draft.rows[0].hp = draft.rows[1].hp - 1; });
      hit();
    });
    store.finish();
    assert.deepEqual(store.value.rows, [{ hp: mode === 'after sibling edit' ? 9 : 10 }, { hp: 11 }], mode);
  }
});

test('v2 scope readers find newly published rows by reference and notify on removal', () => {
  const store = create({ rows: [] });
  store.begin(1);
  store.update(d => { d.rows.push({ hp: 10 }); });
  store.finish();
  const target = store.read().rows[0];
  const hero = store.createScope(root => root.rows).createScope(rows => rows.find(row => row === target));
  const seen = [];
  hero.reader.subscribe(() => seen.push(hero.reader.getSnapshot()));
  assert.deepEqual(hero.reader.getSnapshot(), target);
  store.begin(2);
  store.update(d => { d.rows.pop(); });
  assert.deepEqual(hero.reader.getSnapshot(), target);
  assert.deepEqual(seen, []);
  store.finish();
  assert.deepEqual(seen, [undefined]);
});

test('v2 equal replacement invalidates a reference selection without notifying equal value readers', () => {
  const store = create({ rows: [{ hp: 10 }] });
  const target = store.read().rows[0];
  const byReference = store.createScope(root => root.rows.find(row => row === target));
  const byIndex = store.createScope(root => root.rows[0]);
  const seen = [];
  store.reader.subscribe(() => seen.push('root'));
  byIndex.reader.subscribe(() => seen.push('index'));
  byReference.reader.subscribe(() => seen.push(byReference.reader.getSnapshot()));
  store.begin(1);
  store.update(d => { d.rows[0] = { hp: 10 }; });
  store.finish();
  assert.equal(byReference.read(), undefined);
  assert.equal(byReference.reader.getSnapshot(), undefined);
  assert.deepEqual(seen, [undefined]);
});

test('v2 a selector follows the current draft through multiple bindings and cannot edit it', () => {
  const store = create({ active: 'a', rows: { a: { hp: 1 }, b: { hp: 1 } } });
  let attempt;
  const selected = store.createScope(root => {
    if (attempt === 'write') root.active = 'a';
    if (attempt === 'delete') delete root.rows.a;
    return root.rows[root.active];
  });
  store.begin(1);
  for (attempt of ['write', 'delete']) {
    assert.throws(() => store.commitChangeCompat('bad', () => {
      store.update(draft => { draft.rows.a.hp++; });
      selected.update(row => { row.hp++; });
    }), /read-only/);
  }
  attempt = undefined;
  store.commitChangeCompat('choose', () => {
    selected.update(row => { row.hp = 2; });
    store.update(draft => { draft.active = 'b'; });
    selected.update(row => { row.hp = 3; });
    store.update(draft => { draft.rows.c = { hp: 1 }; draft.active = 'c'; });
    selected.update(row => { row.hp = 4; });
  });
  store.finish();
  assert.deepEqual(store.value.rows, { a: { hp: 2 }, b: { hp: 3 }, c: { hp: 4 } });
  assert.deepEqual(store.frameStoreCommits(store.value).map(item => item.reason), ['choose']);
});

test('v2 rebinding to an equal value changes the writeback target without duplicating reader notifications', () => {
  const store = create({ active: 'a', a: { hp: 1 }, b: { hp: 1 }, count: 0 });
  const hero = store.createScope(root => root[root.active]);
  const target = hero.read(), before = hero.reader.getSnapshot();
  let changes = 0;
  hero.reader.subscribe(() => changes++);
  store.begin(1);
  store.update(d => { d.active = 'b'; });
  store.finish();
  assert.notEqual(hero.read(), target);
  assert.equal(hero.reader.getSnapshot(), before);
  store.begin(2);
  const stale = hero.writeback({ hp: 9 }, { expectedTarget: target });
  store.update(d => { d.b = { hp: 1 }; d.count++; });
  store.finish();
  assert.equal(stale.status, 'superseded');
  assert.equal(changes, 0);
  store.begin(3);
  store.update(d => { d.count++; });
  store.finish();
  assert.equal(hero.reader.getSnapshot(), before);
  store.begin(4);
  const accepted = hero.writeback({ hp: 3 }, { expectedTarget: hero.read() });
  store.finish();
  assert.equal(accepted.status, 'confirmed');
  assert.equal(changes, 1);
  assert.equal(hero.reader.getSnapshot().hp, 3);
});

test('v2 a failed final receipt check leaves the settled Store intact', () => {
  const store = create({ hero: { hp: 1 } });
  const hero = store.createScope(draft => {
    if (draft.hero.hp === 2) throw Error('invalid selection');
    return draft.hero;
  });
  store.begin(1);
  const receipt = hero.writeback({ hp: 2 });
  store.finish();
  assert.equal(receipt.status, 'failed');
  assert.equal(store.value.hero.hp, 2);
  assert.equal(store.storeHistory.getCurrentFrameIndex(), 1);
});

test('v2 only completed rounds create gaps and ordinary errors abort the step', () => {
  const store = create({ count: 0 });
  store.begin(1);
  assert.throws(() => store.commitChangeCompat('empty', () => {
    store.update(async draft => { draft.count++; });
  }), /synchronous/);
  store.finish(true);
  assert.deepEqual(store.frameStoreCommits(store.value), []);
  store.begin(2);
  assert.throws(() => store.commitChangeCompat('changed', draft => {
    draft.count++;
    store.update(next => {
      next.count--;
      store.update(() => { throw Error('failed'); });
    });
  }), /failed/);
  store.finish(true);
  assert.equal(store.value.count, 0);
  assert.equal(store.hasJournalGap, true);
  assert.equal(store.frameStoreCommits(store.value), undefined);
  const scope = store.createScope(root => root);
  for (const run of [() => store.update(() => { throw Error('ordinary'); }),
    () => scope.writeback({ count: NaN }), () => store.commitChangeCompat('invalid', () => scope.writeback({ count: 3 }))]) {
    store.begin(3);
    assert.throws(run);
    assert.throws(() => store.finish(true));
    store.abort();
    assert.equal(store.step, 2);
  }
});

test('v2 logs omit self-assigned containers, retain scalar resets and refuse strict merges after overflow', () => {
  const initial = { count: 0, lives: 2, profile: { xp: 1 } };
  const store = create(initial, true);
  store.begin(1);
  store.update(draft => {
    draft.profile = draft.profile;
    draft.profile.xp = 1;
    draft.lives = 2;
    draft.count++;
  });
  store.finish();
  const updated = create({ ...initial, lives: 5, profile: { xp: 9, bonus: 2 } });
  assert.equal(updated.storeHistory.mergeFrom(store.storeHistory, { requireOperations: true }), true);
  assert.deepEqual(updated.value, { count: 1, lives: 2, profile: { xp: 1, bonus: 2 } });
  for (const count of [256, 257]) {
    const state = { rows: Array.from({ length: count }, () => ({ hp: 1 })) };
    const source = create(state, true);
    source.begin(1);
    source.update(draft => {
      for (let i = 0; i < count; i++) draft.rows[i] = { hp: 1 };
    });
    source.finish();
    assert.equal(source.storeHistory.getCurrentFrameIndex(), 1);
    const next = create(state);
    assert.equal(next.storeHistory.mergeFrom(source.storeHistory, { requireOperations: true }), count === 256);
    assert.equal(next.storeHistory.mergeFrom(source.storeHistory), true);
  }
});

test('v2 migration distinguishes an edited self-assignment from a replacement', () => {
  for (const replace of [false, true]) {
    const source = create({ profile: { xp: 1 } }, true);
    source.begin(1);
    source.update(draft => {
      draft.profile = replace ? { ...draft.profile } : draft.profile;
      draft.profile.xp++;
    });
    source.finish();
    const next = create({ profile: { xp: 9, bonus: 2 } });
    assert.equal(next.storeHistory.mergeFrom(source.storeHistory, { requireOperations: true }), true);
    assert.deepEqual(next.value.profile, replace ? { xp: 2 } : { xp: 2, bonus: 2 });
  }
});

test('v2 catching a reentrant commitChange cannot make the outer step publishable', () => {
  const store = create({ count: 0 });
  const before = store.storeHistory.dump();
  store.begin(1);
  store.commitChange('outer', draft => {
    draft.count++;
    assert.throws(() => store.commitChange('inner', next => { next.count++; }), /cannot reenter/);
  });
  assert.throws(() => store.finish(), /cannot reenter/);
  store.abort();
  assert.deepEqual(store.value, { count: 0 });
  assert.deepEqual(store.storeHistory.dump(), before);
});

test('v2 compatibility call limit counts the outer recipe and every deferred editor', () => {
  for (const nested of [1023, 1024]) {
    const store = create({ count: 0 });
    store.begin(1);
    const run = () => store.commitChangeCompat('outer', () => {
      for (let i = 0; i < nested; i++) store.update(draft => { draft.count++; });
    });
    if (nested === 1023) run();
    else assert.throws(run, /limit/);
    store.finish(true);
    assert.equal(store.value.count, nested === 1023 ? 1023 : 0);
  }
});
