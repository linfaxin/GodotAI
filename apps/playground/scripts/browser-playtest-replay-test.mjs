import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {build} from 'esbuild';
import {launchBrowser} from './browser-harness.mjs';

export async function verifyReplayHtml(browser, filename, {file = false, image = false, expected} = {}) {
  const bytes = await readFile(filename);
  const server = file ? undefined : createServer((request, response) => {
    if (request.url !== '/replay.html') { response.writeHead(404).end(); return; }
    response.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'X-Content-Type-Options': 'nosniff'});
    response.end(bytes);
  });
  if (server) await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = server ? `http://127.0.0.1:${server.address().port}/replay.html` : pathToFileURL(filename).href;
  const context = await browser.newContext({offline: file});
  const requests = [], failures = [];
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    page.on('request', request => requests.push(request.url()));
    page.on('pageerror', error => failures.push(error.message));
    await page.goto(url);
    await page.locator('#viewer').waitFor({state: 'visible'});
    const clip = JSON.parse(await page.locator('#record').textContent());
    if (expected?.clip) assert.deepEqual(clip, expected.clip);
    const {first, last, anchor} = clip.range;
    assert.equal(await page.locator('#step-slider').inputValue(), String(anchor));
    assert.equal(await page.locator('#feedback-panel').isVisible(), !!(expected?.feedback ?? clip.feedback));
    assert.equal(await page.locator('#feedback').textContent(), expected?.feedback ?? clip.feedback?.text ?? '');
    assert.equal(await page.locator('#feedback *').count(), 0);
    if (expected?.anchor !== undefined) assert.equal(anchor, expected.anchor);
    if (expected?.path !== undefined) assert.equal(clip.timeline.path, expected.path);
    if (expected?.frame) {
      assert.deepEqual(clip.frames.find(entry => entry.step === expected.frame.step)?.input, expected.frame.input);
    }
    if (image) {
      const captured = await page.locator('#png').evaluate(async element => {
        await element.decode();
        return {width: element.naturalWidth, height: element.naturalHeight};
      });
      assert(captured.width > 1 && captured.height > 1);
      assert.equal(clip.image.step, anchor);
      assert.notEqual(clip.image.runId, clip.originalRunId);
      assert(Number.isSafeInteger(clip.image.renderSerial) && clip.image.renderSerial > 0);
    } else assert.equal(await page.locator('#screen').isVisible(), false);
    await context.setOffline(true);
    if (first < anchor) {
      await page.locator('#previous').click();
      assert.equal(await page.locator('#step-slider').inputValue(), String(anchor - 1));
      assert.equal(await page.locator('#screen').isVisible(), false);
    }
    await page.locator('#step-slider').fill(String(first));
    assert.equal(await page.locator('#step-slider').inputValue(), String(first));
    if (expected?.stores) assert.deepEqual(JSON.parse(await page.locator('#store').textContent()), expected.stores.first);
    if (first < last) {
      await page.locator('#play').click();
      await page.waitForFunction(end => document.querySelector('#step-slider').value === String(end), last, {polling: 25});
    }
    if (expected?.stores) assert.deepEqual(JSON.parse(await page.locator('#store').textContent()), expected.stores.last);
    await page.evaluate(step => { location.hash = 'step=' + step; }, first);
    await page.waitForFunction(start => document.querySelector('#step-slider').value === String(start), first, {polling: 25});
    await page.evaluate(() => { location.hash = 'step=99999'; });
    await page.waitForFunction(() => document.querySelector('#notice').textContent.includes('不在导出范围'), undefined, {polling: 25});
    assert.equal(await page.locator('#step-slider').inputValue(), String(first));
    if (!file) {
      await context.setOffline(false);
      await page.waitForFunction(() => navigator.onLine);
      await page.goto('about:blank');
      await page.goto(url + '#step=' + last);
      await page.reload();
      await page.waitForFunction(end => document.querySelector('#step-slider').value === String(end), last, {polling: 25});
    }
    assert.equal(new URL(page.url()).protocol, file ? 'file:' : 'http:');
    if (!file) assert(requests.length > 0);
    assert(requests.every(request => request === url), JSON.stringify(requests));
    assert.deepEqual(failures, []);
    return {scheme: new URL(url).protocol, browser: browser.version(), sha256: createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length, first, last, anchor, image, subrequests: 0};
  } finally {
    await context.close();
    if (server) await new Promise(resolve => server.close(resolve));
  }
}

async function writeFixture(filename) {
  const result = await build({entryPoints: [fileURLToPath(new URL('../src/workbench/playtest-replay.ts', import.meta.url))],
    bundle: true, format: 'esm', platform: 'node', write: false});
  const {createPlaytestReplayHtml} = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const state = step => ({store: {step}, native: {x: step}, assertions: {reached: step > 2}});
  const feedback = '第二次跳跃没触发 </script><b>原样显示</b>';
  const hash = '1'.repeat(64);
  const html = await createPlaytestReplayHtml({
    version: 1, build: {buildKey: hash, artifactId: hash, releaseId: hash},
    originalRunId: 'original',
    timeline: {state: 'complete', path: 'branch', committedThrough: 3},
    range: {first: 0, last: 3, anchor: 2, tickRate: 60},
    feedback: {ownerPath: 'original', id: 1, step: 2, text: feedback}, baseline: state(0),
    frames: [1, 2, 3].map(step => ({step, ownerPath: step === 3 ? 'branch' : 'original', input: [], held: [],
      clock: {physicsFrame: step, iteration: step, rendersBeforeStep: step}, ...state(step)})),
  });
  await writeFile(filename, new Uint8Array(await html.arrayBuffer()));
  return {feedback, anchor: 2, path: 'branch'};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'godotai-playtest-html-'));
  const specified = process.argv.find((argument, index) => index > 1 && !argument.startsWith('--'));
  const filename = specified ? path.resolve(specified) : path.join(scratch, 'replay.html');
  const browser = await launchBrowser({headless: true, args: ['--no-sandbox']});
  try {
    const expected = specified ? undefined : await writeFixture(filename);
    const result = await verifyReplayHtml(browser, filename, {file: process.argv.includes('--file'),
      image: process.argv.includes('--image'), expected});
    console.log(JSON.stringify(result));
  } finally {
    await browser.close();
    await rm(scratch, {recursive: true, force: true});
  }
}
