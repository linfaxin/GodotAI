import { importNativeFixture } from './fixtures/native-store/project.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { waitForStarterPreview } from './playtest-acceptance.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const output = path.resolve(option('--out', '.artifacts/playtest-live-capture'));
const rolling = process.argv.includes('--rolling');
const captureStateTest = process.argv.includes('--capture-state');
const pauseCapture = captureStateTest || process.argv.includes('--pause-capture');
const stopCapture = process.argv.includes('--stop-capture');
const disableCaptureHistory = process.argv.includes('--disable-capture-history');
const windowSteps = 600;
const branchWindowSteps = rolling && process.argv.includes('--override-window') ? 1800 : windowSteps;
await mkdir(output, { recursive: true });
const editor = createStaticServer(site), preview = createStaticServer(site);
const origin = server => 'http://127.0.0.1:' + server.address().port;
const instrumentedWorker = rolling ? `(() => {
  const timer = globalThis.setTimeout.bind(globalThis);
  const send = globalThis.postMessage.bind(globalThis);
  let nextStage, snapshotId, heldEncoding, release;
  globalThis.addEventListener('message', ({data}) => {
    if (data?.snapshotTest === 'arm') { nextStage = 'backup'; heldEncoding = false; }
    if (data?.op === 'export-live-snapshot' && nextStage === 'backup') snapshotId = data.id;
    if (data?.snapshotTest === 'release') release?.();
  });
  globalThis.postMessage = (data, ...args) => {
    if (snapshotId !== undefined && data?.id === snapshotId && data.progress && !heldEncoding) {
      nextStage = 'encoding';
      heldEncoding = true;
    }
    return send(data, ...args);
  };
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (nextStage && delay === 0) {
      const stage = nextStage;
      nextStage = undefined;
      release = () => timer(callback, delay, ...args);
      send({snapshotTest: stage});
      return 0;
    }
    return timer(callback, delay, ...args);
  };
})();\n` + await readFile(path.join(site, 'playtest-archive.worker.js'), 'utf8') : null;
const serve = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (request, response) => {
  if (instrumentedWorker && request.url === '/playtest-archive.worker.js') {
    response.writeHead(200, {'Content-Type': 'text/javascript', 'Cross-Origin-Embedder-Policy': 'require-corp'}).end(instrumentedWorker);
    return;
  }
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
          if (data.snapshotTest === 'backup' || data.snapshotTest === 'encoding') {
            globalThis.fullSnapshotStage = data.snapshotTest;
            globalThis.releaseFullSnapshot = () => NativeWorker.prototype.postMessage.call(this, {snapshotTest: 'release'});
            return;
          }
          if (data.progress || !this.operations.has(data.id)) return;
          const op = this.operations.get(data.id);
          this.operations.delete(data.id);
          globalThis.liveCaptureWire.push({id: data.id, op, kind: 'reply', through: data.value?.through, error: data.error, at: performance.now()});
          if (op === 'append' && this.releaseStop && data.value?.through >= globalThis.delayStopUntil) {
            this.releaseStop();
            this.releaseStop = undefined;
            globalThis.delayStopUntil = undefined;
          }
        });
        this.addEventListener('message', event => {
          if (this.heldAppendId !== undefined && event.data.id === this.heldAppendId && !event.data.progress) {
            this.heldAppendId = undefined;
            if (event.data.error) return;
            const { data } = event;
            event.stopImmediatePropagation();
            globalThis.heldAppendThrough = data.value.through;
            globalThis.releaseAppendReceipt = () => this.dispatchEvent(new MessageEvent('message', { data }));
            return;
          }
          if (this.lostFinishId === undefined || event.data.id !== this.lostFinishId || event.data.error || event.data.progress) return;
          this.lostFinishId = undefined;
          event.stopImmediatePropagation();
          queueMicrotask(() => this.dispatchEvent(new Event('messageerror')));
        });
      }
      postMessage(message, ...transfer) {
        // Let real appends trim the checked frame before the driver closes the capture.
        if (this.operations && message.op === 'summary' && globalThis.delayStopUntil) {
          this.releaseStop = () => super.postMessage(message, ...transfer);
          return;
        }
        if (this.operations && message.op === 'export-live-snapshot' && globalThis.holdFullSnapshot) {
          globalThis.holdFullSnapshot = false;
          super.postMessage({snapshotTest: 'arm'});
        }
        if (this.operations && (message.op === 'append' || message.op === 'finish' || message.op === 'export-live-capture-share')) {
          this.operations.set(message.id, message.op);
          if (message.op === 'append' && globalThis.holdAppendReceipt) {
            this.heldAppendId = message.id;
            globalThis.holdAppendReceipt = false;
          }
          globalThis.liveCaptureWire.push({id: message.id, op: message.op, kind: 'request', at: performance.now(),
            recentSteps: message.selection?.recentSteps, recentSeconds: message.selection?.recentSeconds, path: message.path});
          if (message.op === 'finish' && globalThis.dropFinishReceipt) {
            this.lostFinishId = message.id;
            globalThis.dropFinishReceipt = false;
          }
          if (message.op === 'finish' && globalThis.onCaptureFinish) {
            const onFinish = globalThis.onCaptureFinish;
            globalThis.onCaptureFinish = undefined;
            onFinish();
          }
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
  async function waitForCommit(through) {
    try {
      const result = await player.waitForFunction(through => {
        if (globalThis.liveCaptureWire.some(event => event.op === 'append' && event.kind === 'reply' && event.through >= through)) return 'committed';
        const status = document.getElementById('playtest-status').textContent;
        return status?.startsWith('录制结束') ? status : false;
      }, through, { timeout: 90_000 });
      assert.equal(await result.jsonValue(), 'committed');
    } catch (error) {
      const recent = await player.evaluate(() => globalThis.liveCaptureWire.slice(-16));
      throw Error('Expected a committed frame at ' + through + '. ' + await control(player, 'status').textContent()
        + ' ' + await control(player, 'evidence').textContent() + ' ' + JSON.stringify(recent), {cause: error});
    }
  }
  await player.goto(origin(editor) + (disableCaptureHistory ? '/?playtestCaptureHistory=0' : '/'));
  await player.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  assert(await control(player, 'live-share-bar').isHidden());
  await importNativeFixture(player, site);
  await control(player, 'toggle').click();
  assert.equal(await control(player, 'retention').inputValue(), '0');
  if (rolling) await control(player, 'retention').selectOption('10');
  await control(player, 'record').click();
  await status(player, '正在录制。');
  assert(await control(player, 'live-share').isDisabled());
  const windows = control(player, 'live-windows');
  assert.equal(await windows.locator('[aria-pressed=true]').textContent(), '30 秒');
  assert.deepEqual(await windows.locator('button').allTextContents(), ['10 秒', '30 秒', '60 秒']);
  const currentArchive = () => player.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result);
  const stopCurrentCapture = async archiveId => {
    const reply = await player.evaluate(archiveId => {
      const api = globalThis.godotPlayground;
      const { capture } = api.get_playtest_archive().result;
      return api.stop_playtest_replay({ archiveId, capture });
    }, archiveId);
    assert(reply.ok, JSON.stringify(reply));
    assert.equal(reply.result.schema, 'godotai.playtest.replay-stop/1');
    assert.equal(reply.result.capture.archiveId, archiveId);
    assert.equal(reply.result.capture.recording.reason, 'complete');
    return reply.result;
  };
  let { archiveId } = await currentArchive();
  let emptyCaptureStop;
  if (stopCapture) {
    emptyCaptureStop = await stopCurrentCapture(archiveId);
    assert.equal(emptyCaptureStop.timeline, 'original');
    assert.equal(emptyCaptureStop.parked, null);
    assert.equal(emptyCaptureStop.target, null);
    assert.equal(emptyCaptureStop.verification, null);
    assert.deepEqual(emptyCaptureStop.capture.range, {first: 0, last: 0});
    assert.equal((await currentArchive()).capture, undefined);
    await control(player, 'toggle').click();
    if (rolling) await control(player, 'retention').selectOption('10');
    await control(player, 'record').click();
    await status(player, '正在录制。');
    ({ archiveId } = await currentArchive());
  }
  const finishCapture = async ({abort = false, dropReceipt = false} = {}) => {
    const reply = await player.evaluate(async ({archiveId, abort, dropReceipt}) => {
      const api = globalThis.godotPlayground;
      const capture = api.get_playtest_archive().result.capture;
      globalThis.dropFinishReceipt = dropReceipt;
      const controller = new AbortController();
      const finishing = api.finish_playtest_capture({archiveId, ...capture}, controller.signal);
      if (abort) controller.abort();
      return finishing;
    }, {archiveId, abort, dropReceipt});
    assert.equal(reply.ok, true, JSON.stringify(reply));
    const result = reply.result;
    assert.equal(result.schema, 'godotai.playtest.capture-finish/1');
    assert.equal(result.archiveId, archiveId);
    assert.equal(result.recording.acceptedThrough, result.recording.committedThrough);
    assert.equal(result.recording.reason, 'complete', JSON.stringify(result));
    assert(result.parked?.frameId, JSON.stringify(result));
    return result;
  };
  const empty = await player.evaluate(archiveId => globalThis.godotPlayground.export_playtest_live_capture_clip({archiveId}), archiveId);
  assert.equal(empty.error?.code, 'not_ready', JSON.stringify(empty));
  const emptyFull = await player.evaluate(archiveId => globalThis.godotPlayground.export_playtest_archive({archiveId}), archiveId);
  assert.equal(emptyFull.error?.code, 'not_ready', JSON.stringify(emptyFull));

  const previewFrame = await player.locator('#preview iframe').elementHandle();
  await player.locator('#preview iframe').contentFrame().locator('canvas').focus();
  const controlCapture = async paused => {
    const reply = await player.evaluate(({ archiveId, paused }) => {
      const api = globalThis.godotPlayground;
      const input = { archiveId, ...api.get_playtest_archive().result.capture };
      return paused ? api.pause_playtest_capture(input) : api.resume_playtest_capture(input);
    }, { archiveId, paused });
    assert(reply.ok, JSON.stringify(reply));
    const receipt = reply.result;
    assert.equal(receipt.schema, 'godotai.playtest.capture-control/1');
    assert.equal(receipt.paused, paused);
    if (paused) assert.equal(receipt.committedThrough, receipt.step);
    const context = await currentArchive();
    assert.equal(context.capturePaused, paused);
    assert.deepEqual(context.capture, { runId: receipt.runId, captureId: receipt.captureId });
    return receipt;
  };
  const appendRequests = () => player.evaluate(() => globalThis.liveCaptureWire.filter(event => event.op === 'append' && event.kind === 'request').length);
  const readCaptureState = async () => {
    const reply = await player.evaluate(archiveId => {
      const api = globalThis.godotPlayground;
      return api.get_playtest_capture_state({ archiveId, ...api.get_playtest_archive().result.capture });
    }, archiveId);
    assert(reply.ok, JSON.stringify(reply));
    assert.equal(reply.result.schema, 'godotai.playtest.capture-state/1');
    assert.equal(reply.result.archiveId, archiveId);
    return reply.result;
  };
  async function waitForQueuedSpace() {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const state = await readCaptureState();
      if (state.pendingEventCount === 2) return state;
      assert(Date.now() < deadline, 'Expected queued Space press and release, got ' + JSON.stringify(state));
      await player.waitForTimeout(50);
    }
  }
  let captureStates;
  if (captureStateTest) {
    const waiting = await readCaptureState();
    assert.equal(waiting.status, 'waiting-input');
    assert.equal(waiting.liveAdvancing, false);
    assert.equal(waiting.timeline, 'original');
    assert.deepEqual([waiting.step, waiting.receivedThrough, waiting.committedThrough, waiting.pendingEventCount], [0, 0, 0, 0]);
    const errors = await player.evaluate(input => {
      const api = globalThis.godotPlayground;
      return Promise.all([api.get_playtest_capture_state({ ...input, captureId: input.captureId + 1 }),
        api.get_playtest_capture_state({ ...input, captureId: 0 }),
        api.get_playtest_capture_state(input, AbortSignal.abort())]);
    }, waiting);
    assert.deepEqual(errors.map(reply => reply.error?.code), ['not_ready', 'invalid_input', 'cancelled']);
    const subscribed = await player.evaluate(async input => {
      const api = globalThis.godotPlayground;
      globalThis.captureNotifications = [];
      return (await api.subscribe_playtest_capture_state(input, state => globalThis.captureNotifications.push(state))).ok;
    }, waiting);
    assert.equal(subscribed, true);
    assert.deepEqual(await player.evaluate(() => globalThis.captureNotifications), [waiting]);
    captureStates = { waiting };
  }
  let capturePause;
  if (pauseCapture) {
    const rejected = await player.evaluate(archiveId => {
      const api = globalThis.godotPlayground;
      const input = { archiveId, ...api.get_playtest_archive().result.capture };
      return Promise.all([api.pause_playtest_capture({ ...input, captureId: input.captureId + 1 }),
        api.resume_playtest_capture(input, AbortSignal.abort())]);
    }, archiveId);
    assert.deepEqual(rejected.map(reply => reply.error?.code), ['not_ready', 'cancelled']);
    const paused = await controlCapture(true);
    assert.equal(paused.step, 0);
    await player.keyboard.press('Space', {delay: 45});
    const queuedInput = await waitForQueuedSpace();
    assert.equal(await appendRequests(), 0);
    if (captureStates) {
      assert.equal(queuedInput.status, 'paused');
      assert.equal(queuedInput.liveAdvancing, false);
      assert.equal(queuedInput.committedThrough, 0);
      await player.waitForFunction(() => globalThis.captureNotifications.some(state =>
        state?.status === 'paused' && state.pendingEventCount === 2 && state.committedThrough === 0));
      captureStates.queuedInput = queuedInput;
    }
    const resumed = await controlCapture(false);
    assert.equal(resumed.step, paused.step);
    assert.equal(resumed.runId, paused.runId);
    assert.equal(resumed.captureId, paused.captureId);
    capturePause = { paused, resumed };
  } else {
    await player.keyboard.press('Space', {delay: 45});
  }
  await waitForCommit(32);
  if (captureStates) {
    await player.evaluate(() => { globalThis.holdAppendReceipt = true; });
    const heldThrough = await (await player.waitForFunction(() => globalThis.heldAppendThrough)).jsonValue();
    try {
      const writing = await readCaptureState();
      assert.equal(writing.status, 'recording');
      assert.equal(writing.liveAdvancing, true);
      assert.equal(writing.pendingEventCount, 0);
      assert(writing.step >= writing.receivedThrough);
      assert(writing.receivedThrough >= heldThrough && writing.committedThrough < heldThrough, JSON.stringify(writing));
      captureStates.writing = { ...writing, heldThrough };
      await player.evaluate(input => {
        globalThis.pauseWaitingForWrite = globalThis.godotPlayground.pause_playtest_capture(input);
      }, writing);
      await player.waitForFunction(() => globalThis.godotPlayground.get_playtest_archive().result.capturePaused === true);
      const pausedBeforeCommit = await readCaptureState();
      assert.equal(pausedBeforeCommit.status, 'paused');
      assert(pausedBeforeCommit.committedThrough < pausedBeforeCommit.receivedThrough, JSON.stringify(pausedBeforeCommit));
      captureStates.pausedBeforeCommit = pausedBeforeCommit;
    } finally {
      await player.evaluate(() => globalThis.releaseAppendReceipt());
    }
    const pause = await player.evaluate(() => globalThis.pauseWaitingForWrite);
    assert(pause.ok, JSON.stringify(pause));
    assert.equal(pause.result.committedThrough, captureStates.pausedBeforeCommit.step);
  }
  if (capturePause) {
    const { result: first } = await player.evaluate(archiveId => globalThis.godotPlayground.read_playtest_frame({
      archiveId, timeline: 'original', step: 1,
    }), archiveId);
    assert.deepEqual(first.frame.input, [true, false].map(pressed => ({ action: 'increment', pressed })));
    assert.equal(first.frame.store.count, 1);
    const pauseAtFrame = await controlCapture(true);
    assert(pauseAtFrame.step >= 32);
    if (captureStates) {
      const paused = await readCaptureState();
      assert.equal(paused.status, 'paused');
      assert.equal(paused.liveAdvancing, false);
      assert.deepEqual([paused.step, paused.receivedThrough, paused.committedThrough], Array(3).fill(pauseAtFrame.step));
      assert.equal(paused.pendingEventCount, 0);
      captureStates.confirmed = paused;
    }
    const requests = await appendRequests();
    await player.waitForTimeout(200);
    assert.equal(await appendRequests(), requests);
    const last = await player.evaluate(({ archiveId, step }) => globalThis.godotPlayground.read_playtest_frame({
      archiveId, timeline: 'original', step,
    }), pauseAtFrame);
    assert(last.ok, JSON.stringify(last));
    const resumedAtFrame = await controlCapture(false);
    assert.equal(resumedAtFrame.step, pauseAtFrame.step);
    assert.equal(resumedAtFrame.runId, capturePause.paused.runId);
    assert.equal(resumedAtFrame.captureId, capturePause.paused.captureId);
    capturePause = { ...capturePause, pauseAtFrame, resumedAtFrame };
  }
  let captureHistory;
  await waitForCommit(32);
  const inspector = control(player, 'capture-history');
  if (disableCaptureHistory) assert(await inspector.isHidden());
  else {
    const before = await readCaptureState();
    await inspector.locator('summary').click();
    await control(player, 'capture-history-step').evaluate(slider => {
      for (const step of [1, 5, 12]) {
        slider.value = String(step);
        slider.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    await player.waitForFunction(() => document.getElementById('playtest-capture-history-status').textContent.endsWith('第 12 帧'));
    const data = JSON.parse(await control(player, 'capture-history-data').textContent());
    const { result } = await player.evaluate(archiveId => globalThis.godotPlayground.read_playtest_frame({
      archiveId, timeline: 'original', step: 12,
    }), archiveId);
    assert.deepEqual(data, { frameId: result.frameId, store: result.frame.store, input: result.frame.input, assertions: result.frame.assertions });
    const upper = Number(await control(player, 'capture-history-step').getAttribute('max'));
    const after = await readCaptureState();
    assert(upper <= after.committedThrough);
    await waitForCommit(after.committedThrough + 12);
    assert.equal((await readCaptureState()).runId, before.runId);
    assert.equal((await readCaptureState()).captureId, before.captureId);
    assert(await previewFrame.evaluate(frame => frame === document.querySelector('#preview iframe')));
    if (rolling) {
      // Keep the dialog open while the selected frame rolls out of the retained window.
      await control(player, 'toggle').click();
      const finishView = control(player, 'finish-view');
      assert(await finishView.isEnabled());
      await waitForCommit(windowSteps + 12);
      assert.match(await control(player, 'capture-history-status').textContent(), /超出录制保留范围/);
      assert(await finishView.isDisabled());
      await control(player, 'close').click();
      const slider = control(player, 'capture-history-step');
      const recent = await slider.getAttribute('max');
      await slider.fill(recent);
      await player.waitForFunction(step => document.getElementById('playtest-capture-history-status').textContent.endsWith('第 ' + step + ' 帧'), recent);
      assert(await finishView.isEnabled());
    }
    await inspector.locator('summary').click();
    await player.locator('#preview iframe').contentFrame().locator('canvas').focus();
    captureHistory = { frameId: data.frameId, stepsReadThrough: 12, advancedBeyond: after.committedThrough };
  }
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

  let liveFullSnapshot;
  if (rolling) {
    await waitForCommit(windowSteps + 8);
    await player.evaluate(archiveId => {
      globalThis.holdFullSnapshot = true;
      globalThis.fullSnapshot = globalThis.godotPlayground.export_playtest_archive({archiveId}).then(reply => {
        globalThis.fullSnapshotDone = reply.ok ? {ok: true, playhead: reply.result.playhead} : reply;
        return reply;
      });
    }, archiveId);
    async function waitForSnapshotStage(stage) {
      const result = await player.waitForFunction(stage => globalThis.fullSnapshotDone
        ?? (globalThis.fullSnapshotStage === stage ? stage : null), stage, {timeout: 90_000});
      assert.equal(await result.jsonValue(), stage, 'Live snapshot settled before ' + stage);
    }
    const recordingContext = () => player.evaluate(timeline => {
      const {capture, paths} = globalThis.godotPlayground.get_playtest_archive().result;
      return {capture, path: paths.find(path => path.id === timeline)};
    }, 'original');
    const releaseSnapshot = () => player.evaluate(() => globalThis.releaseFullSnapshot());
    await waitForSnapshotStage('backup');
    let duringBackup;
    try {
      const before = await recordingContext();
      await waitForCommit(before.path.through + 8);
      duringBackup = await recordingContext();
    } finally { await releaseSnapshot(); }
    await waitForSnapshotStage('encoding');
    let during;
    try {
      const busy = await player.evaluate(archiveId => globalThis.godotPlayground.export_playtest_archive({archiveId}), archiveId);
      assert.equal(busy.error?.code, 'busy', JSON.stringify(busy));
      const before = await recordingContext();
      await waitForCommit(before.path.through + 8);
      during = await recordingContext();
    } finally { await releaseSnapshot(); }
    const frozen = await player.evaluate(async () => {
      const reply = await globalThis.fullSnapshot;
      if (!reply.ok) throw Error(JSON.stringify(reply));
      const {file, ...receipt} = reply.result;
      return {receipt, name: file.name, url: URL.createObjectURL(file)};
    });
    const {playhead, paths} = frozen.receipt;
    const frozenPath = paths.find(path => path.id === 'original');
    assert.equal(frozen.receipt.schema, 'godotai.playtest.archive-export/1');
    assert.equal(playhead.timeline, 'original');
    assert.equal(playhead.step, frozenPath.through);
    assert.equal(frozenPath.state, 'complete');
    assert(playhead.step >= duringBackup.path.through, 'The backed-up database includes commits made during the online copy');
    assert.equal(during.path.state, 'recording');
    assert(during.path.through > playhead.step);
    assert(during.path.retainedFrom > frozenPath.retainedFrom, 'The source keeps trimming while the File is being created');
    assert(during.capture);
    const filename = path.join(output, 'live-full-snapshot.godotrecord');
    const downloading = player.waitForEvent('download');
    await player.evaluate(({url, name}) => {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = name;
      anchor.click();
    }, frozen);
    await (await downloading).saveAs(filename);
    await player.evaluate(url => URL.revokeObjectURL(url), frozen.url);
    const saved = await readPlaytestArchive(filename);
    try {
      assert.deepEqual(saved.archive.paths().map(route => ({
        ...route, visibleStart: saved.archive.visibleStartFor(route.id),
      })), paths);
      assert.equal(saved.archive.header.clip, undefined);
      assert.equal(saved.archive.exportedPlayhead().frameId, playhead.frameId);
      assert.equal(saved.archive.visibleStartFor(playhead.timeline), frozenPath.retainedFrom);
      assert.throws(() => saved.archive.frameTarget(playhead.timeline, playhead.step + 1), /exceeds the committed prefix/);
    } finally { saved.close(); }
    liveFullSnapshot = {filename, ...frozen.receipt, sourceDuringBackup: duringBackup.path, sourceDuringExport: during.path,
      digest: digest(await readFile(filename))};
  }

  await waitForCommit(rolling ? windowSteps * 2 + 30 : windowSteps + 20);
  const canvas = player.locator('#preview iframe').contentFrame().locator('canvas');
  await canvas.focus();
  const shareWindow = rolling ? '60 秒' : '10 秒';
  await windows.getByRole('button', {name: shareWindow}).click();
  assert.equal(await windows.locator('[aria-pressed=true]').textContent(), shareWindow);
  const playerDownload = player.waitForEvent('download');
  await control(player, 'live-share').click();
  assert(await player.evaluate(() => document.activeElement === document.querySelector('#preview iframe')));
  await player.locator('#preview iframe').contentFrame().locator('canvas:focus').waitFor();
  await player.keyboard.press('Space', {delay: 45});
  const playerFile = path.join(output, 'player-share.godotrecord');
  const sharedDownload = await playerDownload;
  await sharedDownload.saveAs(playerFile);
  const playerShareRequest = await player.evaluate(() => globalThis.liveCaptureWire.findLast(event =>
    event.op === 'export-live-capture-share' && event.kind === 'request'));
  assert.equal(playerShareRequest.recentSeconds, rolling ? 60 : windowSteps / 60);
  let playerRange;
  const openedByPlayer = await readPlaytestArchive(playerFile);
  try {
    const {archive} = openedByPlayer;
    playerRange = {first: archive.header.clip.first, last: archive.paths()[0].through,
      lastFrameId: archive.frameTarget('original', archive.paths()[0].through).frameId};
    assert.equal(playerRange.last - playerRange.first + 1, windowSteps);
    assert.equal(sharedDownload.suggestedFilename(), 'playtest-' + playerRange.first + '-' + playerRange.last + '.godotrecord');
  } finally { openedByPlayer.close(); }
  const downloaded = '已下载第 ' + playerRange.first + '–' + playerRange.last + ' 步';
  const shareStatus = await control(player, 'live-share-status').textContent();
  if (shareStatus !== downloaded) {
    const detail = await player.evaluate(() => ({
      status: document.getElementById('playtest-status').textContent,
      capture: globalThis.godotPlayground.get_playtest_archive().result?.capture,
      recent: globalThis.liveCaptureWire.slice(-10),
    }));
    assert.equal(shareStatus, downloaded, JSON.stringify(detail));
  }
  assert(await previewFrame.evaluate(frame => frame === document.querySelector('#preview iframe')));
  await waitForCommit(playerRange.last + 12);
  const stale = await player.evaluate(archiveId =>
    globalThis.godotPlayground.finish_playtest_capture({archiveId, runId: 'stale-run', captureId: 1}), archiveId);
  assert.equal(stale.error?.code, 'not_ready');
  const rootFinish = await finishCapture({abort: true});
  const finalCapture = rootFinish.recording;
  assert.equal(finalCapture.reason, 'complete');
  assert.equal(rootFinish.timeline, 'original');
  assert.equal(rootFinish.range.last, finalCapture.committedThrough);
  assert.equal(rootFinish.parked.step, finalCapture.committedThrough);
  assert.notEqual(rootFinish.parked.runId, rootFinish.runId);
  assert(finalCapture.committedThrough >= playerRange.last + 12);
  const context = await player.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result);
  assert.equal(context.capture, undefined);
  if (captureStates) {
    const ended = await player.evaluate(input => globalThis.godotPlayground.get_playtest_capture_state(input), captureStates.waiting);
    assert.equal(ended.error?.code, 'not_ready');
    const updates = await player.evaluate(() => globalThis.captureNotifications);
    assert.equal(updates.at(-1), null);
    assert.equal(updates.filter(state => state === null).length, 1);
    assert(updates.some(state => state?.status === 'recording' && state.committedThrough >= 32));
  }
  let retainedFrom;
  if (rolling) {
    retainedFrom = finalCapture.committedThrough - windowSteps + 1;
    assert.equal(context.schemaVersion, 7);
    assert.equal(context.retentionSteps, windowSteps);
    assert.equal(context.retainedFrom, retainedFrom);
    assert.equal(rootFinish.range.first, retainedFrom);
    assert.equal(context.paths[0].cut, 0);
    const expired = await player.evaluate(input => globalThis.godotPlayground.read_playtest_frame(input), {
      archiveId, timeline: 'original', frameId: firstFrameId,
    });
    assert.equal(expired.error?.code, 'not_found');
  }
  const finalFrame = await player.evaluate(input => globalThis.godotPlayground.read_playtest_frame(input), {
    archiveId, timeline: 'original', step: finalCapture.committedThrough,
  });
  assert.equal(finalFrame.ok, true, JSON.stringify(finalFrame));
  assert.equal(finalFrame.result.frameId, rootFinish.parked.frameId);
  assert.equal(finalFrame.result.frame.store.count, 2, 'Space must still reach the game after sharing');
  assert(await control(player, 'live-share-bar').isHidden());
  assert.equal(digest(await readFile(captureFile)), frozenDigest);

  const {archive, close} = await readPlaytestArchive(captureFile);
  try {
    assert.equal(archive.schemaVersion, 7);
    assert.equal(archive.header.clip.first, first);
    assert.equal(archive.paths()[0].through, last);
    assert.equal(archive.frameTarget('original', first).frameId, firstFrameId);
    const end = archive.frameTarget('original', last);
    assert.equal(end.frameId, lastFrameId);
    assert.equal(end.frame.store.count, 1);
  } finally { close(); }

  async function reopenPlayer() {
    await player.reload();
    // The automatic startup run can otherwise replace the archive replay during recovery.
    await player.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
    await waitForStarterPreview(player);
  }

  // Reopening in a fresh document exercises branch asset preparation from persisted data.
  await reopenPlayer();
  await control(player, 'toggle').click();
  await control(player, 'recover-list').click();
  await status(player, '请选择本地归档');
  await control(player, 'local').selectOption(archiveId);
  await control(player, 'recover').click();
  await status(player, '已打开最后一次提交的数据');

  const cut = (retainedFrom ?? 0) + 12;
  if (rolling) assert.equal(await control(player, 'step').getAttribute('min'), String(retainedFrom));
  await control(player, 'step').fill(String(cut));
  await control(player, rolling ? 'seek' : 'restore').click();
  await status(player, rolling ? '已核验第 ' + (retainedFrom + 1) + '–' + cut + ' 步' : '已恢复第 ' + cut + ' 步');
  if (branchWindowSteps !== windowSteps) {
    assert.equal(await control(player, 'continuation-retention').inputValue(), 'default');
    await control(player, 'continuation-retention').selectOption('30');
  }
  await control(player, 'takeover').click();
  await status(player, '分支已就绪');
  const unstartedBranch = await player.evaluate(archiveId =>
    globalThis.godotPlayground.export_playtest_live_capture_clip({archiveId}), archiveId);
  assert.equal(unstartedBranch.error?.code, 'not_ready', JSON.stringify(unstartedBranch));
  const emptyBranchFinish = await finishCapture();
  assert.equal(emptyBranchFinish.timeline, 'original');
  assert.equal(emptyBranchFinish.recording.committedThrough, cut);
  assert.equal(emptyBranchFinish.range.last, finalCapture.committedThrough);
  assert.equal(emptyBranchFinish.parked.step, cut);
  assert.equal(emptyBranchFinish.parked.runId, emptyBranchFinish.runId);
  assert.deepEqual(await player.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.paths.map(path => path.id)), ['original']);
  await control(player, 'toggle').click();
  if (branchWindowSteps !== windowSteps) await control(player, 'continuation-retention').selectOption('30');
  await control(player, 'takeover').click();
  await status(player, '分支已就绪');
  const oldCapture = await player.evaluate(input => globalThis.godotPlayground.finish_playtest_capture(input), {
    archiveId, runId: emptyBranchFinish.runId, captureId: emptyBranchFinish.captureId,
  });
  assert.equal(oldCapture.error?.code, 'not_ready', JSON.stringify(oldCapture));
  await player.evaluate(() => { globalThis.liveCaptureWire = []; });
  await player.locator('#preview iframe').contentFrame().locator('canvas').focus();
  if (captureStates) {
    const takeover = await readCaptureState();
    assert.equal(takeover.status, 'waiting-input');
    assert.equal(takeover.timeline, 'original');
    assert.deepEqual([takeover.step, takeover.receivedThrough, takeover.committedThrough], [cut, cut, cut]);
    captureStates.takeover = takeover;
  }
  const takeoverPause = pauseCapture ? await controlCapture(true) : undefined;
  await player.keyboard.press('Space', {delay: 45});
  if (takeoverPause) {
    await waitForQueuedSpace();
    assert.equal(await appendRequests(), 0);
    assert.equal(takeoverPause.step, cut);
    const resumed = await controlCapture(false);
    assert.equal(resumed.step, cut);
    assert.equal(resumed.captureId, takeoverPause.captureId);
  }
  await waitForCommit(cut + 8);
  const branchRange = await player.evaluate(async archiveId => {
    const reply = await globalThis.godotPlayground.export_playtest_live_capture_clip({archiveId});
    if (!reply.ok) throw Error(JSON.stringify(reply));
    const {file, ...receipt} = reply.result;
    return receipt;
  }, archiveId);
  assert.match(branchRange.timeline, /^branch-/);
  if (captureStates) {
    const branch = await readCaptureState();
    assert.equal(branch.status, 'recording');
    assert.equal(branch.timeline, branchRange.timeline);
    assert(branch.committedThrough >= branchRange.range.last);
    captureStates.branch = branch;
  }
  assert.equal(branchRange.range.first, cut + 1);
  assert(branchRange.range.last >= cut + 8);
  let rollingBranchShare;
  if (rolling) {
    await waitForCommit(cut + branchWindowSteps + 20);
    rollingBranchShare = await player.evaluate(async archiveId => {
      const reply = await globalThis.godotPlayground.export_playtest_live_capture_clip({archiveId, recentSteps: 3600});
      if (!reply.ok) throw Error(JSON.stringify(reply));
      const {file, ...receipt} = reply.result;
      return receipt;
    }, archiveId);
    assert.equal(rollingBranchShare.timeline, branchRange.timeline);
    assert.equal(rollingBranchShare.range.last - rollingBranchShare.range.first + 1, branchWindowSteps);
    assert(rollingBranchShare.range.first > cut + 1);


  }
  const seekWindow = rollingBranchShare ?? branchRange;
  await waitForCommit(seekWindow.range.last + 8);
  const rejectedWhileRecording = await player.evaluate(async ({ archiveId, timeline, step }) => {
    const api = globalThis.godotPlayground;
    const { capture } = api.get_playtest_archive().result;
    const address = { archiveId, timeline, step, capture };
    const replies = await Promise.all([
      api.seek_playtest_frame(address), api.scrub_playtest_replay(address),
      api.step_playtest_replay({ archiveId, capture, delta: 2 }),
    ]);
    return { replies, capture, stillRecording: api.get_playtest_archive().result.capture };
  }, { archiveId, timeline: branchRange.timeline, step: seekWindow.range.last });
  assert.deepEqual(rejectedWhileRecording.replies.map(reply => reply.error?.code), ['busy', 'busy', 'busy']);
  assert.deepEqual(rejectedWhileRecording.stillRecording, rejectedWhileRecording.capture);

  let branchFinish, expiredStop;
  if (stopCapture) {
    const timeline = branchRange.timeline;
    // Exporting a shared clip can itself outlast the rolling window. Pin a still-retained address.
    const paused = await controlCapture(true);
    const targetStep = rolling ? paused.step - branchWindowSteps + 120 : seekWindow.range.last;
    const target = await player.evaluate(input => globalThis.godotPlayground.read_playtest_frame(input),
      {archiveId, timeline, step: targetStep});
    assert(target.ok && target.result.frameId, JSON.stringify(target));
    const address = {archiveId, capture: rejectedWhileRecording.capture, timeline, frameId: target.result.frameId};
    const stopAt = input => player.evaluate(input => globalThis.godotPlayground.stop_playtest_replay(input), input);
    const wrongPath = await stopAt({...address, timeline: 'original'});
    assert.equal(wrongPath.error?.code, 'not_found', JSON.stringify(wrongPath));
    const missing = await stopAt({...address, frameId: '00000000-0000-4000-8000-000000000000'});
    assert.equal(missing.error?.code, 'not_found', JSON.stringify(missing));
    // Cancel after dispatching the frame lookup, before the archive Worker can reply.
    const cancelled = await player.evaluate(input => {
      const abort = new AbortController();
      const stop = globalThis.godotPlayground.stop_playtest_replay(input, abort.signal);
      abort.abort();
      return stop;
    }, address);
    assert.equal(cancelled.error?.code, 'cancelled', JSON.stringify(cancelled));
    assert.deepEqual((await currentArchive()).capture, address.capture);
    await player.locator('#preview iframe').contentFrame().locator('canvas').focus();
    await player.keyboard.press('Space', {delay: 45});
    await waitForQueuedSpace();
    const busy = await stopAt(address);
    assert.equal(busy.error?.code, 'busy', JSON.stringify(busy));
    assert.deepEqual((await currentArchive()).capture, address.capture);
    await controlCapture(false);
    await waitForCommit(paused.step + 1);
    const stopped = await player.evaluate(async ({archiveId, timeline, frameId, delayUntil}) => {
      const api = globalThis.godotPlayground, { capture } = api.get_playtest_archive().result;
      const input = { archiveId, capture, timeline, frameId };
      const stale = await api.stop_playtest_replay({ ...input, capture: { ...capture, captureId: capture.captureId + 1 } });
      const abort = new AbortController();
      let late;
      globalThis.onCaptureFinish = () => {
        late = api.stop_playtest_replay(input);
        abort.abort();
      };
      globalThis.dropFinishReceipt = true;
      globalThis.delayStopUntil = delayUntil;
      const stop = await api.stop_playtest_replay(input, abort.signal);
      return { stale, stop, concurrent: await late, aborted: abort.signal.aborted };
    }, {archiveId, timeline, frameId: target.result.frameId, delayUntil: rolling ? targetStep + branchWindowSteps : undefined});
    assert.equal(stopped.stale.error?.code, 'not_ready');
    assert.equal(stopped.concurrent?.error?.code, 'busy');
    assert.equal(stopped.aborted, true);
    assert(stopped.stop.ok, JSON.stringify(stopped));
    const receipt = stopped.stop.result;
    assert.deepEqual(receipt.target, {step: targetStep, frameId: target.result.frameId});
    if (rolling) {
      assert(receipt.capture.range.first > targetStep);
      assert.equal(receipt.parked, null);
      assert(receipt.parkingError);
      assert.equal((await currentArchive()).capture, undefined);
      expiredStop = receipt;
      const reset = await stopAt({archiveId, timeline});
      assert(reset.ok, JSON.stringify(reset));
      branchFinish = { ...receipt.capture, parked: reset.result.parked };
    } else {
      assert.equal(receipt.verification.phase, 'stop');
      assert.equal(receipt.parked.frameId, address.frameId);
      assert.equal(receipt.parked.step, targetStep);
      branchFinish = { ...receipt.capture, parked: receipt.parked };
    }
  } else {
    branchFinish = await finishCapture({ dropReceipt: true });
  }
  const branchCapture = branchFinish.recording;
  assert.equal(branchFinish.timeline, branchRange.timeline);
  assert.equal(branchFinish.runId, emptyBranchFinish.runId);
  assert(branchFinish.captureId > emptyBranchFinish.captureId);
  assert.equal(branchFinish.range.last, branchCapture.committedThrough);
  assert.equal(branchCapture.reason, 'complete');
  assert.equal(branchCapture.acceptedThrough, branchCapture.committedThrough);
  const finalTarget = !stopCapture ? branchFinish.range.last : rolling ? branchFinish.range.first : seekWindow.range.last;
  assert.equal(branchFinish.parked.step, finalTarget);
  if (!stopCapture) {
    const scrub = await player.evaluate(({archiveId, timeline, first}) => globalThis.godotPlayground.scrub_playtest_replay({
      archiveId, timeline, step: first,
    }), { archiveId, timeline: branchFinish.timeline, first: branchFinish.range.first });
    assert(scrub.ok, JSON.stringify(scrub));
    assert.equal(scrub.result.parked.step, Math.max(1, branchFinish.range.first));
  }
  assert.deepEqual(await player.evaluate(() => globalThis.liveCaptureWire.filter(event => event.op === 'finish' && event.kind === 'request')
    .map(event => event.path)), [branchFinish.timeline, branchFinish.timeline]);
  const parkedFrame = await player.evaluate(input => globalThis.godotPlayground.read_playtest_frame(input), {
    archiveId, timeline: branchFinish.timeline, frameId: branchFinish.parked.frameId,
  });
  assert.equal(parkedFrame.ok, true, JSON.stringify(parkedFrame));
  assert.equal(parkedFrame.result.step, finalTarget);
  let rollingResult;
  if (rolling) {
    const branchFirst = branchCapture.committedThrough - branchWindowSteps + 1;
    assert.equal(branchFinish.range.first, branchFirst);
    if (!(await control(player, 'dialog').evaluate(dialog => dialog.open))) await control(player, 'toggle').click();
    const [exported] = await Promise.all([
      player.waitForEvent('download', { timeout: 90_000 }),
      control(player, 'export').click(),
      status(player, '已导出试玩归档'),
    ]);
    const archivePath = path.join(output, 'rolling.godotrecord');
    await exported.saveAs(archivePath);
    const db = new DatabaseSync(archivePath, { readOnly: true });
    try {
      const counts = db.prepare('SELECT count(*) AS count, min(step) AS first, max(step) AS last FROM frames WHERE path=?');
      assert.deepEqual({...counts.get('original')}, { count: windowSteps, first: retainedFrom, last: finalCapture.committedThrough });
      assert.deepEqual({...counts.get(branchRange.timeline)}, { count: branchWindowSteps, first: branchFirst, last: branchCapture.committedThrough });
    } finally { db.close(); }
    const reopened = await readPlaytestArchive(archivePath);
    try {
      const { archive } = reopened;
      assert.equal(archive.schemaVersion, 7);
      assert.equal(archive.continuationWindow(), windowSteps);
      assert.equal(archive.frameTarget('original', cut).step, cut);
      assert.throws(() => archive.frameTarget(branchRange.timeline, cut), { code: 'frame_unavailable' });
      assert.equal(archive.clipCheckpoint(branchRange.timeline).step, branchFirst);
    } finally { reopened.close(); }
    await reopenPlayer();
    await control(player, 'toggle').click();
    await control(player, 'recover-list').click();
    await status(player, '请选择本地归档');
    await control(player, 'local').selectOption(archiveId);
    await control(player, 'recover').click();
    await status(player, '已打开最后一次提交的数据');
    await control(player, 'path').selectOption(branchRange.timeline);
    assert.equal(await control(player, 'step').getAttribute('min'), String(branchFirst));
    const seekTo = branchFirst + 12;
    await control(player, 'step').fill(String(seekTo));
    await control(player, 'seek').click();
    await status(player, '已核验第 ' + (branchFirst + 1) + '–' + seekTo + ' 步');
    rollingResult = { retainedFrom, retainedFrames: windowSteps, archivePath, resumedFromRetainedCheckpoint: true,
      branch: { timeline: branchRange.timeline, retainedFrom: branchFirst, through: branchCapture.committedThrough,
        retainedFrames: branchWindowSteps, verifiedThrough: seekTo, shared: rollingBranchShare.range } };
  }

  let emptyTakeoverStop;
  if (stopCapture) {
    const beforeTakeover = await currentArchive();
    if (!(await control(player, 'dialog').evaluate(dialog => dialog.open))) await control(player, 'toggle').click();
    const takeoverStep = rollingResult?.branch.verifiedThrough ?? finalTarget + 8;
    if (!rolling) {
      await control(player, 'step').fill(String(takeoverStep));
      await control(player, 'restore').click();
      await status(player, '已恢复第 ' + takeoverStep + ' 步');
    }
    await control(player, 'takeover').click();
    await status(player, '分支已就绪');
    emptyTakeoverStop = await stopCurrentCapture(archiveId);
    assert.equal(emptyTakeoverStop.timeline, branchFinish.timeline);
    assert.deepEqual(emptyTakeoverStop.capture.range, branchFinish.range);
    assert.equal(emptyTakeoverStop.capture.recording.committedThrough, takeoverStep);
    assert.equal(emptyTakeoverStop.parked.step, Math.max(1, branchFinish.range.first));
    assert.deepEqual((await currentArchive()).paths, beforeTakeover.paths);
  }

  await player.close();
  const recipient = await browser.newPage();
  await recipient.goto(origin(editor));
  await control(recipient, 'file').setInputFiles(captureFile);
  const replay = await recipient.evaluate(frameId => globalThis.godotPlayground.open_playtest_capture_clip({
    file: document.getElementById('playtest-file').files[0], startAt: {frameId},
  }), lastFrameId);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.deepEqual(replay.result.parked, {step: last, frameId: lastFrameId, runId: replay.result.verification.run.runId});
  assert.equal(replay.result.verification.outcome, 'suffix-verified');
  assert.equal(replay.result.verification.verifiedThrough, last);

  await control(recipient, 'file').setInputFiles(playerFile);
  const playerReplay = await recipient.evaluate(frameId => globalThis.godotPlayground.open_playtest_capture_clip({
    file: document.getElementById('playtest-file').files[0], startAt: {frameId},
  }), playerRange.lastFrameId);
  assert.equal(playerReplay.ok, true, JSON.stringify(playerReplay));
  assert.deepEqual(playerReplay.result.parked, {
    step: playerRange.last, frameId: playerRange.lastFrameId, runId: playerReplay.result.verification.run.runId,
  });
  assert.equal(playerReplay.result.verification.outcome, 'suffix-verified');
  assert.equal(playerReplay.result.verification.verifiedThrough, playerRange.last);
  if (liveFullSnapshot) {
    assert.equal(digest(await readFile(liveFullSnapshot.filename)), liveFullSnapshot.digest);
    await control(recipient, 'file').setInputFiles(liveFullSnapshot.filename);
    const opened = await recipient.evaluate(() => globalThis.godotPlayground.open_playtest_archive({
      file: document.getElementById('playtest-file').files[0],
    }));
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.deepEqual(opened.result.playhead, liveFullSnapshot.playhead);
    assert.equal(opened.result.parked.frameId, liveFullSnapshot.playhead.frameId);
    assert.equal(opened.result.verification.outcome, 'suffix-verified');
    liveFullSnapshot.reopened = opened.result.parked;
  }
  const report = {snapshot: snapshot.receipt, continuedDuringExport, finalCapture, branchRange, replay: replay.result, frozenDigest,
    ...(captureHistory && { captureHistory }),
    ...(capturePause && { capturePause: { ...capturePause, takeoverPause } }),
    ...(captureStates && { captureStates }),
    hostFinish: {root: rootFinish, emptyBranch: emptyBranchFinish, branch: branchFinish, recoveredFinishReceipt: true},
    explicitStopRequired: true,
    ...(stopCapture && { liveStop: { branch: branchFinish, empty: emptyCaptureStop, emptyTakeover: emptyTakeoverStop, expiredStop } }),
    playerShare: {range: playerRange, resumedKeyboardInput: true, replay: playerReplay.result}, ...(rollingResult && { rolling: rollingResult }), liveFullSnapshot};
  await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
