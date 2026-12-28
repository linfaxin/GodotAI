// Run against a built Playground and its matching CLI. This exercises Native
// Counter, the real editor/preview protocol, input and browser SQLite OPFS.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const out = path.resolve(option('--out', '.artifacts/playtest-current-fork'));
const cli = option('--cli', fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url)));
const command = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 180_000 }));
const existing = option('--archive');
const source = path.resolve(existing ?? path.join(out, 'source.godotrecord'));
await mkdir(out, { recursive: true });
if (!existing) {
  const input = path.join(out, 'input.json');
  await writeFile(input, JSON.stringify({ steps: [
    { steps: 4 }, { steps: 1, input: [{ action: 'increment', pressed: true }] },
    { steps: 1, input: [{ action: 'increment', pressed: false }] }, ...Array(5).fill({ steps: 120 }),
  ] }));
  const result = command('record', path.join(site, 'playtest/counter-template.json'), '--site', site, '--input', input, '--out', source);
  assert.equal(result.committedThrough, 606);
}
const editor = createStaticServer(site), preview = createStaticServer(site);
const origin = server => 'http://127.0.0.1:' + server.address().port;
const serve = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (req, res) => {
  if (req.url !== '/preview-config.json') return serve(req, res);
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(preview) }));
});
await Promise.all([editor, preview].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
const unwrap = reply => {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.result;
};
let browser, page, phase = 'launch';
try {
  browser = await launchBrowser({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(90_000);
  page.on('pageerror', error => console.error(error));
  const call = (method, input) => page.evaluate(({ method, input }) => globalThis.godotPlayground[method](input), { method, input });
  async function pressAndWaitForCommit(identity, cut) {
    await page.locator('#preview iframe').contentFrame().locator('canvas').focus();
    await page.keyboard.press('Space');
    const deadline = Date.now() + 30_000;
    let state;
    do {
      state = unwrap(await call('get_playtest_capture_state', identity));
      if (state.committedThrough > cut) return state.committedThrough;
      await page.waitForTimeout(50);
    } while (Date.now() < deadline);
    assert.fail('No confirmed frame after step ' + cut + ': ' + JSON.stringify(state));
  }
  phase = 'load Workbench';
  await page.goto(origin(editor) + '/?playtestCheckpointSeek=1');
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  phase = 'open archive';
  await page.locator('#playtest-toggle').click();
  const file = page.locator('#playtest-file');
  await file.setInputFiles(source);
  unwrap(await file.evaluate(element => globalThis.godotPlayground.open_playtest_archive({ file: element.files[0] })));
  const { archiveId } = unwrap(await call('get_playtest_archive'));
  const address = { archiveId, timeline: 'original' };
  phase = 'restore checkpoint';
  const restored = unwrap(await call('restore_playtest_checkpoint', { ...address, step: 3 }));
  assert.equal(restored.parked.step, 3);
  phase = 'check rejected requests';
  // The same run can present the very same frame again. Its old request is stale even
  // though step, timeline, archive and stable frame ID are identical.
  let current = restored.parked;
  if (!existing) {
    const again = unwrap(await call('restore_playtest_checkpoint', { ...address, step: 3 }));
    assert.equal(again.inPlace, true);
    assert.equal(again.parked.runId, current.runId);
    assert.equal(again.parked.frameId, current.frameId);
    assert(again.parked.positionId > (current.positionId ?? 0));
    current = again.parked;
  }
  const request = { ...address, ...current, name: '  立即   分支 ' };
  const branches = async () => unwrap(await call('list_playtest_branches', { archiveId }));
  const before = await branches();
  assert.equal(before.branches.length, 1);
  const originalEnd = before.branches[0].through;
  const fork = 'fork_playtest_from_current_frame';
  const invalidRequests = [{ runId: 'stale' }, { frameId: crypto.randomUUID() }, { expectedRevision: crypto.randomUUID() }, { name: ' ' }];
  if (!existing) invalidRequests.push({ positionId: undefined }, { positionId: 0 });
  for (const invalid of invalidRequests) {
    assert.equal((await call(fork, { ...request, ...invalid })).ok, false);
    assert.deepEqual(await branches(), before);
  }
  phase = 'fork without input';
  const created = unwrap(await call(fork, { ...request, expectedRevision: before.revision }));
  assert.equal(created.ready, true, JSON.stringify(created));
  assert.equal(created.label, '立即 分支');
  const { timeline } = created.head;
  assert.notEqual(timeline, address.timeline);
  assert.equal(created.head.frameId, request.frameId);
  const capture = unwrap(await call('get_playtest_archive')).capture;
  assert.equal(capture.runId, request.runId);
  const active = { archiveId, ...capture };
  const preInput = await branches();
  assert.equal(preInput.activeTimeline, timeline);
  assert.equal(preInput.branches.length, 2);
  const branch = preInput.branches.find(item => item.id === timeline);
  assert.equal(branch.through, 3);
  assert.equal(branch.cut, 3);
  assert.equal(unwrap(await call('get_playtest_capture_state', active)).receivedThrough, 3);
  assert.equal((await call(fork, request)).error?.code, 'busy');
  phase = 'press Space and wait for first commit';
  const confirmedBeforeFinish = await pressAndWaitForCommit(active, branch.cut);
  phase = 'finish capture';
  const finish = unwrap(await call('finish_playtest_capture', active));
  assert.equal(finish.timeline, timeline);
  const after = await branches();
  assert.equal(after.branches.length, 2);
  assert.equal(after.activeTimeline, timeline);
  assert.equal(after.branches.find(item => item.id === 'original').through, originalEnd);
  const task = (taskId, timeline) => ({ taskId, op: 'query', field: '/count', at: { step: 4, timeline } });
  const result = unwrap(await call('read_playtest_store_plan', { archiveId, tasks: [task('parent', 'original'), task('child', timeline)] }));
  assert.deepEqual(result.results.map(item => item.value), [0, 1]);
  if (!await page.locator('#playtest-dialog').evaluate(dialog => dialog.open)) await page.locator('#playtest-toggle').click();
  phase = 'export archive';
  const download = page.waitForEvent('download');
  await page.locator('#playtest-export').click();
  const exported = path.join(out, 'branched.godotrecord');
  await (await download).saveAs(exported);
  phase = 'open a branch at the initial state without replaying input';
  const initial = unwrap(await call('read_playtest_frame', { ...address, step: 0 }));
  const empty = path.join(out, 'initial-branch.godotrecord');
  const { head } = command('branches', source, 'create', '--compat', '--name', '开局', '--frame-id', initial.frameId, '--out', empty);
  await file.setInputFiles(empty);
  const opened = unwrap(await file.evaluate(element => globalThis.godotPlayground.open_playtest_archive({ file: element.files[0] })));
  assert.deepEqual(opened.playhead, head);
  assert.equal(opened.verification, null);
  assert.equal(opened.parked, null);
  assert.equal(await page.locator('#playtest-step').inputValue(), '0');
  assert.equal(await page.locator('#playtest-frame-id').inputValue(), initial.frameId);
  phase = 'reopen original at its head and attach feedback there';
  const original = path.join(out, 'original.godotrecord');
  command('branches', empty, 'checkout', '--timeline', 'original', '--out', original);
  await file.setInputFiles(original);
  await page.locator('#playtest-open').click();
  await page.waitForFunction(() => document.querySelector('#playtest-path').value === 'original'
    && !document.querySelector('#playtest-open').disabled);
  const originalId = unwrap(await call('get_playtest_archive')).archiveId;
  async function checkFeedback(timeline, step, frameId) {
    assert.equal(await page.locator('#playtest-step').inputValue(), String(step));
    assert.equal(await page.locator('#playtest-frame-id').inputValue(), frameId);
    const text = 'Feedback at ' + step;
    await page.locator('#playtest-feedback').fill(text);
    await page.locator('#playtest-note').click();
    await page.waitForFunction(() => !document.querySelector('#playtest-note').disabled);
    const { observations } = unwrap(await call('read_playtest_frame', { archiveId: originalId, timeline, step }));
    assert(observations.some(note => note.kind === 'feedback' && note.data.text === text));
  }
  await checkFeedback('original', originalEnd, '');
  phase = 'checkout the initial branch without keeping the previous frame ID';
  await page.locator('#playtest-frame-id').fill(request.frameId);
  unwrap(await call('checkout_playtest_branch', { archiveId: originalId, timeline: head.timeline }));
  await checkFeedback(head.timeline, 0, initial.frameId);
  phase = 'open the exported branch at its head instead of the previous selection';
  await file.setInputFiles(exported);
  await page.locator('#playtest-open').click();
  await page.waitForFunction(id => document.querySelector('#playtest-path').value === id, timeline);
  assert.equal(await page.locator('#playtest-step').inputValue(), String(after.branches.find(item => item.id === timeline).through));
  assert.equal(await page.locator('#playtest-frame-id').inputValue(), '');
  if (originalEnd >= 600) {
    phase = 'keep the selected ten seconds on an immediate fork';
    const reopenedId = unwrap(await call('get_playtest_archive')).archiveId;
    unwrap(await call('restore_playtest_checkpoint', { archiveId: reopenedId, timeline: 'original', step: originalEnd }));
    await page.locator('#playtest-continuation-retention').selectOption('10');
    await page.locator('#playtest-fork-current').click();
    await page.locator('#playtest-dialog').waitFor({ state: 'hidden' });
    const identity = { archiveId: reopenedId, ...unwrap(await call('get_playtest_archive')).capture };
    await pressAndWaitForCommit(identity, originalEnd);
    const { range } = unwrap(await call('finish_playtest_capture', identity));
    assert.equal(range.last - range.first + 1, 600);
  }
  await browser.close();
  phase = 'verify exported branch';
  const reopened = command('branches', exported);
  assert.equal(reopened.branches.length, 2);
  assert.equal(reopened.branches.find(item => item.id === timeline).label, '立即 分支');
  assert.equal(reopened.activeTimeline, timeline);
  const verification = command('verify', exported, '--timeline', timeline);
  assert.equal(verification.ok, true);
  const receipt = { archiveId, timeline, runId: request.runId, frameId: request.frameId, step: request.step,
    invalidRequestsRejected: invalidRequests.length, beforeInput: branch.through, confirmedBeforeFinish, countAtFirstWrite: 1, originalCount: 0,
    paths: reopened.branches, verifiedThrough: verification.through };
  await writeFile(path.join(out, 'result.json'), JSON.stringify(receipt, null, 2));
  console.log(JSON.stringify(receipt));
} catch (error) {
  console.error('Failed to ' + phase);
  if (page && !page.isClosed()) console.error(await page.locator('#playtest-status').textContent({ timeout: 2000 }).catch(() => 'No status'));
  throw error;
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
