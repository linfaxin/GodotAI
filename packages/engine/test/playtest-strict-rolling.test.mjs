import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { servePlaytestArchive } from '../dist/playtest/archive-worker.js';
import { BrowserPlaytestStore } from '../dist/playtest/browser-store.js';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';
import { CaptureEventReceiver } from '../dist/playtest/capture-frame-parts.js';
import { retainedPlaytestSource } from '../dist/playtest/recovery.js';
import { PlaytestSession } from '../dist/playtest/session.js';
import { ControlledPlaytestStore, PlaytestController, supportsPlaytestRetention } from '../dist/playtest/game.js';
import { checkpoint, driver } from './fixtures/strict-history.mjs';
import { contract, createPortableFixture, frame, header } from './fixtures/portable-record.mjs';

const original = 'original';
const strict = { ...contract, version: 2, archiveProtocol: 9, storeHistoryMode: 'dense', checkpointTakeover: true,
  checkpointRetention: true, historyRequirement: { commits: 3 }, storage: true };
const options = { contract: strict, storeHistoryDurationMs: 1000, retentionSteps: 64,
  initial: { ...header.initial, store: { count: 0 }, storage: { score: 0 } } };

function database(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  return adaptPlaytestDatabase(sqlite);
}

const tick = (step, count = step, write = true) => ({ ...frame(step, { count }), storage: { score: step },
  storeCommits: write ? [{ reason: 'change', timestamp: step }] : [] });
function append(archive, first, last, make = tick, path = original) {
  for (let start = first; start <= last; start += 64)
    archive.append(path, Array.from({ length: Math.min(64, last - start + 1) }, (_, i) => make(start + i)));
}

test('only a fixed, declared v2 three-commit window can discard strict Store history', t => {
  assert.equal(supportsPlaytestRetention(strict), true);
  for (const change of [{ version: 1 }, { historyRequirement: { commits: 2 } }, { historyRequirement: 'full' },
    { checkpointTakeover: undefined }, { checkpointRetention: undefined }, { variableDelta: true, inputFrames: true }])
    assert.equal(supportsPlaytestRetention({ ...strict, ...change }), false);
  for (const storeHistoryDurationMs of [0, undefined])
    assert.throws(() => PlaytestArchive.create(database(t), { ...header, ...options, storeHistoryDurationMs }), /retention/);
  const full = PlaytestArchive.create(database(t), { ...header, ...options, retentionSteps: undefined });
  assert.throws(() => full.append(original, [tick(1)], 64), /fixed recording window/);
  full.append(original, [tick(1)]);
  full.finish(original, 'complete');
  assert.equal(full.continuationExpectation(original, 1).intent, 'append');
});

test('visibility advances without pruning and a stale bookmark cannot expose hidden IDs, feedback or history', async t => {
  const db = database(t);
  const a = await createPortableFixture(db, 9, options);
  append(a, 1, 192);
  const at = a.frameTarget(original, 128);
  const note = a.addFeedback(original, 128, 'old', at.frameId);
  a.setExportedPlayhead(at);
  assert.equal(a.replayStart, 68);
  assert.equal(a.visibleStart, 128);
  assert.equal(a.recoveryFor(original, 128), undefined);
  assert.throws(() => retainedPlaytestSource(a, original, 128, false), /recoverable checkpoint/);
  assert.equal(retainedPlaytestSource(a, original, 128, true).frameId, at.frameId);
  assert.equal(a.recoveryFor(original, 128, at.frameId, a.revision, true).frameId, at.frameId);
  const rev = a.revision;
  a.append(original, [tick(193)]);
  const reopened = PlaytestArchive.open(db);
  await reopened.validatePortable();
  assert.equal(reopened.paths()[0].visibleStart, 129);
  assert.equal(reopened.replayStart, 68);
  assert.equal(reopened.exportedPlayhead(), undefined);
  assert.equal(reopened.clipCheckpoint(), undefined);
  assert.throws(() => reopened.feedbackById(original, note.feedbackId), { code: 'feedback_unavailable' });
  for (const read of [
    () => reopened.frames(original, 128, 129),
    () => reopened.frameTarget(original, 128),
    () => reopened.frameTarget(original, undefined, at.frameId),
    () => reopened.checkpointStoreHistory(original, 128),
    () => reopened.recoveryFor(original, 128),
    () => reopened.queryFrame(original, 128, 'count'),
  ]) assert.throws(read, { code: 'frame_unavailable' });
  assert.throws(() => reopened.recoveryFor(original, 193, undefined, rev), { code: 'not_ready' });
  const end = reopened.frameTarget(original, 193);
  const recovered = reopened.recoveryFor(original, 193, end.frameId, reopened.revision);
  assert.equal(recovered.frameId, at.frameId);
  assert.deepEqual(retainedPlaytestSource(reopened, original, 193, false), recovered);
  assert.throws(() => retainedPlaytestSource(reopened, original, 128, true), { code: 'frame_unavailable' });
  assert.equal(recovered.coverage.fromStep, 68);
  assert.equal(recovered.coverage.entries, 61);
  assert.deepEqual(reopened.checkedReplayFrames(original, 68, 68, end), [tick(68)]);
  assert.equal(JSON.parse(reopened.checkpointStoreHistory(original, 129)).coverage.fromStep, 69);
  await assert.rejects(reopened.extractClip(database(t), original, 129, 193, { replayPrefix: true }), { code: 'prefix_unavailable' });
  reopened.finish(original, 'complete');
  assert.equal(reopened.replayStart, 69);
  assert.equal(reopened.visibleStart, 129);
  assert.equal(reopened.frameTarget(original, 193).frameId, end.frameId);
  for (const n of [69, 128, 129, 193]) {
    db.exec('SAVEPOINT before_damage');
    db.exec('DELETE FROM frame_ids WHERE path=? AND step=?', original, n);
    await assert.rejects(PlaytestArchive.open(db).validateRecording(), /identity/);
    db.exec('ROLLBACK TO before_damage; RELEASE before_damage');
  }
});

test('a sparse baseline needs a second, independently usable recovery checkpoint', async t => {
  for (const mode of ['periodic', 'isolated', 'simultaneous']) {
    const db = database(t);
    const simultaneous = mode === 'simultaneous';
    const a = await createPortableFixture(db, 9, { ...options,
      contract: simultaneous ? { ...strict, inputFrames: true } : strict });
    let count = 0;
    const rows = [];
    for (let n = 1; n <= 192; n++) {
      const write = mode === 'isolated' ? [65, 126, 127, 128].includes(n) : n % 4 === 1;
      if (write) count = n;
      if (!simultaneous) rows.push(tick(n, count, write));
      else for (let j = 0; j < (n % 4 ? 1 : 3); j++) rows.push({ ...tick(rows.length + 1, count, !j && write),
        kind: j ? 'input-only' : 'tick', simulationStep: n, inputTimeMs: rows.length });
    }
    append(a, 1, rows.length, n => rows[n - 1]);
    a.finish(original, 'complete');
    const b = PlaytestArchive.open(db);
    await b.validatePortable();
    assert.equal(b.visibleStart, simultaneous ? 190 : 128);
    if (mode === 'isolated') {
      assert.equal(b.checkpointStoreHistoryReceipt(original, 128).coverage.entries, 4);
      assert.equal(b.replayStart, 0);
    } else {
      assert.equal(b.replayStart, simultaneous ? 97 : 65);
      const r = b.recoveryFor(original, rows.length);
      assert.equal(r.frame.step, simultaneous ? 187 : 125);
      assert.equal(r.coverage.entries, 16);
      if (simultaneous) assert.equal(b.replayFrames(original, 157, 157)[0].simulationStep, 105);
    }
  }
});

test('all input-only frames at a simulation boundary remain visible', async t => {
  const a = await createPortableFixture(database(t), 9, { ...options, retentionSteps: 600,
    storeHistoryDurationMs: 11_000, contract: { ...strict, inputFrames: true } });
  const make = n => ({ ...tick(n), kind: n === 2 || n === 3 ? 'input-only' : 'tick',
    inputTimeMs: n, simulationStep: Math.max(1, n - 2) });
  append(a, 1, 603, make);
  const decoded = t.mock.method(a, 'validArchivedFrame');
  assert.equal(a.visibleStart, 1);
  assert.equal(decoded.mock.callCount(), 0, 'looking up the window must not rebuild Store deltas');
  decoded.mock.restore();
  assert.equal(a.recentCaptureStart(original, 1, 603, 600), 1);
  assert.deepEqual(a.feedbackRange(original, 2, 0, 0), { first: 1, last: 3 });
  assert.deepEqual(a.feedbackRange(original, 2, 0, 0, true), { first: 1, last: 2 });
  a.append(original, [make(604)]);
  assert.equal(a.visibleStart, 4);
  assert.equal(a.replayStart, 0);
});

test('strict descendants share the original window even if the intermediate parent resumes', async t => {
  const db = database(t);
  const a = await createPortableFixture(db, 9, options);
  append(a, 1, 192);
  a.finish(original, 'complete');
  a.forkAndAppendFirst('child', original, 160, tick(161));
  append(a, 162, 220, tick, 'child');
  a.finish('child', 'complete');
  a.createBranch('nested', { timeline: 'child', step: 200 });
  const nested = PlaytestArchive.open(db);
  const anchor = nested.frameTarget('child', 200);
  await nested.prepareContinuationCapture('child', { from: 220, window: 0 });
  for (const state of ['recording', 'interrupted']) {
    if (state === 'interrupted') nested.finish('child', state);
    const reopened = PlaytestArchive.open(db);
    await reopened.validatePortable();
    assert.equal(reopened.replayStartFor('nested'), 68);
    assert.equal(reopened.visibleStartFor('nested'), 128);
    assert.equal(reopened.recoveryFor('nested', 200, anchor.frameId).frame.step, 128);
    assert.equal(reopened.frameTarget('nested', 200).frameId, anchor.frameId);
    assert.throws(() => reopened.prepareFork('child', 200), { code: 'not_ready' });
    assert.throws(() => reopened.forkAndAppendFirst('blocked', 'child', 200, tick(201)), { code: 'not_ready' });
    assert.equal(reopened.paths().length, 3);
    reopened.prepareFork('nested', 200);
  }
  db.exec("UPDATE path_retention SET first=69 WHERE path='nested'");
  assert.throws(() => PlaytestArchive.open(db), /Invalid strict rolling timeline/);
  db.exec("UPDATE path_retention SET first=68 WHERE path='nested'");
  db.exec("UPDATE paths SET cut=127 WHERE id='nested'");
  assert.throws(() => PlaytestArchive.open(db), /Invalid strict rolling timeline/);
});

test('a completed strict source stays immutable after child edits and deletion', async t => {
  const db = database(t);
  const a = await createPortableFixture(db, 9, options);
  append(a, 1, 192);
  assert.throws(() => a.fork('early', original, 188), { code: 'not_ready' });
  a.finish(original, 'complete');
  const saved = a.frameTarget(original, 192);
  assert.throws(() => a.prepareFork(original, 127), { code: 'frame_unavailable' });
  const old = a.continuationExpectation(original, 128);
  assert.equal(old.intent, 'fork');
  const origin = { captureId: 1, run: { ...header.recordingRun, runId: 'forked' } };
  assert.equal(a.branchWindow(), 0);
  assert.throws(() => a.continueAndAppendFirst(old, 'child', tick(129), origin, 64), /entire suffix/);
  assert.equal(a.continueAndAppendFirst(old, 'child', tick(129), origin, 0).path, 'child');
  assert.throws(() => a.append('child', [tick(130)], 64), /original timeline only/);
  append(a, 130, 800, tick, 'child');
  a.finish('child', 'complete');
  const b = PlaytestArchive.open(db);
  await b.validatePortable();
  assert.equal(b.visibleStartFor('child'), 128);
  assert.equal(b.replayStartFor('child'), 68);
  assert.equal(b.recoveryFor('child', 800).frame.step, 128);
  b.addFeedback('child', 128, 'child note', b.frameTarget('child', 128).frameId, 'child-note');
  b.createBranch('grandchild', { timeline: 'child', step: 128 });
  b.addFeedback('child', 128, 'late note', b.frameTarget('child', 128).frameId, 'late-note');
  assert.equal(b.feedbackById('grandchild', 'child-note').text, 'child note');
  assert.equal(b.feedbackById('grandchild', 'late-note').text, 'late note');
  assert.throws(() => b.feedbackById(original, 'child-note'), { code: 'feedback_unavailable' });
  b.deleteBranch(b.planBranchDeletion('grandchild'));
  assert.throws(() => b.frameTarget('child', undefined, saved.frameId), { code: 'frame_unavailable' });
  await assert.rejects(b.prepareContinuationCapture('child', { from: 130, window: 64 }), /entire suffix/);
  assert.equal(b.frameTarget('child', 800).frame.step, 800);
  b.truncateBranch(b.planBranchTruncation('child', 135));
  b.deleteBranch(b.planBranchDeletion('child'));
  assert.throws(() => b.planBranchTruncation(original, 190), /immutable/);
  await assert.rejects(b.prepareContinuationCapture(original), /immutable/);
  assert.equal(b.continuationExpectation(original, 192).intent, 'fork');
  assert.equal(b.frameTarget(original, 192).frameId, saved.frameId);
  assert.equal(b.paths().length, 1);
});

test('reparenting a strict descendant preserves its checkpoint, KV, identity and private history', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'playtest-nested-'));
  const file = join(directory, 'nested.godotrecord');
  let sqlite = new DatabaseSync(file);
  t.after(async () => {
    if (sqlite.isOpen) sqlite.close();
    await rm(directory, { recursive: true, force: true });
  });
  let a = await createPortableFixture(adaptPlaytestDatabase(sqlite), 9, options);
  append(a, 1, 192);
  a.finish(original, 'complete');
  const digest = await a.logicalTimelineDigest(original, 192);
  a.forkAndAppendFirst('child', original, 160, tick(161));
  append(a, 162, 220, n => tick(n, n === 201 ? 9001 : n), 'child');
  a.finish('child', 'complete');
  const cut = a.frameTarget('child', 200);
  a.forkAndAppendFirst('grand', 'child', 200, tick(201), undefined, cut.frameId);
  append(a, 202, 225, tick, 'grand');
  a.finish('grand', 'complete');
  assert.equal(a.continuationExpectation('child', 199).intent, 'fork');
  assert.throws(() => a.planBranchTruncation('child', 199), { code: 'E_PLAYTEST_SUFFIX_OCCUPIED' });
  assert.equal(a.continuationExpectation('child', 200).intent, 'replace');
  const shared = a.frameTarget('child', 165);
  a.addFeedback('child', 165, 'inherited', shared.frameId, 'inherited');
  a.addFeedback('grand', 165, 'private', shared.frameId, 'private');
  a.createBranch('sibling', { timeline: 'child', step: 180 });
  const paths = a.paths();
  assert.throws(() => a.deleteBranch(a.planBranchDeletion('child')), { code: 'not_ready' });
  assert.deepEqual(a.paths(), paths);
  assert.throws(() => a.feedbackById('sibling', 'private'), { code: 'feedback_unavailable' });
  a.deleteBranch(a.planBranchDeletion('sibling'));
  const wrong = checkpoint(a, 'child', 202);
  const before = [200, 202, 225].map(step => checkpoint(a, 'grand', step));
  assert.deepEqual(before[1][0], wrong[0]);
  assert.notEqual(before[1][3].expectedFrameId, wrong[3].expectedFrameId);
  const recovery = a.recoveryFor('grand', 202);
  a.checkoutBranch('grand');
  a.setExportedPlayhead({ timeline: 'grand', step: 200, frameId: cut.frameId });
  const previous = a.planBranchTruncation('grand', 202, true);
  a.deleteBranch(a.planBranchDeletion('child'));
  assert.throws(() => a.truncateBranch(previous), { code: 'E_PLAYTEST_HEAD_CHANGED' });
  sqlite.close();
  sqlite = new DatabaseSync(file);
  a = PlaytestArchive.open(adaptPlaytestDatabase(sqlite));
  await a.validatePortable();
  assert.equal(a.resolveTimeline(), 'grand');
  assert.equal(a.exportedPlayhead().frameId, cut.frameId);
  assert.deepEqual(a.frameTarget('grand', 165, shared.frameId).frame, shared.frame);
  for (const id of ['inherited', 'private']) assert.equal(a.feedbackById('grand', id).text, id);
  assert.deepEqual(await a.logicalTimelineDigest(original, 192), digest);
  assert.deepEqual(a.recoveryFor('grand', 202), recovery);
  for (const [frame, step, , options] of before) {
    assert.deepEqual(a.frameTarget('grand', step, options.expectedFrameId).frame, frame);
    assert.equal(a.checkpointStoreHistory('grand', step, options.expectedFrameId), options.history);
  }
  assert.throws(() => a.frameTarget('grand', 202, wrong[3].expectedFrameId), { code: 'frame_unavailable' });
  const [frame, end, read, correct] = checkpoint(a, 'grand', 202);
  const { session, store } = driver(t, { game: strict, retention: 1000 });
  await assert.rejects(session.restore(frame, end, read, { ...correct, history: wrong[3].history }), /invalid-checkpoint-history/);
  await session.restore(frame, end, read, correct);
  const h = store.storeHistory;
  assert.equal(h.getFrameInfoAt(h.getCurrentFrameIndex() - 1).state.count, 201);
});

test('a failed physical cut rolls back the batch, and a retry never cuts twice', async t => {
  const db = database(t);
  const a = await createPortableFixture(db, 9, options);
  append(a, 1, 191);
  const revision = a.revision;
  const root = a.frameTarget(original, 128);
  const exec = db.exec;
  const fail = t.mock.method(db, 'exec', (sql, ...args) => {
    if (sql.startsWith('INSERT INTO path_retention')) throw Error('cut failed');
    return exec(sql, ...args);
  });
  assert.throws(() => a.append(original, [tick(192)]), /cut failed/);
  fail.mock.restore();
  assert.equal(a.revision, revision);
  const b = PlaytestArchive.open(db);
  await b.validatePortable();
  assert.equal(b.paths()[0].through, 191);
  assert.equal(b.replayStart, 4);
  assert.equal(b.frameTarget(original, 128).frameId, root.frameId);
  b.append(original, [tick(192)]);
  assert.equal(b.replayStart, 68);
  const committed = b.revision;
  b.append(original, [tick(192)]);
  assert.equal(b.revision, committed);
});

function runtime(t, { contract, initial, storeHistoryDurationMs }, step) {
  const identity = {}, receiver = new CaptureEventReceiver(), events = [];
  let listener, serial = 0;
  const worker = createWorkerPlaytest('capture', {
    status: () => ({ identity, ready: true }), startupComplete: () => true,
    post: event => receiver.deliver(identity, event, data => listener({ type: 'project', runId: 'test', data })),
  });
  const session = new PlaytestSession({
    subscribe(fn) { listener = fn; return () => {}; },
    command: data => worker.command(data, (_, message) => game.command(message)),
  }, 'test');
  t.after(() => session.close());
  const store = new ControlledPlaytestStore(contract.stateVersion, initial.store, undefined, {
    storage: initial.storage, maxHistoryDuration: storeHistoryDurationMs,
  });
  const game = new PlaytestController({
    store, contract, staged: { apply() {} }, pause() {},
    advance(n) { step(store, n); }, applyInput() { step(store, 0); },
    restore: { validate: () => true, rebuild: () => true, present() {} },
    observe: () => ({ native: {}, assertions: { reached: true } }),
    publish(data) {
      const sent = worker.event(data, '', identity);
      if (data.afterDraw) queueMicrotask(() => worker.rendered(++serial, serial, 1));
      return sent;
    },
  });
  session.subscribe(e => events.push(e));
  game.ready();
  const clock = n => ({ physicsFrame: n + 1, iteration: n + 1, rendersBeforeStep: 0 });
  game.postStep(clock(0));
  return { events, session, advance(n) { game.advance(1 / 60); game.postStep(clock(n)); } };
}

function largeState(t, boundary, drift) {
  return runtime(t, options, (store, n) => {
    store.commitChange('change', state => {
      state.count = n === drift ? 0 : n;
      if (n === boundary + 1) state.pad = 'x'.repeat(160 * 1024);
    });
    store.writeStorage('score', n);
  });
}

async function write(run, first, last, save, input = () => ({})) {
  const flags = { manual: true, rolling: true, compareCommits: true };
  const ack = first === 1 ? await run.session.send('record', flags)
    : await run.session.send('takeover', { ...flags, inputHandoff: 'script', step: first - 1, positionId: 0 });
  for (let n = first; n <= last; n++) {
    const args = input(n);
    const settled = run.session.captureStep({ steps: 1, ...args },
      first === 1 ? undefined : { fromStep: n - 1, takeoverRequest: ack.request });
    if (!args.inputOnly) run.advance(n);
    assert.equal((await settled).step, n);
    save(run.events.findLast(event => event.kind === 'frame').frame);
  }
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('large Store histories can replay from a hidden checkpoint past 36,000 across a cold branch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'playtest-strict-'));
  let sqlite;
  t.after(async () => { sqlite?.close(); await rm(dir, { recursive: true, force: true }); });
  function open() {
    sqlite?.close();
    sqlite = new DatabaseSync(join(dir, 'rolling.db'));
    return adaptPlaytestDatabase(sqlite);
  }
  const boundary = 36_032, end = boundary + 128;
  const start = largeState(t, boundary);
  const source = await createPortableFixture(open(), 9, { ...options, initial: start.events[0].initial });
  // A compact synthetic prefix gets the Controller to the long-recording boundary.
  append(source, 1, boundary);
  const anchor = source.frameTarget(original, boundary);
  await start.session.restore(anchor.frame, boundary, async () => [], {
    history: source.checkpointStoreHistory(original, boundary, anchor.frameId), expectedFrameId: anchor.frameId, compareCommits: true,
  });
  await write(start, boundary + 1, end, row => source.append(original, [row]));
  source.finish(original, 'complete');
  const reopened = PlaytestArchive.open(open());
  await reopened.validatePortable();
  assert.equal(reopened.replayStart, 35_972);
  assert.equal(reopened.visibleStart, 36_096);
  for (const n of [reopened.visibleStart, end]) {
    const { coverage } = reopened.checkpointStoreHistoryReceipt(original, n);
    assert.equal(coverage.status, 'partial');
    assert.equal(coverage.entries, 51);
  }
  async function replay(archive, path, target, drift) {
    const at = archive.frameTarget(path, target);
    const revision = archive.revision;
    const r = archive.recoveryFor(path, target, at.frameId, revision);
    assert.equal(r.frameId, anchor.frameId);
    assert.equal(r.coverage.entries, 61);
    const run = largeState(t, boundary, drift);
    await run.session.restore(r.frame, target,
      async (first, last) => archive.checkedReplayFrames(path, first, last, at, revision),
      { history: r.history, expectedFrameId: r.frameId, compareCommits: true });
    await run.session.send('resume');
    for (let n = boundary + 1; n <= target; n++) {
      await flush();
      run.advance(n);
      if (run.events.at(-1).kind === 'replay-ended') break;
    }
    await flush();
    const last = run.events.at(-1);
    if (drift) {
      assert.equal(last.reason, 'diverged');
      assert.equal(last.step, drift);
      assert.equal(last.verifiedThrough, drift - 1);
    } else {
      assert.equal(last.kind, 'parked');
      assert.equal(last.step, target);
      assert.equal(last.frame.storage.score, target);
    }
    return run;
  }
  const parked = await replay(reopened, original, end);
  const tail = reopened.frameTarget(original, end);
  await write(parked, end + 1, end + 3, row => {
    if (row.step === end + 1) reopened.forkAndAppendFirst('child', original, end, row, undefined, tail.frameId, 0);
    else reopened.append('child', [row], false);
  });
  reopened.finish('child', 'complete');
  const child = PlaytestArchive.open(open());
  await child.validatePortable();
  assert.equal(child.frameTarget(original, end).frameId, tail.frameId);
  await replay(child, 'child', end + 3);
  await replay(child, 'child', end + 3, end + 1);
});

for (const shared of [false, true]) test(`archive Worker binds audits and recovery to a revision (shared=${shared})`, async t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const db = adaptPlaytestDatabase(sql);
  const a = await createPortableFixture(db, 9, options);
  append(a, 1, 192);
  a.finish(original, 'complete');
  const anchor = a.frameTarget(original, 128);
  a.setExportedPlayhead(anchor);
  const engine = await a.asset('engine.wasm');
  if (shared) db.exec("UPDATE assets SET encoding='shared', bytes=x'' WHERE path='engine.wasm'");
  const name = '/' + crypto.randomUUID() + '.godotrecord';
  const old = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let cacheReads = 0, packReads = 0;
  const directory = { values: () => [], getDirectoryHandle: async () => directory,
    async getFileHandle(hash) {
      assert.equal(hash, engine.sha256);
      cacheReads++;
      return { getFile: async () => new Blob([engine.bytes]) };
    } };
  Object.defineProperty(globalThis, 'navigator', { value: { storage: { getDirectory: async () => directory } }, configurable: true });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'navigator', old);
    else delete globalThis.navigator;
  });
  // Use SQLite for all archive operations. Only the Worker transport and OPFS handle are simulated.
  class Handle {
    close() {}
    transaction(read) {
      sql.exec('BEGIN');
      try { return read(); } finally { sql.exec('END'); }
    }
    exec(query) { if (typeof query === 'string') sql.exec(query); else db.exec(query.sql, ...query.bind); }
    selectValue(query) { return Object.values(db.one(query))[0]; }
    selectObject(query, args = []) {
      const row = db.one(query, ...args);
      if (row?.bytes && row.path.startsWith('packs/')) packReads++;
      return row;
    }
    selectObjects(query, args = []) { return db.all(query, ...args); }
  }
  function connect() {
    let listener;
    const scope = { postMessage(data) { listener({ data }); } };
    servePlaytestArchive(scope, '', async () => ({
      installOpfsSAHPoolVfs: async () => ({ OpfsSAHPoolDb: Handle, getFileNames: () => [name] }),
    }));
    const store = new BrowserPlaytestStore({
      addEventListener(type, callback) { if (type === 'message') listener = callback; },
      postMessage(data) { scope.onmessage({ data: structuredClone(data) }); },
      terminate() {},
    });
    t.after(() => store.close());
    return store;
  }
  const audit = t.mock.method(PlaytestArchive.prototype, 'auditFrames');
  const store = connect();
  const { summary, target } = await store.reopenFullArchive(name, a.header);
  assert.equal(target.step, 192);
  assert.equal(summary.retainedFrom, 68);
  assert.equal(summary.visibleStart, 128);
  assert.equal(summary.paths[0].visibleStart, 128);
  const at = { timeline: original, step: 128, frameId: anchor.frameId };
  const selected = await store.reopenFullArchive(name, a.header, at);
  assert.equal(selected.target.frameId, at.frameId);
  assert.equal(audit.mock.callCount(), 1, 'selecting a frame on the same revision does not rescan the recording');
  await store.requireExecution(name);
  assert.equal(packReads, 1);
  assert.equal(cacheReads, shared ? 3 : 0);
  assert.equal(await store.recoveryFor(name, at, undefined, summary.revision), undefined);
  assert.equal((await store.recoveryFor(name, at, undefined, summary.revision, true)).frameId, at.frameId);
  await assert.rejects(store.recoveryFor(name, at, undefined, crypto.randomUUID(), true), /revision/);
  await assert.rejects(store.frameTarget(name, { timeline: original, step: 127 }), { code: 'frame_unavailable' });
  a.addFeedback(original, 128, 'new revision');
  await store.reopenFullArchive(name, a.header);
  assert.equal(audit.mock.callCount(), 2);
  db.exec('DELETE FROM frame_ids WHERE path=? AND step=?', original, 100);
  await assert.rejects(connect().reopen(name), /identity/);
});

test('the first frame and a gesture in flight are never promoted to an independent root', async t => {
  const first = await createPortableFixture(database(t), 9, options);
  append(first, 1, 125);
  first.finish(original, 'complete');
  assert.equal(first.checkpointStoreHistoryReceipt(original, 61).coverage.fromStep, 1);
  assert.equal(first.replayStart, 0);
  const down = { device: 'touch', id: -7, phase: 'down', x: 0.1, y: 0.1 };
  const event = value => ({ kind: 'external', name: 'playtest-pointer', value });
  for (const phase of ['active', 'delivered', 'pending']) {
    const archive = await createPortableFixture(database(t), 9, {
      ...options, contract: { ...strict, pointers: true }, initial: { ...options.initial, pointers: [] },
    });
    const press = phase === 'pending' ? 69 : 67;
    const release = phase === 'delivered' ? 68 : 70;
    append(archive, 1, 192, step => {
      const row = tick(step);
      row.pointers = step >= press && step < release ? [down] : [];
      if (step === press) row.effects = [event(down)];
      if (step === release) row.effects = [event({ ...down, phase: 'up' })];
      if (phase === 'pending' && step === 68) row.checkpoint.pending = [event(down)];
      return row;
    });
    archive.finish(original, 'complete');
    assert.equal(archive.replayStart, 4, phase);
    assert.equal(archive.visibleStart, 128);
    assert.equal(archive.recoveryFor(original, 192).frame.step, 64);
    await archive.validatePortable();
  }
});

test('strict rolling cuts only at crossed batch boundaries, plus a final partial window', async t => {
  const a = await createPortableFixture(database(t), 9, { ...options, retentionSteps: 600, storeHistoryDurationMs: 10_000 });
  append(a, 1, 1344);
  const roots = [];
  let previous = a.replayStart;
  for (let n = 1345; n <= 1600; n++) {
    a.append(original, [tick(n)]);
    if (a.replayStart !== previous) {
      roots.push([n, a.replayStart]);
      previous = a.replayStart;
    }
  }
  assert.deepEqual(roots, [[1408, 208], [1472, 272], [1536, 336], [1600, 400]]);
  assert.equal(a.visibleStart, 1000);
  append(a, 1601, 1801);
  assert.equal(a.replayStart, 592);
  a.finish(original, 'complete');
  assert.equal(a.replayStart, 601);
  assert.equal(a.visibleStart, 1201);
});

test('a 36,001-frame archive can replay its early visible target from zero and fork', async t => {
  const db = database(t), start = largeState(t, 0);
  const a = await createPortableFixture(db, 9, { ...options, initial: start.events[0].initial, retentionSteps: 36_000 });
  const rows = [];
  await write(start, 1, 63, row => rows.push(row));
  a.append(original, rows);
  append(a, 64, 36_001);
  a.finish(original, 'complete');
  const b = PlaytestArchive.open(db);
  assert.deepEqual([b.replayStart, b.visibleStart], [0, 1]);
  assert.equal(b.checkpointStoreHistoryReceipt(original, 63).coverage.entries, 51);
  const run = largeState(t, 0), at = b.frameTarget(original, 63);
  const read = async (first, last) => b.checkedReplayFrames(original, first, last, at);
  await assert.rejects(run.session.prepare(b.header, 36_001, 63, read), /outside the recorded prefix/);
  await run.session.prepare(b.header, 63, 63, read, { compareCommits: true });
  for (let step = 1; step <= 63; step++) { await flush(); run.advance(step); }
  await flush();
  assert.equal(run.events.at(-1).kind, 'parked');
  assert.equal(run.events.at(-1).frame.storage.score, 63);
  await write(run, 64, 64, row => b.forkAndAppendFirst('early', original, 63, row, undefined, at.frameId));
  assert.equal(b.frameTarget('early', 64).frame.storage.score, 64);
  assert.equal(b.frameTarget(original, 36_001).frame.storage.score, 36_001);
});

test('an 11-second Store restores 132 history entries across the hidden input of a 10-second recording', async t => {
  const project = { ...options, contract: { ...strict, pointers: true, inputFrames: true },
    initial: { ...options.initial, store: { v: 0, obj: { x: 1 }, score: 0, ups: 0 } },
    storeHistoryDurationMs: 11_000, retentionSteps: 600 };
  const pointer = phase => ({ inputOnly: true, inputTimeMs: 0, pointers: [{ device: 'touch', id: -7, phase, x: 0.5, y: 0.5 }] });
  const launch = () => runtime(t, project, (store, n) => {
    if (n === 1) store.commitChange('mark', state => { state.mark = 1; });
    for (const { phase } of store.pointerEvents()) {
      if (phase === 'down') {
        for (let i = 1; i <= 129; i++) store.commitChange('write', state => { state.v = i; });
        store.commitChange('replace', state => { state.obj = { x: 1 }; });
      } else if (phase === 'up') {
        const h = store.storeHistory;
        const score = h.getFrameInfoAt(h.getCurrentFrameIndex() - 3).state.v;
        store.commitChange('release', state => { state.score = score; state.ups++; });
        store.writeStorage('score', score);
      }
    }
  });
  const db = database(t), live = launch(), rows = [];
  const a = await createPortableFixture(db, 9, { ...project, initial: live.events[0].initial });
  await write(live, 1, 603, row => rows.push(row), n => n === 2 ? pointer('down') : {});
  assert.equal(rows[1].storeCommits.length, 130);
  assert.equal(rows[1].simulationStep, rows[0].simulationStep);
  append(a, 1, 603, step => rows[step - 1]);
  a.finish(original, 'complete');
  const b = PlaytestArchive.open(db);
  assert.deepEqual([b.replayStart, b.visibleStart], [0, 3]);
  assert.throws(() => b.frameTarget(original, 2), { code: 'frame_unavailable' });
  for (const step of [3, 603]) {
    const at = b.frameTarget(original, step), path = 'from-' + step;
    const { history, coverage } = b.checkpointStoreHistoryReceipt(original, step);
    assert.equal(coverage.entries, 132);
    const run = launch(), tail = [];
    await run.session.restore(at.frame, step, async () => [], { history, expectedFrameId: at.frameId, compareCommits: true });
    await write(run, step + 1, step + 608, row => tail.push(row), n => n === step + 1 ? pointer('up') : {});
    assert.equal(tail[0].storage.score, 127);
    b.forkAndAppendFirst(path, original, step, tail[0], undefined, at.frameId);
    append(b, step + 2, step + 608, n => tail[n - step - 1], path);
    b.finish(path, 'complete');
  }
  const reopened = PlaytestArchive.open(db);
  await reopened.validatePortable();
  for (const step of [3, 603]) {
    const path = 'from-' + step;
    assert.equal(reopened.visibleStartFor(path), 3);
    const { store, storage } = reopened.frameTarget(path, step + 608).frame;
    assert.deepEqual([store.score, store.ups, storage.score], [127, 1, 127]);
  }
});

test('SQLITE_FULL on the first branch frame preserves the confirmed original without an empty child', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'playtest-full-'));
  const file = join(dir, 'rolling.db');
  let sqlite = new DatabaseSync(file);
  t.after(async () => { sqlite.close(); await rm(dir, { recursive: true, force: true }); });
  const db = adaptPlaytestDatabase(sqlite);
  const a = await createPortableFixture(db, 9, options);
  append(a, 1, 192);
  a.finish(original, 'complete');
  const tail = a.frameTarget(original, 192), revision = a.revision;
  const digest = await a.timelineDigest(original, 192);
  // Bound this connection to the current file size. The new row must allocate overflow pages.
  db.exec('VACUUM');
  const pages = db.one('PRAGMA page_count').page_count;
  db.exec('PRAGMA max_page_count=' + pages);
  const row = tick(193);
  row.store.pad = 'x'.repeat(160 * 1024);
  assert.throws(() => a.forkAndAppendFirst('child', original, 192, row, undefined, tail.frameId),
    { code: 'ERR_SQLITE_ERROR', errcode: 13 });
  assert.equal(a.revision, revision);
  sqlite.close();
  sqlite = new DatabaseSync(file);
  const reopened = PlaytestArchive.open(adaptPlaytestDatabase(sqlite));
  await reopened.validatePortable();
  assert.equal(reopened.revision, revision);
  assert.deepEqual(reopened.paths().map(p => [p.id, p.state, p.through, p.retainedFrom, p.visibleStart]),
    [[original, 'complete', 192, 68, 128]]);
  assert.equal(reopened.frameTarget(original, 192).frameId, tail.frameId);
  assert.equal(await reopened.timelineDigest(original, 192), digest);
});
