import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { publishPlaytestCopy, publishPlaytestRecording, recoverPlaytestRecording, withPlaytestArchiveCopy, writePlaytestArchive } from '../../../scripts/playtest-record-output.mjs';
import { finishPlaytestDryRun, markPlaytestDryRun, readPlaytestDryRun } from '../../../scripts/playtest-dry-run.mjs';
import { playtestDigest } from '../dist/playtest/archive.js';

async function fixture() {
  const identity = '1'.repeat(64);
  const bytes = Buffer.from('fixture');
  const sha256 = await playtestDigest(bytes);
  const receipt = { sha256, bytes: bytes.byteLength };
  const files = ['preview.html', 'demo-release.json', 'engine.js', 'engine.wasm'];
  const descriptor = Buffer.from(JSON.stringify({ id: identity, engine: {
    javascript: { path: 'engine.js', ...receipt }, wasm: { path: 'engine.wasm', ...receipt },
  } }));
  const manifest = Buffer.from(JSON.stringify({ engineReleaseId: identity,
    payloads: Object.fromEntries(files.map(name => [name, receipt])) }));
  const descriptorHash = await playtestDigest(descriptor), candidateId = await playtestDigest(manifest);
  const initial = { store: { count: 0 }, native: {}, assertions: { counted: false } };
  return {
    header: { buildKey: identity, artifactId: identity, releaseId: identity, descriptorHash, candidateId,
      recordingRun: { runId: 'record-test', workerId: 'record-worker', runConfigurationHash: identity },
      sourceRevision: 0, compiled: { buildKey: identity, artifactId: identity, engineReleaseId: identity, packSha256: sha256 },
      packs: [sha256], contract: { version: 1, stateVersion: 'fixture-v1', tickRate: 60, actions: ['press'],
        assertions: { counted: 'target' } }, initial },
    assets: [
      { path: 'engine-release.json', sha256: descriptorHash, bytes: descriptor.toString('utf8') },
      { path: 'manifest.json', sha256: candidateId, bytes: manifest.toString('utf8') },
      ...[...files, `packs/${sha256}.pck`].map(path => ({ path, sha256, bytes: bytes.toString('utf8') })),
    ],
    frame: { step: 1, ...initial, input: [], held: [], effects: [], clock: { physicsFrame: 1, iteration: 1, rendersBeforeStep: 1 } },
  };
}

async function storeFixture(archive, { assets }) {
  archive.setProject('{}');
  for (const asset of assets) await archive.addAsset({ ...asset, bytes: Buffer.from(asset.bytes) });
}

test('CLI feedback paginates inherited frames and writes atomically to main or trial archives', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-feedback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = path.join(directory, 'source.godotrecord');
  const swap = main + '.swp';
  const data = await fixture();
  const writer = await publishPlaytestRecording(main, data.header, archive => storeFixture(archive, data), undefined, 2);
  const frames = [1, 2, 3].map(step => ({ ...data.frame, step }));
  let sharedId, retiredId, siblingId;
  try {
    const { archive } = writer;
    archive.append('original', frames);
    archive.finish('original', 'complete');
    archive.forkAndAppendFirst('branch', 'original', 2, frames[2]);
    archive.finish('branch', 'complete');
    sharedId = archive.frameTarget('original', 2).frameId;
    retiredId = archive.frameTarget('original', 3).frameId;
    siblingId = archive.frameTarget('branch', 3).frameId;
    archive.addFeedback('original', 2, '1', sharedId, 'review:oldest');
    archive.addFeedback('original', 3, 'After fork', retiredId, 'review:outside');
    for (let index = 2; index <= 65; index++) archive.addObservation('original', 2, 'feedback', { text: String(index) });
  } finally { writer.close(); }
  const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
  const run = promisify(execFile);
  const command = (...args) => run(process.execPath, ['--no-warnings', cli, ...args], { timeout: 10_000 });
  const feedback = async (op, filename, ...args) => JSON.parse((await command('feedback', op, filename, ...args)).stdout);
  const reject = (code, ...args) => assert.rejects(command('feedback', ...args), error => JSON.parse(error.stderr).code === code);
  const selected = ['--timeline', 'branch', '--frame-id', sharedId];
  const stable = ['--feedback-id', 'review:branch'];
  const text = '同一前缀上的分支反馈';
  const [added, retried] = await Promise.all([
    feedback('add', main, ...selected, ...stable, '--step', '2', '--text', text),
    feedback('add', main, ...selected, ...stable, '--text', text),
  ]);
  assert.deepEqual(added.feedback, { ownerPath: 'branch', id: added.feedback.id, step: 2, frameId: sharedId, feedbackId: stable[1], text });
  assert.deepEqual(retried.feedback, added.feedback);
  assert.equal((await feedback('list', main, '--step', '2')).items[0].text, '65');
  const page = await feedback('list', main, ...selected);
  assert.equal(page.items.length, 64);
  assert.deepEqual(page.items[0], added.feedback);
  const tail = await feedback('list', main, ...selected, '--before-id', String(page.next));
  assert.deepEqual(tail.items.map(note => note.text), ['2', '1']);
  assert.equal(tail.next, null);
  const { archive, close } = await readPlaytestArchive(main, { stateOnly: true });
  try {
    assert.deepEqual(archive.feedbackById('branch', 'review:oldest', { frameId: sharedId }), tail.items[1]);
    assert.throws(() => archive.feedbackById('branch', 'review:outside'), { code: 'feedback_unavailable' });
    assert.throws(() => archive.feedbackById('branch', 'review:oldest', { frameId: siblingId }), { code: 'frame_unavailable' });
    await assert.rejects(archive.excerpt({ path: 'branch', feedback: { ...tail.items[1], feedbackId: 'review:wrong' },
      before: 0, after: 0 }), { code: 'feedback_unavailable' });
  } finally { close(); }
  const edited = '修订分支反馈';
  await reject('feedback_conflict', 'add', main, ...selected, ...stable, '--text', edited);
  await reject('feedback_conflict', 'add', main, '--frame-id', sharedId, ...stable, '--text', text);
  await reject('feedback_conflict', 'update', main, '--timeline', 'branch', '--frame-id', siblingId, ...stable, '--text', edited);
  await reject('E_PLAYTEST', 'add', main, '--timeline', 'branch', '--step', '2', ...stable, '--text', text);
  const edit = await feedback('update', main, ...selected, ...stable, '--text', edited);
  assert.deepEqual(edit.feedback, { ...added.feedback, text: edited });
  assert.deepEqual((await feedback('update', main, ...selected, ...stable, '--text', edited)).feedback, edit.feedback);
  await reject('feedback_conflict', 'add', main, ...selected, ...stable, '--text', text);
  const editedPage = await feedback('list', main, ...selected);
  assert.deepEqual(editedPage.items, [edit.feedback, ...page.items.slice(1)]);
  assert.equal(editedPage.next, page.next);
  await reject('frame_unavailable', 'add', main, '--frame-id', siblingId, '--text', 'wrong timeline');
  const retired = ['--feedback-id', 'review:retired'];
  await feedback('add', main, '--frame-id', retiredId, ...retired, '--text', 'retired frame');
  await writePlaytestArchive(main, archive => {
    const head = archive.paths().find(path => path.id === 'original');
    archive.continueAndAppendFirst(head, 'unused', 2, frames[2], { run: data.header.recordingRun, captureId: 1 });
    archive.finish('original', 'complete');
  });
  const unchanged = await readFile(main);
  await reject('frame_unavailable', 'add', main, '--frame-id', retiredId, ...retired, '--text', 'retired frame', '--dry-run');
  await reject('feedback_unavailable', 'update', main, '--step', '3', ...retired, '--text', 'removed note', '--dry-run');
  await reject('frame_unavailable', 'list', main, '--frame-id', retiredId);
  await reject('E_PLAYTEST', 'add', main, ...selected, '--text', '界'.repeat(22_000), '--dry-run');
  await assert.rejects(stat(swap), { code: 'ENOENT' });
  assert.deepEqual(await readFile(main), unchanged);

  const trialId = ['--feedback-id', 'review:trial'];
  const trial = await feedback('add', main, ...selected, ...trialId, '--text', 'first trial', '--dry-run');
  assert.equal(trial.swapCreated, true);
  assert.equal(trial.effectivePath, swap);
  assert.deepEqual((await feedback('add', swap, ...selected, ...trialId, '--text', 'first trial')).feedback, trial.feedback);
  const revisedTrial = await feedback('update', main, ...selected, ...trialId, '--text', 'revised trial', '--dry-run');
  assert.deepEqual(revisedTrial.feedback, { ...trial.feedback, text: 'revised trial' });
  await reject('E_PLAYTEST_SWAP_EXISTS', 'add', main, ...selected, '--text', 'blocked main');
  const concurrent = await Promise.all([
    feedback('add', main, ...selected, '--text', 'second trial', '--dry-run'),
    feedback('add', swap, ...selected, '--text', 'direct trial'),
  ]);
  assert(concurrent.every(result => result.effectivePath === swap && !result.swapCreated));
  assert.notEqual(concurrent[0].feedback.id, concurrent[1].feedback.id);
  assert.notEqual(concurrent[0].feedback.feedbackId, concurrent[1].feedback.feedbackId);
  assert(concurrent.every(result => typeof result.feedback.feedbackId === 'string'));
  const trialList = await feedback('list', main, ...selected, '--dry-run');
  assert.deepEqual(trialList.items.slice(0, 2).map(note => note.id).sort(),
    concurrent.map(result => result.feedback.id).sort());
  assert.equal((await feedback('list', main, ...selected)).items[0].text, edited);
  assert.deepEqual(await readFile(main), unchanged);
  assert.equal((await finishPlaytestDryRun(main, 'adopt')).adopted, true);
  assert.deepEqual(await feedback('list', main, ...selected), {
    ok: true, timeline: 'branch', step: 2, frameId: sharedId, items: trialList.items, next: trialList.next,
  });
  assert.deepEqual((await feedback('add', main, ...selected, ...trialId, '--text', 'revised trial')).feedback, revisedTrial.feedback);

  await feedback('add', main, ...selected, '--text', 'new trial', '--dry-run');
  await writePlaytestArchive(main, archive => archive.addObservation('original', 2, 'feedback', { text: 'external edit' }));
  const staleTrial = await readFile(swap);
  await reject('E_PLAYTEST_SWAP_STALE', 'add', main, ...selected, '--text', 'blocked trial', '--dry-run');
  const inspected = await command('inspect', main, '--dry-run');
  assert.equal(JSON.parse(inspected.stdout).stale, true);
  const locked = new DatabaseSync(main);
  try {
    locked.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;');
    const listed = await feedback('list', main, ...selected, '--dry-run');
    assert.equal(listed.effectivePath, swap);
    assert.equal(listed.items[0].text, 'new trial');
    assert.equal(Object.hasOwn(listed, 'stale'), false);
    const queried = await command('frame', 'query', main, ...selected, '--field', '/count', '--dry-run');
    assert.equal(JSON.parse(queried.stdout).found, true);
  } finally { locked.close(); }
  assert.deepEqual(await readFile(swap), staleTrial);
});

test('recording publication requires a portable archive and preserves an existing output', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-output-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'capture.godotrecord');
  const data = await fixture();
  await assert.rejects(publishPlaytestRecording(output, data.header, archive => archive.setProject('{}')), /Missing required playtest asset/);
  await assert.rejects(stat(output), { code: 'ENOENT' });
  await writeFile(output + '-wal', 'existing journal');
  await assert.rejects(publishPlaytestRecording(output, data.header, archive => storeFixture(archive, data)), { code: 'EEXIST' });
  assert.equal(await readFile(output + '-wal', 'utf8'), 'existing journal');
  await rm(output + '-wal');
  const writer = await publishPlaytestRecording(output, data.header, archive => storeFixture(archive, data));
  try {
    const baseline = await readPlaytestArchive(output);
    try { assert.equal(baseline.archive.paths()[0].through, 0); }
    finally { baseline.close(); }
    writer.archive.append('original', [data.frame]);
    writer.archive.finish('original', 'signal-interrupted');
  } finally {
    writer.close();
  }
  await assert.rejects(stat(output + '-wal'), { code: 'ENOENT' });
  await assert.rejects(publishPlaytestRecording(output, data.header, archive => storeFixture(archive, data)), { code: 'EEXIST' });
  const saved = await readPlaytestArchive(output);
  try {
    assert.equal(saved.archive.paths()[0].state, 'signal-interrupted');
    assert.deepEqual(saved.archive.frames('original', 1, 1), [data.frame]);
  } finally { saved.close(); }
});

test('a hard-killed recording preserves only committed frames and exports them as one portable file', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'hard-kill.godotrecord');
  const destination = path.join(directory, 'saved-prefix.godotrecord');
  const helper = new URL('../../../scripts/playtest-record-output.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { DatabaseSync } from 'node:sqlite';
    import { publishPlaytestRecording } from ${JSON.stringify(helper)};
    const [output, json] = process.argv.slice(1);
    const { header, frame, assets } = JSON.parse(json);
    const writer = await publishPlaytestRecording(output, header, async archive => {
      archive.setProject('{}');
      for (const asset of assets) await archive.addAsset({ ...asset, bytes: Buffer.from(asset.bytes) });
    });
    writer.archive.append('original', [frame]);
    const db = new DatabaseSync(output);
    db.exec("BEGIN IMMEDIATE; UPDATE paths SET through=2 WHERE id='original'");
    process.stdout.write('ready');
    setInterval(() => {}, 1000);
  `, output, JSON.stringify(await fixture())], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(() => child.kill('SIGKILL'));
  const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  assert.match(String(ready), /ready/);
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  assert.ok((await stat(output + '-wal')).size > 0);
  const interrupted = await readPlaytestArchive(output);
  try { assert.equal(interrupted.archive.paths()[0].through, 1); }
  finally { interrupted.close(); }
  const recovered = await recoverPlaytestRecording(output, destination);
  assert.equal(recovered.reason, 'unfinalized-recording');
  assert.equal(recovered.committedThrough, 1);
  assert.equal(recovered.firstMissing, 2);
  await assert.rejects(stat(destination + '-wal'), { code: 'ENOENT' });
  await assert.rejects(recoverPlaytestRecording(output, destination), { code: 'EEXIST' });
  const saved = await readPlaytestArchive(destination);
  try {
    assert.equal(saved.archive.frames('original', 1, 1)[0].step, 1);
    assert.throws(() => saved.archive.frames('original', 2, 2));
  } finally { saved.close(); }
});

test('branch copy publication keeps the source and discards failed private writes', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-branch-copy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source.godotrecord');
  const destination = path.join(directory, 'branch.godotrecord');
  const data = await fixture();
  const writer = await publishPlaytestRecording(source, data.header, archive => storeFixture(archive, data), undefined, 2);
  writer.archive.append('original', [data.frame, { ...data.frame, step: 2 }]);
  writer.archive.finish('original', 'complete');
  writer.close();

  const original = await readFile(source);
  const append = archive => archive.forkAndAppendFirst('branch', 'original', 1, {
    ...data.frame, step: 2, store: { count: 9 },
  });
  await assert.rejects(publishPlaytestCopy(source, destination, archive => {
    append(archive);
    throw Error('capture failed');
  }), /capture failed/);
  await assert.rejects(stat(destination), { code: 'ENOENT' });
  assert.deepEqual(await readdir(directory), ['source.godotrecord']);

  await publishPlaytestCopy(source, destination, archive => {
    append(archive);
    archive.finish('branch', 'complete');
  });
  assert.deepEqual(await readFile(source), original);
  const saved = await readPlaytestArchive(destination);
  try {
    assert.equal(saved.archive.schemaVersion, 2);
    assert.deepEqual(saved.archive.frames('original', 1, 2), [data.frame, { ...data.frame, step: 2 }]);
    assert.equal(saved.archive.frames('branch', 2, 2)[0].store.count, 9);
  } finally { saved.close(); }

  await assert.rejects(publishPlaytestCopy(source, destination, append), { code: 'EEXIST' });
});

test('HEAD append rolls back every batch on late failure and refuses a changed prefix at the same step', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-head-write-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'existing.godotrecord');
  const missing = path.join(directory, 'missing.godotrecord');
  await assert.rejects(writePlaytestArchive(missing, () => assert.fail('Unexpected archive')));
  await assert.rejects(stat(missing), { code: 'ENOENT' });
  const data = await fixture();
  const writer = await publishPlaytestRecording(filename, data.header, archive => storeFixture(archive, data), undefined, 2);
  writer.archive.append('original', [data.frame]);
  writer.archive.finish('original', 'complete');
  const branchFrame = step => ({ ...data.frame, step, store: { count: step } });
  writer.archive.forkAndAppendFirst('branch', 'original', 1, branchFrame(2));
  writer.archive.finish('branch', 'complete');
  const head = writer.archive.paths().find(item => item.id === 'branch');
  let prefixSha256 = await writer.archive.timelineDigest(head.id, head.through);
  writer.close();
  const origin = { run: data.header.recordingRun, captureId: 1 };
  const read = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => branchFrame(first + index));

  await assert.rejects(writePlaytestArchive(filename, archive => archive.appendAtHead(head, prefixSha256, 35, (first, last) => {
    if (first === 35) return [];
    return read(first, last);
  }, origin, undefined, head.through, undefined, 0, 'state-condition-not-met')), /Incomplete playtest HEAD append/);
  const afterFailure = await readPlaytestArchive(filename);
  try {
    assert.deepEqual(afterFailure.archive.paths().find(item => item.id === head.id), head);
    assert.equal(await afterFailure.archive.timelineDigest(head.id, head.through), prefixSha256);
    assert.deepEqual(afterFailure.archive.observations(head.id), []);
  } finally { afterFailure.close(); }

  const writerAtSameHead = new DatabaseSync(filename);
  try {
    writerAtSameHead.prepare("UPDATE frames SET store_json=? WHERE path='branch' AND step=2").run('{"count":99}');
  } finally { writerAtSameHead.close(); }
  await assert.rejects(writePlaytestArchive(filename, archive => archive.appendAtHead(head, prefixSha256, 3, read, origin)),
    { code: 'E_PLAYTEST_HEAD_CHANGED' });

  await writePlaytestArchive(filename, async archive => {
    prefixSha256 = await archive.timelineDigest(head.id, head.through);
    assert.deepEqual(await archive.appendAtHead(head, prefixSha256, 4, read, origin), { through: 4 });
    await assert.rejects(archive.appendAtHead(head, prefixSha256, 4, read, origin), { code: 'E_PLAYTEST_HEAD_CHANGED' });
    assert.equal(archive.observations(head.id)[0].kind, 'head-append');
    assert.deepEqual(archive.frames('original', 1, 1), [data.frame]);
    assert.deepEqual(archive.frames(head.id, 2, 4).map(frame => frame.store.count), [99, 3, 4]);
    const nextHead = archive.paths().find(item => item.id === 'branch');
    assert.equal(nextHead.state, 'complete');
    const nextDigest = await archive.timelineDigest(nextHead.id, nextHead.through);
    await archive.appendAtHead(nextHead, nextDigest, 6, read, origin, undefined, nextHead.through, undefined, 0, 'state-condition-not-met');
    assert.equal(archive.paths().find(item => item.id === 'branch').state, 'state-condition-not-met');
    const result = archive.observations(nextHead.id, 0, 6).find(note => note.kind === 'recording-result');
    assert.deepEqual(result.data, { ok: false, reason: 'state-condition-not-met', committedThrough: 6, acceptedThrough: 6, firstMissing: 7 });
  });
});

test('historical continuation replaces only an exclusive suffix and rolls back frames and observations together', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-replace-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'source.godotrecord');
  const data = await fixture();
  const writer = await publishPlaytestRecording(filename, data.header, archive => storeFixture(archive, data), undefined, 2);
  const frame = (step, count = step) => ({ ...data.frame, step, store: { count, label: 'stable state '.repeat(20) } });
  const oldHead = 38;
  const from = 35;
  const original = Array.from({ length: oldHead }, (_, index) => frame(index + 1));
  try {
    writer.archive.append('original', original);
    writer.archive.finish('original', 'complete');
    // A child using the retained boundary can stay attached to the same timeline.
    writer.archive.forkAndAppendFirst('keeper', 'original', from, frame(from + 1, 2));
    writer.archive.finish('keeper', 'complete');
    writer.archive.addObservation('original', from, 'feedback', { text: 'keep' });
    writer.archive.addObservation('original', from + 1, 'feedback', { text: 'replace' });
    writer.archive.addObservation('keeper', from + 1, 'feedback', { text: 'child' });
    writer.archive.setExportedPlayhead({ timeline: 'original', step: oldHead });
  } finally { writer.close(); }

  let copyIndex = 0;
  const prepare = (timeline, from, frameId) => withPlaytestArchiveCopy(filename, path.join(directory, 'capture-' + ++copyIndex), async archive =>
    archive.prepareContinuationCapture(timeline, { from, frameId }));
  await assert.rejects(prepare('keeper', from - 1), { code: 'E_PLAYTEST_STEP_RANGE' });
  await assert.rejects(prepare('original', from - 1), { code: 'E_PLAYTEST_SUFFIX_OCCUPIED' });
  const plan = await prepare('original', from);
  assert.equal(plan.head.through, oldHead);
  const origin = { run: data.header.recordingRun, captureId: 2 };
  const read = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => frame(first + index, 200 + first + index));
  const commit = (file, plan, through, readBatch = read, frameId) => writePlaytestArchive(file, archive =>
    archive.appendAtHead(plan.head, plan.baseSha256, through, readBatch, origin, undefined, plan.start, frameId));
  const before = await readFile(filename);
  await assert.rejects(commit(filename, plan, from + 33, (first, last) => first > from + 32 ? [] : read(first, last)),
    /Incomplete playtest HEAD append/);
  assert.deepEqual(await readFile(filename), before);

  const shared = path.join(directory, 'shared.godotrecord');
  await publishPlaytestCopy(filename, shared, archive => { archive.fork('late-child', 'original', from + 2); });
  await assert.rejects(commit(shared, plan, oldHead), { code: 'E_PLAYTEST_SUFFIX_OCCUPIED' });
  await writePlaytestArchive(filename, archive =>
    archive.addObservation('original', oldHead, 'feedback', { text: 'arrived during capture' }));
  await assert.rejects(commit(filename, plan, oldHead), { code: 'E_PLAYTEST_HEAD_CHANGED' });

  const identical = path.join(directory, 'same-head.godotrecord');
  const { frameId, digest } = await publishPlaytestCopy(filename, identical, async archive => ({
    frameId: archive.frameTarget('original', oldHead).frameId,
    digest: await archive.timelineDigest('original', oldHead),
  }));
  const pendingAppend = await prepare('original', undefined, frameId);
  assert.equal(pendingAppend.start, oldHead);
  const samePrefix = await prepare('original', from);
  await commit(identical, samePrefix, oldHead, (first, last) => original.slice(first - 1, last));
  const rewritten = await readPlaytestArchive(identical);
  try {
    assert.notEqual(rewritten.archive.frameTarget('original', oldHead).frameId, frameId);
    assert.equal(await rewritten.archive.timelineDigest('original', oldHead), digest);
  } finally { rewritten.close(); }
  const beforeStaleAppend = await readFile(identical);
  await assert.rejects(commit(identical, { ...pendingAppend, baseSha256: digest }, oldHead + 1, read, frameId),
    { code: 'frame_unavailable' });
  assert.deepEqual(await readFile(identical), beforeStaleAppend);

  const refreshed = await prepare('original', from);
  assert.deepEqual(await commit(filename, refreshed, oldHead), { through: oldHead });
  await assert.rejects(commit(filename, refreshed, oldHead), { code: 'E_PLAYTEST_HEAD_CHANGED' });
  const reopened = await readPlaytestArchive(filename);
  try {
    const { archive } = reopened;
    assert.equal(archive.exportedPlayhead(), undefined);
    assert.deepEqual(archive.frames('original', 1, oldHead), [...original.slice(0, from), ...read(from + 1, oldHead)]);
    assert.deepEqual(archive.frames('keeper', from, from + 1), [frame(from), frame(from + 1, 2)]);
    const [retained, replacement] = archive.observations('original');
    assert.equal(archive.observations('original').length, 2);
    assert.equal(retained.data.text, 'keep');
    assert.equal(replacement.kind, 'head-replace');
    assert.equal(replacement.step, from);
    assert.equal(replacement.data.previousHead, oldHead);
    assert.equal(replacement.data.through, oldHead);
    assert(replacement.id > 4);
    assert.equal(archive.observations('keeper')[0].data.text, 'child');
  } finally { reopened.close(); }
});

test('dry-run identity follows committed WAL data and survives a checkpoint', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-dry-run-source-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = path.join(directory, 'source.godotrecord');
  const swap = main + '.swp';
  const data = await fixture();
  const writer = await publishPlaytestRecording(main, data.header, archive => storeFixture(archive, data), undefined, 2);
  try {
    writer.archive.append('original', [data.frame]);
    writer.archive.finish('original', 'complete');
    await publishPlaytestCopy(main, swap, (archive, db) => {
      assert.equal(archive.paths()[0].through, 1);
      markPlaytestDryRun(db, () => {});
    });
    assert.equal(readPlaytestDryRun(main).stale, false);
  } finally { writer.close(); }
  assert.equal(readPlaytestDryRun(main).stale, false);

  const update = new DatabaseSync(main);
  try {
    update.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    const bytes = await readFile(main);
    update.prepare("INSERT INTO observations(path,step,kind,json) VALUES ('original',1,'feedback',?)").run('{"text":"external write"}');
    assert.deepEqual(await readFile(main), bytes);
    assert.equal(readPlaytestDryRun(main).stale, true);
  } finally { update.close(); }
  assert.equal(readPlaytestDryRun(main).stale, true);
  const trial = await readPlaytestArchive(swap);
  try { assert.equal(trial.archive.frames('original', 1, 1)[0].step, 1); }
  finally { trial.close(); }
});

test('dry-run adoption requires exclusive SQLite access and keeps committed WAL data', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-dry-run-adopt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = path.join(directory, 'source.godotrecord');
  const swap = main + '.swp';
  const data = await fixture();
  const writer = await publishPlaytestRecording(main, data.header, archive => storeFixture(archive, data), undefined, 2);
  writer.archive.append('original', [data.frame]);
  writer.archive.finish('original', 'complete');
  writer.close();
  await publishPlaytestCopy(main, swap, (_archive, db) => markPlaytestDryRun(db));
  const baseline = await readFile(main);
  const sourceReader = await readPlaytestArchive(main, { stateOnly: true });
  try {
    await assert.rejects(finishPlaytestDryRun(main, 'adopt'), { code: 'E_PLAYTEST_HEAD_BUSY' });
    assert.deepEqual(await readFile(main), baseline);
    assert.equal(readPlaytestDryRun(main).stale, false);
  } finally { sourceReader.close(); }

  // A killed writer leaves feedback only in the WAL. The next adopter must carry it forward.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    db.prepare("INSERT INTO observations(path,step,kind,json) VALUES ('original',1,'feedback',?)").run('{"text":"From the WAL"}');
    process.kill(process.pid, 'SIGKILL');
  `, swap]);
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
  assert.ok((await stat(swap + '-wal')).size > 0);
  assert.equal((await finishPlaytestDryRun(main, 'adopt')).adopted, true);
  await assert.rejects(stat(swap), { code: 'ENOENT' });
  for (const archivePath of [main, swap])
    for (const suffix of ['-wal', '-shm', '-journal']) await assert.rejects(stat(archivePath + suffix), { code: 'ENOENT' });
  const adopted = await readPlaytestArchive(main);
  try {
    assert.equal(adopted.archive.paths()[0].through, 1);
    assert.equal(adopted.archive.feedbackAt('original', 1, null).items[0].text, 'From the WAL');
  } finally { adopted.close(); }
});

test('dry-run settlement protects the main archive from a damaged or stale trial', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-dry-run-discard-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = path.join(directory, 'source.godotrecord');
  const swap = main + '.swp';
  const data = await fixture();
  const writer = await publishPlaytestRecording(main, data.header, archive => storeFixture(archive, data));
  writer.archive.append('original', [data.frame]);
  writer.archive.finish('original', 'complete');
  writer.close();
  await publishPlaytestCopy(main, swap, (_archive, db) => markPlaytestDryRun(db));
  const before = await readFile(main);
  const damage = new DatabaseSync(swap);
  try { damage.exec("DELETE FROM assets WHERE path='manifest.json'"); }
  finally { damage.close(); }
  const damagedTrial = await readFile(swap);
  await assert.rejects(finishPlaytestDryRun(main, 'adopt'), { code: 'missing_asset' });
  assert.deepEqual(await readFile(main), before);
  assert.deepEqual(await readFile(swap), damagedTrial);

  await writePlaytestArchive(main, archive => archive.addObservation('original', 1, 'feedback', { text: 'New main content' }));
  const edited = await readFile(main);
  await assert.rejects(finishPlaytestDryRun(main, 'adopt'), { code: 'E_PLAYTEST_SWAP_STALE' });
  await assert.rejects(finishPlaytestDryRun(swap, 'discard'), { code: 'E_PLAYTEST_SWAP_INVALID' });
  const trialReader = await readPlaytestArchive(swap, { stateOnly: true });
  try { await assert.rejects(finishPlaytestDryRun(main, 'discard'), { code: 'E_PLAYTEST_HEAD_BUSY' }); }
  finally { trialReader.close(); }
  const trialWriter = new DatabaseSync(swap);
  try {
    trialWriter.exec('BEGIN EXCLUSIVE');
    await assert.rejects(finishPlaytestDryRun(main, 'discard'), { code: 'E_PLAYTEST_HEAD_BUSY' });
  } finally { trialWriter.close(); }
  assert.equal((await finishPlaytestDryRun(main, 'discard')).discarded, true);
  assert.deepEqual(await readFile(main), edited);
  await assert.rejects(finishPlaytestDryRun(main, 'discard'), { code: 'E_PLAYTEST_SWAP_MISSING' });
});

test('dry-run adoption refuses a source whose checkout or exported playhead changed', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-dry-run-position-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = path.join(directory, 'source.godotrecord');
  const swap = main + '.swp';
  const checked = path.join(directory, 'checked.godotrecord');
  const data = await fixture();
  const writer = await publishPlaytestRecording(main, data.header, archive => storeFixture(archive, data));
  try {
    writer.archive.append('original', [data.frame]);
    writer.archive.finish('original', 'complete');
    writer.archive.forkAndAppendFirst('branch', 'original', 1, { ...data.frame, step: 2 });
    writer.archive.finish('branch', 'complete');
  } finally { writer.close(); }

  await publishPlaytestCopy(main, swap, (_archive, db) => markPlaytestDryRun(db));
  await publishPlaytestCopy(main, checked, archive => archive.checkoutBranch('branch'));
  await rename(checked, main);
  assert.equal(readPlaytestDryRun(main).stale, true);
  await assert.rejects(finishPlaytestDryRun(main, 'adopt'), { code: 'E_PLAYTEST_SWAP_STALE' });
  const checkedOut = await readPlaytestArchive(main, { stateOnly: true });
  try { assert.equal(checkedOut.archive.branchState().activeTimeline, 'branch'); }
  finally { checkedOut.close(); }
  await finishPlaytestDryRun(main, 'discard');

  await publishPlaytestCopy(main, swap, (_archive, db) => markPlaytestDryRun(db));
  await writePlaytestArchive(main, archive => archive.setExportedPlayhead({ timeline: 'branch', step: 2 }));
  const withPlayhead = await readFile(main);
  assert.equal(readPlaytestDryRun(main).stale, true);
  await assert.rejects(finishPlaytestDryRun(main, 'adopt'), { code: 'E_PLAYTEST_SWAP_STALE' });
  assert.deepEqual(await readFile(main), withPlayhead);
});
