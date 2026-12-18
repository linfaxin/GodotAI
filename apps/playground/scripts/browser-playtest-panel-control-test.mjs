// Exercise the visible controls with the real archive worker and preview.
// Delay one first-write receipt so the native driver holds its commit barrier.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { parseArgs } from 'node:util';
import { recordPlaytest } from '../../../scripts/playtest-run.mjs';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const { values } = parseArgs({ options: { site: { type: 'string' }, out: { type: 'string' }, archive: { type: 'string' }, refresh: { type: 'boolean' }, strict: { type: 'boolean' } } });
const site = path.resolve(values.site ?? defaultTestDirectory());
const out = path.resolve(values.out ?? '.artifacts/playtest-panel-control');
await mkdir(out, { recursive: true });
const fixture = values.archive ?? path.join(out, 'parent.godotrecord');
if (!values.archive) {
  const project = JSON.parse(await readFile(path.join(site, 'playtest/native-template.json'), 'utf8'));
  const projectPath = path.join(out, 'counter.json');
  // Each step commits a value and updates the matching KV. Input changes the branch's value.
  project.files['/src/Counter.ts'] = project.files['/src/Counter.ts']
    .replace("private readonly store = new ControlledPlaytestStore('counter-v1', { count: 0 });", `
      private saved: import('./Playtest').PlaytestObject = { default: { slot: 0 } };
      private readonly store = new ControlledPlaytestStore('counter-v1', { count: 0 }, undefined, {
        scopedStorage: true, storageBinding: {
          snapshot: () => this.saved,
          replace: next => { this.saved = { ...next }; },
        },
      });
    `).replace('checkpointRetention: true,', 'storage: true, scopedStorage: true, checkpointRetention: true,')
      .replace('draft.count += count;', 'draft.count += 1 + count * 1000;')
      .replace('count * 1000; });', "count * 1000; }); this.store.writeStorage('slot', this.store.read().count);");
  if (values.strict) {
    const source = project.files['/src/Counter.ts'];
    assert(source.includes("historyRequirement: 'diagnostic'"));
    project.files['/src/Counter.ts'] = source.replace("historyRequirement: 'diagnostic'", "historyRequirement: { commits: 3 }");
  }
  // Hold the first tick of this three-frame resume until the real pause request arrives.
  // The normal driver's postStep then verifies and parks frame 4.
  const budget = 'budget(): number {';
  assert(project.files['/src/Playtest.ts'].includes(budget));
  project.files['/src/Playtest.ts'] = project.files['/src/Playtest.ts'].replace(budget, budget + `
    if (this.mode === 'replay' && this.target === 6 && this.step === 3 && !this.fast && !this.pauseReplay) {
      this.replayGate = true;
      this.game.pause(true);
      return 1;
    }
  `);
  await writeFile(projectPath, JSON.stringify(project));
  const input = path.join(out, 'actions.json');
  await writeFile(input, JSON.stringify({ steps: Array.from({ length: 3 }, () => ({ steps: 90 })) }));
  const result = await recordPlaytest(projectPath, { site, input, out: fixture });
  assert.equal(result.ok, true, JSON.stringify(result));
}

// Keep the ordinary per-step counter intact. Six idle ticks advance the
// history cutoff to the first commit without adding an input-only frame.
async function recordIdleCounter(directory) {
  const project = JSON.parse(await readFile(path.join(site, 'playtest/native-template.json'), 'utf8'));
  const source = project.files['/src/Counter.ts']
    .replace("historyRequirement: 'diagnostic'", 'historyRequirement: { commits: 3 }')
    .replace("{ count: 0 });", "{ count: 0 }, undefined, { maxHistoryDuration: 100 });")
    .replace('advance: (_step, input) => this.applyButtons(input),', `
      advance: step => {
        if (step === 1 || (step >= 8 && step <= 10))
          this.store.update(draft => { draft.count = step === 1 ? 4 : step; });
        if (step === 11) {
          const history = this.store.storeHistory;
          const score = history.getFrameInfoAt(history.getCurrentFrameIndex() - 3)!.state.count;
          this.store.update(draft => { draft.count = 1000 + score; });
        }
      },`);
  project.files['/src/Counter.ts'] = source;
  const file = path.join(directory, 'idle-counter.json'), input = path.join(directory, 'idle-actions.json');
  const archive = path.join(directory, 'idle.godotrecord');
  await writeFile(file, JSON.stringify(project));
  await writeFile(input, JSON.stringify({ steps: [{ steps: 11 }] }));
  const result = await recordPlaytest(file, { site, input, out: archive });
  assert.equal(result.ok, true, JSON.stringify(result));
  return archive;
}

// No production hook is exposed. For --refresh, compile the same entrypoint
// with one test-only call to update() using the real worker's summary result.
async function instrumentSummary() {
  const entry = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const { files } = JSON.parse(await readFile(path.join(site, 'playtest/template.json'), 'utf8'));
  const { outputFiles } = await build({
    entryPoints: [entry], outfile: path.join(out, 'main.js'), bundle: true, write: false,
    platform: 'browser', target: 'es2022', format: 'iife', minify: true, loader: { '.ttf': 'file' },
    assetNames: 'assets/[name]-[hash]', define: { 'process.env.NODE_ENV': '"production"', GODOTAI_STORE_STARTER_FILES: JSON.stringify(files) },
    plugins: [{ name: 'refresh-summary', setup(builder) {
      builder.onLoad({ filter: /playtest-panel\.ts$/ }, async ({ path }) => {
        const source = await readFile(path, 'utf8');
        const marker = '  return {\n    context: archiveContext,';
        assert(source.includes(marker));
        return { loader: 'ts', contents: source.replace(marker,
          '  globalThis.refreshPlaytestSummary = async () => update(await archive().summary());\n' + marker) };
      });
    } }],
  });
  return outputFiles.find(file => file.path.endsWith('/main.js')).contents;
}
const script = values.refresh && await instrumentSummary();
const editor = createStaticServer(site), preview = createStaticServer(site);
const origin = server => 'http://127.0.0.1:' + server.address().port;
const serve = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (request, response) => {
  if (script && request.url === '/main.js') return response.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
  if (request.url !== '/preview-config.json') return serve(request, response);
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(preview) }));
});
await Promise.all([editor, preview].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
let browser, page;
const control = name => page.locator('#playtest-' + name);
const call = async (method, input) => {
  const response = await page.evaluate(({ method, input }) => globalThis.godotPlayground[method](input), { method, input });
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.result;
};
const openPanel = async () => {
  if (!await control('dialog').evaluate(dialog => dialog.open)) await control('toggle').click();
};
const pausedAt = step => page.waitForFunction(step => !document.querySelector('#playtest-takeover').disabled
  && document.querySelector('#playtest-step').valueAsNumber === step, step);
// waitForFunction treats a Promise as truthy even when it resolves to false.
// Await each capture reply before deciding whether to release a held write.
async function waitForCapture(identity, field, expected) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const state = await call('get_playtest_capture_state', identity);
    if (state[field] === expected) return state;
    assert(Date.now() < deadline, `Expected ${field}=${expected}, got ${JSON.stringify(state)}`);
    await page.waitForTimeout(20);
  }
}
async function takeOverWithOneInput(archiveId) {
  await control('takeover').click();
  await page.waitForFunction(() => !!globalThis.godotPlayground.get_playtest_archive().result?.capture);
  const { capture } = await call('get_playtest_archive');
  const identity = { archiveId, ...capture };
  // Queue both edges before the next solve. Under load keyup can otherwise
  // legitimately create another recorded frame while the first is in flight.
  await call('pause_playtest_capture', identity);
  await page.locator('#preview iframe').contentFrame().locator('canvas').focus();
  await page.keyboard.press('Space');
  await waitForCapture(identity, 'pendingEventCount', 2);
  await call('resume_playtest_capture', identity);
  await page.waitForFunction(() => !!globalThis.releaseWrite);
  return capture;
}
async function openRecording(file, search = '') {
  await page.goto(origin(editor) + search);
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await openPanel();
  await control('file').setInputFiles(file);
  const opened = await control('file').evaluate(input => globalThis.godotPlayground.open_playtest_archive({ file: input.files[0] }));
  assert(opened.ok, JSON.stringify(opened));
  const { archiveId } = await call('get_playtest_archive');
  return { archiveId, timeline: 'original' };
}

async function checkHistoryRejection(file) {
  const original = await openRecording(file, '?playtestCheckpointSeek=0');
  const { archiveId } = original;
  const head = () => call('read_playtest_frame', { ...original, step: 11 });
  const before = await head();
  assert.equal(before.frame.store.count, 1004);
  const hint = '当前帧的历史不足，无法接管。请重新选帧。 · checkpoint-history-insufficient';
  async function seek(step) {
    const result = await call('seek_playtest_frame', { ...original, step });
    assert.equal(result.parked.step, step);
    assert.equal(result.verification.restoredFrom, undefined);
    await openPanel();
    await pausedAt(step);
    assert(!(await control('status').textContent()).includes(hint));
  }
  async function unchanged() {
    const state = await call('get_playtest_archive');
    assert.equal(state.capture, undefined);
    assert.equal(state.paths.length, 1);
    assert.equal((await head()).frameId, before.frameId);
    assert.equal(await page.evaluate(() => globalThis.captureTrace.firstWriteBytes.length), 0);
  }
  for (const button of ['takeover', 'continue-here']) {
    await seek(7);
    let confirmed = false;
    if (button === 'continue-here') page.once('dialog', dialog => {
      confirmed = dialog.type() === 'confirm' && dialog.message().includes('替换');
      return dialog.accept();
    });
    await control(button).click();
    await page.waitForFunction(hint => document.querySelector('#playtest-status').textContent.includes(hint), hint);
    await pausedAt(7);
    assert.equal(confirmed, button === 'continue-here');
    await unchanged();
  }
  const host = await page.evaluate(input => globalThis.godotPlayground.continue_playtest_from_frame(input, AbortSignal.timeout(30_000)),
    { ...original, step: 7, mode: 'fork', checkpointPolicy: 'replay-required' });
  assert.deepEqual(host.error, { code: 'not_ready', message: '未进入录制，请核对停帧和历史 · checkpoint-history-insufficient' });
  await unchanged();
  await seek(10);
  await control('takeover').click();
  await page.waitForFunction(() => !!globalThis.godotPlayground.get_playtest_archive().result?.capture);
  assert(!(await control('status').textContent()).includes(hint));
  const { capture } = await call('get_playtest_archive');
  await call('stop_playtest_replay', { archiveId, capture });
  console.log('Both buttons rejected step 7 without a write, host error preserved, step 10 accepted');
}

const now = () => page.evaluate(() => performance.now());
try {
  browser = await launchBrowser({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(120_000);
  await page.addInitScript(() => {
    const WorkerClass = Worker;
    globalThis.captureTrace = { verifiedPages: 0, writes: [], finishes: [], positions: [], firstWriteBytes: [] };
    globalThis.Worker = class extends WorkerClass {
      constructor(url, ...args) {
        super(url, ...args);
        if (!new URL(url, location.href).pathname.endsWith('/playtest-archive.worker.js')) return;
        this.archive = true;
        this.addEventListener('message', event => {
          if (this.blocked === undefined || event.data.id !== this.blocked || event.data.progress) return;
          this.blocked = undefined;
          if (event.data.error) return;
          event.stopImmediatePropagation();
          globalThis.releaseWrite = () => this.dispatchEvent(new MessageEvent('message', { data: event.data }));
        });
      }
      postMessage(request, ...args) {
        if (this.archive) {
          const trace = globalThis.captureTrace;
          if (request.op === 'replay-frames' && request.compareCommits) trace.verifiedPages++;
          if (request.op === 'frame-target' && globalThis.blockFrames?.delete(request.step)) {
            globalThis.releaseFrame = () => {
              delete globalThis.releaseFrame;
              super.postMessage(request, ...args);
            };
            return;
          }
          if (request.op === 'fork-and-append-first') {
            if (globalThis.holdWrite) this.blocked = request.id;
            trace.writes.push([request.parent, request.cut, request.path, request.frame.step]);
          }
          if (request.op === 'fork-and-append-first' || request.op === 'continue-and-append-first') {
            trace.firstWriteBytes.push(new TextEncoder().encode(JSON.stringify(request)).byteLength);
          }
          if (request.op === 'finish') trace.finishes.push([request.path, request.state, request.through]);
          if (request.op === 'observe' && request.kind === 'replay-result') {
            const { phase, restoredFrom, run, inPlace } = request.data;
            trace.positions.push({ path: request.path, step: request.step, phase, restoredFrom, runId: run?.runId, inPlace: !!inPlace });
          }
        }
        super.postMessage(request, ...args);
      }
    };
  });
  page.on('pageerror', error => console.error(error.message));
  const original = await openRecording(fixture);
  const { archiveId } = original;
  console.log('Opened', archiveId);
  const first = await call('seek_playtest_frame', { ...original, step: 5 });
  assert.equal(first.parked.step, 5);
  assert.equal(first.verification.restoredFrom, undefined);
  console.log('Seeking to parent step 5 succeeded');
  await page.evaluate(() => { globalThis.holdWrite = true; });
  const capture = await takeOverWithOneInput(archiveId);
  const writing = await call('get_playtest_capture_state', { archiveId, ...capture });
  console.log('Writing child frame', writing);
  assert.equal(writing.receivedThrough, 6);
  assert.equal(writing.committedThrough, 5);
  await openPanel();
  const started = await now();
  await control('view-previous').click();
  const busy = await page.evaluate(input => globalThis.godotPlayground.stop_playtest_replay(input), { archiveId, capture });
  assert.equal(busy.error?.code, 'busy', JSON.stringify(busy));
  await control('view-previous').click();
  const firstPause = await waitForCapture({ archiveId, ...capture }, 'status', 'paused');
  assert.equal(firstPause.step, 6);
  console.log('Stop waiting for the first write');
  await page.evaluate(block => {
    if (block) globalThis.blockFrames = new Set([5, 4]);
    globalThis.releaseWrite();
    delete globalThis.releaseWrite;
  }, !!script);
  const firstFinish = await page.waitForFunction(() => globalThis.captureTrace.finishes[0]);
  const [child, reason, lastStep] = await firstFinish.jsonValue();
  assert.equal(reason, 'complete');
  assert.equal(lastStep, firstPause.step);
  if (script) {
    await page.waitForFunction(() => !!globalThis.releaseFrame);
    await page.evaluate(() => globalThis.refreshPlaytestSummary());
  }
  await control('view-previous').click();
  if (script) {
    await page.evaluate(() => globalThis.releaseFrame());
    // Step 5 starts a new run. Step 4 must survive the same refresh in place.
    await page.waitForFunction(() => !!globalThis.releaseFrame);
    await page.evaluate(async () => {
      await globalThis.refreshPlaytestSummary();
      globalThis.releaseFrame();
    });
  }
  await pausedAt(3);
  const elapsed = await now() - started;
  const trace = await page.evaluate(() => globalThis.captureTrace);
  assert.deepEqual(trace.writes, [['original', 5, child, 6]]);
  assert.equal(trace.finishes.length, 1);
  if (values.strict) assert.ok(trace.verifiedPages > 0);
  const steps = trace.positions.filter(item => item.path === child);
  assert.deepEqual(steps.map(item => item.step), [5,4,3]);
  assert.deepEqual(steps.map(item => item.restoredFrom), [5,4,3]);
  assert(steps[0].runId && steps.every(item => item.runId === steps[0].runId));
  assert.deepEqual(steps.map(item => item.inPlace), [false, true, true]);
  assert.equal(await control('path').inputValue(), child);
  console.log('First write, one stop, three clicks', { elapsed, trace });
  await page.evaluate(({ archiveId, child }) => {
    const api = globalThis.godotPlayground;
    const subscription = api.subscribe_playtest_replay_state({ archiveId }, state => {
      if (state?.timeline !== child || state.fromStep !== 3 || state.status !== 'playing' || globalThis.shortPause) return;
      subscription.result.unsubscribe();
      globalThis.shortPause = (async () => {
        await globalThis.refreshPlaytestSummary?.();
        return api.pause_playtest_replay({ archiveId, replayId: state.replayId });
      })();
    });
    if (!subscription.ok) throw Error(JSON.stringify(subscription));
  }, { archiveId, child });
  await control('resume').click();
  await page.waitForFunction(() => !!globalThis.shortPause);
  const shortPause = await page.evaluate(() => globalThis.shortPause);
  assert.equal(shortPause.result?.parked?.step, 4, JSON.stringify(shortPause));
  await openPanel();
  await pausedAt(4);
  const cutState = await call('get_playtest_replay_state', original);
  assert.equal(cutState.fromStep, 3);
  assert.equal(cutState.targetStep, 6);
  assert.equal(cutState.timeline, child);
  assert.equal(cutState.status, 'paused');
  assert.equal(cutState.parked.frameId, shortPause.result.parked.frameId);
  console.log('Resumed child 3 to 6, paused at 4');
  const renewed = await takeOverWithOneInput(archiveId);
  await page.evaluate(input => { globalThis.stopAtFive = globalThis.godotPlayground.stop_playtest_replay(input); }, { archiveId, capture: renewed });
  const secondPause = await waitForCapture({ archiveId, ...renewed }, 'status', 'paused');
  assert.equal(secondPause.step, 5);
  await page.evaluate(() => globalThis.releaseWrite());
  const stopped = await page.evaluate(() => globalThis.stopAtFive);
  const through = stopped.result?.capture?.recording?.committedThrough;
  assert.equal(through, secondPause.step, JSON.stringify(stopped));
  assert.equal(stopped.result.parked?.step, 1, 'Unqualified host stop still parks the first frame');
  const secondTrace = await page.evaluate(() => globalThis.captureTrace);
  const [, [fork, forkCut, grandchild, firstStep]] = secondTrace.writes;
  assert.equal(secondTrace.writes.length, 2);
  assert.deepEqual([fork, forkCut, firstStep], [child, 4, 5]);
  assert.deepEqual(secondTrace.finishes.at(-1), [grandchild, 'complete', through]);
  console.log('Second branch committed frame 5');
  const select = (timeline, step) => call('read_playtest_frame', { archiveId, timeline, step });
  const anchors = [];
  for (const [timeline, step, count] of [['original', 5, 5], [child, 6, 1006], [grandchild, 5, 1005]]) {
    const { frame, frameId } = await select(timeline, step);
    assert.equal(frame.store.count, count);
    assert.equal(frame.storage.default.slot, count);
    anchors.push({ timeline, step, count, frameId });
  }
  assert.equal(new Set(anchors.map(item => item.frameId)).size, 3);
  assert.equal((await select(child, 5)).frameId, first.parked.frameId);
  assert.equal((await select(grandchild, 4)).frameId, cutState.parked.frameId);
  await page.reload();
  await openPanel();
  await control('recover-list').click();
  await page.waitForFunction(() => document.querySelector('#playtest-status').textContent.includes('请选择本地归档'));
  await control('local').selectOption(archiveId);
  await control('recover').click();
  await page.waitForFunction(() => document.querySelector('#playtest-status').textContent.includes('已打开最后一次提交的数据'));
  for (const anchor of anchors) {
    const { timeline, step, count, frameId } = anchor;
    const reopened = await select(timeline, step);
    assert.equal(reopened.frameId, frameId);
    assert.equal(reopened.frame.store.count, count);
    assert.equal(reopened.frame.storage.default.slot, count);
    const restored = await call('restore_playtest_checkpoint', { archiveId, timeline, step });
    assert.equal(restored.parked.frameId, frameId);
    anchor.history = restored.storeHistoryLength;
    assert.equal(anchor.history, step + 1);
    const kv = await call('read_playtest_storage', { archiveId, runId: restored.parked.runId, scope: 'default', key: 'slot' });
    assert.deepEqual([kv.step, kv.value], [step, count]);
  }
  console.log('Reopened and verified all three timelines', anchors);
  await openPanel();
  await control('path').selectOption('original');
  await control('step').fill('0');
  await control('view').click();
  await page.locator('#playtest-view-position[data-status="paused"][data-step="0"]').waitFor();
  await control('resume').click();
  await page.waitForFunction(archiveId => globalThis.godotPlayground.get_playtest_replay_state({ archiveId }).result?.status === 'playing', archiveId);
  await openPanel();
  const live = await call('get_playtest_replay_state', original);
  assert.equal(live.fromStep, 0);
  assert.equal(live.timeline, 'original');
  await control('view-rate').selectOption('2');
  await page.waitForFunction(archiveId => globalThis.godotPlayground.get_playtest_replay_state({ archiveId }).result?.rate === 2, archiveId);
  await call('set_playtest_replay_rate', { archiveId, replayId: live.replayId, rate: 4 });
  assert.equal(await control('view-rate').inputValue(), '4');
  if (script) await page.evaluate(() => globalThis.refreshPlaytestSummary());
  await control('view-play').click();
  await page.waitForFunction(archiveId => globalThis.godotPlayground.get_playtest_replay_state({ archiveId }).result?.status === 'paused', archiveId);
  const paused = await call('get_playtest_replay_state', original);
  assert.equal(paused.replayId, live.replayId);
  assert(paused.parked?.step > 0 && paused.parked.step < paused.targetStep);
  await pausedAt(paused.parked.step);
  console.log('Initial draw, panel and host rates, paused', { step: paused.parked.step });
  await control('takeover').click();
  await page.waitForFunction(() => !!globalThis.godotPlayground.get_playtest_archive().result?.capture);
  await page.locator('#preview iframe').contentFrame().locator('canvas').focus();
  await page.keyboard.press('Space');
  await page.waitForFunction(() => globalThis.captureTrace.writes.length === 1);
  const second = await page.evaluate(() => globalThis.captureTrace.writes.at(-1));
  assert.deepEqual(second.slice(0, 2), ['original', paused.parked.step]);
  const final = await call('get_playtest_archive');
  await call('stop_playtest_replay', { archiveId, capture: final.capture });
  if (values.strict) {
    const directory = await mkdtemp(path.join(out, 'idle-'));
    try { await checkHistoryRejection(await recordIdleCounter(directory)); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
  await writeFile(path.join(out, 'results.json'), JSON.stringify({ elapsed, writing, trace: secondTrace, cutState, anchors, live, paused, second }, null, 2));
} catch (error) {
  if (page) console.error(JSON.stringify(await page.evaluate(() => ({
    status: document.querySelector('#playtest-status')?.textContent, trace: globalThis.captureTrace,
    archive: globalThis.godotPlayground?.get_playtest_archive()?.result,
  }))));
  throw error;
} finally {
  await browser?.close();
  editor.close();
  preview.close();
}
