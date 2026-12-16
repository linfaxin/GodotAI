// Exercise one immutable input through CLI, Agent and real browser SQLite, then
// verify branch metadata and IDs after a Chromium restart and a Node reopen.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createPlaygroundApi } from '../../apps/playground/src/playground-api.ts';
import { createDebugRecorder } from '../../apps/playground/src/debug-api.ts';
import { contract, createPortableFixture, frame, playing } from '../../packages/engine/test/fixtures/portable-record.mjs';
import { adaptPlaytestDatabase } from '../playtest-sqlite.mjs';
import { withOpfsStore } from './playtest-opfs-harness.mjs';

const script = fileURLToPath(new URL('../playtest-archive.mjs', import.meta.url));
const cli = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' }));
const tasks = [
  { taskId: 'head', op: 'query', at: { step: 2 }, field: '/count' },
  { taskId: 'back', op: 'diff', from: { step: 2 }, to: { step: 1 } },
  { taskId: 'outside', op: 'query', at: { step: 3 } },
  { taskId: 'forward', op: 'diff', from: { step: 1 }, to: { step: 2 } },
  { taskId: 'history', op: 'history', at: { step: 1 } },
];

await withOpfsStore(async ({ directory, files, launch, version }) => {
  const name = 'test.godotrecord', file = join(directory, name), plan = join(directory, 'plan.json');
  const db = new DatabaseSync(file);
  try {
    const archive = await createPortableFixture(adaptPlaytestDatabase(db), 9, {
      contract: { ...contract, storage: true, scopedStorage: true, storeHistoryMode: 'detailed' },
      initial: { ...playing(0), storage: { save: { score: 0 } } },
    });
    archive.append('original', [7, 13].map((count, index) => ({
      ...frame(index + 1, playing(count).store), storage: { save: { score: count } },
      storeCommits: [{ reason: 'advance', timestamp: index + 1 }],
    })));
    archive.finish('original', 'complete');
  } finally { db.close(); }
  files.set('/' + name, ['application/octet-stream', await readFile(file)]);
  await writeFile(plan, JSON.stringify(tasks));
  const expected = cli('frame', 'plan', file, '--plan-file', plan, '--compat');
  assert.deepEqual(expected.failures, ['back', 'outside']);
  const first = await launch();
  const { id: archiveId } = await first.evaluate(name => openRecord(name), name);
  const { api } = createPlaygroundApi(createDebugRecorder(), { playtestArchive: () => ({
    storePlan: input => first.evaluate(async ({ archiveId, tasks, ...options }) =>
      ({ archiveId, ...await store.storePlan(archiveId, tasks, undefined, options) }), input),
    historyPage: input => first.evaluate(async ({ archiveId, timeline, ...options }) =>
      ({ archiveId, ...await store.storeCommitPage(archiveId, timeline, options) }), input),
    createBranch: input => first.evaluate(async ({ archiveId, name, checkout, ...source }) => {
      if (!checkout) throw Error('Expected atomic checkout');
      return store.createAndCheckoutBranch(archiveId, name, source);
    }, input),
  }) });
  const request = { archiveId, tasks, compatibility: '1game', expectedRevision: expected.revision };
  const batch = await api.read_playtest_store_plan(request);
  assert.equal(batch.ok, false);
  assert.deepEqual(batch.result, { archiveId, ...expected });
  const frameId = expected.results[3].from.frameId;
  const page = await api.read_playtest_history_page({ archiveId, timeline: 'original', limit: 1 });
  assert.equal(page.result.commits[0].frameId, frameId);
  const next = await api.read_playtest_history_page({ archiveId, timeline: 'original', cursor: page.result.next });
  assert.equal(next.result.commits[0].store.count, 13);
  const fork = await api.create_playtest_branch({ archiveId, timeline: 'original', name: '  第一   条路线 ',
    checkout: true, frameId, expectedRevision: expected.revision });
  assert.equal(fork.ok, true, JSON.stringify(fork));
  const { head, revision } = fork.result;
  assert.equal(head.step, 1);
  assert.equal(head.frameId, frameId);
  assert.notEqual(revision, expected.revision);
  const stale = await api.read_playtest_store_plan(request);
  assert.equal(stale.ok, false);
  assert.equal(stale.result, undefined);
  const second = await launch();
  const state = await second.evaluate(async id => {
    await store.reopen(id);
    const branches = await store.branches(id);
    const file = (await store.exportSnapshot(id, null)).file;
    return { branches, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) };
  }, archiveId);
  const snapshot = join(directory, 'reopened.godotrecord');
  await writeFile(snapshot, Buffer.from(state.bytes));
  const reopened = cli('branches', snapshot);
  assert.deepEqual(reopened, state.branches);
  const created = reopened.branches.find(path => path.id === head.timeline);
  assert.equal(reopened.activeTimeline, head.timeline);
  assert.equal(created.label, '第一 条路线');
  assert.deepEqual(created.createdFrom, { timeline: 'original', step: 1, frameId, operation: 'archive' });
  assert.equal(cli('frame', 'storage', snapshot, '--step', '1', '--scope', 'save', '--key', 'score').value, 7);
  console.log(JSON.stringify({ browser: version(), tasks: expected.results.map(row => row.ok),
    coldReopen: true, staleRejected: true, checkedOut: created.label, score: 7 }));
});

// Three compact delta frames expand past the history budget. Reopen the actual
// OPFS database before reading to avoid testing an in-memory cache.
await withOpfsStore(async ({ directory, files, launch }) => {
  const name = 'dense.godotrecord', file = join(directory, name);
  const db = new DatabaseSync(file);
  const state = v => ({ v, body: 'x'.repeat(24 * 1024) });
  try {
    const archive = await createPortableFixture(adaptPlaytestDatabase(db), 9, {
      contract: { ...contract, archiveProtocol: 9, storeHistoryMode: 'dense', historyRequirement: { commits: 3 } },
      initial: { ...playing(0), store: state(0) }, storeHistoryDurationMs: 10_000,
    });
    for (let step = 1; step <= 3; step++) {
      const storeCommits = Array.from({ length: 129 }, (_, i) => ({
        reason: 'increment', timestamp: step, ...(i < 128 && {
          state: { kind: 'delta', json: JSON.stringify([['set', ['v'], (step - 1) * 129 + i + 1]]) },
        }),
      }));
      archive.append('original', [{ ...frame(step, state(step * 129)), storeCommits }]);
    }
    archive.finish('original', 'complete');
  } finally { db.close(); }
  files.set('/' + name, ['application/octet-stream', await readFile(file)]);
  const first = await launch();
  const { id } = await first.evaluate(name => openRecord(name), name);
  const second = await launch();
  const result = await second.evaluate(async id => {
    await store.reopen(id);
    const timeline = 'original';
    const { coverage } = await store.checkpointStoreHistoryReceipt(id, { timeline, step: 3 });
    const { results } = await store.storePlan(id, [1, 2, 3, 2].map((step, i) => ({
      taskId: 'task' + i, at: { timeline, step }, ...(i === 3 ? { op: 'query', field: '/v' } : { op: 'history' }),
    })));
    let cursor, pages = 0;
    const values = [];
    do {
      const page = await store.storeCommitPage(id, timeline, { cursor, limit: 128 });
      values.push(...page.commits.map(commit => commit.store.v));
      cursor = page.next;
      pages++;
    } while (cursor);
    return { coverage, values, pages, plan: results.map(r => [r.taskId, r.commits?.length ?? r.error?.code ?? r.value]) };
  }, id);
  assert.deepEqual(result.plan, [['task0', 129], ['task1', 129], ['task2', 'read_failed'], ['task3', 258]]);
  assert.equal(result.coverage.status, 'partial');
  assert.ok(result.coverage.reasons.includes('byte_limit'));
  assert.equal(result.pages, 4);
  assert.deepEqual(result.values, Array.from({ length: 387 }, (_, i) => i + 1));
  console.log(JSON.stringify({ dense: true, pages: result.pages, commits: result.values.length, plan: result.plan }));
});
