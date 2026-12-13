import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const output = path.resolve(option('--out', '.artifacts/playtest-rigid-body'));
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
  browser = await launchBrowser({ headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const input = name => page.locator('#playtest-' + name);
  const press = name => input(name).click();
  const canvas = page.locator('#preview iframe').contentFrame().locator('canvas');
  const panel = async () => { if (!(await input('dialog').evaluate(dialog => dialog.open))) await press('toggle'); };
  const status = async value => page.waitForFunction(value => document.querySelector('#playtest-status').textContent.includes(value),
    value, { timeout: 60_000 }).catch(async error => {
    const diagnostic = await page.evaluate(() => globalThis.__playgroundWorkbench.inspect().diagnostics);
    throw Error(await input('status').textContent() + '\n' + JSON.stringify(diagnostic) + '\n'
      + (await page.locator('#logs').textContent()).slice(-3000), { cause: error });
  });
  const frame = async (predicate, after = 0) => {
    const handle = await page.waitForFunction(({ predicate, after }) => {
      const matches = {
        armed: frame => frame.store.phase === 'armed' && !frame.held.length,
        separated: frame => frame.store.phase === 'moving' && !frame.assertions.collision
          && frame.native.right.x - frame.native.left.x > 60,
        collision: frame => frame.assertions.collision,
        detached: frame => !frame.store.trackRight,
        attached: frame => frame.store.trackRight,
        any: () => true,
      };
      return globalThis.__playgroundWorkbench.inspect().events
        .find(event => event.kind === 'frame' && event.frame.step > after && matches[predicate](event.frame))?.frame;
    }, { predicate, after });
    return handle.jsonValue();
  };

  await page.goto(origin(editor));
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await panel();
  await press('rigid-body-template');
  await status('模板已打开');
  await press('record');
  await status('正在录制。');
  await canvas.focus();
  await page.keyboard.press('Space', { delay: 64 });
  const armed = await frame('armed');
  await page.keyboard.press('ArrowRight', { delay: 64 });
  const separated = await frame('separated', armed.step);
  assert.equal(separated.native.left.sleeping, false);
  assert(separated.native.left.vx > 0);
  const collision = await frame('collision', separated.step);
  assert.deepEqual(collision.store.left, collision.native.left);
  assert.deepEqual(collision.store.right, collision.native.right);
  assert(collision.native.right.vx > 1);
  console.log('碰撞步回写两个刚体', { step: collision.step, leftVelocity: collision.native.left.vx, rightVelocity: collision.native.right.vx });
  await page.keyboard.press('ArrowDown', { delay: 64 });
  const detached = await frame('detached', collision.step);
  const afterDetach = await frame('detached', detached.step + 4);
  assert.deepEqual(afterDetach.store.right, detached.store.right);
  assert.notDeepEqual(afterDetach.native.right, detached.native.right);
  await page.keyboard.press('ArrowDown', { delay: 64 });
  const attached = await frame('attached', afterDetach.step);
  assert.deepEqual(attached.store.right, attached.native.right);
  await frame('any', attached.step + 8);
  await panel();
  await press('finish');
  await status('录制结束');

  // Store.right is stale by design here. Project native.right, including after a backward seek.
  const screenshot = label => canvas.screenshot({ path: path.join(output, label + '.png'),
    style: '#playtest-dialog, #playtest-dialog::backdrop { visibility: hidden }' });
  await input('step').fill(String(detached.step));
  await press('view');
  await status('正在浏览第 ' + detached.step + ' 步');
  const earlier = await screenshot('detached');
  await input('view-slider').fill(String(afterDetach.step));
  await status('正在浏览第 ' + afterDetach.step + ' 步');
  assert(!earlier.equals(await screenshot('detached-later')));
  await input('view-slider').fill(String(detached.step));
  await status('正在浏览第 ' + detached.step + ' 步');
  assert(earlier.equals(await screenshot('detached-again')));

  await input('step').fill(String(armed.step));
  await press('restore');
  await status('已恢复第 ' + armed.step);
  await press('resume');
  await status('已核验第 ' + (armed.step + 1) + '–');

  await panel();
  // A separated pair can resume from public pose/velocity without solver internals.
  await input('step').fill(String(separated.step));
  await press('restore');
  await status('已恢复第 ' + separated.step + ' 步');
  const evidence = async () => JSON.parse(await input('evidence').textContent());
  assert.equal((await evidence()).restoredFrom, separated.step);
  assert.deepEqual((await evidence()).native, separated.native);
  await press('resume');
  await status('已核验第 ' + (separated.step + 1) + '–');
  await panel();
  await input('step').fill(String(collision.step));
  await press('restore');
  await status('已核验并停在第 ' + collision.step + ' 步');
  assert.equal((await evidence()).restoredFrom, undefined);
  assert.deepEqual((await evidence()).native, collision.native);
  await press('takeover');
  await status('分支已就绪');
  await canvas.focus();
  await page.keyboard.press('ArrowDown', { delay: 64 });
  await page.waitForFunction(cut => {
    const events = globalThis.__playgroundWorkbench.inspect().events;
    const start = events.findLastIndex(event => event.kind === 'started-branch' && event.step === cut);
    return start >= 0 && events.slice(start + 1).some(event =>
      event.kind === 'frame' && event.frame.step > cut + 4 && !event.frame.store.trackRight);
  }, collision.step);
  await panel();
  await press('finish');
  await status('录制结束');
  const downloading = page.waitForEvent('download');
  await press('export');
  const filename = path.join(output, 'rigid-body.godotrecord');
  await (await downloading).saveAs(filename);

  const { archive, close } = await readPlaytestArchive(filename);
  try {
    assert(archive.schemaVersion >= 7, 'Expected the default delta-capable Store archive');
    const original = archive.paths().find(path => path.id === 'original');
    const branch = archive.paths().find(path => path.parent === 'original');
    assert.equal(branch.cut, collision.step);
    const states = archive.frames('original', 1, original.through);
    for (const [index, snapshot] of states.entries()) {
      for (const body of [snapshot.native.left, snapshot.native.right]) assert.equal(typeof body.sleeping, 'boolean');
      assert.deepEqual(snapshot.store.left, snapshot.native.left, 'left pose at ' + snapshot.step);
      if (snapshot.store.trackRight) assert.deepEqual(snapshot.store.right, snapshot.native.right, 'right pose at ' + snapshot.step);
      else assert.deepEqual(snapshot.store.right, states[index - 1].store.right, 'detached pose at ' + snapshot.step);
    }
    const [branchFirst] = archive.frames(branch.id, collision.step + 1, collision.step + 1);
    assert.equal(branchFirst.store.trackRight, false);
    assert.deepEqual(branchFirst.store.right, collision.store.right);
    assert.deepEqual(branchFirst.native, states[collision.step].native);
    const report = { browser: browser.version(), armed: armed.step, separated: separated.step, collision: collision.step,
      sleepObserved: true, restoredFrom: separated.step, replayedThrough: collision.step,
      detached: detached.step, attached: attached.step, branch: branch.id, branchStart: branchFirst.step,
      originalThrough: original.through, branchThrough: branch.through, filename };
    await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
    console.log('冻结恢复、碰撞核验和分支接管', report);
  } finally { close(); }
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
