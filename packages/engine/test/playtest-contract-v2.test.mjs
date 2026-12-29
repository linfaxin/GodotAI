import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { isProjectData } from '../dist/browser/protocol.js';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { CAPTURE_FRAME_BYTES, CaptureEventReceiver, frameChecksum } from '../dist/playtest/capture-frame-parts.js';
import { compatiblePlaytestCandidate, ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController,
  validPlaytestContract, validPlaytestFrame } from '../dist/playtest/game.js';
import { PlaytestRecording } from '../dist/playtest/recording.js';
import { PlaytestCommandRejected, PlaytestSession } from '../dist/playtest/session.js';
import { contract, frame, header } from './fixtures/portable-record.mjs';

const project = { ...contract, version: 2, archiveProtocol: 9, storeHistoryMode: 'dense',
  checkpointTakeover: true, historyRequirement: { commits: 3 } };
const strict = { manual: true, compareCommits: true };
const clock = n => ({ physicsFrame: n, iteration: n, rendersBeforeStep: 0 });
const bytes = value => Buffer.byteLength(JSON.stringify(value));

function connect(t, command) {
  const observed = [], sent = [];
  let receive, stops = 0;
  const deliver = data => receive({ runId: 'run', type: 'project', data });
  const session = new PlaytestSession({
    subscribe(fn) { receive = fn; return () => {}; }, // Keep delivering queued events after unbinding.
    async stop() { stops++; },
    command(packet) {
      sent.push(packet);
      assert.ok(isProjectData(packet), packet.command);
      return command(packet, deliver);
    },
  }, 'run');
  t.after(() => session.close());
  session.subscribe(event => observed.push(event));
  return { session, sent, observed, stops: () => stops };
}

test('the first describe validates the full contract without ready and pins its version', async t => {
  for (const bad of [{ version: 3 }, { archiveProtocol: 8 }, { storeHistoryMode: 'detailed' },
    { actions: [] }, { historyRequirement: { commits: 0 } }, { checkpointRetention: 'yes' }])
    assert.equal(validPlaytestContract({ ...project, ...bad }), false);
  assert.equal(compatiblePlaytestCandidate(contract, project), false);
  for (const [declared, echo, accepted] of [
    [contract, undefined, true], [contract, 1, true], [contract, 2, false], [project, undefined, false],
    [project, 1, false], [project, 2, true], [{ ...project, actions: [] }, 2, false], [{ ...project, version: 3 }, 3, false],
  ]) {
    const h = connect(t, (packet, deliver) => {
      const first = packet.request === 1;
      deliver({ ...packet, kind: 'ack', contract: first ? declared : declared.version === 2 ? contract : project,
        contractVersion: first ? echo : declared.version === 2 ? 1 : 2 });
      return true;
    });
    if (accepted) await h.session.send('describe');
    await assert.rejects(h.session.send('describe'), /incompatible-contract/);
    await assert.rejects(h.session.send('seed-storage', { storage: {} }), /ended/);
    assert.deepEqual(h.observed.map(e => e.kind), accepted ? ['ack', 'run-exited'] : ['run-exited']);
    assert.equal(h.stops(), 1);
    assert.equal(h.sent[0].contractVersion, undefined);
    if (accepted && declared === project) assert.equal(h.sent[1].contractVersion, 2);
  }
});

test('an unconfirmed capture cannot publish its synchronous first frame or start a write', async t => {
  for (const bad of [{ contractVersion: 1 }, { contractVersion: undefined }, { command: 'takeover' },
    { request: 99 }, { manual: undefined }, { compareCommits: undefined }, { captureId: -1 }]) {
    const h = connect(t, (packet, deliver) => {
      if (packet.command === 'describe') deliver({ ...packet, kind: 'ack', contract: project, contractVersion: 2 });
      else {
        deliver({ ...packet, kind: 'ack', captureId: 7, ...bad });
        deliver({ channel: PLAYTEST_CHANNEL, kind: 'frame', captureId: 7, frame: frame(1) });
      }
      return true;
    });
    await h.session.send('describe');
    let writes = 0, published = 0;
    const writer = new PlaytestRecording({ chunked: true, contractVersion: 2, async finish() {},
      async append() { writes++; return { through: 1 }; }, publish() { published++; } }, 'original');
    h.session.subscribe(event => { if (event.kind === 'frame') writer.frame(event.frame); });
    await assert.rejects(h.session.send('record', strict), e => !(e instanceof PlaytestCommandRejected));
    assert.equal((await writer.end()).acceptedThrough, 0);
    assert.deepEqual([h.stops(), writes, published], [1, 0, 0]);
    assert.deepEqual(h.observed.map(e => e.kind), ['ack', 'run-exited']);
  }
});

test('a wrong-version progress receipt ends a running writer and finalizes its durable prefix once', async t => {
  const finished = [];
  let post;
  const h = connect(t, (packet, deliver) => {
    post = deliver;
    if (packet.command === 'describe') deliver({ ...packet, kind: 'ack', contract: project, contractVersion: 2 });
    else if (packet.command === 'record') deliver({ ...packet, kind: 'ack', captureId: 7 });
    else {
      assert.equal(packet.command, 'confirm-capture');
      deliver({ ...packet, kind: 'ack', contractVersion: 1 });
      deliver({ channel: PLAYTEST_CHANNEL, kind: 'frame', captureId: 7, frame: frame(17) });
    }
    return true;
  });
  await h.session.send('describe');
  const writer = new PlaytestRecording({
    chunked: true, contractVersion: 2,
    async append(_, rows) { return { through: rows.at(-1).step }; },
    async finish(...args) { finished.push(args); },
    publish(row, _, progress) {
      if (progress) void h.session.send('confirm-capture', { captureId: 7, step: row.step, progress }).catch(() => {});
    },
  }, 'original');
  t.after(() => writer.end());
  h.session.subscribe(event => {
    if (event.kind === 'frame' && event.captureId === 7) writer.frame(event.frame, false, event.commitProgress);
    if (event.kind === 'run-exited') void writer.end('runtime-exited');
  });
  await h.session.send('record', { compareCommits: true, commitBarrier: true, commitProgress: true });
  for (let step = 1; step <= 16; step++)
    post({ channel: PLAYTEST_CHANNEL, kind: 'frame', captureId: 7, frame: frame(step), commitProgress: step === 16 });
  await writer.waitForCommit(16);
  assert.ok(writer.stopping);
  assert.equal((await writer.result).reason, 'runtime-exited');
  assert.deepEqual(finished, [['original', 'runtime-exited', 16, false]]);
  assert.deepEqual([h.stops(), writer.receivedThrough, writer.writtenThrough], [1, 16, 16]);
  assert.equal(h.observed.filter(e => e.kind === 'run-exited').length, 1);
  assert.equal(h.observed.at(-1).kind, 'run-exited');
});

// Install the listener after ready, as a native entry does. Route the actual bounded game packets.
async function driver(t, count, alter = () => {}, declaration = project, initial = { v: 0 }) {
  const store = new ControlledPlaytestStore(declaration.stateVersion, initial);
  const receiver = new CaptureEventReceiver(), owner = {};
  let post, installed = 0;
  const game = new PlaytestController({
    store, contract: declaration, staged: {}, pause() {},
    advance() { for (let i = 1; i <= count; i++) store.commitChange('inc', draft => { draft.v = i; }); },
    observe: () => ({ native: {}, assertions: { reached: true } }),
    restore: { validate: () => true, rebuild() { installed++; return true; }, present() {} },
    publish(data) { return receiver.deliver(owner, data, value => post?.(value)); },
  });
  game.ready();
  game.postStep(clock(0));
  const h = connect(t, (packet, deliver) => {
    post = deliver;
    alter(packet);
    return game.command(packet);
  });
  const baseline = await h.session.send('describe');
  assert.equal(baseline.contractVersion, 2);
  return { ...h, game, baseline, store, installed: () => installed,
    tick() { game.advance(1 / 60); game.postStep(clock(1)); } };
}

async function capture(t, count, initial) {
  const h = await driver(t, count, undefined, project, initial);
  await h.session.send('record', strict);
  const done = h.session.captureStep({ steps: 1 });
  h.tick();
  await done;
  const row = h.observed.find(e => e.kind === 'frame').frame;
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = adaptPlaytestDatabase(sqlite);
  const archive = PlaytestArchive.create(db, { ...header, contract: project, initial: h.baseline.initial, storeHistoryDurationMs: 10000 });
  archive.append('original', [row]);
  archive.finish('original', 'complete');
  const reopened = PlaytestArchive.open(db);
  const { frame: saved, frameId: expectedFrameId } = reopened.frameTarget('original', 1);
  assert.equal(saved.storeCommits.length, count);
  return { row: saved, expectedFrameId, header: reopened.header, ...reopened.checkpointStoreHistoryReceipt('original', 1, expectedFrameId),
    read: async (first, last) => reopened.checkedReplayFrames('original', first, last) };
}

test('v2 admits 8192 small commits in one step and refuses 8193 before publishing the frame', async t => {
  const { row, history, expectedFrameId } = await capture(t, 8192);
  assert.equal(validPlaytestFrame(row, { ...project, version: 1 }, 1), false);
  const h = await driver(t, 0);
  await h.session.restoreState(row, 1, async () => [], { history, expectedFrameId });
  const restored = h.store.storeHistory;
  assert.equal(restored.getFrameInfoAt(restored.getCurrentFrameIndex() - 3).state.v, 8189);
  const full = await driver(t, 0, undefined, { ...project, historyRequirement: 'full' });
  await assert.rejects(full.session.restoreState(row, 1, async () => [], { history, expectedFrameId }), /checkpoint-history-insufficient/);
  assert.equal(full.installed(), 0);
  const overflow = await driver(t, 8193);
  await overflow.session.send('record', strict);
  const done = overflow.session.captureStep({ steps: 1 });
  overflow.tick();
  await assert.rejects(done);
  assert.equal(overflow.observed.some(e => e.kind === 'frame'), false);
  assert.equal(overflow.observed.at(-1).reason, 'frame-capacity');
  assert.equal(overflow.observed.at(-1).budget, undefined);
});

test('v2 rejects a byte-trimmed checkpoint before installation but can replay the complete frame and take over', async t => {
  // Only v changes. The dense frame fits, but the checkpoint also needs its baseline.
  const initial = { v: 0, name: '静'.repeat(21_650) };
  const { row, header, history, expectedFrameId, coverage, read } = await capture(t, 128, initial);
  assert.equal(coverage.status, 'partial');
  assert.deepEqual(coverage.reasons, ['byte_limit']);
  const direct = await driver(t, 0, undefined, project, initial);
  await assert.rejects(direct.session.restoreState(row, 1, read, { history, expectedFrameId }), /checkpoint-history-insufficient/);
  assert.equal(direct.installed(), 0);
  assert(!direct.sent.some(p => p.command === 'restore-checkpoint' || p.command === 'checkpoint-history-chunk'));

  const replay = await driver(t, 128, undefined, project, initial);
  await replay.session.prepare(header, 1, 1, read);
  replay.tick();
  assert.equal(replay.observed.at(-1).kind, 'parked');
  await replay.session.send('takeover', { ...strict, step: 1 });
  const restored = replay.store.storeHistory;
  assert.equal(restored.getFrameInfoAt(restored.getCurrentFrameIndex() - 3).state.v, 125);
});

test('history fragments detect changes after sending, strict replay detects changes before sending', async t => {
  const { row, history, expectedFrameId, header } = await capture(t, 1024);
  const change = text => text.replace('"v":1021', '"v":1022');
  assert.notEqual(change(history), history);
  for (const fault of ['modified', 'reordered', 'checksum', 'version']) {
    const h = await driver(t, 0, packet => {
      if (packet.command === 'checkpoint-history-chunk') {
        if (fault === 'modified') packet.chunk = change(packet.chunk);
        if (fault === 'reordered' && packet.index === 1) packet.index++;
        if (fault === 'version' && packet.index === 1) delete packet.contractVersion;
      }
      if (packet.command === 'restore-checkpoint' && fault === 'checksum') delete packet.historyChecksum;
    });
    await assert.rejects(h.session.restoreState(row, 1, async () => [], { history, expectedFrameId }),
      fault === 'version' ? /incompatible-contract/ : /invalid-checkpoint-history/);
    assert.deepEqual([h.installed(), h.store.value.v], [0, 0]);
  }
  const prior = await driver(t, 0);
  await prior.session.restoreState(row, 1, async () => [], { history: change(history), expectedFrameId });
  assert.ok(prior.sent.slice(1).every(p => p.contractVersion === 2));
  assert.equal(prior.sent.at(-1).historyChecksum, frameChecksum([change(history)]));
  const restored = prior.store.storeHistory;
  assert.equal(restored.getFrameInfoAt(restored.getCurrentFrameIndex() - 3).state.v, 1022);
  const replay = await driver(t, 1024);
  row.storeCommits[1020].state = row.storeCommits[1021].state;
  await replay.session.prepare(header, 1, 1, async () => [row]);
  replay.tick();
  const failure = replay.observed.at(-1);
  assert.equal(failure.kind, 'replay-ended');
  assert.deepEqual(failure.differences, ['storeCommits.state-1020']);
  assert.equal(failure.verifiedThrough, 0);
  assert.ok(replay.sent.some(p => p.command === 'command-payload-part'));
  assert.ok(replay.sent.slice(1).every(p => p.contractVersion === 2));
});

test('only checkpointTakeover permits a v2 installation, and a correlated refusal remains usable', async t => {
  const { checkpointTakeover, ...readOnly } = project;
  const h = await driver(t, 0, undefined, readOnly);
  const row = frame(1);
  const unavailable = e => e instanceof PlaytestCommandRejected && e.message === 'checkpoint-unavailable';
  await assert.rejects(h.session.restoreState(row, 1, async () => []), unavailable);
  assert.equal(h.sent.length, 1);
  await assert.rejects(h.session.send('restore-checkpoint', { frame: row, steps: 1, compareCommits: true }), unavailable);
  await assert.rejects(h.session.send('record', { manual: true }), /store-commit-comparison-required/);
  assert.equal((await h.session.send('describe')).mode, 'idle');
  assert.equal(h.installed(), 0);
  assert.equal(h.stops(), 0);
});

test('history and frame transport admit exactly 8 MiB and 1 MiB and reject one extra byte before staging', async t => {
  const saved = await capture(t, 3);
  const { expectedFrameId } = saved;
  const row = { ...saved.row, padding: '' };
  row.padding = 'a'.repeat(CAPTURE_FRAME_BYTES - bytes(row));
  const history = saved.history.padEnd(8 * CAPTURE_FRAME_BYTES);
  assert.equal(Buffer.byteLength(history), 8 * CAPTURE_FRAME_BYTES);
  const h = await driver(t, 0);
  await h.session.restoreState(row, 1, async () => [], { history, expectedFrameId });
  assert.equal(h.installed(), 1);
  assert.equal(h.sent.filter(p => p.command === 'checkpoint-history-chunk').length, 512);
  assert.ok(h.sent.some(p => p.command === 'command-payload-part'));
  const over = await driver(t, 0);
  await assert.rejects(over.session.restoreState({ ...row, padding: row.padding + 'a' }, 1, async () => [], { history, expectedFrameId }));
  await assert.rejects(over.session.restoreState(row, 1, async () => [], { history: history + ' ', expectedFrameId }));
  assert.ok(over.sent.every(p => p.command === 'describe'));
  assert.equal(over.installed(), 0);
});

test('the version marker counts against the source node budget before batching', async t => {
  const frames = [1, 2].map(step => ({ ...frame(step, { list: [] }), storeCommits: [] }));
  const packet = { channel: PLAYTEST_CHANNEL, command: 'source', request: 3, frames };
  const nodes = obj => 1 + (obj && typeof obj === 'object' ? Object.values(obj).reduce((n, v) => n + nodes(v), 0) : 0);
  const remaining = 32768 - nodes(packet);
  frames[0].store.list = Array(Math.floor(remaining / 2)).fill(0);
  frames[1].store.list = Array(Math.ceil(remaining / 2)).fill(0);
  assert.ok(isProjectData(packet));
  assert.ok(!isProjectData({ ...packet, contractVersion: 2 }));
  const h = connect(t, (packet, deliver) => {
    const { channel, command, request } = packet;
    deliver({ channel, command, request, kind: 'ack', contractVersion: 2,
      ...(command === 'describe' && { contract: project }),
      ...(command === 'prepare' && { streaming: true, compareCommits: true }),
      ...(command === 'source' && { step: packet.frames.at(-1).step }),
      ...(command === 'takeover' && { manual: true, compareCommits: true }) });
    return true;
  });
  await h.session.prepare({ ...header, contract: project }, 2, 2, async () => frames);
  assert.deepEqual(h.sent.filter(p => p.command === 'source').map(p => p.frames.length), [1, 1]);
  await assert.rejects(h.session.send('takeover', { ...strict, inputHandoff: 'script' }), /capability-unconfirmed/);
  assert.equal(h.observed.at(-2).command, 'seek');
  assert.equal(h.observed.at(-1).kind, 'run-exited');
});

test('v2 measures the final worker clock before the backlog and drains only the accepted prefix', async () => {
  const sized = (step, extra = 0) => {
    const row = frame(step, { v: step, pad: '' });
    row.clock.source = 'worker';
    row.store.pad = 'x'.repeat(CAPTURE_FRAME_BYTES - bytes(row) + extra);
    return row;
  };
  for (const overflow of [0, 1]) {
    const saved = [];
    const writer = new PlaytestRecording({
      chunked: true, contractVersion: 2, async finish() {}, publish() {},
      async append(_, rows) { saved.push(...rows); return { through: rows.at(-1).step }; },
    }, 'original');
    writer.frame(sized(1), true);
    writer.frame(sized(2));
    const next = sized(3, overflow);
    assert.ok(bytes({ ...next, clock: clock(3) }) <= CAPTURE_FRAME_BYTES);
    writer.frame(next);
    const result = await writer.end();
    assert.equal(result.reason, overflow ? 'frame-capacity' : 'queue-capacity');
    assert.deepEqual([result.confirmedThrough, result.firstMissing], [2, 3]);
    assert.deepEqual(saved.map(bytes), [CAPTURE_FRAME_BYTES, CAPTURE_FRAME_BYTES]);
  }
});
