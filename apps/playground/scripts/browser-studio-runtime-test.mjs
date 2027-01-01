// Run after building the SDK. The fixture is Kit's full jump recording, including runtime assets.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { createStaticServer } from './serve.mjs';
import { buildPlaytestBrowserEntry, requirePlaytestDependency } from '../../../scripts/playtest-browser-build.mjs';
import { bundlePlaytestReplay } from '../../../scripts/playtest-archive.mjs';
import { opened, recording } from '../../../scripts/studio/engine.mjs';

const { values: { archive } } = parseArgs({ options: { archive: { type: 'string' } } });
if (!archive) throw Error('Usage: node apps/playground/scripts/browser-studio-runtime-test.mjs --archive FILE.godotrecord');
const dir = await mkdtemp(path.join(tmpdir(), 'studio-runtime-'));
const root = path.join(dir, 'web', 'player');
const origin = server => 'http://127.0.0.1:' + server.address().port;
const origins = new Set();
const serve = folder => createStaticServer(folder, { isolation: true, allowedOrigins: origins });
const preview = serve(path.join(dir, 'web', 'preview'));
const creator = serve(root);
let browser;
try {
  for (const server of [preview, creator]) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origins.add(origin(server));
  }
  const build = await opened(path.resolve(archive), async sample => {
    const player = await bundlePlaytestReplay(sample, {
      out: path.join(dir, 'web'), previewBase: origin(preview) + '/', playerCapture: true, includeRuntime: true,
    });
    await writeFile(path.join(root, 'project.json'), sample.project());
    return player;
  });
  const sqlite = path.dirname(requirePlaytestDependency.resolve('@sqlite.org/sqlite-wasm'));
  const proxy = 'sqlite3-opfs-async-proxy.js';
  await copyFile(path.join(sqlite, proxy), path.join(root, proxy));
  await writeFile(path.join(root, 'runtime.js'), await buildPlaytestBrowserEntry('studio'));
  await writeFile(path.join(root, 'test.html'), `
    <style>div{width:720px;height:400px}iframe{width:100%;height:100%}</style>
    <div id="stage"></div><div id="trial"></div>`);
  browser = await chromium.launch({
    executablePath: process.env.BROWSER_EXECUTABLE,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 940 } });
  context.setDefaultTimeout(90_000);
  const errors = [];
  context.on('page', page => page.on('pageerror', e => errors.push(e.message)));
  const url = origin(creator) + '/test.html';
  const page = await context.newPage();
  await page.goto(url);
  // Drop exactly one post-commit response. The next Worker must recover by
  // receipt; it cannot resubmit the mutation or change the recording identity.
  await page.evaluate(() => {
    globalThis.Worker = class extends Worker {
      constructor(url, options) {
        super(url, options);
        if (!new URL(url, location.href).pathname.endsWith('playtest-archive.worker.js')) return;
        const pending = new Set();
        this.addEventListener('message', event => {
          const { id, value } = event.data;
          if (pending.delete(id) && value?.through && !globalThis.dropped) {
            globalThis.dropped = value.through;
            event.stopImmediatePropagation();
            this.dispatchEvent(new MessageEvent('messageerror'));
          }
        });
        const post = this.postMessage.bind(this);
        this.postMessage = (data, ...args) => {
          if (data.op === 'append') pending.add(data.id);
          return post(data, ...args);
        };
      }
    };
  });
  const start = () => page.evaluate(async () => {
    globalThis.api = await import('/runtime.js');
    globalThis.options = { container: document.querySelector('#stage'), playerBase: '/',
      versionId: 'v12', projectId: 'jump', record: true };
    globalThis.studio = await api.startStudioRuntime(options);
    return studio.status();
  });
  async function play() {
    await page.frameLocator('#stage iframe').locator('canvas').focus();
    await page.keyboard.down('ArrowRight');
    await page.keyboard.press('Space');
    await page.waitForFunction(() => studio.status().committed >= 8 || studio.status().error);
    await page.keyboard.up('ArrowRight');
    const mark = await page.evaluate(() => studio.mark());
    assert.ok(mark?.step >= 8, 'expected the original game to record actual input');
    return mark;
  }
  const read = mark => page.evaluate(mark => studio.readFrame(mark), mark);
  const recover = mark => page.evaluate(async mark => {
    const { recoverStudioRecording } = await import('/runtime.js');
    globalThis.studio = await recoverStudioRecording(mark);
    return studio.status();
  }, mark);

  async function inspect(frame, stop = false) {
    const [download, { through, lastFrameId, status }] = await Promise.all([
      page.waitForEvent('download'),
      page.evaluate(async stop => {
        const pending = studio.snapshot();
        if (pending !== studio.snapshot()) throw Error('expected callers to share a single in-flight snapshot');
        const [result] = await Promise.all([pending, stop ? studio.end() : undefined]);
        const link = document.createElement('a');
        link.href = URL.createObjectURL(result.file);
        link.download = 'snapshot.godotrecord';
        link.click();
        return { through: result.through, lastFrameId: result.frameId, status: studio.status() };
      }, stop),
    ]);
    const file = path.join(dir, 'snapshot.godotrecord');
    await download.saveAs(file);
    await recording(file, async record => {
      await record.validateRecording();
      const [track] = record.paths();
      assert.equal(track.state, 'complete');
      assert.equal(track.through, through);
      assert.equal(record.frameTarget('original', through).frameId, lastFrameId);
      assert.equal(record.header.recordingRun.runId, status.runId);
      assert.equal(record.header.buildKey, build.buildKey);
      assert.equal(record.header.artifactId, build.artifactId);
      assert.ok(JSON.parse(record.project()).files['res://src/start.ts']);
      const [event] = record.observations('original', 0, 0);
      assert.equal(event.kind, 'studio-recording');
      for (const k of ['runId', 'versionId', 'recordingId', 'projectId', 'captureId'])
        assert.equal(event.data[k], status[k]);
      assert.equal(record.frameTarget('original', frame.step).frameId, frame.frameId);
    });
    console.log('Validated snapshot', { through, recording: status.recording });
    return { through, status };
  }

  const status = await start();
  assert.equal(status.recording, true);
  assert.equal(status.committed, 0);
  const zero = await page.evaluate(() => studio.mark());
  assert.equal(zero.step, 0);
  assert.equal((await read(zero)).step, 0);
  await assert.rejects(page.evaluate(() => studio.snapshot()), /第一次操作/);
  const mark = await play();
  assert.ok(await page.evaluate(() => globalThis.dropped > 0));
  const second = await context.newPage();
  await second.goto(url);
  await assert.rejects(second.evaluate(async mark => (await import('/runtime.js')).recoverStudioRecording(mark), mark),
    /另一个页面/);
  await second.close();

  // Feedback is stored by Studio's ledger. The runtime resolves the original
  // frame for each request, including concurrent reads during a live backup.
  const frame = await read(mark);
  const first = { ...mark, frameId: frame.frameId };
  await assert.rejects(read({ ...first, step: first.step - 1 }));
  const [ids] = await Promise.all([
    page.evaluate(mark => Promise.all(Array.from({ length: 72 },
      async () => (await studio.readFrame(mark)).frameId)), mark),
    inspect(frame),
  ]);
  assert.deepEqual(ids, Array(72).fill(frame.frameId));
  await page.evaluate(() => studio.pause());
  const paused = await page.evaluate(() => studio.status());
  assert.equal(paused.paused, true);
  assert.equal(paused.committed, paused.received);
  const trial = await page.evaluate(async () => {
    const preview = await api.startStudioRuntime({ ...options, record: false, container: document.querySelector('#trial') });
    try { return preview.status(); } finally { await preview.close(); }
  });
  assert.equal(trial.recording, false);
  assert.notEqual(trial.runId, status.runId);
  assert.deepEqual(await page.evaluate(() => studio.status()), paused);
  await page.evaluate(() => studio.resume());
  const stopped = await inspect(frame, true);
  assert.equal(stopped.status.recording, false);
  assert.ok(stopped.status.committed >= stopped.through);
  assert.deepEqual(await read(first), frame);
  assert.equal((await inspect(frame)).through, stopped.status.committed);
  await page.evaluate(() => studio.close());

  // Closed and interrupted recordings must both preserve the original frame.
  await assert.rejects(recover({ ...first, archiveId: 'missing' }), /此浏览器没有原录制/);
  const old = await recover(first);
  assert.equal(old.committed, stopped.status.committed);
  assert.deepEqual(await read(first), frame);
  await page.evaluate(() => studio.close());
  const next = await start();
  assert.notEqual(next.runId, status.runId);
  const anchor = await play();
  const before = await read(anchor);
  await page.reload();
  await assert.rejects(recover({ ...anchor, runId: status.runId }), /不符/);
  const restored = await recover(anchor);
  assert.equal(restored.recording, false);
  assert.match(restored.error, /中断/);
  assert.ok(restored.committed >= anchor.step);
  assert.deepEqual(await read(anchor), before);
  const copy = await inspect(before);
  assert.equal(copy.through, restored.committed);
  await page.evaluate(() => studio.close());
  assert.deepEqual(errors, []);
  console.log('Studio runtime passed', { finalStep: stopped.status.committed, recovered: copy.through });
} finally {
  await browser?.close();
  for (const server of [preview, creator]) server.close();
  await rm(dir, { recursive: true, force: true });
}
