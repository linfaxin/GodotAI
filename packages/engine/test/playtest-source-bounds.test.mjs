import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isProjectData } from '../dist/browser/protocol.js';
import { CaptureEventReceiver } from '../dist/playtest/capture-frame-parts.js';
import { PlaytestSession } from '../dist/playtest/session.js';
import { contract, frame, header } from './fixtures/portable-record.mjs';

function sourceFrame(step, body, operations) {
  const storeCommits = Array.from({ length: 129 }, (_, i) => ({
    reason: 'inc', timestamp: step, ...(i === 0 && operations && { operations }),
    ...(i < 128 && { state: { kind: 'delta', json: JSON.stringify([['set', ['v'], (step - 1) * 129 + i + 1]]) } }),
  }));
  return { ...frame(step, { v: step * 129, body }), storeCommits };
}

async function replay(t, frames, options = { compareCommits: true }, v9 = true, supported = true) {
  let deliver;
  const messages = [], batches = [], owner = {}, receiver = new CaptureEventReceiver();
  const session = new PlaytestSession({
    subscribe(fn) { deliver = fn; return () => {}; },
    command(message) {
      const { channel, command, request, transferId, transferChecksum } = message;
      assert.ok(isProjectData(message), command);
      messages.push(command);
      let step = 0;
      if (command === 'command-payload-part') assert.ok(receiver.accept(owner, message));
      if (command === 'source') {
        const batch = transferId ? [receiver.consumePayload(owner, transferId, transferChecksum)] : message.frames;
        batches.push(batch);
        step = batch.at(-1).step;
      }
      deliver({ type: 'project', runId: 'bounded', data: { channel, kind: 'ack', command, request, step,
        streaming: true, ...(supported && message.compareCommits && { compareCommits: true }) } });
      return true;
    },
  }, 'bounded');
  t.after(() => session.close());
  const project = { ...contract, historyRequirement: 'full', ...(v9 && { archiveProtocol: 9, storeHistoryMode: 'dense' }) };
  await session.prepare({ ...header, contract: project }, frames.length, frames.length, async () => frames, options);
  return { batches, messages };
}

test('source preflights the entire envelope before dispatch and keeps valid batches intact', async t => {
  for (const length of [15_500, 16_000]) {
    const frames = [1, 2].map(step => sourceFrame(step, Array(length).fill(0)));
    assert.ok(Buffer.byteLength(JSON.stringify(frames)) < 120 * 1024);
    const { batches } = await replay(t, frames);
    assert.equal(batches.length, length === 15_500 ? 1 : 2);
    assert.deepEqual(batches.flat(), frames);
  }
});

test('ordinary and candidate replay split a board update batch that fits in bytes but exceeds the node limit', async t => {
  const frames = Array.from({ length: 24 }, (_, i) => frame(i + 1, { board: Array(40 * 40).fill(0), turn: i + 1 }));
  const source = frames.map(f => ({ ...f, storeCommits: [{ reason: 'move', timestamp: f.step }] }));
  assert.ok(Buffer.byteLength(JSON.stringify(source)) < 120 * 1024);
  for (const options of [{}, { candidate: true }]) {
    const { batches } = await replay(t, source, options);
    assert.ok(batches.length > 1);
    assert.deepEqual(batches.flat(), frames);
  }
});

test('a small v9 frame too deep for source is split and reassembled before playback', async t => {
  const body = Array(9).fill(0).reduce(next => ({ next }), 0);
  const sample = sourceFrame(1, body, [{ kind: 'set', path: [], value: { v: 1, body } }]);
  assert.ok(Buffer.byteLength(JSON.stringify(sample)) < 64 * 1024);
  const { messages, batches } = await replay(t, [sample]);
  assert.deepEqual(messages, ['prepare', 'command-payload-part', 'command-payload-part', 'source', 'seek']);
  assert.deepEqual(batches, [[sample]]);
  await assert.rejects(replay(t, [sample], { compareCommits: true }, false), /source-capacity/);
});

test('strict replay requires an echo, old read-only and candidate runs omit commits without changing the source', async t => {
  const sample = sourceFrame(1, 'sample');
  await assert.rejects(replay(t, [sample], { compareCommits: true }, true, false), /comparison-unconfirmed/);
  for (const opts of [{}, { compareCommits: true, candidate: true }]) {
    const { batches } = await replay(t, [sample], opts, true, false);
    assert.equal(batches[0][0].storeCommits, undefined);
    assert.equal(sample.storeCommits.length, 129);
  }
});
