import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const out = path.resolve(option('--out', '.artifacts/playtest-replay-control'));
const legacy = option('--legacy-archive', undefined);
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
const command = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 120_000 }));
await mkdir(out, { recursive: true });

const source = path.join(out, 'source.godotrecord');
const input = path.join(out, 'input.json');
await writeFile(input, JSON.stringify({ steps: [
  { steps: 8 }, { steps: 1, input: [{ action: 'increment', pressed: true }] },
  { steps: 1, input: [{ action: 'increment', pressed: false }] }, { steps: 50 },
] }));
const last = command('record', path.join(site, 'playtest/native-template.json'), '--site', site, '--input', input,
  '--out', source).committedThrough;
assert.equal(last, 60);

const damaged = path.join(out, 'mismatch.godotrecord');
const mismatchAt = 17;
await copyFile(source, damaged);
const db = new DatabaseSync(damaged);
try {
  const changed = db.prepare("UPDATE frames SET json=json_set(json,'$.assertions.validCount',json('false')) WHERE path='original' AND step=?");
  assert.equal(changed.run(mismatchAt).changes, 1);
} finally { db.close(); }

const rolling = path.join(out, 'rolling.godotrecord');
await copyFile(source, rolling);
await writeFile(input, JSON.stringify({ steps: [...Array.from({ length: 5 }, () => ({ steps: 110 })), { steps: 14 }] }));
const rollingEnd = command('step', rolling, '--input', input, '--retain-seconds', '10').committedThrough;
assert.equal(rollingEnd, 624);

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
  await page.goto(origin(editor));
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  const control = name => page.locator('#playtest-' + name);
  const unwrap = reply => {
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.result;
  };
  const call = (method, input) => page.evaluate(({ method, input }) => globalThis.godotPlayground[method](input), { method, input });
  async function open(file) {
    if (!(await control('dialog').evaluate(dialog => dialog.open))) await control('toggle').click();
    await control('file').setInputFiles(file);
    await control('open').click();
    await page.waitForFunction(() => !document.getElementById('playtest-open').disabled
      && document.getElementById('playtest-status').textContent.includes('归档已打开'), undefined, { timeout: 60_000 });
    return unwrap(await call('get_playtest_archive'));
  }
  function resumeInput({ archiveId, timeline, parked }) {
    return { archiveId, timeline, ...parked };
  }
  async function pauseDuringResume(start) {
    const { pause, resume, stale } = await page.evaluate(async input => {
      const api = globalThis.godotPlayground;
      const status = document.getElementById('playtest-status');
      let pause, stale;
      const observer = new MutationObserver(() => {
        const through = /^已核验 (\d+) \/ /.exec(status.textContent)?.[1];
        const replayId = api.get_playtest_archive().result.replay?.replayId;
        if (pause || !replayId || Number(through) < 32 || through === undefined) return;
        stale = api.pause_playtest_replay({ archiveId: input.archiveId, replayId: 'stale-replay' });
        pause = api.pause_playtest_replay({ archiveId: input.archiveId, replayId });
      });
      observer.observe(status, { childList: true });
      try {
        const resume = await api.resume_playtest_replay(input);
        return { resume, pause: await pause, stale: await stale };
      } finally { observer.disconnect(); }
    }, resumeInput(start));
    assert.equal(stale?.error?.code, 'not_ready', JSON.stringify({ resume, pause, stale }));
    const result = unwrap(pause), resumed = unwrap(resume);
    assert.equal(result.paused, true, JSON.stringify(result));
    assert.equal(resumed.paused, true);
    assert.equal(result.replayId, resumed.replayId);
    assert.deepEqual(result.parked, resumed.parked);
    assert.equal(result.verification.verifiedThrough, result.parked.step);
    assert(result.parked.step > start.parked.step && result.parked.step < resumed.target.step);
    assert.equal((await call('pause_playtest_replay', { archiveId: result.archiveId, replayId: result.replayId })).error.code, 'not_ready');
    return result;
  }
  const move = (start, delta) => call('step_playtest_replay', { ...resumeInput(start), delta });

  const position = { archiveId: (await open(source)).archiveId, timeline: 'original' };
  const byStep = unwrap(await call('seek_playtest_frame', { ...position, step: 7 }));
  assert.equal(byStep.parked.step, 7);
  const nextFrame = unwrap(await call('read_playtest_frame', { ...position, step: 8 }));
  const byId = unwrap(await call('seek_playtest_frame', { ...position, frameId: nextFrame.frameId }));
  assert.deepEqual(byId.target, { step: 8, frameId: nextFrame.frameId });
  assert.equal(byId.verification.outcome, 'verified');
  assert.equal(byId.verification.verifiedThrough, 8);
  assert.equal((await call('resume_playtest_replay', resumeInput(byStep))).error.code, 'not_ready');
  assert.equal((await call('resume_playtest_replay', { ...resumeInput(byId), step: 9 })).error.code, 'not_ready');
  assert.equal((await call('seek_playtest_frame', { ...position, step: 9, frameId: nextFrame.frameId })).error.code, 'not_found');

  const resumed = unwrap(await call('resume_playtest_replay', resumeInput(byId)));
  assert.deepEqual(resumed.from, byId.parked);
  assert.equal(resumed.parked.runId, byId.parked.runId);
  assert.equal(resumed.parked.step, last);
  assert.equal(resumed.parked.frameId, unwrap(await call('read_playtest_frame', { ...position, step: last })).frameId);
  assert.equal(resumed.verification.input.first, 9);
  assert.equal(resumed.verification.verifiedThrough, last);
  assert.equal(JSON.parse(await control('evidence').textContent()).store.count, 1);
  assert.equal((await call('resume_playtest_replay', resumeInput(resumed))).error.code, 'not_ready');
  const atEnd = unwrap(await move(resumed, 1));
  assert.equal(atEnd.moved, false);
  assert.deepEqual(atEnd.parked, resumed.parked);

  const pauseFrom = unwrap(await call('seek_playtest_frame', { ...position, step: 8 }));
  const paused = await pauseDuringResume(pauseFrom);
  assert.equal(paused.parked.runId, pauseFrom.parked.runId);
  const previous = unwrap(await move(paused, -1));
  assert.equal(previous.parked.step, paused.parked.step - 1);
  assert.equal(previous.verification.outcome, 'verified');
  assert.equal((await move(paused, 1)).error.code, 'not_ready');
  const next = unwrap(await move(previous, 1));
  assert.equal(next.parked.step, paused.parked.step);
  assert.equal(next.parked.frameId, paused.parked.frameId);
  assert.equal(unwrap(await call('resume_playtest_replay', resumeInput(next))).parked.step, last);

  const abortFrom = unwrap(await call('seek_playtest_frame', { ...position, step: 7 }));
  const cancelled = await page.evaluate(async input => {
    const controller = new AbortController();
    const status = document.getElementById('playtest-status');
    const observer = new MutationObserver(() => {
      if (status.textContent === '正在继续原输入') controller.abort();
    });
    observer.observe(status, { childList: true });
    try { return await globalThis.godotPlayground.resume_playtest_replay(input, controller.signal); }
    finally { observer.disconnect(); }
  }, resumeInput(abortFrom));
  assert.equal(cancelled.error?.code, 'cancelled', JSON.stringify(cancelled));
  assert.equal((await call('resume_playtest_replay', resumeInput(abortFrom))).error.code, 'not_ready');

  const mismatchPosition = { ...position, archiveId: (await open(damaged)).archiveId };
  const beforeMismatch = unwrap(await call('seek_playtest_frame', { ...mismatchPosition, step: 8 }));
  const mismatch = unwrap(await call('resume_playtest_replay', resumeInput(beforeMismatch)));
  assert.equal(mismatch.parked, null);
  assert.equal(mismatch.verification.outcome, 'mismatch');
  assert.equal(mismatch.verification.verifiedThrough, mismatchAt - 1);
  assert.equal(mismatch.verification.input.observedThrough, mismatchAt);
  assert(mismatch.verification.differences.includes('assertions'));
  assert.equal(unwrap(await call('seek_playtest_frame', { ...mismatchPosition, step: mismatchAt })).parked, null);

  const window = await open(rolling);
  const retained = { ...position, archiveId: window.archiveId };
  assert.equal(window.retainedFrom, rollingEnd - 599);
  assert.equal((await call('seek_playtest_frame', { ...retained, step: window.retainedFrom - 1 })).error.code, 'not_found');
  const suffix = unwrap(await call('seek_playtest_frame', { ...retained, step: window.retainedFrom + 5 }));
  assert.equal(suffix.verification.outcome, 'suffix-verified');
  assert.equal(suffix.verification.restoredFrom, window.retainedFrom);
  const retainedReplay = unwrap(await call('resume_playtest_replay', resumeInput(suffix)));
  assert.equal(retainedReplay.verification.phase, 'resume-recovery');
  assert.equal(retainedReplay.verification.verifiedThrough, rollingEnd);
  assert.equal(retainedReplay.parked.step, rollingEnd);
  assert.notEqual(retainedReplay.parked.runId, suffix.parked.runId);
  const retentionStart = unwrap(await call('seek_playtest_frame', { ...retained, step: window.retainedFrom }));
  const atStart = unwrap(await move(retentionStart, -1));
  assert.equal(atStart.moved, false);
  assert.deepEqual(atStart.parked, retentionStart.parked);

  let legacyPause;
  if (legacy) {
    const archived = { ...position, archiveId: (await open(legacy)).archiveId };
    const legacyFrom = unwrap(await call('seek_playtest_frame', { ...archived, step: 8 }));
    legacyPause = await pauseDuringResume(legacyFrom);
    assert.notEqual(legacyPause.parked.runId, legacyFrom.parked.runId);
    const legacyResume = unwrap(await call('resume_playtest_replay', resumeInput(legacyPause)));
    assert.equal(legacyResume.parked.step, legacyResume.target.step);
  }

  const result = { byStep, byId, resumed, paused, previous, next, atStart, atEnd,
    cancellation: cancelled.error.code, mismatch, suffix, retainedReplay, legacyPause };
  await writeFile(path.join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result));
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
