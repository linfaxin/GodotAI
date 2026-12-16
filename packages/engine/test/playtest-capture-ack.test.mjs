import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';
import { DEFAULT_WORKER_RUN_CONFIGURATION } from '../dist/browser/dedicated/worker-protocol.js';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { CaptureEventReceiver } from '../dist/playtest/capture-frame-parts.js';
import { ControlledPlaytestStore, PlaytestController, PLAYTEST_CHANNEL } from '../dist/playtest/game.js';
import { PlaytestRecording } from '../dist/playtest/recording.js';
import { PlaytestCommandRejected, PlaytestSession } from '../dist/playtest/session.js';
import { createPortableFixture } from './fixtures/portable-record.mjs';

const { maxProjectEvents, maxProjectBytes } = DEFAULT_WORKER_RUN_CONFIGURATION.budgets;
const clock = step => ({ physicsFrame: step, iteration: step, rendersBeforeStep: step });
const event = data => ({ type: 'project', runId: 'run', data });

// Leave the Worker port full until the frame and command reply have both been attempted.
async function exercise(t, { slots = 0, bytes = 25000, count = 1, loseStop = false, failPublish = false }) {
  const owner = {}, sent = [], receiver = new CaptureEventReceiver();
  let receive, recording, initial, pending = 0, used = 0;
  const worker = createWorkerPlaytest('capture', {
    status: () => ({ identity: owner, ready: true }), startupComplete: () => true,
    post(packet, encoded = JSON.stringify(packet)) {
      const size = Buffer.byteLength(encoded);
      if (pending >= maxProjectEvents || used + size > maxProjectBytes) return false;
      pending++;
      used += size;
      return receiver.deliver(owner, packet, data => receive(event(data)));
    },
  });
  const store = new ControlledPlaytestStore('demo', { count: 0, payload: '' });
  const contract = { version: 1, stateVersion: 'demo', tickRate: 60, actions: ['go'],
    assertions: { valid: 'invariant' }, archiveProtocol: 9, storeHistoryMode: 'detailed',
    historyRequirement: { commits: 3 }, checkpointTakeover: true, checkpointVersion: 1 };
  const game = new PlaytestController({
    store, contract, restore: { present() {}, validate: () => true, rebuild: () => true },
    staged: { apply() {} }, pause() {},
    advance() {
      for (let i = 1; i <= count; i++) store.commitChange('inc', draft => {
        draft.count = i;
        draft.payload = String.fromCharCode(65 + i % 26).repeat(count === 1 ? 20 : 2048);
      });
    },
    observe: () => ({ native: {}, assertions: { valid: true } }),
    publish: value => worker.event(value, JSON.stringify(value), owner),
  });
  const session = new PlaytestSession({
    subscribe(fn) { receive = fn; return () => {}; },
    command(msg) {
      sent.push(msg.command);
      return worker.command(msg, (_, value) => game.command(value));
    },
  }, 'run');
  const db = new DatabaseSync(':memory:');
  t.after(() => { session.close(); db.close(); });
  session.subscribe(packet => {
    if (packet.kind === 'ready') initial = packet.initial;
    if (packet.kind === 'frame') recording.frame(packet.frame, packet.commitBarrier, packet.commitProgress);
  });
  game.ready();
  game.postStep(clock(0));
  const adapter = adaptPlaytestDatabase(db);
  const archive = await createPortableFixture(adapter, 9, { contract, initial, storeHistoryDurationMs: 10000 });
  const manual = !loseStop;
  const { captureId } = await session.send('record', { manual });
  recording = new PlaytestRecording({
    chunked: true,
    async append(path, frames) { return archive.append(path, frames); },
    async publish(frame, barrier) {
      if (failPublish) throw Error('publish failed');
      if (barrier) await session.confirmCapture(captureId, frame.step);
    },
    async finish(path, state) { archive.finish(path, state); },
  }, 'original');
  pending = slots;
  used = bytes;
  const step = manual && session.send('capture-step', { advance: { steps: 1 } }, 50).catch(() => null);
  if (!manual) game.input('go', true);
  worker.beginIteration(1);
  game.advance(1 / 60);
  game.postStep(clock(1));
  const reply = await step;
  pending = used = 0;
  await recording.waitForCommit(recording.receivedThrough);
  if (loseStop) pending = maxProjectEvents;
  const stop = (!manual || reply) && await session.send('end-recording',
    { forSeek: true, ...(!manual && { captureId }) }, 50).catch(() => null);
  pending = used = 0;
  const status = await session.send('describe');
  const result = await recording.end(stop ? 'complete' : 'recording-unconfirmed');
  const reopened = PlaytestArchive.open(adapter);
  await reopened.validatePortable();
  assert.equal(reopened.paths()[0].through, result.committedThrough);
  if (result.committedThrough) assert.equal(reopened.frameTarget('original', 1).frame.store.count, count);
  assert.equal(sent.filter(name => name === 'capture-step').length, Number(manual));
  assert.equal(sent.filter(name => name === 'end-recording').length, Number(!manual || !!reply));
  if (stop) assert.deepEqual([stop.captureId, stop.step, stop.captureSeek], [captureId, 1, true]);
  return { status, result };
}

for (const [count, first] of [[128, 57], [1, 62]]) {
  for (const offset of [0, 1, 2]) test(count + ' commits with ' + (first + offset) + ' occupied Worker slots', async t => {
    const { result } = await exercise(t, { slots: first + offset, count });
    const through = offset === 2 ? 0 : 1;
    assert.deepEqual([result.acceptedThrough, result.committedThrough, result.publishedThrough], [through, through, through]);
    assert.equal(result.reason, offset ? 'recording-unconfirmed' : 'complete');
  });
}

test('a full byte budget cannot publish a partial frame', async t => {
  const { result } = await exercise(t, { count: 128, bytes: maxProjectBytes - 1 });
  assert.deepEqual([result.acceptedThrough, result.committedThrough, result.publishedThrough], [0, 0, 0]);
});

test('a parked driver cannot replace a missing stop acknowledgement', async t => {
  const { status, result } = await exercise(t, { loseStop: true });
  assert.equal(status.mode, 'parked');
  assert.equal(result.reason, 'recording-unconfirmed');
  assert.deepEqual([result.acceptedThrough, result.committedThrough, result.publishedThrough], [1, 1, 1]);
});

test('a failed publish preserves the durable frame without confirming it', async t => {
  const { result } = await exercise(t, { failPublish: true });
  assert.equal(result.reason, 'publish-failed');
  assert.deepEqual([result.acceptedThrough, result.committedThrough, result.publishedThrough], [1, 1, 0]);
});

test('late and unrelated receipts cannot relabel a new capture or trigger a stop retry', async t => {
  let receive, stale;
  const observed = [], sent = [];
  const session = new PlaytestSession({
    subscribe(fn) { receive = fn; return () => {}; },
    command(message) {
      sent.push(message.command);
      const reply = { channel: PLAYTEST_CHANNEL, request: message.request, command: message.command };
      if (!stale) stale = { ...reply, kind: 'ack', captureId: 1 };
      else {
        receive(event(stale));
        receive(event({ ...reply, kind: 'rejected', command: 'record', reason: 'capture-commit-pending' }));
      }
      return true;
    },
  }, 'run');
  t.after(() => session.close());
  session.subscribe(packet => observed.push(packet));
  await assert.rejects(session.send('record', {}, 10), /unconfirmed/);
  await assert.rejects(session.endCapture(2, {}, true), error => !(error instanceof PlaytestCommandRejected));
  assert.deepEqual(sent, ['record', 'end-recording']);
  assert.deepEqual(observed, []);
});
