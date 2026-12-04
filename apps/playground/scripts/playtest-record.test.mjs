import assert from 'node:assert/strict';
import test from 'node:test';
import { runRecordingScript } from '../../../scripts/playtest-run.mjs';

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
