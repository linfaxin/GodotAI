import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { encodePlaytestStore } from '../dist/playtest/archive-store-codec.js';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';

const hash = '1'.repeat(64);
const state = count => ({ store: { count }, native: {}, assertions: { ok: true } });
function create(sql, db = adaptPlaytestDatabase(sql)) {
  const archive = PlaytestArchive.create(db, {
    buildKey: hash, artifactId: hash, releaseId: hash, descriptorHash: hash, candidateId: hash,
    recordingRun: { runId: 'page-run', workerId: 'worker', runConfigurationHash: hash },
    sourceRevision: 0, compiled: {}, packs: [hash], initial: state(0),
    contract: { version: 1, stateVersion: 'counter-v1', tickRate: 60, actions: ['advance'],
      assertions: { ok: 'invariant' }, checkpointVersion: 1, storeHistoryMode: 'detailed' },
  });
  archive.setProject('{}');
  return archive;
}
function frame(step, count) {
  const final = state((count === 0 ? step - 1 : step) * 100);
  const storeCommits = count === undefined ? undefined : Array.from({ length: count }, (_, index) => {
    const timestamp = step * 100 - count + index + 1;
    return { reason: 'increment', timestamp, ...(index === count - 1 ? {} : { state: encodePlaytestStore({ count: timestamp }, final.store) }) };
  });
  return { step, ...final, ...(storeCommits && { storeCommits }), input: [], held: [], effects: [],
    clock: { physicsFrame: step, iteration: step, rendersBeforeStep: 0 }, checkpoint: { timers: [], pending: [], heldOrder: [] } };
}

test('Store pages cover 8200 commits in either direction independently of checkpoint retention', t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const archive = create(sql);
  for (let step = 1; step <= 82; step++) archive.append('original', [frame(step, 100)]);
  archive.finish('original', 'complete');
  archive.createBranch('shared', { timeline: 'original', step: 82 });
  const { history, coverage } = archive.checkpointStoreHistoryReceipt('shared', 82);
  assert.deepEqual(coverage.reasons, ['entry_limit']);
  assert.equal(coverage.entries, 8192);
  assert.equal(coverage.fromStep, 1);
  assert.equal(JSON.parse(history).frames[0].state.count, 9);
  for (const direction of ['forward', 'backward']) {
    const result = [];
    let cursor;
    do {
      const open = PlaytestArchive.open(adaptPlaytestDatabase(sql));
      const page = open.storeCommitPage('shared', { limit: 71, direction, cursor });
      assert.equal(page.revision, archive.revision);
      assert.deepEqual(page.gaps, []);
      assert(page.commits.length <= 71);
      for (const entry of page.commits) {
        assert.equal(entry.store.count, (entry.step - 1) * 100 + entry.index + 1);
        assert.equal(entry.store.count, entry.timestamp);
        result.push(entry.store.count);
      }
      cursor = page.next;
      if (cursor) assert.equal(cursor.frameId, page.commits.at(-1).frameId);
    } while (cursor);
    if (direction === 'backward') result.reverse();
    assert.deepEqual(result, Array.from({ length: 8200 }, (_, i) => i + 1));
  }
});

test('cursor binds revision, recording, timeline, direction, frame identity, range and commit index', t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const archive = create(sql);
  archive.append('original', [frame(1, 5), frame(2, 2)]);
  archive.createBranch('shared', { timeline: 'original', step: 1 });
  const { next: cursor } = archive.storeCommitPage('original', { limit: 2 });
  assert.equal(cursor.index, 1);
  for (const overrides of [{ frameId: archive.frameTarget('original', 2).frameId }, { step: 2 }, { index: 10 }, { index: 0 },
    { recordingRunId: 'new' }, { direction: 'backward' }, { from: 1 }, { checksum: undefined }])
    assert.throws(() => archive.storeCommitPage('original', { cursor: { ...cursor, ...overrides } }), { code: 'not_ready' });
  for (const options of [{ direction: 'backward' }, { from: 1 }, { to: 1 }])
    assert.throws(() => archive.storeCommitPage('original', { cursor, ...options }), { code: 'not_ready' });
  assert.throws(() => archive.storeCommitPage('shared', { cursor }), { code: 'not_ready' });
  assert.throws(() => archive.storeCommitPage('original', { limit: 129 }));
  assert.throws(() => archive.storeCommitPage('original', { limit: 0 }));
  const next = archive.storeCommitPage('original', { cursor, limit: 1 });
  assert.equal(next.commits[0].index, 2);
  archive.addFeedback('original', 2, 'new revision');
  assert.throws(() => archive.storeCommitPage('original', { cursor }), { code: 'not_ready' });
});

test('history pages read ranges in both directions and preserve IDs across a fork', t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const db = adaptPlaytestDatabase(sql);
  const archive = create(sql, db);
  const range = (first, count) => Array.from({ length: count }, (_, i) => frame(first + i, 1));
  archive.append('original', range(1, 55));
  archive.finish('original', 'complete');
  archive.fork('fork', 'original', 55);
  archive.append('fork', range(56, 40));
  const ids = archive.frameList('fork', { from: 1, limit: 95 }).items.map(item => item.frameId);
  const one = t.mock.method(db, 'one'), all = t.mock.method(db, 'all');
  for (const direction of ['forward', 'backward']) {
    one.mock.resetCalls();
    all.mock.resetCalls();
    const page = archive.storeCommitPage('fork', { limit: 95, direction });
    assert.deepEqual(page.commits.map(c => c.frameId), direction === 'forward' ? ids : ids.toReversed());
    assert.equal(page.next, null);
    assert.ok(one.mock.callCount() + all.mock.callCount() < 24, 'avoid reading every frame and ID separately');
  }
});

test('searching for one previous commit reads idle frames in batches', t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const db = adaptPlaytestDatabase(sql);
  const archive = create(sql, db);
  for (let step = 1; step <= 128; step++)
    archive.append('original', [{ ...frame(step, step === 1 ? 1 : 0), store: { count: 100 } }]);
  const one = t.mock.method(db, 'one'), all = t.mock.method(db, 'all');
  const page = archive.storeCommitPage('original', { direction: 'backward', limit: 1 });
  assert.deepEqual(page.commits.map(c => c.step), [1]);
  assert.equal(page.next, null);
  assert.deepEqual(page.gaps, []);
  assert.ok(one.mock.callCount() + all.mock.callCount() < 24);
});

test('empty windows advance and distinguish unrecorded history from empty commits', t => {
  const sql = new DatabaseSync(':memory:');
  t.after(() => sql.close());
  const archive = create(sql);
  assert.equal(archive.storeCommitPage('original').next, null);
  for (let i = 1; i <= 270; i++) archive.append('original', [frame(i, i === 270 ? 1 : i % 2 ? undefined : 0)]);
  for (const direction of ['forward', 'backward']) {
    const gaps = [], ids = [];
    let cursor;
    do {
      const page = archive.storeCommitPage('original', { direction, cursor });
      gaps.push(...page.gaps);
      ids.push(...page.commits.map(c => c.step));
      cursor = page.next;
    } while (cursor);
    if (direction === 'backward') gaps.reverse();
    assert.deepEqual(gaps, Array.from({ length: 135 }, (_, i) => i * 2 + 1));
    assert.deepEqual(ids, [270]);
  }
});

test('CLI page cursor resumes mid-frame after an independent read-only reopen', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'history-pages-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'history.godotrecord');
  const sql = new DatabaseSync(file);
  try { create(sql).append('original', [frame(1, 4), frame(2, 4)]); } finally { sql.close(); }
  const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
  const read = (...args) => JSON.parse(execFileSync(process.execPath, [cli, 'frame', 'history-page', file, ...args], { encoding: 'utf8' }));
  const page = read('--limit', '3', '--direction', 'backward');
  assert.deepEqual(page.commits.map(c => c.index), [3, 2, 1]);
  const rest = read('--cursor', JSON.stringify(page.next));
  assert.deepEqual(rest.commits.map(c => c.index), [0, 3, 2, 1, 0]);
  assert.equal(rest.next, null);
});
