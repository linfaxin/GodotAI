import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const output = path.resolve(option('--out', '.artifacts/playtest-live-capture'));
await mkdir(output, { recursive: true });
const editor = createStaticServer(site), preview = createStaticServer(site);
const origin = server => 'http://127.0.0.1:' + server.address().port;
const serve = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (request, response) => {
  if (request.url !== '/preview-config.json') return serve(request, response);
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(preview) }));
});
await Promise.all([editor, preview].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));

let browser;
try {
  browser = await launchBrowser({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const player = await browser.newPage();
  await player.addInitScript(() => {
    globalThis.liveCaptureWire = [];
    const NativeWorker = Worker;
    globalThis.Worker = class extends NativeWorker {
      constructor(url, options) {
        super(url, options);
        if (!new URL(url, location.href).pathname.endsWith('/playtest-archive.worker.js')) return;
        this.operations = new Map();
        this.addEventListener('message', ({data}) => {
          if (data.progress || !this.operations.has(data.id)) return;
          const op = this.operations.get(data.id);
          this.operations.delete(data.id);
          globalThis.liveCaptureWire.push({id: data.id, op, kind: 'reply', through: data.value?.through, error: data.error, at: performance.now()});
        });
      }
      postMessage(message, ...transfer) {
        if (this.operations && (message.op === 'append' || message.op === 'export-live-capture-share')) {
          this.operations.set(message.id, message.op);
          globalThis.liveCaptureWire.push({id: message.id, op: message.op, kind: 'request', at: performance.now()});
        }
        return super.postMessage(message, ...transfer);
      }
    };
  });
  const control = (page, name) => page.locator('#playtest-' + name);
  const status = (page, text) => page.waitForFunction(text => document.getElementById('playtest-status').textContent.includes(text),
    text, { timeout: 90_000 }).catch(async error => {
    throw Error('Expected ' + text + ', received ' + await control(page, 'status').textContent(), {cause: error});
  });
  const waitForCommit = through => player.waitForFunction(through => globalThis.liveCaptureWire.some(event =>
    event.op === 'append' && event.kind === 'reply' && event.through >= through), through);
  await player.goto(origin(editor));
  await player.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await control(player, 'toggle').click();
  await control(player, 'native-template').click();
  await status(player, '模板已打开');
  await control(player, 'store-delta').check();
  await control(player, 'record').click();
  await status(player, '正在录制。');
  const archiveId = await player.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.archiveId);
  const empty = await player.evaluate(archiveId => globalThis.godotPlayground.export_playtest_live_capture_clip({archiveId}), archiveId);
  assert.equal(empty.error?.code, 'not_ready', JSON.stringify(empty));

  const previewFrame = await player.locator('#preview iframe').elementHandle();
  await player.locator('#preview iframe').contentFrame().locator('canvas').focus();
  await player.keyboard.press('Space', {delay: 45});
  await waitForCommit(32);
  const recentSteps = 12;
  const snapshot = await player.evaluate(async input => {
    const api = globalThis.godotPlayground;
    const abort = new AbortController();
    const cancelled = api.export_playtest_live_capture_clip(input, abort.signal);
    abort.abort();
    const cancelledReply = await cancelled;
    const capturing = api.export_playtest_live_capture_clip(input);
    const busy = await api.export_playtest_live_capture_clip(input);
    const reply = await capturing;
    if (!reply.ok) throw Error(JSON.stringify(reply));
    const {file, ...receipt} = reply.result;
    return {receipt, filename: file.name, size: file.size, url: URL.createObjectURL(file),
      cancelled: cancelledReply.error?.code, busy: busy.error?.code, events: globalThis.liveCaptureWire.slice()};
  }, {archiveId, recentSteps});
  assert.equal(snapshot.cancelled, 'cancelled');
  assert.equal(snapshot.busy, 'busy');
  assert.equal(snapshot.receipt.schema, 'godotai.playtest.capture-share/1');
  assert.equal(snapshot.receipt.timeline, 'original');
  const {first, last, firstFrameId, lastFrameId} = snapshot.receipt.range;
  assert.equal(last - first + 1, recentSteps);
  assert(last >= 32);
  const completed = snapshot.events.findLastIndex(event => event.op === 'export-live-capture-share' && event.kind === 'reply' && !event.error);
  const started = snapshot.events.findIndex(event => event.kind === 'request' && event.id === snapshot.events[completed].id);
  const continuedDuringExport = snapshot.events.slice(started + 1, completed).filter(event =>
    event.op === 'append' && event.kind === 'reply' && event.through > last);
  assert(continuedDuringExport.length > 0, 'A newer frame batch must commit before the live snapshot returns');
  assert(await previewFrame.evaluate(frame => frame === document.querySelector('#preview iframe')));
  assert.equal(await control(player, 'dialog').evaluate(dialog => dialog.open), false);

  const captureFile = path.join(output, 'live-capture.godotrecord');
  const [download] = await Promise.all([player.waitForEvent('download'), player.evaluate(({url, filename}) => {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
  }, snapshot)]);
  await download.saveAs(captureFile);
  await player.evaluate(url => URL.revokeObjectURL(url), snapshot.url);
  const bytes = await readFile(captureFile);
  assert.equal(bytes.length, snapshot.size);
  const digest = data => createHash('sha256').update(data).digest('hex');
  const frozenDigest = digest(bytes);
  await player.keyboard.press('Space', {delay: 45});
  await waitForCommit(last + 36);
  await control(player, 'toggle').click();
  await control(player, 'finish').click();
  await status(player, '录制结束');
  const finalCapture = JSON.parse(await control(player, 'evidence').textContent());
  if (finalCapture.reason !== 'complete') {
    const recentArchiveEvents = await player.evaluate(() => globalThis.liveCaptureWire.slice(-40));
    console.error(JSON.stringify({finalCapture, range: snapshot.receipt.range, recentArchiveEvents}, null, 2));
  }
  assert.equal(finalCapture.reason, 'complete');
  assert(finalCapture.committedThrough >= last + 36);
  assert.equal(digest(await readFile(captureFile)), frozenDigest);

  const {archive, close} = await readPlaytestArchive(captureFile);
  try {
    assert.equal(archive.schemaVersion, 3);
    assert.equal(archive.header.clip.first, first);
    assert.equal(archive.paths()[0].through, last);
    assert.equal(archive.frameTarget('original', first).frameId, firstFrameId);
    assert.equal(archive.frameTarget('original', last).frameId, lastFrameId);
  } finally { close(); }

  // Reopening in a fresh document exercises branch asset preparation from persisted data.
  await player.reload();
  await control(player, 'toggle').click();
  await control(player, 'recover-list').click();
  await status(player, '请选择本地归档');
  await control(player, 'local').selectOption(archiveId);
  await control(player, 'recover').click();
  await status(player, '已打开最后一次提交的数据');

  const cut = 12;
  await control(player, 'step').fill(String(cut));
  await control(player, 'restore').click();
  await status(player, '已恢复第 ' + cut + ' 步');
  await control(player, 'takeover').click();
  await status(player, '分支已就绪');
  const unstartedBranch = await player.evaluate(archiveId =>
    globalThis.godotPlayground.export_playtest_live_capture_clip({archiveId}), archiveId);
  assert.equal(unstartedBranch.error?.code, 'not_ready', JSON.stringify(unstartedBranch));
  await player.evaluate(() => { globalThis.liveCaptureWire = []; });
  await player.locator('#preview iframe').contentFrame().locator('canvas').focus();
  await player.keyboard.press('Space', {delay: 45});
  await waitForCommit(cut + 8);
  const branchRange = await player.evaluate(async archiveId => {
    const reply = await globalThis.godotPlayground.export_playtest_live_capture_clip({archiveId});
    if (!reply.ok) throw Error(JSON.stringify(reply));
    const {file, ...receipt} = reply.result;
    return receipt;
  }, archiveId);
  assert.match(branchRange.timeline, /^branch-/);
  assert.equal(branchRange.range.first, cut + 1);
  assert(branchRange.range.last >= cut + 8);
  await control(player, 'toggle').click();
  await control(player, 'finish').click();
  await status(player, '录制结束');
  assert.equal(JSON.parse(await control(player, 'evidence').textContent()).reason, 'complete');

  await player.close();
  const recipient = await browser.newPage();
  await recipient.goto(origin(editor));
  await control(recipient, 'file').setInputFiles(captureFile);
  const replay = await recipient.evaluate(frameId => globalThis.godotPlayground.open_playtest_capture_clip({
    file: document.getElementById('playtest-file').files[0], startAt: {frameId},
  }), lastFrameId);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.deepEqual(replay.result.parked, {step: last, frameId: lastFrameId});
  assert.equal(replay.result.verification.outcome, 'suffix-verified');
  assert.equal(replay.result.verification.verifiedThrough, last);
  const report = {snapshot: snapshot.receipt, continuedDuringExport, finalCapture, branchRange, replay: replay.result, frozenDigest};
  await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
