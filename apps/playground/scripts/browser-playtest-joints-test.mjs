import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', 'apps/playground/dist'));
const output = path.resolve(option('--out', '.artifacts/playtest-joints'));
await mkdir(output, { recursive: true });
const editor = createStaticServer(site), preview = createStaticServer(site);
const origin = server => 'http://127.0.0.1:' + server.address().port;
const serve = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (request, response) => {
  if (request.url === '/preview-config.json') {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(preview) }));
  } else serve(request, response);
});
await Promise.all([editor, preview].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
const report = { checks: [], errors: [] };
let browser;
try {
  browser = await launchBrowser({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  report.browser = browser.version();
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.on('pageerror', error => report.errors.push(error.message));
  await page.addInitScript(() => {
    globalThis.jointCommands = [];
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (message, ...rest) {
      if (message?.type === 'project-command' && message.data?.channel === 'godotai.playtest/1') {
        const { command, step, frames, native } = message.data;
        globalThis.jointCommands.push({ command, step, first: frames?.[0]?.step, native });
      }
      return post.call(this, message, ...rest);
    };
  });
  const input = name => page.locator('#playtest-' + name);
  const press = name => input(name).click();
  const canvas = page.locator('#preview iframe').contentFrame().locator('canvas');
  const panel = async () => { if (!await input('dialog').evaluate(dialog => dialog.open)) await press('toggle'); };
  const status = (value, timeout = 45_000) => page.waitForFunction(value =>
    document.querySelector('#playtest-status').textContent.includes(value), value, { timeout }).catch(async error => {
    throw Error('Expected ' + value + ', got ' + await input('status').textContent() + '\n'
      + (await page.locator('#logs').textContent()).slice(-5000), { cause: error });
  });
  const step = value => input('step').fill(String(value));
  const evidence = async () => JSON.parse(await input('evidence').textContent());
  const commands = () => page.evaluate(() => globalThis.jointCommands);
  const clearCommands = () => page.evaluate(() => { globalThis.jointCommands = []; });
  const reached = at => page.waitForFunction(at => globalThis.__playgroundWorkbench.inspect().events.some(event =>
    event.kind === 'frame' && event.frame?.step >= at), at);
  const exportTo = async filename => {
    const downloading = page.waitForEvent('download');
    await press('export');
    await (await downloading).saveAs(filename);
    await status('已导出试玩归档');
  };
  const check = (name, details = {}) => {
    report.checks.push({ name, ...details });
    console.log(name, details);
  };

  await page.goto(origin(editor));
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await panel();
  await press('joint-template');
  await status('模板已打开');
  await input('store-delta').check();
  await press('record');
  await status('正在录制。', 90_000);
  await canvas.focus();
  await page.keyboard.press('Space', { delay: 70 });
  await reached(14);
  await page.keyboard.press('ArrowRight', { delay: 60 });
  await reached(72);
  await panel();
  await press('finish');
  await status('录制结束');
  const original = path.join(output, 'joint-original.godotrecord');
  await exportTo(original);
  const recorded = await readPlaytestArchive(original);
  let cut, moving, through, pushed;
  try {
    const { archive } = recorded;
    assert.equal(archive.schemaVersion, 2);
    through = archive.paths().find(timeline => timeline.id === 'original').through;
    const frames = archive.frames('original', 1, Math.min(72, through));
    const latched = frames.find(frame => frame.store.phase === 'latched' && frame.held.length === 0);
    assert(latched?.native.left.frozen && latched.native.right.frozen && latched.native.pin);
    assert.equal(archive.header.initial.native.pin, null);
    assert.notEqual(latched.native.left.x, archive.header.initial.native.left.x);
    cut = latched.step;
    pushed = frames.find(frame => frame.store.phase === 'moving');
    moving = frames.find(frame => frame.assertions.driven);
    assert(pushed && moving && moving.step < through);
    assert.notEqual(moving.native.right.y, latched.native.right.y);
    assert(frames.some(frame => !frame.native.left.frozen && Math.abs(frame.native.left.spin) > 0));
  } finally { recorded.close(); }
  check('joint transfers native motion from the pushed body', { latch: cut, push: pushed.step, moving: moving.step, through });

  await step(cut);
  await clearCommands();
  await press('restore');
  await status('已恢复第 ' + cut + ' 步');
  assert.equal((await evidence()).restoredFrom, cut);
  assert((await commands()).some(item => item.command === 'restore-checkpoint'));
  assert(!(await commands()).some(item => item.command === 'prepare'));
  await press('resume');
  await status('已核验第 ' + (cut + 1) + '–' + through + ' 步');
  const resumed = await commands();
  assert.equal(resumed.find(item => item.command === 'source').first, cut + 1);
  assert(!resumed.some(item => item.command === 'prepare'));
  check('frozen joint checkpoint restores without replaying the prefix', { from: cut, through });

  await panel();
  await step(cut);
  await clearCommands();
  await press('view');
  await status('正在浏览第 ' + cut + ' 步');
  const frozenImage = await canvas.screenshot();
  await input('view-slider').fill(String(moving.step));
  await status('正在浏览第 ' + moving.step + ' 步');
  const shown = (await commands()).find(item => item.command === 'view-frame' && item.step === moving.step);
  assert.deepEqual(shown?.native, moving.native);
  assert.notDeepEqual(await canvas.screenshot(), frozenImage);
  assert(!(await commands()).some(item => item.command === 'restore-checkpoint'));
  await clearCommands();
  await press('restore');
  await status('已核验并停在第 ' + moving.step + ' 步');
  const fallback = await commands();
  assert(fallback.some(item => item.command === 'restore-checkpoint'));
  assert(fallback.some(item => item.command === 'prepare'));
  assert.equal(fallback.find(item => item.command === 'source').first, 1);
  assert.deepEqual((await evidence()).native, moving.native);
  check('moving joint displays recorded poses and restores via input replay', { step: moving.step });

  await step(cut);
  await press('restore');
  await status('已恢复第 ' + cut + ' 步');
  await press('takeover');
  await status('分支已就绪');
  await canvas.focus();
  await page.keyboard.press('ArrowRight', { delay: 75 });
  await page.waitForFunction(cut => globalThis.__playgroundWorkbench.inspect().events.some(event =>
    event.kind === 'started-branch' && event.step === cut), cut);
  await panel();
  await press('finish');
  await status('录制结束');
  const branchFile = path.join(output, 'joint-branch.godotrecord');
  await exportTo(branchFile);
  const branched = await readPlaytestArchive(branchFile);
  try {
    const { archive } = branched;
    const branch = archive.paths().find(timeline => timeline.parent === 'original');
    assert.equal(branch.cut, cut);
    const [first] = archive.frames(branch.id, cut + 1, cut + 1);
    assert.equal(first.store.phase, 'moving');
    assert.deepEqual(first.native, pushed.native);
    const reports = archive.observations('original', 0).filter(entry => entry.kind === 'replay-result').map(entry => entry.data);
    assert(reports.some(entry => entry.outcome === 'suffix-verified' && entry.verifiedThrough === through));
    const prepared = reports.find(entry => entry.phase === 'takeover');
    assert.equal(prepared.verifiedThrough, cut);
    const origin = archive.observations(branch.id, 0).find(entry => entry.kind === 'branch-origin');
    assert.equal(origin.data.run.runId, prepared.run.runId);
    check('takeover launches from the verified joint setup and matches the original impulse', { branch: branch.id, first: first.step });
  } finally { branched.close(); }
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = String(error.stack ?? error);
  throw error;
} finally {
  await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
