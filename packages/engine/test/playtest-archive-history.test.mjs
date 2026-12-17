import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { encodePlaytestStore } from '../dist/playtest/archive-store-codec.js';
import { checkpointHistorySatisfies, ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController,
  playtestSimulationTimeMs, supportsPlaytestRetention } from '../dist/playtest/game.js';
import { contract, header, frame, createPortableFixture } from './fixtures/portable-record.mjs';

const initial = { ...header.initial, store: { count: 0 } };
const original = 'original';
function database(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  return adaptPlaytestDatabase(sqlite);
}

function row(step, count = step, writes = [count]) {
  const store = { count };
  return { ...frame(step, store), storeCommits: writes.map((value, index) => ({
    reason: 'write', timestamp: step,
    ...(index < writes.length - 1 && { state: encodePlaytestStore({ count: value }, store) }),
  })) };
}

function appendRange(archive, last, build, path = original) {
  for (let first = 1; first <= last; first += 64)
    archive.append(path, Array.from({ length: Math.min(64, last - first + 1) }, (_, i) => build(first + i)));
}

const counts = dump => dump.frames.map(entry => entry.state.count);
const corruptEmpty = (db, path, step) => db.exec(
  "UPDATE frames SET json=json_set(json,'$.storeCommits',json('[]')) WHERE path=? AND step=?", path, step);

for (const version of [1, 2, 7, 8, 9]) test('legacy false-empty commits restart every history reader at the settled Store, v' + version, async t => {
  const db = database(t);
  const project = { ...contract, historyRequirement: 'full', ...(version === 8 && { storeHistoryMode: 'detailed' }),
    ...(version === 9 && { archiveProtocol: 9 }) };
  const source = PlaytestArchive.create(db, { ...header, initial, contract: project }, version);
  source.append(original, [row(1), row(2), row(3)]);
  corruptEmpty(db, original, 2);
  const archive = PlaytestArchive.open(db);
  const revision = archive.revision;
  assert.equal((await archive.auditFrames()).historyGaps, 1);
  assert.equal(archive.frameStoreHistory(original, 2).available, false);
  for (const direction of ['forward', 'backward']) {
    const page = archive.storeCommitPage(original, { direction });
    assert.deepEqual(page.gaps, [2]);
    assert.deepEqual(page.commits.map(c => c.store.count), direction === 'forward' ? [1, 3] : [3, 1]);
  }
  const dump = archive.storeHistoryDump(original, 1, 3);
  assert.equal(dump.coveredFrom, 3);
  assert.deepEqual(counts(dump.dump), [2, 3]);
  const { history, coverage } = archive.checkpointStoreHistoryReceipt(original, 3);
  assert.deepEqual(counts(JSON.parse(history)), [2, 3]);
  assert.deepEqual(coverage.gaps, [2]);
  assert.equal(coverage.status, 'partial');
  assert.equal(archive.checkpointStoreHistoryReceipt(original, 2).coverage.status, 'unavailable');
  assert.equal(checkpointHistorySatisfies('full', history, 3), false);
  assert.equal(checkpointHistorySatisfies({ commits: 1 }, history, 3), true);
  assert.equal(archive.revision, revision);
});

test('clip export keeps a legacy false-empty gap at a page boundary and at the clip root', async t => {
  const db = database(t);
  const archive = await createPortableFixture(db, 7, { initial });
  appendRange(archive, 34, step => step === 34 ? row(step, 33, []) : row(step));
  archive.finish(original, 'complete');
  corruptEmpty(db, original, 33);
  const id = archive.frameTarget(original, 33).frameId;
  for (const [first, replayPrefix] of [[1, false], [33, false], [34, true]]) {
    const output = database(t);
    await archive.extractClip(output, original, first, 34, { replayPrefix });
    const clip = PlaytestArchive.open(output);
    await clip.validatePortable();
    assert.equal((await clip.auditFrames()).historyGaps, 1);
    if (first <= 33) {
      assert.equal(clip.frameTarget(original, 33, id).frame.store.count, 33);
      assert.equal(clip.frameStoreHistory(original, 33).available, false);
      assert.deepEqual(clip.checkpointStoreHistoryReceipt(original, 34).coverage.gaps, [33]);
    }
    assert.equal(clip.frameStoreHistory(original, 34).available, true);
  }
  assert.deepEqual(archive.frameTarget(original, 33).frame.storeCommits, []);
});

test('equal settled frames can have distinct write order, count or unavailable history', t => {
  const compare = (writes, timestamp) => {
    const archive = PlaytestArchive.create(database(t), { ...header, initial, contract: { ...contract, historyRequirement: 'full' } });
    const third = row(3, 3, writes);
    if (writes) for (const commit of third.storeCommits) commit.timestamp = timestamp;
    else delete third.storeCommits;
    archive.append(original, [row(1), row(2, 1, []), third, ...[4, 5, 6, 7].map(s => row(s, 3, [])), row(8)]);
    const { history } = archive.checkpointStoreHistoryReceipt(original, 8);
    const store = new ControlledPlaytestStore(contract.stateVersion, initial.store);
    const target = archive.frameTarget(original, 8).frame;
    store.restoreCheckpoint(8, target.store, target.checkpoint, {}, undefined, undefined, history, playtestSimulationTimeMs(target));
    assert.equal(store.value.count, 8);
    const full = checkpointHistorySatisfies('full', history, 8);
    const commits = archive.frameStoreHistory(original, 3);
    if (!commits.available) return { full };
    store.storeHistory.travelToIndex(store.storeHistory.getCurrentFrameIndex() - 2);
    return { full, sequence: commits.commits.map(c => c.store.count), undo: store.value.count };
  };
  const reference = compare([2, 3], 12);
  assert.deepEqual(reference, { full: true, sequence: [2, 3], undo: 2 });
  assert.deepEqual(compare([2, 3], 99), reference);
  assert.deepEqual(compare([99, 3], 12), { full: true, sequence: [99, 3], undo: 99 });
  assert.deepEqual(compare([2, 2, 3], 12), { full: true, sequence: [2, 2, 3], undo: 2 });
  assert.deepEqual(compare(undefined, 12), { full: false });
});

test('a clipped multi-commit root supplies its own baseline, never a phantom undo', async t => {
  for (const writes of [[2, 3, 4], [2, 3, 4, 5]]) {
    const db = database(t), output = database(t);
    const archive = await createPortableFixture(db, 7, { initial,
      contract: { ...contract, checkpointTakeover: true, historyRequirement: { commits: 3 } } });
    const last = writes.at(-1);
    archive.append(original, [row(1), row(2, last, writes), row(3, last, [])]);
    const copy = archive.extractClip(output, original, 2, 3);
    if (writes.length === 3) {
      await assert.rejects(copy, { code: 'checkpoint_unavailable' });
      continue;
    }
    await copy;
    const clipped = PlaytestArchive.open(output);
    assert.deepEqual(counts(clipped.storeHistoryDump(original, 2, 3).dump), writes);
    for (const step of [2, 3]) {
      const history = clipped.checkpointStoreHistory(original, step);
      assert.deepEqual(counts(JSON.parse(history)), writes);
      assert.equal(checkpointHistorySatisfies({ commits: 3 }, history, step), true);
      assert.equal(checkpointHistorySatisfies({ commits: 4 }, history, step), false);
    }
  }
});

const dense = { ...contract, version: 2, archiveProtocol: 9, storeHistoryMode: 'dense' };

test('v2 clip roots need the same Store window as restore-checkpoint even when three undos fit', async t => {
  const project = { ...dense, checkpointTakeover: true, historyRequirement: { commits: 3 } };
  const source = await createPortableFixture(database(t), 9, { contract: project, initial, storeHistoryDurationMs: 1000 });
  source.append(original, [row(1), row(2, 5, [2, 3, 4, 5]), row(3, 5, [])]);
  source.finish(original, 'complete');
  await assert.rejects(source.extractClip(database(t), original, 2, 3), { code: 'checkpoint_unavailable' });
  const output = database(t);
  await source.extractClip(output, original, 1, 3);
  const clip = PlaytestArchive.open(output);
  await clip.validatePortable();
  assert.ok(checkpointHistorySatisfies(project.historyRequirement, clip.checkpointStoreHistory(original, 1),
    1, 1000, 1, initial.store));
});

test('v2 view-only checkpoints cannot start clips without the replay prefix', async t => {
  const source = await createPortableFixture(database(t), 9, { contract: dense, initial });
  source.append(original, [row(1), row(2)]);
  source.finish(original, 'complete');
  await assert.rejects(source.extractClip(database(t), original, 2, 2), { code: 'checkpoint_unavailable' });
  const output = database(t);
  await source.extractClip(output, original, 2, 2, { replayPrefix: true });
  const clip = PlaytestArchive.open(output);
  await clip.validatePortable();
  assert.equal(clip.replayStart, 0);
});

test('v2 clips cutting through a gesture request the replay prefix, including a release frame', async t => {
  const source = await createPortableFixture(database(t), 9, { contract: { ...dense, pointers: true, checkpointTakeover: true },
    initial: { ...initial, pointers: [] } });
  const down = { device: 'touch', id: 1, phase: 'down', x: 0.5, y: 0.5 };
  const effect = value => ({ kind: 'external', name: 'playtest-pointer', value });
  source.append(original, [
    { ...row(1), pointers: [down], effects: [effect(down)] },
    { ...row(2), pointers: [down] },
    { ...row(3), pointers: [], effects: [effect({ ...down, phase: 'up' })] },
    { ...row(4), pointers: [] },
  ]);
  source.finish(original, 'complete');
  for (const first of [2, 3])
    await assert.rejects(source.extractClip(database(t), original, first, 4), { code: 'checkpoint_unavailable' });
  for (const first of [1, 2, 4]) {
    const output = database(t);
    await source.extractClip(output, original, first, 4, { replayPrefix: first === 2 });
    await PlaytestArchive.open(output).validatePortable();
  }
});

test('wrong empty commits fail atomically at initial, batch, append and branch boundaries', t => {
  const archive = PlaytestArchive.create(database(t), { ...header, initial });
  const unchanged = operation => {
    const before = archive.paths(), revision = archive.revision;
    assert.throws(operation, /Empty Store commits/);
    assert.equal(archive.revision, revision);
    assert.deepEqual(archive.paths(), before);
  };
  unchanged(() => archive.append(original, [row(1, 1, [])]));
  unchanged(() => archive.append(original, [row(1), row(2, 2, [])]));
  archive.append(original, [row(1)]);
  unchanged(() => archive.append(original, [row(2, 2, [])]));
  archive.finish(original, 'complete');
  for (const cut of [0, 1]) {
    const { frameId } = archive.frameTarget(original, cut);
    unchanged(() => archive.forkAndAppendFirst('child', original, cut, row(cut + 1, 5, []), undefined, frameId));
    archive.forkAndAppendFirst('valid' + cut, original, cut, row(cut + 1, cut, []), undefined, frameId);
  }
  archive.fork('nested', 'valid1', 2);
  unchanged(() => archive.append('nested', [row(3, 2, [])]));
  archive.append('nested', [row(3, 1, [99, 1])]);
  assert.deepEqual(counts(JSON.parse(archive.checkpointStoreHistory('nested', 3))), [0, 1, 99, 1]);
});

test('page and audit lookbehind follows parent cuts and keeps the last gap as the cutoff baseline', async t => {
  const db = database(t);
  const archive = PlaytestArchive.create(db, { ...header, initial, storeHistoryDurationMs: 40 });
  archive.append(original, [row(1), row(2, 50)]);
  archive.forkAndAppendFirst('child', original, 1, row(2));
  archive.append('child', [row(3, 2, []), row(4), row(5), row(6)]);
  corruptEmpty(db, 'child', 2);
  assert.equal((await archive.auditFrames()).historyGaps, 1);
  const receipt = archive.checkpointStoreHistoryReceipt('child', 6);
  assert.deepEqual(receipt.coverage.gaps, [2]);
  assert.deepEqual(counts(JSON.parse(receipt.history)), [2, 4, 5, 6]);
  assert.deepEqual(archive.storeCommitPage('child', { from: 2, to: 3 }).gaps, [2]);
  assert.equal(archive.frameStoreHistory(original, 2).commits[0].store.count, 50);

  const pages = database(t);
  const long = PlaytestArchive.create(pages, { ...header, initial });
  appendRange(long, 160, step => row(step));
  corruptEmpty(pages, original, 129);
  assert.equal((await long.auditFrames()).historyGaps, 1);
  assert.deepEqual(long.checkpointStoreHistoryReceipt(original, 160).coverage.gaps, [129]);
  for (const direction of ['forward', 'backward'])
    assert.deepEqual(long.storeCommitPage(original, { direction, from: 97, to: 160 }).gaps, [129]);
});

test('operation conflicts are rejected on append and on archived history reads', async t => {
  const db = database(t);
  const archive = PlaytestArchive.create(db, { ...header, initial });
  const operation = value => ({ ...row(1), storeCommits: [{ reason: 'set', timestamp: 12,
    operations: [{ kind: 'set', path: ['count'], value }] }] });
  assert.throws(() => archive.append(original, [operation(99)]), /conflict/);
  archive.append(original, [operation(1)]);
  db.exec("UPDATE frames SET json=json_set(json,'$.storeCommits[0].operations[0].value',99)");
  await assert.rejects(archive.auditFrames(), /conflict/);
  assert.throws(() => archive.checkpointStoreHistory(original, 1), /conflict/);
  assert.throws(() => archive.storeCommitPage(original), /conflict/);
  assert.throws(() => archive.storeHistoryDump(original, 1, 1), /conflict/);
});

test('a long idle history finds the last baseline without expanding every expired page', async t => {
  const db = database(t);
  const archive = PlaytestArchive.create(db, { ...header, initial, storeHistoryDurationMs: 1000 });
  appendRange(archive, 1200, step => step === 1 ? row(1, 2, [1, 2]) : row(step, 2, []));
  let pages = 0;
  const result = await archive.readCheckpointHistory(original, 1200, undefined, async () => { pages++; });
  assert.deepEqual(counts(JSON.parse(result.history)), [2]);
  assert.equal(result.coverage.fromStep, 1);
  assert(pages < 10, 'read ' + pages + ' pages for one second of history');
  db.exec("UPDATE frames SET json=json_remove(json,'$.storeCommits') WHERE step=65");
  assert.deepEqual(archive.checkpointStoreHistoryReceipt(original, 1200).coverage.gaps, [65]);

  // A full snapshot can be the first evidence of a change after empty deltas.
  const other = database(t);
  const legacy = PlaytestArchive.create(other, { ...header, initial, storeHistoryDurationMs: 1000 });
  appendRange(legacy, 256, step => step === 65 ? row(step, 1) : row(step, step > 65 ? 1 : 0, []));
  corruptEmpty(other, original, 65);
  assert.deepEqual(legacy.checkpointStoreHistoryReceipt(original, 256).coverage.gaps, [65]);
});

test('same-time idle inputs are not commits, and missing detail still breaks the sparse suffix', async t => {
  const db = database(t);
  const project = { ...contract, inputFrames: true, variableDelta: true, archiveProtocol: 9, historyRequirement: 'full' };
  const archive = PlaytestArchive.create(db, { ...header, initial, contract: project, storeHistoryDurationMs: 10000 }, 9);
  appendRange(archive, 16387, step => ({ ...row(step, Math.min(step, 3), step <= 3 ? [step] : []),
    kind: 'input-only', simulationStep: 0, simulationTimeMs: 0, inputTimeMs: step, deltaMs: 0 }));
  for (const step of [8193, 16387]) {
    let yields = 0;
    const { history, coverage } = await archive.readCheckpointHistory(original, step, undefined, async () => { yields++; });
    assert(yields >= Math.ceil(step / 32));
    assert.equal(coverage.status, 'complete');
    assert.deepEqual(counts(JSON.parse(history)), [0, 1, 2, 3]);
    assert.equal(checkpointHistorySatisfies('full', history, step), true);
  }
  db.exec("UPDATE frames SET json=json_remove(json,'$.storeCommits') WHERE step=8193");
  const { history, coverage } = archive.checkpointStoreHistoryReceipt(original, 16387);
  assert.deepEqual(coverage.gaps, [8193]);
  assert.deepEqual(counts(JSON.parse(history)), [3]);
  assert.equal(checkpointHistorySatisfies('full', history, 16387), false);
});

test('fixed tick cutoff includes only the last of three writes on step 15 for target 615', t => {
  const project = { ...contract, historyRequirement: { commits: 2 } };
  const archive = PlaytestArchive.create(database(t), { ...header, initial, contract: project, storeHistoryDurationMs: 10000 });
  appendRange(archive, 615, step => step === 15 ? row(step, 3, [1, 2, 3])
    : step >= 614 ? row(step, step - 610) : row(step, step > 15 ? 3 : 0, []));
  const history = archive.checkpointStoreHistory(original, 615);
  assert.deepEqual(counts(JSON.parse(history)), [3, 4, 5]);
  assert.equal(checkpointHistorySatisfies({ commits: 2 }, history, 615, 10000, 615), true);
  assert.equal(checkpointHistorySatisfies({ commits: 3 }, history, 615, 10000, 615), false);
});

// A diagnostic cut promises the settled frame and its KV. A root with two
// recoverable commits keeps both, regardless of intermediate state encoding.
for (const [sample, root, following] of [
  ['single', [5], [6]],
  ['two', [9, 10], [11, 12]],
  ['full at root', [9, 10], [11, 12]],
  ['idle root', [], [11, 12]],
  ['idle next', [9, 10], []],
  ['full after root', [9, 10], [11, 12]],
  ['unchanged KV at root', [9, 10], [11, 12]],
]) test('diagnostic retention restores paired Store and KV through takeover and parent deletion: ' + sample, async t => {
  const db = database(t);
  const project = { ...contract, storage: true, scopedStorage: true, checkpointTakeover: true, checkpointRetention: true,
    historyRequirement: 'diagnostic' };
  assert.equal(supportsPlaytestRetention(project), true);
  assert.equal(supportsPlaytestRetention({ ...project, historyRequirement: { commits: 1 } }), false);
  const source = await createPortableFixture(db, 7, { contract: project, initial: { ...initial, storage: {} },
    retentionSteps: 64, storeHistoryDurationMs: 10000 });
  const unchanged = sample === 'unchanged KV at root';
  const kv = step => ({ n: 100 + (unchanged && step === 5 ? 4 : step), carry: 77, ...(step < (unchanged ? 6 : 5) && { gone: 8 }) });
  const values = step => step === 5 ? root : step === 6 ? following : sample === 'single' ? [step] : [step * 2 - 1, step * 2];
  const recorded = step => {
    const writes = values(step);
    const result = row(step, writes.at(-1) ?? values(step - 1).at(-1), writes);
    if (writes.length === 2 && !(step === 5 && sample === 'full at root' || step === 6 && sample === 'full after root'))
      result.storeCommits[0].state = { kind: 'delta', json: JSON.stringify([['set', ['count'], writes[0]]]) };
    return { ...result, storage: { g: kv(step) } };
  };
  source.append(original, [recorded(1), recorded(2), recorded(3)]);
  source.finish(original, 'complete');
  const path = 'middle';
  source.forkAndAppendFirst(path, original, 3, recorded(4));
  for (let step = 5; step <= 68; step++) source.append(path, [recorded(step)], 64);
  source.finish(path, 'complete');
  const archive = PlaytestArchive.open(db);
  await archive.validatePortable();
  assert.equal(archive.visibleStartFor(path), 5);
  assert.throws(() => archive.frameTarget(path, 4), { code: 'frame_unavailable' });
  const createStore = () => new ControlledPlaytestStore(project.stateVersion, initial.store, undefined,
    { maxHistoryDuration: 10000, scopedStorage: true });
  for (const step of sample === 'single' ? [5, 6, 8] : [5, 6]) {
    const expected = root.length ? [...root] : [8];
    for (let n = 6; n <= step; n++) expected.push(...values(n));
    const { history, coverage } = archive.checkpointStoreHistoryReceipt(path, step);
    assert.equal(coverage.status, 'partial');
    assert.deepEqual(coverage.reasons, ['retention']);
    assert.deepEqual(counts(JSON.parse(history)), expected);
    assert.deepEqual(counts(archive.storeHistoryDump(path, 5, step).dump), expected);
    const { frame: target, frameId } = archive.frameTarget(path, step);
    const detached = createStore();
    detached.restoreCheckpoint(step, target.store, target.checkpoint, {}, target.storage, undefined, history, playtestSimulationTimeMs(target));
    for (let i = expected.length - 1; i >= 0; i--) {
      detached.storeHistory.travelToIndex(i);
      assert.equal(detached.value.count, expected[i]);
    }
    if (step === 8) continue;

    const store = createStore(), events = [];
    const game = new PlaytestController({
      contract: project, store, staged: {}, pause() {}, applyInput() {},
      observe: state => ({ native: {}, assertions: { reached: state.count >= 5 } }),
      advance() {
        const scope = store.storageScope('g');
        const count = store.value.count + scope.get('n') + scope.get('carry') + (scope.get('gone') ?? 0);
        store.commit({ count });
        scope.set('n', count);
        scope.delete('gone');
      },
      publish(event) { events.push(event); return true; },
      restore: { validate: () => true, rebuild: () => true, present() {} },
    });
    const clock = n => ({ physicsFrame: n, iteration: n, rendersBeforeStep: 0 });
    game.ready();
    game.postStep(clock(0));
    game.command({ channel: PLAYTEST_CHANNEL, command: 'restore-checkpoint', request: 1, frame: target, steps: 68, history });
    await Promise.resolve();
    assert.equal(store.value.count, expected.at(-1));
    assert.deepEqual(store.storageSnapshot(), { g: kv(step) });
    game.command({ channel: PLAYTEST_CHANNEL, command: 'takeover', request: 2 });
    game.input('right', true);
    game.postStep(clock(1));
    game.advance(1 / 60);
    game.postStep(clock(2));
    const next = events.find(event => event.kind === 'frame').frame;
    const child = 'child' + step;
    archive.forkAndAppendFirst(child, path, step, next, undefined, frameId, 64, archive.prepareFork(path, step));
    archive.finish(child, 'complete');
    const stored = PlaytestArchive.open(db).frameTarget(child, step + 1).frame;
    const count = expected.at(-1) + kv(step).n + 77 + (kv(step).gone ?? 0);
    assert.equal(stored.store.count, count);
    assert.deepEqual(stored.storage, { g: { n: count, carry: 77 } });
    assert.deepEqual(archive.frameTarget(path, step + 1).frame.storage.g, kv(step + 1));
  }

  const snapshot = reader => [5, 6].flatMap(cut => Array.from({ length: cut - 3 }, (_, i) => {
    const child = 'child' + cut, step = 5 + i;
    const { frameId, frame } = reader.frameTarget(child, step);
    return { child, step, frameId, frame, history: reader.checkpointStoreHistory(child, step) };
  }));
  archive.checkoutBranch('child5');
  const before = snapshot(archive);
  archive.deleteBranch(archive.planBranchDeletion(path, true));
  const reopened = PlaytestArchive.open(db);
  await reopened.validatePortable();
  assert.deepEqual(snapshot(reopened), before);
});
