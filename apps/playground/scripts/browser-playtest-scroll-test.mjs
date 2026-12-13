import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const out = path.resolve(option('--out', '.artifacts/playtest-scroll'));
await mkdir(out, { recursive: true });
const editor = createStaticServer(site);
const preview = createStaticServer(site);
const origin = server => 'http://127.0.0.1:' + server.address().port;
const serve = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (request, response) => {
  if (request.url !== '/preview-config.json') return serve(request, response);
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ previewOrigin: origin(preview) }));
});
await Promise.all([editor, preview].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));

let browser;
try {
  browser = await launchBrowser({ headless: true,
    args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  const input = name => page.locator('#playtest-' + name);
  const press = name => input(name).click();
  const panel = async () => { if (!(await input('dialog').evaluate(dialog => dialog.open))) await press('toggle'); };
  const canvas = page.locator('#preview iframe').contentFrame().locator('canvas');
  const status = async value => page.waitForFunction(value => document.querySelector('#playtest-status').textContent.includes(value),
    value, { timeout: 60_000 }).catch(async error => {
    const details = await page.evaluate(() => globalThis.__playgroundWorkbench.inspect().diagnostics);
    throw Error(await input('status').textContent() + '\n' + JSON.stringify(details) + '\n'
      + (await page.locator('#logs').textContent()).slice(-3000), { cause: error });
  });
  const aim = async () => {
    const box = await canvas.boundingBox();
    assert(box);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  };
  const wheel = async delta => {
    await aim();
    await page.mouse.wheel(0, delta);
  };
  const paint = () => page.waitForFunction(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))));
  const scrollFrame = async (binding, minStep = 0, afterTakeover = false) => {
    const handle = await page.waitForFunction(({ binding, minStep, afterTakeover }) => {
      const events = globalThis.__playgroundWorkbench.inspect().events;
      const start = afterTakeover ? events.findLastIndex(event => event.kind === 'started-branch' && event.step === minStep) : -1;
      if (afterTakeover && start < 0) return;
      return events.slice(start + 1)
        .find(event => event.kind === 'frame' && event.frame.step > minStep && event.frame.effects.some(effect =>
          effect.kind === 'external' && effect.name === 'viewport-scroll' && effect.value.binding === binding))?.frame;
    }, { binding, minStep, afterTakeover });
    return handle.jsonValue();
  };

  await page.goto(origin(editor));
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await panel();
  await press('scroll-template');
  await status('模板已打开');
  await press('record');
  await status('正在录制。');
  await canvas.focus();
  await wheel(160);
  const first = await scrollFrame('first-0');
  assert.equal(first.step, 1);
  assert.deepEqual(first.input, []);
  assert(first.store.first.y > 0);
  assert.deepEqual(first.native.offset, first.store.first);
  console.log('滚轮启动录制', { step: first.step, offset: first.native.offset });

  await page.keyboard.press('Space', { delay: 60 });
  await page.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().events.some(event =>
    event.kind === 'frame' && event.frame.store.active === 'second'));
  await wheel(220);
  const second = await scrollFrame('second-1');
  assert.equal(second.store.active, 'second');
  assert.deepEqual(second.store.first, first.store.first);
  assert(second.store.second.y > 0);
  assert.deepEqual(second.native.offset, second.store.second);
  console.log('重绑后独立保存切片', { step: second.step, first: second.store.first, second: second.store.second });

  const box = await canvas.boundingBox();
  assert(box);
  const scale = Math.min(box.width / 640, box.height / 360);
  const local = (x, y) => ({
    x: box.x + (box.width - 640 * scale) / 2 + x * scale,
    y: box.y + (box.height - 360 * scale) / 2 + y * scale,
  });
  // The native thumb follows the 252-pixel viewport over the 1200-pixel map.
  const thumb = local(611, 76 + (second.native.offset.y + 126) * 252 / 1200);
  await page.mouse.move(thumb.x, thumb.y);
  await page.mouse.down();
  await page.mouse.move(thumb.x, thumb.y + 35 * scale, { steps: 4 });
  const dragged = await scrollFrame('second-1', second.step);
  assert(dragged.native.offset.y > second.native.offset.y);
  await page.keyboard.press('Space', { delay: 64 });
  const rebind = await page.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().events
    .find(event => event.kind === 'frame' && event.frame.store.revision === 2)?.frame);
  const rebound = await rebind.jsonValue();
  assert.equal(rebound.store.active, 'first');
  assert.deepEqual(rebound.native.offset, first.store.first);
  await page.mouse.move(thumb.x, thumb.y + 75 * scale, { steps: 4 });
  await page.mouse.up();
  const settled = await page.waitForFunction(step => globalThis.__playgroundWorkbench.inspect().events
    .find(event => event.kind === 'frame' && event.frame.step >= step + 8)?.frame, rebound.step);
  const afterDrag = await settled.jsonValue();
  assert.deepEqual(afterDrag.store.first, first.store.first);
  assert.deepEqual(afterDrag.native.offset, first.store.first);
  assert.deepEqual(afterDrag.store.second, rebound.store.second);
  console.log('重绑结束旧滚动条拖动', { step: rebound.step, offset: afterDrag.native.offset });

  await panel();
  await press('finish');
  await status('录制结束');

  await input('step').fill('0');
  await press('view');
  await status('正在浏览第 0 步');
  await input('view-slider').fill(String(second.step));
  await status('正在浏览第 ' + second.step + ' 步');
  if (await input('dialog').evaluate(dialog => dialog.open)) await press('close');
  await canvas.focus();
  await aim();
  await paint();
  const history = await canvas.screenshot({ path: path.join(out, 'history-before.png') });
  await wheel(-250);
  // Wait for that input to cross the browser and Godot event loops.
  await paint();
  const afterWheel = await canvas.screenshot({ path: path.join(out, 'history-after.png') });
  assert(afterWheel.equals(history), 'Wheel input changed the rendered history frame');
  console.log('只读历史坐标不会被滚轮改变');

  await panel();
  await input('step').fill(String(second.step));
  await press('restore');
  await status('已恢复第 ' + second.step);
  await press('takeover');
  await status('分支已就绪');
  await canvas.focus();
  await wheel(-115);
  await page.waitForFunction(cut => globalThis.__playgroundWorkbench.inspect().events.some(event =>
    event.kind === 'started-branch' && event.step === cut), second.step);
  const resumed = await scrollFrame('second-1', second.step, true);
  assert.equal(resumed.step, second.step + 1);
  assert(resumed.native.offset.y < second.native.offset.y);
  assert.deepEqual(resumed.store.first, first.store.first);
  assert.deepEqual(resumed.store.second, resumed.native.offset);
  await panel();
  await press('finish');
  await status('录制结束');
  const branch = await input('path').inputValue();
  assert.match(branch, /^branch-/);
  const filename = path.join(out, 'scroll.godotrecord');
  const download = page.waitForEvent('download');
  await press('export');
  await (await download).saveAs(filename);
  const { archive, close } = await readPlaytestArchive(filename);
  try {
    assert(archive.schemaVersion >= 7, 'Expected the default delta-capable Store archive');
    assert.deepEqual(archive.frames(branch, second.step, second.step), archive.frames('original', second.step, second.step));
    assert.deepEqual(archive.frames(branch, resumed.step, resumed.step)[0].store, resumed.store);
    const origin = archive.observations(branch).find(entry => entry.kind === 'branch-origin');
    assert(origin);
    assert.equal(origin.data.restoredFrom, undefined);
    const observations = archive.observations('original');
    const checkpoint = observations.find(entry => entry.kind === 'checkpoint-restored' && entry.step === second.step);
    assert(checkpoint?.data.run.runId);
    assert.notEqual(origin.data.run.runId, checkpoint.data.run.runId);
    const proof = observations.find(entry => entry.kind === 'replay-result'
      && entry.data.phase === 'takeover' && entry.data.run.runId === origin.data.run.runId);
    assert.deepEqual(proof?.data.recoveryEvidence.replayed, {first: 1, last: second.step});
  } finally { close(); }
  const report = { browser: browser.version(), first: first.step, rebind: second.step, branchStart: resumed.step,
    drag: dragged.step, dragCancelledAt: rebound.step,
    before: second.native.offset, after: resumed.native.offset, readonlyIgnoredWheel: true, branch, filename };
  await writeFile(path.join(out, 'result.json'), JSON.stringify(report, null, 2));
  console.log('核验原输入后通过滚轮接管', report);
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
