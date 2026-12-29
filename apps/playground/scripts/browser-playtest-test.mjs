import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {createHash} from 'node:crypto';
import { cp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PlaytestArchive } from '../../../packages/engine/dist/playtest/archive.js';
import { playtestDifferences } from '../../../packages/engine/dist/playtest/game.js';
import { readPlaytestArchive, verifyPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { recordPlaytest } from '../../../scripts/playtest-run.mjs';
import { launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';
import { verifyIndependentPlaytest } from './browser-playtest-independent.mjs';
import { verifyReplayHtml } from './browser-playtest-replay-test.mjs';
import { canonical } from './site-evidence.mjs';

const option = (name, fallback) => process.argv[process.argv.indexOf(name) + 1] && process.argv.includes(name)
  ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', 'apps/playground/dist'));
const out = path.resolve(option('--out', '.artifacts/playtest'));
await mkdir(out, { recursive: true });
const manifest = await readFile(path.join(site, 'manifest.json'));
const descriptor = await readFile(path.join(site, 'engine-release.json'));
const changedRelease = JSON.parse(descriptor);
const releaseId = changedRelease.id;
delete changedRelease.id;
delete changedRelease.verifiedRelease.releaseId;
changedRelease.build = { ...changedRelease.build, fixtureEditorRevision: 1 };
changedRelease.id = createHash('sha256').update(canonical(changedRelease)).digest('hex');
changedRelease.verifiedRelease.releaseId = changedRelease.id;
assert.notEqual(changedRelease.id, releaseId);
const changedDescriptor = Buffer.from(JSON.stringify(changedRelease));
const stylesheet = 'workbench-additions.css';
const changedCss = Buffer.concat([await readFile(path.join(site, stylesheet)), Buffer.from('\n/* Editor-only revision. */\n')]);
const servers = Array.from({length: 4}, () => createStaticServer(site));
const root = server => 'http://127.0.0.1:' + server.address().port;
await Promise.all(servers.map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
const config = 'preview-config.json';
const configFor = server => Buffer.from(JSON.stringify({ previewOrigin: root(server) }));
const firstConfig = configFor(servers[1]);
const changedConfig = configFor(servers[3]);
const changedSite = JSON.parse(manifest);
changedSite.engineReleaseId = changedRelease.id;
changedSite.payloads['engine-release.json'] = { ...changedSite.payloads['engine-release.json'],
  bytes: changedDescriptor.length, sha256: createHash('sha256').update(changedDescriptor).digest('hex') };
changedSite.payloads[stylesheet] = { ...changedSite.payloads[stylesheet], bytes: changedCss.length,
  sha256: createHash('sha256').update(changedCss).digest('hex') };
changedSite.payloads[config] = { ...changedSite.payloads[config], bytes: changedConfig.length,
  sha256: createHash('sha256').update(changedConfig).digest('hex') };
const changedManifest = Buffer.from(JSON.stringify(changedSite));
// Set the editor's deployment address after packaging, as an operator can.
const serveEditor = servers[0].listeners('request')[0];
servers[0].removeListener('request', serveEditor);
servers[0].on('request', (request, response) => {
  if (request.url === '/' + config) response.writeHead(200, { 'Content-Type': 'application/json' }).end(firstConfig);
  else serveEditor(request, response);
});
for (const server of servers.slice(2)) {
  const serve = server.listeners('request')[0];
  server.removeAllListeners('request');
  server.on('request', (request, response) => {
    if (request.url === '/manifest.json') response.writeHead(200, { 'Content-Type': 'application/json' }).end(changedManifest);
    else if (request.url === '/engine-release.json') response.writeHead(200, { 'Content-Type': 'application/json' }).end(changedDescriptor);
    else if (request.url === '/' + stylesheet) response.writeHead(200, { 'Content-Type': 'text/css' }).end(changedCss);
    else if (request.url === '/' + config) response.writeHead(200, { 'Content-Type': 'application/json' }).end(changedConfig);
    else serve.call(server, request, response);
  });
}
const browser = await launchBrowser({ headless: true, executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'] });
const url = editor => root(servers[editor]) + '/?project=native'
  + (editor === 2 ? '&benchmarkTimings=1' : '');
const report = { browser: browser.version(), releaseId,
  descriptorSha256: createHash('sha256').update(descriptor).digest('hex'),
  candidateId: createHash('sha256').update(manifest).digest('hex'), checks: [], errors: [] };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const record = (name, data = {}) => { const item = { name, ...data }; report.checks.push(item); console.log(item); };
const firstArchive = path.join(out, 'original.godotrecord');
let context;

try {
  async function open(editor = 0) {
    context = await browser.newContext({ viewport: { width: 1420, height: 940 } });
    const page = await context.newPage();
    await page.addInitScript(() => {
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, ...transfer) {
        if (message?.op === 'timeline-digest' && globalThis.digestScans !== undefined) globalThis.digestScans++;
        if (globalThis.rejectPlaytestEvidence && message?.op === 'observe') throw Error('Injected evidence write failure');
        if (globalThis.rejectPlaytestAssets && message?.op === 'put-asset') throw Error('Injected asset write failure');
        if (globalThis.pausePlaytestOperation && message?.op === globalThis.pausePlaytestOperation
          && (message.op !== 'asset' || message.path.startsWith('packs/'))
          && (message.op !== 'observe' || message.kind === 'candidate-result')) {
          globalThis.pausePlaytestOperation = undefined;
          globalThis.releasePlaytestOperation = () => post.call(this, message, ...transfer);
          return;
        }
        return post.call(this, message, ...transfer);
      };
      const postCommand = MessagePort.prototype.postMessage;
      let heldProbe;
      globalThis.playtestCommandTrace = [];
      MessagePort.prototype.postMessage = function (message, ...transfer) {
        const command = message?.data?.channel === 'godotai.playtest/1' ? message.data.command : undefined;
        if (message?.type === 'stop' || command && !['describe', 'source'].includes(command)) {
          const trace = globalThis.playtestCommandTrace;
          trace.push({ at: performance.now(), type: message.type, runId: message.runId, command,
            ...(message.type === 'stop' ? { stack: Error().stack } : {}) });
          if (trace.length > 80) trace.shift();
        }
        if (globalThis.rejectPlaytestRecord && message?.type === 'project-command'
          && message.data?.channel === 'godotai.playtest/1' && message.data.command === 'record') {
          // Preserve the command identity so the session can authenticate its rejection.
          // This level cannot roll over because it has no checkpoint retention.
          message = { ...message, data: { ...message.data, rolling: true } };
        }
        if (message?.type === 'game-probe-request' && message.query?.screenshot) {
          if (globalThis.rejectReplayImage) throw Error('Injected screenshot failure');
          if (globalThis.holdReplayImage) {
            globalThis.holdReplayImage = false;
            globalThis.replayImageHeld = true;
            heldProbe = () => postCommand.call(this, message, ...transfer);
            return;
          }
        }
        if (message?.type === 'game-probe-cancel' && heldProbe) {
          heldProbe();
          heldProbe = undefined;
        }
        return postCommand.call(this, message, ...transfer);
      };
    });
    page.setDefaultTimeout(40_000);
    page.on('pageerror', error => report.errors.push(error.message));
    await page.goto(url(editor));
    await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
    return page;
  }
  async function showPanel(page) {
    if (!await page.locator('#playtest-dialog').evaluate(dialog => dialog.open)) await page.locator('#playtest-toggle').click();
  }
  async function status(page, pattern, timeout = 35_000) {
    await page.waitForFunction(({ source, flags }) => new RegExp(source, flags).test(document.querySelector('#playtest-status').textContent),
      { source: pattern.source, flags: pattern.flags }, { timeout }).catch(async error => {
      const text = await page.locator('#playtest-status').textContent();
      const logs = await page.locator('#logs').textContent();
      const { run, trace } = await page.evaluate(() => {
        const evidence = document.querySelector('#playtest-evidence').textContent;
        const runId = evidence && JSON.parse(evidence)?.runId;
        return { run: runId ? globalThis.godotPlayground.get_run({ runId }) : null,
          trace: globalThis.playtestCommandTrace?.slice(-12) };
      });
      throw Error('Expected ' + pattern + ', status: ' + text + ', run: ' + JSON.stringify(run)
        + ', playtest commands: ' + JSON.stringify(trace) + ', logs: ' + logs?.slice(-4500), { cause: error });
    });
  }
  const canvas = page => page.locator('#preview iframe').contentFrame().locator('canvas');
  const pauseArchiveOperation = (page, op) => page.evaluate(op => { globalThis.pausePlaytestOperation = op; }, op);
  const waitForArchiveOperation = page => page.waitForFunction(() => Boolean(globalThis.releasePlaytestOperation));
  const releaseArchiveOperation = page => page.evaluate(() => {
    const release = globalThis.releasePlaytestOperation;
    globalThis.releasePlaytestOperation = undefined;
    release();
  });
  async function download(page, name) {
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 90_000 }),
      page.locator('#playtest-export').click(),
    ]);
    await status(page, /已导出试玩归档/);
    const filename = path.join(out, name);
    await download.saveAs(filename);
    return filename;
  }

  let page = await open();
  await showPanel(page);
  async function note(page, step, text) {
    await page.locator('#playtest-step').fill(String(step));
    await page.locator('#playtest-feedback').fill(text);
    await page.locator('#playtest-note').click();
    await status(page, /已保存该帧反馈/);
  }
  async function prepareReplay(page, step) {
    await page.locator('#playtest-step').fill(String(step));
    await page.locator('#playtest-replay-open').click();
    await status(page, /回放页面已准备好/);
  }
  async function downloadReplay(page, name) {
    const done = page.waitForEvent('download');
    await page.locator('#playtest-replay-download').click();
    const file = await done;
    assert.equal(file.suggestedFilename(), 'playtest-replay.html');
    const target = path.join(out, name);
    await file.saveAs(target);
    return target;
  }
  await page.locator('#playtest-template').click();
  await status(page, /模板已打开/);
  await page.locator('#playtest-record').click();
  await status(page, /正在录制。/, 100_000);
  await canvas(page).focus();
  const through = async (minimum, jumps) => page.waitForFunction(({minimum,jumps}) =>
    globalThis.__playgroundWorkbench.inspect().events.some(event => event.channel === 'godotai.playtest/1' && event.kind === 'frame'
      && event.frame.step >= minimum && (jumps === null || event.frame.store.jumps === jumps)),
    {minimum, jumps}, {polling: 20});
  await page.keyboard.down('ArrowRight');
  try {
    await through(4, 0);
    await page.keyboard.press('Space', { delay: 32 });
    const firstJump = await page.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().events
      .find(event => event.channel === 'godotai.playtest/1' && event.kind === 'frame' && event.frame.store.jumps === 1)?.frame.step,
    undefined, {polling: 20});
    await through(Number(await firstJump.jsonValue()) + 8, 1);
    await page.keyboard.press('Space', { delay: 30 });
    await page.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().events.filter(event =>
      event.channel === 'godotai.playtest/1' && event.kind === 'frame'
        && event.frame.input.some(edge => edge.action === 'jump' && edge.pressed)).length >= 2, undefined, {polling: 20});
  } finally { await page.keyboard.up('ArrowRight'); }
  await through(65, 1);
  await showPanel(page);
  await page.locator('#playtest-finish').click();
  await status(page, /录制结束 · 已写入 [1-9]\d* 步 · complete/);
  await page.locator('#playtest-step').fill('8');
  await page.locator('#playtest-feedback').fill('Second Space does not reach the marked height');
  await page.locator('#playtest-note').click();
  await status(page, /已保存该帧反馈/);
  const secondJumpStep = await page.evaluate(() => globalThis.__playgroundWorkbench.inspect().events.filter(event =>
    event.channel === 'godotai.playtest/1' && event.kind === 'frame'
    && event.frame.input.some(edge => edge.action === 'jump' && edge.pressed)).at(1).frame.step);
  const actualFeedback = '第二次跳跃没触发 </script><b>保留原文</b>';
  await note(page, secondJumpStep, actualFeedback);
  assert.equal(await download(page, 'original.godotrecord'), firstArchive);
  const nativeBundle = path.join(out, 'native-bundle');
  const bundled = spawnSync(process.execPath, [new URL('../../../scripts/playtest-archive.mjs', import.meta.url).pathname,
    'bundle-replay', firstArchive, '--out', nativeBundle, '--step', String(secondJumpStep),
    '--preview-base', root(servers[1]), '--include-runtime'], { encoding: 'utf8' });
  assert.notEqual(bundled.status, 0);
  assert.match(bundled.stderr, /请在 Playground 使用「下载回放 HTML」/);
  await assert.rejects(stat(nativeBundle), { code: 'ENOENT' });
  record('native-archive-bundle-rejected-without-writing-assets');
  await prepareReplay(page, secondJumpStep);
  assert.equal(await page.locator('#playtest-replay-feedback-picker').isVisible(), false);
  assert.equal(await page.locator('#playtest-replay-feedback-more').isVisible(), false);
  const attach = page.locator('#playtest-replay-attach');
  const replayLink = page.locator('#playtest-replay-download');
  assert.equal(await attach.isEnabled(), false);
  await page.locator('#playtest-replay-preview summary').click();
  const previewedFeedback = page.frameLocator('#playtest-replay-preview-frame').locator('#feedback');
  await previewedFeedback.waitFor();
  assert.equal(await previewedFeedback.textContent(), actualFeedback);
  await page.locator('#playtest-replay-preview summary').click();
  const staticReplay = await downloadReplay(page, 'standalone-replay.html');
  const expectedReplay = {feedback: actualFeedback, anchor: secondJumpStep, path: 'original'};
  record('standalone-html-offline-interaction', await verifyReplayHtml(browser, staticReplay, {expected: expectedReplay}));
  const staticHref = await replayLink.getAttribute('href');
  await page.locator('#playtest-seek').click();
  await status(page, new RegExp('已核验并停在第 ' + secondJumpStep + ' 步'), 85_000);
  const parkedPreview = await page.locator('#preview iframe').elementHandle();
  assert.equal(await replayLink.getAttribute('href'), staticHref);
  await page.evaluate(() => { globalThis.rejectReplayImage = true; });
  await attach.click();
  await status(page, /无法附带画面/);
  await page.evaluate(() => { globalThis.rejectReplayImage = false; globalThis.holdReplayImage = true; });
  assert.equal(await replayLink.getAttribute('href'), staticHref);
  await attach.click();
  await page.waitForFunction(() => globalThis.replayImageHeld);
  assert.equal(await replayLink.getAttribute('href'), staticHref);
  await page.locator('#playtest-cancel').click();
  await status(page, /操作已取消/);
  assert.equal(await replayLink.getAttribute('href'), staticHref);
  assert(await replayLink.isVisible());
  await attach.click();
  await status(page, /已附带当前核验步的画面/);
  assert(await parkedPreview.evaluate(frame => frame === document.querySelector('#preview iframe')));
  assert.equal(await page.locator('#preview iframe').count(), 1);
  const imageReplay = await downloadReplay(page, 'standalone-replay-image.html');
  record('parked-replay-html-capture-preserves-static-download-on-failure-and-cancel',
    await verifyReplayHtml(browser, imageReplay, {expected: expectedReplay, image: true}));
  const afterReplayArchive = await readPlaytestArchive(await download(page, 'after-html.godotrecord'));
  const beforeReplayArchive = await readPlaytestArchive(firstArchive);
  try {
    const observations = afterReplayArchive.archive.observations('original');
    assert.deepEqual(observations.filter(note => note.kind === 'feedback'), beforeReplayArchive.archive.observations('original'));
    assert.deepEqual(observations.filter(note => note.kind !== 'feedback').map(note => note.kind), ['replay-result', 'native-probe']);
    assert.deepEqual(afterReplayArchive.archive.paths(), beforeReplayArchive.archive.paths());
  } finally { afterReplayArchive.close(); beforeReplayArchive.close(); }
  await context.close();

  const original = await readPlaytestArchive(firstArchive);
  const originalPath = original.archive.paths().find(path => path.id === 'original');
  assert.equal(originalPath.state, 'complete');
  assert(original.archive.header.recordingRun.runConfigurationHash);
  assert.equal(original.archive.header.contract.assertions.checkpoint, 'checkpoint');
  assert.equal(original.archive.header.contract.checkpointVersion, undefined);
  assert.equal(original.archive.header.initial.native.player.grounded, true);
  assert.deepEqual(original.archive.header.contract.probes, [
    { path: '/root/PlaygroundEngineBootstrap/PlaytestJump/Player', property: 'position' },
    { path: '/root/PlaygroundEngineBootstrap/PlaytestJump/FallingBody', property: 'linear_velocity' },
  ]);
  const originalFrames = original.archive.frames('original', 1, Math.min(128, originalPath.through));
  const [takeoff, secondJump] = originalFrames.filter(frame => frame.input.some(input => input.action === 'jump' && input.pressed));
  assert(takeoff && secondJump);
  const jumpChecks = [{ at: secondJump.step, field: '/store/jumps', equals: 2 }];
  assert.equal(takeoff.store.due, takeoff.step + 12);
  assert.equal(originalFrames.find(frame => frame.store.score > 0).step, takeoff.store.due);
  assert.equal(originalFrames.at(-1).store.score, 6);
  assert.equal(originalFrames.at(-1).store.entered, 1);
  assert.equal(originalFrames.flatMap(frame => frame.effects)
    .filter(effect => effect.kind === 'native' && effect.name === 'checkpoint-entered').length, 1);
  const target = originalFrames.find(frame => frame.step > 3 && frame.step < secondJump.step && frame.held.includes('right') && frame.store.jumps === 1);
  assert(target);
  assert.equal(originalFrames.at(-1).assertions.reachedTarget, false);
  assert.equal(original.archive.observations('original')[0].kind, 'feedback');
  assert.equal((await original.archive.asset('engine-release.json')).sha256, original.archive.header.descriptorHash);
  assert(!original.archive.assetEntries().some(asset => asset.path === config));
  const project = JSON.parse(original.archive.project());
  original.close();
  record('record-export-and-node-query-on-configured-preview', { frames: originalPath.through, goal: target.step, secondJump: secondJump.step });

  page = await open(2);
  await showPanel(page);
  await page.locator('#playtest-file').setInputFiles(firstArchive);
  await page.locator('#playtest-open').click();
  await status(page, /归档已打开/);
  assert(await page.locator('#playtest-restore').isHidden());
  assert(await page.locator('#playtest-seek').isVisible());
  await page.locator('#playtest-step').fill('8');
  await page.locator('#playtest-read').click();
  await page.waitForFunction(() => {
    const text = document.querySelector('#playtest-evidence').textContent;
    return text.includes('Second Space does not reach the marked height') && JSON.parse(text).step === 8;
  });
  record('reads-feedback-after-import');
  const localArchives = page.locator('#playtest-local');
  await page.locator('#playtest-recover-list').click();
  await status(page, /请选择本地归档/);
  const [originalCopy] = await localArchives.locator('option').evaluateAll(options => options.map(option => option.value));
  assert(originalCopy);
  const evidence = page.locator('#playtest-evidence');
  await page.locator('#playtest-open').click();
  await status(page, /归档已打开/);
  assert.equal(await evidence.textContent(), '');
  await page.locator('#playtest-recover-list').click();
  await status(page, /请选择本地归档/);
  const copies = await localArchives.locator('option').evaluateAll(options => options.map(option => option.value));
  assert.equal(copies.length, 2);
  const secondCopy = copies.find(name => name !== originalCopy);
  await page.locator('#playtest-read').click();
  await evidence.waitFor({ state: 'visible' });
  await localArchives.selectOption(originalCopy);
  await page.locator('#playtest-recover').click();
  await status(page, /已打开最后一次提交的数据/);
  assert.equal(await evidence.textContent(), '');
  await localArchives.selectOption(secondCopy);
  await page.locator('#playtest-recover').click();
  await page.locator('#playtest-read').click();
  await evidence.waitFor({ state: 'visible' });
  const beforeRemoval = await page.evaluate(async () => (await navigator.storage.estimate()).usage);
  page.once('dialog', dialog => dialog.accept());
  await page.locator('#playtest-remove').click();
  await status(page, /已删除本地归档副本/);
  assert.deepEqual(await localArchives.locator('option').evaluateAll(options => options.map(option => option.value)), [originalCopy]);
  assert.equal(await page.locator('#playtest-path option').count(), 0);
  assert.equal(await evidence.textContent(), '');
  record('archive-changes-clear-displayed-evidence');
  const reclaimed = await page.waitForFunction(async before => {
    const bytes = before - (await navigator.storage.estimate()).usage;
    return bytes >= 32 * 1024 * 1024 ? bytes : undefined;
  }, beforeRemoval);
  await page.locator('#playtest-recover').click();
  await status(page, /已打开最后一次提交的数据/);
  record('remove-selected-local-archive-copy', { reclaimedBytes: await reclaimed.jsonValue() });
  await page.locator('#playtest-step').fill(String(target.step));
  await page.locator('#playtest-seek').click();
  await status(page, new RegExp('已核验并停在第 ' + target.step + ' 步'), 85_000);
  const paused = JSON.parse(await page.locator('#playtest-evidence').textContent());
  assert.deepEqual(playtestDifferences(target, paused), []);
  assert.equal(paused.clock.source, 'worker');
  const snapshot = await readPlaytestArchive(await download(page, 'exported-before-resume.godotrecord'));
  try {
    assert.equal(await page.locator('#preview iframe').count(), 1);
    assert.equal(snapshot.archive.paths().find(path => path.id === 'original').through, originalPath.through);
    assert(!snapshot.archive.observations('original').some(note => note.kind === 'replay-result' && note.data.phase === 'resume'));
  } finally { snapshot.close(); }
  // A running replay owns the source until it parks. Both UI and host exports must wait.
  await pauseArchiveOperation(page, 'replay-frames');
  await page.locator('#playtest-resume').click();
  await waitForArchiveOperation(page);
  await showPanel(page);
  assert(await page.locator('#playtest-export').isDisabled());
  const busy = await page.evaluate(async () => {
    const api = globalThis.godotPlayground;
    const { archiveId } = api.get_playtest_archive().result;
    return (await api.export_playtest_archive({ archiveId })).error?.code;
  });
  assert.equal(busy, 'busy');
  await releaseArchiveOperation(page);
  await status(page, /原记录已核验到末尾/, 60_000);
  assert.equal(await page.locator('#playtest-step').inputValue(), String(originalPath.through));
  record('export-preserves-parked-replay-and-rejects-active-resume', { matchedThrough: originalPath.through });
  record('reopen-with-telemetry-and-editor-only-release-update', { matchedThrough: originalPath.through, installedReleaseId: changedRelease.id });

  await showPanel(page);
  await page.locator('#playtest-step').fill(String(target.step));
  await page.locator('#playtest-seek').click();
  await status(page, new RegExp('已核验并停在第 ' + target.step + ' 步'), 85_000);
  await page.locator('#playtest-takeover').click();
  await status(page, /分支已就绪/);
  await canvas(page).focus();
  await page.keyboard.press('ArrowLeft', { delay: 70 });
  await wait(210);
  await showPanel(page);
  await page.locator('#playtest-finish').click();
  await status(page, /录制结束 · 已写入 [1-9]\d* 步 · complete/);
  const firstBranchStep = target.step + 1;
  const branchFeedback = '接管后按左键';
  await note(page, firstBranchStep, branchFeedback);
  await prepareReplay(page, firstBranchStep);
  assert.equal(await page.locator('#playtest-replay-attach').isEnabled(), false);
  const branchReplay = await downloadReplay(page, 'branch-replay.html');
  const forkPath = await download(page, 'forked.godotrecord');
  const forked = await readPlaytestArchive(forkPath);
  const fork = forked.archive.paths().find(path => path.id.startsWith('branch-'));
  const next = forked.archive.frames(fork.id, target.step + 1, target.step + 1)[0];
  record('standalone-html-crosses-takeover-cut', await verifyReplayHtml(browser, branchReplay,
    {expected: {feedback: branchFeedback, anchor: firstBranchStep, path: fork.id, frame: next}}));
  const cleared = next.input.slice(0, target.held.length);
  assert(cleared.every(edge => !edge.pressed));
  assert.deepEqual(cleared.map(edge => edge.action).sort(), target.held.slice().sort());
  assert(cleared.every(edge => edge.cause === 'takeover'));
  assert.deepEqual(next.input[target.held.length], { action: 'left', pressed: true });
  assert.deepEqual(forked.archive.frames('original', 1, originalFrames.length), originalFrames);
  const replayEvidence = forked.archive.observations('original');
  const runs = replayEvidence.filter(note => note.kind === 'replay-result' && note.data.outcome === 'verified');
  assert.deepEqual(runs.map(note => note.data.phase), ['seek', 'resume', 'seek']);
  assert.equal(runs[0].data.verifiedThrough, target.step);
  assert.equal(runs[0].data.run.runId, runs[1].data.run.runId);
  assert.equal(runs[1].data.verifiedThrough, originalPath.through);
  assert.equal(runs[1].data.input.first, target.step + 1);
  assert.notEqual(runs[0].data.run.runConfigurationHash, forked.archive.header.recordingRun.runConfigurationHash);
  assert(replayEvidence.some(note => note.kind === 'native-probe' && note.data.sample.status === 'observed'
    && note.data.sample.receipt.releaseId === report.releaseId
    && note.data.sample.properties.some(property => property.status === 'value')));
  forked.close();
  record('takeover-persists-branch', { fork: fork.id, firstBranchStep: next.step });
  await page.locator('#playtest-path').selectOption('original');
  await page.locator('#playtest-step').fill(String(target.step));
  await page.locator('#playtest-seek').click();
  await status(page, new RegExp('已核验并停在第 ' + target.step + ' 步'), 85_000);
  await page.locator('#playtest-path').selectOption(fork.id);
  assert(await page.locator('#playtest-resume').isDisabled());
  assert(await page.locator('#playtest-takeover').isDisabled());
  await page.locator('#playtest-path').selectOption('original');
  await page.locator('#playtest-step').fill(String(target.step + 1));
  assert(await page.locator('#playtest-resume').isDisabled());
  assert(await page.locator('#playtest-takeover').isDisabled());
  assert.equal(await page.locator('#playtest-path option').count(), 2);
  await page.locator('#playtest-step').fill(String(target.step));
  record('resume-and-takeover-require-the-selected-paused-position');
  await page.locator('#playtest-close').click();
  await page.locator('#stop').click();
  await status(page, /预览已停止/);
  await showPanel(page);
  assert(await page.locator('#playtest-takeover').isDisabled());
  assert.equal(await page.locator('#playtest-path option').count(), 2);
  record('stopped-run-cannot-create-a-branch');

  const previewNavigations = [];
  const onPreviewNavigation = request => {
    if (request.isNavigationRequest() && /^\/preview(?:-playtest)?\.html$/.test(new URL(request.url()).pathname)) previewNavigations.push(request.url());
  };
  page.on('request', onPreviewNavigation);
  await pauseArchiveOperation(page, 'asset');
  await page.locator('#playtest-seek').click();
  await waitForArchiveOperation(page);
  await page.locator('#playtest-cancel').click();
  await releaseArchiveOperation(page);
  await status(page, /定位已取消，请重新定位/);
  assert(await page.locator('#playtest-resume').isDisabled());
  page.off('request', onPreviewNavigation);
  assert.deepEqual(previewNavigations, []);
  record('cancelled-archive-seek-does-not-start-preview');

  await page.locator('#playtest-project').click();
  await status(page, /已打开归档中的项目副本/);
  const pathsBeforeRecording = await page.locator('#playtest-path option').allTextContents();
  await pauseArchiveOperation(page, 'put-asset');
  await page.locator('#playtest-record').click();
  await waitForArchiveOperation(page);
  await page.locator('#playtest-close').click();
  assert(await page.locator('#playtest-dialog').isVisible());
  await page.keyboard.press('ArrowRight');
  await releaseArchiveOperation(page);
  await page.locator('#playtest-dialog').waitFor({ state: 'hidden' });
  await showPanel(page);
  await status(page, /操作已取消/);
  assert.deepEqual(await page.locator('#playtest-path option').allTextContents(), pathsBeforeRecording);
  record('closing-record-preparation-preserves-open-archive');

  await page.evaluate(() => { globalThis.rejectPlaytestRecord = true; });
  await page.locator('#playtest-record').click();
  await status(page, /rolling-capture-unavailable/, 90_000);
  await page.evaluate(() => { globalThis.rejectPlaytestRecord = false; });
  assert.deepEqual(await page.locator('#playtest-path option').allTextContents(), pathsBeforeRecording);
  record('rejected-record-command-preserves-open-archive');

  await page.evaluate(() => { globalThis.rejectPlaytestAssets = true; });
  await page.locator('#playtest-record').click();
  await status(page, /Injected asset write failure/, 90_000);
  await page.evaluate(() => { globalThis.rejectPlaytestAssets = false; });
  const preservedStep = target.step + 1;
  await page.locator('#playtest-step').fill(String(preservedStep));
  await page.locator('#playtest-read').click();
  await page.waitForFunction(step => JSON.parse(document.querySelector('#playtest-evidence').textContent)?.step === step, preservedStep);
  record('failed-recording-stage-preserves-open-archive');

  async function compare(project) {
    await page.locator('#playtest-close').click();
    const oldProject = await page.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
    await page.locator('#import').setInputFiles({ name: 'candidate.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(project)) });
    await page.waitForFunction(id => globalThis.godotPlayground.get_project_context().result.projectId !== id, oldProject);
    await page.waitForFunction(() => globalThis.godotPlayground.get_project_context().result.capabilities.play === 'available');
    await page.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().engine?.state === 'running'
      && !document.querySelector('#run').disabled);
    await showPanel(page);
    await page.locator('#playtest-path').selectOption('original');
    await page.locator('#playtest-candidate-mode').selectOption('repair');
    await page.locator('#playtest-checks').fill(JSON.stringify(jumpChecks));
    await page.locator('#playtest-preserve-through').fill(String(secondJump.step - 1));
    await page.locator('#playtest-compare').click();
    await page.waitForFunction(() => !document.querySelector('#playtest-compare').disabled, null, { timeout: 90_000 });
  }
  assert.match(project.files['/src/App.tsx'], /from '@godot-js\/react\/game'/);
  assert(!project.files['/src/Playtest.ts']);
  assert.match(project.files['/README.md'], /repair[\s\S]*\/store\/jumps/);
  assert(project.files['/src/App.tsx'].includes('allowDoubleJump = false'));
  project.files['/src/App.tsx'] = project.files['/src/App.tsx'].replace('allowDoubleJump = false', 'allowDoubleJump = true');
  await compare(project);
  await status(page, /候选验证通过/, 90_000);
  const result = JSON.parse(await page.locator('#playtest-evidence').textContent());
  assert.equal(result.firstDifference, secondJump.step);
  assert.equal(result.candidateAssertions.reachedTarget, true);
  assert.deepEqual(result.assertionValues, { step: result.through, original: false, candidate: true });
  assert.equal(result.mode, 'repair');
  assert.deepEqual(result.plan.checks, jumpChecks);
  assert.deepEqual(result.checks.original.mismatched, [0]);
  assert.deepEqual(result.checks.candidate.mismatched, []);
  assert(result.firstDifferenceDetail.path.startsWith('/'));
  assert.notDeepEqual(result.firstDifferenceDetail.before, result.firstDifferenceDetail.after);
  assert.equal(result.source.sha256, result.sourceTimelineSha256);
  const compared = await readPlaytestArchive(await download(page, 'candidate.godotrecord'));
  const candidateNotes = compared.archive.observations('original').filter(note => note.kind.startsWith('candidate-'));
  assert.equal(candidateNotes.length, 1);
  assert.equal(candidateNotes[0].kind, 'candidate-result');
  assert.equal(candidateNotes[0].data.passed, true);
  assert(candidateNotes[0].data.firstDifferenceFields.includes('store'));
  assert.notEqual(candidateNotes[0].data.run.runConfigurationHash, compared.archive.header.recordingRun.runConfigurationHash);
  compared.close();
  record('candidate-verified-and-saved', { firstDifference: result.firstDifference, passed: result.passed });

  const candidateSource = path.join(out, 'corrected-project.json');
  await writeFile(candidateSource, JSON.stringify(project));
  const cliRepair = spawnSync(process.execPath, [new URL('../../../scripts/playtest-archive.mjs', import.meta.url).pathname,
    'verify', firstArchive, '--candidate', candidateSource, '--site', site, '--assertion', 'reachedTarget',
    '--preserve-through', String(secondJump.step - 1), '--candidate-mode', 'repair', '--checks', JSON.stringify(jumpChecks)], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(cliRepair.status, 0, String(cliRepair.error ?? cliRepair.stderr));
  const cliResult = JSON.parse(cliRepair.stdout);
  assert.deepEqual(cliResult.plan.checks, result.plan.checks);
  assert.deepEqual(cliResult.candidate.comparison.checks, result.checks);
  assert.deepEqual(cliResult.candidate.comparison.assertionValues, result.assertionValues);
  assert.deepEqual(cliResult.candidate.comparison.firstDifferenceDetail, result.firstDifferenceDetail);
  assert.equal(cliResult.source.sha256, result.source.sha256);
  record('candidate-cli-repair-agrees-with-playground');

  // Three taps per flight: take off, double jump, then try a third jump before landing.
  {
    const tap = steps => ({ steps, input: [true, false].map(pressed => ({ action: 'jump', pressed })) });
    const flight = holdLeft => {
      const takeoff = tap(10);
      takeoff.input.push({ action: 'left', pressed: holdLeft });
      return [takeoff, tap(10), tap(60)];
    };
    const input = path.join(out, 'two-flights.json');
    const file = path.join(out, 'two-flights.godotrecord');
    await writeFile(input, JSON.stringify({ steps: [...flight(true), ...flight(false)] }));
    const capture = await recordPlaytest(candidateSource, { site, input, out: file });
    assert.equal(capture.ok, true);
    const { archive, close } = await readPlaytestArchive(file, { stateOnly: true });
    try {
      const frames = [...archive.frames('original', 1, 80), ...archive.frames('original', 81, 160)];
      assert(frames.every(f => f.native.player.x >= 8), 'the player must stay visible at the left wall');
      assert.deepEqual(frames.filter(f => f.input.length).map(f => f.store.jumps), [1, 2, 2, 3, 4, 4]);
      assert.equal(frames.at(-1).store.score, 6);
    } finally { close(); }
    record('candidate-double-jump-resets-on-landing');
  }

  const archiveContext = () => page.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result);
  const saveCandidate = page.locator('#playtest-save-candidate');
  assert(await saveCandidate.isEnabled());
  await page.locator('#playtest-checks').fill('[]');
  assert(await saveCandidate.isDisabled());
  await page.locator('#playtest-checks').fill(JSON.stringify(jumpChecks));
  assert(await saveCandidate.isDisabled());
  await page.evaluate(() => { globalThis.digestScans = 0; });
  await page.locator('#playtest-compare').click();
  await page.waitForFunction(() => !document.querySelector('#playtest-save-candidate').disabled, null, {timeout: 90_000});
  const refreshed = JSON.parse(await page.locator('#playtest-evidence').textContent());
  assert.notEqual(refreshed.runId, result.runId);
  record('editing-checks-requires-fresh-verification');
  await saveCandidate.click();
  await status(page, /已保存候选归档/, 90_000);
  const scans = await page.evaluate(() => globalThis.digestScans);
  assert.equal(scans, 2, 'scan once per archive revision, including the candidate-result write');
  record('adoption-reuses-verified-timeline-digest', { scans });
  const saved = await archiveContext();
  assert.notEqual(saved.archiveId, result.source.archiveId);
  assert.equal(saved.build.buildKey, result.buildKey);
  assert.equal(saved.build.artifactId, result.artifactId);
  const savedCandidate = await readPlaytestArchive(await download(page, 'saved-candidate.godotrecord'));
  try {
    const note = savedCandidate.archive.observations('original')[0];
    assert.equal(note.kind, 'saved-candidate');
    assert.deepEqual(note.data.source, result.source);
    assert.equal(note.data.runId, refreshed.runId);
    assert.equal(note.data.plan.planSha256, result.plan.planSha256);
    assert.deepEqual(note.data.plan.checks, jumpChecks);
  } finally { savedCandidate.close(); }
  await page.locator('#playtest-open-source').click();
  await status(page, /已打开本次验证的原归档/);
  const sourceContext = await archiveContext();
  assert.equal(sourceContext.archiveId, result.source.archiveId);
  assert.equal(sourceContext.build.buildKey, result.source.buildKey);
  await page.locator('#playtest-open-version').click();
  await status(page, /正在试玩归档中的固定构建/, 90_000);
  await page.locator('#playtest-dialog').waitFor({ state: 'hidden' });
  await canvas(page).waitFor({ state: 'visible' });
  await showPanel(page);
  await page.locator('#playtest-step').fill(String(originalPath.through));
  await page.locator('#playtest-seek').click();
  await status(page, /原记录已核验到末尾/, 90_000);
  record('saved-candidate-links-to-the-verified-source-archive');

  await page.waitForFunction(() => !document.querySelector('#playtest-compare').disabled);
  await page.locator('#playtest-close').click();
  await pauseArchiveOperation(page, 'observe');
  const candidateSourcePosition = { archiveId: sourceContext.archiveId, timeline: 'original' };
  await page.evaluate(input => {
    globalThis.savingCandidate = globalThis.godotPlayground.verify_playtest_candidate(input);
  }, { ...candidateSourcePosition, assertion: 'reachedTarget', preserveThrough: secondJump.step - 1, mode: 'repair', checks: jumpChecks });
  await page.waitForFunction(() => Boolean(globalThis.releasePlaytestOperation), null, { timeout: 90_000 });
  const revision = await page.evaluate(() => globalThis.godotPlayground.get_project_context().result.editorRevision);
  const appFile = page.locator('button.file[data-path="/src/App.tsx"]');
  if (!(await appFile.isVisible())) await page.locator('button.folder[data-path="/src"]').click();
  await appFile.click();
  await page.locator('#source .monaco-editor').click({ position: { x: 180, y: 80 } });
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.insertText('\n// Edited while saving the candidate evidence.');
  await page.waitForFunction(previous => globalThis.godotPlayground.get_project_context().result.editorRevision > previous, revision);
  await releaseArchiveOperation(page);
  const completed = await page.evaluate(() => globalThis.savingCandidate);
  assert.equal(completed.result?.outcome, 'verified', JSON.stringify(completed));
  assert.equal(completed.result.evidenceSaveError, undefined);
  const savedEvidence = await page.evaluate(({ archiveId, timeline, step }) => globalThis.godotPlayground.read_playtest_store_plan({
    archiveId, tasks: [{ op: 'evidence', at: { timeline, step } }],
  }), { ...candidateSourcePosition, step: completed.result.through });
  const observation = savedEvidence.result.results[0].observations.find(note => note.kind === 'candidate-result' && note.data.runId === completed.result.runId);
  assert.deepEqual(observation?.data, Object.fromEntries(Object.entries(completed.result).filter(([, value]) => value !== undefined)));
  const staleCandidate = await page.evaluate(input => globalThis.godotPlayground.adopt_playtest_candidate(input),
    { archiveId: candidateSourcePosition.archiveId, artifactId: completed.result.artifactId, runId: completed.result.runId });
  assert.equal(staleCandidate.error?.code, 'not_ready', JSON.stringify(staleCandidate));
  record('candidate-receipt-agrees-with-saved-evidence-after-editor-change');
  await showPanel(page);

  const initialRegression = structuredClone(project);
  const starter = initialRegression.files['/src/App.tsx'];
  assert(starter.includes('score: 0') && starter.includes('let jump = false;'));
  initialRegression.files['/src/App.tsx'] = starter
    .replace('score: 0', 'score: 1').replace('let jump = false;', 'if (step === 1) score--;\n      let jump = false;');
  await compare(initialRegression);
  await status(page, /候选验证未通过/, 90_000);
  const initialResult = JSON.parse(await page.locator('#playtest-evidence').textContent());
  assert.equal(initialResult.firstDifference, 0);
  assert.equal(initialResult.failure, 'preserved-prefix-changed');
  assert.deepEqual(initialResult.firstDifferenceDetail, {
    path: '/store/score', beforeFound: true, afterFound: true, before: 0, after: 1,
  });
  assert(await page.locator('#playtest-save-candidate').isDisabled());
  record('candidate-rejects-baseline-regression-that-disappears-after-first-step');

  // A checkpoint can regress after the comparison prefix and recover before the terminal frame.
  const checkpointStep = originalFrames.find(frame => frame.assertions.checkpoint)?.step;
  assert(checkpointStep);
  const regressionStep = Math.max(checkpointStep, secondJump.step);
  // Temporarily falsify only the assertion, leaving the candidate's physics and Store unchanged.
  const checkpointAssertion = 'state => state.entered > 0';
  assert(starter.includes(checkpointAssertion) && starter.includes('return renderGame(Score,'));
  project.files['/src/App.tsx'] = starter
    .replace('return renderGame(Score,', 'let observedStep = 0;\n  return renderGame(Score,')
    .replace('let jump = false;', 'observedStep = step;\n      let jump = false;')
    .replace(checkpointAssertion, checkpointAssertion + ' && observedStep !== ' + regressionStep);
  await compare(project);
  await status(page, /候选验证未通过/, 90_000);
  const regression = JSON.parse(await page.locator('#playtest-evidence').textContent());
  assert.equal(regression.candidateAssertions.checkpoint, true);
  assert.deepEqual(regression.firstAssertionMismatch, {
    step: regressionStep, names: ['checkpoint'], values: { checkpoint: { expected: true, actual: false } },
  });
  record('candidate-rejects-intermediate-checkpoint-regression', { regressionStep });

  const missingEngine = path.join(out, 'missing-engine.godotrecord');
  await cp(firstArchive, missingEngine);
  const damaged = new DatabaseSync(missingEngine);
  damaged.prepare('DELETE FROM assets WHERE path=?').run('engine/game.wasm');
  damaged.close();
  await assert.rejects(readPlaytestArchive(missingEngine), { code: 'missing_asset' });
  const readState = (operation, ...args) => {
    const result = spawnSync(process.execPath, [new URL('../../../scripts/playtest-archive.mjs', import.meta.url).pathname,
      'frame', operation, missingEngine, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(readState('query', '--step', String(target.step)).value, target.store);
  assert.deepEqual(readState('diff', '--from', '0', '--to', String(target.step), '--field', '/jumps').changes,
    [{ path: '/jumps', kind: 'changed', before: 0, after: target.store.jumps }]);
  const receipt = readState('evidence', '--step', String(target.step));
  assert.equal(receipt.ownerPath, 'original');
  assert.deepEqual(receipt.frame.store, target.store);
  const from = { timeline: 'original', step: 0 };
  const to = { timeline: 'original', step: target.step };
  const plan = [
    { op: 'query', at: to, field: '/jumps' },
    { op: 'query', at: { ...to, timeline: 'missing-timeline' } },
    { op: 'diff', from, to, field: '/jumps' },
  ];
  const planFile = path.join(out, 'store-plan.json');
  await writeFile(planFile, JSON.stringify(plan));
  const cliPlan = readState('plan', '--plan-file', planFile);
  assert.equal(cliPlan.results[0].value, target.store.jumps);
  assert.equal(cliPlan.results[1].error.code, 'read_failed');
  assert.deepEqual(cliPlan.results[2].changes, [{ path: '/jumps', kind: 'changed', before: 0, after: target.store.jumps }]);
  await page.locator('#playtest-file').setInputFiles(missingEngine);
  await page.locator('#playtest-open').click();
  await status(page, /归档已打开/);
  await page.locator('#playtest-step').fill(String(target.step));
  await page.locator('#playtest-read').click();
  await status(page, /正在查看第.*步的记录/);
  const browserReceipt = JSON.parse(await page.locator('#playtest-evidence').textContent());
  assert.equal(browserReceipt.ownerPath, receipt.ownerPath);
  assert.deepEqual(browserReceipt.store, receipt.frame.store);
  assert.deepEqual(browserReceipt.observations, receipt.observations);
  const browserPlan = await page.evaluate(tasks => {
    const api = globalThis.godotPlayground;
    const { archiveId } = api.get_playtest_archive().result;
    return api.read_playtest_store_plan({ archiveId, tasks });
  }, plan);
  assert.equal(browserPlan.ok, true);
  assert.deepEqual(browserPlan.result.results, cliPlan.results);
  record('matches-browser-and-cli-store-plans-with-missing-engine-asset');
  await page.locator('#playtest-seek').click();
  await status(page, /Missing required playtest asset engine\/game\.wasm/);
  record('opens-state-and-rejects-execution-with-missing-engine-asset');

  const corruptFrame = path.join(out, 'invalid-frame.godotrecord');
  await cp(firstArchive, corruptFrame);
  const corruptDb = new DatabaseSync(corruptFrame);
  const corruptStep = target.step + 1;
  corruptDb.prepare("UPDATE frames SET json='{}' WHERE path='original' AND step=?").run(corruptStep);
  corruptDb.close();
  await page.locator('#playtest-file').setInputFiles(corruptFrame);
  await page.locator('#playtest-open').click();
  await status(page, /归档已打开/);
  assert.equal(await page.locator('#playtest-step').getAttribute('max'), String(originalPath.through));
  await page.locator('#playtest-step').fill(String(corruptStep));
  await page.locator('#playtest-read').click();
  await status(page, new RegExp('Invalid playtest frame at original:' + corruptStep));
  await page.locator('#playtest-step').fill(String(target.step));
  await page.locator('#playtest-read').click();
  await status(page, /正在查看第.*步的记录/);
  assert.deepEqual(JSON.parse(await page.locator('#playtest-evidence').textContent()).store, target.store);
  await page.locator('#playtest-seek').click();
  await status(page, new RegExp('已核验并停在第 ' + target.step + ' 步'), 85_000);
  const verifyPrefix = spawnSync(process.execPath, [new URL('../../../scripts/playtest-archive.mjs', import.meta.url).pathname,
    'verify', corruptFrame, '--step', String(target.step)], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(verifyPrefix.status, 0, String(verifyPrefix.error ?? verifyPrefix.stderr));
  assert.equal(JSON.parse(verifyPrefix.stdout).through, target.step);
  record('opens-and-runs-safe-prefix-before-invalid-frame', { corruptStep });

  const divergentArchive = path.join(out, 'divergence-before-invalid-suffix.godotrecord');
  await cp(firstArchive, divergentArchive);
  assert(originalPath.through > 32, 'The corrupt frame must be outside the first replay window');
  const divergentDb = new DatabaseSync(divergentArchive);
  try {
    const first = originalFrames[0];
    divergentDb.prepare("UPDATE frames SET store_kind='full',store_json=? WHERE path='original' AND step=?")
      .run(JSON.stringify({ ...first.store, reviewDifference: true }), first.step);
    divergentDb.prepare("UPDATE frames SET json='{}' WHERE path='original' AND step=?").run(originalPath.through);
  } finally { divergentDb.close(); }
  const diverged = await verifyPlaytestArchive(divergentArchive, { browser });
  assert.equal(diverged.ok, false);
  assert.equal(diverged.through, originalPath.through);
  assert.equal(diverged.original.event.reason, 'diverged');
  assert.equal(diverged.original.event.step, 1);
  assert.deepEqual(diverged.original.event.differences, ['store']);
  assert.equal(diverged.source.digestThrough, 1);
  record('replay-keeps-first-divergence-before-invalid-suffix');

  const longArchive = path.join(out, 'large-source.godotrecord');
  await cp(firstArchive, longArchive);
  const database = new DatabaseSync(longArchive);
  const extended = PlaytestArchive.open({
    exec(sql, ...parameters) { if (parameters.length) database.prepare(sql).run(...parameters); else database.exec(sql); },
    one(sql, ...parameters) { return database.prepare(sql).get(...parameters); },
    all(sql, ...parameters) { return database.prepare(sql).all(...parameters); },
  });
  database.exec("UPDATE paths SET state='recording' WHERE id='original'");
  const last = originalFrames.at(-1);
  const padding = 'x'.repeat(30_000);
  for (let first = last.step + 1; first <= 1000; first += 32) {
    extended.append('original', Array.from({length: Math.min(32, 1001 - first)}, (_, index) => ({
      ...last, step: first + index, store: { ...last.store, padding },
      // Only the first padded frame changes the Store. Reusing an empty commit list here is invalid.
      storeCommits: first + index === last.step + 1 ? [{ reason: 'padding', timestamp: Date.now() }] : [],
    })));
  }
  extended.finish('original', 'complete');
  database.close();
  await page.locator('#playtest-file').setInputFiles(longArchive);
  await page.locator('#playtest-open').click();
  await status(page, /归档已打开/);
  await page.locator('#playtest-step').fill('1');
  await page.locator('#playtest-seek').click();
  await status(page, /已核验并停在第 1 步/, 85_000);
  record('seeks-prefix-of-large-archive', { through: 1000 });
  await page.evaluate(() => { globalThis.rejectPlaytestEvidence = true; });
  await page.locator('#playtest-seek').click();
  await status(page, /已核验并停在第 1 步(?: · 仅核对帧末)? · 证据未保存/);
  await page.locator('#playtest-takeover').click();
  await status(page, /分支已就绪/);
  record('seek-remains-playable-when-evidence-write-fails');
  record('standalone-archive-only-execution', await verifyIndependentPlaytest(browser, firstArchive));

  const secondTab = await context.newPage();
  await secondTab.goto(url(2));
  await showPanel(secondTab);
  await secondTab.locator('#playtest-recover-list').click();
  await status(secondTab, /Access Handle/);
  await page.close();
  await secondTab.locator('#playtest-recover-list').click();
  await status(secondTab, /请选择本地归档/);
  assert((await secondTab.locator('#playtest-local option').evaluateAll(options => options.map(option => option.value))).includes(originalCopy));
  record('local-archive-retry-after-competing-tab-closes');
  await context.close();

  page = await open();
  const movingProject = await readFile(path.join(site, 'playtest/template.json'), 'utf8').then(JSON.parse);
  assert(movingProject.files['/main.tscn'].includes('freeze = true'));
  movingProject.files['/main.tscn'] = movingProject.files['/main.tscn'].replace('freeze = true', 'freeze = false');
  // Delay the host startup receipt after the shared React binding is ready.
  const startup = 'export async function start(';
  const entry = movingProject.files['/src/start.ts'];
  assert(entry.includes(startup));
  movingProject.files['/src/start.ts'] = entry.replace(startup, 'async function launch(') + `
export async function start(ctx: Parameters<typeof launch>[0]) {
  const close = await launch(ctx);
  if ((globalThis as unknown as { document: { baseURI: string } }).document.baseURI.includes('/preview.html')) {
    await new Promise<void>(resolve => setTimeout(() => resolve(), 575));
  }
  return close;
}
`;
  const previousProject = await page.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
  await page.locator('#import').setInputFiles({ name: 'moving-body.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(movingProject)) });
  await page.waitForFunction(id => globalThis.godotPlayground.get_project_context().result.projectId !== id && !document.querySelector('#run').disabled, previousProject);
  await showPanel(page);
  await page.locator('#playtest-record').click();
  await status(page, /正在录制。/, 90_000);
  await wait(1200);
  await canvas(page).focus();
  await page.keyboard.press('ArrowRight', { delay: 120 });
  await page.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().events.some(event => event.kind === 'frame' && event.frame?.step >= 5));
  await showPanel(page);
  await page.locator('#playtest-finish').click();
  await status(page, /录制结束 · 已写入 [1-9]\d* 步 · complete/);
  await page.locator('#playtest-step').fill('5');
  await page.locator('#playtest-seek').click();
  await status(page, /已核验并停在第 5 步/, 85_000);
  record('moving-body-replays-with-different-react-startup-timing', { verifiedThrough: 5 });
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = String(error.stack ?? error);
  throw error;
} finally {
  await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  await context?.close();
  await browser.close();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
}
