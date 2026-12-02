import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', fileURLToPath(new URL('../dist', import.meta.url))));
const output = path.resolve(option('--out', '.artifacts/playtest-react'));
await mkdir(output, { recursive: true });
const original = path.join(output, 'react.godotrecord');
const branched = path.join(output, 'react-branched.godotrecord');
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
const servers = [createStaticServer(site), createStaticServer(site)];
const [editor, preview] = servers;
const origin = server => 'http://127.0.0.1:' + server.address().port;
await Promise.all(servers.map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
let browser;
try {
  browser = await launchBrowser({ browser: 'chromium',
    args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 } });
  page.setDefaultTimeout(45_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const control = name => page.locator('#playtest-' + name);
  const press = name => control(name).click();
  const canvas = page.frameLocator('#preview iframe').locator('canvas');
  const pixels = async name => createHash('sha256').update(
    await canvas.screenshot({ path: path.join(output, name + '.png'),
      style: '#playtest-dialog, #playtest-dialog::backdrop { visibility: hidden }' }),
  ).digest('hex');
  const status = async text => page.waitForFunction(text => document.querySelector('#playtest-status').textContent.includes(text), text)
    .catch(async error => {
      const current = await control('status').textContent();
      const logs = (await page.locator('#logs').textContent()).slice(-3500);
      throw Error('Expected ' + text + ', got ' + current + '\n' + logs, { cause: error });
    });
  const openPanel = async () => {
    if (!await control('dialog').evaluate(dialog => dialog.open)) await press('toggle');
  };
  const setStep = step => control('step').fill(String(step));
  const evidence = async () => JSON.parse(await control('evidence').textContent());
  const download = async filename => {
    const finished = page.waitForEvent('download');
    await press('export');
    await (await finished).saveAs(filename);
    await status('已导出试玩归档');
  };
  const frameAtCount = (count, minimum) => page.waitForFunction(({ count, minimum }) =>
    globalThis.__playgroundWorkbench.inspect().events.some(event =>
      event.kind === 'frame' && event.frame.step >= minimum && event.frame.store.count === count), { count, minimum });

  await page.goto(origin(editor) + '/?project=react&presentationBackend=direct&previewOrigin=' + encodeURIComponent(origin(preview)));
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  const previous = await page.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
  await page.locator('#project-menu summary').click();
  await page.locator('#new-react-project').click();
  await page.waitForFunction(id => {
    const workbench = globalThis.__playgroundWorkbench.inspect();
    return workbench.projectId !== id && workbench.project.files['/src/App.tsx']?.includes('count');
  }, previous);

  await openPanel();
  await press('record');
  await status('正在录制。');
  await canvas.focus();
  await page.keyboard.press('Space', { delay: 45 });
  await frameAtCount(1, 8);
  await page.keyboard.press('Space', { delay: 45 });
  await frameAtCount(2, 12);
  await openPanel();
  await press('finish');
  await status('录制结束');
  await download(original);

  let cut, second, through;
  {
    const { archive, close } = await readPlaytestArchive(original);
    try {
      const { contract } = archive.header;
      assert.equal(archive.header.initial.store.count, 0);
      assert(!Object.hasOwn(contract, 'seed') && !Object.hasOwn(contract, 'randomAlgorithm'));
      through = archive.paths()[0].through;
      const frames = [];
      for (let first = 1; first <= through; first += 128)
        frames.push(...archive.frames('original', first, Math.min(first + 127, through)));
      cut = frames.find(frame => frame.store.count === 1)?.step;
      second = frames.find(frame => frame.store.count === 2)?.step;
      assert(cut > 0 && second > cut + 1);
      assert(frames.every(frame => frame.checkpoint && !Object.hasOwn(frame.checkpoint, 'rng')));
      assert(frames.every(frame => frame.assertions.validCount && frame.assertions.counted === (frame.store.count > 0)));
    } finally { close(); }
  }
  console.log('Recorded a React starter without a seed', { cut, second, through });

  await control('file').setInputFiles(original);
  await press('open');
  await status('归档已打开');
  await setStep(cut);
  await press('view');
  await status('正在浏览第 ' + cut + ' 步');
  const viewed = await evidence();
  const countOneImage = await pixels('view-count-1');
  await control('view-slider').fill(String(second));
  await status('正在浏览第 ' + second + ' 步');
  assert((await evidence()).renderSerial > viewed.renderSerial);
  assert.notEqual(countOneImage, await pixels('view-count-2'));
  await control('view-slider').fill(String(cut));
  await status('正在浏览第 ' + cut + ' 步');
  assert.equal(await pixels('view-count-1-again'), countOneImage);

  await press('restore');
  await status('已恢复第 ' + cut + ' 步');
  const restored = await evidence();
  assert.deepEqual(restored.store, { count: 1 });
  assert.equal(restored.restoredFrom, cut);
  assert(restored.renderSerial > 0);
  assert.equal(await pixels('restore-count-1'), countOneImage);
  await press('resume');
  await status('已核验第 ' + (cut + 1) + '–' + through + ' 步');
  assert.deepEqual((await evidence()).store, { count: 2 });
  console.log('Viewed and restored actual React frames and verified the original suffix');

  await openPanel();
  await setStep(cut);
  await press('restore');
  await status('已恢复第 ' + cut + ' 步');
  await press('takeover');
  await status('分支已就绪');
  await canvas.focus();
  await page.keyboard.press('Space', { delay: 45 });
  await page.waitForFunction(cut => {
    const events = globalThis.__playgroundWorkbench.inspect().events;
    const index = events.findIndex(event => event.kind === 'started-branch' && event.step === cut);
    return index >= 0 && events.slice(index + 1).some(event => event.kind === 'frame'
      && event.frame.step === cut + 1 && event.frame.store.count === 2);
  }, cut);
  await openPanel();
  await press('finish');
  await status('录制结束');
  const branch = await control('path').inputValue();
  assert.match(branch, /^branch-/);
  await download(branched);

  const command = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' }));
  assert.equal(command('frame', 'query', branched, '--timeline', branch, '--step', String(cut), '--field', '/count').value, 1);
  assert.equal(command('frame', 'query', branched, '--step', String(cut + 1), '--field', '/count').value, 1);
  assert.deepEqual(command('frame', 'diff', branched, '--from-timeline', 'original', '--timeline', branch,
    '--from', String(cut + 1), '--to', String(cut + 1)).changes,
    [{ path: '/count', kind: 'changed', before: 1, after: 2 }]);

  await control('path').selectOption('original');
  await setStep(through);
  await press('seek');
  await status('原记录已核验到末尾');
  assert.deepEqual((await evidence()).store, { count: 2 });
  assert.deepEqual(errors, []);
  console.log('Verified the original from zero and queried the diverging branch', { branch, step: cut + 1 });
} finally {
  await browser?.close();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
}
