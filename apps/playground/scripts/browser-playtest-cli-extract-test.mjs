import { importNativeFixture } from './fixtures/native-store/project.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { verifyReplayHtml } from './browser-playtest-replay-test.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const directory = path.resolve(option('--out', '.artifacts/playtest-cli-extract'));
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
await mkdir(directory, { recursive: true });
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 120_000 });
const check = (...args) => {
  const result = run(...args);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return JSON.parse(result.stdout);
};
const reject = (code, ...args) => {
  const result = run(...args);
  assert.equal(result.status, 1, result.error?.message ?? result.stdout);
  const error = JSON.parse(result.stderr);
  assert.equal(error.code, code);
  return error;
};
const hash = async filename => createHash('sha256').update(await readFile(filename)).digest('hex');
const frameIdAt = (filename, step, ...flags) => {
  const { frameId } = check('frame', 'evidence', filename, '--step', String(step), ...flags);
  assert.equal(typeof frameId, 'string');
  return frameId;
};
const input = path.join(directory, 'input.json');
const replacement = path.join(directory, 'replacement.json');
const original = path.join(directory, 'original.godotrecord');
const main = path.join(directory, 'branched.godotrecord');
const swap = main + '.swp';
const baseline = path.join(directory, 'baseline.json');
const json = path.join(directory, 'trial.json');
const html = path.join(directory, 'trial.html');
const executable = path.join(directory, 'trial.godotrecord');
const stale = path.join(directory, 'stale.json');
const invalid = path.join(directory, 'invalid.json');

const steps = [true, false].map(pressed => ({ steps: 1, input: [{ action: 'increment', pressed }] }));
await writeFile(input, JSON.stringify({ steps }));
await writeFile(replacement, JSON.stringify({ steps: [...steps, ...steps] }));
assert.equal(check('record', path.join(site, 'playtest/counter-template.json'), '--site', site, '--input', input, '--out', original).committedThrough, 2);
assert.equal(check('branch', original, '--step', '2', '--name', 'candidate', '--input', input, '--out', main).committedThrough, 4);
const retiredId = frameIdAt(main, 4, '--timeline', 'candidate');
reject('E_PLAYTEST_SWAP_MISSING', 'extract', main, '--dry-run', '--from', '0', '--to', '0', '--out', invalid);
assert.equal(check('step', main, '--dry-run', '--timeline', 'candidate', '--expect-head', '4', '--from', '2',
  '--input', replacement).committedThrough, 6);

const mainHash = await hash(main);
const trial = ['--timeline', 'candidate', '--dry-run'];
const firstPage = check('frame', 'list', main, ...trial, '--from', '2', '--limit', '3');
assert.equal(firstPage.effectivePath, swap);
assert.equal(firstPage.nextStep, 5);
const secondPage = check('frame', 'list', main, ...trial, '--from', String(firstPage.nextStep), '--to', String(firstPage.toStep));
assert.equal(secondPage.nextStep, null);
const listed = [...firstPage.items, ...secondPage.items];
assert.deepEqual(listed.map(row => [row.step, row.ownerPath]), [
  [2, 'original'], [3, 'candidate'], [4, 'candidate'], [5, 'candidate'], [6, 'candidate'],
]);
const { frameId: startId } = listed[0];
const { frameId: endId } = listed.at(-1);
const feedbackFrame = listed[2];
const selectedFeedback = check('feedback', 'add', main, ...trial, '--frame-id', feedbackFrame.frameId,
  '--feedback-id', 'share:clip-feedback', '--text', 'Selected feedback from the branch clip').feedback;
const newerFeedback = check('feedback', 'add', main, ...trial, '--frame-id', feedbackFrame.frameId,
  '--text', 'Newer feedback at the same step').feedback;
const swapHash = await hash(swap);
assert.equal(startId, frameIdAt(original, 2));
assert.equal(endId, frameIdAt(main, 6, ...trial));
assert.notEqual(retiredId, listed[2].frameId);
reject('frame_unavailable', 'frame', 'list', main, ...trial, '--from-frame-id', retiredId);
assert.deepEqual(check('frames', main, 'candidate', '2', '3').map(row => row.step), [2, 3]);
const expectedCoordinates = { fromStep: 2, toStep: 6, fromFrameId: startId, toFrameId: endId };
const coordinates = ({ fromStep, toStep, fromFrameId, toFrameId }) => ({ fromStep, toStep, fromFrameId, toFrameId });
const range = [...trial, '--from-frame-id', startId, '--to-frame-id', endId];
const initialId = frameIdAt(main, 0);
const opening = check('extract', main, '--from-frame-id', initialId, '--to', '0', '--out', baseline);
assert.equal(opening.positions, 1);
assert.deepEqual(coordinates(opening), { fromStep: 0, toStep: 0, fromFrameId: initialId, toFrameId: initialId });
const initial = JSON.parse(await readFile(baseline, 'utf8'));
assert.equal(initial.baseline.store.count, 0);
assert.deepEqual(initial.frames, []);
const exported = check('extract', main, ...range, '--out', json);
assert.equal(exported.dryRun, true);
assert.equal(Object.hasOwn(exported, 'stale'), false);
assert.equal(exported.schemaVersion, 7);
assert.equal(exported.effectivePath, swap);
assert.equal(exported.positions, 5);
assert.deepEqual(coordinates(exported), expectedCoordinates);
const clip = JSON.parse(await readFile(json, 'utf8'));
assert.equal(clip.feedback, undefined);
assert.deepEqual(clip.frames.map(frame => [frame.step, frame.ownerPath]), [[2, 'original'], ...[3, 4, 5, 6].map(step => [step, 'candidate'])]);
for (const frame of clip.frames) {
  const query = check('frame', 'query', main, '--timeline', 'candidate', '--dry-run', '--step', String(frame.step));
  assert.deepEqual(frame.store, query.value);
}
const offlineExport = check('extract', main, ...trial, '--from', '2', '--from-frame-id', startId, '--to', '6', '--out', html);
assert.equal(offlineExport.positions, 5);
assert.deepEqual(coordinates(offlineExport), expectedCoordinates);
const browser = await launchBrowser({ headless: true, args: ['--no-sandbox'] });
let offline;
try {
  offline = await verifyReplayHtml(browser, html, { file: process.argv.includes('--file'), expected: {
    clip, anchor: 2, path: 'candidate', stores: { first: clip.frames[0].store, last: clip.frames.at(-1).store },
  } });
} finally { await browser.close(); }

const cut = check('extract', main, ...range, '--out', executable);
assert.deepEqual(coordinates(cut), expectedCoordinates);
assert.equal(cut.schemaVersion, 7);
assert.equal(cut.restoredFrom, 2);
assert.equal(cut.verifiedThrough, 6);
assert.deepEqual(cut.clip.owners, [{ path: 'original', first: 2, last: 2 }, { path: 'candidate', first: 3, last: 6 }]);
const prefixExecutable = path.join(directory, 'prefix.godotrecord');
const prefix = check('extract', main, ...range, '--replay-prefix', '--out', prefixExecutable);
assert.equal(prefix.clip.replayPrefix, true);
const derivedFile = path.join(directory, 'derived.godotrecord');
const replay = check('verify', executable);
assert.equal(replay.original.restoredFrom, 2);
assert.equal(replay.through, 6);
assert.equal(replay.source.digestFrom, 2);
assert.equal(replay.sourceTimelineSha256, cut.timelineSha256);
assert.deepEqual(replay.original.event.frame.store, clip.frames.at(-1).store);
const boundary = check('verify', executable, '--frame-id', startId);
assert.equal(boundary.frameId, startId);
assert.equal(boundary.original.event.command, 'restore-checkpoint');
assert.equal(boundary.through, 2);
const end = check('frame', 'evidence', executable, '--frame-id', endId);
assert.equal(end.step, 6);
assert.equal(end.sourceOwnerPath, 'candidate');
const clipListing = check('frame', 'list', executable, '--from-frame-id', startId, '--to-frame-id', endId);
assert.deepEqual(clipListing.items, listed.map(row => ({ ...row, ownerPath: 'original', sourceOwnerPath: row.ownerPath })));
reject('E_PLAYTEST', 'frame', 'query', executable, '--step', '1');
reject('clip_read_only', 'step', executable, '--dry-run', '--input', input);
await assert.rejects(stat(executable + '.swp'), { code: 'ENOENT' });

const reexport = path.join(directory, 'reexported.json');
assert.deepEqual(coordinates(check('extract', executable, '--from-frame-id', startId, '--to-frame-id', endId,
  '--out', reexport)), expectedCoordinates);
assert.deepEqual(JSON.parse(await readFile(reexport, 'utf8')).frames, clip.frames);
reject('frame_unavailable', 'extract', executable, '--from-frame-id', initialId, '--to-frame-id', endId, '--out', invalid);
reject('E_PLAYTEST', 'extract', main, ...trial, '--from-frame-id', endId, '--to-frame-id', startId, '--out', invalid);
reject('frame_unavailable', 'extract', main, ...range, '--from', '3', '--out', invalid);
reject('frame_unavailable', 'extract', main, ...trial, '--from', '2', '--to', '5', '--to-frame-id', endId, '--out', invalid);
await assert.rejects(stat(invalid), { code: 'ENOENT' });
const invalidHtml = path.join(directory, 'wrong-path.html');
reject('frame_unavailable', 'extract', main, '--from-frame-id', startId, '--to-frame-id', retiredId, '--out', invalidHtml);
await assert.rejects(stat(invalidHtml), { code: 'ENOENT' });
const invalidClip = path.join(directory, 'retired.godotrecord');
reject('frame_unavailable', 'extract', main, ...trial, '--from-frame-id', startId, '--to-frame-id', retiredId, '--out', invalidClip);
await assert.rejects(stat(invalidClip), { code: 'ENOENT' });

const legacy = path.join(directory, 'legacy.godotrecord');
const legacyJson = path.join(directory, 'legacy.json');
await copyFile(original, legacy);
const legacyDB = new DatabaseSync(legacy);
try { legacyDB.exec('DROP TABLE frame_ids'); }
finally { legacyDB.close(); }
const legacyExport = check('extract', legacy, '--from', '1', '--to', '2', '--out', legacyJson);
assert.equal(legacyExport.fromStep, 1);
assert.equal(legacyExport.toStep, 2);
assert.equal('fromFrameId' in legacyExport, false);
assert.equal('toFrameId' in legacyExport, false);

const divergent = path.join(directory, 'divergent.godotrecord');
const unpublished = path.join(directory, 'unpublished.godotrecord');
await copyFile(executable, divergent);
const damage = new DatabaseSync(divergent);
try { damage.prepare("UPDATE frames SET store_kind='full',store_json=? WHERE step=6").run('{"count":99}'); }
finally { damage.close(); }
const failed = reject('E_PLAYTEST_CLIP_VERIFICATION', 'extract', divergent, '--from', '2', '--to', '6', '--out', unpublished);
assert.equal(failed.diagnostics.original.event.step, 6);
assert.equal(failed.diagnostics.original.event.reason, 'diverged');
assert.equal(failed.diagnostics.source.digestThrough, 5);
await assert.rejects(stat(unpublished), { code: 'ENOENT' });

const jsonHash = await hash(json);
reject('EEXIST', 'extract', main, ...range, '--out', json);
assert.equal(await hash(json), jsonHash);
reject('E_PLAYTEST', 'extract', main, '--timeline', 'candidate', '--dry-run', '--from', '2', '--to', '7', '--out', invalid);
await assert.rejects(stat(invalid), { code: 'ENOENT' });
assert.equal(await hash(main), mainHash);
assert.equal(await hash(swap), swapHash);

const editor = new DatabaseSync(main);
try {
  editor.prepare("INSERT INTO observations(path,step,kind,json) VALUES ('original',2,'feedback',?)")
    .run('{"text":"External edit after export"}');
} finally { editor.close(); }
const changedMainHash = await hash(main);
assert.equal(check('inspect', main, '--dry-run').stale, true);
assert.equal(check('extract', main, ...trial, '--from-frame-id', endId, '--to-frame-id', endId, '--out', stale).effectivePath, swap);
assert.deepEqual(JSON.parse(await readFile(stale, 'utf8')).frames, clip.frames.slice(-1));
assert.equal(await hash(main), changedMainHash);
assert.equal(await hash(swap), swapHash);

const editorServer = createStaticServer(site);
const previewServer = createStaticServer(site);
const origin = server => 'http://127.0.0.1:' + server.address().port;
const serve = editorServer.listeners('request')[0];
editorServer.removeAllListeners('request');
editorServer.on('request', (request, response) => {
  if (request.url !== '/preview-config.json') return serve(request, response);
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(previewServer) }));
});
await Promise.all([editorServer, previewServer].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
let clipBrowser, clipPlayback, clipSharing;
try {
  clipBrowser = await launchBrowser({ headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const link = new URL(origin(editorServer));
  link.hash = new URLSearchParams({
    'playtest-archive': '/00000000-0000-0000-0000-000000000000.godotrecord',
    timeline: 'candidate', frameId: feedbackFrame.frameId, feedbackId: selectedFeedback.feedbackId,
    recordingRunId: check('inspect', main).header.recordingRun.runId,
  }).toString();
  const controls = page => ({
    get: name => page.locator('#playtest-' + name),
    async status(text) {
      await page.waitForFunction(expected => document.querySelector('#playtest-status').textContent.includes(expected),
        text, { timeout: 60_000 }).catch(async error => {
        throw Error('Expected ' + text + ', received ' + await this.get('status').textContent(), { cause: error });
      });
    },
    async open(file) {
      await this.get('file').setInputFiles(file);
      await this.get('open').click();
    },
    async evidence() { return JSON.parse(await this.get('evidence').textContent()); },
  });
  const page = await clipBrowser.newPage();
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: origin(editorServer) });
  await page.goto(link.href);
  const cold = controls(page);
  await cold.status('请选择并打开包含此反馈的试玩归档');
  await cold.open(executable);
  await cold.status('回放页面已准备好');
  assert.match(await cold.get('replay-summary').textContent(), /Selected feedback from the branch clip$/);
  assert.deepEqual((await cold.evidence()).store, clip.frames[2].store);
  assert.equal((await cold.evidence()).restoredFrom, 2);
  assert.equal(await cold.get('step').getAttribute('min'), '2');
  assert.equal(await cold.get('step').getAttribute('max'), '6');
  for (const control of ['takeover', 'continue-here', 'compare']) assert(await cold.get(control).isDisabled());
  await cold.get('feedback-link').click();
  await cold.status('已复制反馈分享链接');
  const copied = new URLSearchParams(new URL(await page.evaluate(() => navigator.clipboard.readText())).hash.slice(1));
  assert.equal(copied.get('timeline'), 'candidate');
  assert.equal(copied.get('feedbackId'), selectedFeedback.feedbackId);
  await cold.get('resume').click();
  await cold.status('已核验第 3–6 步');
  assert.equal((await cold.evidence()).step, 6);
  await cold.get('step').fill('2');
  await cold.get('seek').click();
  await cold.status('已恢复第 2 步');
  assert.equal((await cold.evidence()).frameId, startId);
  await page.waitForFunction(() => !document.getElementById('playtest-seek').disabled);
  const archiveId = () => page.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.archiveId);
  const opened = await archiveId();
  const preview = await page.locator('#preview iframe').elementHandle();
  const wrongLink = new URL(link);
  const wrong = new URLSearchParams(wrongLink.hash.slice(1));
  wrong.set('feedbackId', 'not-in-this-clip');
  await page.evaluate(hash => { location.hash = hash; }, wrong.toString());
  await cold.status('请选择并打开包含此反馈的试玩归档');
  await cold.open(executable);
  await cold.status('此反馈已失效或不在所选时间线');
  assert.equal(await archiveId(), opened);
  assert(await preview.evaluate(frame => frame === document.querySelector('#preview iframe')));

  const prefixPage = await clipBrowser.newPage();
  const fromStart = controls(prefixPage);
  await prefixPage.goto(link.href);
  await fromStart.status('请选择并打开包含此反馈的试玩归档');
  await fromStart.open(prefixExecutable);
  await fromStart.status('回放页面已准备好');
  assert.match(await fromStart.get('replay-summary').textContent(), /Selected feedback from the branch clip$/);
  assert.equal((await fromStart.evidence()).step, feedbackFrame.step);
  assert.equal((await fromStart.evidence()).restoredFrom, undefined);
  assert.equal(await fromStart.get('step').getAttribute('min'), '2');
  await fromStart.get('derive-clip').click();
  await fromStart.status('正在浏览第 4 步');
  const derived = prefixPage.waitForEvent('download');
  await fromStart.get('export').click();
  await (await derived).saveAs(derivedFile);
  await fromStart.get('takeover').click();
  await fromStart.status('分支已就绪');
  await prefixPage.frameLocator('#preview iframe').locator('canvas').focus();
  await prefixPage.keyboard.press('Space');
  await prefixPage.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().events.some(e => e.kind === 'started-branch'));
  const finished = await prefixPage.evaluate(() => {
    const api = globalThis.godotPlayground;
    const { archiveId, capture } = api.get_playtest_archive().result;
    return api.finish_playtest_capture({ archiveId, ...capture });
  });
  assert.equal(finished.ok, true, JSON.stringify(finished));
  assert.equal(finished.result.range.first, 2);
  clipPlayback = { feedbackId: selectedFeedback.feedbackId, sourceTimeline: 'candidate', restoredFrom: 2, feedbackStep: feedbackFrame.step,
    continuedThrough: 6, openedCheckpointDirectly: true, replayedHiddenPrefix: true, unmatchedImportPreservedPreview: true };

  const browserSource = path.join(directory, 'browser-source.godotrecord');
  await copyFile(swap, browserSource);
  const senderPage = await clipBrowser.newPage();
  const sender = controls(senderPage);
  await senderPage.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: origin(editorServer) });
  await senderPage.goto(origin(editorServer));
  await sender.get('toggle').click();
  await sender.open(browserSource);
  await sender.get('path').selectOption('candidate');
  await sender.get('step').fill(String(feedbackFrame.step));
  await sender.get('seek').click();
  await sender.status('已恢复第 4 步');
  assert.equal((await sender.evidence()).frameId, feedbackFrame.frameId);
  await senderPage.waitForFunction(() => !document.getElementById('playtest-replay-open').disabled);
  const sourceHeader = check('inspect', browserSource).header;
  const senderId = () => senderPage.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.archiveId);
  const sourceId = await senderId();
  const senderPreview = await senderPage.locator('#preview iframe').elementHandle();
  const hostInput = { archiveId: sourceId, timeline: 'candidate', before: 2, after: 1, feedbackId: selectedFeedback.feedbackId };
  const downloads = [];
  const recordDownload = download => downloads.push(download);
  senderPage.on('download', recordDownload);
  const host = await senderPage.evaluate(async ({ input, wrongFrameId }) => {
    const api = globalThis.godotPlayground;
    const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle('godotai-playtest-exports', { create: true });
    const list = async () => (await Array.fromAsync(directory.keys())).sort();
    const initialExports = await list();
    const missing = await api.export_playtest_feedback_clip({ ...input, feedbackId: 'missing' });
    const wrongFrame = await api.export_playtest_feedback_clip({ ...input, frameId: wrongFrameId });
    const abort = new AbortController();
    const cancelled = api.export_playtest_feedback_clip(input, abort.signal);
    abort.abort();
    const aborted = await cancelled;
    const exporting = api.export_playtest_feedback_clip(input);
    const busy = await api.export_playtest_feedback_clip(input);
    const reply = await exporting;
    if (!reply.ok) throw Error(JSON.stringify(reply.error));
    const { file, ...receipt } = reply.result;
    const exportsAfter = await list();
    return { receipt, filename: file.name, isFile: file instanceof File, size: file.size, url: URL.createObjectURL(file),
      initialExports, exportsAfter, errors: [missing.error?.code, wrongFrame.error?.code, aborted.error?.code, busy.error?.code] };
  }, { input: hostInput, wrongFrameId: startId });
  senderPage.off('download', recordDownload);
  assert.equal(downloads.length, 0);
  assert.equal(host.isFile, true);
  assert.equal(host.filename, 'playtest-2-5.godotrecord');
  assert.deepEqual(host.initialExports, host.exportsAfter);
  assert.deepEqual(host.errors, ['not_found', 'not_found', 'cancelled', 'busy']);
  assert.match(host.receipt.updatedAt, /Z$/);
  assert.deepEqual(host.receipt, {
    updatedAt: host.receipt.updatedAt, schema: 'godotai.playtest.feedback-share/1', recordingRunId: sourceHeader.recordingRun.runId, timeline: 'candidate',
    feedback: { step: feedbackFrame.step, frameId: feedbackFrame.frameId, feedbackId: selectedFeedback.feedbackId, text: selectedFeedback.text },
    range: { first: 2, last: 5 }, replayPrefix: false,
  });
  async function saveHostFile({url, filename, size}, target) {
    const [download] = await Promise.all([senderPage.waitForEvent('download', { timeout: 60_000 }),
      senderPage.evaluate(({url, filename}) => {
        const save = document.createElement('a');
        save.href = url;
        save.download = filename;
        save.click();
      }, {url, filename})]);
    await download.saveAs(target);
    await senderPage.evaluate(url => URL.revokeObjectURL(url), url);
    assert.equal((await stat(target)).size, size);
  }
  const hostedFile = path.join(directory, 'host-shared.godotrecord');
  await saveHostFile(host, hostedFile);

  const capture = await senderPage.evaluate(async input => {
    const api = globalThis.godotPlayground;
    const wrongFrame = await api.export_playtest_capture_clip({...input, from: {...input.from, step: 3}});
    const reversed = await api.export_playtest_capture_clip({...input, from: input.to, to: input.from});
    const reply = await api.export_playtest_capture_clip(input);
    if (!reply.ok) throw Error(JSON.stringify(reply.error));
    const {file, ...receipt} = reply.result;
    return {receipt, filename: file.name, size: file.size, url: URL.createObjectURL(file),
      errors: [wrongFrame.error?.code, reversed.error?.code]};
  }, {archiveId: sourceId, timeline: 'candidate', from: {frameId: startId}, to: {step: 3}});
  assert.deepEqual(capture.errors, ['not_found', 'invalid_input']);
  const captureEndId = listed[1].frameId;
  assert.match(capture.receipt.updatedAt, /Z$/);
  assert.deepEqual(capture.receipt, {updatedAt: capture.receipt.updatedAt, schema: 'godotai.playtest.capture-share/1', recordingRunId: sourceHeader.recordingRun.runId,
    timeline: 'candidate', range: {first: 2, last: 3, firstFrameId: startId, lastFrameId: captureEndId}, replayPrefix: false});
  const captureFile = path.join(directory, 'host-capture.godotrecord');
  await saveHostFile(capture, captureFile);
  const captureInfo = check('inspect', captureFile);
  assert.equal(captureInfo.schemaVersion, 7);
  assert.equal(captureInfo.updatedAt, capture.receipt.updatedAt);
  assert.deepEqual(captureInfo.header.clip, {timeline: 'candidate', first: 2, last: 3,
    owners: [{path: 'original', first: 2, last: 2}, {path: 'candidate', first: 3, last: 3}]});
  for (const step of [2, 3]) assert.equal(check('feedback', 'list', captureFile, '--step', String(step)).items.length, 0);
  const captureHash = await hash(captureFile);
  assert.equal(await senderId(), sourceId);
  assert(await senderPreview.evaluate(frame => frame === document.querySelector('#preview iframe')));

  await sender.get('replay-open').click();
  await sender.status('回放页面已准备好');
  assert.match(await sender.get('replay-summary').textContent(), /Newer feedback at the same step$/);
  await sender.get('replay-feedback').selectOption({ label: 'candidate · ' + selectedFeedback.text });
  await sender.get('replay-before').fill(String(2 / sourceHeader.contract.tickRate));
  await sender.get('replay-after').fill(String(1 / sourceHeader.contract.tickRate));
  const share = sender.get('replay-share-clip');
  assert(await share.isDisabled());
  await sender.get('replay-prepare').click();
  const expectedShareSummary = '第 2–5 步 · 反馈第 4 步 · ' + selectedFeedback.text;
  await sender.get('replay-summary').filter({ hasText: expectedShareSummary }).waitFor();
  async function downloadSharedClip(filename, wholeWindow = false) {
    const scope = sender.get('feedback-scope');
    if (wholeWindow) await scope.selectOption('window');
    else assert.equal(await scope.inputValue(), 'single');
    const pending = senderPage.waitForEvent('download', { timeout: 60_000 });
    await share.click();
    if (wholeWindow) {
      const modal = senderPage.locator('dialog:modal').filter({ hasText: '下载包含以上全部反馈的片段' });
      await modal.getByText(selectedFeedback.text, {exact: false}).waitFor();
      await modal.getByText(newerFeedback.text, {exact: false}).waitFor();
      await modal.getByRole('button', {name: '下载包含以上全部反馈的片段'}).click();
    }
    const download = await pending;
    assert.equal(download.suggestedFilename(), 'playtest-2-5.godotrecord');
    await download.saveAs(filename);
  }
  const sharedClip = path.join(directory, 'browser-shared.godotrecord');
  await downloadSharedClip(sharedClip);
  await sender.status('已下载回放片段并复制反馈分享链接');
  const sharedLink = await senderPage.evaluate(() => navigator.clipboard.readText());
  const sharedTarget = new URLSearchParams(new URL(sharedLink).hash.slice(1));
  assert.deepEqual(Object.fromEntries(sharedTarget), { 'playtest-archive': sourceId, timeline: 'candidate',
    frameId: feedbackFrame.frameId, recordingRunId: sourceHeader.recordingRun.runId, feedbackId: selectedFeedback.feedbackId });
  const sharedArchive = check('inspect', sharedClip);
  assert.equal(sharedArchive.schemaVersion, 7);
  assert.deepEqual(sharedArchive.header.clip, { timeline: 'candidate', first: 2, last: 5,
    feedbackTarget: { step: feedbackFrame.step, frameId: feedbackFrame.frameId, feedbackId: selectedFeedback.feedbackId },
    owners: [{ path: 'original', first: 2, last: 2 }, { path: 'candidate', first: 3, last: 5 }] });
  // Each independent export owns its revision, even when its content is identical.
  const hostedArchive = check('inspect', hostedFile);
  for (const file of [hostedArchive, sharedArchive]) assert.match(file.revision, /^[0-9a-f-]{36}$/);
  assert.notEqual(hostedArchive.revision, sharedArchive.revision);
  assert.deepEqual(hostedArchive, { ...sharedArchive, revision: hostedArchive.revision, updatedAt: host.receipt.updatedAt });
  assert.deepEqual(check('frames', hostedFile, 'original', '2', '5'), check('frames', sharedClip, 'original', '2', '5'));
  // The legacy host call retains the whole observation window. The UI defaults to the selected note.
  const allNotes = check('observations', hostedFile, 'original').filter(item => item.kind === 'feedback');
  assert.deepEqual(allNotes.map(item => item.data.feedbackId), [selectedFeedback.feedbackId, newerFeedback.feedbackId]);
  assert.deepEqual(check('observations', sharedClip, 'original'), [allNotes[0]]);
  const sharedFeedback = check('feedback', 'list', sharedClip, '--frame-id', feedbackFrame.frameId);
  assert.equal(sharedFeedback.items.find(item => item.feedbackId === selectedFeedback.feedbackId)?.text, selectedFeedback.text);
  const verifiedShare = check('verify', sharedClip);
  assert.equal(verifiedShare.original.restoredFrom, 2);
  assert.equal(verifiedShare.through, 5);

  // The same link should be available for manual copy when clipboard permission is denied.
  await senderPage.evaluate(() => {
    navigator.clipboard.writeText = async () => { throw new DOMException('Clipboard permission denied', 'NotAllowedError'); };
  });
  await sender.get('replay-share-prefix').check();
  const sharedPrefix = path.join(directory, 'browser-shared-prefix.godotrecord');
  await downloadSharedClip(sharedPrefix, true);
  assert.deepEqual(check('observations', sharedPrefix, 'original'), allNotes);
  await sender.status('已下载回放片段。也可手动复制选中的反馈分享链接。');
  assert.equal(await sender.get('replay-share-link-text').inputValue(), sharedLink);
  assert.deepEqual(check('inspect', sharedPrefix).header.clip, { ...sharedArchive.header.clip, replayPrefix: true });
  const verifiedPrefix = check('verify', sharedPrefix);
  assert.equal(verifiedPrefix.original.restoredFrom, undefined);
  assert.equal(verifiedPrefix.through, 5);
  assert.equal(await senderId(), sourceId);
  assert(await senderPreview.evaluate(frame => frame === document.querySelector('#preview iframe')));
  await sender.get('recover-list').click();
  await sender.status('请选择本地归档');
  assert.deepEqual(await sender.get('local').locator('option').evaluateAll(options => options.map(option => option.value)), [sourceId]);
  assert.equal(await hash(browserSource), swapHash);

  // Retire the existing game workers before opening a fresh recipient.
  await Promise.all([page.close(), prefixPage.close(), senderPage.close()]);
  const continued = check('step', derivedFile, '--replay-prefix', '--input', input);
  assert.equal(continued.committedThrough, 8);
  assert.deepEqual(continued.recoveryEvidence.replayed, { first: 1, last: 6 });
  reject('frame_unavailable', 'frame', 'evidence', derivedFile, '--step', '1');
  const recipientPage = await clipBrowser.newPage();
  const recipient = controls(recipientPage);
  await recipientPage.goto(origin(editorServer));
  await recipientPage.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await importNativeFixture(recipientPage, site);
  async function receiveClip(file, checkConcurrency = false) {
    await recipient.get('file').setInputFiles(file);
    return recipientPage.evaluate(async checkConcurrency => {
      const api = globalThis.godotPlayground;
      const file = document.getElementById('playtest-file').files[0];
      const input = {file};
      if (!checkConcurrency) return {reply: await api.open_playtest_feedback_clip(input)};
      const cancelled = await api.open_playtest_feedback_clip(input, AbortSignal.abort());
      const opening = api.open_playtest_feedback_clip(input);
      const busy = await api.open_playtest_feedback_clip(input);
      return {reply: await opening, errors: [cancelled.error?.code, busy.error?.code]};
    }, checkConcurrency);
  }
  const {reply: imported, errors: importErrors} = await receiveClip(hostedFile, true);
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.deepEqual(importErrors, ['cancelled', 'busy']);
  const receipt = imported.result;
  assert.equal(receipt.schema, 'godotai.playtest.feedback-replay/1');
  assert.equal(receipt.recordingRunId, host.receipt.recordingRunId);
  assert.equal(receipt.timeline, 'candidate');
  assert.equal(receipt.replayPrefix, false);
  assert.deepEqual(receipt.feedback, host.receipt.feedback);
  assert.deepEqual(receipt.range, host.receipt.range);
  assert.deepEqual(receipt.parked, {step: 4, frameId: feedbackFrame.frameId});
  assert.equal(receipt.verification.outcome, 'suffix-verified');
  assert.equal(receipt.verification.verifiedThrough, 4);
  assert.equal(receipt.verification.restoredFrom, 2);
  assert.match(receipt.verification.source.sha256, /^[a-f0-9]{64}$/);
  assert.equal(await recipientPage.locator('#playtest-dialog').evaluate(dialog => dialog.open), false);
  await recipient.get('toggle').click();
  await recipient.get('replay-prepare').click();
  await recipient.status('回放页面已准备好');
  assert.equal(await recipient.get('replay-summary').textContent(), expectedShareSummary);
  const received = await recipient.evidence();
  assert.equal(received.frameId, feedbackFrame.frameId);
  assert.equal(received.restoredFrom, 2);
  assert.deepEqual(received.store, clip.frames[2].store);

  const corruptShare = path.join(directory, 'browser-shared-invalid-target.godotrecord');
  await copyFile(sharedClip, corruptShare);
  const corrupt = new DatabaseSync(corruptShare);
  try { corrupt.prepare("UPDATE header SET json=json_set(json,'$.clip.feedbackTarget.frameId',?)").run(startId); }
  finally { corrupt.close(); }
  const corruptAssets = path.join(directory, 'host-shared-invalid-assets.godotrecord');
  await copyFile(hostedFile, corruptAssets);
  const assetDb = new DatabaseSync(corruptAssets);
  try { assetDb.exec("UPDATE assets SET bytes=zeroblob(length(bytes)) WHERE path='engine-release.json'"); }
  finally { assetDb.close(); }
  const recipientId = () => recipientPage.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.archiveId);
  const receivedId = await recipientId();
  assert.equal(receipt.archiveId, receivedId);
  const receivedPreview = await recipientPage.locator('#preview iframe').elementHandle();
  for (const file of [executable, corruptShare, corruptAssets]) {
    const {reply} = await receiveClip(file);
    assert.equal(reply.error?.code, 'invalid_input', JSON.stringify(reply));
    assert.equal(await recipientId(), receivedId);
    assert(await receivedPreview.evaluate(frame => frame === document.querySelector('#preview iframe')));
  }
  await recipient.open(corruptShare);
  await recipient.status('回放片段的分享定位与反馈记录不匹配');
  assert.equal(await recipientId(), receivedId);
  assert(await receivedPreview.evaluate(frame => frame === document.querySelector('#preview iframe')));

  // An explicit feedback link still selects its own feedback from the imported clip.
  const otherFeedbackLink = new URL(sharedLink);
  sharedTarget.set('feedbackId', newerFeedback.feedbackId);
  otherFeedbackLink.hash = sharedTarget.toString();
  await recipientPage.evaluate(hash => { location.hash = hash; }, otherFeedbackLink.hash);
  await recipient.get('replay-summary').filter({ hasText: newerFeedback.text }).waitFor();
  await recipientPage.waitForFunction(() => !document.getElementById('playtest-open').disabled);
  const {reply: prefixReplay} = await receiveClip(sharedPrefix);
  assert.equal(prefixReplay.ok, true, JSON.stringify(prefixReplay));
  assert.equal(prefixReplay.result.replayPrefix, true);
  assert.deepEqual(prefixReplay.result.feedback, receipt.feedback);
  assert.deepEqual(prefixReplay.result.parked, receipt.parked);
  assert.equal(prefixReplay.result.verification.outcome, 'verified');
  assert.equal(prefixReplay.result.verification.restoredFrom, undefined);
  // Rebuilding the picker must keep the verified note even when a newer note sorts first.
  if (!await recipient.get('dialog').evaluate(dialog => dialog.open)) await recipient.get('toggle').click();
  await recipient.get('assertion').fill('counted');
  await recipient.get('candidate-target').fill(String(prefixReplay.result.range.last));
  await recipient.get('compare').click();
  await recipient.status('候选验证通过');
  assert.equal((await recipient.evidence()).plan.feedback.feedbackId, selectedFeedback.feedbackId);
  assert(await recipient.get('save-candidate').isEnabled());
  await recipient.get('replay-open').click();
  await recipient.status('回放页面已准备好');
  assert.equal(await recipient.get('replay-summary').textContent(), expectedShareSummary);
  assert(await recipient.get('save-candidate').isEnabled());

  // Leaving the frame clears the picker. Selecting the newest note automatically must invalidate adoption.
  await recipient.get('step').fill('3');
  await recipient.get('step').fill('4');
  await recipient.get('replay-open').click();
  await recipient.get('replay-summary').filter({ hasText: newerFeedback.text }).waitFor();
  await recipientPage.waitForFunction(() => !document.getElementById('playtest-compare').disabled);
  assert(await recipient.get('save-candidate').isDisabled());
  assert.match(await recipient.get('candidate-status').textContent(), /请重新验证/);
  await recipient.get('compare').click();
  await recipient.status('候选验证反馈编号不匹配');
  assert(await recipient.get('save-candidate').isDisabled());

  // A host verification for the pinned note must not enable saving under a different selection.
  const hostCandidate = await recipientPage.evaluate(input => globalThis.godotPlayground.verify_playtest_candidate(input), {
    archiveId: prefixReplay.result.archiveId, timeline: prefixReplay.result.localTimeline,
    assertion: 'counted', mode: 'regression', preserveThrough: 0, targetStep: prefixReplay.result.range.last,
    feedbackId: selectedFeedback.feedbackId, feedbackStep: feedbackFrame.step,
  });
  assert.equal(hostCandidate.canAdopt, true, JSON.stringify(hostCandidate));
  assert.equal(hostCandidate.result.plan.feedback.feedbackId, selectedFeedback.feedbackId);
  assert.match(await recipient.get('replay-feedback').locator('option:checked').textContent(), /Newer feedback/);
  assert(await recipient.get('save-candidate').isDisabled());
  assert.match(await recipient.get('candidate-status').textContent(), /请重新验证/);

  const divergentShare = path.join(directory, 'host-shared-diverged.godotrecord');
  await copyFile(hostedFile, divergentShare);
  const divergentDb = new DatabaseSync(divergentShare);
  try { divergentDb.prepare("UPDATE frames SET store_kind='full',store_json=? WHERE step=4").run('{"count":99}'); }
  finally { divergentDb.close(); }
  const {reply: divergence} = await receiveClip(divergentShare);
  assert.equal(divergence.ok, true, JSON.stringify(divergence));
  assert.equal(divergence.result.parked, null);
  assert.equal(divergence.result.verification.outcome, 'mismatch');
  assert.equal(divergence.result.verification.verifiedThrough, 3);
  assert.equal(divergence.result.verification.reason, 'diverged');

  await recipientPage.close();
  const capturePage = await clipBrowser.newPage();
  const capturing = controls(capturePage);
  await capturePage.goto(origin(editorServer));
  await capturing.get('file').setInputFiles(captureFile);
  const receiveCapture = startAt => capturePage.evaluate(startAt => globalThis.godotPlayground.open_playtest_capture_clip(
    {file: document.getElementById('playtest-file').files[0], startAt}), startAt);
  const defaultCapture = await receiveCapture();
  assert.equal(defaultCapture.ok, true, JSON.stringify(defaultCapture));
  assert.deepEqual(defaultCapture.result.parked, {step: 2, frameId: startId});
  const capturePreview = await capturePage.locator('#preview iframe').elementHandle();
  assert.equal((await receiveCapture({frameId: feedbackFrame.frameId})).error?.code, 'not_found');
  assert.equal(await capturePage.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.archiveId), defaultCapture.result.archiveId);
  assert(await capturePreview.evaluate(frame => frame === document.querySelector('#preview iframe')));

  const receivedCapture = await receiveCapture({frameId: captureEndId});
  assert.equal(receivedCapture.ok, true, JSON.stringify(receivedCapture));
  const openedCapture = receivedCapture.result;
  assert.equal(openedCapture.schema, 'godotai.playtest.capture-replay/1');
  assert.equal(openedCapture.recordingRunId, capture.receipt.recordingRunId);
  assert.equal(openedCapture.timeline, 'candidate');
  assert.deepEqual(openedCapture.range, {first: 2, last: 3});
  assert.deepEqual(openedCapture.parked, {step: 3, frameId: captureEndId});
  assert.equal(openedCapture.verification.outcome, 'suffix-verified');
  assert.equal(openedCapture.verification.verifiedThrough, 3);
  await capturing.get('toggle').click();
  await capturing.get('feedback').fill('Feedback added after capture handoff');
  await capturing.get('note').click();
  await capturing.status('已保存该帧反馈');
  const annotated = await capturePage.evaluate(input => globalThis.godotPlayground.read_playtest_frame(input), {
    archiveId: openedCapture.archiveId, timeline: 'original', frameId: captureEndId,
  });
  assert.equal(annotated.ok, true, JSON.stringify(annotated));
  assert.equal(annotated.result.sourceOwnerPath, 'candidate');
  const annotation = annotated.result.observations.find(note => note.kind === 'feedback');
  assert.equal(annotation.data.text, 'Feedback added after capture handoff');
  assert.equal(annotation.data.frameId, captureEndId);
  assert.equal(await hash(captureFile), captureHash);

  clipSharing = { feedbackId: selectedFeedback.feedbackId, range: [2, 5], clipboardFallback: true,
    replayPrefixOptIn: true, senderPreviewPreserved: true, isolatedRecipientOpenedFileWithoutLink: true,
    invalidTargetPreservedRecipientPreview: true, explicitLinkSelectedOwnFeedback: true,
    hostExport: { filename: host.filename, size: host.size, receipt: host.receipt, errors: host.errors,
      noAutomaticDownload: true, fileReadableAfterTemporaryCleanup: true },
    hostImport: { receipt, importErrors, invalidImportsPreservedPreview: true,
      prefixOutcome: prefixReplay.result.verification.outcome, mismatch: divergence.result.verification },
    capture: { exported: capture.receipt, defaultStep: defaultCapture.result.parked.step, opened: openedCapture,
      receivedWithoutFeedback: true, invalidStartPreservedPreview: true, annotation: annotation.data } };
} finally {
  await clipBrowser?.close();
  await Promise.all([editorServer, previewServer].map(server => new Promise(resolve => server.close(resolve))));
}

const result = { exported, offline, executable: cut, boundaryVerified: true, boundaryFrameId: boundary.frameId,
  clipPlayback, clipSharing,
  frameList: { firstPage, secondPage, clipListing, usedForExtraction: true },
  frameTargets: { ...expectedCoordinates, initialId, retiredId, wrongTimelineRejected: true, retiredIdRejected: true,
    mismatchedStepRejected: true, reexportedById: true, legacyNumericRange: true },
  rejectedDivergenceAt: failed.diagnostics.original.event.step,
  firstStore: clip.frames[0].store, lastStore: clip.frames.at(-1).store,
  owners: clip.frames.map(frame => ({ step: frame.step, path: frame.ownerPath })), sourceBytesUnchanged: true,
  existingOutputUnchanged: true, staleSidecarExported: true };
await writeFile(path.join(directory, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
