import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const out = path.resolve(option('--out', '.artifacts/playtest-checkpoint-seek'));
const gameProbe = JSON.parse(await readFile(path.join(site,'manifest.json'),'utf8')).runtime.abi.gameProbe === 1;
const benchmark = process.argv.includes('--benchmark');
const takeoverOnly = process.argv.includes('--takeover-only');
const initialOnly = process.argv.includes('--initial-only');
const repetitions = Number(option('--samples', '5'));
assert(Number.isSafeInteger(repetitions) && repetitions > 0, 'Benchmark sample count must be a positive integer');
const fixture = option('--archive', undefined);
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
const command = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 180_000 }));
await mkdir(out, { recursive: true });
const input = path.join(out, 'input.json');
const archive = path.join(out, 'source.godotrecord');
if (fixture) await copyFile(path.resolve(fixture), archive);
else {
  await writeFile(input, JSON.stringify({ steps: [
    { steps: 8 }, { steps: 1, input: [{ action: 'increment', pressed: true }] },
    { steps: 1, input: [{ action: 'increment', pressed: false }] }, { steps: 50 },
  ] }));
  assert.equal(command('record', path.join(site, 'playtest/counter-template.json'), '--site', site, '--input', input, '--out', archive).committedThrough, 60);
}
const damaged = path.join(out, 'mismatch.godotrecord');
await copyFile(archive, damaged);
const db = new DatabaseSync(damaged);
try {
  assert.equal(db.prepare("UPDATE frames SET json=json_set(json,'$.assertions.validCount',json('false')) WHERE path='original' AND step=17").run().changes, 1);
} finally { db.close(); }
if (benchmark && command('inspect', archive).paths.find(timeline => timeline.id === 'original').through === 60) {
  await writeFile(input, JSON.stringify({ steps: Array.from({ length: 20 }, () => ({ steps: 117 })) }));
  assert.equal(command('step', archive, '--input', input, '--timeout', '150000').committedThrough, 2400);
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

const unwrap = reply => {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.result;
};
const call = (page, method, input) => page.evaluate(({ method, input }) => globalThis.godotPlayground[method](input), { method, input });
async function open(page, file) {
  const dialog = page.locator('#playtest-dialog');
  if (!await dialog.evaluate(value => value.open)) await page.locator('#playtest-toggle').click();
  const input = page.locator('#playtest-file');
  await input.setInputFiles(file);
  unwrap(await input.evaluate(element => globalThis.godotPlayground.open_playtest_archive({ file: element.files[0] })));
  const { archiveId } = unwrap(await call(page, 'get_playtest_archive'));
  return { archiveId, timeline: 'original' };
}
async function tab(browser, flags = '', playtestCheckpointSeek) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.setDefaultTimeout(90_000);
  if (playtestCheckpointSeek !== undefined) await page.route('**/preview-config.json', route =>
    route.fulfill({ json: { previewOrigin: origin(preview), playtestCheckpointSeek } }));
  await page.goto(origin(editor) + '/' + flags);
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  return page;
}
function restored(result, step) {
  assert.equal(result.parked?.step, step, JSON.stringify(result));
  assert.equal(result.verification.outcome, 'suffix-verified');
  assert.equal(result.verification.restoredFrom, step);
  assert.equal(result.verification.recoveryEvidence.targetReadback.kind, 'checkpoint');
  assert.equal(result.verification.recoveryEvidence.replayed, null);
}

// Read the actual panel publication. A host seek here would replace the run under test.
async function panelPosition(page, address, step) {
  await page.waitForFunction(step => !document.querySelector('#playtest-takeover').disabled
    && document.querySelector('#playtest-step').valueAsNumber === step
    && JSON.parse(document.querySelector('#playtest-evidence').textContent || '{}').step === step, step);
  const {results: [frame]} = unwrap(await call(page, 'read_playtest_store_plan', {
    archiveId: address.archiveId, tasks: [{op: 'evidence', at: {timeline: address.timeline, step}}],
  }));
  assert(frame.ok, JSON.stringify(frame));
  const results = frame.observations.filter(note => note.kind === 'replay-result').map(note => note.data);
  const [verification] = results;
  assert.equal(verification?.frameId, frame.frameId, JSON.stringify(results));
  const shown = JSON.parse(await page.locator('#playtest-evidence').textContent());
  assert.equal(shown.frameId, frame.frameId);
  return {parked: {step, frameId: frame.frameId, runId: verification.run.runId}, verification, results, shown};
}

// Hold the actual read so Playwright cannot silently wait for a completed seek before clicking.
async function holdRead(page, op, step, select) {
  await page.evaluate(({ op, step }) => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (request, ...args) {
      if (request?.op !== op || request.step !== step) return send.call(this, request, ...args);
      Worker.prototype.postMessage = send;
      globalThis.releaseFrame = () => {
        delete globalThis.releaseFrame;
        send.call(this, request, ...args);
      };
    };
  }, { op, step });
  await select();
  await page.waitForFunction(() => !!globalThis.releaseFrame);
}

async function queueResume(page, step, select) {
  const control = name => page.locator('#playtest-' + name);
  await holdRead(page, 'frame-target', step, select);
  assert(await control('resume').isEnabled());
  await control('resume').click();
  assert.equal(await control('resume').textContent(), '取消待播');
  assert(await control('export').isDisabled());
  assert(await control('takeover').isDisabled());
  assert(await control('note').isDisabled());
}

async function checkPanel(page, address) {
  const control = name => page.locator('#playtest-' + name);
  const queueSlider = () => queueResume(page, 8, () => control('view-slider').fill('8'));
  const pausedAt = step => page.locator(`#playtest-view-position[data-status="paused"][data-step="${step}"]`).waitFor();
  async function releaseAndCheckResume() {
    await page.evaluate(() => globalThis.releaseFrame());
    const end = await panelPosition(page, address, 60);
    const resumes = end.results.filter(row => row.phase === 'resume' && row.run?.runId === end.parked.runId);
    assert.deepEqual(resumes.map(row => row.recoveryEvidence.replayed), [{first: 9, last: 60}]);
    assert.equal(end.verification.restoredFrom, 8);
    assert.equal(end.verification.verifiedThrough, 60);
    assert.equal(end.shown.store.count, 1);
    await control('toggle').click();
    assert(await control('export').isEnabled());
    return end;
  }
  const seek = async step => {
    await control('step').fill(String(step));
    await control('seek').click();
    const result = await panelPosition(page, address, step);
    restored(result, step);
    return result;
  };
  const first = await seek(7);
  assert.equal(first.shown.store.count, 0);
  await queueSlider();
  await control('resume').click();
  await page.evaluate(() => globalThis.releaseFrame());
  const moved = await panelPosition(page, address, 8);
  restored(moved, 8);
  assert.equal(moved.shown.store.count, 0);
  assert.notEqual(moved.parked.frameId, first.parked.frameId);
  assert.equal(moved.parked.runId, first.parked.runId);
  assert.equal(moved.verification.inPlace, true);

  // Supersede step 9 both before staging and while loading its history.
  const slider = control('view-slider');
  for (const [op, key, step] of [['frame-target', 'ArrowRight', 10], ['checkpoint-store-history', 'ArrowLeft', 8]]) {
    await holdRead(page, op, 9, () => slider.press(key));
    await slider.press(key);
    assert.equal(await slider.inputValue(), String(step));
    await page.evaluate(() => globalThis.releaseFrame());
    await page.waitForFunction(() => !document.querySelector('#playtest-step').disabled);
    assert(await control('takeover').isEnabled(), await control('status').textContent());
    const latest = await panelPosition(page, address, step);
    assert.equal(latest.parked.runId, first.parked.runId);
    assert.equal(latest.verification.inPlace, true);
  }
  console.log('Overlapping panel scrubs kept the last target and the original preview');

  await seek(7);
  await queueSlider();
  const end = await releaseAndCheckResume();
  assert.equal(end.parked.runId, moved.parked.runId);

  await control('step').fill('7');
  await control('view').click();
  await pausedAt(7);
  await queueSlider();
  await control('resume').click();
  assert(await control('export').isEnabled());
  await control('resume').click();
  assert(await control('export').isDisabled());
  await control('view-slider').fill('6');
  await page.evaluate(() => globalThis.releaseFrame());
  await pausedAt(6);
  assert.equal(await control('resume').textContent(), '继续原输入');
  assert(await control('export').isEnabled());
  await queueSlider();
  const fromView = await releaseAndCheckResume();
  assert.notEqual(fromView.parked.runId, end.parked.runId);
  console.log('Resumed once from both delayed panel seeks and discarded cancelled and superseded clicks');

  // Queue both requests before the first one publishes, at the same coordinate.
  const host = unwrap(await page.evaluate(address => {
    const slider = document.querySelector('#playtest-view-slider');
    slider.value = '11';
    slider.dispatchEvent(new Event('input'));
    slider.dispatchEvent(new Event('change'));
    return globalThis.godotPlayground.scrub_playtest_replay({...address, step: 11});
  }, address));
  assert.equal(host.verification.outcome, 'verified');
  assert.deepEqual(host.verification.recoveryEvidence.replayed, {first: 1, last: 11});
  const mixed = await panelPosition(page, address, 11);
  assert.deepEqual(mixed.results.map(row => row.outcome), ['verified', 'suffix-verified']);
  assert.equal(mixed.results[1].restoredFrom, 11);
  console.log('Panel reused its checkpoint run through resume and kept host scrubs independent');
  const selected = await seek(12);
  const { parked } = unwrap(await call(page, 'get_playtest_replay_state', address));
  // In-place parking has a position ID as well as a frame and run. It must survive takeover.
  assert(Number.isSafeInteger(parked.positionId) && parked.positionId > 0);
  assert.deepEqual(parked, { ...selected.parked, positionId: parked.positionId });
  return { ...selected, parked };
}

async function checkTakeover(page, address, takeover, fromHost) {
  restored(takeover, 12);
  assert.equal(await page.locator('#preview iframe').count(), 1);
  const continuation = call(page, 'continue_playtest_from_frame', { ...address, step: 12, mode: 'fork' });
  await Promise.race([
    page.waitForFunction(runId => globalThis.godotPlayground.get_playtest_archive().result?.capture?.runId === runId,
      takeover.parked.runId, { timeout: 120_000 }).catch(async error => {
      throw Error('Waiting for the parked run to accept takeover: ' + await page.locator('#playtest-status').textContent(), { cause: error });
    }),
    continuation.then(result => { throw Error('Takeover completed before player input: ' + JSON.stringify(result)); }),
  ]);
  const playback = unwrap(await call(page, 'get_playtest_replay_state', address));
  // Both panel and host now publish a shared replay. A bare seek in the
  // takeover-only fixture still has no preceding playback to publish.
  if (!takeoverOnly) {
    assert.equal(playback?.status, 'paused');
    assert.deepEqual(playback.parked, takeover.parked);
  }
  else assert.equal(playback, null);
  await page.locator('#preview iframe').contentFrame().locator('canvas').focus();
  await page.keyboard.press('Space');
  const written = unwrap(await continuation);
  assert.equal(written.runId, takeover.parked.runId);
  assert.equal(written.source.frameId, takeover.parked.frameId);
  assert.equal(written.range.last, 13);
  assert.notEqual(written.timeline, 'original');
  assert.equal(unwrap(await call(page, 'get_playtest_replay_state', address)), null);

  const recording = unwrap(await call(page, 'get_playtest_archive'));
  const capture = recording.capture;
  assert(capture, JSON.stringify(recording));
  unwrap(await call(page, 'finish_playtest_capture', { archiveId: address.archiveId, ...capture }));
  assert.equal(unwrap(await call(page, 'get_playtest_replay_state', address)), null);
  const branched = path.join(out, fromHost ? 'host-branched.godotrecord' : 'branched.godotrecord');
  const dialog = page.locator('#playtest-dialog');
  if (!await dialog.evaluate(value => value.open)) await page.locator('#playtest-toggle').click();
  const download = page.waitForEvent('download', { timeout: 60_000 });
  await page.locator('#playtest-export').click();
  await (await download).saveAs(branched);
  const at = (step, timeline = 'original', file = branched) =>
    command('frame', 'evidence', file, '--timeline', timeline, '--step', String(step));
  const pressed = at(9).frame;
  assert.equal(pressed.store.count, 1);
  assert.deepEqual(pressed.held, ['increment']);
  assert.deepEqual(at(10).frame.held, []);
  const original = at(13);
  assert.equal(original.frameId, at(13, 'original', archive).frameId);
  assert.equal(original.frame.store.count, 1);
  assert.equal(at(13, written.timeline).frame.store.count, 2);
  assert.equal(command('verify', branched, '--timeline', written.timeline).ok, true);
}

async function checkInitialFork(page, address) {
  const control = name => page.locator('#playtest-' + name);
  const waitForView = step => page.waitForFunction(step => {
    const view = document.querySelector('#playtest-view-position');
    return view.dataset.step === String(step) && !document.querySelector('#playtest-takeover').disabled;
  }, step).catch(async error => {
    throw Error('Waiting for a drawn frame at ' + step + ': ' + await control('status').textContent(), { cause: error });
  });
  const captureReady = () => page.waitForFunction(() => !!globalThis.godotPlayground.get_playtest_archive().result?.capture &&
    !document.querySelector('#playtest-dialog').open).catch(async error => {
    throw Error('Waiting for initial capture: ' + await control('status').textContent(), { cause: error });
  });
  const archiveState = async () => unwrap(await call(page, 'get_playtest_archive'));
  await control('view-stop').click();
  await waitForView(0);
  assert(await control('continue-here').isDisabled());
  const initialId = await control('view-position').getAttribute('data-frame-id');
  assert.match(initialId, /^initial:/);
  const before = await archiveState();
  await control('takeover').click();
  await captureReady();
  await control('toggle').click();
  await control('abandon-takeover').click();
  await waitForView(0);
  const aborted = await archiveState();
  assert.equal(aborted.capture, undefined);
  // This full archive starts at zero. A refreshed summary also supplies the visible start.
  assert.deepEqual(aborted.paths, before.paths.map(route => ({ visibleStart: 0, ...route })));
  assert.equal(await control('view-position').getAttribute('data-frame-id'), initialId);
  console.log('Returned to the same initial frame after cancelling before input');

  const started = call(page, 'continue_playtest_from_frame', { ...address, step: 0, mode: 'fork' });
  await Promise.race([
    captureReady(),
    started.then(result => { throw Error('Initial fork settled before input: ' + JSON.stringify(result)); }),
  ]);
  await page.locator('#preview iframe').contentFrame().locator('canvas').focus();
  await page.keyboard.press('Space');
  const written = unwrap(await started);
  assert.equal(written.recovery.basis, 'initial');
  assert.equal(written.range.last, 1);
  assert.equal(written.source.frameId, initialId);
  assert.notEqual(written.timeline, address.timeline);
  await control('capture-history').evaluate(element => { element.open = true; });
  await page.waitForFunction(() => !!document.querySelector('#playtest-capture-history-data').textContent);
  await control('capture-history-step').evaluate(element => {
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (request, ...args) {
      if (request.op !== 'capture-frame') return send.call(this, request, ...args);
      Worker.prototype.postMessage = send;
      globalThis.rejectHistory = () => this.dispatchEvent(new MessageEvent('message', {
        data: { id: request.id, code: 'busy', error: 'Playtest archive queue is full' },
      }));
    };
    element.value = '1';
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await control('toggle').click();
  assert(await control('finish-view').isDisabled());
  await page.evaluate(() => globalThis.rejectHistory());
  await control('capture-history-status').filter({ hasText: '请重新选帧' }).waitFor({ state: 'attached' });
  assert(await control('finish-view').isDisabled());
  await control('capture-history-step').evaluate(element => {
    element.value = '1';
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await control('finish-view').click();
  await waitForView(1);
  const closed = await archiveState();
  assert.equal(closed.capture, undefined);
  assert.equal(await control('path').inputValue(), written.timeline);
  assert.equal(closed.paths.find(path => path.id === written.timeline).cut, 0);
  assert.equal(closed.paths.find(path => path.id === address.timeline).through, before.paths.find(path => path.id === address.timeline).through);
  console.log('Cancelled an empty initial fork, wrote the new first frame and reviewed its selected committed frame');
}

let browser;
try {
  browser = await launchBrowser({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  if (benchmark) {
    const pages = await Promise.all([0, 1].map(value => tab(browser, '?playtestCheckpointSeek=' + value)));
    const addresses = await Promise.all(pages.map(page => open(page, archive)));
    const samples = [];
    const failures = [];
    for (const step of [12, 1200, 2200]) {
      for (let repeat = 0; repeat < repetitions; repeat++) {
        for (const index of repeat % 2 ? [1, 0] : [0, 1]) {
          const strategy = index ? 'checkpoint' : 'replay';
          const page = pages[index];
          await page.bringToFront();
          const { reply, parkedMs, elapsedMs } = await page.evaluate(async input => {
            const panel = document.getElementById('playtest-evidence');
            let parkedMs;
            const observer = new MutationObserver(() => {
              if (JSON.parse(panel.textContent).step === input.step) parkedMs ??= performance.now() - start;
            });
            observer.observe(panel, { childList: true });
            const start = performance.now();
            try {
              const reply = await globalThis.godotPlayground.seek_playtest_frame(input);
              return { reply, parkedMs, elapsedMs: performance.now() - start };
            } finally { observer.disconnect(); }
          }, { ...addresses[index], step });
          if (!reply.ok || reply.result.parked?.step !== step) {
            const logs = (await page.locator('#logs').textContent()).slice(-2000);
            const failure = { strategy, step, repeat, elapsedMs, reply, logs };
            failures.push(failure);
            console.error(failure);
            continue;
          }
          const result = reply.result;
          if (index && result.verification.checkpointFailure) {
            failures.push({strategy, step, repeat, checkpointFailure: result.verification.checkpointFailure});
            continue;
          }
          if (index) restored(result, step);
          else assert.deepEqual(result.verification.recoveryEvidence.replayed, { first: 1, last: step });
          assert(parkedMs > 0 && parkedMs <= elapsedMs, JSON.stringify(result));
          const sample = { step, strategy, elapsedMs, parkedMs, inPlace: result.verification.inPlace === true };
          samples.push(sample);
          console.log(sample);
        }
      }
    }
    const summary = [];
    for (const step of [12, 1200, 2200]) {
      for (const strategy of ['replay', 'checkpoint']) for (const inPlace of [false, true]) {
        const entries = samples.filter(sample => sample.step === step && sample.strategy === strategy && sample.inPlace === inPlace)
          .map(sample => sample.elapsedMs).sort((a, b) => a - b);
        if (!entries.length) continue;
        const nearestRank = p => entries[Math.ceil(entries.length * p) - 1];
        summary.push({ step, strategy, inPlace, samples: entries.length, p50Ms: nearestRank(0.5), p95Ms: nearestRank(0.95) });
      }
    }
    await writeFile(path.join(out, 'benchmark.json'), JSON.stringify({ samples, failures, summary }, null, 2));
    await Promise.all(pages.map(page => page.close()));
    assert.equal(failures.length, 0, 'Some benchmark seeks failed to park. See benchmark.json.');
  } else if (initialOnly) {
    const page = await tab(browser, '?playtestCheckpointSeek=1');
    const address = await open(page, archive);
    await page.locator('#playtest-step').fill('3');
    await page.locator('#playtest-view').click();
    await page.waitForFunction(() => document.querySelector('#playtest-view-position').dataset.step === '3');
    await checkInitialFork(page, address);
    await page.close();
  } else {
    if (!takeoverOnly) {
      const defaults = await tab(browser);
      const source = await open(defaults, archive);
      const slow = unwrap(await call(defaults, 'seek_playtest_frame', {...source,step:8}));
      assert.deepEqual(slow.verification.recoveryEvidence.replayed, {first:1, last:8});
      assert.equal(slow.verification.restoredFrom, undefined);
      assert.equal(slow.verification.inPlace, undefined);
      console.log('Default seeking replayed the full input prefix');
      await defaults.close();

      const disabled = await tab(browser, '', false);
      const address = await open(disabled, archive);
      await disabled.locator('#playtest-step').fill('7');
      await disabled.locator('#playtest-seek').click();
      const full = await panelPosition(disabled, address, 7);
      assert.equal(full.verification.outcome, 'verified');
      assert.deepEqual(full.verification.recoveryEvidence.replayed, {first: 1, last: 7});
      assert(await disabled.locator('#playtest-view-slider').isHidden());
      await disabled.close();
    }
    const page = await tab(browser, '?playtestCheckpointSeek=1', false);
    if (!takeoverOnly) {
      const address = await open(page, archive);
      const initial = unwrap(await call(page, 'seek_playtest_frame', { ...address, step: 8 }));
      restored(initial, 8);
      const moved = unwrap(await call(page, 'seek_playtest_frame', {...address, step:12}));
      restored(moved, 12);
      assert.equal(moved.parked.runId, initial.parked.runId);
      assert.equal(moved.verification.inPlace, true);
      const returned = unwrap(await call(page, 'seek_playtest_frame', {...address, step:8}));
      restored(returned, 8);
      assert.equal(returned.parked.runId, initial.parked.runId);
      assert.equal(returned.parked.frameId, initial.parked.frameId);
      console.log('Reused the Worker across forward and backward checkpoint seeks');
      const slider = page.locator('#playtest-view-slider');
      const stepInput = page.locator('#playtest-step');
      const waitForPark = step => page.waitForFunction(step => !document.querySelector('#playtest-takeover').disabled
        && document.querySelector('#playtest-step').valueAsNumber === step, step, { timeout: 90_000 });
      await slider.press('ArrowRight');
      await waitForPark(9);
      const dialog = await page.locator('#playtest-dialog').boundingBox();
      const firstPreview = await page.locator('#preview iframe').elementHandle();
      const frame = await firstPreview.boundingBox();
      assert(frame.width > 0 && frame.x >= dialog.x + dialog.width);
      await slider.scrollIntoViewIfNeeded();
      const track = await slider.boundingBox();
      const y = track.y + track.height / 2;
      await page.mouse.move(track.x + track.width / 4, y);
      await page.mouse.down();
      await page.mouse.move(track.x + track.width * 29 / 59, y, { steps: 5 });
      assert.equal(await stepInput.inputValue(), '30');
      assert(await stepInput.isEnabled(), 'Dragging must not start a new preview before release');
      await page.mouse.up();
      await waitForPark(30);
      assert(await firstPreview.evaluate(old => old === document.querySelector('#preview iframe')));
      // A second drag must preserve the committed target until release.
      const nextTrack = await slider.boundingBox();
      const nextY = nextTrack.y + nextTrack.height / 2;
      await page.mouse.move(nextTrack.x + nextTrack.width / 2, nextY);
      await page.mouse.down();
      await page.mouse.move(nextTrack.x + nextTrack.width * 3 / 4, nextY);
      const target = await slider.inputValue();
      assert(Number(target) > 30 && Number(target) < 60);
      assert(await stepInput.isEnabled());
      assert.equal(await page.locator('#playtest-status').textContent(), '已恢复第 30 步 · 仅核对帧末');
      assert.equal(await stepInput.inputValue(), target);
      assert.equal(await slider.inputValue(), target);
      await page.mouse.up();
      await waitForPark(Number(target));
      assert.equal(unwrap(await call(page, 'resume_playtest_replay', { ...address, rate: 4 })).parked?.step, 60);
      console.log('Kept the second drag across the first seek and resumed from its target');

      await page.locator('#playtest-toggle').click();
      const state = async (source = address) => unwrap(await call(page, 'get_playtest_replay_state', source));
      await stepInput.fill('20');
      await page.locator('#playtest-seek').click();
      await waitForPark(20);
      assert.equal((await state()).parked.step, 20);
      await page.locator('#playtest-takeover').click();
      await page.waitForFunction(() => !document.querySelector('#playtest-step').disabled);
      const { capture } = unwrap(await call(page, 'get_playtest_archive'));
      assert(capture);
      const reset = unwrap(await call(page, 'stop_playtest_replay', { archiveId: address.archiveId, capture }));
      const stopped = await state();
      assert.equal(stopped.status, 'stopped');
      assert.equal(reset.parked.step, 1);
      assert.deepEqual(stopped.parked, reset.parked);
      assert.equal(unwrap(await call(page, 'resume_playtest_replay', { ...address, ...stopped.parked, rate: 4 })).parked.step, 60);
      console.log('Resumed from the first frame after stopping a takeover before input');

      await page.locator('#playtest-toggle').click();
      await stepInput.fill('21');
      await page.locator('#playtest-restore').click();
      await waitForPark(21);
      const beforeResume = await state();
      assert.equal(beforeResume.parked.step, 21);
      await page.locator('#playtest-takeover').click();
      await page.locator('#playtest-toggle').click();
      await page.locator('#playtest-finish').click();
      await waitForPark(21);
      assert.deepEqual(await state(), beforeResume);

      const observed = await page.evaluateHandle(address => {
        const statuses = [];
        const subscription = globalThis.godotPlayground.subscribe_playtest_replay_state(address,
          state => statuses.push([state?.status, state?.replayId]));
        return { statuses, unsubscribe: subscription.result.unsubscribe };
      }, address);
      await page.locator('#playtest-resume').click();
      await waitForPark(60);
      const transitions = await observed.evaluate(({ statuses, unsubscribe }) => {
        unsubscribe();
        return statuses;
      });
      const ended = await state();
      assert.notEqual(ended.replayId, beforeResume.replayId);
      assert.deepEqual(transitions[0], ['paused', beforeResume.replayId]);
      assert.deepEqual(transitions[1], ['preparing', ended.replayId]);
      assert(transitions.slice(2, -1).some(([status]) => status === 'playing'));
      assert(transitions.slice(1).every(([, id]) => id === ended.replayId));
      assert.deepEqual(transitions.at(-1), ['ended', ended.replayId]);
      assert.equal(ended.status, 'ended');
      assert.equal(ended.rate, 1);
      assert.equal(ended.fromStep, 21);
      assert.equal(ended.verifiedThrough, 60);
      assert.equal(ended.parked.step, 60);
      if (gameProbe) assert.equal(unwrap(await call(page, 'read_playtest_render_evidence', { ...address, ...ended.parked })).step, 60);
      await page.locator('#playtest-toggle').click();
      const explicit = unwrap(await call(page, 'restore_playtest_checkpoint', { ...address, step: 22 }));
      const current = await state();
      assert.equal(current.status, 'paused');
      assert.deepEqual(current.parked, explicit.parked);
      assert.equal(unwrap(await call(page, 'resume_playtest_replay', { ...address, ...current.parked, rate: 4 })).parked?.step, 60);
      console.log('Resumed from the host state after panel seeks and explicit restoration');

      const publishedAfterAbort = await page.evaluate(async address => {
        const api = globalThis.godotPlayground, cancel = new AbortController();
        const subscription = api.subscribe_playtest_replay_state(address, state => {
          if (state?.parked?.step === 12) cancel.abort();
        });
        if (!subscription.ok) throw Error(JSON.stringify(subscription));
        try {
          const seek = await api.seek_playtest_frame({ ...address, step: 12 }, cancel.signal);
          return { seek, aborted: cancel.signal.aborted, state: api.get_playtest_replay_state(address) };
        } finally { subscription.result.unsubscribe(); }
      }, address);
      assert.equal(publishedAfterAbort.aborted, true);
      const committed = unwrap(publishedAfterAbort.seek);
      restored(committed, 12);
      assert.deepEqual(unwrap(publishedAfterAbort.state).parked, committed.parked);
      assert.equal(unwrap(await call(page, 'resume_playtest_replay', { ...address, ...committed.parked, rate: 4 })).parked?.step, 60);
      const cancelledBeforePublish = await page.evaluate(async address => {
        const controller = new AbortController();
        const preview = document.getElementById('preview');
        const old = preview.querySelector('iframe');
        const observer = new MutationObserver(() => {
          const current = preview.querySelector('iframe');
          if (current && current !== old) controller.abort();
        });
        observer.observe(preview, { childList: true, subtree: true });
        try {
          return await globalThis.godotPlayground.seek_playtest_frame({ ...address, step: 16, captureFirstDraw: true }, controller.signal);
        } finally { observer.disconnect(); }
      }, address);
      assert.equal(cancelledBeforePublish.error?.code, 'cancelled');
      assert.equal(await page.locator('#preview iframe').count(), 0);
      const cancelled = unwrap(await call(page, 'get_playtest_replay_state', address));
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.parked, null);
      assert.equal(cancelled.runId, null);
      console.log('Kept a committed receipt and cleared a cancelled replacement');

      const scrubbed = await page.evaluate(async address => {
        const api = globalThis.godotPlayground;
        const preview = document.getElementById('preview');
        let latest;
        const observer = new MutationObserver(() => {
          if (!preview.querySelector('iframe')) return;
          observer.disconnect();
          latest = api.scrub_playtest_replay({ ...address, step: 18 });
        });
        observer.observe(preview, { childList: true, subtree: true });
        try { return [await api.scrub_playtest_replay({ ...address, step: 14 }), await latest]; }
        finally { observer.disconnect(); }
      }, address);
      const [firstScrub, lastScrub] = scrubbed.map(unwrap);
      restored(firstScrub, 18);
      assert.deepEqual(firstScrub.parked, lastScrub.parked);
      assert.equal(await page.locator('#preview iframe').count(), 1);
      const { results: [abandoned] } = unwrap(await call(page, 'read_playtest_store_plan', { archiveId: address.archiveId,
        tasks: [{ op: 'evidence', at: { timeline: address.timeline, step: 14 } }],
      }));
      assert(!abandoned.observations.some(note => note.kind === 'replay-result'));
      console.log('Published only the last scrub target');

      await page.locator('#playtest-toggle').click();
      // Cancel at the transaction boundary, not after an arbitrary browser delay.
      await page.evaluate(() => {
        const post = MessagePort.prototype.postMessage;
        MessagePort.prototype.postMessage = function(message, ...rest) {
          const result = post.call(this, message, ...rest);
          if (message?.type === 'project-command' && message.data?.command === 'restore-checkpoint'
            && message.data.fromStep === 18) {
            MessagePort.prototype.postMessage = post;
            document.querySelector('#playtest-cancel').click();
            globalThis.cancelledInPlace = true;
          }
          return result;
        };
      });
      await slider.press('ArrowRight');
      await page.waitForFunction(() => globalThis.cancelledInPlace && !document.querySelector('#playtest-step').disabled);
      assert.deepEqual((await state()).parked, lastScrub.parked);
      assert.equal(await page.locator('#preview iframe').count(), 1);
      console.log('Cancelled in-place positioning kept the previous parked run');

      const recovered = unwrap(await page.evaluate(async address => {
        const post = MessagePort.prototype.postMessage;
        MessagePort.prototype.postMessage = function (message, ...transfer) {
          const { data } = message ?? {};
          if (message?.type === 'project-command' && data?.channel === 'godotai.playtest/1'
            && data.command === 'restore-checkpoint' && data.frame?.step === 17) {
            message = { ...message, data: { ...data,
              frame: { ...data.frame, assertions: { ...data.frame.assertions, validCount: false } },
            } };
          }
          return post.call(this, message, ...transfer);
        };
        try { return await globalThis.godotPlayground.seek_playtest_frame({ ...address, step: 17 }); }
        finally { MessagePort.prototype.postMessage = post; }
      }, address));
      assert.equal(recovered.parked?.step, 17, JSON.stringify(recovered));
      assert.equal(recovered.verification.checkpointFailure?.step, 17);
      assert.deepEqual(recovered.verification.recoveryEvidence.replayed, { first: 1, last: 17 });
      console.log('Recovered a rejected checkpoint with verified original input');

      unwrap(await call(page, 'create_playtest_branch', { ...address, name: 'alternate', step: 13 }));
      await page.locator('#playtest-path').selectOption('alternate');
      assert.deepEqual((await state()).parked, recovered.parked);
      await stepInput.fill('12');
      await page.locator('#playtest-seek').click();
      await waitForPark(12);
      assert.equal(await state(), null);
      console.log('Cleared the old playback only after the new branch replaced its preview');

      const branchEnd = unwrap(await call(page, 'resume_playtest_replay', { ...address, timeline: 'alternate' }));
      assert.equal(branchEnd.parked.step, 13);
      await page.locator('#playtest-toggle').click();
      await page.locator('#playtest-path').selectOption('original');
      assert.deepEqual((await state()).parked, branchEnd.parked);
      await page.locator('#playtest-view').click();
      await page.waitForFunction(() => !document.querySelector('#playtest-step').disabled);
      assert.equal(await page.locator('#playtest-status').textContent(), '正在浏览第 13 步');
      assert.equal(await state(), null);
      console.log('Cleared the parked replay when browsing replaced the preview');
      await checkInitialFork(page, address);

      const badAddress = await open(page, damaged);
      // Start beyond the damaged frame so the host has a usable replay state before each failed seek.
      restored(unwrap(await call(page, 'seek_playtest_frame', { ...badAddress, step: 40 })), 40);
      assert.equal(unwrap(await call(page, 'resume_playtest_replay', { ...badAddress, rate: 4 })).parked.step, 60);
      await page.locator('#playtest-toggle').click();
      for (const method of ['panel', 'restore_playtest_checkpoint']) {
        restored(unwrap(await call(page, 'seek_playtest_frame', { ...badAddress, step: 8 })), 8);
        assert.equal((await state(badAddress)).parked.step, 8);
        if (method === 'panel') {
          await stepInput.fill('17');
          await queueResume(page, 17, () => page.locator('#playtest-seek').click());
          await page.evaluate(() => globalThis.releaseFrame());
          await page.waitForFunction(() => !document.querySelector('#playtest-step').disabled);
          assert.equal(await page.locator('#playtest-resume').textContent(), '继续原输入');
        } else {
          assert.equal((await call(page, method, { ...badAddress, step: 17 })).error?.code, 'not_ready');
        }
        const failedState = await state(badAddress);
        assert.equal(failedState.status, 'failed');
        assert.equal(failedState.targetStep, 17);
        assert.equal(failedState.reason, 'diverged');
        assert.equal(failedState.parked, null);
      }
      const failed = unwrap(await call(page, 'seek_playtest_frame', { ...badAddress, step: 17 }));
      assert.equal(failed.parked, null);
      assert.equal(failed.verification.outcome, 'mismatch');
      assert.equal(failed.verification.checkpointFailure.step, 17);
      assert.equal(await page.locator('#preview iframe').count(), 0);
      console.log('Reported a mismatch when the original input also diverged');
    }

    const goodAddress = await open(page, archive);
    if (!takeoverOnly) {
      restored(unwrap(await call(page, 'seek_playtest_frame', { ...goodAddress, step: 40 })), 40);
      assert.equal(unwrap(await call(page, 'resume_playtest_replay', { ...goodAddress, rate: 4 })).parked.step, 60);
    }
    const host = unwrap(await call(page, 'seek_playtest_frame', { ...goodAddress, step: 12 }));
    await checkTakeover(page, goodAddress, host, !takeoverOnly);
    await page.close();

    if (!takeoverOnly) {
      const panel = await tab(browser);
      const address = await open(panel, archive);
      await checkTakeover(panel, address, await checkPanel(panel, address), false);
      await panel.close();
    }
  }
  console.log('Checkpoint seek validation completed', { benchmark });
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
