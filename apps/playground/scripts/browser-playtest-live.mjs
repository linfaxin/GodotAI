import { nativeFixture } from './fixtures/native-store/project.mjs';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { defaultTestDirectory, launchBrowser, withAcceptanceContext } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const marker = 'live-store-acceptance';
const origin = server => 'http://127.0.0.1:' + server.address().port;
const unwrap = reply => {
  assert.equal(reply?.ok, true, JSON.stringify(reply));
  return reply.result;
};
const rejected = (reply, code) => {
  assert.equal(reply?.ok, false, JSON.stringify(reply));
  assert.equal(reply.error.code, code);
  return code;
};

function replace(text, source, replacement) {
  assert(text.includes(source), 'Expected live fixture anchor: ' + source);
  return text.replace(source, replacement);
}

function instrumentProject(project, runtime) {
  const files = project.files;
  files['/src/Counter.ts'] = replace(replace(files['/src/Counter.ts'], '{ count: 0 }',
    `{ count: 0, 'field/name~': null, largeField: '界'.repeat(14_000) }`),
  '  readonly reader = this.store.reader;', '  readonly reader = this.store.reader;\n  readonly proofStore = this.store;');
  const send = (host, fields) => `${host}?.emitProjectEvent({type:'${marker}', ${fields}})`;
  const view = 'counter.proofStore.viewSnapshot({ ...counter.proofStore.value, count: 99 });';
  let entry = files['/src/start.ts'];
  if (runtime === 'native') {
    entry = replace(entry, 'entry?: PlaytestEntry',
      'entry?: PlaytestEntry & { host: { emitProjectEvent(value: PlaytestObject): boolean } }');
    entry = replace(entry, '  return unsubscribe;', `  const unsubscribeProof = counter.reader.subscribe(() => {
    ${send('entry?.host', `presented: counter.reader.getSnapshot().count,
      committed: label.text.endsWith(' · ' + counter.reader.getSnapshot().count)`)};
  });
  ${view}
  return () => { unsubscribeProof(); unsubscribe(); };`);
  } else {
    // Only the low-level fixture can deliberately make the presented Reader differ from Live.
    entry = `import * as React from 'react';
import { createRoot, useGameStore, usePlaytestPresentation, type EngineEntryCapability, type EngineRuntimeHost } from '@godot-js/react/engine';
import { Text } from '@godot-js/react/game';
import type { Node } from 'godot';
import { mountCounter } from './mount-counter';

export async function start(ctx: { mount: Node; host?: EngineRuntimeHost; entry?: EngineEntryCapability }) {
  const root = createRoot(ctx.mount, { entry: ctx.entry, runtimeHost: ctx.host });
  const counter = mountCounter(ctx.mount);
  const binding = root.bindPlaytest(counter.reader, value => { counter.playtest.command(value); });
  counter.publish = value => binding.emit(value);
  counter.present = () => binding.present();
  function Screen() {
    const count = useGameStore(counter.reader, state => state.count);
    usePlaytestPresentation(binding);
    React.useLayoutEffect(() => { ${send('ctx.host', 'presented: count, committed: true')}; }, [count]);
    return React.createElement(Text, { x: 0, y: 0, text: 'Space · ' + count });
  }
  root.render(React.createElement(Screen));
  await binding.ready;
  counter.playtest.ready({ pause: false });
  ${view}
  await binding.present();
  return async () => { binding.dispose(); await root.shutdown(); };
}`;
  }
  files['/src/start.ts'] = entry;
  return project;
}

// Download, engine initialization and scene startup each have separate deadlines.
const launchTimeout = 240_000;

async function poll(read, condition, message, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let result;
  do {
    result = await read();
    if (condition(result)) return result;
    await delay(50);
  } while (Date.now() < deadline);
  throw Error(message + ' ' + JSON.stringify(result));
}

// Playwright's default timeout does not limit page.evaluate. A host timeout
// abandons the isolated page, unlike a Runner timeout which allows a lookup.
async function before(deadline, send) {
  const remaining = Math.floor(deadline - performance.now());
  if (remaining < 1) throw Error('deadline');
  let timer;
  try {
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('deadline')), remaining);
    });
    const reply = await Promise.race([limit, send()]);
    if (performance.now() >= deadline) throw Error('deadline');
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

// Send once. A missing acknowledgement only permits reads of the original key.
export async function settleLiveOperation(call, record) {
  const { key, action } = record;
  const start = performance.now();
  let deadline = start + 5000;
  const unknown = reason => Object.assign(Error('Live operation outcome unknown'), { key, reason });
  for (let query = false; ; query = true) {
    let reply;
    try {
      if (query) {
        record.queried = true;
        const now = performance.now();
        const readDeadline = Math.min(deadline, now + 5000);
        const timeoutMs = Math.max(1, Math.floor(readDeadline - now));
        reply = await call('get_live_playtest_operation', { ...key, timeoutMs }, readDeadline);
      } else {
        reply = await call('control_live_playtest', { ...action, ...key, timeoutMs: 2000 }, deadline);
      }
    } catch (error) {
      throw unknown(error.message);
    }
    if (reply.ok) {
      if (reply.result.status !== 'pending') return reply.result;
      // Acknowledged physics steps can span several draws. Keep the original
      // settlement window fixed to submission, even on repeated pending replies.
      deadline = start + 15_000;
    } else {
      const { code } = reply.error;
      if (!['timeout', 'cancelled'].includes(code) && !(query && ['busy', 'not_found'].includes(code))) {
        if (query || ['not_ready', 'owner_changed', 'run_ended'].includes(code)) throw unknown(code);
        throw Error(code);
      }
    }
    await delay(30);
  }
}

// Import selects the new project before the previous preview has necessarily exited.
async function waitForRun(call, projectId, previousAttempt) {
  const attemptId = await poll(async () => {
    const ctx = unwrap(await call('get_project_context'));
    assert.equal(ctx.projectId, projectId, 'Project changed during launch');
    if (ctx.latestBuildAttemptId !== previousAttempt) return ctx.latestBuildAttemptId;
  }, Boolean, 'Project has no new build attempt');
  const launch = await poll(async () => unwrap(await call('wait_for_event',
    { attemptId, until: 'running', timeoutMs: 10_000 })), result => result.outcome !== 'timeout',
    'Preview failed to launch', launchTimeout);
  if (launch.outcome !== 'reached') {
    const exit = launch.run?.exit?.report;
    throw Error(`Preview ${attemptId}: ${launch.outcome} ${exit?.diagnostic?.message ?? exit?.detail ?? exit?.reason ?? launch.build?.status}`);
  }
  const { run } = launch;
  assert.equal(run.projectId, projectId);
  assert.equal(run.attemptId, attemptId);
  assert.equal(run.configuration.executionBackend, 'worker');
  assert.equal(run.configuration.presentationBackend, 'direct');
  await assertCurrentRun(call, run);
  return run;
}

async function assertCurrentRun(call, run) {
  const ctx = unwrap(await call('get_project_context'));
  assert.equal(ctx.projectId, run.projectId);
  assert.equal(ctx.editorRevision, run.revision);
  assert.equal(ctx.latestBuildAttemptId, run.attemptId);
  assert.equal(ctx.activeRunId, run.runId, 'Preview was replaced');
  assert.equal(unwrap(await call('get_run', { runId: run.runId })).state, 'running');
}

export async function stopAndWait(call, runId, checkpoint) {
  const start = performance.now();
  let exit;
  try {
    const stop = unwrap(await call('stop', { runId }));
    exit = stop.exit;
    if (stop.status === 'stopping') {
      const ended = unwrap(await call('wait_for_event', { runId, until: 'exited', timeoutMs: 10_000 }));
      assert.equal(ended.outcome, 'reached');
      exit = ended.run.exit;
    } else assert.equal(stop.status, 'exited');
    assert.equal(exit?.report.runId, runId);
    checkpoint.exitReason = exit.report.reason;
    assert.equal(checkpoint.exitReason, 'clean-exit');
  } catch (error) {
    checkpoint.stopFailure = { runId, exit };
    throw error;
  } finally {
    checkpoint.stopElapsedMs = Math.round(performance.now() - start);
  }
}

// Feed the same steps to an isolated Live preview and both CLI backends.
export function counterConditionSteps(expected) {
  const changed = { path: '/count', equals: 0, not: true };
  return [
    { steps: 3, until: { path: '/count', equals: 0 } },
    { steps: 1, inputOnly: true, input: [{ action: 'increment', pressed: true }, { action: 'increment', pressed: false }],
      until: expected === 1 ? changed : { path: '/count', equals: expected } },
    { steps: 3, until: changed },
  ];
}

// Compare the exact Live inputs with a separate manual recording. The ordinary
// preview must never start an archive Worker.
async function comparePointerRecording(site, output, checkpoints) {
  const { recordPlaytest } = await import('../../../scripts/playtest-run.mjs');
  const { readPlaytestArchive } = await import('../../../scripts/playtest-archive.mjs');
  const out = path.join(output, 'pointer.godotrecord');
  const actions = checkpoints.operations.slice(1);
  const steps = actions.map(({ action: { kind, ...step } }) => step);
  const recorded = await recordPlaytest(path.join(site, 'playtest/pointer-template.json'),
    { site, out, script: { kind: 'manual', steps } });
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  assert.equal(recorded.committedThrough, steps.length);
  const { archive, close } = await readPlaytestArchive(out, { stateOnly: true });
  try {
    for (const [index, record] of actions.entries()) {
      const { frame, frameId } = archive.frameTarget('original', index + 1);
      assert(frameId);
      assert.deepEqual(frame.store, record.values);
      assert.equal(frame.storage.slot, record.values.count);
      assert.deepEqual(frame.pointers, []);
      assert.deepEqual(frame.effects.filter(e => e.name === 'playtest-pointer').map(e => e.value), record.action.pointers);
      record.manual = { frameId, store: frame.store, slot: frame.storage.slot };
    }
  } finally { close(); }
}

const liveProjects = {
  counter: { template: 'counter-template', source: '/src/App.tsx', paths: ['/count'] },
  pointer: { template: 'pointer-template', source: '/src/App.tsx', paths: ['/count', '/x', '/y'] },
  jump: { template: 'store-template', source: '/src/App.tsx', paths: ['/player', '/jumps', '/jumpHeld', '/score'] },
};

async function runOriginal(page, call, site, runtime, checkpoints, target, full, miss) {
  const counter = runtime === 'counter';
  const pointer = runtime === 'pointer';
  const { template: name, source, paths } = liveProjects[runtime];
  const template = path.join(site, 'playtest', name + '.json');
  const { files } = JSON.parse(await readFile(template, 'utf8'));
  assert(files['/src/start.ts'] && files[source], 'Incomplete playtest template');
  const current = async () => unwrap(await call('get_project_context'));
  const previous = (await current()).projectId;
  await page.locator('#import').setInputFiles(template);
  await page.waitForFunction(({ previous, source, entry, script }) => {
    const view = globalThis.__playgroundWorkbench.inspect();
    return view.projectId !== previous && view.project.files['/src/start.ts'] === entry && view.project.files[source] === script;
  }, { previous, source, entry: files['/src/start.ts'], script: files[source] });
  const importedId = (await current()).projectId;

  const run = await waitForRun(call, importedId);
  const { runId, projectId, revision, attemptId, runConfigurationHash } = run;
  checkpoints.launch = { runId, projectId, revision, attemptId };
  let owner;
  const read = (path = paths[0]) => call('read_live_store', { runId, path, ...(owner !== undefined && { owner }) });
  await poll(async () => {
    const reply = await read();
    if (!reply.ok && ['not_ready', 'busy'].includes(reply.error.code)) return false;
    const snapshot = unwrap(reply);
    owner ??= snapshot.owner;
    assert.equal(snapshot.owner, owner);
    assert(snapshot.found);
    if (!snapshot.capabilities.pause) return false;
    assert.equal(snapshot.capabilities.pointers, pointer);
    if (pointer) assert.equal(snapshot.capabilities.inputOnly, false);
    return counter ? snapshot.capabilities.inputOnly : snapshot.capabilities.physics;
  }, Boolean, 'Live controls unavailable');
  checkpoints.owner = owner;
  const operations = checkpoints.operations = [];
  let last;
  async function perform(action, expected = 'advanced', loseReply = false, steps = action.steps) {
    await assertCurrentRun(call, run);
    const key = { runId, owner, operationId: operations.length + 1 };
    const record = { key, action, expected, snapshotVerified: false };
    operations.push(record);
    const send = loseReply ? async (method, args, deadline) => {
      const reply = await call(method, args, deadline);
      if (method !== 'control_live_playtest' || !reply.ok) return reply;
      record.discarded = true;
      return { ok: false, error: { code: 'timeout' } };
    } : call;
    const receipt = record.receipt = await settleLiveOperation(send, record);
    assert.equal(receipt.owner, owner);
    assert.equal(receipt.operationId, key.operationId);
    assert.equal(receipt.status, expected, receipt.reason);
    assert(receipt.paused);
    if (loseReply) assert(record.queried);
    if (last) {
      assert.equal(receipt.from, last.through);
      assert.equal(receipt.through, last.through + steps);
      assert.equal(receipt.simulationStep, last.simulationStep + (action.inputOnly ? 0 : steps));
    }
    const values = record.values = {};
    let primarySnapshot;
    for (const path of paths) {
      const snapshot = unwrap(await read(path));
      assert(snapshot.paused && snapshot.found);
      assert.equal(snapshot.owner, owner);
      assert.equal(snapshot.step, receipt.through);
      assert.equal(snapshot.simulationStep, receipt.simulationStep);
      primarySnapshot ??= snapshot;
      assert.equal(snapshot.storeRevision, primarySnapshot.storeRevision);
      values[path.slice(1)] = snapshot.value;
    }
    record.snapshotVerified = true;
    last = receipt;
    return values;
  }
  const paused = await perform({ kind: 'pause' }, 'paused');
  if (counter) {
    checkpoints.target = target;
    let { count } = paused;
    assert.equal(count, 0);
    if (full) {
      for (const [index, action] of counterConditionSteps(miss ? 0 : 1).entries()) {
        const expected = index === 1 && miss ? 'condition_not_met' : 'matched';
        const snapshot = await perform({ kind: 'step', ...action }, expected, index === 1, Number(index === 1));
        assert.equal(snapshot.count, Number(index > 0));
        if (last.status !== 'matched') break;
      }
      assert.equal(operations.length - 1, miss ? 2 : 3); // exclude pause
    } else {
      while (count < target) {
        const next = await perform({
          kind: 'step', steps: 1, inputOnly: true,
          input: [{ action: 'increment', pressed: true }, { action: 'increment', pressed: false }],
        });
        assert.equal(next.count, count + 1, 'One increment must add exactly one');
        count = next.count;
      }
      for (const [path, expected] of [['/count', 'matched'], ['/cnt', 'path_missing']]) {
        const snapshot = await perform({ kind: 'step', steps: 3, until: { path, equals: target } }, expected, false, 0);
        assert.equal(snapshot.count, target);
      }
    }
  } else if (pointer) {
    assert.equal(paused.count, 0);
    const touch = (id, phase, x) => ({ device: 'touch', id, phase, x, y: 0.5 });
    const tap = { kind: 'step', steps: 1, pointers: [touch(1, 'down', 0.75), touch(1, 'up', 0.75)] };
    const key = { runId, owner, operationId: 2 };
    rejected(await call('control_live_playtest', { ...tap, ...key, pointers: tap.pointers.slice(0, 1) }), 'invalid_input');
    assert.deepEqual(await perform(tap), { count: 1, x: 0.75, y: 0.5 });
    const retry = unwrap(await call('control_live_playtest', { ...tap, ...key }));
    assert.deepEqual(retry, last);
    const after = unwrap(await read());
    assert.equal(after.step, retry.through);
    assert.equal(after.value, 1);
    checkpoints.retry = retry;
    const mixed = await perform({ kind: 'step', steps: 1,
      pointers: [touch(1, 'down', 0.25), touch(2, 'down', 0.75), touch(1, 'cancel', 0.25), touch(2, 'up', 0.625)] });
    assert.deepEqual(mixed, { count: 2, x: 0.625, y: 0.5 });
  } else {
    const step = (steps, input) => perform({ kind: 'step', steps, ...(input && { input }) });
    assert(paused.player.grounded && paused.jumps === 0 && paused.jumpHeld === false && paused.score === 0);
    const jumped = await step(1, [{ action: 'right', pressed: true }, { action: 'jump', pressed: true }]);
    assert.equal(jumped.jumps, 1);
    assert.equal(jumped.jumpHeld, true);
    assert(jumped.player.x > paused.player.x && jumped.player.y < paused.player.y);
    const moving = await step(1, [{ action: 'jump', pressed: false }]);
    assert.equal(moving.jumpHeld, false);
    assert(moving.player.x > jumped.player.x);
    const early = await step(10);
    assert.equal(early.score, 0);
    const rewarded = await step(1);
    assert(rewarded.player.x > early.player.x && rewarded.player.y < early.player.y);
    assert.equal(rewarded.score, 6);
    const released = await step(1, [{ action: 'right', pressed: false }]);
    assert.equal(released.player.x, rewarded.player.x);
    assert.equal(released.score, 6);
    assert.equal(released.jumps, 1);
    const tap = await step(1, [{ action: 'right', pressed: true }, { action: 'right', pressed: false }]);
    assert.equal(tap.player.x, released.player.x + 5);
    assert.equal((await step(1)).player.x, tap.player.x);
  }
  await assertCurrentRun(call, run);
  await stopAndWait(call, runId, checkpoints);
  return { runId, runConfigurationHash };
}

async function runCase(browser, editor, preview, runtime, { site, output, counterTarget, full, miss = false }) {
  const original = Object.hasOwn(liveProjects, runtime);
  // Live checks state and input. Keep the layout while reducing software raster work.
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 0.5 });
  // A separate storage context alone cannot isolate physical gamepads.
  if (original) {
    await context.addInitScript(() => Object.defineProperty(navigator, 'getGamepads', { value: () => [] }));
  }
  const page = await context.newPage();
  const errors = [];
  const archiveWorkers = [];
  const checkpoints = {};
  let failure;
  page.setDefaultTimeout(35_000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('worker', worker => {
    const pathname = new URL(worker.url()).pathname;
    if (pathname.endsWith('/playtest-archive.worker.js')) archiveWorkers.push(pathname);
  });
  const call = (method, args, deadline) => {
    const timeout = method === 'wait_for_event' ? 45_000 : 15_000;
    return before(deadline ?? performance.now() + timeout, () => page.evaluate(({ method, args }) =>
      globalThis.godotPlayground[method](...(args === undefined ? [] : [args])), { method, args }));
  };
  const current = () => call('get_project_context');
  const presented = count => page.waitForFunction(({ marker, count }) => globalThis.__playgroundWorkbench.inspect().events
    .some(event => event.type === marker && event.presented === count && event.committed), { marker, count }, { timeout: 45_000 });
  try {
    await page.goto(origin(editor) + '/?project=react&presentationBackend=direct&previewOrigin=' + encodeURIComponent(origin(preview)),
      { waitUntil: 'domcontentloaded', timeout: 90_000 });
    await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available', null, { timeout: 75_000 });
    if (original) {
      const proof = await runOriginal(page, call, site, runtime, checkpoints, counterTarget, full, miss);
      assert.deepEqual(errors, []);
      assert.deepEqual(archiveWorkers, []);
      return { runtime, ...proof, checkpoints, archiveWorkers, errors };
    }
    const project = await nativeFixture(site);
    if (runtime === 'react') {
      const starter = JSON.parse(await readFile(path.join(site, 'playtest', 'counter-template.json'), 'utf8'));
      project.files['/package.json'] = starter.files['/package.json'];
    }
    const previous = unwrap(await current()).projectId;
    await page.locator('#import').setInputFiles({ name: `playtest-live-${runtime}.json`, mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(instrumentProject(project, runtime))) });
    await page.waitForFunction(id => {
      const workbench = globalThis.__playgroundWorkbench.inspect();
      return workbench.projectId !== id && workbench.project.files['/src/Counter.ts']?.includes('proofStore');
    }, previous);
    const importedProject = unwrap(await current()).projectId;
    const run = await waitForRun(call, importedProject);
    const { runId } = run;
    await presented(99);
    checkpoints.launch = { runId, projectId: importedProject };
    const read = (fields = {}) => call('read_live_store', { runId, path: '/count', ...fields });
    const initial = unwrap(await poll(() => read(), reply => reply?.ok && reply.result.capabilities.pause,
      'Controlled live preview did not become available.'));
    const { owner } = initial;
    const getOperation = operationId => call('get_live_playtest_operation', { runId, owner, operationId });
    const control = fields => call('control_live_playtest', { runId, owner, ...fields });
    const operation = ({ operationId, ...action }) =>
      settleLiveOperation(call, { key: { runId, owner, operationId }, action });

    assert.equal(initial.kind, 'snapshot');
    assert.equal(initial.value, 0, 'Live read must use the gameplay Store while the Reader presents 99');
    assert.equal(initial.found, true);
    assert.deepEqual(initial.capabilities, { interpreted: true, pause: true, physics: true, inputOnly: true, pointers: false });
    const escaped = unwrap(await read({ owner, path: '/field~1name~0' }));
    assert.equal(escaped.found, true);
    assert.equal(escaped.value, null);
    const missing = unwrap(await read({ owner, path: '/missing' }));
    assert.equal(missing.found, false);
    assert(!Object.hasOwn(missing, 'value'));
    const storeBudget = rejected(await read({ owner, path: '' }), 'too_large');
    rejected(await read({ owner, path: '/largeField' }), 'too_large');
    rejected(await read({ owner, path: '/invalid~2escape' }), 'invalid_input');
    rejected(await read({ owner: owner + 1 }), 'owner_changed');
    assert.equal((await call('get_playtest_archive')).ok, false);
    checkpoints.initial = { ...initial, missingPath: missing.path, storeBudget };

    const canvas = page.frameLocator('#preview iframe').locator('canvas');
    await canvas.focus();
    assert(await canvas.evaluate(element => document.activeElement === element));
    await page.keyboard.press('Space', { delay: 45 });
    await presented(1);
    const afterKeyboard = unwrap(await read({ owner }));
    assert.equal(afterKeyboard.value, 1);
    assert(afterKeyboard.storeRevision > initial.storeRevision);

    rejected(await call('probe_stable_live_store', { runId, storePath: '/count' }), 'not_ready');
    const paused = await operation({ kind: 'pause', operationId: 1 });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.paused, true);
    const parked = unwrap(await read({ owner }));
    assert.equal(parked.step, paused.through);
    assert.equal(parked.simulationStep, paused.simulationStep);
    assert.equal(parked.paused, true);
    checkpoints.paused = paused;
    await canvas.focus();
    await page.keyboard.press('Space', { delay: 45 });
    const afterPausedKey = unwrap(await read({ owner }));
    assert.deepEqual(afterPausedKey, parked, 'Physical keystrokes must not advance the paused preview');

    const already = await operation({ kind: 'step', operationId: 2, steps: 3, until: { path: '/count', equals: 1 } });
    assert.equal(already.status, 'matched');
    assert.equal(already.from, already.through);
    const absent = await operation({ kind: 'step', operationId: 3, steps: 3, until: { path: '/missing', equals: 1 } });
    assert.equal(absent.status, 'path_missing');
    assert.equal(absent.through, already.through);
    assert.equal(absent.simulationStep, already.simulationStep);

    assert(Number.isSafeInteger(parked.inputTimeMs));
    const inputTimeMs = parked.inputTimeMs + 750;
    const inputOnly = { kind: 'step', operationId: 4, steps: 1, inputOnly: true, inputTimeMs,
      input: [{ action: 'increment', pressed: true }, { action: 'increment', pressed: false }],
      until: { path: '/count', equals: 2 } };
    const input = await operation(inputOnly);
    assert.equal(input.status, 'matched');
    assert.equal(input.through, absent.through + 1);
    assert.equal(input.simulationStep, parked.simulationStep);
    assert.equal(input.paused, true);
    assert.deepEqual(unwrap(await getOperation(input.operationId)), input);
    assert.deepEqual(unwrap(await control(inputOnly)), input, 'Retry must return the original settlement');
    rejected(await control({ ...inputOnly, until: { path: '/count', equals: 3 } }), 'operation_conflict');
    await presented(2);
    const changed = unwrap(await read({ owner }));
    assert.equal(changed.value, 2);
    assert.equal(changed.inputTimeMs, inputTimeMs);
    assert(changed.storeRevision > parked.storeRevision);

    const physical = await operation({ kind: 'step', operationId: 5, steps: 2, until: { path: '/count', equals: 9 } });
    assert.equal(physical.status, 'condition_not_met');
    assert.equal(physical.through, input.through + 2);
    assert.equal(physical.simulationStep, input.simulationStep + 2);
    assert.equal(physical.paused, true);
    const onePhysical = await operation({ kind: 'step', operationId: 6, steps: 5,
      input: [{ action: 'increment', pressed: true }, { action: 'increment', pressed: false }],
      until: { path: '/count', equals: 3 } });
    assert.equal(onePhysical.status, 'matched');
    assert.equal(onePhysical.through, physical.through + 1, 'The host must stop after the first matching physical tick');
    assert.equal(onePhysical.simulationStep, physical.simulationStep + 1);
    await presented(3);
    assert.equal(unwrap(await read({ owner })).inputTimeMs, inputTimeMs);
    checkpoints.operations = { already, absent, input, physical, onePhysical };

    const history = fields => call('read_live_store_history', { runId, owner, path: '/count', limit: 2, ...fields });
    const first = unwrap(await history());
    assert.equal(first.kind, 'history');
    assert.deepEqual(first.entries.map(entry => entry.value), [0, 1]);
    assert.equal(first.next.index, 2);
    const second = unwrap(await history({ cursor: first.next }));
    assert.deepEqual(second.entries.map(entry => entry.value), [2, 3]);
    assert(second.entries.every(entry => !entry.operationsAvailable));
    assert.equal(second.next.index, second.length);
    rejected(await history({ cursor: { ...second.next, pruneEpoch: second.next.pruneEpoch + 1 } }), 'invalid_cursor');
    checkpoints.history = [first, second];

    const cancelled = await page.evaluate(({ runId, owner }) => {
      const controller = new AbortController();
      controller.abort();
      return globalThis.godotPlayground.control_live_playtest({ runId, owner, kind: 'resume', operationId: 7 }, controller.signal);
    }, { runId, owner });
    rejected(cancelled, 'cancelled');
    rejected(await getOperation(7), 'not_found');
    const resumed = await operation({ kind: 'resume', operationId: 7 });
    assert.equal(resumed.status, 'resumed');
    assert.equal(resumed.paused, false);
    await canvas.focus();
    await page.keyboard.press('Space', { delay: 45 });
    await presented(4);
    checkpoints.final = unwrap(await read({ owner }));
    assert.equal(checkpoints.final.value, 4);
    assert.equal((await call('get_playtest_archive')).ok, false);
    assert.deepEqual(archiveWorkers, []);

    await stopAndWait(call, runId, checkpoints);
    const retired = await read({ owner });
    assert.equal(retired.ok, false);
    assert(['not_found', 'run_ended'].includes(retired.error.code), JSON.stringify(retired));
    await page.locator('#run').click();
    const { runId: nextRun } = await waitForRun(call, importedProject, run.attemptId);
    assert.notEqual(nextRun, runId);
    const replacement = unwrap(await poll(() => call('read_live_store', { runId: nextRun, path: '/count' }),
      reply => reply?.ok, 'Replacement live Store binding did not become available.'));
    assert.equal(replacement.value, 0);
    rejected(await call('get_live_playtest_operation', { runId: nextRun, owner: replacement.owner, operationId: 4 }), 'not_found');
    checkpoints.replacement = { ...replacement, runId: nextRun };
    // The first run's presentation events remain in the workbench. Check the new Store directly.
    await canvas.focus();
    await page.keyboard.press('Space', { delay: 45 });
    const readCount = async () => unwrap(await call('read_live_store',
      { runId: nextRun, owner: replacement.owner, path: '/count' })).value;
    checkpoints.replacement.afterKeyboard = await poll(readCount, count => count !== 0,
      'Restarted preview did not process keyboard input.');
    assert.equal(checkpoints.replacement.afterKeyboard, 1);
    await stopAndWait(call, nextRun, checkpoints.replacement);
    assert.deepEqual(errors, []);
    return { runtime, runId, runConfigurationHash: run.runConfigurationHash, checkpoints, retired: retired.error.code, archiveWorkers, errors };
  } catch (error) {
    const diagnostic = error.key ? { unknown: error.key, reason: error.reason } :
      await before(performance.now() + 2000, () => page.evaluate(() => {
        const view = globalThis.__playgroundWorkbench?.inspect();
        return { diagnostics: view?.diagnostics, events: view?.events.filter(event => event.type === 'live-store-acceptance'),
          status: document.querySelector('#status')?.textContent, logs: document.querySelector('#logs')?.textContent?.slice(-2500) };
      })).catch(() => null);
    failure = { runtime, checkpoints, errors, diagnostic, message: error.message };
    throw Error(runtime + ' live preview: ' + error.message, { cause: error });
  } finally {
    try {
      await context.close();
      checkpoints.contextClosed = true;
    } finally {
      if (failure) await writeFile(path.join(output, runtime + '-failed.json'), JSON.stringify(failure, null, 2) + '\n');
    }
  }
}

// Only JavaScript callers can select one scenario. The CLI always runs all five.
export async function runLiveCases({ site = defaultTestDirectory(), output, counterTarget = 1, scenario }) {
  const full = scenario === undefined;
  assert(full || Object.hasOwn(liveProjects, scenario), 'Expected counter, jump or pointer');
  if (full) assert.equal(counterTarget, 1, 'counterTarget must be 1 for full live runs');
  else assert(Number.isSafeInteger(counterTarget) && counterTarget >= 0 && counterTarget <= 3, 'Expected a target from 0 to 3');
  const test = full ? 'playtest-live' : 'playtest-live-' + scenario;
  const resultFile = path.join(output, full ? 'result.json' : scenario + '.json');
  await mkdir(output, { recursive: true });
  const editor = createStaticServer(site);
  const preview = createStaticServer(site);
  const servers = [editor, preview];
  const cases = {};
  let browser, report;
  try {
    try {
      await Promise.all(servers.map(server => new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))));
      browser = await launchBrowser({ browser: 'chromium', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
      for (const runtime of full ? ['counter', 'jump', 'pointer', 'native', 'react'] : [scenario]) {
        cases[runtime] = await runCase(browser, editor, preview, runtime, { site, output, counterTarget, full });
        if (runtime === 'pointer') await comparePointerRecording(site, output, cases.pointer.checkpoints);
        if (full && runtime === 'counter') {
          cases.counter.miss = await runCase(browser, editor, preview, runtime, { site, output, counterTarget, full, miss: true });
          assert.notEqual(cases.counter.runId, cases.counter.miss.runId);
        }
        console.error('Live preview passed:', runtime);
      }
      report = await withAcceptanceContext({ test, status: 'passed', cases }, { directory: site, browser });
      for (const proof of Object.values(cases).concat(full ? [cases.counter.miss] : [])) {
        const actual = report.sessions.find(session => session.runId === proof.runId);
        assert.equal(actual?.runConfigurationHash, proof.runConfigurationHash);
        assert.equal(actual.runConfiguration.playtestPurpose, undefined, 'Live controls must execute in an ordinary preview');
      }
    } finally {
      await Promise.all([browser?.close(), ...servers.map(server => new Promise(resolve => server.close(resolve)))]);
    }
    await writeFile(resultFile, JSON.stringify(report, null, 2) + '\n');
    return report;
  } catch (error) {
    await writeFile(resultFile, JSON.stringify({ test, status: 'failed', cases,
      error: { message: error.message, stack: error.stack, cause: error.cause?.stack } }, null, 2) + '\n');
    throw error;
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { site: { type: 'string' }, out: { type: 'string' } } });
  const site = path.resolve(values.site ?? defaultTestDirectory());
  const output = path.resolve(values.out ?? '.artifacts/playtest-live');
  const report = await runLiveCases({ site, output });
  process.stdout.write(JSON.stringify({ status: report.status, releaseId: report.releaseId, runtimes: Object.keys(report.cases) }) + '\n');
}
