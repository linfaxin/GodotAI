import { importNativeFixture } from './fixtures/native-store/project.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { observePreviewTakeover, observeTakeover, takeoverDurations } from './playtest-takeover-timing.mjs';
import { launchBrowser } from './browser-harness.mjs';
import { waitForStarterPreview } from './playtest-acceptance.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const native = process.argv.includes('--native');
const renderer = native ? 'native' : 'react';
const site = path.resolve(option('--site', fileURLToPath(new URL('../dist', import.meta.url))));
const output = path.resolve(option('--out', '.artifacts/playtest-' + renderer));
const { inputScript, gameProbe } = JSON.parse(await readFile(path.join(site, 'manifest.json'), 'utf8')).runtime.abi;
const hasInputScript = inputScript === 1;
const dropBranchReceipt = process.argv.includes('--drop-branch-receipt');
await mkdir(output, { recursive: true });
const original = path.join(output, renderer + '.godotrecord');
const branched = path.join(output, renderer + '-branched.godotrecord');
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
  if (dropBranchReceipt) await page.addInitScript(() => {
    const receipts = new WeakMap();
    const post = Worker.prototype.postMessage;
    const listen = Worker.prototype.addEventListener;
    globalThis.branchWriteRequests = [];
    Worker.prototype.postMessage = function (message, ...args) {
      if (message?.op === 'fork-and-append-first') {
        globalThis.branchWriteRequests.push(message.op);
        if (globalThis.branchWriteRequests.length === 1) receipts.set(this, message.id);
      }
      return post.call(this, message, ...args);
    };
    Worker.prototype.addEventListener = function (type, listener, ...args) {
      return listen.call(this, type, type === 'message' && typeof listener === 'function' ? function (event) {
        if (receipts.has(this) && event.data?.id === receipts.get(this)) {
          receipts.delete(this);
          if (!event.data.error) {
            globalThis.branchReceiptDropped = true;
            return;
          }
        }
        return listener.call(this, event);
      } : listener, ...args);
    };
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const control = name => page.locator('#playtest-' + name);
  const press = name => control(name).click();
  const canvas = page.frameLocator('#preview iframe').locator('canvas');
  const pixels = async name => createHash('sha256').update(
    await canvas.screenshot({ path: path.join(output, name + '.png'),
      style: '#playtest-dialog, #playtest-dialog::backdrop { visibility: hidden }' }),
  ).digest('hex');
  const status = async (text, timeout = 45_000) => page.waitForFunction(text => document.querySelector('#playtest-status').textContent.includes(text), text, { timeout })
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
  const initialProject = await page.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
  await page.locator('#project-menu summary').click();
  await page.locator('#new-engine-project').click();
  await page.waitForFunction(id => globalThis.godotPlayground.get_project_context().result.projectId !== id
    && globalThis.godotPlayground.get_project_context().result.capabilities.play === 'available', initialProject);
  await openPanel();
  await press('record');
  const unsupported = '仅已绑定玩法 Store 的项目支持新录制';
  await status(unsupported);
  assert.equal(await control('status').textContent(), unsupported);
  assert.equal(await control('path').locator('option').count(), 0);
  await press('recover-list');
  assert.equal(await control('local').locator('option').count(), 0);
  await press('close');

  const previous = await page.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
  if (native) {
    await importNativeFixture(page, site);
  } else {
    await page.locator('#project-menu summary').click();
    await page.locator('#new-react-project').click();
  }
  await page.waitForFunction(({ id, native }) => {
    const workbench = globalThis.__playgroundWorkbench.inspect();
    const files = workbench.project.files;
    return workbench.projectId !== id && (native
      ? !files['/src/App.tsx'] && files['/src/start.ts']?.includes('entry?.bindPlaytest')
      : files['/src/App.tsx']?.includes('count'));
  }, { id: previous, native });
  if (!native) {
    const expected = JSON.parse(await readFile(path.join(site, 'playtest/counter-template.json'), 'utf8'));
    assert.deepEqual(await page.evaluate(() => globalThis.__playgroundWorkbench.inspect().project.files), expected.files);
    await waitForStarterPreview(page);
  }

  await openPanel();
  await press('record');
  await status('正在录制。', 90_000);
  await canvas.focus();
  await page.keyboard.press('Space', { delay: 45 });
  await frameAtCount(1, 8);
  await page.keyboard.press('Space', { delay: 45 });
  await frameAtCount(2, 12);
  await openPanel();
  await press('finish');
  await status('录制结束');
  if (hasInputScript) {
    const scripted = await page.evaluate(async () => {
      const api = globalThis.godotPlayground;
      const { activeRunId: runId } = api.get_project_context().result;
      return api.run_game_input_script({ runId, physical: true, keycode: 32, pressOffset: 0, releaseOffset: 3 });
    });
    assert.equal(scripted.result?.kind, 'completed', JSON.stringify(scripted));
  }
  await download(original);

  let cut, second, through, source;
  {
    const { archive, close } = await readPlaytestArchive(original);
    try {
      const { contract } = archive.header;
      source = archive.project();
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
  console.log('Recorded a Store starter without a seed', { renderer, cut, second, through });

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
  console.log('Viewed and restored the original frames and verified the input suffix', { renderer });

  await openPanel();
  await setStep(cut);
  await press('restore');
  await status('已恢复第 ' + cut + ' 步');
  if (!dropBranchReceipt) {
    await page.evaluate(observeTakeover, cut);
    await canvas.evaluate(observePreviewTakeover, cut);
  }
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
  const previewTiming = !dropBranchReceipt && await canvas.evaluate(() => globalThis.playtestPreviewTiming);
  await openPanel();
  await press('finish');
  await status('录制结束');
  const branch = await control('path').inputValue();
  assert.match(branch, /^branch-/);
  if (dropBranchReceipt) {
    assert.equal((await evidence()).reason, 'complete');
    assert.deepEqual(await page.evaluate(() => [globalThis.branchReceiptDropped, globalThis.branchWriteRequests]),
      [true, ['fork-and-append-first', 'fork-and-append-first']]);
    console.log('Recovered the committed first branch frame after losing its archive Worker receipt');
  }
  await download(branched);
  if (!dropBranchReceipt) {
    const sample = await page.evaluate(() => globalThis.playtestTakeoverTiming);
    Object.assign(sample, previewTiming);
    assert.equal(sample.branch, branch);
    const timing = {renderer, strategy:'parked-checkpoint', sample, durations:takeoverDurations(sample),
      originalBytes:(await stat(original)).size, branchedBytes:(await stat(branched)).size};
    await writeFile(path.join(output, 'takeover.json'), JSON.stringify(timing, null, 2) + '\n');
    console.log('Verified the first branch write', timing);
  }

  const command = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' }));
  if (!native && gameProbe === 1) {
    const initial = command('frame', 'screenshot', original, '--step', '0', '--out', path.join(output, 'react-initial.png'));
    assert.equal(initial.step, 0);
    assert.equal(command('frame', 'hit', original, '--frame-id', initial.frameId, '--point', '0.5,0.5').step, 0);
  }
  assert.equal(command('frame', 'query', branched, '--timeline', branch, '--step', String(cut), '--field', '/count').value, 1);
  assert.equal(command('frame', 'query', branched, '--step', String(cut + 1), '--field', '/count').value, 1);
  assert.deepEqual(command('frame', 'diff', branched, '--from-timeline', 'original', '--timeline', branch,
    '--from', String(cut + 1), '--to', String(cut + 1)).changes,
    [{ path: '/count', kind: 'changed', before: 1, after: 2 }]);

  await control('path').selectOption('original');
  await setStep(through);
  await press('seek');
  await status('已恢复第 ' + through + ' 步');
  assert.equal((await evidence()).restoredFrom, through);
  await page.waitForFunction(() => !document.querySelector('#playtest-takeover').disabled);
  const replay = await page.evaluate(async step => {
    const api = globalThis.godotPlayground;
    const { archiveId } = (await api.get_playtest_archive()).result;
    return api.seek_playtest_frame({ archiveId, timeline: 'original', step });
  }, through);
  assert.equal(replay.result?.verification.outcome, 'verified', JSON.stringify(replay));
  assert.deepEqual(replay.result.verification.recoveryEvidence.replayed, { first: 1, last: through });
  await status('原记录已核验到末尾');
  assert.deepEqual((await evidence()).store, { count: 2 });
  assert.deepEqual(errors, []);
  console.log('Verified the original from zero and queried the diverging branch', { branch, step: cut + 1 });
  const project = path.join(output, native ? 'independent-project' : 'independent-project.json');
  const input = path.join(output, 'input.json');
  const independent = path.join(output, 'independent.godotrecord');
  assert.equal(typeof source, 'string');
  const delayedProject = JSON.parse(source);
  const delay = '  await new Promise<void>(resolve => setTimeout(() => resolve(), 3500));';
  if (native) {
    const bind = '  const channel = entry?.bindPlaytest?.(';
    assert(delayedProject.files['/src/start.ts'].includes(bind));
    delayedProject.files['/src/start.ts'] = delayedProject.files['/src/start.ts']
      .replace('export function start', 'export async function start').replace(bind, delay + '\n' + bind);
    for (const [name, text] of Object.entries(delayedProject.files)) {
      assert.equal(typeof text, 'string');
      const filename = path.join(project, name);
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, text);
    }
  } else {
    assert.equal(delayedProject.files['/src/start.ts'].trim(), "export { start } from './App';");
    delayedProject.files['/src/start.ts'] = `import { start as run } from './App';
export async function start(ctx: Parameters<typeof run>[0]) {
${delay}
  return run(ctx);
}`;
    await writeFile(project, JSON.stringify(delayedProject));
  }
  await writeFile(input, JSON.stringify(hasInputScript ? { actions: [{ key: 'Space', holdSteps: 3, waitSteps: 5 }] }
    : { steps: [ { steps: 3, input: [{ action: 'increment', pressed: true }] },
      { steps: 5, input: [{ action: 'increment', pressed: false }] } ] }));
  const args = ['record', project, '--site', site, '--input', input, '--out', independent];
  if (native) args.push('--entry', 'src/start.ts');
  const captured = command(...args);
  assert.equal(captured.schemaVersion, 7);
  assert.equal(command('frame', 'query', independent, '--step', '1', '--field', '/count').value, 1);
  assert.equal(command('verify', independent).sourceTimelineSha256, captured.sourceTimelineSha256);
  console.log('Recorded and verified a v1 archive after delayed Store binding', { renderer, through: captured.committedThrough });
} finally {
  await browser?.close();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
}
