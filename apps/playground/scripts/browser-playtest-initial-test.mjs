import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PlaytestArchive, playtestDigest } from '@godot-js/engine/playtest/archive';
import { bundlePlaytestReplay, readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { publishPlaytestArchive } from '../../../scripts/playtest-record-output.mjs';
import { launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const input = option('--archive');
if (!input) throw Error('Pass --archive with a native template recording');
const root = path.resolve(option('--out') ?? '.artifacts/playtest-initial');
const zero = path.join(root, 'initial.godotrecord'), out = path.join(root, 'bundle');
await mkdir(root, { recursive: true });
const source = await readPlaytestArchive(input);
try {
  await publishPlaytestArchive(zero, async database => {
    const empty = PlaytestArchive.create(database, source.archive.header);
    empty.setProject(source.archive.project());
    await source.archive.validatePortable({ onAsset: asset => empty.addAsset(asset) });
    empty.finish('original', 'complete');
    await empty.validatePortable();
  });
} finally { source.close(); }

const serve = name => createStaticServer(path.join(out, name));
const player = serve('player'), preview = serve('preview');
const origin = server => 'http://127.0.0.1:' + server.address().port;
const servers = [player, preview];
await Promise.all(servers.map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
let browser;
try {
  const { archive, close } = await readPlaytestArchive(zero);
  const options = { out, playerCapture: true, previewBase: origin(preview) };
  let bundle;
  try {
    assert.equal(archive.paths()[0].through, 0);
    await assert.rejects(bundlePlaytestReplay(archive, options), /--initial-only/);
    await assert.rejects(bundlePlaytestReplay(archive, { ...options, initialOnly: true, onlineFeedback: true }), /--initial-only/);
    bundle = await bundlePlaytestReplay(archive, { ...options, initialOnly: true });
    assert.equal(bundle.startAsset.frameId, 'initial:' + archive.header.recordingRun.runId);
  } finally { close(); }
  const document = await readFile(path.join(bundle.player, 'initial.json'));
  assert.equal(await playtestDigest(document), bundle.startAsset.sha256);
  const initial = JSON.parse(document);
  assert(initial.project.files && !initial.frames && !initial.feedback);
  browser = await launchBrowser({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  await page.addInitScript(artifact => {
    localStorage.setItem('godotai.playtest.save/1:' + artifact, '{"slot":99}');
    const post = Worker.prototype.postMessage;
    window.writes = [];
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message?.op === 'append') window.writes.push(message.from);
      return post.call(this, message, ...rest);
    };
  }, initial.artifactId);
  const start = async mode => {
    await page.goto(origin(player));
    await page.locator('#player-mode').selectOption(mode);
    await page.locator('#start-capture').click();
    await page.waitForFunction(() => document.querySelector('#status').dataset.state ||
      document.querySelector('#status').textContent.includes('无法开始'), undefined, { timeout: 90_000 });
    return page.locator('#status').evaluate(el => ({ ...el.dataset, text: el.textContent }));
  };
  await page.route('**/initial.json', route => route.fulfill({ body: '{}', contentType: 'application/json' }), { times: 1 });
  const corrupted = await start('all');
  assert.match(corrupted.text, /无法开始/);
  assert.equal(await page.locator('#viewport').isVisible(), false);
  // A freshly hashed but incompatible initial state must also fail the runtime comparison.
  const changed = structuredClone(initial);
  changed.initial.store.unexpected = true;
  const body = Buffer.from(JSON.stringify(changed));
  const launch = JSON.parse(await readFile(path.join(bundle.player, 'launch.json')));
  launch.startAsset.bytes = body.length;
  launch.startAsset.sha256 = await playtestDigest(body);
  await page.route('**/launch.json', route => route.fulfill({ json: launch }));
  await page.route('**/initial.json', route => route.fulfill({ body, contentType: 'application/json' }));
  const mismatch = await start('all');
  assert.match(mismatch.text, /初始状态、KV/);
  await page.unroute('**/launch.json');
  await page.unroute('**/initial.json');
  const unrecorded = await start('off');
  assert.equal(unrecorded.state, 'playing-unrecorded', unrecorded.text);
  assert.equal(unrecorded.initialVerified, 'true');
  const playing = await start('all');
  assert.equal(playing.state, 'playing', playing.text);
  assert.equal(playing.initialVerified, 'true');
  await page.waitForTimeout(700);
  assert.deepEqual(await page.evaluate(() => window.writes), []);
  await page.frameLocator('#viewport iframe').locator('canvas').first().click();
  await page.keyboard.press('Space');
  await page.waitForFunction(() => window.writes.length > 0, undefined, { timeout: 30_000 });
  const first = await page.evaluate(() => window.writes[0]);
  assert.equal(first, 1);
  const result = { input, zero, start: bundle.startAsset, unrecorded, playing, corrupted, mismatch,
    seededStorage: initial.initial.storage !== undefined, first, beforeInput: 0 };
  await writeFile(path.join(root, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} finally {
  await browser?.close();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
}
