import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPlayerAutosave, openPlayerSave } from '../src/playtest-player-save.ts';
import { checkPlaytestAdvances, precheckPlaytestSteps, playtestStepOutcome } from '../../../packages/engine/dist/playtest/session.js';
import { confirmedRecording, recordPlaytest, runRecordingScript } from '../../../scripts/playtest-run.mjs';

test('raw keyboard capture fails when the key release does not reach the page', async () => {
  const failure = Error('key release failed');
  const page = {
    frameLocator: () => ({ locator: () => ({ focus: async () => {} }) }),
    keyboard: { down: async () => {}, up: async () => { throw failure; } },
    evaluate: async () => 0,
    waitForFunction: async () => ({ jsonValue: async () => 'reached', dispose: async () => {} }),
  };
  const script = { kind: 'keyboard', actions: [{ key: 'ArrowRight', holdSteps: 1, waitSteps: 1 }] };
  await assert.rejects(runRecordingScript(page, script, 60, new AbortController().signal), error => error === failure);
});

test('manual scripts stop dispatching actions when recording ends during a batch', async () => {
  const advances = [];
  const page = { async evaluate(_, advance) { advances.push(advance); } };
  const script = { kind: 'manual', steps: [{ steps: 30 }, { steps: 120 }] };
  assert.deepEqual(await runRecordingScript(page, script, 60, new AbortController().signal), { reason: 'capture-ended' });
  assert.deepEqual(advances, [script.steps[0]]);
});

test('only the final manual command carries the first-draw request', async () => {
  const advances = [];
  const page = { async evaluate(_, advance) { advances.push(advance); return 'complete'; } };
  const script = { kind: 'manual', steps: [{ steps: 1 }, { steps: 4 }] };
  const firstScene = { runId: 'capture', query: { tree: { depth: 4 } } };
  assert.deepEqual(await runRecordingScript(page, script, 60, new AbortController().signal, undefined, firstScene), { reason: 'complete' });
  assert.deepEqual(advances, [script.steps[0], { step: script.steps[1], firstScene }]);
});

const waitFor = (equals, path = '/count') => ({ steps: 3, until: { path, equals } });

test('Web manual script checks all capabilities before skipping any satisfied prefix', () => {
  const contract = { version: 1, actions: ['increment'] };
  const prefix = [waitFor(0), waitFor(0)];
  for (const bad of [{ steps: 1, inputTimeMs: 0 }, { steps: 1, deltaMs: 16 }, { click: 'button' },
    { steps: 1, input: [{ action: 'typo', pressed: false }] },
    { steps: 1, storage: [{ scope: 'profile', op: 'set', key: 'active', value: true }] }])
    assert.throws(() => checkPlaytestAdvances([...prefix, bad], contract));
  assert.deepEqual(precheckPlaytestSteps(prefix, { count: 0 }), { index: 2, missing: false });
  assert.deepEqual(precheckPlaytestSteps([...prefix, waitFor(null, '/absent')], { count: 0 }), { index: 2, missing: true });
  for (const next of [{ ...waitFor(0), steps: 1, inputTimeMs: 0 }, { click: 'button' }, waitFor(1)])
    assert.deepEqual(precheckPlaytestSteps([...prefix, next], { count: 0 }), { index: 2, missing: false });
});

test('Web manual script keeps original indices and stops immediately on missing fields or exhaustion', async () => {
  const steps = [waitFor(0), { steps: 1 }, waitFor(1), waitFor(3, '/target'), { steps: 10 }];
  for (const outcome of ['missing', 'exhausted']) {
    const sent = [];
    const page = { async evaluate(_, advance) {
      sent.push(advance);
      return advance === steps[3] ? outcome : 'complete';
    } };
    const { index } = precheckPlaytestSteps(steps, { count: 0 });
    const result = await runRecordingScript(page, { kind: 'manual', steps }, 60, new AbortController().signal, undefined, undefined, index);
    assert.deepEqual(sent, steps.slice(1, 4));
    assert.deepEqual(result, { reason: 'state-condition-not-met',
      ...(outcome === 'missing' && { diagnostics: { code: 'path_missing', index: 3, path: '/target' } }) });
  }
});

test('manual progress requires the actual terminal frame and a confirmed stop at the committed head', () => {
  const condition = waitFor(3);
  const last = { step: 5, store: { count: 2 } };
  assert.equal(playtestStepOutcome(condition, 2, 5, last), 'exhausted');
  assert.equal(playtestStepOutcome(condition, 4, 5, { ...last, store: {} }), 'missing');
  assert.equal(playtestStepOutcome(condition, 4, 5, { ...last, store: { count: 3 } }), 'complete');
  for (const [from, receipt, frame] of [[5, 5, last], [4, 5, last], [1, 5, last], [2, 6, last], [2, 5, undefined]])
    assert.throws(() => playtestStepOutcome(condition, from, receipt, frame));
  assert.throws(() => playtestStepOutcome({ steps: 3 }, 4, 5, last));
  const stop = { reason: 'complete', acceptedThrough: 5, committedThrough: 5, observedThrough: 5 };
  assert.equal(confirmedRecording(stop, 5), true);
  for (const key of Object.keys(stop)) assert.equal(confirmedRecording({ ...stop, [key]: undefined }, 5), false);
  assert.equal(confirmedRecording(stop, 6), false);
});

test('oversized encoded feedback is rejected before opening a project or creating an archive', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'playtest-feedback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const out = path.join(directory, 'recording.godotrecord');
  const missing = path.join(directory, 'missing');
  await assert.rejects(recordPlaytest(missing, {
    site: missing, input: missing, out, feedback: '"'.repeat(33_000),
  }), /Playtest observation exceeds budget/);
  await assert.rejects(stat(out), { code: 'ENOENT' });
});

test('player saves accept an identical retry and reject a stale tab without overwriting progress', async t => {
  let saved;
  const db = {
    transaction() {
      const tx = {
        objectStore: () => ({
          get() {
            const read = { result: saved };
            queueMicrotask(() => { read.onsuccess(); tx.oncomplete?.(); });
            return read;
          },
          put(value) { saved = value; },
        }),
        abort() { tx.oncomplete = undefined; tx.onabort(); },
      };
      return tx;
    },
  };
  globalThis.indexedDB = {
    open() {
      const request = { result: db };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  t.after(() => { delete globalThis.indexedDB; });
  const save = await openPlayerSave('test');
  await save.compareAndSet(undefined, { slot: 1 });
  await save.compareAndSet(undefined, { slot: 1 });
  await save.compareAndSet({ slot: 1 }, { slot: 2 });
  await assert.rejects(save.compareAndSet({ slot: 1 }, { slot: 3 }), /其他会话/);
  assert.deepEqual(await save.read(), { slot: 2 });
});

test('slow player saves coalesce, and a conflict disables only local saving', async () => {
  const first = Promise.withResolvers();
  const attempts = [];
  let warnings = 0;
  const autosave = createPlayerAutosave(async ({ slot }) => {
    attempts.push(slot);
    if (slot === 1) await first.promise;
    else throw Error('stale save');
  }, () => { warnings++; });
  autosave.save({ slot: 1 });
  autosave.save({ slot: 2 });
  autosave.save({ slot: 3 });
  assert.deepEqual(attempts, [1]);
  first.resolve();
  await autosave.settled();
  autosave.save({ slot: 4 });
  assert.deepEqual(attempts, [1, 3]);
  assert.equal(warnings, 1);
});
