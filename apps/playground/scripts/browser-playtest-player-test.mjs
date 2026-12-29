import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { bundlePlaytestReplay, readPlaytestArchive, verifyPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory, launchBrowser, readPlaytestPlayerSave } from './browser-harness.mjs';
import { siteIdentity } from './site-evidence.mjs';
import { fileHash } from '../../../scripts/test/store-parity-evidence.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const sourceFile = option('--archive');
const suiteResult = option('--suite-result');
const pointer = process.argv.includes('--pointer');
const review = process.argv.includes('--review');
const output = path.resolve(option('--out', '.artifacts/playtest-player'));
const site = path.resolve(option('--site', defaultTestDirectory()));
if (!sourceFile) throw Error('Pass --archive with the native or platform playtest template recording');
await mkdir(output, { recursive: true });

let preview;
const runtimeDirectory = path.join(output, 'bundle', 'preview');
const editor = createStaticServer(site), editorPreview = createStaticServer(site);
const player = createStaticServer(path.join(output, 'bundle', 'player'));
const servePreview = createStaticServer(runtimeDirectory);
const origin = server => 'http://127.0.0.1:' + server.address().port;
const serveEditor = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (request, response) => {
  if (request.url !== '/preview-config.json') return serveEditor(request, response);
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(editorPreview) }));
});
const servers = [editor, editorPreview, player, servePreview];
await Promise.all(servers.map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
let browser;
try {
  const sourceSha256 = await fileHash(sourceFile);
  const { payloads, ...release } = await siteIdentity(site);
  const { archive, close } = await readPlaytestArchive(sourceFile, { stateOnly: true });
  const build = archive.header;
  try {
    preview = await bundlePlaytestReplay(archive, { out: path.join(output, 'bundle'), previewBase: origin(servePreview),
      includeRuntime: true, playerCapture: true });
  } finally { close(); }

  browser = await launchBrowser({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  if (review && build.contract.checkpointVersion === 1) {
    // The read-only player can use the actual preview release as well as fall back to Store-only mode.
    const reader = await browser.newPage();
    await reader.goto(origin(player));
    await reader.locator('#archive-open').click();
    await reader.locator('#archive-file').setInputFiles(sourceFile);
    await reader.locator('#archive-import').click();
    const status = reader.locator('#archive-status');
    await reader.waitForFunction(() => document.querySelector('#archive-status').matches('[data-error]')
      || !document.querySelector('#archive-detail').hidden, undefined, { timeout: 90000 });
    assert.equal(await reader.locator('#archive-detail').isVisible(), true, await status.textContent());
    const first = JSON.parse(await reader.locator('#archive-state').textContent());
    await reader.locator('#archive-preview').click();
    await reader.waitForFunction(() => !document.querySelector('#archive-controls').disabled
      && /原画面|失败/.test(document.querySelector('#archive-status').textContent), undefined, { timeout: 90000 });
    assert.match(await status.textContent(), /正在只读浏览原画面/);
    assert.equal(await reader.locator('#viewport').evaluate(el => el.inert), true);
    await reader.frameLocator('#viewport iframe').locator('canvas').waitFor();
    if (!await reader.locator('#archive-previous').isDisabled()) {
      await reader.locator('#archive-previous').click();
      await reader.waitForFunction(id => JSON.parse(document.querySelector('#archive-state').textContent).frameId !== id, first.frameId);
      assert.match(await status.textContent(), /正在只读浏览原画面/);
    }
    await reader.locator('#archive-exit').click();
    await reader.close();
    assert.equal(await fileHash(sourceFile), sourceSha256);
  }
  const context = await browser.newContext({ acceptDownloads: true, ...(pointer && { hasTouch: true }) });
  const page = await context.newPage();
  page.on('pageerror', error => console.error(error));
  // Under load the first durable append may take longer than a fixed sleep.
  // Observe the archive worker receipt without changing its delivery or contents.
  if (review && !pointer) await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    globalThis.committedPlayerStep = 0;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message?.op === 'append') {
        const onReceipt = ({ data }) => {
          if (data?.id !== message.id || data.progress) return;
          this.removeEventListener('message', onReceipt);
          if (!data.error && Number.isSafeInteger(data.value?.through))
            globalThis.committedPlayerStep = Math.max(globalThis.committedPlayerStep, data.value.through);
        };
        this.addEventListener('message', onReceipt);
      }
      return post.call(this, message, ...rest);
    };
  });
  let releaseArchive;
  const archiveWorker = new Promise(resolve => { releaseArchive = resolve; });
  await page.route('**/playtest-archive.worker.js', async route => {
    await archiveWorker;
    await route.continue();
  }, { times: 1 });
  await page.goto(origin(player));
  await page.locator('#player-mode').selectOption('all');
  await page.locator('#start-capture').click();
  try {
    await page.locator('#viewport:not([inert]) iframe').waitFor({ timeout: 60_000 });
    assert.equal(await page.locator('#player-feedback').isVisible(), false);
  } finally { releaseArchive(); }
  const status = page.locator('#status');
  await page.waitForFunction(() => document.getElementById('status').dataset.state === 'playing'
    || document.getElementById('status').textContent.includes('无法开始'), undefined, { timeout: 90_000 });
  assert.equal(await status.getAttribute('data-state'), 'playing', await status.textContent());
  const second = await context.newPage();
  await second.goto(origin(player));
  await second.locator('#player-mode').selectOption('all');
  await second.locator('#start-capture').click();
  await second.waitForFunction(() => document.getElementById('status').dataset.state === 'playing-unrecorded',
    undefined, { timeout: 60_000 });
  assert.equal(await second.locator('#viewport').evaluate(viewport => viewport.inert), false);
  assert.equal(await second.locator('#player-feedback').isVisible(), false);
  const secondCanvas = second.frameLocator('#viewport iframe').locator('canvas').first();
  await secondCanvas.click();
  await second.keyboard.press('Space');
  if (!pointer) await second.close();
  await page.bringToFront();

  const canvas = page.frameLocator('#viewport iframe').locator('canvas').first();
  if (pointer) {
    const waitForSavedSlot = async slot => {
      const deadline = Date.now() + 10_000;
      let saved;
      do {
        saved = await readPlaytestPlayerSave(page, build.artifactId);
        if (saved?.slot === slot) return;
        await page.waitForTimeout(50);
      } while (Date.now() < deadline);
      assert.deepEqual(saved, { slot });
    };
    const box = await canvas.boundingBox();
    assert(box);
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width / 4, y);
    await page.mouse.down();
    await page.waitForTimeout(120);
    await page.mouse.move(box.x + box.width * 0.75, y, { steps: 5 });
    await page.mouse.up();
    await waitForSavedSlot(1);
    await page.touchscreen.tap(box.x + box.width / 4, y);
    await waitForSavedSlot(3);
    // A different tab saves newer progress. This recording must still export and replay.
    await second.evaluate(id => new Promise((resolve, reject) => {
      const request = indexedDB.open('godotai.playtest.player-saves', 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('latest', 'readwrite');
        tx.objectStore('latest').put({ slot: 23 }, 'godotai.playtest.save/1:' + id);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
        db.close();
      };
    }), build.artifactId);
    await second.close();
    await page.mouse.click(box.x + box.width * .75, y);
    await page.locator('#player-save-warning').waitFor();
    await waitForSavedSlot(23);
  } else {
    await canvas.click();
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowRight');
    if (review) await page.waitForFunction(() => globalThis.committedPlayerStep >= 2, undefined, { timeout: 30_000 });
    else await page.waitForTimeout(500);
  }
  let chosen;
  if (review) {
    if (pointer) await page.waitForTimeout(250);
    await page.locator('#player-finish').click();
    await page.waitForFunction(() => document.querySelector('#player-position').dataset.renderSerial
      || document.querySelector('#status').textContent.includes('不可用'), undefined, { timeout: 90_000 });
    const last = await page.locator('#player-position').evaluate(el => Number(el.dataset.step));
    assert(last > 1, await status.textContent());
    await page.locator('#player-previous').click();
    await page.waitForFunction(step => Number(document.querySelector('#player-position').dataset.step) === step, last - 1);
    chosen = await page.locator('#player-position').evaluate(el => ({ ...el.dataset }));
    assert(chosen.frameId && Number(chosen.renderSerial) > 0 && Number(chosen.geometryEpoch) >= 0);
    assert.equal(await page.locator('#viewport').evaluate(viewport => viewport.inert), true);
  }
  const note = '固定构建试玩反馈';
  let previewRequests = 0;
  await page.route(origin(servePreview) + '/**', route => {
    previewRequests++;
    return route.abort('internetdisconnected');
  });
  await page.locator('#player-message').fill(note);
  await page.locator('#player-submit').click();
  await page.waitForFunction(() => document.getElementById('status').dataset.state === 'exported'
    || document.getElementById('status').textContent.includes('无法导出'), undefined, { timeout: 90_000 });
  assert.equal(await status.getAttribute('data-state'), 'exported', await status.textContent());
  const download = page.waitForEvent('download');
  await page.locator('#player-download').click();
  const file = path.join(output, 'player-feedback.godotrecord');
  await (await download).saveAs(file);
  assert.equal(previewRequests, 0, 'Portable feedback uses the runtime already collected by the player');
  let interactions;
  if (pointer) {
    const { archive, close } = await readPlaytestArchive(file, { stateOnly: true });
    try {
      const { first, last } = archive.header.clip;
      assert.equal(archive.frameTarget('original', last).frame.storage?.slot, 4, 'Feedback keeps this session’s progress after a local save conflict');
      interactions = [];
      for (let step = Math.max(first, 1); step <= last; step += 32) {
        const effects = archive.frames('original', step, Math.min(step + 31, last)).flatMap(frame => frame.effects);
        interactions.push(...effects.filter(effect => effect.name === 'playtest-pointer').map(effect => effect.value));
      }
      for (const [device, phase] of [['mouse', 'down'], ['mouse', 'move'], ['mouse', 'up'], ['touch', 'down'], ['touch', 'up']])
        assert(interactions.some(event => event.device === device && event.phase === phase), JSON.stringify(interactions));
    } finally { close(); }

    // Start the unrecorded session after export so startup time cannot trim earlier input from the clip.
    await page.unroute(origin(servePreview) + '/**');
    await page.addInitScript(() => {
      const post = MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage = function (message, ...rest) {
        if (message?.type === 'project-command' && message.data?.command === 'seed-storage')
          globalThis.seededStorage = message.data.storage;
        return post.call(this, message, ...rest);
      };
    });
    await page.reload();
    await page.locator('#player-mode').selectOption('off');
    await page.locator('#start-capture').click();
    await page.locator('#status[data-state="playing-unrecorded"]').waitFor({ timeout: 60_000 });
    assert.deepEqual(await canvas.evaluate(() => globalThis.seededStorage), { slot: 23 });
    assert.equal(await page.locator('#player-feedback').isVisible(), false);
    await canvas.click();
    assert.deepEqual(await readPlaytestPlayerSave(page, build.artifactId), { slot: 23 });
  }
  await page.close();

  const verification = await verifyPlaytestArchive(file, { browser });
  assert.equal(verification.ok, true, JSON.stringify(verification));
  assert.equal(verification.source.buildKey, build.buildKey);
  assert.equal(verification.source.artifactId, build.artifactId);
  assert(verification.through > 0);
  const feedback = verification.source.clip.feedbackTarget;
  assert(feedback.feedbackId);
  if (review) {
    assert.equal(feedback.step, Number(chosen.step));
    assert.equal(feedback.frameId, chosen.frameId);
    assert.equal(verification.source.clip.last, feedback.step);
  }
  const editorPage = await browser.newPage();
  await editorPage.goto(origin(editor));
  await editorPage.waitForFunction(() => !!globalThis.godotPlayground?.open_playtest_feedback_clip);
  const input = editorPage.locator('#feedback-test-input');
  await editorPage.evaluate(() => Object.assign(document.body.appendChild(document.createElement('input')), {
    id: 'feedback-test-input', type: 'file',
  }));
  await input.setInputFiles(file);
  const imported = await input.evaluate(input => globalThis.godotPlayground.open_playtest_feedback_clip({ file: input.files[0] }));
  assert.equal(imported.ok, true, JSON.stringify(imported));
  assert.equal(imported.result.parked?.step, feedback.step, JSON.stringify(imported));
  assert.equal(imported.result.feedback.text, note);
  assert.equal(imported.result.feedback.frameId, feedback.frameId);
  if (review) {
    if (!await editorPage.locator('#playtest-dialog').evaluate(element => element.open))
      await editorPage.locator('#playtest-toggle').click();
    const derive = editorPage.locator('#playtest-derive-clip');
    await derive.click();
    await editorPage.waitForFunction(() => document.querySelector('#playtest-derive-clip').hidden
      && !document.querySelector('#playtest-takeover').disabled, undefined, { timeout: 90_000 })
      .catch(error => editorPage.locator('#playtest-status').textContent().then(text => { throw Error(text, { cause: error }); }));
    const source = await editorPage.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result);
    assert.notEqual(source.archiveId, imported.result.archiveId);
    assert.equal(source.clip, undefined);
    assert.equal(source.paths[0].through, feedback.step);
    assert.equal(await editorPage.locator('#playtest-view-position').getAttribute('data-step'), String(feedback.step));
    await editorPage.locator('#playtest-close').click();
  }
  let candidate;
  if (suiteResult) {
    const suite = JSON.parse(await readFile(suiteResult, 'utf8'));
    const round = suite.rounds[0];
    const evidence = JSON.parse(await readFile(round.report, 'utf8'));
    const accepted = suite.versions.find(version => version.id === round.id);
    const previous = await readPlaytestArchive(round.previous, { stateOnly: true });
    const saved = await readPlaytestArchive(accepted.archive, { stateOnly: true });
    try {
      assert.deepEqual(saved.archive.header.recordingRun, evidence.candidate.run);
      const final = saved.archive.frameTarget('original', accepted.through);
      assert.equal(final.frame.assertions[round.assertion], true);
      for (let step = 1; step <= accepted.through; step += 32) {
        const frames = archive => archive.frames('original', step, Math.min(accepted.through, step + 31))
          .map(frame => frame.input);
        assert.deepEqual(frames(saved.archive), frames(previous.archive));
      }
    } finally {
      previous.close();
      saved.close();
    }
    const oldProject = await editorPage.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
    await editorPage.locator('#import').setInputFiles(round.candidate);
    await editorPage.waitForFunction(id => globalThis.godotPlayground.get_project_context().result.projectId !== id, oldProject);
    await input.setInputFiles(round.previous);
    const verified = await input.evaluate(async (input, comparison) => {
      const api = globalThis.godotPlayground;
      const opened = await api.open_playtest_archive({ file: input.files[0] });
      if (!opened.ok) return opened;
      return api.verify_playtest_candidate({ archiveId: opened.result.archiveId, timeline: 'original', ...comparison });
    }, { assertion: round.assertion, mode: evidence.candidate.comparison.mode, checks: evidence.plan.checks,
      preserveThrough: evidence.candidate.comparison.preserveThrough });
    assert.equal(verified.ok, true, JSON.stringify(verified));
    candidate = verified.result;
    assert.equal(candidate.passed, true, JSON.stringify(candidate));
    assert.equal(candidate.firstDifference, evidence.candidate.comparison.firstDifference);
  }
  assert.equal(await fileHash(sourceFile), sourceSha256, 'Source archive changed during player test');
  await writeFile(path.join(output, 'result.json'), JSON.stringify({
    status:'passed', executed:true, skipped:false, browser:browser.version(), release,
    sourceSha256, derivedSha256:await fileHash(file), operation:'player-capture',
    reopened:true, offlineExport:previewRequests === 0, buildKey: preview.buildKey, artifactId: preview.artifactId,
    through: verification.through, feedback, ...(interactions && { interactions }), ...(candidate && { candidate }) }, null, 2));
} finally {
  await browser?.close();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
}
