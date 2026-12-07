import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const output = path.resolve(option('--out', '.artifacts/playtest-live-capture'));
const rolling = process.argv.includes('--rolling');
const captureStateTest = process.argv.includes('--capture-state');
const pauseCapture = captureStateTest || process.argv.includes('--pause-capture');
const stopCapture = process.argv.includes('--stop-capture');
const mixedCapture = !stopCapture && process.argv.includes('--mixed-capture');
const stepCapture = !stopCapture && (mixedCapture || process.argv.includes('--step-capture'));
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
          if (this.seekTargetId !== undefined && event.data.id === this.seekTargetId) {
            this.seekTargetId = undefined;
            if (event.data.error) return;
            const { data } = event;
            event.stopImmediatePropagation();
            globalThis.heldSeekTarget = data.value.step;
            globalThis.releaseSeekTarget = () => this.dispatchEvent(new MessageEvent('message', { data }));
            return;
          }
          if (this.lostFinishId === undefined || event.data.id !== this.lostFinishId || event.data.error || event.data.progress) return;
          this.lostFinishId = undefined;
          event.stopImmediatePropagation();
          queueMicrotask(() => this.dispatchEvent(new Event('messageerror')));
        });
      }
      postMessage(message, ...transfer) {
        if (this.operations && message.op === 'frame-target' && globalThis.holdSeekTarget) {
          this.seekTargetId = message.id;
          globalThis.holdSeekTarget = false;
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
            recentSteps: message.selection?.recentSteps, path: message.path});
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
  await player.goto(origin(editor));
  await player.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  assert(await control(player, 'live-share-bar').isHidden());
  await control(player, 'toggle').click();
  await control(player, 'native-template').click();
  await status(player, '模板已打开');
  assert.equal(await control(player, 'retention').inputValue(), '0');
  if (rolling) await control(player, 'retention').selectOption('10');
  else await control(player, 'store-delta').check();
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
    else await control(player, 'store-delta').check();
    await control(player, 'record').click();
    await status(player, '正在录制。');
    ({ archiveId } = await currentArchive());
  }
  if (stepCapture) {
    const emptyStep = await player.evaluate(archiveId => {
      const api = globalThis.godotPlayground;
      const { capture } = api.get_playtest_archive().result;
      return api.step_playtest_replay({ archiveId, capture, delta: -1 });
    }, archiveId);
    assert.equal(emptyStep.error?.code, 'not_ready', JSON.stringify(emptyStep));
    assert(await player.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.capture));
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
    await player.waitForTimeout(200);
    assert.equal(await appendRequests(), 0);
    if (captureStates) {
      const queuedInput = await readCaptureState();
      assert.equal(queuedInput.status, 'paused');
      assert.equal(queuedInput.liveAdvancing, false);
      assert.equal(queuedInput.pendingEventCount, 2);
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
        ?? (globalThis.fullSnapshotStage === stage ? stage : null), stage, {timeout: 30_000});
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
      assert.deepEqual(saved.archive.paths(), paths);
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
  assert.equal(playerShareRequest.recentSteps, rolling ? 3600 : windowSteps);
  let playerRange;
  const openedByPlayer = await readPlaytestArchive(playerFile);
  try {
    const {archive} = openedByPlayer;
    playerRange = {first: archive.header.clip.first, last: archive.paths()[0].through,
      lastFrameId: archive.frameTarget('original', archive.paths()[0].through).frameId};
    assert.equal(playerRange.last - playerRange.first + 1, windowSteps);
    assert.equal(sharedDownload.suggestedFilename(), 'playtest-' + playerRange.first + '-' + playerRange.last + '.godotrecord');
  } finally { openedByPlayer.close(); }
  assert.equal(await control(player, 'live-share-status').textContent(), '已下载第 ' + playerRange.first + '–' + playerRange.last + ' 步');
  assert(await previewFrame.evaluate(frame => frame === document.querySelector('#preview iframe')));
  await waitForCommit(playerRange.last + 12);
  const stale = await player.evaluate(archiveId =>
    globalThis.godotPlayground.finish_playtest_capture({archiveId, runId: 'stale-run', captureId: 1}), archiveId);
  assert.equal(stale.error?.code, 'not_ready');
  let rootFinish, expiredCaptureSeek;
  if (rolling) {
    const oldStep = await player.evaluate(archiveId => {
      const api = globalThis.godotPlayground;
      const { capture, retainedFrom } = api.get_playtest_archive().result;
      const step = retainedFrom + 60;
      globalThis.holdSeekTarget = true;
      globalThis.expiringSeek = api.seek_playtest_frame({archiveId, timeline: 'original', step, capture})
        .then(result => (globalThis.expiringSeekResult = result));
      return step;
    }, archiveId);
    const heldStep = await player.waitForFunction(() => globalThis.heldSeekTarget ?? globalThis.expiringSeekResult);
    assert.equal(await heldStep.jsonValue(), oldStep);
    await waitForCommit(oldStep + windowSteps + 4);
    const expired = await player.evaluate(async () => {
      globalThis.releaseSeekTarget();
      return globalThis.expiringSeek;
    });
    assert(expired.ok, JSON.stringify(expired));
    expiredCaptureSeek = expired.result;
    assert.equal(expiredCaptureSeek.target.step, oldStep);
    assert.equal(expiredCaptureSeek.targetError, 'frame_unavailable');
    assert.equal(expiredCaptureSeek.parked, null);
    assert(expiredCaptureSeek.capture.range.first > oldStep);
    const tail = await player.evaluate(input => globalThis.godotPlayground.seek_playtest_frame(input),
      {archiveId, timeline: 'original', step: expiredCaptureSeek.capture.range.last});
    assert(tail.ok, JSON.stringify(tail));
    rootFinish = { ...expiredCaptureSeek.capture, parked: tail.result.parked };
  } else rootFinish = await finishCapture({abort: true});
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
    assert.equal(context.schemaVersion, 4);
    assert.equal(context.retentionSteps, windowSteps);
    assert.equal(context.retainedFrom, retainedFrom);
    assert.equal(rootFinish.range.first, retainedFrom);
    assert.equal(context.paths[0].cut, retainedFrom - 1);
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
    assert.equal(archive.schemaVersion, 3);
    assert.equal(archive.header.clip.first, first);
    assert.equal(archive.paths()[0].through, last);
    assert.equal(archive.frameTarget('original', first).frameId, firstFrameId);
    const end = archive.frameTarget('original', last);
    assert.equal(end.frameId, lastFrameId);
    assert.equal(end.frame.store.count, 1);
  } finally { close(); }

  // Reopening in a fresh document exercises branch asset preparation from persisted data.
  await player.reload();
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
  let emptyCaptureStep;
  if (stepCapture) {
    await control(player, 'toggle').click();
    if (branchWindowSteps !== windowSteps) await control(player, 'continuation-retention').selectOption('30');
    await control(player, 'takeover').click();
    await status(player, '分支已就绪');
    const replies = await player.evaluate(archiveId => {
      const api = globalThis.godotPlayground;
      const { capture } = api.get_playtest_archive().result;
      return Promise.all([-1, 1].map(delta => api.step_playtest_replay({ archiveId, capture, delta })));
    }, archiveId);
    assert(replies[0].ok, JSON.stringify(replies[0]));
    assert.deepEqual(replies[1], replies[0]);
    emptyCaptureStep = replies[0].result;
    assert.equal(emptyCaptureStep.timeline, 'original');
    assert.equal(emptyCaptureStep.capture.range.last, finalCapture.committedThrough);
    assert.equal(emptyCaptureStep.capture.recording.committedThrough, cut);
    assert.equal(emptyCaptureStep.from.step, cut);
    assert.equal(emptyCaptureStep.parked.step, cut);
    assert.equal(emptyCaptureStep.moved, false);
    assert.deepEqual(emptyCaptureStep.parked, emptyBranchFinish.parked);
  }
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
    await player.waitForTimeout(200);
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
  const capturePosition = stopCapture ? await player.evaluate(async ({ address, first }) => {
    const api = globalThis.godotPlayground;
    const { capture } = api.get_playtest_archive().result;
    const input = { archiveId: address.archiveId, capture };
    const stale = await api.stop_playtest_replay({ ...input, capture: { ...capture, captureId: capture.captureId + 1 } });
    const invalid = await api.stop_playtest_replay({ ...input, timeline: address.timeline });
    const preStop = new AbortController();
    const preStopRequest = api.stop_playtest_replay(input, preStop.signal);
    preStop.abort();
    const before = await preStopRequest;
    await api.read_playtest_frame({ ...address, step: first });
    const stillRecording = api.get_playtest_archive().result.capture;
    const abort = new AbortController();
    let lateStop;
    globalThis.onCaptureFinish = () => {
      lateStop = api.stop_playtest_replay(input);
      abort.abort();
    };
    globalThis.dropFinishReceipt = true;
    const sought = api.seek_playtest_frame({ ...input, timeline: address.timeline, step: first });
    const scrubbed = api.scrub_playtest_replay({ ...input, timeline: address.timeline, step: first - 3 });
    const stopped = await api.stop_playtest_replay(input, abort.signal);
    return { stale, invalid, before, stillRecording, capture, lateStop: await lateStop,
      replies: [stopped, await sought, await scrubbed], abortedAfterStop: abort.signal.aborted };
  }, {address: {archiveId, timeline: branchRange.timeline}, first: seekWindow.range.last})
    : mixedCapture ? await player.evaluate(async ({ address, first, rolling }) => {
    const api = globalThis.godotPlayground;
    const { capture } = api.get_playtest_archive().result;
    const input = { ...address, capture };
    const stepAddress = { archiveId: address.archiveId, capture };
    const stale = await api.seek_playtest_frame({ ...input, step: first, capture: { ...capture, captureId: capture.captureId + 1 } });
    const invalid = await api.step_playtest_replay({ ...input, delta: 1 });
    const preStop = new AbortController();
    const preStopRequest = api.seek_playtest_frame({ ...input, step: first }, preStop.signal);
    preStop.abort();
    const before = await preStopRequest;
    await api.read_playtest_frame({ ...address, step: first });
    const stillRecording = api.get_playtest_archive().result.capture;
    const abort = new AbortController();
    let lateStep;
    globalThis.onCaptureFinish = () => {
      lateStep = api.step_playtest_replay({ ...stepAddress, delta: rolling ? 2 : -2 });
      abort.abort();
    };
    globalThis.dropFinishReceipt = true;
    const exact = api.seek_playtest_frame({ ...input, step: first }, abort.signal);
    const scrub = api.scrub_playtest_replay({ ...input, step: rolling ? -100_000 : 100_000 });
    const removed = new AbortController();
    const removedStep = api.step_playtest_replay({ ...stepAddress, delta: 11 }, removed.signal);
    removed.abort();
    const sought = await exact;
    return { stale, invalid, before, stillRecording, capture, cancelled: await removedStep,
      replies: [await lateStep, sought, await scrub], abortedAfterStop: abort.signal.aborted };
  }, {address: {archiveId, timeline: branchRange.timeline}, first: seekWindow.range.last, rolling})
    : await player.evaluate(async ({ address, first, final, relative, rolling }) => {
    const api = globalThis.godotPlayground;
    const capture = api.get_playtest_archive().result.capture;
    const request = (amount, signal, origin = capture) => relative
      ? api.step_playtest_replay({ archiveId: address.archiveId, capture: origin, delta: amount }, signal)
      : api.scrub_playtest_replay({ ...address, step: amount, capture: origin }, signal);
    const initial = relative ? 100_000 : first - 2.4;
    const second = relative ? -3 : first;
    const stale = await request(initial, undefined, { ...capture, captureId: capture.captureId + 1 });
    const invalid = relative
      ? await api.step_playtest_replay({ ...address, capture, delta: 1 })
      : await api.scrub_playtest_replay({ ...address, step: first, capture, timeline: 'missing' });
    const preStop = new AbortController();
    const preStopRequest = request(initial, preStop.signal);
    preStop.abort();
    const before = await preStopRequest;
    await api.read_playtest_frame({ ...address, step: first });
    const stillRecording = api.get_playtest_archive().result.capture;
    const abort = new AbortController();
    let late = [];
    globalThis.onCaptureFinish = () => {
      late = (relative ? (rolling ? [-100_000, 2] : [1]) : [final]).map(value => request(value));
      abort.abort();
    };
    globalThis.dropFinishReceipt = true;
    const firstRequest = request(initial, abort.signal);
    const secondRequest = request(second);
    const removed = new AbortController();
    const cancelledRequest = request(relative ? -11 : first - 6, removed.signal);
    removed.abort();
    const replies = [await firstRequest, await secondRequest, ...await Promise.all(late)];
    return { stale, invalid, before, stillRecording, capture, cancelled: await cancelledRequest,
      replies, abortedAfterStop: abort.signal.aborted };
  }, {address: {archiveId, timeline: branchRange.timeline}, first: seekWindow.range.last,
    final: rolling ? seekWindow.range.first : 100_000, relative: stepCapture, rolling});
  assert.equal(capturePosition.stale.error?.code, 'not_ready');
  assert.equal(capturePosition.invalid.error?.code, stopCapture || stepCapture ? 'invalid_input' : 'not_found');
  assert.equal(capturePosition.before.error?.code, 'cancelled');
  assert.deepEqual(capturePosition.stillRecording, capturePosition.capture);
  if (!stopCapture) assert.equal(capturePosition.cancelled.error?.code, 'cancelled');
  assert.equal(capturePosition.abortedAfterStop, true);
  assert.equal(capturePosition.replies.length, stepCapture && rolling && !mixedCapture ? 4 : 3);
  const [positioned, ...otherReplies] = capturePosition.replies;
  assert(positioned.ok, JSON.stringify(positioned));
  if (stopCapture) assert.deepEqual(capturePosition.lateStop, positioned);
  if (mixedCapture || stopCapture) {
    for (const reply of otherReplies) {
      assert(reply.ok, JSON.stringify(reply));
      assert.equal(reply.result.schema, 'godotai.playtest.replay-seek/1');
      assert.deepEqual(reply.result.parked, positioned.result.parked);
      assert.deepEqual(reply.result.capture, positioned.result.capture);
    }
  } else {
    for (const reply of otherReplies) assert.deepEqual(reply, positioned);
  }
  const branchSeek = positioned.result;
  const branchFinish = { ...branchSeek.capture, parked: branchSeek.parked };
  const branchCapture = branchFinish.recording;
  assert.equal(branchFinish.timeline, branchRange.timeline);
  assert.equal(branchFinish.runId, emptyBranchFinish.runId);
  assert(branchFinish.captureId > emptyBranchFinish.captureId);
  assert.equal(branchFinish.range.last, branchCapture.committedThrough);
  assert.equal(branchCapture.reason, 'complete');
  assert.equal(branchCapture.acceptedThrough, branchCapture.committedThrough);
  const finalTarget = stopCapture ? Math.max(1, branchFinish.range.first)
    : rolling ? branchFinish.range.first + (stepCapture ? 2 : 0) : branchFinish.range.last - (stepCapture ? 2 : 0);
  if (stopCapture) {
    assert.equal(branchSeek.schema, 'godotai.playtest.replay-stop/1');
    assert.equal(branchSeek.verification.phase, 'stop');
    assert(branchFinish.parked.step < branchCapture.committedThrough);
    if (rolling) assert(branchFinish.parked.step > seekWindow.range.first);
  }
  if (stepCapture) {
    assert.equal(branchSeek.schema, 'godotai.playtest.replay-step/1');
    assert.equal(branchSeek.from.step, branchCapture.committedThrough);
    assert.equal(branchSeek.from.runId, branchFinish.runId);
    assert.notEqual(branchSeek.parked.runId, branchSeek.from.runId);
    assert.equal(branchSeek.verification.phase, 'step');
    assert.equal(branchSeek.moved, true);
  }
  if (rolling) assert(finalTarget > seekWindow.range.first);
  assert.equal(branchFinish.parked.step, finalTarget);
  assert.equal(branchSeek.target.step, finalTarget);
  assert.equal(branchSeek.verification.verifiedThrough, finalTarget);
  assert.equal(branchFinish.parked.frameId, branchSeek.target.frameId);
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
    await control(player, 'toggle').click();
    const exported = player.waitForEvent('download');
    await control(player, 'export').click();
    const archivePath = path.join(output, 'rolling.godotrecord');
    await (await exported).saveAs(archivePath);
    const db = new DatabaseSync(archivePath, { readOnly: true });
    try {
      const counts = db.prepare('SELECT count(*) AS count, min(step) AS first, max(step) AS last FROM frames WHERE path=?');
      assert.deepEqual({...counts.get('original')}, { count: windowSteps, first: retainedFrom, last: finalCapture.committedThrough });
      assert.deepEqual({...counts.get(branchRange.timeline)}, { count: branchWindowSteps, first: branchFirst, last: branchCapture.committedThrough });
    } finally { db.close(); }
    const reopened = await readPlaytestArchive(archivePath);
    try {
      const { archive } = reopened;
      assert.equal(archive.schemaVersion, 5);
      assert.equal(archive.continuationWindow(), windowSteps);
      assert.equal(archive.frameTarget('original', cut).step, cut);
      assert.throws(() => archive.frameTarget(branchRange.timeline, cut), { code: 'frame_unavailable' });
      assert.equal(archive.clipCheckpoint(branchRange.timeline).step, branchFirst);
    } finally { reopened.close(); }
    await player.reload();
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
    assert.equal(emptyTakeoverStop.parked.step, finalTarget);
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
  assert.deepEqual(replay.result.parked, {step: last, frameId: lastFrameId});
  assert.equal(replay.result.verification.outcome, 'suffix-verified');
  assert.equal(replay.result.verification.verifiedThrough, last);

  await control(recipient, 'file').setInputFiles(playerFile);
  const playerReplay = await recipient.evaluate(frameId => globalThis.godotPlayground.open_playtest_capture_clip({
    file: document.getElementById('playtest-file').files[0], startAt: {frameId},
  }), playerRange.lastFrameId);
  assert.equal(playerReplay.ok, true, JSON.stringify(playerReplay));
  assert.deepEqual(playerReplay.result.parked, {step: playerRange.last, frameId: playerRange.lastFrameId});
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
    ...(capturePause && { capturePause: { ...capturePause, takeoverPause } }),
    ...(captureStates && { captureStates }),
    hostFinish: {root: rootFinish, emptyBranch: emptyBranchFinish, branch: branchFinish, recoveredFinishReceipt: true},
    liveSeek: { expired: expiredCaptureSeek },
    ...(stopCapture ? { liveStop: { branch: branchSeek, empty: emptyCaptureStop, emptyTakeover: emptyTakeoverStop } }
      : stepCapture ? { liveStep: { branch: branchSeek, empty: emptyCaptureStep, replies: capturePosition.replies.length } }
      : { liveScrub: { branch: branchSeek, replies: capturePosition.replies.length } }),
    playerShare: {range: playerRange, resumedKeyboardInput: true, replay: playerReplay.result}, ...(rollingResult && { rolling: rollingResult }), liveFullSnapshot};
  await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
