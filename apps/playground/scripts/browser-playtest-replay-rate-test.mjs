import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const out = path.resolve(option('--out', '.artifacts/playtest-replay-rate'));
// Compile the older project with the same pinned preview runtime as the editor.
const legacyTemplate = option('--legacy-template', undefined);
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
await mkdir(out, { recursive: true });
const record = (template, input, source) => JSON.parse(execFileSync(process.execPath, [cli, 'record', template,
  '--site', site, '--input', input, '--out', source], { encoding: 'utf8', timeout: 120_000 })).committedThrough;
const source = path.join(out, 'platform.godotrecord'), input = path.join(out, 'input.json');
await writeFile(input, JSON.stringify({ steps: [
  { steps: 1, input: [{ action: 'jump', pressed: true }] }, { steps: 74 },
  { steps: 1, input: [{ action: 'jump', pressed: false }] }, { steps: 100 },
] }));
const last = record(path.join(site, 'playtest/platform-template.json'), input, source);
assert.equal(last, 176);
let legacy;
if (legacyTemplate) {
  legacy = path.join(out, 'legacy.godotrecord');
  const legacyInput = path.join(out, 'legacy-input.json');
  await writeFile(legacyInput, JSON.stringify({ steps: [{ steps: 60 }] }));
  assert.equal(record(legacyTemplate, legacyInput, legacy), 60);
}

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
  browser = await launchBrowser({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const control = name => page.locator('#playtest-' + name);
  const unwrap = response => {
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.result;
  };
  const call = (method, input) => page.evaluate(({ method, input }) => globalThis.godotPlayground[method](input), { method, input });
  async function open(file) {
    if (!(await control('dialog').evaluate(dialog => dialog.open))) await control('toggle').click();
    await control('file').setInputFiles(file);
    await control('open').click();
    await page.waitForFunction(() => !document.getElementById('playtest-open').disabled
      && document.getElementById('playtest-status').textContent.includes('归档已打开'), undefined, { timeout: 60_000 });
    return { archiveId: unwrap(await call('get_playtest_archive')).archiveId };
  }
  async function fromStep(address) {
    const parked = unwrap(await call('seek_playtest_frame', { ...address, timeline: 'original', step: 8 }));
    assert(parked.parked, JSON.stringify(parked));
    return { ...address, timeline: parked.timeline, ...parked.parked };
  }
  async function play(from, rate, nextRate) {
    const played = await page.evaluate(async ({ from, rate, nextRate }) => {
      const api = globalThis.godotPlayground, address = { archiveId: from.archiveId };
      const rates = [];
      let change, stale, competing;
      const subscription = api.subscribe_playtest_replay_state(address, state => {
        if (!state || !['playing', 'buffering'].includes(state.status)) return;
        rates.push(state.rate);
        if (nextRate === undefined || change || state.verifiedThrough < 16) return;
        const { replayId } = state;
        change = api.set_playtest_replay_rate({ ...address, replayId, rate: nextRate });
        stale = api.set_playtest_replay_rate({ ...address, replayId: 'stale', rate: nextRate });
        competing = api.set_playtest_replay_rate({ ...address, replayId, rate: 3 });
      });
      if (!subscription.ok) throw Error(JSON.stringify(subscription));
      try {
        const started = performance.now();
        const reply = await api.resume_playtest_replay({ ...from, rate });
        return { reply, ms: performance.now() - started, rates, finalRate: api.get_playtest_replay_rate(address),
          change: await change, stale: await stale, competing: await competing };
      } finally { subscription.result.unsubscribe(); }
    }, { from, rate, nextRate });
    return { ...played, replay: unwrap(played.reply), finalRate: unwrap(played.finalRate) };
  }

  await page.goto(origin(editor));
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  const address = await open(source);
  assert.deepEqual(unwrap(await call('get_playtest_replay_rate', address)), { ...address, replayId: null, rate: 1, supported: null });
  const expected = unwrap(await call('read_playtest_frame', { ...address, timeline: 'original', step: last }));
  const results = [];
  for (const [rate, nextRate] of [[0.5], [2], [0.5, 2]]) {
    const result = await play(await fromStep(address), rate, nextRate);
    assert.equal(result.replay.verification.outcome, 'verified', JSON.stringify(result.replay));
    assert.equal(result.replay.verification.verifiedThrough, last);
    assert.equal(result.replay.parked.frameId, expected.frameId);
    assert.equal(result.replay.rate, nextRate ?? rate);
    assert.equal(result.finalRate.rate, nextRate ?? rate);
    assert.equal(result.finalRate.supported, true);
    assert(result.rates.includes(rate));
    const observed = JSON.parse(await control('evidence').textContent());
    assert.deepEqual(observed.store, expected.frame.store);
    assert.deepEqual(observed.native, expected.frame.native);
    results.push(result);
  }
  const [slow, fast, changed] = results;
  assert(slow.ms > fast.ms * 1.5, JSON.stringify({ slow: slow.ms, fast: fast.ms }));
  assert(results.every(result => result.replay.verification.source.sha256 === slow.replay.verification.source.sha256));
  assert.equal(unwrap(changed.change).rate, 2);
  assert.equal(changed.stale.error.code, 'not_ready');
  assert.equal(changed.competing.error.code, 'busy');
  assert(changed.rates.includes(2));

  let legacyRate;
  if (legacy) {
    const old = await open(legacy);
    const from = await fromStep(old);
    const unsupported = await call('resume_playtest_replay', { ...from, rate: 2 });
    assert.equal(unsupported.error?.code, 'unsupported', JSON.stringify(unsupported));
    const replay = await play(from, undefined, 2);
    assert.equal(replay.replay.verification.outcome, 'verified');
    assert.equal(replay.change.error.code, 'unsupported');
    assert.equal(replay.finalRate.rate, 1);
    assert.equal(replay.finalRate.supported, false);
    legacyRate = replay.finalRate;
  }
  const report = { slow, fast, changed, legacyRate };
  await writeFile(path.join(out, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ slowMs: slow.ms, fastMs: fast.ms, changedMs: changed.ms, verifiedThrough: last, legacyRate }));
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
