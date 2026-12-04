import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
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
