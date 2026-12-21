import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { isProjectData } from '../dist/browser/protocol.js';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';
import { projectEventCharge } from '../dist/browser/dedicated/worker-project-channel.js';
import { DEFAULT_WORKER_RUN_CONFIGURATION } from '../dist/browser/dedicated/worker-protocol.js';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { CAPTURE_FRAME_BYTES, CaptureEventReceiver } from '../dist/playtest/capture-frame-parts.js';
import { ControlledPlaytestStore, PlaytestController, PLAYTEST_CHANNEL } from '../dist/playtest/game.js';
import { PlaytestRecording } from '../dist/playtest/recording.js';
import { PlaytestCommandRejected, PlaytestSession } from '../dist/playtest/session.js';
import { createPortableFixture } from './fixtures/portable-record.mjs';

const { maxProjectEvents, maxProjectBytes } = DEFAULT_WORKER_RUN_CONFIGURATION.budgets;
const clock = step => ({ physicsFrame: step, iteration: step, rendersBeforeStep: step });
const event = data => ({ type: 'project', runId: 'run', data });

test('a step acknowledges only a positive position and cannot also report a failure', async t => {
  let receive, reply;
  const session = new PlaytestSession({
    subscribe(fn) { receive = fn; return () => {}; },
    command({command, request}) {
      receive(event({channel: PLAYTEST_CHANNEL,kind:'ack',request,command,...reply}));
      return true;
    },
  }, 'run');
  t.after(() => session.close());
  for (reply of [{step:0},{step:1,reason:'failure'},{step:1.1}])
    await assert.rejects(session.captureStep({steps:1}),/Invalid playtest step receipt/);
  reply = {step:1,matched:true};
  assert.deepEqual(await session.captureStep({steps:1}),{step:1});
  reply = {step:2};
  assert.deepEqual(await session.captureStep({steps:1}),{step:2});
});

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

function boundedChannel(t, purpose = 'capture', version = 2, inputFrames = false) {
  const owner = {}, receiver = new CaptureEventReceiver(), packets = [], frames = [];
  let receive, payload = '', bytes = 0, fragmentBytes = 0, wireBytes = 0;
  const worker = createWorkerPlaytest(purpose, {
    status: () => ({ identity: owner, ready: true }), startupComplete: () => true,
    post(packet, serialized = JSON.stringify(packet)) {
      const charge = projectEventCharge(packet, serialized, maxProjectBytes);
      if (packets.length >= maxProjectEvents || bytes + charge.bytes > maxProjectBytes
        || fragmentBytes + charge.fragmentBytes > CAPTURE_FRAME_BYTES) return false;
      bytes += charge.bytes;
      fragmentBytes += charge.fragmentBytes;
      wireBytes += Buffer.byteLength(serialized);
      packets.push(packet);
      return receiver.deliver(owner, packet, data => receive(event(data)));
    },
  });
  const contract = { version, ...(inputFrames && { inputFrames }), stateVersion: 'demo', tickRate: 60, actions: ['go'], assertions: { valid: 'invariant' },
    archiveProtocol: 9, storeHistoryMode: 'dense', historyRequirement: { commits: 3 } };
  const game = new PlaytestController({
    contract, store: new ControlledPlaytestStore('demo', {}), staged: {}, pause() {}, advance() {},
    applyInput() { payload = 'x'.repeat(600 * 1024); },
    observe: () => ({ native: { payload }, assertions: { valid: true } }),
    publish: value => isProjectData(value) && worker.event(value, JSON.stringify(value), owner),
  });
  const session = new PlaytestSession({
    subscribe(fn) { receive = fn; return () => {}; },
    command(msg) {
      // A new source window arrives after the host has received the previous events.
      if (msg.command === 'source-ready') bytes = fragmentBytes = 0;
      return worker.command(msg, (_, value) => game.command(value));
    },
  }, 'run');
  t.after(() => session.close());
  session.subscribe(packet => { if (packet.kind === 'frame') frames.push(packet.frame); });
  game.ready();
  game.postStep(clock(0));
  return { session, packets, frames, get wireBytes() { return wireBytes; }, get fragmentBytes() { return fragmentBytes; },
    tick(step, value = '') {
      payload = value;
      worker.beginIteration(step);
      game.advance(1 / 60);
      game.postStep(clock(step));
    },
  };
}

test('v2 admits one escaped 1 MiB frame, its final packet and its step acknowledgement before any Worker receipt', async t => {
  const channel = boundedChannel(t);
  const { session, packets, frames } = channel;
  await session.send('record', { manual: true, compareCommits: true });
  const expected = { step: 1, input: [], held: [], store: {}, native: { payload: '' }, assertions: { valid: true },
    effects: [], nativeSource: 'project', storeCommits: [], clock: { ...clock(1), rendersBeforeStep: 0, source: 'worker' } };
  // Every backslash is escaped in the frame, then escaped again in the fragment envelope.
  const space = CAPTURE_FRAME_BYTES - Buffer.byteLength(JSON.stringify(expected));
  expected.native.payload = '\\'.repeat(Math.floor(space / 2)) + (space % 2 ? 'x' : '');
  const tick = step => {
    const reply = session.captureStep({ steps: 1 });
    channel.tick(step, expected.native.payload);
    return reply;
  };
  assert.equal((await tick(1)).step, 1);
  assert.ok(channel.wireBytes > 2 * CAPTURE_FRAME_BYTES);
  assert.equal(channel.fragmentBytes, CAPTURE_FRAME_BYTES - Buffer.byteLength(',"source":"worker"'));
  assert.deepEqual(packets.slice(-2).map(p => p.kind), ['frame', 'ack']);
  assert.equal(packets.at(-1).command, 'capture-step');
  assert.equal(Buffer.byteLength(JSON.stringify(frames[0])), CAPTURE_FRAME_BYTES);
  assert.deepEqual(frames, [expected]);
  await assert.rejects(tick(2), /transport-capacity/);
  assert.equal(frames.length, 1);
});

test('a small maximum-depth frame is split before the event envelope exceeds the channel depth', async t => {
  const { session, tick, frames, packets } = boundedChannel(t);
  await session.send('record', { manual: true, compareCommits: true });
  let value = 1;
  for (let i = 0; i < 14; i++) value = { child: value };
  const reply = session.captureStep({ steps: 1 });
  tick(1, value);
  assert.equal((await reply).step, 1);
  assert.deepEqual(frames[0].native.payload, value);
  assert.equal(packets.filter(p => p.kind === 'capture-fragment').length, 2);
});

test('v2 parks a large candidate from one payload and preserves the v1 candidate stream', async t => {
  for (const version of [1, 2]) {
    const { session, frames, packets, tick } = boundedChannel(t, 'verify', version);
    const baseline = await session.send('describe');
    const events = [];
    session.subscribe(e => { if (e.kind === 'frame' || e.kind === 'parked') events.push(e); });
    await session.prepare(baseline, 2, 2, async () => [1, 2].map(step => ({
      ...baseline.initial, step, input: [], held: [], effects: [], clock: clock(step),
    })), { candidate: true });
    tick(1);
    const payload = 'x'.repeat(version === 2 ? 600 * 1024 : 32);
    tick(2, payload);
    assert.deepEqual(events.map(e => [e.kind, e.frame.step]), [['frame', 1], ['frame', 2], ['parked', 2]]);
    assert.equal(frames[1].native.payload, payload);
    assert.equal(events.at(-1).frame.clock.source, 'worker');
    assert.deepEqual(packets.filter(p => p.kind === 'frame' || p.kind === 'parked').map(p => p.kind),
      version === 1 ? ['frame', 'frame', 'parked'] : ['frame', 'parked']);
    if (version === 2) assert.equal(events.at(-1).frame, frames[1]);
  }
});

test('v2 candidate input frames share one archive read but return transport credit between frames', async t => {
  const { session, frames, packets } = boundedChannel(t, 'verify', 2, true);
  const baseline = await session.send('describe');
  const reads = [];
  await session.prepare(baseline, 2, 2, async (first, last) => {
    reads.push([first, last]);
    return [1, 2].map(step => ({ ...baseline.initial, step, kind: 'input-only', simulationStep: 0,
      inputTimeMs: step, input: [], held: [], effects: [], clock: clock(0) }));
  }, { candidate: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads, [[1, 2]]);
  assert.deepEqual(frames.map(frame => frame.step), [1, 2]);
  assert.ok(packets.some(packet => packet.kind === 'parked' && packet.step === 2));
});

test('fragment accounting charges UTF-8 and preserves v1, ordinary messages and smaller custom budgets', () => {
  const part = { channel: PLAYTEST_CHANNEL, kind: 'capture-fragment', contractVersion: 2,
    id: 1, index: 0, count: 2, text: '雪\\"' };
  const size = p => Buffer.byteLength(JSON.stringify(p));
  const charge = (p, limit = maxProjectBytes) => projectEventCharge(p, JSON.stringify(p), limit);
  assert.deepEqual(charge(part), { bytes: size({ ...part, text: '' }), fragmentBytes: Buffer.byteLength(part.text) });
  for (const packet of [{ ...part, contractVersion: 1 }, { ...part, contractVersion: undefined },
    { ...part, channel: 'diagnostic' }, { ...part, kind: 'frame' }])
    assert.deepEqual(charge(packet), { bytes: size(packet), fragmentBytes: 0 });
  assert.deepEqual(charge(part, CAPTURE_FRAME_BYTES - 1), { bytes: size(part), fragmentBytes: 0 });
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
  assert.deepEqual(observed, [{ channel: PLAYTEST_CHANNEL, kind: 'run-exited' }]);
});
