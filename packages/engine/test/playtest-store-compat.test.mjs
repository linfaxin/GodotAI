import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PlaytestArchive, correlateStoreResults } from '../dist/playtest/archive.js';
import { BrowserPlaytestStore } from '../dist/playtest/browser-store.js';
import { PlaytestWriteUnconfirmedError } from '../dist/playtest/recording.js';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';

const hash = 'a'.repeat(64);
const state = count => ({ store: { count }, native: {}, assertions: { won: false }, storage: { save: { score: count } } });
const frame = (step, count) => ({ ...state(count), step, input: [], held: [], effects: [],
  clock: { physicsFrame: step, iteration: step, rendersBeforeStep: step }, checkpoint: { timers: [], pending: [], heldOrder: [] } });
function fixture(t, schema = 8, filename = ':memory:') {
  const sqlite = new DatabaseSync(filename);
  t.after(() => { if (sqlite.isOpen) sqlite.close(); });
  const db = adaptPlaytestDatabase(sqlite);
  const archive = PlaytestArchive.create(db, {
    buildKey: hash, artifactId: hash, releaseId: hash, descriptorHash: hash, candidateId: hash,
    recordingRun: { runId: 'compat', workerId: 'test', runConfigurationHash: hash }, sourceRevision: 0,
    compiled: {}, packs: [hash], initial: state(0), contract: { version: 1, stateVersion: 'compat', tickRate: 60,
      actions: ['right'], assertions: { won: 'target' }, checkpointVersion: 1, storage: true, scopedStorage: true,
      ...(schema === 8 && { storeHistoryMode: 'detailed' }) },
  }, schema);
  archive.append('original', [frame(1, 7), frame(2, 13)]);
  archive.finish('original', 'complete');
  return { db, archive, sqlite };
}

const options = { compatibility: '1game' };
const tasks = [
  { taskId: 'head', op: 'query', at: { step: 2 }, field: '/count' },
  { taskId: 'back', op: 'diff', from: { step: 2 }, to: { step: 1 } },
  { taskId: 'missing', op: 'query', at: { step: 99 } },
  { taskId: 'next', op: 'diff', from: { step: 1 }, to: { step: 2 } },
];
for (const version of [7, 8]) {
  test('v' + version + ' legacy branch IDs cannot shadow a display name', t => {
    const { archive, db } = fixture(t, version);
    const { head } = archive.createAndCheckoutBranch('route');
    const revision = archive.revision;
    for (const create of [
      () => archive.createBranch('route', { timeline: 'original' }),
      () => archive.fork('route', 'original', 1),
      () => archive.forkAndAppendFirst('route', 'original', 1, frame(2, 42)),
    ]) {
      assert.throws(create, /Duplicate playtest branch name/);
      assert.equal(archive.revision, revision);
      assert.equal(PlaytestArchive.open(db).resolveTimeline(), head.timeline);
    }
    archive.forkAndAppendFirst('other', 'original', 1, frame(2, 42));
    assert.equal(PlaytestArchive.open(db).frameTarget('other', 2).frame.store.count, 42);
  });

  test('v' + version + ' explicit fork commits label, checkout, IDs and scoped KV together', t => {
    const { archive, db } = fixture(t, version);
    const source = archive.frameTarget('original', 1);
    archive.setExportedPlayhead(source);
    const head = archive.createAndCheckoutBranch('  默认    路线 ');
    assert.equal(head.head.step, 2);
    assert.equal(head.label, '默认 路线');
    assert.equal(head.activeTimeline, head.head.timeline);
    const { head: cut } = archive.createAndCheckoutBranch(' 甲 ', { timeline: 'original', frameId: source.frameId });
    assert.equal(cut.step, 1);
    assert.equal(cut.frameId, source.frameId);
    assert.equal(db.one('SELECT count(*) AS n FROM frames').n, 2);
    const opened = PlaytestArchive.open(db);
    assert.equal(opened.resolveTimeline(), cut.timeline);
    assert.equal(opened.frameTarget(cut.timeline, 1).frame.storage.save.score, 7);
    assert.equal(opened.branchState().branches.find(x => x.id === cut.timeline).label, '甲');
    for (const name of [' 默认  路线 ', '甲', ' ', '👁'.repeat(17), cut.timeline])
      assert.throws(() => opened.createAndCheckoutBranch(name));
    assert.equal(opened.resolveTimeline(), cut.timeline);
    assert.equal(opened.branchState().branches.length, 3);
    opened.checkoutBranch('original');
    opened.deleteBranch(opened.planBranchDeletion(cut.timeline));
    assert.notEqual(PlaytestArchive.open(db).createAndCheckoutBranch('甲').head.timeline, cut.timeline);
  });
}

test('a failed checkout cannot publish a partial fork or advance the revision', t => {
  const { archive, db } = fixture(t);
  const revision = archive.revision;
  const exec = db.exec.bind(db);
  db.exec = (sql, ...args) => {
    if (sql.startsWith('INSERT OR REPLACE INTO archive_checkout')) throw Error('checkout failed');
    return exec(sql, ...args);
  };
  assert.throws(() => archive.createAndCheckoutBranch('分支'), /checkout failed/);
  assert.equal(archive.revision, revision);
  assert.equal(archive.resolveTimeline(), 'original');
  assert.equal(archive.branchState().branches.length, 1);
  assert.equal(db.one("SELECT 1 FROM sqlite_schema WHERE name='branch_labels'"), undefined);
});

test('stable-ID plans correlate every task and distinguish same-millisecond archive edits', t => {
  t.mock.method(Date, 'now', () => Date.UTC(2026, 0, 2));
  const { archive } = fixture(t);
  const revision = archive.revision, updatedAt = archive.updatedAt;
  const result = archive.storePlan(tasks, undefined, { ...options, expectedRevision: revision });
  assert.equal(result.revision, revision);
  assert.equal(result.ok, false);
  assert.equal(result.correlation, 'taskId');
  assert.deepEqual(result.failures, ['back', 'missing']);
  assert.deepEqual(result.results.map(x => x.ok), [true, false, false, true]);
  assert.equal(result.results[0].timeline, 'original');
  assert.equal(result.results[0].frameId, archive.frameTarget('original', 2).frameId);
  assert.equal(result.results[3].from.frameId, archive.frameTarget('original', 1).frameId);
  assert.equal(result.results[3].changes[0].after, 13);
  assert.deepEqual(correlateStoreResults(tasks, [...result.results].reverse()).results, result.results);
  assert.throws(() => correlateStoreResults(tasks, result.results.slice(1)));
  assert.throws(() => correlateStoreResults(tasks, result.results.map(() => result.results[0])));
  assert.throws(() => archive.storePlan([tasks[0], tasks[0]]));
  assert.throws(() => archive.storePlan([{ op: 'query', at: { step: 1 } }], undefined, options));
  const legacy = archive.storePlan([{ op: 'diff', from: { step: 2 }, to: { step: 1 } }]);
  assert.equal(legacy.results[0].changes[0].after, 7);
  const fork = archive.createBranch('stay', { timeline: 'original', step: 1 });
  assert.equal(fork.activeTimeline, 'original');
  assert.notEqual(archive.revision, revision);
  assert.equal(archive.updatedAt, updatedAt);
  assert.throws(() => archive.storePlan(tasks, undefined, { expectedRevision: revision }), /revision/);
  assert.throws(() => archive.createAndCheckoutBranch('new', { expectedRevision: revision }), /revision/);
  const a = { timeline: 'stay', step: 1 }, b = { timeline: 'original', step: 2 };
  assert.throws(() => archive.diffFrames(a, b, '', options), /forward diff/);
  assert.equal(archive.diffFrames(b, a, '').changes[0].after, 7);
});

test('CLI opts into forward diffs and atomic checkout without changing legacy commands', t => {
  const dir = mkdtempSync(join(tmpdir(), 'playtest-cli-compat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'test.godotrecord');
  fixture(t, 8, file).sqlite.close();
  const run = (...args) => {
    const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    return { status, result: JSON.parse(stdout || stderr) };
  };
  const diff = ['frame', 'diff', file, '--from', '2', '--to', '1'];
  assert.equal(run(...diff).result.changes[0].after, 7);
  const reverse = run(...diff, '--compat');
  assert.equal(reverse.status, 2);
  assert.equal(reverse.result.code, 'CLI_BAD_ARGS');
  const config = join(dir, 'plan.json');
  writeFileSync(config, JSON.stringify(tasks));
  const batch = run('frame', 'plan', file, '--compat', '--plan-file', config);
  assert.equal(batch.status, 0);
  assert.equal(batch.result.ok, false);
  assert.deepEqual(batch.result.failures, ['back', 'missing']);
  const args = ['branches', file, 'create', '--compat', '--name', '中文'];
  assert.equal(run(...args, '--step', 'last', '--out', join(dir, 'head.godotrecord')).result.head.step, 2);
  assert.equal(run(...args, '--step', '1').status, 2);
  const fork = run(...args, '--step', '1', '--frame-id', batch.result.results[3].from.frameId, '--revision', batch.result.revision);
  assert.equal(fork.status, 0);
  assert.equal(fork.result.label, '中文');
  assert.equal(run('branches', file).result.activeTimeline, fork.result.head.timeline);
  assert.equal(run('frame', 'storage', file, '--step', '1', '--scope', 'save', '--key', 'score').result.value, 7);
});

test('explicit unnamed branch publishes at the cut before first input and appends to that exact head', t => {
  const { archive, db } = fixture(t);
  const source = { timeline: 'original', step: 1, frameId: archive.frameTarget('original', 1).frameId, parked: true };
  assert.throws(() => archive.createAndCheckoutBranch('   ', source));
  assert.throws(() => archive.createAndCheckoutBranch(undefined));
  const first = archive.createAndCheckoutBranch(undefined, source);
  const { head, label } = archive.createAndCheckoutBranch(undefined, source);
  assert.notEqual(first.label, label);
  assert.equal(archive.resolveTimeline(), head.timeline);
  assert.equal(archive.paths().find(p => p.id === head.timeline).through, 1);
  const plan = archive.continuationExpectation(head.timeline, 1, head.frameId);
  assert.equal(plan.intent, 'append');
  const receipt = archive.continueAndAppendFirst(plan, 'unused', frame(2, 42), { run: archive.header.recordingRun, captureId: 1 });
  assert.equal(receipt.path, head.timeline);
  const after = PlaytestArchive.open(db);
  assert.equal(after.paths().length, 3);
  assert.deepEqual(after.branchState().branches.find(branch => branch.id === head.timeline).createdFrom,
    { timeline: 'original', step: 1, frameId: source.frameId, operation: 'parked' });
  assert.equal(after.frameTarget(head.timeline, 2).frame.storage.save.score, 42);
  assert.equal(after.frameTarget('original', 2).frame.storage.save.score, 13);
});

test('browser transport snapshots the plan, fences revisions and reports a lost checkout acknowledgement', async t => {
  const { archive } = fixture(t);
  const pending = [];
  const worker = new EventTarget();
  worker.postMessage = request => pending.push(request);
  worker.terminate = () => {};
  const store = new BrowserPlaytestStore(worker);
  function deliver() {
    const { id, tasks, options } = pending.shift();
    const value = archive.storePlan(tasks, undefined, options);
    value.results.reverse();
    worker.dispatchEvent(new MessageEvent('message', { data: { id, value } }));
  }
  const mutable = structuredClone(tasks);
  const reply = store.storePlan('a', mutable, undefined, options);
  mutable[0].taskId = 'later';
  mutable[0].at.step = 1;
  deliver();
  const result = await reply;
  assert.equal(result.results[0].taskId, 'head');
  assert.equal(result.results[0].value, 13);
  const stale = store.storePlan('a', tasks, undefined, { expectedRevision: 'other' });
  pending[0].options = undefined;
  deliver();
  await assert.rejects(stale, /Stale Store plan/);
  const unknown = store.createAndCheckoutBranch('a', 'name', { timeline: 'original' });
  store.close();
  await assert.rejects(unknown, PlaytestWriteUnconfirmedError);
});

test('named history must be available and named evidence must retain the requested identity', t => {
  const { archive } = fixture(t);
  const at = { step: 1 };
  const result = archive.storePlan(['history', 'evidence', 'events'].map(op => ({ taskId: op, op, at })));
  assert.equal(result.results[0].available, false);
  assert.deepEqual(result.failures, ['history']);
  assert.equal(result.results[1].frameId, result.results[2].frameId);
  assert.equal(archive.storePlan([{ op: 'history', at }]).results[0].ok, true);
});
