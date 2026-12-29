import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as game from '@godot-js/engine/playtest/game';
import * as recording from '@godot-js/engine/playtest/recording';
import * as session from '@godot-js/engine/playtest/session';

// Use the browser CLI's real command, subscription and end paths. Only preview startup
// and the worker port are simulated, so the two terminal messages can arrive separately.
const source = readFileSync(new URL('../src/playtest-cli.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
} });
const budget = { kind: 'effects', step: 1, simulationStep: 1, actual: 65, limit: 64, storeCommit: 'aborted',
  counts: { random: 65, native: 0, timer: 0, external: 0 } };

async function open(t) {
  let captureId = 0, request;
  const listeners = new Set();
  const post = data => {
    for (const listener of listeners) listener({ type: 'project', runId: 'run', data: { channel: game.PLAYTEST_CHANNEL, ...data } });
  };
  class Runner {
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
    async run() { return { runId: 'run' }; }
    async dispose() {}
    command(packet) {
      if (packet.command === 'record') post({ ...packet, kind: 'ack', captureId: ++captureId });
      if (packet.command === 'capture-step') request = packet.request;
      return true;
    }
  }
  const modules = {
    '@godot-js/engine/playtest/session': session,
    '@godot-js/engine/playtest/recording': recording,
    '@godot-js/engine/playtest/game': game,
    '@godot-js/engine/browser/dedicated/worker-runner': { WorkerPreviewRunner: Runner },
    '@godot-js/engine/browser/release-adapter': { prepareWorkerRelease: () => ({ facts: {} }) },
    '@godot-js/project-tools/browser': { prepareArchivedPlaytest: () => ({}) },
    './playtest-preview-context': { readPlaytestBaseline: () => ({ controlled: true, contract: { version: 1 } }) },
  };
  const host = {}, fetch = async () => Response.json({ payloads: { 'demo-release.json': {} } });
  new Function('require', 'exports', 'globalThis', 'document', 'fetch', outputText)(name => modules[name], {}, host,
    { querySelector: () => ({}) }, fetch);
  const cli = host.godotPlaytestCLI;
  await cli.open('https://example.org/', true, true);
  t.after(() => cli.close());
  await cli.beginRecording(true);
  return { cli, reject: (reason = 'controlled-step-invalid') => post({ kind: 'rejected', command: 'capture-step', request, reason, budget }),
    end: id => post({ kind: 'capture-ended', reason: 'controlled-step-invalid', captureId: id, budget }) };
}

test('manual CLI preserves a correlated budget before or after capture-ended', async t => {
  for (const delayed of [false, true]) {
    const { cli, end, reject } = await open(t);
    const step = cli.stepRecording({ steps: 1 });
    reject();
    if (!delayed) end(1);
    await assert.rejects(step, /controlled-step-invalid/);
    const result = await cli.endRecording('recording-failed');
    if (delayed) end(1);
    assert.equal(result.reason, 'controlled-step-invalid');
    assert.deepEqual(result.budget, budget);
    assert.equal(result.confirmedThrough, 0);
  }
});

test('a late rejection cannot stop another capture and ordinary refusals have no budget', async t => {
  const { cli, reject, end } = await open(t);
  const stale = cli.stepRecording({ steps: 1 });
  await cli.endRecording('interrupted');
  await cli.beginRecording(true);
  reject();
  await assert.rejects(stale, /controlled-step-invalid/);
  end(1);
  assert.equal(cli.recordingProgress(1), false);
  const step = cli.stepRecording({ steps: 1 });
  reject('invalid-capture-step');
  await assert.rejects(step, /invalid-capture-step/);
  assert.equal(cli.recordingProgress(1), false);
  end(2);
  assert.deepEqual((await cli.endRecording()).budget, budget);
});
