// node scripts/test/playtest-archive-parity.mjs --site SITE --out NEW-DIR FILE.godotrecord [...]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runStoreCase } from '../../apps/playground/scripts/playtest-acceptance.mjs';
import { PlaytestArchive } from '../../packages/engine/dist/playtest/archive.js';
import { contract, createPortableFixture, frame, playing } from '../../packages/engine/test/fixtures/portable-record.mjs';
import { adaptPlaytestDatabase } from '../playtest-sqlite.mjs';
import { withOpfsStore } from './playtest-opfs-harness.mjs';

const { values: { site, out }, positionals } = parseArgs({
  options: { site: { type: 'string' }, out: { type: 'string' } }, allowPositionals: true,
});
if (!site || !out || !positionals.length) throw Error('Expected --site SITE --out NEW-DIR FILE.godotrecord [...]');
const script = fileURLToPath(new URL('../playtest-archive.mjs', import.meta.url));
const cli = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: 'utf8', maxBuffer: 32 << 20 }));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = object => JSON.parse(JSON.stringify(object));

// This file supplements real captures whose contract lacks scoped KV, whose
// keyboard events predate inputEvidence, or that consist of a single path.
async function fixture(file) {
  const sql = new DatabaseSync(file);
  try {
    const archive = await createPortableFixture(adaptPlaytestDatabase(sql), 9, {
      contract: { ...contract, storage: true, scopedStorage: true, storeHistoryMode: 'detailed' },
      initial: { ...playing(0), storage: { save: { score: 0 } } },
    });
    const row = (step, count) => {
      const down = step === 1, held = down ? ['right'] : [];
      const sample = { device: 'keyboard', control: 'KeyD', pressId: 1, focus: 0, sequence: step,
        phase: down ? 'down' : 'up', downMs: 0, sampleMs: (step - 1) * 24, offsetMs: 0, action: 'right' };
      return { ...frame(step, playing(count).store), storage: { save: { score: count, slot: null } },
        input: [{ action: 'right', pressed: down }], held, checkpoint: { timers: [], pending: [], heldOrder: held },
        inputEvidence: { version: 1, source: 'fixture', captureId: 1, through: step, samples: [sample], held: down ? [sample] : [] },
        storeCommits: [{ reason: 'advance', timestamp: step }] };
    };
    archive.append('original', [row(1, 7), row(2, 11)]);
    archive.finish('original', 'complete');
    archive.forkAndAppendFirst('route', 'original', 1, row(2, 13));
    archive.finish('route', 'complete');
    archive.checkoutBranch('route');
    archive.addFeedback('original', 1, 'inherited');
  } finally { sql.close(); }
}

async function reference(file, index) {
  const sql = new DatabaseSync(file, { readOnly: true });
  try {
    const archive = PlaytestArchive.open(adaptPlaytestDatabase(sql));
    const revision = archive.revision, timeline = archive.resolveTimeline();
    const { buildKey, artifactId, releaseId } = archive.header;
    const branches = { ...archive.branchState(), revision };
    assert.deepEqual(cli('branches', file), json(branches));
    const first = Math.max(1, archive.visibleStartFor(timeline));
    const through = branches.branches.find(branch => branch.id === timeline).through;
    const stop = Math.min(first + 7, through);
    const tasks = [], frames = [];
    for (let step = first; step <= stop; step++) {
      const target = archive.frameTarget(timeline, step);
      assert(target.frameId);
      frames.push(target);
      for (const op of ['events', 'query', 'history']) {
        if (op === 'history' && !target.frame.storeCommits) continue;
        tasks.push({ op, taskId: op + step, at: { timeline, frameId: target.frameId } });
      }
    }
    const from = { timeline, step: first }, to = { timeline, step: through };
    const options = { compatibility: '1game', ...(revision && { expectedRevision: revision }) };
    const flags = revision ? ['--revision', revision] : [];
    tasks.push({ op: 'diff', taskId: 'diff', from, to }, { op: 'evidence', taskId: 'end', at: to });
    const plan = archive.storePlan(tasks, undefined, options);
    assert.equal(plan.ok, true, JSON.stringify(plan.failures));
    for (const { step, frame, frameId, ownerPath } of frames) {
      const events = plan.results.find(row => row.taskId === 'events' + step);
      const { input, held, effects, inputEvidence } = frame;
      assert.deepEqual(events, { ok: true, op: 'events', taskId: 'events' + step, timeline, step, frameId,
        ownerPath, input, held, effects, ...(inputEvidence && { inputEvidence }) });
      assert.deepEqual(plan.results.find(row => row.taskId === 'query' + step).value, frame.store);
    }
    const planFile = join(out, index + '-tasks.json');
    await writeFile(planFile, JSON.stringify(tasks));
    assert.deepEqual(cli('frame', 'plan', file, '--plan-file', planFile, '--compat', ...flags), json(plan));
    const diff = archive.diffFrames(from, to, '', options);
    assert.deepEqual(cli('frame', 'diff', file, '--timeline', timeline, '--from', String(first), '--to', String(through),
      '--compat', ...flags), json(diff));
    const evidence = archive.frameEvidence(timeline, through);
    assert.deepEqual(cli('frame', 'evidence', file, '--timeline', timeline, '--step', String(through)), json(evidence));
    const storage = evidence.frame.storage ?? {};
    let keys = 0;
    if (archive.header.contract.scopedStorage) for (const [scope, entries] of Object.entries(storage)) {
      for (const [key, value] of Object.entries(entries)) {
        const row = cli('frame', 'storage', file, '--timeline', timeline, '--step', String(through), '--scope', scope, '--key', key);
        assert.deepEqual(row, { ok: true, ...to, frameId: evidence.frameId, scope, key, found: true, value });
        keys++;
      }
    }
    const pages = [];
    if (revision) for (const direction of ['forward', 'backward']) {
      let cursor;
      do {
        const args = { direction, from: first, to: stop, limit: index ? 2 : 1, expectedRevision: revision, ...(cursor && { cursor }) };
        const page = archive.storeCommitPage(timeline, args);
        assert.deepEqual(cli('frame', 'history-page', file, '--timeline', timeline, '--direction', direction, '--limit', String(args.limit),
          '--from', String(first), '--to', String(stop), ...flags, ...(cursor ? ['--cursor', JSON.stringify(cursor)] : [])), json(page));
        pages.push({ args, page });
        cursor = page.next;
      } while (cursor);
    }
    const proof = { file: basename(file), sha256: hash(await readFile(file)), schemaVersion: archive.schemaVersion,
      revision, recordingRunId: archive.header.recordingRun.runId, timeline, first, stop, through, branches: branches.branches.length,
      inputEvidence: frames.filter(({ frame }) => frame.inputEvidence).length, keys, tasks: tasks.length, pages: pages.length };
    if (!index) {
      assert.equal(proof.inputEvidence, 2);
      assert.equal(proof.keys, 2);
      assert.equal(proof.branches, 2);
      assert.deepEqual(frames.map(target => target.ownerPath), ['original', 'route']);
      assert.deepEqual(frames.map(target => target.frame.store.count), [7, 13]);
      assert.deepEqual(pages.flatMap(({ page }) => page.commits.map(commit => commit.store.count)), [7, 13, 13, 7]);
    }
    return { file, build: { buildKey, artifactId, releaseId }, proof, request: { tasks, from, to, options, pages: pages.map(p => p.args) },
      expected: json({ branches, diff, plan, evidence, pages: pages.map(p => p.page) }) };
  } finally { sql.close(); }
}

await mkdir(out);
const testFile = resolve(out, 'keyboard-kv.godotrecord');
await fixture(testFile);
const records = [];
for (const file of [testFile, ...positionals.map(file => resolve(file))]) records.push(await reference(file, records.length));

// Run the standalone OPFS browser and the actual editor in separate Chromium
// processes and origins to avoid a shared archive instance or cached results.
await withOpfsStore(async ({ files, launch, version }) => {
  const page = await launch();
  for (const { file, request, expected, proof } of records) {
    files.set('/input', ['application/octet-stream', await readFile(file)]);
    const browser = await page.evaluate(async ({ tasks, from, to, options, pages }) => {
      const { id } = await openRecord('input');
      const results = [];
      for (const args of pages) results.push(await store.storeCommitPage(id, to.timeline, args));
      return { branches: await store.branches(id), plan: await store.storePlan(id, tasks, undefined, options),
        diff: await store.frameDiff(id, from, to, '', undefined, options),
        evidence: await store.frameEvidence(id, to.timeline, to.step), pages: results };
    }, request);
    assert.deepEqual(json(browser), expected);
    proof.opfs = version();
  }
});
await runStoreCase({ site, out, name: 'archive-parity' }, async ({ start, page, panel, control, press, call, report }) => {
  await start('?project=native');
  await panel();
  report.archives = [];
  for (const { file, request, expected, proof, build } of records) {
    const last = await page.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result?.archiveId);
    await control('file').setInputFiles(file);
    await press('open');
    await page.waitForFunction(previous => {
      const current = globalThis.godotPlayground.get_playtest_archive();
      return current.ok && current.result.archiveId !== previous && !document.querySelector('#playtest-open').disabled;
    }, last);
    const { archiveId } = await call('get_playtest_archive');
    const { tasks, from, to, options, pages } = request;
    const check = async (method, input, result) => assert.deepEqual(json(await call(method, { archiveId, ...input })), result);
    await check('list_playtest_branches', {}, expected.branches);
    await check('read_playtest_store_plan', { tasks, ...options }, { archiveId, build, ...expected.plan });
    await check('diff_playtest_frames', { from, to, ...options }, expected.diff);
    await check('read_playtest_frame', to, { archiveId, build, ...expected.evidence });
    for (const [i, args] of pages.entries())
      await check('read_playtest_history_page', { timeline: to.timeline, ...args }, { archiveId, build, ...expected.pages[i] });
    assert.equal(hash(await readFile(file)), proof.sha256);
    report.archives.push({ ...proof, agent: true, unchanged: true });
  }
  console.log(JSON.stringify(report.archives));
});
