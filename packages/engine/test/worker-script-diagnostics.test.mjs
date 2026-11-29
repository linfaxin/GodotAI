import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createScriptDiagnosticSender, ScriptDiagnosticBuffer, readScriptDiagnostic, isScriptDiagnosticWatermark} from '../dist/browser/dedicated/worker-script-diagnostics.js';

const run = {runId: 'run', revision: 1, buildKey: 'build', generation: 1, documentId: 'doc', workerId: 'worker', runConfigurationHash: 'config'};
const diagnostic = (sequence, extra = {}) => ({sequence, message: 'caught', ...extra});
const read = (buffer, max = 50, stack = false) => buffer.read(run, 'release', max, stack);

test('native diagnostic decoder enforces byte budgets and project source locations', () => {
  assert.deepEqual(readScriptDiagnostic(diagnostic(1, {filename: 'res://src/Test.ts', line: 4, column: 3})),
    diagnostic(1, {filename: 'res://src/Test.ts', line: 4, column: 3}));
  for (const entry of [
    diagnostic(1, {filename: 'res://../Test.ts'}),
    diagnostic(1, {filename: '/host/Test.ts'}),
    diagnostic(1, {filename: 'res://.godot/GodotJS/src/Test.js'}),
    diagnostic(1, {line: 1}),
    diagnostic(1, {message: '中'.repeat(342)}),
    diagnostic(1, {stack: '🧪'.repeat(1025)}),
  ]) assert.equal(readScriptDiagnostic(entry), undefined);
  assert.equal(isScriptDiagnosticWatermark({accepted: 0, omitted: 3}), true);
  assert.equal(isScriptDiagnosticWatermark({accepted: 201, omitted: 0}), true);
  assert.equal(isScriptDiagnosticWatermark({accepted: 201, omitted: -1}), false);
});

test('sender keeps long Unicode messages and stacks at complete character boundaries', () => {
  const entries = [];
  const sender = createScriptDiagnosticSender(entry => entries.push(entry));
  sender.offer({message: '中'.repeat(342)});
  sender.offer({message: 'short error', stack: 'S' + '🧪'.repeat(1024)});
  assert.deepEqual(sender.finish(), {accepted: 2, omitted: 0});
  assert.deepEqual(entries, [
    diagnostic(1, {message: '中'.repeat(341)}),
    diagnostic(2, {message: 'short error', stack: 'S' + '🧪'.repeat(1023)}),
  ]);
});

test('capture retains only an ordered prefix and snapshots omit stacks by default', () => {
  const buffer = new ScriptDiagnosticBuffer();
  buffer.accept(diagnostic(1), 0);
  assert.equal(read(buffer).capture, 'starting');
  assert.equal(read(buffer).accepted, 0);
  buffer.open();
  buffer.accept(diagnostic(1, {stack: 'first stack'}), 0);
  buffer.accept(diagnostic(1), 0);
  buffer.accept(diagnostic(3), 0);
  buffer.accept(diagnostic(2, {stack: 'second stack'}), 0);
  assert.deepEqual(read(buffer, 1).entries, [diagnostic(2)]);
  assert.equal(read(buffer, 1).truncated, 1);
  assert.equal(read(buffer, 2, true).entries[0].stack, 'second stack');
  read(buffer, 2, true).entries[0].message = 'outside mutation';
  buffer.seal({accepted: 3, omitted: 0});
  buffer.interrupt();
  assert.equal(read(buffer).capture, 'interrupted');
  assert.equal(read(buffer).entries[0].message, 'caught');
});

test('the latest error remains visible while a full diagnostic buffer is open', () => {
  const receiver = new ScriptDiagnosticBuffer();
  receiver.open();
  for (let sequence = 1; sequence <= 200; sequence++)
    receiver.accept(diagnostic(sequence), 0);
  receiver.accept(diagnostic(201, {message: 'different error'}), 0);
  assert.deepEqual(read(receiver, 1), {
    run, releaseId: 'release', capture: 'open', entries: [diagnostic(201, {message: 'different error'})],
    accepted: 201, omitted: 1, truncated: 199,
  });
  receiver.seal({accepted: 201, omitted: 2});
  receiver.interrupt();
  assert.equal(read(receiver).capture, 'sealed');
  assert.equal(read(receiver).omitted, 3);
  receiver.accept(diagnostic(202), 2);
  assert.equal(read(receiver).accepted, 201);
});

test('sender limits a single turn and forwards its last error before returning final counts', async () => {
  const messages = [];
  const sender = createScriptDiagnosticSender((entry, omitted) => messages.push({entry, omitted}));
  sender.offer({message: 'earlier turn'});
  await Promise.resolve();
  for (let i = 0; i < 200; i++) sender.offer({message: 'repeated'});
  sender.offer({message: 'different error'});
  assert.deepEqual(sender.finish(), {accepted: 17, omitted: 185});
  await Promise.resolve();
  assert.deepEqual(messages[16], {entry: diagnostic(17, {message: 'different error'}), omitted: 185});
  assert.equal(messages.length, 17);
});

test('failed telemetry transport is counted in the final receipt', () => {
  const sender = createScriptDiagnosticSender(() => {throw Error('closed port');});
  sender.offer({message: 'caught'});
  assert.deepEqual(sender.finish(), {accepted: 0, omitted: 1});
});
