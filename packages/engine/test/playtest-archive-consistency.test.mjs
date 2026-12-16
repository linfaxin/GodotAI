import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { checkpointHistorySatisfies } from '../dist/playtest/game.js';
import { contract, header, frame, createPortableFixture } from './fixtures/portable-record.mjs';

const initial = { ...header.initial, store: { count: 0 } };
const original = 'original';
const dense = { ...contract, archiveProtocol: 9, storeHistoryMode: 'dense' };
const strict = { ...contract, checkpointTakeover: true, checkpointRetention: true, historyRequirement: { commits: 3 } };

function database(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  return adaptPlaytestDatabase(sqlite);
}

function recorded(step, writes = 1, count = step, extra = {}) {
  const storeCommits = Array.from({ length: writes }, (_, i) => ({
    reason: 'write', timestamp: step,
    ...(i < writes - 1 && { state: { kind: 'delta', json: JSON.stringify([['set', ['count'], count - writes + i + 1]]) } }),
  }));
  return { ...frame(step, { count, ...extra }), storeCommits };
}

const emptyAt = (db, path, step) => db.exec(
  "UPDATE frames SET json=json_set(json,'$.storeCommits',json('[]')) WHERE path=? AND step=?", path, step);

test('a hidden predecessor proves a false-empty gap for play, history and recutting without changing source identity', async t => {
  const source = await createPortableFixture(database(t), 7, { initial });
  source.append(original, [recorded(1), recorded(2), recorded(3)]);
  const db = database(t);
  await source.extractClip(db, original, 2, 3, { replayPrefix: true });
  emptyAt(db, original, 2);
  const archive = PlaytestArchive.open(db);
  const anchor = { step: 2, frameId: archive.frameTarget(original, 2).frameId };
  const digest = await archive.logicalTimelineDigest(original, 3);
  assert.throws(() => archive.frameTarget(original, 1));
  assert.equal(archive.frameStoreHistory(original, 2, anchor.frameId).available, false);
  assert.deepEqual(archive.storeCommitPage(original).gaps, [2]);
  assert.equal(archive.checkedReplayFrames(original, 2, 2, anchor)[0].storeCommits, undefined);
  assert.throws(() => archive.checkedReplayFrames(original, 2, 2, { ...anchor, step: 3 }), { code: 'frame_unavailable' });
  const recut = database(t);
  await archive.extractClip(recut, original, 2, 3);
  const copy = PlaytestArchive.open(recut);
  assert.equal(copy.replayFrames(original, 2, 2)[0].storeCommits, undefined);
  assert.deepEqual(copy.checkpointStoreHistoryReceipt(original, 3).coverage.gaps, [2]);
  assert.deepEqual(archive.replayFrames(original, 2, 2)[0].storeCommits, []);
  assert.deepEqual(await archive.logicalTimelineDigest(original, 3), digest);
});

test('an idle clip root can use hidden input as proof but cannot return hidden history', async t => {
  const source = await createPortableFixture(database(t), 7, { initial, contract: strict });
  source.append(original, [recorded(1), recorded(2, 0, 1), recorded(3)]);
  const db = database(t);
  await source.extractClip(db, original, 2, 3, { replayPrefix: true });
  const archive = PlaytestArchive.open(db);
  assert.deepEqual(archive.checkedReplayFrames(original, 2, 2)[0].storeCommits, []);
  assert.equal(archive.frameStoreHistory(original, 2).available, true);
  const { frames, coverage } = JSON.parse(archive.checkpointStoreHistory(original, 3));
  assert.equal(coverage.synthetic, true);
  assert.equal(coverage.fromStep, 2);
  assert.deepEqual(frames.map(f => f.reason), ['checkpoint', 'write']);
  assert.deepEqual(archive.storeCommitPage(original).commits.map(c => c.step), [3]);

  db.exec("UPDATE frames SET json=json_set(json,'$.storeCommits',json(?)) WHERE step=2",
    JSON.stringify([{ reason: 'set', timestamp: 2, operations: [{ kind: 'set', path: ['count'], value: 99 }] }]));
  assert.throws(() => archive.checkedReplayFrames(original, 2, 2), /conflict/);
  assert.throws(() => archive.storeHistoryDump(original, 2, 3), /conflict/);
  await assert.rejects(archive.extractClip(database(t), original, 2, 3), /conflict/);
});

test('an independent clip meeting project undo minima is exportable but lacks the strict takeover window', async t => {
  const source = await createPortableFixture(database(t), 7, { initial, contract: strict, storeHistoryDurationMs: 10000 });
  source.append(original, [recorded(1), recorded(2, 4, 5), recorded(3, 0, 5)]);
  const db = database(t);
  await source.extractClip(db, original, 2, 3);
  const clip = PlaytestArchive.open(db);
  assert.deepEqual(clip.frameStoreHistory(original, 2).commits.map(c => c.store.count), [2, 3, 4, 5]);
  const derived = await clip.deriveClip(database(t));
  const history = derived.checkpointStoreHistory(original, 2);
  assert.equal(checkpointHistorySatisfies(strict.historyRequirement, history, 2, 10000, 2), true);
  assert.equal(checkpointHistorySatisfies(strict.historyRequirement, history, 2, 10000, 2, initial.store), false);
});

test('one synthetic baseline plus 8191 commits does not satisfy a full natural retention window', t => {
  const archive = PlaytestArchive.create(database(t), { ...header, initial, contract: strict, storeHistoryDurationMs: 10000 });
  archive.append(original, [frame(1, { count: 1 })]);
  for (const start of [2, 66]) archive.append(original, Array.from({ length: 64 }, (_, i) => {
    const step = start + i;
    return recorded(step, step === 2 ? 63 : 64, (step - 1) * 64);
  }));
  const valid = step => {
    const history = archive.checkpointStoreHistory(original, step);
    const { coverage } = JSON.parse(history);
    assert.equal(coverage.entries, 8192);
    assert.equal(!!coverage.synthetic, step === 129);
    return checkpointHistorySatisfies(strict.historyRequirement, history, step, 10000, step, initial.store);
  };
  assert.equal(valid(129), false);
  archive.append(original, [recorded(130, 1, 8193)]);
  assert.equal(valid(130), true);
});

test('dense requires final receipts on append and first branch write and preserves 129 and 256 commits across reopen', async t => {
  const db = database(t);
  const archive = await createPortableFixture(db, 9, { initial, contract: dense });
  archive.append(original, [recorded(1, 129, 129), recorded(2, 256, 385)]);
  const reopened = PlaytestArchive.open(db);
  const revision = reopened.revision;
  const anchor = { step: 1, frameId: reopened.frameTarget(original, 1).frameId };
  assert.deepEqual(reopened.checkedReplayFrames(original, 1, 2, anchor, revision).map(row => row.storeCommits.length), [129, 256]);
  const { history, coverage } = reopened.checkpointStoreHistoryReceipt(original, 2);
  assert.equal(coverage.mode, 'dense');
  assert.deepEqual(JSON.parse(history).frames.map(f => f.state.count), Array.from({ length: 386 }, (_, i) => i));
  assert.throws(() => reopened.append(original, [recorded(3), frame(4)]), /batch frame/);
  for (const bad of [frame(2), recorded(2, 0), recorded(2, 257)])
    assert.throws(() => reopened.forkAndAppendFirst('child', original, 1, bad), /batch frame|Empty Store commits/);
  assert.equal(reopened.revision, revision);
  assert.deepEqual(reopened.paths().map(p => [p.id, p.through]), [[original, 2]]);
  reopened.finish(original, 'complete');
  const expectation = reopened.continuationExpectation(original, 1);
  const head = reopened.frameTarget(original, 2);
  const before = reopened.revision;
  assert.equal(expectation.intent, 'replace');
  for (const bad of [frame(2), recorded(2, 0), recorded(2, 257)])
    assert.throws(() => reopened.continueAndAppendFirst(expectation, 'fallback', bad, {
      run: header.recordingRun, captureId: 1,
    }), /batch frame|Empty Store commits/);
  assert.equal(reopened.revision, before);
  assert.deepEqual(reopened.frameTarget(original, 2), head);
  reopened.forkAndAppendFirst('child', original, 1, recorded(2, 0, 129));
  assert.throws(() => reopened.checkedReplayFrames(original, 1, 2, anchor, revision), { code: 'not_ready' });
  assert.deepEqual(reopened.checkedReplayFrames('child', 2, 2)[0].storeCommits, []);
  assert.equal((await reopened.auditFrames()).historyGaps, 0);
});

test('dense accepts zero commits when only scoped storage changes, including on the first frame', async t => {
  const archive = PlaytestArchive.create(database(t), { ...header, initial: { ...initial, storage: {} },
    contract: { ...dense, storage: true, scopedStorage: true } });
  archive.append(original, [1, 2].map(step => ({ ...recorded(step, 0, 0), storage: { g: { step } } })));
  assert.equal((await archive.auditFrames()).historyGaps, 0);
  assert.deepEqual(archive.checkedReplayFrames(original, 1, 2).map(f => [f.storage.g.step, f.storeCommits]), [[1, []], [2, []]]);
  assert.equal(archive.checkpointStoreHistoryReceipt(original, 2).coverage.entries, 1);
});

for (const damage of ['missing', 'contradictory']) test('dense rejects ' + damage + ' detail at a parent cut', async t => {
  const db = database(t);
  const archive = await createPortableFixture(db, 9, { initial, contract: dense });
  archive.append(original, [recorded(1), recorded(2, 1, 123)]);
  archive.forkAndAppendFirst('child', original, 1, recorded(2, 1, 123));
  if (damage === 'missing') db.exec("UPDATE frames SET json=json_remove(json,'$.storeCommits') WHERE path='child'");
  else emptyAt(db, 'child', 2);
  const invalid = { code: 'invalid_archive' };
  const revision = archive.revision;
  await assert.rejects(archive.auditFrames(), invalid);
  assert.throws(() => archive.checkedReplayFrames('child', 2, 2), invalid);
  assert.throws(() => archive.frameStoreHistory('child', 2), invalid);
  assert.throws(() => archive.storeCommitPage('child', { from: 2 }), invalid);
  assert.throws(() => archive.createBranch('grandchild', { timeline: 'child', step: 2 }), invalid);
  assert.throws(() => archive.fork('grandchild', 'child', 2), invalid);
  await assert.rejects(archive.extractClip(database(t), 'child', 2, 2), invalid);
  assert.equal(archive.revision, revision);
});

test('a dense clip with an isolated idle root retains its receipt without asserting it was proved', async t => {
  const source = await createPortableFixture(database(t), 9, { initial, contract: dense });
  source.append(original, [recorded(1), recorded(2, 0, 1), recorded(3)]);
  const db = database(t);
  await source.extractClip(db, original, 2, 3);
  const archive = PlaytestArchive.open(db);
  assert.deepEqual(archive.replayFrames(original, 2, 2)[0].storeCommits, []);
  assert.equal(archive.checkedReplayFrames(original, 2, 2)[0].storeCommits, undefined);
  assert.equal(archive.frameStoreHistory(original, 2).available, false);
  assert.deepEqual(archive.storeCommitPage(original).gaps, [2]);
  assert.deepEqual(archive.checkpointStoreHistoryReceipt(original, 2).coverage.gaps, [2]);
  assert.equal((await archive.auditFrames()).historyGaps, 1);
});

test('dense plan charges UTF-8 details in task order and can still return a small history or a query', t => {
  const archive = PlaytestArchive.create(database(t), { ...header, initial, contract: dense });
  archive.append(original, [recorded(1, 129, 129, { pad: '静'.repeat(8000) }), recorded(2)]);
  const tasks = [1, 1, 1, 2].map((step, i) => ({ taskId: 'h' + i, op: 'history', at: { step } }));
  const plan = archive.storePlan([...tasks, { taskId: 'query', op: 'query', at: { step: 2 }, field: '/count' }]);
  assert.deepEqual(plan.failures, ['h2']);
  assert.equal(plan.results[0].commits.length, 129);
  assert.equal(plan.results[1].commits.length, 129);
  assert.equal(plan.results[2].error.code, 'read_failed');
  assert.match(plan.results[2].error.message, /storeCommitPage/);
  assert.equal(plan.results[3].commits.length, 1);
  assert.equal(plan.results[4].value, 2);
});
