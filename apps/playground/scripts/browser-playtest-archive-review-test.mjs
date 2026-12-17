import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { PLAYTEST_SCHEMA_VERSION, PlaytestArchive } from '@godot-js/engine/playtest/archive';
import { contract, createPortableFixture, frame } from '../../../packages/engine/test/fixtures/portable-record.mjs';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { bundlePlaytestReplay } from '../../../scripts/playtest-archive.mjs';
import { launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const output = await mkdtemp(join(tmpdir(), 'archive-review-'));
const file = name => join(output, name + '.godotrecord');
const sha = async name => createHash('sha256').update(await readFile(file(name))).digest('hex');
const player = join(output, 'bundle', 'player');
const server = createStaticServer(player);
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const feedbackId = randomUUID();

function tick(step, count) {
  const times = [0, 10, 10, 250, 950];
  const deltaMs = times[step] - times[step - 1];
  return { ...frame(step, { count }), kind: deltaMs ? 'tick' : 'input-only', deltaMs,
    inputTimeMs: 200 * step, simulationStep: step === 1 ? 1 : step - 1, simulationTimeMs: times[step] };
}
async function fixtures() {
  const db = new DatabaseSync(file('A'));
  const archive = await createPortableFixture(adaptPlaytestDatabase(db), PLAYTEST_SCHEMA_VERSION,
    { contract: { ...contract, inputFrames: true, variableDelta: true } });
  archive.append('original', [1, 2, 3, 4].map(n => tick(n, n)));
  archive.finish('original', 'complete');
  archive.forkAndAppendFirst('alternate', 'original', 1, tick(2, 102));
  archive.append('alternate', [tick(3, 103), tick(4, 104)]);
  archive.finish('alternate', 'complete');
  archive.checkoutBranch('original');
  const alternate = archive.frameTarget('alternate', 2);
  archive.addFeedback('alternate', 2, 'A feedback', alternate.frameId, feedbackId);
  archive.setExportedPlayhead(alternate);
  await archive.validatePortable();
  await bundlePlaytestReplay(archive, { out: join(output, 'bundle'), playerCapture: true, previewBase: origin });
  const original = archive.frameTarget('original', 2);
  db.close();
  for (const name of ['B', 'missing', 'damaged', 'wrong']) {
    await copyFile(file('A'), file(name));
    const other = new DatabaseSync(file(name));
    if (name === 'B') PlaytestArchive.open(adaptPlaytestDatabase(other))
      .updateFeedback('alternate', 2, 'B feedback', feedbackId, alternate.frameId);
    if (name === 'wrong') other.exec("UPDATE header SET json=json_set(json, '$.artifactId', '" + '9'.repeat(64) + "')");
    if (name === 'missing') other.exec("DELETE FROM assets WHERE path LIKE 'packs/%'");
    if (name === 'damaged') other.exec("DROP TABLE export_playhead; UPDATE archive_checkout SET timeline='missing'");
    other.close();
  }
  const empty = new DatabaseSync(file('empty'));
  await createPortableFixture(adaptPlaytestDatabase(empty), PLAYTEST_SCHEMA_VERSION);
  empty.close();
  return { original, alternate };
}

let browser;
try {
  const { original, alternate } = await fixtures();
  const source = await sha('A');
  // Inspect the post-import bytes in another worker only while the player has released its OPFS handles.
  await build({ entryPoints: [fileURLToPath(import.meta.resolve('@godot-js/engine/playtest/browser-store'))],
    bundle: true, format: 'esm', platform: 'browser', outfile: join(player, 'inspect.js') });
  browser = await launchBrowser({ browser: 'chromium', headless: true });
  const context = await browser.newContext();
  const errors = [];
  const open = async () => {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin);
    await page.click('#archive-open');
    await page.waitForSelector('#archive-controls:not([disabled])');
    return page;
  };
  const page = await open();
  const get = name => page.locator('#archive-' + name);
  const copies = () => get('copy').locator('option').count();
  const act = async (name, error = false) => {
    await get(name).click();
    await page.waitForSelector('#archive-controls:not([disabled])');
    assert.equal(await get('status').getAttribute('data-error') !== null, error, await get('status').innerText());
  };
  const importFile = async (name, error = false) => {
    await get('file').setInputFiles(file(name));
    await act('import', error);
  };
  const checkFrame = async count => {
    await page.waitForFunction(count => {
      const state = document.querySelector('#archive-state').textContent;
      return state && JSON.parse(state).store.count === count;
    }, count);
  };
  const inspect = async id => page.evaluate(async id => {
    const { BrowserPlaytestStore } = await import('/inspect.js');
    const store = new BrowserPlaytestStore(new Worker('./playtest-archive.worker.js', { type: 'module' }));
    try {
      const launch = await (await fetch('./launch.json')).json();
      const { summary } = await store.reopenFullArchive(id, launch);
      const wrong = await store.reopenFullArchive(id, { ...launch, buildKey: '0'.repeat(64) }).then(() => null, e => e.code);
      if (wrong !== 'invalid_identity') throw Error('Current copy skipped build validation');
      const hash = await crypto.subtle.digest('SHA-256', await (await store.export()).arrayBuffer());
      return { hash: [...new Uint8Array(hash)], revision: summary.revision };
    } finally { store.close(); }
  }, id);

  await importFile('A');
  await checkFrame(102);
  assert(await get('continue').isHidden(), 'Ordinary players do not grant continuation');
  assert(await get('export').isHidden());
  const first = await get('copy').inputValue();
  assert.equal(await get('route').inputValue(), 'alternate');
  assert.equal(await get('feedback').innerText(), 'A feedback');
  // The same-origin fixture cannot start an engine. Reading and playback still work.
  await act('preview', true);
  assert.match(await get('status').innerText(), /原画面不可用/);
  await get('previous').click();
  await checkFrame(1);
  await get('next').click();
  await checkFrame(102);
  await get('rate').selectOption('5');
  await get('play').click();
  await checkFrame(104);
  await get('stop').click();
  await checkFrame(0);
  await get('exit').click();
  const before = await inspect(first);
  await get('open').click();
  await page.waitForSelector('#archive-controls:not([disabled])');
  await act('reopen');
  await checkFrame(4); // No exported playhead in a reopened copy. Original is active.
  await page.locator('#archive-controls summary').click();
  await get('feedback-id').fill(feedbackId);
  await importFile('B', true);
  await get('timeline').fill('alternate');
  await get('frame-id').fill(original.frameId);
  await importFile('B', true);
  await get('frame-id').fill(alternate.frameId);
  await get('run-id').fill('wrong-run');
  await importFile('B', true);
  await get('run-id').fill('');
  await importFile('missing', true);
  await importFile('wrong', true);
  await act('refresh');
  assert.equal(await copies(), 1);
  await checkFrame(4);
  await get('frame-id').fill('');
  await importFile('B');
  await checkFrame(102);
  assert.equal(await get('feedback').innerText(), 'B feedback');
  const second = await get('copy').inputValue();
  await get('copy').selectOption(first);
  await act('reopen');
  assert.equal(await get('feedback').innerText(), 'A feedback');
  await get('feedback-id').fill('');
  await get('frame-id').fill('initial:wrong-run');
  await get('copy').selectOption(second);
  await act('reopen', true);
  assert.match(await get('current').innerText(), new RegExp(first.slice(1)));
  await get('frame-id').fill('initial:fixture-run');
  await act('reopen');
  await checkFrame(0);
  await get('frame-id').fill('');
  await get('timeline').fill('');
  await importFile('empty');
  assert.equal(await get('play').isDisabled(), true);
  assert.match(await get('position').innerText(), /第 0 \/ 0 步/);
  await importFile('damaged', true);
  assert.match(await get('status').innerText(), /请选择要浏览的时间线/);
  assert.equal(await get('playback').isVisible(), false);
  await get('route').selectOption('alternate');
  await checkFrame(104);
  await importFile('A');
  assert.equal(await copies(), 5);
  assert.notEqual(await get('copy').inputValue(), first);
  const other = await open();
  assert.match(await other.locator('#archive-status').innerText(), /占用/);
  await get('exit').click();
  await other.click('#archive-refresh');
  await other.waitForSelector('#archive-controls:not([disabled])');
  await other.locator('#archive-copy').selectOption(first);
  await other.click('#archive-reopen');
  await other.waitForSelector('#archive-controls:not([disabled])');
  assert.equal(await other.locator('#archive-copy option').count(), 5);
  assert.equal(JSON.parse(await other.locator('#archive-state').innerText()).store.count, 4);
  await other.click('#archive-exit');
  assert.deepEqual(await inspect(first), before);
  assert.equal(await sha('A'), source);
  assert.deepEqual(errors, []);
  console.log('PASS archive review, Chromium', browser.version());
} finally {
  await browser?.close();
  server.close();
  await rm(output, { recursive: true, force: true });
}
