import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './browser-harness.mjs';
import { checkPhysicsResume, seekPhysicsFrame } from './playtest-physics-seek.mjs';
import { createStaticServer } from './serve.mjs';
import { assertVisibleLabels, runStoreCase, waitForStarterPreview } from './playtest-acceptance.mjs';
import { recordPlaytest } from '../../../scripts/playtest-run.mjs';
import { readPlaytestArchive, verifyPlaytestArchive } from '../../../scripts/playtest-archive.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', 'apps/playground/dist'));
const output = path.resolve(option('--out', '.artifacts/playtest-store'));
await mkdir(output, { recursive: true });
const bundle = path.join(output, 'bundle');
const original = path.join(output, 'store.godotrecord');
const branched = path.join(output, 'branched.godotrecord');
const cliPath = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
const runCli = (...args) => spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8', timeout: 120_000 });
const servers = [createStaticServer(site), createStaticServer(site), createStaticServer(path.join(bundle, 'player')), createStaticServer(path.join(bundle, 'preview'))];
const [editor, preview, player, mirror] = servers;
const origin = server => 'http://127.0.0.1:' + server.address().port;
const serve = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (request, response) => {
  if (request.url === '/preview-config.json') {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(preview) }));
  } else serve(request, response);
});
await Promise.all(servers.map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
const browser = await launchBrowser({ headless: true, executablePath: '/usr/bin/chromium',
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'] });
const report = { browser: browser.version(), checks: [] };
const errors = [];
const check = (name, details = {}) => { report.checks.push({ name, ...details }); console.log(name, details); };
const anchor = 560;
const text = 'Store 回放，原文 </script><b>保留</b>';
const context = await browser.newContext({ viewport: { width: 1440, height: 940 } });
const page = await context.newPage();
page.on('pageerror', error => errors.push(error.message));
page.setDefaultTimeout(35_000);
await page.addInitScript(() => {
  globalThis.playtestCommands = [];
  const postArchive = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (message, ...transfer) {
    // Only stall the read for painting, after the new preview has passed its preflight.
    if (message?.op && message.op === globalThis.heldArchiveOperation &&
        (message.op !== 'frame-target' || globalThis.playtestCommands.some(({ command }) => command === 'describe'))) {
      globalThis.heldArchiveOperation = undefined;
      globalThis.releaseArchiveOperation = () => postArchive.call(this, message, ...transfer);
      return;
    }
    return postArchive.call(this, message, ...transfer);
  };
  const post = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (message, ...transfer) {
    if (message?.type === 'project-command' && message.data?.channel === 'godotai.playtest/1') {
      const { command, step, frames } = message.data;
      globalThis.playtestCommands.push({ command, step, first: frames?.[0]?.step, last: frames?.at(-1)?.step });
      if (command === 'takeover' && globalThis.dropTakeover) return;
    }
    return post.call(this, message, ...transfer);
  };
});
const press = name => page.locator('#playtest-' + name).click();
const input = name => page.locator('#playtest-' + name);
const canvas = page.locator('#preview iframe').contentFrame().locator('canvas');
const setStep = step => input('step').fill(String(step));
const evidence = async () => JSON.parse(await input('evidence').textContent());
const status = async (value, timeout = 35_000) => page.waitForFunction(value => document.querySelector('#playtest-status').textContent.includes(value), value, { timeout })
  .catch(async error => { throw Error('Expected ' + value + ', got ' + await input('status').textContent() + '\n' + (await page.locator('#logs').textContent()).slice(-4500), { cause: error }); });
const panel = async () => { if (!(await input('dialog').evaluate(dialog => dialog.open))) await press('toggle'); };
const stepAtLeast = step => page.waitForFunction(step => globalThis.__playgroundWorkbench.inspect().events
  .some(event => event.kind === 'frame' && event.frame.step >= step), step, { timeout: step >= 500 ? 90_000 : 35_000 });
const commands = () => page.evaluate(() => globalThis.playtestCommands);
const clearCommands = () => page.evaluate(() => { globalThis.playtestCommands = []; });
const holdArchive = operation => page.evaluate(operation => { globalThis.heldArchiveOperation = operation; }, operation);
const waitForHeldArchive = () => page.waitForFunction(() => typeof globalThis.releaseArchiveOperation === 'function');
const releaseArchive = () => page.evaluate(() => {
  const release = globalThis.releaseArchiveOperation;
  delete globalThis.releaseArchiveOperation;
  release();
});
async function download(target) {
  const event = page.waitForEvent('download');
  await press('export');
  await (await event).saveAs(target);
}
async function note(step, content) {
  await setStep(step);
  await input('feedback').fill(content);
  await press('note');
  await status('已保存该帧反馈');
}
async function importFile(filename) {
  await panel();
  await input('file').setInputFiles(filename);
  await press('open');
  await status('归档已打开', 90_000);
}
try {
  await page.goto(origin(editor) + '/?project=native');
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await panel();
  await press('store-template');
  await status('模板已打开');
  await press('record');
  await status('正在录制。', 90_000);
  await canvas.focus();
  const recordingStartedAt = performance.now();
  await page.keyboard.down('ArrowRight');
  await stepAtLeast(4);
  await page.keyboard.press('Space', { delay: 70 });
  await stepAtLeast(150); // Keep moving past the time it takes to reach the right wall.
  await page.keyboard.up('ArrowRight');
  await stepAtLeast(520);
  await page.keyboard.down('ArrowRight');
  await stepAtLeast(546);
  await page.keyboard.down('ArrowLeft');
  await stepAtLeast(568);
  await page.keyboard.up('ArrowRight');
  await stepAtLeast(583);
  await page.keyboard.up('ArrowLeft');
  await stepAtLeast(617);
  await panel();
  await press('finish');
  await status('录制结束');
  const recordingElapsedMs = Math.round(performance.now() - recordingStartedAt);
  await note(anchor, text);
  await download(original);
  let through, floorContact;
  {
    const { archive, close } = await readPlaytestArchive(original);
    try {
      through = archive.paths()[0].through;
      assert.equal(archive.schemaVersion, 7);
      assert(through >= 617);
      assert.equal(archive.header.contract.checkpointVersion, 1);
      assert.equal(archive.header.contract.checkpointTakeover, true);
      assert.equal(archive.header.contract.stateVersion, 'store-jump-v2');
      const frames = [];
      for (let first = 1; first <= through; first += 32)
        frames.push(...archive.frames('original', first, Math.min(first + 31, through)));
      assert(frames.every(frame => frame.checkpoint));
      assert(frames.every(f => f.native.player.x <= 632), 'the player must stay visible at the right wall');
      assert(frames[149].store.player.grounded);
      const crossing = frames.find(frame => frame.native.player.y < 184);
      assert(crossing, 'a normal jump must cross the goal line');
      assert.equal(frames.find(frame => frame.assertions.reachedTarget)?.step, crossing.step);
      assert.equal(frames.at(-1).assertions.reachedTarget, true);
      assert(frames.some(frame => frame.checkpoint.timers.length));
      assert(frames.some(frame => frame.checkpoint.pending.length));
      assert.deepEqual(frames[anchor - 1].checkpoint.heldOrder, ['right', 'left']);
      floorContact = frames.find(frame => frame.native.body.grounded);
      assert(floorContact?.step > 1, 'the falling body must record native contact with the static floor');
      assert(floorContact.checkpoint.heldOrder.includes('right'));
      assert.deepEqual(floorContact.native.body, { ...floorContact.store.body, floorNormal: { x: 0, y: -1 } });
    } finally { close(); }
  }
  check('真实按键录制和检查点', { through, recordingElapsedMs, archiveBytes: (await stat(original)).size });
  check('默认定位直接恢复接地帧，拖动后从新实例续播下一步', await checkPhysicsResume(page, floorContact.step));
  await panel();
  {
    const db = new DatabaseSync(original, { readOnly: true });
    try {
      const counts = Object.fromEntries(db.prepare('SELECT store_kind,COUNT(*) AS count FROM frames GROUP BY store_kind')
        .all().map(({ store_kind, count }) => [store_kind, count]));
      assert(counts.delta > 0 && counts.full > 0);
      check('浏览器写入全量锚点和增量 Store', counts);
    } finally { db.close(); }
  }

  await setStep(8);
  await clearCommands();
  await holdArchive('frame-target');
  await press('view');
  await waitForHeldArchive();
  await press('cancel');
  await releaseArchive();
  await status('操作已取消');
  assert.equal(await page.locator('#preview iframe').count(), 0);
  assert(!(await commands()).some(command => command.command === 'view-frame'));
  check('启动浏览期间取消后，未发送绘制命令');

  await setStep('0');
  await clearCommands();
  await press('view');
  await status('正在浏览第 0 步');
  const baseline = await evidence();
  assert.equal(await input('view-slider').inputValue(), '0');
  const baselineImage = await canvas.screenshot();
  await input('view-slider').evaluate(slider => {
    for (const step of [8, 20, 4, 32, 96, 15, 50]) {
      slider.value = step;
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await status('正在浏览第 50 步');
  const at50 = await evidence();
  const viewedImage = await canvas.screenshot();
  assert(at50.renderSerial > baseline.renderSerial);
  assert.notDeepEqual(viewedImage, baselineImage);
  assert.deepEqual((await commands()).filter(command => command.command === 'view-frame').map(command => command.step), [0, 50]);
  assert((await commands()).every(({ command }) => ['describe', 'view-frame'].includes(command)));
  assert(await input('view').isDisabled());
  assert.equal(await input('view-position').getAttribute('data-status'), 'paused');
  assert.equal(await input('view-position').getAttribute('data-frame-id'), at50.frameId);
  assert(await input('resume').isEnabled());
  assert(await input('takeover').isEnabled());
  check('原画面浏览复用 Worker，拖动合并，无物理重跑', { baseline, at50 });

  await holdArchive('export-snapshot');
  const viewingExport = page.waitForEvent('download', { timeout: 90_000 });
  await press('export');
  await waitForHeldArchive();
  for (const name of ['step', 'path', 'view-slider']) assert(await input(name).isDisabled());
  await releaseArchive();
  await viewingExport;
  await status('已导出试玩归档');
  assert.equal(await input('step').inputValue(), '50');
  assert.equal((await evidence()).step, 50);
  for (const name of ['step', 'path', 'view-slider']) assert(await input(name).isEnabled());
  await setStep(51);
  await status('正在浏览第 51 步');
  assert.equal((await evidence()).step, 51);
  check('导出时统一锁定步数、时间线和滑条，完成后可继续浏览');

  await holdArchive('frame-target');
  await setStep(52);
  await waitForHeldArchive();
  await setStep(54);
  assert.equal(await input('view-position').getAttribute('data-step'), '51');
  assert.equal(await input('view-position').getAttribute('data-target'), '54');
  for (const name of ['note', 'takeover', 'create-branch']) assert(await input(name).isDisabled());
  assert(await input('resume').isEnabled());
  await releaseArchive();
  await status('正在浏览第 54 步');
  await input('frame-id').fill(at50.frameId);
  assert(await input('note').isDisabled());
  await press('read');
  await status('正在查看第 50 步的记录');
  assert.equal(await input('view-position').getAttribute('data-frame-id'), at50.frameId);
  assert(await input('note').isEnabled());
  check('归档读帧受阻时锁定反馈和接管，按帧 ID 读取后须重绘同一帧');

  await input('view-rate').selectOption('0.25');
  await press('view-play');
  await page.waitForFunction(() => Number(document.querySelector('#playtest-view-position').dataset.step) > 50);
  assert(await input('takeover').isDisabled());
  await press('view-play');
  await page.waitForFunction(() => document.querySelector('#playtest-view-position').dataset.status === 'paused');
  const pausedAt = (await evidence()).step;
  assert(await input('takeover').isEnabled());
  await page.evaluate(() => {
    for (const action of ['previous', 'next', 'next']) document.querySelector('#playtest-view-' + action).click();
  });
  await status('正在浏览第 ' + (pausedAt + 1) + ' 步');
  assert.equal((await evidence()).step, pausedAt + 1);
  await input('view-rate').selectOption('1');
  await press('view-stop');
  await status('正在浏览第 0 步');
  assert.equal((await evidence()).frameId, baseline.frameId);
  check('慢放期间接管锁定，暂停确认后连续步进，停止回到初始帧', { pausedAt });

  await setStep(anchor);
  await clearCommands();
  await press('restore');
  await status('已恢复第 ' + anchor);
  const restored = await evidence();
  assert.equal(restored.restoredFrom, anchor);
  assert(restored.renderSerial > 0);
  assert((await commands()).some(command => command.command === 'restore-checkpoint'));
  assert((await commands()).every(({ command }) => !['seek', 'source'].includes(command)));
  await press('replay-open');
  await status('回放页面已准备好');
  await press('replay-attach');
  const manifest = JSON.parse(await readFile(path.join(site, 'manifest.json'), 'utf8'));
  if (manifest.runtimeProfile === 'engine-2d-v1') {
    assert.equal(manifest.runtime.abi.gameProbe, undefined);
    await status('无法读取停帧画面 · unsupported');
    assert(await input('replay-download').isVisible());
    assert.match(await input('replay-download').getAttribute('href'), /^blob:/);
    check('2D 无截图接口时仍保留回放下载');
  } else {
    assert.equal(manifest.runtime.abi.gameProbe, 1);
    await status('已附带当前恢复步的画面');
    await input('replay-preview').locator('summary').click();
    const caption = page.frameLocator('#playtest-replay-preview-frame').locator('#screen-caption');
    await caption.waitFor({ state: 'visible' });
    assert.match(await caption.textContent(), new RegExp('^第 ' + anchor + ' 步停驻后采集'));
    await input('replay-preview').locator('summary').click();
    check('直接恢复的附图使用停驻描述');
  }
  await clearCommands();
  await press('resume');
  await status('已核验第 ' + (anchor + 1) + '–' + through);
  const windows = (await commands()).filter(command => command.command === 'source');
  assert.equal(windows[0].first, anchor + 1);
  assert.equal(windows.at(-1).last, through);
  assert(windows.length >= 3);
  await panel();
  await clearCommands();
  await press('compare');
  await page.waitForFunction(() => globalThis.playtestCommands.some(command => command.command === 'source')
    || !document.querySelector('#playtest-compare').disabled);
  const firstSource = (await commands()).find(command => command.command === 'source');
  assert.equal(firstSource?.first, 1, await input('status').textContent());
  await press('cancel');
  await status('候选证据不足 · cancelled');
  check('冷恢复直接绘制，续跑只读取后缀，候选仍要求从头核验', { windows });

  await setStep(anchor);
  await press('view');
  await status('正在浏览第 ' + anchor + ' 步');
  await clearCommands();
  await press('takeover');
  await status('分支已就绪');
  const viewedTakeover = (await commands()).map(message => message.command);
  assert(viewedTakeover.includes('restore-checkpoint'));
  assert(viewedTakeover.indexOf('restore-checkpoint') < viewedTakeover.indexOf('takeover'));
  check('从已绘制的只读帧接管前先恢复可执行现场', { anchor });
  await canvas.focus();
  await page.keyboard.down('ArrowLeft');
  await page.waitForFunction(cut => {
    const events = globalThis.__playgroundWorkbench.inspect().events;
    const start = events.findIndex(event => event.kind === 'started-branch' && event.step === cut);
    return start >= 0 && events.slice(start + 1).some(event => event.kind === 'frame'
      && event.frame.step >= cut + 24 && event.frame.store.player.vx < 0);
  }, anchor);
  await page.keyboard.up('ArrowLeft');
  await panel();
  await press('finish');
  await status('录制结束');
  const branch = await input('path').inputValue();
  assert.match(branch, /^branch-/);
  await note(anchor, '较早的分支反馈');
  await note(anchor, text);
  await download(branched);
  {
    const db = new DatabaseSync(branched, { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT store_kind FROM frames WHERE path=? AND step=?').get(branch, anchor + 1).store_kind, 'full');
    } finally { db.close(); }
  }
  {
    const { archive, close } = await readPlaytestArchive(branched);
    try {
      assert.deepEqual(archive.frames(branch, anchor, anchor), archive.frames('original', anchor, anchor));
      assert.deepEqual(archive.frames(branch, anchor + 1, anchor + 1)[0].input.slice(0, 3), [
        { action: 'right', cause: 'takeover', pressed: false },
        { action: 'left', cause: 'takeover', pressed: false },
        { action: 'left', pressed: true },
      ]);
      assert.equal(archive.feedbackAt(branch, anchor, null).items[0].text, text);
      const observations = archive.observations('original', 0);
      const origin = archive.observations(branch, 0).find(entry => entry.kind === 'branch-origin');
      assert.equal(origin?.data.restoredFrom, anchor);
      const preparation = observations.find(entry => entry.kind === 'replay-result' && entry.data.run?.runId === origin.data.run.runId);
      assert.equal(preparation?.data.outcome, 'suffix-verified');
      assert.equal(preparation.data.verifiedThrough, anchor);
      assert.equal(preparation.data.recoveryEvidence.replayed, null);
      assert(!observations.some(entry => entry.kind === 'replay-result' && entry.data.outcome === 'verified' && entry.data.verifiedThrough === through));
    } finally { close(); }
  }
  await page.reload();
  await panel();
  await press('recover-list');
  await status('请选择本地归档');
  const localWithBranch = await input('local').inputValue();
  assert(localWithBranch);
  await press('recover');
  await status('已打开最后一次提交的数据');
  await input('path').selectOption(branch);
  await setStep(anchor);
  await press('read');
  await page.waitForFunction(({ branch, anchor }) => {
    const output = JSON.parse(document.querySelector('#playtest-evidence').textContent || '{}');
    return output.timeline === branch && output.step === anchor && output.ownerPath === 'original';
  }, { branch, anchor });
  const branchEvidence = await evidence();
  const feedback = branchEvidence.observations.filter(item => item.kind === 'feedback');
  assert(feedback.some(item => item.ownerPath === 'original' && item.data.text === text));
  assert(feedback.some(item => item.ownerPath === branch && item.data.text === '较早的分支反馈'));
  check('分支审阅保留原始帧与两条时间线的反馈来源', { branch, step: anchor });
  await setStep(anchor + 1);
  await clearCommands();
  await press('view');
  await status('正在浏览第 ' + (anchor + 1));
  const branchView = await evidence();
  const commandsBeforeSwitch = (await commands()).length;
  await input('path').selectOption('original');
  await page.waitForFunction(({ step, serial }) => {
    const evidence = JSON.parse(document.querySelector('#playtest-evidence').textContent);
    return evidence.path === 'original' && evidence.step === step && evidence.renderSerial > serial;
  }, { step: anchor + 1, serial: branchView.renderSerial });
  assert.deepEqual((await commands()).slice(commandsBeforeSwitch).map(message => message.command), ['view-frame']);
  check('真实键盘接管、OPFS 重开、同 Worker 切时间线', { branch });

  await setStep(anchor);
  await press('restore');
  await status('已恢复第 ' + anchor);
  await page.evaluate(() => { globalThis.dropTakeover = true; });
  await press('takeover');
  await status('接管未确认，预览已停止');
  assert(await input('dialog').evaluate(dialog => dialog.open));
  assert(await input('takeover').isDisabled());
  await page.locator('#preview iframe').waitFor({ state: 'detached' });
  await page.evaluate(() => { globalThis.dropTakeover = false; });
  check('接管无回执时终止 Worker，保持面板打开');

  await input('path').selectOption('original');
  await setStep(anchor);
  await press('restore');
  await status('已恢复第 ' + anchor);
  const pathsBeforeEmptyCapture = await input('path').locator('option').allTextContents();
  await press('takeover');
  await status('分支已就绪');
  await panel();
  await press('finish');
  await status('录制结束');
  assert.deepEqual(await input('path').locator('option').allTextContents(), pathsBeforeEmptyCapture);
  assert.equal((await evidence()).committedThrough, anchor);
  assert.equal(await input('path').inputValue(), 'original');
  assert(await input('takeover').isEnabled());
  await clearCommands();
  await press('resume');
  await status('已核验第 ' + (anchor + 1) + '–' + through);
  assert((await commands()).every(({ command }) => ['describe', 'set-replay-rate', 'resume', 'source', 'source-ready', 'source-failed'].includes(command)));
  assert.equal((await commands()).find(command => command.command === 'source').first, anchor + 1);
  check('未收到接管输入便结束录制时，可直接继续原输入');

  const invalid = path.join(output, 'invalid-checkpoint.godotrecord');
  await writeFile(invalid, await readFile(original));
  const db = new DatabaseSync(invalid);
  db.prepare("UPDATE frames SET json=json_remove(json,'$.checkpoint') WHERE path='original' AND step=?").run(anchor);
  db.close();
  await importFile(invalid);
  await setStep(anchor);
  await press('read');
  await page.waitForFunction(step => {
    const output = JSON.parse(document.querySelector('#playtest-evidence').textContent || '{}');
    return output.timeline === 'original' && output.step === step && output.store && !output.checkpoint;
  }, anchor);
  await clearCommands();
  await seekPhysicsFrame(page, anchor, { replay: true });
  assert((await commands()).some(command => command.command === 'prepare'));
  assert((await commands()).every(command => command.command !== 'restore-checkpoint'));
  check('缺失检查点自动走匹配构建的从头核验');

  await importFile(original);
  async function viewInitial() {
    await panel();
    await setStep(0);
    await press('view');
    await status('正在浏览第 0 步');
    assert(await input('resume').isEnabled());
    assert(await input('takeover').isEnabled());
    assert(await input('continue-here').isDisabled());
  }
  await viewInitial();
  await clearCommands();
  await press('resume');
  await status('原记录已核验到末尾', 120_000);
  assert.equal((await commands()).find(c => c.command === 'source')?.first, 1);
  assert.equal((await evidence()).step, through);
  await viewInitial();
  await press('takeover');
  await status('分支已就绪');
  await canvas.focus();
  await page.keyboard.press('ArrowLeft', { delay: 100 });
  await page.waitForFunction(async () => {
    const api = globalThis.godotPlayground;
    const { archiveId, capture } = api.get_playtest_archive().result;
    const state = await api.get_playtest_capture_state({ archiveId, ...capture });
    return state.ok && state.result.committedThrough >= 4;
  });
  await panel();
  await press('finish');
  await status('录制结束');
  const forkFile = path.join(output, 'initial-fork.godotrecord');
  await download(forkFile);
  const forked = await readPlaytestArchive(forkFile, { stateOnly: true });
  try {
    const fork = forked.archive.paths().find(item => item.parent === 'original');
    assert.equal(fork?.cut, 0);
    assert.equal(forked.archive.paths().find(item => item.id === 'original').through, through);
    assert(forked.archive.frames(fork.id, 1, 1)[0].input.some(edge => edge.action === 'left' && edge.pressed));
    assert(forked.archive.frames('original', 1, 1)[0].input.some(edge => edge.action === 'right' && edge.pressed));
    check('真实初始帧可续跑原输入、创建独立分支并保留原档', { fork: fork.id, through });
  } finally { forked.close(); }

  const cli = runCli(
    'bundle-replay', branched, '--out', bundle, '--timeline', branch, '--step', String(anchor),
    '--before', String(anchor), '--after', '10', '--preview-base', origin(mirror), '--include-runtime');
  assert.equal(cli.status, 0, cli.stderr);
  const launch = JSON.parse(await readFile(path.join(bundle, 'player', 'launch.json')));
  const clip = JSON.parse(await readFile(path.join(bundle, 'player', 'clip.json')));
  assert.equal(clip.feedback.text, text);
  assert.equal(clip.feedback.ownerPath, branch);
  assert(!('releaseRoot' in launch.compiled.releaseContext));
  for (const key of ['initial', 'contract', 'recordingRun']) assert(!(key in launch));
  assert(clip.frames.every(frame => !('checkpoint' in frame) && !('effects' in frame)));
  const shared = await context.newPage();
  shared.on('pageerror', error => errors.push(error.message));
  const external = [];
  await shared.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith(origin(player) + '/') || url.startsWith(origin(mirror) + '/') || url.startsWith('blob:')) return route.continue();
    external.push(url);
    return route.abort();
  });
  const drawn = async step => shared.locator('#viewport[data-step="' + step + '"]').waitFor();
  const runtimeURL = origin(mirror) + '/engine-release.json';
  let releaseRuntime;
  const runtimeGate = new Promise(resolve => { releaseRuntime = resolve; });
  const holdRuntime = async route => { await runtimeGate; await route.continue(); };
  await shared.route(runtimeURL, holdRuntime);
  const runtimeRequested = shared.waitForRequest(runtimeURL);
  try {
    await shared.goto(origin(player) + '/#step=0');
    await runtimeRequested;
    assert.equal(await shared.locator('#feedback').textContent(), text);
    assert(await shared.locator('#play').isDisabled());
    await shared.locator('#play').evaluate(button => button.click());
    assert.equal(await shared.locator('#step').inputValue(), '0');
  } finally {
    releaseRuntime();
  }
  await drawn(0);
  await shared.unroute(runtimeURL, holdRuntime);
  assert(await shared.locator('#play').isEnabled());
  check('运行时加载期间保持回放位置，首帧绘制后启用播放');
  assert.equal(await shared.locator('#feedback b').count(), 0);
  const frameZero = await shared.locator('#viewport').screenshot();
  await shared.locator('#next').click();
  await drawn(1);
  await shared.evaluate(step => { location.hash = 'step=' + step; }, anchor);
  await drawn(anchor);
  assert.notDeepEqual(await shared.locator('#viewport').screenshot(), frameZero);
  const playbackStart = await shared.evaluate(async step => {
    const slider = document.getElementById('step'), viewport = document.getElementById('viewport');
    const setInterval = window.setInterval;
    return new Promise(resolve => {
      window.setInterval = function (callback, delay) {
        window.setInterval = setInterval;
        resolve({ selected: slider.valueAsNumber, drawn: Number(viewport.dataset.step) });
        return setInterval(callback, delay);
      };
      slider.value = String(step - 5);
      slider.dispatchEvent(new Event('input'));
      document.getElementById('next').click();
      document.getElementById('next').click();
      document.getElementById('play').click();
    });
  }, anchor);
  assert.deepEqual(playbackStart, { selected: anchor - 3, drawn: anchor - 3 });
  await drawn(anchor + 10);
  assert.deepEqual(external, []);
  await shared.locator('#viewport iframe').evaluate(frame => frame.remove());
  await shared.locator('#previous').click();
  await shared.locator('#viewport').waitFor({ state: 'hidden' });
  assert.equal(await shared.locator('#step').inputValue(), String(anchor + 9));
  assert.equal(JSON.parse(await shared.locator('#state').textContent()).step, anchor + 9);
  assert.equal(new URL(shared.url()).hash, '#step=' + (anchor + 9));
  check('原画面中断时，所选步、Store 和链接同步切换');
  await shared.route('**/launch.json', route => route.fulfill({ json: { ...launch, candidateId: '0'.repeat(64) } }));
  await shared.reload();
  await shared.waitForFunction(() => document.querySelector('#status').textContent.includes('运行时身份不一致'));
  assert.equal(await shared.locator('#feedback').textContent(), text);
  assert(await shared.locator('#play').isEnabled());
  await shared.locator('#step').fill(String(anchor));
  await shared.locator('#play').click();
  await shared.waitForFunction(last => document.querySelector('#step').valueAsNumber === last
    && document.querySelector('#play').textContent === '播放', clip.range.last);
  await shared.locator('details summary').click();
  assert.equal(JSON.parse(await shared.locator('#state').textContent()).step, anchor + 10);
  assert.equal(await shared.locator('#viewport').isHidden(), true);
  check('CLI 双源发布，原画面跳转、播放、身份校验失败后仍可播放状态', { range: clip.range });

  await shared.close();
  const floorClip = path.join(output, 'store-floor-cold-clip.godotrecord');
  const floorEnd = floorContact.step + 22;
  const floorRange = ['--from', String(floorContact.step), '--to', String(floorEnd)];
  const floorExtract = runCli('extract', original, ...floorRange, '--out', floorClip);
  assert.equal(floorExtract.status, 0, floorExtract.error?.message ?? floorExtract.stderr);
  const floorReceipt = JSON.parse(floorExtract.stdout);
  assert.equal(floorReceipt.restoredFrom, floorContact.step);
  assert.equal(floorReceipt.clip.replayPrefix, undefined);
  const coldVerify = runCli('verify', floorClip);
  assert.equal(coldVerify.status, 0, coldVerify.error?.message ?? coldVerify.stderr);
  const coldReport = JSON.parse(coldVerify.stdout);
  assert.equal(coldReport.original.restoredFrom, floorContact.step);
  assert.equal(coldReport.source.digestFrom, floorContact.step);
  assert.equal(coldReport.through, floorEnd);
  assert.equal(coldReport.sourceTimelineSha256, floorReceipt.timelineSha256);
  const recorded = await readPlaytestArchive(original, { stateOnly: true });
  try {
    const [end] = recorded.archive.frames('original', floorEnd, floorEnd);
    assert.deepEqual(coldReport.original.event.frame.store, end.store);
    assert.deepEqual(coldReport.original.event.frame.native, end.native);
    assert.deepEqual(coldReport.original.event.frame.held, end.held);
  } finally { recorded.close(); }
  check('正式 Store 模板从接地帧冷恢复并核验原生观测和后续输入', { restoredFrom: floorContact.step, verifiedThrough: floorEnd });

  const wrongContact = path.join(output, 'store-floor-wrong-contact.godotrecord');
  const rejectedContact = path.join(output, 'store-floor-unpublished.godotrecord');
  await copyFile(original, wrongContact);
  const contactDatabase = new DatabaseSync(wrongContact);
  try {
    contactDatabase.prepare("UPDATE frames SET json=json_set(json,'$.native.body.floorNormal.y',1) WHERE path='original' AND step=?").run(floorContact.step);
  } finally { contactDatabase.close(); }
  const wrongFloor = runCli('extract', wrongContact, ...floorRange, '--out', rejectedContact);
  assert.equal(wrongFloor.status, 1, wrongFloor.error?.message ?? wrongFloor.stdout);
  assert.match(wrongFloor.stderr, /checkpoint-failed/);
  await assert.rejects(stat(rejectedContact), { code: 'ENOENT' });
  check('落体地面法线无法回读时拒绝发布冷恢复片段', { step: floorContact.step });

  // Reproduce an older project that only restored the public pose. Its next input
  // is sensitive to the native floor contact that move_and_slide() cached.
  if (await input('dialog').evaluate(dialog => dialog.open)) await press('close');
  const nativeProject = JSON.parse(await readFile(path.join(site, 'playtest', 'store-template.json'), 'utf8'));
  const entry = '/src/start.ts', filename = '/src/Player.ts';
  // This deliberately incomplete fixture only projects the pose. It cannot reconstruct contact.
  assert.match(nativeProject.files[entry], /rebuild: state => player.rebuildBody/);
  nativeProject.files[entry] = nativeProject.files[entry]
    .replace("        takeover: 'rebuild',\n", '')
    .replace('        rebuild: state => player.rebuildBody(state.body),\n', '')
    .replace('present: (state, native) => player.presentFrame(state, native)', 'present: state => player.present(state)');
  assert.doesNotMatch(nativeProject.files[entry], /takeover:|rebuild:|presentFrame/);
  for (const [before, after] of [
    ['    const floorNormal = body.grounded ? this.body.get_floor_normal() : null;\n', ''],
    ['body: { ...body, floorNormal: floorNormal ? { x: floorNormal.x, y: floorNormal.y } : null },', 'body: { x: body.x, y: body.y },'],
    ['this.body.velocity = new Vector2(0, Math.min(720, previous.vy + 980 * delta));',
      `const onFloor = this.body.is_on_floor();
    this.body.velocity = new Vector2(onFloor ? 70 : 0, onFloor ? 40 : Math.min(720, previous.vy + 980 * delta));`],
  ]) {
    assert(nativeProject.files[filename].includes(before));
    nativeProject.files[filename] = nativeProject.files[filename].replace(before, after);
  }
  const previousProject = await page.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
  await page.locator('#import').setInputFiles({ name: 'native-floor-cache.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(nativeProject)) });
  await page.waitForFunction(previous => {
    const api = globalThis.godotPlayground;
    const { projectId, activeRunId } = api.get_project_context().result;
    if (projectId === previous || !activeRunId || document.querySelector('#run').disabled) return false;
    const run = api.get_run({ runId: activeRunId }).result;
    return run?.projectId === projectId && run?.state === 'running';
  }, previousProject);
  await panel();
  await press('record');
  await status('正在录制。', 90_000);
  await canvas.focus();
  await page.keyboard.press('Space', { delay: 70 });
  await stepAtLeast(105);
  await panel();
  await press('finish');
  await status('录制结束');
  const nativeRecording = path.join(output, 'native-floor-cache.godotrecord');
  await download(nativeRecording);
  const native = await readPlaytestArchive(nativeRecording);
  let nativeCut, nativeThrough, continuous;
  try {
    nativeThrough = native.archive.paths().find(timeline => timeline.id === 'original').through;
    const settled = native.archive.frames('original', 1, Math.min(100, nativeThrough - 1))
      .find(frame => frame.store.body.grounded && frame.store.body.vx > 0);
    assert(settled, 'the continuous body must move using its settled floor contact');
    nativeCut = settled.step;
    [continuous] = native.archive.frames('original', nativeCut + 1, nativeCut + 1);
    assert(continuous.store.body.x > settled.store.body.x);
  } finally { native.close(); }
  await setStep(nativeCut);
  await press('restore');
  await status('已恢复第 ' + nativeCut);
  assert.equal((await evidence()).restoredFrom, nativeCut);
  await clearCommands();
  await page.waitForFunction(() => !document.querySelector('#playtest-resume').disabled);
  const nativeResume = await page.evaluate(() => {
    const api = globalThis.godotPlayground;
    const { archiveId } = api.get_playtest_archive().result;
    return api.resume_playtest_replay({ archiveId, timeline: 'original' });
  });
  assert.equal(nativeResume.ok, true, JSON.stringify(nativeResume));
  await status('检查点续跑不一致 · 已从起点重新核验至第 ' + nativeThrough + ' 步', 90_000);
  assert((await commands()).some(command => command.command === 'resume'));
  assert((await commands()).some(command => command.command === 'source' && command.first === 1));
  await panel();
  await setStep(nativeCut);
  await press('restore');
  await status('已恢复第 ' + nativeCut);
  await clearCommands();
  await press('takeover');
  await status('分支已就绪');
  const rebuild = (await commands()).map(command => command.command);
  assert(rebuild.indexOf('seek') >= 0 && rebuild.indexOf('seek') < rebuild.indexOf('takeover'));
  const { finished, state } = await page.evaluate(async () => {
    const api = globalThis.godotPlayground;
    const { archiveId, capture } = api.get_playtest_archive().result;
    const finished = await api.finish_playtest_capture({ archiveId, ...capture });
    return { finished, state: api.get_playtest_replay_state({ archiveId }).result };
  });
  assert.equal(finished.ok, true, JSON.stringify(finished));
  assert.equal(state.status, 'paused');
  assert.equal(state.parked.step, nativeCut);
  assert.deepEqual(state.parked, finished.result.parked);
  check('未输入就结束接管时，宿主停帧指向重跑后的预览');

  await panel();
  await press('takeover');
  await status('分支已就绪');
  await canvas.focus();
  await page.keyboard.press('ArrowLeft', { delay: 100 });
  await page.waitForFunction(cut => globalThis.__playgroundWorkbench.inspect().events.some(event =>
    event.kind === 'started-branch' && event.step === cut), nativeCut);
  await panel();
  await press('finish');
  await status('录制结束');
  const recoveredBranch = path.join(output, 'native-floor-recovered-branch.godotrecord');
  await download(recoveredBranch);
  const reopened = await readPlaytestArchive(recoveredBranch);
  try {
    const recovered = reopened.archive.paths().find(timeline => timeline.parent === 'original');
    assert.equal(recovered.cut, nativeCut);
    const [branchedFirst] = reopened.archive.frames(recovered.id, nativeCut + 1, nativeCut + 1);
    assert.deepEqual(branchedFirst.store.body, continuous.store.body);
    assert.deepEqual(branchedFirst.native.body, continuous.native.body);
    assert(branchedFirst.input.some(edge => edge.action === 'left' && edge.pressed));
    const reports = reopened.archive.observations('original', 0).filter(entry => entry.kind === 'replay-result').map(entry => entry.data);
    const failed = reports.find(entry => entry.phase === 'resume' && entry.outcome === 'mismatch');
    const repaired = reports.find(entry => entry.phase === 'resume-recovery');
    const prepared = reports.find(entry => entry.phase === 'takeover');
    const origin = reopened.archive.observations(recovered.id, 0).find(entry => entry.kind === 'branch-origin');
    assert.equal(failed.input.observedThrough, nativeCut + 1);
    assert(failed.differences.includes('native'));
    assert.equal(repaired.outcome, 'verified');
    assert.equal(repaired.verifiedThrough, nativeThrough);
    assert.notEqual(repaired.run.runId, failed.run.runId);
    assert.equal(prepared.verifiedThrough, nativeCut);
    assert.equal(origin.data.run.runId, prepared.run.runId);
  } finally { reopened.close(); }
  check('原生接地缓存导致首步不符时重建现场，并用核验后的实际轨迹接管', { cut: nativeCut, mismatch: nativeCut + 1, recoveredThrough: nativeThrough });

  const damagedPrefix = path.join(output, 'native-floor-mismatching-prefix.godotrecord');
  await writeFile(damagedPrefix, await readFile(nativeRecording));
  const modified = new DatabaseSync(damagedPrefix);
  try { modified.exec("UPDATE frames SET json=json_set(json,'$.native.body.x',-999) WHERE path='original' AND step=1"); }
  finally { modified.close(); }
  await importFile(damagedPrefix);
  await setStep(nativeCut);
  await press('restore');
  await status('已恢复第 ' + nativeCut);
  await clearCommands();
  await press('takeover');
  await status('无法核验接管所需的原输入');
  const divergence = await evidence();
  assert.equal(divergence.reason, 'diverged');
  assert.equal(divergence.input.observedThrough, 1);
  assert(!(await commands()).some(command => command.command === 'takeover'));
  assert.equal(await input('path').locator('option').count(), 1);
  check('目标帧可以绘制但原生前缀不符时拒绝接管', { target: nativeCut, mismatch: 1 });

  const physicsClip = path.join(output, 'native-floor-clip.godotrecord');
  const range = ['--from', String(nativeCut), '--to', String(nativeThrough), '--replay-prefix'];
  const extracted = runCli('extract', nativeRecording, ...range, '--out', physicsClip);
  assert.equal(extracted.status, 0, extracted.error?.message ?? extracted.stderr);
  const receipt = JSON.parse(extracted.stdout);
  assert.equal(receipt.clip.first, nativeCut);
  assert.equal(receipt.clip.replayPrefix, true);
  assert.equal(receipt.verifiedThrough, nativeThrough);
  const verified = runCli('verify', physicsClip);
  assert.equal(verified.status, 0, verified.error?.message ?? verified.stderr);
  const result = JSON.parse(verified.stdout);
  assert.equal(result.source.digestFrom, 0);
  assert.equal(result.through, nativeThrough);
  assert.equal(result.sourceTimelineSha256, receipt.timelineSha256);
  const extractedClip = await readPlaytestArchive(physicsClip);
  try {
    assert.throws(() => extractedClip.archive.frames('original', nativeCut - 1, nativeCut - 1), /committed prefix/);
    const [following] = extractedClip.archive.frames('original', nativeCut + 1, nativeCut + 1);
    assert.deepEqual(following.store.body, continuous.store.body);
    assert.deepEqual(following.native, continuous.native);
  } finally { extractedClip.close(); }

  const rejectedClip = path.join(output, 'native-floor-unpublished.godotrecord');
  const rejected = runCli('extract', damagedPrefix, ...range, '--out', rejectedClip);
  assert.equal(rejected.status, 1, rejected.error?.message ?? rejected.stdout);
  const error = JSON.parse(rejected.stderr);
  assert.equal(error.code, 'E_PLAYTEST_CLIP_VERIFICATION');
  assert.equal(error.diagnostics.original.event.step, 1);
  assert.equal(error.diagnostics.source.digestThrough, 0);
  await assert.rejects(stat(rejectedClip), { code: 'ENOENT' });
  check('可执行片段用原输入重建接地状态，前缀偏离时拒绝发布', { from: nativeCut, verifiedThrough: nativeThrough, prefixMismatch: 1 });

  assert.deepEqual(errors, []);
} finally {
  report.errors = errors;
  await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  await browser.close();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
}

// Run the handoff App and README over the same starter files shipped in the Kit.
const out = path.join(output, 'handoff');
await runStoreCase({ site, out, name: 'store-handoff' }, async ({
  page, start, panel, press, status, canvas, call, pixels, download, checkArchive, report,
}) => {
  const example = new URL('../../../examples/store-jump/', import.meta.url);
  const project = JSON.parse(await readFile(path.join(site, 'playtest/store-template.json'), 'utf8'));
  for (const name of ['/README.md', '/src/App.tsx']) {
    project.files[name] = await readFile(new URL('game' + name, example), 'utf8');
  }
  const app = project.files['/src/App.tsx'];
  const scene = project.files['/main.tscn'];
  const tests = JSON.parse(await readFile(new URL('tests/jump.json', example), 'utf8'));
  const { steps } = tests.tests.find(test => test.name === 'running-jump');
  const input = path.join(out, 'running-jump.json');
  await writeFile(input, JSON.stringify({ steps }));
  report.goals = [];
  const traces = [];
  for (const y of [184, 160]) {
    const file = path.join(out, 'goal-' + y);
    project.files['/main.tscn'] = scene.replace('position = Vector2(0, 184)', 'position = Vector2(0, ' + y + ')');
    if (y === 160) assert.notEqual(project.files['/main.tscn'], scene);
    await writeFile(file + '.json', JSON.stringify(project));
    const capture = await recordPlaytest(file + '.json', { site, input, out: file + '.godotrecord' });
    assert.equal(capture.ok, true);
    const { archive, close } = await readPlaytestArchive(file + '.godotrecord', { stateOnly: true });
    try {
      checkArchive(archive);
      assert.equal(archive.paths()[0].through, 44);
      const frames = archive.frames('original', 1, 44);
      assert.equal(Math.min(...frames.map(f => f.native.player.y)), 175);
      assert.deepEqual([19, 20].map(step => frames[step - 1].native.player.y), [175, 175]);
      assert.deepEqual([12, 13].map(step => frames[step - 1].store.score), [0, 6]);
      assert.deepEqual([38, 39].map(step => frames[step - 1].store.player.grounded), [false, true]);
      traces.push(frames.map(({ step, input, held, effects, native, store, assertions }) => {
        const expected = y === 184 && step >= 12;
        const { reachedTarget, ...state } = store;
        const { reachedTarget: passed, ...checks } = assertions;
        assert.equal(reachedTarget, expected, 'Goal ' + y + ' step ' + step);
        assert.equal(passed, expected);
        return { step, input, held, effects, native, state, checks };
      }));
    } finally { close(); }

    const replay = await verifyPlaytestArchive(file + '.godotrecord', { screenshot: true });
    assert.equal(replay.ok, true);
    const { png } = replay.original.image;
    await writeFile(file + '.png', Buffer.from(png, 'base64'));
    // The right side contains only the line and its caption in this height range.
    const visible = await page.evaluate(async png => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + png;
      await image.decode();
      const ctx = new OffscreenCanvas(640, 360).getContext('2d');
      const scale = Math.min(image.width / 640, image.height / 360);
      ctx.drawImage(image, (image.width - 640 * scale) / 2, (image.height - 360 * scale) / 2,
        640 * scale, 360 * scale, 0, 0, 640, 360);
      const blue = y => ctx.getImageData(400, y, 1, 1).data[2];
      const rows = Array.from({ length: 100 }, (_, i) => i + 110);
      return {
        line: rows.find(y => blue(y) > blue(110) + 20),
        caption: rows.find(y => ctx.getImageData(472, y, 120, 1).data.some((v, i) => i % 4 === 0 && v > 160)),
      };
    }, png);
    assert(Math.abs(visible.line - y) <= 2, JSON.stringify(visible));
    assert(visible.caption > y - 30 && visible.caption < y - 10, JSON.stringify(visible));
    report.goals.push({ y, ...visible, artifactId: capture.artifactId });
  }
  assert.deepEqual(traces[1], traces[0]);
  for (const field of ['line', 'caption']) assert.equal(report.goals[0][field] - report.goals[1][field], 24);

  project.files['/main.tscn'] = scene;
  project.files['/src/App.tsx'] = app.replace("jump: ['Space',", "jump: ['KeyW', 'Space',");
  assert.notEqual(project.files['/src/App.tsx'], app);
  const edited = path.join(out, 'jump-w.json');
  await writeFile(edited, JSON.stringify(project));
  await start();
  const previous = (await call('get_project_context')).projectId;
  await page.locator('#import').setInputFiles(edited);
  await page.waitForFunction(id => globalThis.godotPlayground.get_project_context().result.projectId !== id, previous);
  await waitForStarterPreview(page);
  await panel();
  await press('record');
  await status('正在录制。');
  await canvas.focus();
  await assertVisibleLabels(call, 3);
  await pixels('jump-w');
  await canvas.evaluate(el => {
    const win = el.ownerDocument.defaultView;
    Object.defineProperty(win.navigator, 'getGamepads', { value: () => [{
      index: 0, id: 'test', connected: true, mapping: 'standard', axes: [], timestamp: 1,
      buttons: [{ pressed: !!win.padDown, touched: !!win.padDown, value: win.padDown ? 1 : 0 }],
    }] });
  });
  const pad = pressed => canvas.evaluate((el, value) => { el.ownerDocument.defaultView.padDown = value; }, pressed);
  for (const [control, jumps] of [['KeyW', 1], ['Space', 2], ['Gamepad0.Button0', 3]]) {
    if (jumps === 3) await pad(true);
    else await page.keyboard.down(control);
    await page.waitForFunction(({ control, jumps }) => globalThis.__playgroundWorkbench.inspect().events.some(e =>
      e.kind === 'frame' && e.frame.store.jumps === jumps && !e.frame.store.player.grounded &&
      e.frame.inputEvidence?.samples.some(s => s.control === control && s.phase === 'down')), { control, jumps });
    if (jumps === 3) await pad(false);
    else await page.keyboard.up(control);
    await page.waitForFunction(jumps => globalThis.__playgroundWorkbench.inspect().events.some(e =>
      e.kind === 'frame' && e.frame.store.jumps === jumps && e.frame.store.player.grounded && !e.frame.held.includes('jump')), jumps);
    const last = await page.evaluate(() => globalThis.__playgroundWorkbench.inspect().events.findLast(e => e.kind === 'frame').frame);
    assert.equal(last.store.score, 6);
    await pixels('jump-' + jumps);
  }
  await panel();
  await press('finish');
  await status('录制结束');
  const recording = path.join(out, 'jump-w.godotrecord');
  await download(recording);
  assert.equal((await verifyPlaytestArchive(recording)).ok, true);
});
