import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPlayerAutosave, openPlayerSave } from '../src/playtest-player-save.ts';
import { recordPlaytest, runRecordingScript } from '../../../scripts/playtest-run.mjs';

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
  assert.equal(await runRecordingScript(page, script, 60, new AbortController().signal), 'capture-ended');
  assert.deepEqual(advances, [script.steps[0]]);
});

test('only the final manual command carries the first-draw request', async () => {
  const advances = [];
  const page = { async evaluate(_, advance) { advances.push(advance); return { matched: false }; } };
  const script = { kind: 'manual', steps: [{ steps: 1 }, { steps: 4 }] };
  const firstScene = { runId: 'capture', query: { tree: { depth: 4 } } };
  assert.equal(await runRecordingScript(page, script, 60, new AbortController().signal, undefined, firstScene), 'complete');
  assert.deepEqual(advances, [script.steps[0], { step: script.steps[1], firstScene }]);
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
