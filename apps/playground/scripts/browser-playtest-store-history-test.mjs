import { nativeFixture } from './fixtures/native-store/project.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readPlaytestArchive, verifyPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { recordPlaytest } from '../../../scripts/playtest-run.mjs';
import { createPlaytestReplayHtml } from '../src/workbench/playtest-replay.ts';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const { values } = parseArgs({ options: { site: { type: 'string' }, out: { type: 'string' }, godot: { type: 'string' } } });
const site = path.resolve(values.site ?? defaultTestDirectory());
const output = path.resolve(values.out ?? '.artifacts/playtest-store-history');
await mkdir(output, { recursive: true });

const project = await nativeFixture(site);
const source = project.files['/src/Counter.ts'];
project.files['/src/Counter.ts'] = source
  .replace("private readonly store = new ControlledPlaytestStore('counter-v1', { count: 0 });", `
    private saved: import('./Playtest').PlaytestObject = { default: { slot: 0 } };
    private readonly store = new ControlledPlaytestStore('counter-v1', { count: 0, payload: '帧'.repeat(6000) }, undefined, { scopedStorage: true, storageBinding: {
      snapshot: () => this.saved,
      replace: (next, expected) => {
        if (JSON.stringify(this.saved) !== JSON.stringify(expected)) throw Error('Stale KV replacement');
        this.saved = { ...next };
      },
    } });
  `).replace('checkpointRetention: true,', 'storage: true, scopedStorage: true, checkpointRetention: true,')
  .replace('inputFrames: true,', 'inputFrames: true, variableDelta: true,')
  .replace('this.store.update(draft => { draft.count += count; });', `
      if (count) {
        const saved = Number(this.store.readStorage('slot'));
        this.store.commitChange('increment', draft => { draft.count = saved + count; });
        this.store.commitChange('transient', draft => { draft.count += 10; });
        this.store.commitChange('settle', draft => { draft.count -= 10; });
        this.store.writeStorage('slot', this.store.read().count);
      }
`);
assert.notEqual(project.files['/src/Counter.ts'], source);
const projectFile = path.join(output, 'counter.json');
const input = path.join(output, 'input.json');
const archiveFile = path.join(output, 'store-history.godotrecord');
const increment = pressed => ({ action: 'increment', pressed });
await writeFile(projectFile, JSON.stringify(project));
await writeFile(input, JSON.stringify({ steps: [
  { steps: 3, deltaMs: 12, until: { path: '/count', equals: 0 } },
  { steps: 1, inputOnly: true, inputTimeMs: 10, input: [increment(true)], storage: [{ op: 'set', scope: 'player', key: 'badge', value: null }] },
  { steps: 3, deltaMs: 16, until: { path: '/count', equals: 1 } },
  { steps: 1, deltaMs: 12, input: [increment(false)] },
  { steps: 1, inputOnly: true, inputTimeMs: 30, input: [increment(true)], storage: [{ op: 'delete', scope: 'player', key: 'badge' }] },
  { steps: 1, deltaMs: 31.5, inputTimeMs: 40, input: [increment(false)] },
] }));
const captured = await recordPlaytest(projectFile, { site, input, out: archiveFile });
assert.equal(captured.ok, true, JSON.stringify(captured));
const { archive, close } = await readPlaytestArchive(archiveFile, { stateOnly: true });
let html;
try {
  assert.equal(archive.header.storeHistoryDurationMs, 10_000);
  assert.deepEqual(archive.frameStoreHistory('original', 1).commits.map(commit => [commit.reason, commit.store.count]),
    [['increment', 1], ['transient', 11], ['settle', 1]]);
  assert.deepEqual(archive.frames('original', 1, 4).map(frame => [frame.kind, frame.simulationStep, frame.inputTimeMs]),
    [['input-only', 0, 10], ['tick', 1, 10], ['input-only', 1, 30], ['tick', 2, 40]]);
  assert.deepEqual(archive.frames('original', 1, 4).map(frame => [frame.deltaMs, frame.simulationTimeMs]),
    [[0, 0], [12, 12], [0, 12], [31.5, 43.5]]);
  html = await (await createPlaytestReplayHtml(await archive.rangeExcerpt('original', 0, 4))).text();
} finally { close(); }
if (values.godot) {
  const verification = await verifyPlaytestArchive(archiveFile, { godot: values.godot, step: 4, restoreFrom: 3 });
  assert.equal(verification.ok, true, verification.original?.reason);
  assert.equal(verification.execution?.backend, 'native');
  assert.equal(verification.checkpoint?.replay.original.storeHistoryLength, 7);
  await writeFile(path.join(output, 'native-verification.json'), JSON.stringify(verification, null, 2));

  const noisyCounter = source.replace('this.playtest.advance(delta);', "console.log('x'.repeat(16384));\n    this.playtest.advance(delta);");
  assert.notEqual(noisyCounter, source);
  const noisyProject = path.join(output, 'noisy-counter.json');
  const noisyInput = path.join(output, 'noisy-input.json');
  await writeFile(noisyProject, JSON.stringify({ ...project, files: { ...project.files, '/src/Counter.ts': noisyCounter } }));
  await writeFile(noisyInput, JSON.stringify({ steps: [{ steps: 100 }, { steps: 100 }, { steps: 100 }] }));
  const noisyRecording = await recordPlaytest(noisyProject, { site, input: noisyInput, godot: values.godot,
    out: path.join(output, 'noisy-counter.godotrecord') });
  assert.equal(noisyRecording.ok, true, JSON.stringify(noisyRecording));
  assert.equal(noisyRecording.committedThrough, 300);

  const missedInput = path.join(output, 'predicate-miss.json');
  await writeFile(missedInput, JSON.stringify({ steps: [
    { steps: 3, input: [increment(true)], until: { path: '/count', equals: 999 } },
    { steps: 1, input: [increment(false)] },
  ] }));
  const nativeMiss = path.join(output, 'native-predicate-miss.godotrecord');
  const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 120_000 });
  const progress = ({ ok, reason, firstMissing, committedThrough, acceptedThrough }) =>
    ({ ok, reason, firstMissing, committedThrough, acceptedThrough });
  const runToMiss = (through, ...args) => {
    const result = run(...args, '--input', missedInput, '--godot', values.godot);
    assert.equal(result.status, 1, result.error?.message ?? result.stderr);
    assert.equal(result.stderr, '');
    const receipt = JSON.parse(result.stdout);
    assert.deepEqual(progress(receipt), { ok: false, reason: 'state-condition-not-met', firstMissing: through + 1,
      committedThrough: through, acceptedThrough: through });
    return receipt;
  };
  const receipt = runToMiss(3, 'record', projectFile, '--site', site, '--out', nativeMiss);
  const webMiss = await recordPlaytest(projectFile, { site, input: missedInput, out: path.join(output, 'web-predicate-miss.godotrecord') });
  assert.deepEqual(progress(receipt), progress(webMiss));
  assert.equal(webMiss.observedThrough, webMiss.committedThrough);
  const replayMiss = await verifyPlaytestArchive(webMiss.out, { godot: values.godot });
  assert.equal(replayMiss.ok, true, replayMiss.original?.reason);
  assert.equal(replayMiss.through, 3);
  const prefix = await readPlaytestArchive(nativeMiss);
  try {
    assert.equal(prefix.archive.header.storeHistoryDurationMs, 10_000);
    assert.equal(prefix.archive.paths()[0].state, 'state-condition-not-met');
    assert.equal(prefix.archive.frameTarget('original', 3).frame.store.count, 1);
    const failure = prefix.archive.observations('original', 0, 3).find(item => item.kind === 'recording-result');
    assert.deepEqual(progress(failure.data), progress(receipt));
  } finally { prefix.close(); }
  assert.equal((await verifyPlaytestArchive(nativeMiss, { godot: values.godot })).ok, true);

  const branched = path.join(output, 'native-predicate-branch.godotrecord');
  const branchName = 'predicate-miss';
  const before = await readFile(nativeMiss);
  const branch = runToMiss(6, 'branch', nativeMiss, '--step', '3', '--name', branchName, '--out', branched);
  assert.deepEqual(await readFile(nativeMiss), before);
  const stepped = runToMiss(6, 'step', nativeMiss, '--expect-head', '3');

  const [steppedFrames, branchedFrames] = await Promise.all([
    { file: nativeMiss, timeline: 'original', receipt: stepped },
    { file: branched, timeline: branchName, receipt: branch },
  ].map(async ({ file, timeline, receipt }) => {
    const saved = await readPlaytestArchive(file, { stateOnly: true });
    try {
      const head = saved.archive.paths().find(item => item.id === timeline);
      assert.equal(head.through, 6);
      assert.equal(head.state, 'state-condition-not-met');
      const failure = saved.archive.observations(timeline, 0, 6).find(item => item.kind === 'recording-result');
      assert.deepEqual(progress(failure?.data ?? {}), progress(receipt));
      const replay = await verifyPlaytestArchive(file, { godot: values.godot, timeline });
      assert.equal(replay.ok, true, replay.original?.reason);
      assert.equal(replay.through, 6);
      assert.equal(replay.sourceTimelineSha256, receipt.timelineSha256);
      return saved.archive.frames(timeline, 4, 6).map(({ store, storage }) => ({ store, storage }));
    } finally { saved.close(); }
  }));
  assert.deepEqual(steppedFrames, branchedFrames);
  const branchedSource = await verifyPlaytestArchive(branched, { godot: values.godot, timeline: 'original' });
  assert.equal(branchedSource.ok, true, branchedSource.original?.reason);
  assert.equal(branchedSource.through, 3);
  assert.equal(branchedSource.sourceTimelineSha256, branch.sourceTimelineSha256);

  const invalid = path.join(output, 'invalid-continuation.json');
  await writeFile(invalid, JSON.stringify({ steps: [{ steps: 1, inputTimeMs: 100 }, { steps: 1, inputTimeMs: 0 }] }));
  const beforeFailure = await readFile(nativeMiss);
  const failed = run('step', nativeMiss, '--expect-head', '6', '--input', invalid, '--godot', values.godot);
  assert.equal(failed.status, 1, failed.error?.message ?? failed.stdout);
  assert.match(failed.stderr, /invalid-input-time/);
  assert.deepEqual(await readFile(nativeMiss), beforeFailure);

  const resumedInput = path.join(output, 'resume-after-miss.json');
  await writeFile(resumedInput, JSON.stringify({ steps: [{ steps: 1, input: [increment(false)] }] }));
  const resumed = run('step', nativeMiss, '--expect-head', '6', '--input', resumedInput, '--godot', values.godot);
  assert.equal(resumed.status, 0, resumed.error?.message ?? resumed.stderr);
  const resumedReceipt = JSON.parse(resumed.stdout);
  assert.equal(resumedReceipt.committedThrough, 7);
  const replay = await verifyPlaytestArchive(nativeMiss, { godot: values.godot });
  assert.equal(replay.ok, true, replay.original?.reason);
  assert.equal(replay.sourceTimelineSha256, resumedReceipt.timelineSha256);
  await writeFile(path.join(output, 'native-predicate-miss.json'), JSON.stringify(receipt, null, 2));
  await writeFile(path.join(output, 'native-continuation-predicate-miss.json'), JSON.stringify({ branch, step: stepped, resumed: resumedReceipt }, null, 2));
}

const editor = createStaticServer(site), preview = createStaticServer(site);
const listen = server => new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
const origin = server => 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  await Promise.all([listen(editor), listen(preview)]);
  browser = await launchBrowser({ browser: 'chromium',
    args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const detached = await browser.newPage();
  // Exercise the real playback scheduler. Timed input-only and tick frames can
  // share a simulation timestamp, even when an animation callback arrives late.
  await detached.clock.install({ time: new Date('2025-01-01T00:00:00Z') });
  await detached.clock.pauseAt(new Date('2025-01-01T00:00:01Z'));
  await detached.setContent(html);
  await detached.evaluate(() => document.getElementById('play').click());
  const played = [];
  for (const delta of [20, 24]) {
    await detached.clock.fastForward(delta);
    played.push(Number(await detached.locator('#step-slider').inputValue()));
  }
  assert.deepEqual(played, [3, 4]);
  await detached.close();
  const page = await browser.newPage();
  await page.addInitScript(() => {
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (message, ...rest) {
      const { data } = message ?? {};
      if (message?.type === 'project-command' && data?.channel === 'godotai.playtest/1' && data.command === 'restore-checkpoint'
        && data.frame.step === globalThis.rejectCheckpointStep) {
        const frame = { ...data.frame, native: { ...data.frame.native, bad: 1 } };
        message = { ...message, data: { ...data, frame } };
      }
      return post.call(this, message, ...rest);
    };
  });
  await page.goto(origin(editor) + '/?presentationBackend=direct&previewOrigin=' + encodeURIComponent(origin(preview)));
  await page.waitForFunction(() => globalThis.godotPlayground?.open_playtest_archive);
  const inputControl = page.locator('#playtest-file');
  await inputControl.setInputFiles(archiveFile);
  const opened = await inputControl.evaluate(input => globalThis.godotPlayground.open_playtest_archive({ file: input.files[0] }));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const archiveId = opened.result.archiveId;
  const updatedAt = () => page.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.updatedAt);
  const beforeRestore = await updatedAt();
  const restore = step => page.evaluate(input => globalThis.godotPlayground.restore_playtest_checkpoint(input),
    { archiveId, timeline: 'original', step });
  const first = await restore(1);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.result.restoredFrom, 1);
  assert.equal(first.result.storeHistoryLength, 4);
  assert(await updatedAt() > beforeRestore);
  const readBadge = runId => page.evaluate(input => globalThis.godotPlayground.read_playtest_storage(input),
    { archiveId, runId, scope: 'player', key: 'badge' });
  const badge = await readBadge(first.result.parked.runId);
  assert.equal(badge.result?.found, true, JSON.stringify(badge));
  assert.equal(badge.result.value, null);

  await page.evaluate(() => { globalThis.rejectCheckpointStep = 3; });
  const fallback = await restore(3);
  await page.evaluate(() => { globalThis.rejectCheckpointStep = undefined; });
  assert.equal(fallback.ok, true, JSON.stringify(fallback));
  assert.equal(fallback.result.restoredFrom, null);
  assert.equal(fallback.result.parked.step, 3);
  assert.notEqual(fallback.result.parked.runId, first.result.parked.runId);
  assert.equal(fallback.result.storeHistoryLength, 7);

  const third = await restore(3);
  assert.equal(third.ok, true, JSON.stringify(third));
  assert.notEqual(third.result.parked.runId, fallback.result.parked.runId);
  assert.equal(third.result.restoredFrom, 3);
  assert.equal(third.result.storeHistoryLength, 7);
  const beforeBranch = await updatedAt();
  const branch = await page.evaluate(({ archiveId, frameId }) => globalThis.godotPlayground.create_playtest_branch(
    { archiveId, name: 'store-check', timeline: 'original', frameId }),
  { archiveId, frameId: third.result.parked.frameId });
  assert.deepEqual(branch.result?.head, { timeline: 'store-check', step: 3, frameId: third.result.parked.frameId });
  assert(await updatedAt() > beforeBranch);
  const removed = await readBadge(third.result.parked.runId);
  assert.equal(removed.result?.found, false, JSON.stringify(removed));
  const back = await restore(1);
  assert.equal(back.ok, true, JSON.stringify(back));
  const continued = await page.evaluate(({ archiveId, ...parked }) => globalThis.godotPlayground.resume_playtest_replay({
    archiveId, timeline: 'original', ...parked,
  }), { archiveId, ...back.result.parked });
  assert.equal(continued.ok, true, JSON.stringify(continued));
  assert.equal(continued.result.verification.verifiedThrough, 4, JSON.stringify(continued));

  for (const timeline of ['store-check', 'original']) {
    const beforeCheckout = await updatedAt();
    const checkedOut = await page.evaluate(input => globalThis.godotPlayground.checkout_playtest_branch(input), { archiveId, timeline });
    assert.equal(checkedOut.result?.activeTimeline, timeline, JSON.stringify(checkedOut));
    assert(await updatedAt() > beforeCheckout);
  }
  if (!await page.locator('#playtest-dialog').evaluate(dialog => dialog.open)) await page.locator('#playtest-toggle').click();
  await page.locator('#playtest-path').selectOption('store-check');
  await page.locator('#playtest-step').fill('3');
  await page.locator('#playtest-view').click();
  await page.waitForFunction(() => JSON.parse(document.getElementById('playtest-evidence').textContent || '{}').path === 'store-check');
  const deletedPreview = await page.locator('#preview iframe').elementHandle();
  const deleted = await page.evaluate(async archiveId => {
    const api = globalThis.godotPlayground;
    const plan = await api.plan_playtest_branch_deletion({ archiveId, timeline: 'store-check' });
    return plan.ok ? api.delete_playtest_branch({ archiveId, plan: plan.result }) : plan;
  }, archiveId);
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(await deletedPreview.evaluate(frame => frame.isConnected), false);
  assert.equal(await page.locator('#playtest-path').inputValue(), 'original');
  assert.equal(await page.locator('#playtest-evidence').textContent(), '');
  assert.equal(await page.locator('#playtest-status').textContent(), '已删除时间线 store-check');

  await page.locator('#playtest-step').fill('4');
  await page.locator('#playtest-view').click();
  await page.waitForFunction(() => document.getElementById('playtest-status').textContent === '正在浏览第 4 步');
  const previewFrame = await page.locator('#preview iframe').elementHandle();
  const truncated = await page.evaluate(async archiveId => {
    const api = globalThis.godotPlayground;
    const plan = await api.plan_playtest_branch_truncation({ archiveId, timeline: 'original', step: 3 });
    return plan.ok ? api.truncate_playtest_branch({ archiveId, plan: plan.result }) : plan;
  }, archiveId);
  assert.equal(truncated.ok, true, JSON.stringify(truncated));
  assert.equal(await previewFrame.evaluate(frame => frame.isConnected), false);
  assert.equal(await page.locator('#playtest-step').inputValue(), '3');
  assert.equal(await page.locator('#playtest-status').textContent(), '时间线已截断至第 3 步');
  const replayState = await page.evaluate(archiveId => globalThis.godotPlayground.get_playtest_replay_state({ archiveId }), archiveId);
  assert.equal(replayState.result, null);

  await page.locator('#playtest-step').fill('1');
  await page.locator('#playtest-frame-id').fill(first.result.parked.frameId);
  const switched = await page.evaluate(input => globalThis.godotPlayground.create_playtest_branch(input),
    { archiveId, timeline: 'original', name: '反馈分支', frameId: third.result.parked.frameId, checkout: true });
  assert.equal(switched.ok, true, JSON.stringify(switched));
  const { head } = switched.result;
  assert.equal(await page.locator('#playtest-path').inputValue(), head.timeline);
  assert.equal(await page.locator('#playtest-step').inputValue(), '3');
  const beforeFeedback = await updatedAt();
  await page.locator('#playtest-feedback').fill('检查归档更新时间');
  await page.locator('#playtest-note').click();
  await page.waitForFunction(() => document.getElementById('playtest-status').textContent === '已保存该帧反馈');
  const afterFeedback = await updatedAt();
  assert(afterFeedback > beforeFeedback);
  const annotated = await page.evaluate(input => globalThis.godotPlayground.read_playtest_frame(input), { archiveId, ...head });
  assert(annotated.result.observations.some(note => note.kind === 'feedback' && note.data.text === '检查归档更新时间'));
  const exportUpdatedAt = (tab, archiveId) => tab.evaluate(async archiveId => {
    const receipt = await globalThis.godotPlayground.export_playtest_archive({ archiveId });
    if (!receipt.ok) throw Error(JSON.stringify(receipt.error));
    return receipt.result.updatedAt;
  }, archiveId);
  assert.equal(afterFeedback, await exportUpdatedAt(page, archiveId));

  const mismatchedArchive = path.join(output, 'mismatched-baseline.godotrecord');
  await copyFile(archiveFile, mismatchedArchive);
  const db = new DatabaseSync(mismatchedArchive);
  try {
    db.exec("UPDATE header SET json = json_set(json, '$.initial.store.count', 42) WHERE id = 1");
  } finally { db.close(); }
  await inputControl.setInputFiles(mismatchedArchive);
  const mismatch = await inputControl.evaluate(input => globalThis.godotPlayground.open_playtest_archive({ file: input.files[0] }));
  assert.equal(mismatch.ok, true, JSON.stringify(mismatch));
  let previewStarts = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/preview-playtest.html') previewStarts++;
  });
  const rejected = await page.evaluate(input => globalThis.godotPlayground.restore_playtest_checkpoint(input),
    { archiveId: mismatch.result.archiveId, timeline: 'original', step: 3 });
  assert.equal(rejected.error?.code, 'not_ready', JSON.stringify(rejected));
  assert.equal(previewStarts, 1);

  const live = await browser.newPage();
  await live.goto(origin(editor) + '/?presentationBackend=direct&previewOrigin=' + encodeURIComponent(origin(preview)));
  await live.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await live.locator('#import').setInputFiles(projectFile);
  await live.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().project.files['/src/Counter.ts']?.includes('scopedStorage'));
  await live.locator('#playtest-toggle').click();
  await live.locator('#playtest-record').click();
  await live.waitForFunction(() => globalThis.godotPlayground.get_playtest_archive().result?.capture
    && !document.querySelector('#playtest-mark-current').disabled, undefined, { timeout: 90_000 }).catch(async error => {
    const status = await live.locator('#playtest-status').textContent();
    throw Error('Live capture did not start: ' + status, { cause: error });
  });
  const paused = await live.evaluate(() => {
    const api = globalThis.godotPlayground;
    const { archiveId, capture } = api.get_playtest_archive().result;
    return api.pause_playtest_capture({ archiveId, ...capture });
  });
  assert.equal(paused.result?.step, 0, JSON.stringify(paused));
  const identity = { archiveId: paused.result.archiveId, runId: paused.result.runId, captureId: paused.result.captureId };
  const captureUpdatedAt = () => live.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.updatedAt);
  const beforeLiveWrite = await captureUpdatedAt();
  const capturedInput = await live.evaluate(input => globalThis.godotPlayground.capture_playtest_input_frame(input), {
    ...identity, inputTimeMs: 15, input: [increment(true)], storage: [{ op: 'set', scope: 'player', key: 'badge', value: 'paused' }],
  });
  assert.equal(capturedInput.result?.committedThrough, 1, JSON.stringify(capturedInput));
  const afterLiveWrite = await captureUpdatedAt();
  assert(afterLiveWrite > beforeLiveWrite);
  // The live export finalizes its own copy.
  await exportUpdatedAt(live, identity.archiveId);
  assert.equal(await captureUpdatedAt(), afterLiveWrite);
  const scoped = await live.evaluate(({ archiveId, runId }) =>
    globalThis.godotPlayground.read_playtest_storage({ archiveId, runId, scope: 'player', key: 'badge' }), identity);
  assert.equal(scoped.result?.value, 'paused', JSON.stringify(scoped));
  const replaced = await live.evaluate(identity => globalThis.godotPlayground.write_playtest_storage({
    ...identity, changes: [{ op: 'replace-all', value: { default: { slot: 1 }, player: { badge: 'replacement' } } }],
  }), identity);
  assert.equal(replaced.result?.committedThrough, 2, JSON.stringify(replaced));
  const replacement = await live.evaluate(({ archiveId, runId }) =>
    globalThis.godotPlayground.read_playtest_storage({ archiveId, runId, scope: 'player', key: 'badge' }), identity);
  assert.equal(replacement.result?.value, 'replacement', JSON.stringify(replacement));
  const resumed = await live.evaluate(identity => globalThis.godotPlayground.resume_playtest_capture(identity), identity);
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  await live.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().events.some(event =>
    event.kind === 'frame' && event.frame.kind === 'tick' && event.frame.simulationStep === 1));
  const runningWrite = await live.evaluate(identity => globalThis.godotPlayground.write_playtest_storage({
    ...identity, changes: [{ op: 'set', scope: 'player', key: 'badge', value: 'live' }],
  }), identity);
  assert.equal(runningWrite.ok, true, JSON.stringify(runningWrite));
  assert.equal(runningWrite.result.paused, false);
  const runningRead = await live.evaluate(({ archiveId, runId }) =>
    globalThis.godotPlayground.read_playtest_storage({ archiveId, runId, scope: 'player', key: 'badge' }), identity);
  assert.equal(runningRead.result?.value, 'live', JSON.stringify(runningRead));
  assert(runningRead.result.step >= runningWrite.result.step);
  if (!await live.locator('#playtest-dialog').evaluate(dialog => dialog.open)) await live.locator('#playtest-toggle').click();
  await live.locator('#playtest-feedback').fill('录制末帧反馈');
  await live.locator('#playtest-mark-current').click();
  await live.waitForFunction(() => document.getElementById('playtest-status').textContent.startsWith('已保存反馈到最后提交的第 '));
  assert.equal(await captureUpdatedAt(), await exportUpdatedAt(live, identity.archiveId));
  console.log('Verified Store history, timed input, scoped KV, archive timestamps, branch cleanup, and checkpoint fallback');
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
