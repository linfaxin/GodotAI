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
// This fixture must predate both native replay pause and periodic progress.
const legacy = option('--legacy-archive', undefined);
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
const command = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 180_000 }));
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
const full = path.join(out, 'long.godotrecord');
await copyFile(source, full);
const longTarget = 2200;
const fullSteps = 2400;
await writeFile(input, JSON.stringify({ steps: Array.from({ length: 20 }, () => ({ steps: 117 })) }));
const fullEnd = command('step', full, '--input', input, '--timeout', '150000').committedThrough;
assert.equal(fullEnd, fullSteps);
const branch = path.join(out, 'long-branch.godotrecord');
await writeFile(input, JSON.stringify({ steps: [{ steps: 12 }] }));
assert.equal(command('branch', full, '--input', input, '--step', String(longTarget), '--name', 'alternate', '--out', branch).committedThrough, longTarget + 12);

const clip = path.join(out, 'clip.godotrecord');
const clipped = command('extract', source, '--from', '9', '--to', '24', '--out', clip);
assert.equal(clipped.restoredFrom, 9);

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
  async function pauseDuringResume(start, legacyDriver = false) {
    const { pause, resume, stale, states } = await page.evaluate(async input => {
      const api = globalThis.godotPlayground;
      const states = [];
      let pause, stale, requested = false;
      const subscription = api.subscribe_playtest_replay_state({ archiveId: input.archiveId }, state => {
        states.push(state);
        if (requested || !state || !['playing', 'buffering'].includes(state.status) || (state.verifiedThrough ?? 0) < 32) return;
        requested = true;
        const { replayId } = state;
        stale = api.pause_playtest_replay({ archiveId: input.archiveId, replayId: 'stale-replay' });
        pause = api.pause_playtest_replay({ archiveId: input.archiveId, replayId });
      });
      if (!subscription.ok) throw Error(JSON.stringify(subscription));
      try {
        const resume = await api.resume_playtest_replay(input);
        return { resume, pause: await pause, stale: await stale, states };
      } finally { subscription.result.unsubscribe(); }
    }, resumeInput(start));
    assert.equal(stale?.error?.code, 'not_ready', JSON.stringify({ resume, pause, stale }));
    const result = unwrap(pause), resumed = unwrap(resume);
    assert.equal(result.paused, true, JSON.stringify(result));
    assert.equal(resumed.paused, true);
    assert.equal(result.replayId, resumed.replayId);
    assert.deepEqual(result.parked, resumed.parked);
    assert.equal(result.verification.verifiedThrough, result.parked.step);
    assert(result.parked.step > start.parked.step && result.parked.step < resumed.target.step);
    const latest = states.at(-1);
    assert(states.some(state => state?.replayId === result.replayId && state.status === 'pausing'));
    if (legacyDriver) {
      const intermediate = states.filter(state => state?.replayId === result.replayId
        && state.status === 'playing' && state.verifiedThrough > start.parked.step && state.verifiedThrough < 40);
      assert.deepEqual(intermediate, []);
      assert(states.some(state => state?.replayId === result.replayId && state.status === 'buffering' && state.verifiedThrough === 40));
    }
    assert.equal(latest.status, 'paused');
    assert.deepEqual(latest.parked, result.parked);
    assert.equal((await call('pause_playtest_replay', { archiveId: result.archiveId, replayId: result.replayId })).error.code, 'not_ready');
    return result;
  }
  const move = (start, delta) => call('step_playtest_replay', { ...resumeInput(start), delta });

  async function seekDuringResume(start, target, { checkAddresses = false, cancelOnPause = false } = {}) {
    return page.evaluate(async ({ input, target, checkAddresses, cancelOnPause, beyond }) => {
      const api = globalThis.godotPlayground, { archiveId, timeline } = input;
      const abort = new AbortController(), states = [];
      let address, request, checks;
      const subscription = api.subscribe_playtest_replay_state({ archiveId }, state => {
        states.push(state);
        if (address && cancelOnPause && state?.status === 'pausing') abort.abort();
        if (request || state?.status !== 'playing' || state.verifiedThrough < 16) return;
        address = { archiveId, timeline, replayId: state.replayId };
        request = (async () => {
          if (checkAddresses) {
            const stale = await api.seek_playtest_frame({ ...address, ...target, replayId: 'stale-replay' });
            const wrongTimeline = await api.seek_playtest_frame({ ...address, ...target, timeline: 'other' });
            const pastEnd = await api.seek_playtest_frame({ ...address, step: beyond });
            const conflicting = await api.seek_playtest_frame({ ...address, frameId: target.frameId, step: 9 });
            const beforePause = new AbortController();
            const cancelled = api.seek_playtest_frame({ ...address, ...target }, beforePause.signal);
            beforePause.abort();
            checks = { stale, wrongTimeline, pastEnd, conflicting, cancelled: await cancelled,
              playback: api.get_playtest_replay_state({ archiveId }) };
          }
          return api.seek_playtest_frame({ ...address, ...target }, abort.signal);
        })();
      });
      if (!subscription.ok) throw Error(JSON.stringify(subscription));
      try {
        const resume = await api.resume_playtest_replay({ ...input, rate: 0.25 });
        if (!request) throw Error('Replay did not admit the exact seek');
        return { resume, seek: await request, checks, states,
          latest: api.get_playtest_replay_state({ archiveId }) };
      } finally { subscription.result.unsubscribe(); }
    }, { input: resumeInput(start), target, checkAddresses, cancelOnPause, beyond: last + 1 });
  }

  const position = { archiveId: (await open(source)).archiveId, timeline: 'original' };
  assert.equal(unwrap(await call('get_playtest_replay_state', { archiveId: position.archiveId })), null);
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

  const observed = await page.evaluate(async input => {
    const api = globalThis.godotPlayground, address = { archiveId: input.archiveId };
    const states = globalThis.observedReplayStates = [];
    const controller = new AbortController();
    let abortedCount = 0, unsubscribedCount = 0;
    const subscription = api.subscribe_playtest_replay_state(address, state => states.push(state));
    const faulty = api.subscribe_playtest_replay_state(address, () => { throw new Error('test subscriber'); });
    const aborted = api.subscribe_playtest_replay_state(address, () => { abortedCount++; }, controller.signal);
    const unsubscribed = api.subscribe_playtest_replay_state(address, () => { unsubscribedCount++; });
    for (const result of [subscription, faulty, aborted, unsubscribed]) if (!result.ok) throw Error(JSON.stringify(result));
    controller.abort();
    unsubscribed.result.unsubscribe();
    try {
      const resume = await api.resume_playtest_replay(input);
      const latest = api.get_playtest_replay_state(address);
      return { resume, latest, states, abortedCount, unsubscribedCount,
        frozen: Object.isFrozen(latest.result) && Object.isFrozen(latest.result.parked) };
    } finally { faulty.result.unsubscribe(); }
  }, resumeInput(byId));
  const resumed = unwrap(observed.resume);
  const latest = unwrap(observed.latest);
  assert.equal(observed.states[0], null);
  assert.equal(observed.states[1].status, 'preparing');
  assert(observed.states.some(state => state?.status === 'buffering'));
  assert(observed.states.some(state => state?.status === 'playing' && state.verifiedThrough > 8 && state.verifiedThrough < 40));
  assert.deepEqual(observed.states.at(-1), latest);
  assert.equal(latest.status, 'ended');
  assert.equal(latest.fromStep, 8);
  assert.equal(latest.targetStep, last);
  assert.equal(latest.verifiedThrough, last);
  assert.deepEqual(latest.parked, resumed.parked);
  assert.equal(observed.abortedCount, 1);
  assert.equal(observed.unsubscribedCount, 1);
  assert.equal(observed.frozen, true);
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

  const jumped = unwrap(await move(resumed, -12));
  assert.equal(jumped.parked.step, last - 12);
  assert.equal(jumped.verification.phase, 'step');
  const stepBurst = await page.evaluate(async input => {
    const api = globalThis.godotPlayground, middleAbort = new AbortController(), tailAbort = new AbortController();
    const first = api.step_playtest_replay({ ...input, delta: 20 });
    const middle = api.step_playtest_replay({ ...input, delta: -9 }, middleAbort.signal);
    const final = api.step_playtest_replay({ ...input, delta: 2 });
    const tail = api.step_playtest_replay({ ...input, delta: 6 }, tailAbort.signal);
    const stale = api.step_playtest_replay({ ...input, runId: 'stale-run', delta: 1 });
    middleAbort.abort();
    tailAbort.abort();
    return { steps: await Promise.all([first, final]), cancelled: await Promise.all([middle, tail]), stale: await stale };
  }, resumeInput(jumped));
  const accumulated = unwrap(stepBurst.steps[0]);
  assert.deepEqual(accumulated.from, jumped.parked);
  assert.equal(accumulated.target.step, last - 7);
  assert.equal(accumulated.parked.frameId, unwrap(await call('read_playtest_frame', { ...position, step: last - 7 })).frameId);
  assert.equal(accumulated.verification.verifiedThrough, last - 7);
  for (const reply of stepBurst.steps) assert.deepEqual(reply, stepBurst.steps[0]);
  for (const reply of stepBurst.cancelled) assert.equal(reply.error.code, 'cancelled');
  assert.equal(stepBurst.stale.error.code, 'not_ready');
  assert.equal((await move(jumped, 1)).error.code, 'not_ready');

  const reverseFrom = unwrap(await call('seek_playtest_frame', { ...position, step: 8 }));
  const reversing = await page.evaluate(async input => {
    const api = globalThis.godotPlayground, status = document.getElementById('playtest-status');
    const starts = [];
    let queued;
    const observer = new MutationObserver(() => {
      const match = /正在从起点核验至第 (\d+) 步/.exec(status.textContent);
      if (!match) return;
      starts.push(Number(match[1]));
      if (!queued && starts.at(-1) === 16)
        queued = [-5, -3].map(delta => api.step_playtest_replay({ ...input, delta }));
    });
    observer.observe(status, { childList: true });
    try {
      const first = await api.step_playtest_replay({ ...input, delta: 8 });
      if (!queued) throw Error('Step did not start a seek before settling');
      return { starts, first, queued: await Promise.all(queued) };
    } finally { observer.disconnect(); }
  }, resumeInput(reverseFrom));
  assert.deepEqual(reversing.starts, [16, 8]);
  const reversed = unwrap(reversing.first);
  assert.equal(reversed.moved, false);
  assert.equal(reversed.parked.step, 8);
  assert.equal(reversed.parked.frameId, reverseFrom.parked.frameId);
  assert.notEqual(reversed.parked.runId, reverseFrom.parked.runId);
  assert.equal(reversed.verification.verifiedThrough, 8);
  for (const reply of reversing.queued) assert.deepEqual(reply, reversing.first);

  const burst = await page.evaluate(async address => {
    const api = globalThis.godotPlayground, abort = new AbortController();
    const requests = [11, 19, 8.6].map(step => api.scrub_playtest_replay({ ...address, step }));
    const cancelled = api.scrub_playtest_replay({ ...address, step: 18 }, abort.signal);
    abort.abort();
    return { replies: await Promise.all(requests), cancelled: await cancelled };
  }, position);
  const rounded = unwrap(burst.replies[0]);
  assert.equal(rounded.parked.step, 9);
  assert.equal(rounded.verification.outcome, 'verified');
  for (const reply of burst.replies) assert.deepEqual(reply, burst.replies[0]);
  assert.equal(burst.cancelled.error.code, 'cancelled');

  const mixed = await page.evaluate(async ({ input, exactFrameId }) => {
    const api = globalThis.godotPlayground, { archiveId, timeline } = input;
    const address = { archiveId, timeline };
    const abort = new AbortController();
    const scrubbed = api.scrub_playtest_replay({ ...address, step: 21 });
    const exact = api.seek_playtest_frame({ ...address, frameId: exactFrameId });
    const conflicting = api.seek_playtest_frame({ ...address, step: 9, frameId: exactFrameId });
    const removed = api.step_playtest_replay({ ...input, delta: 2 }, abort.signal);
    const stepped = api.step_playtest_replay({ ...input, delta: 3 });
    abort.abort();
    return { replies: await Promise.all([scrubbed, exact, stepped]), conflicting: await conflicting, removed: await removed };
  }, { input: resumeInput(rounded), exactFrameId: byId.parked.frameId });
  const [mixedScrub, mixedSeek, mixedStep] = mixed.replies.map(unwrap);
  assert.equal(mixed.conflicting.error.code, 'not_found');
  assert.equal(mixed.removed.error.code, 'cancelled');
  assert.deepEqual(mixedScrub, mixedSeek);
  assert.equal(mixedStep.schema, 'godotai.playtest.replay-step/1');
  assert.deepEqual(mixedStep.from, rounded.parked);
  assert.equal(mixedStep.parked.step, 13);
  assert.deepEqual(mixedStep.parked, mixedSeek.parked);

  const inFlight = await page.evaluate(async address => {
    const api = globalThis.godotPlayground, status = document.getElementById('playtest-status');
    const starts = [];
    let queued;
    const observer = new MutationObserver(() => {
      const match = /正在从起点核验至第 (\d+) 步/.exec(status.textContent);
      if (!match) return;
      starts.push(Number(match[1]));
      if (!queued && starts.at(-1) === 16)
        queued = [13, 1000].map(step => api.scrub_playtest_replay({ ...address, step }));
    });
    observer.observe(status, { childList: true });
    try {
      const first = await api.scrub_playtest_replay({ ...address, step: 16 });
      if (!queued) throw Error('Scrub did not start a seek before settling');
      return { starts, first, queued: await Promise.all(queued) };
    } finally { observer.disconnect(); }
  }, position);
  assert.deepEqual(inFlight.starts, [16, last]);
  const upper = unwrap(inFlight.first);
  assert.equal(upper.parked.step, last);
  assert.equal(upper.parked.frameId, resumed.parked.frameId);
  for (const reply of inFlight.queued) assert.deepEqual(reply, inFlight.first);

  const stopInFlight = await page.evaluate(async address => {
    const api = globalThis.godotPlayground, status = document.getElementById('playtest-status');
    let stop;
    const observer = new MutationObserver(() => {
      if (!stop && status.textContent.includes('正在从起点核验至第 16 步'))
        stop = api.stop_playtest_replay(address);
    });
    observer.observe(status, { childList: true });
    try {
      const seek = await api.seek_playtest_frame({ ...address, step: 16 });
      if (!stop) throw Error('Stop did not join an in-flight seek');
      return { seek, stop: await stop };
    } finally { observer.disconnect(); }
  }, position);
  const stoppedInFlight = unwrap(stopInFlight.stop);
  assert.equal(stoppedInFlight.parked.step, 1);
  assert.equal(stoppedInFlight.verification.phase, 'stop');
  assert.deepEqual(unwrap(stopInFlight.seek).parked, stoppedInFlight.parked);

  const scrubFrom = unwrap(await call('seek_playtest_frame', { ...position, step: 8 }));
  const duringPlayback = await page.evaluate(async input => {
    const api = globalThis.godotPlayground, { archiveId, timeline } = input;
    let queued, exact, stepped;
    const subscription = api.subscribe_playtest_replay_state({ archiveId }, state => {
      if (!queued && state?.status === 'playing' && state.verifiedThrough >= 16)
        queued = [20, 5].map(step => api.scrub_playtest_replay({ archiveId, timeline, step }));
      if (queued && !stepped && state?.status === 'pausing') {
        const address = { archiveId, timeline, replayId: state.replayId };
        exact = api.seek_playtest_frame({ ...address, step: 5 });
        stepped = api.step_playtest_replay({ ...address, delta: 2 });
      }
    });
    if (!subscription.ok) throw Error(JSON.stringify(subscription));
    try {
      const replay = await api.resume_playtest_replay({ ...input, rate: 0.5 });
      if (!queued || !stepped) throw Error('Mixed positioning did not share the playback pause');
      return { replay, scrubbed: await Promise.all(queued), exact: await exact, stepped: await stepped,
        latest: api.get_playtest_replay_state({ archiveId }) };
    } finally { subscription.result.unsubscribe(); }
  }, resumeInput(scrubFrom));
  const interrupted = unwrap(duringPlayback.replay);
  assert.equal(interrupted.paused, true);
  assert(interrupted.parked.step < last);
  const finalScrub = unwrap(duringPlayback.scrubbed[0]);
  assert.equal(finalScrub.parked.step, 7);
  assert.equal(finalScrub.verification.outcome, 'verified');
  assert.deepEqual(duringPlayback.scrubbed[0], duringPlayback.scrubbed[1]);
  const mixedPlaybackStep = unwrap(duringPlayback.stepped);
  assert.deepEqual(mixedPlaybackStep.from, interrupted.parked);
  assert.deepEqual(mixedPlaybackStep.parked, finalScrub.parked);
  assert.deepEqual(unwrap(duringPlayback.exact).parked, finalScrub.parked);
  assert.deepEqual(unwrap(duringPlayback.latest).parked, finalScrub.parked);
  assert.equal(JSON.parse(await control('evidence').textContent()).step, 7);

  const activeSeekFrom = unwrap(await call('seek_playtest_frame', { ...position, step: 8 }));
  const activeSeek = await seekDuringResume(activeSeekFrom, { frameId: byStep.parked.frameId }, { checkAddresses: true });
  const soughtPlayback = unwrap(activeSeek.resume), sought = unwrap(activeSeek.seek);
  assert.equal(activeSeek.checks.stale.error.code, 'not_ready');
  assert.equal(activeSeek.checks.wrongTimeline.error.code, 'not_ready');
  assert.equal(activeSeek.checks.pastEnd.error.code, 'not_found');
  assert.equal(activeSeek.checks.conflicting.error.code, 'not_found');
  assert.equal(activeSeek.checks.cancelled.error.code, 'cancelled');
  const beforeActiveSeek = unwrap(activeSeek.checks.playback);
  assert(['playing', 'buffering'].includes(beforeActiveSeek.status));
  assert.equal(beforeActiveSeek.replayId, soughtPlayback.replayId);
  assert.equal(soughtPlayback.paused, true);
  assert(soughtPlayback.parked.step >= 16 && soughtPlayback.parked.step < last);
  assert.equal(sought.replayId, soughtPlayback.replayId);
  assert.deepEqual(sought.target, { step: 7, frameId: byStep.parked.frameId });
  assert.equal(sought.parked.frameId, byStep.parked.frameId);
  assert.notEqual(sought.parked.runId, soughtPlayback.parked.runId);
  assert.equal(sought.verification.phase, 'seek');
  assert.equal(sought.verification.verifiedThrough, sought.parked.step);
  const soughtState = unwrap(activeSeek.latest);
  assert.deepEqual(activeSeek.states.at(-1), soughtState);
  assert.equal(soughtState.status, 'paused');
  assert.equal(soughtState.targetStep, 7);
  assert.deepEqual(soughtState.parked, sought.parked);
  assert.equal((await move(soughtPlayback, 1)).error.code, 'not_ready');
  assert.equal((await call('seek_playtest_frame', { ...position, replayId: sought.replayId, step: 7 })).error.code, 'not_ready');

  const cancelledSeek = await seekDuringResume(sought, { step: 3 }, { cancelOnPause: true });
  const cancelledSeekPause = unwrap(cancelledSeek.resume);
  assert.equal(cancelledSeek.seek.error.code, 'cancelled');
  assert.equal(cancelledSeekPause.paused, true);
  assert(cancelledSeekPause.parked.step >= 16);
  assert.deepEqual(unwrap(cancelledSeek.latest).parked, cancelledSeekPause.parked);

  const byActiveStep = await seekDuringResume(cancelledSeekPause, { step: 23 });
  const soughtByStep = unwrap(byActiveStep.seek);
  assert.equal(soughtByStep.parked.step, 23);
  assert.equal(soughtByStep.parked.frameId, unwrap(await call('read_playtest_frame', { ...position, step: 23 })).frameId);
  assert.equal(unwrap(await call('resume_playtest_replay', resumeInput(soughtByStep))).parked.step, last);

  const activeStepFrom = unwrap(await call('seek_playtest_frame', { ...position, step: 8 }));
  const duringStep = await page.evaluate(async input => {
    const api = globalThis.godotPlayground, { archiveId, timeline } = input;
    const abort = new AbortController(), states = [];
    let address, steps, joined, stale, wrongTimeline, cancelled;
    const subscription = api.subscribe_playtest_replay_state({ archiveId }, state => {
      states.push(state);
      if (address && !joined && state?.status === 'pausing') {
        joined = api.step_playtest_replay({ ...address, delta: -4 });
      }
      if (address || state?.status !== 'playing' || state.verifiedThrough < 16) return;
      address = { archiveId, timeline, replayId: state.replayId };
      stale = api.step_playtest_replay({ ...address, replayId: 'stale-replay', delta: 99 });
      wrongTimeline = api.step_playtest_replay({ ...address, timeline: 'other', delta: 99 });
      const first = api.step_playtest_replay({ ...address, delta: 6 });
      cancelled = api.step_playtest_replay({ ...address, delta: -2 }, abort.signal);
      steps = [first, api.step_playtest_replay({ ...address, delta: 3 })];
      abort.abort();
    });
    if (!subscription.ok) throw Error(JSON.stringify(subscription));
    try {
      const resume = await api.resume_playtest_replay({ ...input, rate: 0.5 });
      if (!steps || !joined) throw Error('Step requests did not join the active playback pause');
      return { resume, steps: await Promise.all([...steps, joined]), states, stale: await stale,
        wrongTimeline: await wrongTimeline, cancelled: await cancelled,
        latest: api.get_playtest_replay_state({ archiveId }) };
    } finally { subscription.result.unsubscribe(); }
  }, resumeInput(activeStepFrom));
  const steppedPlayback = unwrap(duringStep.resume);
  const activeStep = unwrap(duringStep.steps[0]);
  assert.equal(duringStep.stale.error.code, 'not_ready');
  assert.equal(duringStep.wrongTimeline.error.code, 'not_ready');
  assert.equal(duringStep.cancelled.error.code, 'cancelled');
  assert.equal(steppedPlayback.paused, true);
  assert(steppedPlayback.parked.step >= 16 && steppedPlayback.parked.step < last - 6);
  assert.deepEqual(activeStep.from, steppedPlayback.parked);
  assert.equal(activeStep.replayId, steppedPlayback.replayId);
  assert.equal(activeStep.parked.step, steppedPlayback.parked.step + 3);
  assert.notEqual(activeStep.parked.runId, steppedPlayback.parked.runId);
  assert.equal(activeStep.verification.phase, 'step');
  assert.equal(activeStep.verification.verifiedThrough, activeStep.parked.step);
  for (const reply of duringStep.steps) assert.deepEqual(reply, duringStep.steps[0]);
  const steppedState = unwrap(duringStep.latest);
  assert.deepEqual(duringStep.states.at(-1), steppedState);
  assert.deepEqual(steppedState.parked, activeStep.parked);
  assert.equal(steppedState.status, 'paused');
  assert.equal(steppedState.targetStep, activeStep.parked.step);
  assert.equal((await move(steppedPlayback, 1)).error.code, 'not_ready');
  assert.equal((await call('step_playtest_replay', { ...position, replayId: activeStep.replayId, delta: 1 })).error.code, 'not_ready');
  assert.equal(unwrap(await call('resume_playtest_replay', resumeInput(activeStep))).parked.step, last);

  const cancelActiveStepFrom = unwrap(await call('seek_playtest_frame', { ...position, step: 8 }));
  const cancelledActiveStep = await page.evaluate(async input => {
    const api = globalThis.godotPlayground, { archiveId, timeline } = input;
    const abort = new AbortController();
    let steps;
    const subscription = api.subscribe_playtest_replay_state({ archiveId }, state => {
      if (steps && state?.status === 'pausing') abort.abort();
      if (!steps && state?.status === 'playing' && state.verifiedThrough >= 16)
        steps = [1, -5].map(delta => api.step_playtest_replay({ archiveId, timeline, replayId: state.replayId, delta }, abort.signal));
    });
    if (!subscription.ok) throw Error(JSON.stringify(subscription));
    try {
      const resume = await api.resume_playtest_replay({ ...input, rate: 0.5 });
      if (!steps) throw Error('Replay did not admit the cancelled step requests');
      return { resume, steps: await Promise.all(steps) };
    } finally { subscription.result.unsubscribe(); }
  }, resumeInput(cancelActiveStepFrom));
  for (const reply of cancelledActiveStep.steps) assert.equal(reply.error.code, 'cancelled');
  const cancelledStepPause = unwrap(cancelledActiveStep.resume);
  assert.equal(cancelledStepPause.paused, true);
  assert.deepEqual(unwrap(await call('get_playtest_replay_state', position)).parked, cancelledStepPause.parked);
  assert.equal(unwrap(await move(cancelledStepPause, 1)).parked.step, cancelledStepPause.parked.step + 1);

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

  const stopFrom = unwrap(await call('seek_playtest_frame', { ...position, step: 8 }));
  const stopping = await page.evaluate(async input => {
    const api = globalThis.godotPlayground, { archiveId, timeline } = input;
    const states = [];
    let requests, lateStop;
    const subscription = api.subscribe_playtest_replay_state({ archiveId }, state => {
      states.push(state);
      if (requests && !lateStop && state?.status === 'pausing')
        lateStop = api.stop_playtest_replay({ archiveId, timeline, replayId: state.replayId });
      if (requests || state?.status !== 'playing' || state.verifiedThrough < 16) return;
      const address = { archiveId, timeline, replayId: state.replayId };
      requests = [api.stop_playtest_replay({ ...address, replayId: 'stale-replay' }),
        api.seek_playtest_frame({ ...address, step: 23 }),
        api.scrub_playtest_replay({ archiveId, timeline, step: 5 }), api.stop_playtest_replay(address)];
    });
    if (!subscription.ok) throw Error(JSON.stringify(subscription));
    try {
      const resume = await api.resume_playtest_replay({ ...input, rate: 0.5 });
      if (!requests || !lateStop) throw Error('Stop did not join the playback pause');
      return { resume, replies: await Promise.all([...requests, lateStop]), states, latest: api.get_playtest_replay_state({ archiveId }) };
    } finally { subscription.result.unsubscribe(); }
  }, resumeInput(stopFrom));
  const stoppedPlayback = unwrap(stopping.resume);
  const [staleStop, queuedSeek, queuedScrub, stopReply, lateStop] = stopping.replies;
  assert.equal(staleStop?.error?.code, 'not_ready');
  assert.equal(stoppedPlayback.paused, true);
  assert(stoppedPlayback.parked.step >= 16 && stoppedPlayback.parked.step < last);
  const stopped = unwrap(stopReply);
  assert.deepEqual(unwrap(lateStop), stopped);
  assert.deepEqual(unwrap(queuedSeek).parked, stopped.parked);
  assert.deepEqual(unwrap(queuedScrub).parked, stopped.parked);
  const stoppedState = unwrap(stopping.latest);
  assert.equal(stopped.schema, 'godotai.playtest.replay-stop/1');
  assert.equal(stopped.replayId, stoppedPlayback.replayId);
  assert.equal(stopped.verification.phase, 'stop');
  assert.equal(stopped.verification.outcome, 'verified');
  assert.equal(stopped.target.step, 1);
  assert.equal(stopped.target.frameId, unwrap(await call('read_playtest_frame', { ...position, step: 1 })).frameId);
  assert.equal(stopped.parked.frameId, stopped.target.frameId);
  assert.notEqual(stopped.parked.runId, stoppedPlayback.parked.runId);
  assert.deepEqual(stopping.states.at(-1), stoppedState);
  assert.equal(stoppedState.status, 'stopped');
  assert.equal(stoppedState.verifiedThrough, 1);
  assert.equal(stoppedState.targetStep, 1);
  assert.deepEqual(stoppedState.parked, stopped.parked);
  assert.equal((await call('resume_playtest_replay', resumeInput(stoppedPlayback))).error.code, 'not_ready');
  assert.equal(unwrap(await call('resume_playtest_replay', resumeInput(stopped))).parked.step, last);
  assert.equal((await call('stop_playtest_replay', { ...position, replayId: stopped.replayId })).error.code, 'not_ready');

  const cancelStopFrom = unwrap(await call('seek_playtest_frame', { ...position, step: 8 }));
  const cancelledStop = await page.evaluate(async input => {
    const api = globalThis.godotPlayground, { archiveId, timeline } = input;
    const abort = new AbortController();
    let stop;
    const subscription = api.subscribe_playtest_replay_state({ archiveId }, state => {
      if (state?.status === 'pausing') abort.abort();
      if (!stop && state?.status === 'playing' && state.verifiedThrough >= 16)
        stop = api.stop_playtest_replay({ archiveId, timeline }, abort.signal);
    });
    if (!subscription.ok) throw Error(JSON.stringify(subscription));
    try {
      const resume = await api.resume_playtest_replay({ ...input, rate: 0.5 });
      return { resume, stop: await stop };
    } finally { subscription.result.unsubscribe(); }
  }, resumeInput(cancelStopFrom));
  assert.equal(cancelledStop.stop?.error?.code, 'cancelled');
  const stillPaused = unwrap(cancelledStop.resume);
  assert.equal(stillPaused.paused, true);
  assert(stillPaused.parked.step >= 16);
  assert.equal(unwrap(await call('get_playtest_replay_state', position)).status, 'paused');
  assert.equal(unwrap(await move(stillPaused, 1)).parked.step, stillPaused.parked.step + 1);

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
  assert.equal(unwrap(await call('get_playtest_replay_state', { archiveId: position.archiveId })).status, 'cancelled');

  const mismatchPosition = { ...position, archiveId: (await open(damaged)).archiveId };
  assert.equal(await page.evaluate(() => globalThis.observedReplayStates.at(-1)), null);
  const notificationsBeforeMismatch = await page.evaluate(() => globalThis.observedReplayStates.length);
  const beforeMismatch = unwrap(await call('seek_playtest_frame', { ...mismatchPosition, step: mismatchAt - 1 }));
  const mismatchedStep = await page.evaluate(async input => {
    const api = globalThis.godotPlayground, { archiveId, timeline } = input;
    let step;
    const subscription = api.subscribe_playtest_replay_state({ archiveId }, state => {
      if (!step && state?.status === 'preparing')
        step = api.step_playtest_replay({ archiveId, timeline, replayId: state.replayId, delta: -2 });
    });
    if (!subscription.ok) throw Error(JSON.stringify(subscription));
    try {
      const resume = await api.resume_playtest_replay(input);
      return { resume, step: await step };
    } finally { subscription.result.unsubscribe(); }
  }, resumeInput(beforeMismatch));
  const mismatch = unwrap(mismatchedStep.resume);
  assert.equal(mismatchedStep.step?.error?.code, 'not_ready');
  assert.equal(mismatch.parked, null);
  assert.equal(mismatch.verification.outcome, 'mismatch');
  assert.equal(mismatch.verification.verifiedThrough, mismatchAt - 1);
  assert.equal(mismatch.verification.input.observedThrough, mismatchAt);
  assert(mismatch.verification.differences.includes('assertions'));
  const failedState = unwrap(await call('get_playtest_replay_state', { archiveId: mismatchPosition.archiveId }));
  assert.equal(failedState.status, 'failed');
  assert.equal(failedState.verifiedThrough, mismatchAt - 1);
  assert.equal(await page.evaluate(() => globalThis.observedReplayStates.length), notificationsBeforeMismatch);
  assert.equal(unwrap(await call('seek_playtest_frame', { ...mismatchPosition, step: mismatchAt })).parked, null);

  const long = await open(branch);
  const address = { archiveId: long.archiveId, timeline: 'original', step: longTarget };
  // Warm the runtime before measuring either path. Both measured seeks start a fresh game run.
  const shortSeek = unwrap(await call('seek_playtest_frame', { ...address, step: 450 }));
  assert.equal(shortSeek.parked.step, 450);
  assert.equal(shortSeek.verification.outcome, 'verified');
  const mark = performance.now();
  const quick = unwrap(await call('seek_playtest_frame', address));
  const quickMs = performance.now() - mark;
  assert.equal(quick.parked.step, longTarget);
  assert.equal(quick.verification.restoredFrom, longTarget - 24);
  assert.equal(quick.verification.outcome, 'suffix-verified');
  assert.equal(quick.verification.verifiedThrough, longTarget);
  assert.equal(quick.verification.source.digestFrom, longTarget - 24);
  assert.match(quick.verification.source.sha256, /^[a-f0-9]{64}$/);
  const match = command('frame', 'evidence', branch, '--step', String(longTarget));
  assert.equal(quick.parked.frameId, match.frameId);
  const prefixStart = performance.now();
  await control('seek').click();
  await page.waitForFunction(step => document.getElementById('playtest-status').textContent.includes('已核验并停在第 ' + step + ' 步'),
    longTarget, { timeout: 90_000 });
  await page.waitForFunction(() => !document.getElementById('playtest-seek').disabled);
  const prefixMs = performance.now() - prefixStart;
  const checked = unwrap(await call('checkout_playtest_branch', { ...address, timeline: 'alternate' }));
  assert.equal(checked.activeTimeline, 'alternate');
  assert.equal(checked.parked.step, longTarget + 12);
  assert.equal((await call('plan_playtest_branch_deletion', { ...address, timeline: 'alternate' })).error.code, 'not_ready');
  unwrap(await call('checkout_playtest_branch', address));
  const plan = unwrap(await call('plan_playtest_branch_deletion', { ...address, timeline: 'alternate' }));
  assert.equal(plan.frames, 12);
  const afterDelete = unwrap(await call('delete_playtest_branch', { archiveId: address.archiveId, plan }));
  assert.deepEqual(afterDelete.paths.map(path => path.id), ['original']);
  await writeFile(path.join(out, 'long-seek.json'), JSON.stringify({ retainedFrames: fullEnd, restoredFrom: longTarget - 24,
    verifiedThrough: longTarget, quickMs, prefixMs }, null, 2));
  const window = await open(rolling);
  const retained = { ...position, archiveId: window.archiveId };
  assert.equal(window.retainedFrom, rollingEnd - 599);
  assert.equal((await call('seek_playtest_frame', { ...retained, step: window.retainedFrom - 1 })).error.code, 'not_found');
  const retainedReset = unwrap(await call('stop_playtest_replay', retained));
  assert.equal(retainedReset.replayId, null);
  assert.equal(retainedReset.parked.step, window.retainedFrom);
  assert.equal(retainedReset.verification.restoredFrom, window.retainedFrom);
  assert.equal(retainedReset.verification.outcome, 'suffix-verified');
  assert.equal(unwrap(await call('get_playtest_replay_state', retained)), null);
  const suffix = unwrap(await call('seek_playtest_frame', { ...retained, step: window.retainedFrom + 5 }));
  assert.equal(suffix.verification.outcome, 'suffix-verified');
  assert.equal(suffix.verification.restoredFrom, window.retainedFrom);
  const retainedReplay = unwrap(await call('resume_playtest_replay', resumeInput(suffix)));
  assert.equal(retainedReplay.verification.phase, 'resume-recovery');
  assert.equal(retainedReplay.verification.verifiedThrough, rollingEnd);
  assert.equal(retainedReplay.parked.step, rollingEnd);
  assert.notEqual(retainedReplay.parked.runId, suffix.parked.runId);
  const afterReset = await page.evaluate(async input => {
    const api = globalThis.godotPlayground;
    const stop = api.stop_playtest_replay({ archiveId: input.archiveId, timeline: input.timeline });
    const step = api.step_playtest_replay({ ...input, delta: 2 });
    return { stop: await stop, step: await step };
  }, resumeInput(retainedReplay));
  const steppedFromReset = unwrap(afterReset.step);
  assert.deepEqual(steppedFromReset.from, retainedReplay.parked);
  assert.equal(steppedFromReset.parked.step, window.retainedFrom + 2);
  assert.deepEqual(unwrap(afterReset.stop).parked, steppedFromReset.parked);
  const retainedJump = unwrap(await move(steppedFromReset, -Number.MAX_SAFE_INTEGER));
  assert.equal(retainedJump.parked.step, window.retainedFrom);
  assert.equal(retainedJump.verification.restoredFrom, window.retainedFrom);
  const retentionStart = unwrap(await call('scrub_playtest_replay', { ...retained, step: -100 }));
  assert.equal(retentionStart.parked.step, window.retainedFrom);
  assert.equal(retentionStart.verification.restoredFrom, window.retainedFrom);
  const atStart = unwrap(await move(retentionStart, -1));
  assert.equal(atStart.moved, false);
  assert.deepEqual(atStart.parked, retentionStart.parked);

  const received = await open(clip);
  const clipReset = unwrap(await call('stop_playtest_replay', { archiveId: received.archiveId, timeline: received.paths[0].id }));
  assert.deepEqual(clipReset.target, { step: 9, frameId: clipped.fromFrameId });
  assert.equal(clipReset.parked.step, 9);
  assert.equal(clipReset.verification.restoredFrom, 9);
  assert.equal(clipReset.verification.outcome, 'suffix-verified');

  let legacyPause;
  if (legacy) {
    const archived = { ...position, archiveId: (await open(legacy)).archiveId };
    const legacyFrom = unwrap(await call('seek_playtest_frame', { ...archived, step: 8 }));
    legacyPause = await pauseDuringResume(legacyFrom, true);
    assert.notEqual(legacyPause.parked.runId, legacyFrom.parked.runId);
    const legacyResume = unwrap(await call('resume_playtest_replay', resumeInput(legacyPause)));
    assert.equal(legacyResume.parked.step, legacyResume.target.step);
  }

  const result = { byStep, byId, resumed, replayStates: observed.states, failedState, paused, previous, next, atStart, atEnd,
    cancellation: cancelled.error.code, mismatch, suffix, retainedReplay, legacyPause,
    seek: { sought, soughtState, cancelledSeekPause, soughtByStep }, mixed: { mixedStep, mixedPlaybackStep },
    step: { jumped, accumulated, reversed, retainedJump, activeStep, steppedState, cancelledStepPause },
    stop: { stopped, stoppedState, stoppedInFlight, retainedReset, steppedFromReset, clipReset, cancelled: cancelledStop.stop.error.code },
    scrub: { rounded, inFlight: { starts: inFlight.starts, upper }, interrupted, finalScrub, retentionStart } };
  await writeFile(path.join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result));
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
