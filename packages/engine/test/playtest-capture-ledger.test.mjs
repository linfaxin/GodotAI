import { createRuntimeBinding } from '../dist/runtime-host.js';
import { CaptureEventReceiver } from '../dist/playtest/capture-frame-parts.js';
import { isProjectData } from '../dist/browser/protocol.js';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { CAPTURE_PART_BYTES, CaptureReceiver, splitCaptureFrame, transferCapture } from '../dist/playtest/capture-transfer.js';
import { ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController } from '../dist/playtest/game.js';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { servePlaytestArchive } from '../dist/playtest/archive-worker.js';
import { BrowserPlaytestStore } from '../dist/playtest/browser-store.js';
import { PlaytestWriteUnconfirmedError, PlaytestRecording } from '../dist/playtest/recording.js';

const hash = '1'.repeat(64);
const run = { runId: 'runtime', workerId: 'worker', runConfigurationHash: hash };
const state = count => ({ store: { count }, native: {}, assertions: { ok: true } });
const header = { buildKey: hash, artifactId: hash, releaseId: hash, descriptorHash: hash, candidateId: hash,
  recordingRun: run, sourceRevision: 0, compiled: {}, packs: [hash], initial: state(0),
  contract: { version: 1, stateVersion: 'test', tickRate: 60, actions: ['step'], assertions: { ok: 'invariant' },
    checkpointVersion: 1, storeHistoryMode: 'detailed' } };
const frame = (step, n = step) => ({ ...state(n), step, input: [], held: [], effects: [],
  clock: { physicsFrame: step, iteration: step, rendersBeforeStep: 0 }, checkpoint: { timers: [], pending: [], heldOrder: [] } });
const original = { generation: 1, captureId: 1, runId: run.runId, requestedPath: 'original', cut: 0, destination: 'original' };
const changed = { code: 'E_PLAYTEST_CAPTURE_CHANGED' };
const conflict = { code: 'E_PLAYTEST_WRITE_CONFLICT' };

// Recreate both ends of the real message protocol on one SQLite file, including the Worker-local owner token.
function fixture(t, protocol, inspect = () => {}) {
  const file = new DatabaseSync(':memory:');
  const id = '/' + crypto.randomUUID() + '.godotrecord';
  const readOwner = () => file.prepare('SELECT * FROM capture_owner').get();
  const db = {
    exec(sql, ...args) { if (args.length) file.prepare(sql).run(...args); else file.exec(sql); },
    one(sql, ...args) { return file.prepare(sql).get(...args); },
    all(sql, ...args) { return file.prepare(sql).all(...args); },
  };
  PlaytestArchive.create(db, protocol ? { ...header, contract: { ...header.contract, archiveProtocol: protocol } } : header);
  const fakeDirectory = { values: () => [], getDirectoryHandle: async () => fakeDirectory };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { storage: { getDirectory: async () => fakeDirectory } } });
  t.after(() => { file.close(); Object.defineProperty(globalThis, 'navigator', previous); });
  class Db {
    exec(sql) { return typeof sql === 'string' ? db.exec(sql) : db.exec(sql.sql, ...sql.bind); }
    selectValue(sql) { return Object.values(db.one(sql))[0]; }
    selectObject(sql, args = []) { return db.one(sql, ...args); }
    selectObjects(sql, args = []) { return db.all(sql, ...args); }
    close() {}
  }
  async function connect(name = id) {
    let listener;
    const scope = { postMessage(data) { listener({ data: structuredClone(data) }); } };
    servePlaytestArchive(scope, '', async () => ({
      installOpfsSAHPoolVfs: async () => ({ OpfsSAHPoolDb: Db, getFileNames: () => [name] }),
    }));
    const storage = new BrowserPlaytestStore({
      addEventListener(type, callback) { if (type === 'message') listener = callback; },
      postMessage(data) { inspect(data); scope.onmessage({ data: structuredClone(data) }); },
      terminate() {},
    });
    t.after(() => storage.close());
    await storage.reopen(name);
    return storage;
  }
  return { id, file, readOwner, connect };
}

for (const mode of ['fork', 'replace']) test(mode + ' lost receipt cannot mint a new writer; exact renewal advances epoch', async t => {
  const { id, connect, readOwner } = fixture(t);
  const writer = await connect();
  await assert.rejects(writer.append('original', [frame(1)], id, 0, original), changed);
  const base = await writer.claimCapture(id, original);
  await writer.append('original', [frame(1), frame(2)], id, 0, base);
  await writer.finish('original', 'complete', id, 0, base, 2);
  await writer.releaseCapture(id, 1);
  const at = { timeline: 'original', step: 1 };
  const fork = mode === 'fork';
  const expected = fork ? await writer.prepareFork(id, at) : await writer.continuationExpectation(id, at);
  const lease = await writer.claimCapture(id, { generation: 2, runId: run.runId, captureId: 2,
    parent: 'original', requestedPath: 'alt', cut: 1 });
  const start = (store, query, n = 102) => fork
    ? store.forkAndAppendFirst(id, 'alt', 'original', 1, frame(2, n), { run, captureId: 2 }, expected.source.frameId,
      0, lease, expected, query)
    : store.continueAndAppendFirst(id, expected, 'alt', frame(2, n), { run, captureId: 2 }, 0, lease, query);
  const first = await start(writer, false);
  const path = fork ? 'alt' : 'original';
  const old = { ...lease, destination: path };
  assert.equal(first.through, 2);
  const restarted = await connect();
  const baseline = readOwner();
  const append = (store, grant, query = false, n = 103) => store.append(path, [frame(3, n)], id, 0, grant, query);
  for (const change of [{ runId: 'other' }, { captureId: 99 }, { cut: 0 }, { requestedPath: 'other' }, { destination: 'other' }])
    await assert.rejects(append(writer, { ...old, ...change }), changed);
  await assert.rejects(append(restarted, old), changed);
  await assert.rejects(start(restarted, true, 999), conflict);
  assert.equal((await start(restarted, true)).through, 2);
  await assert.rejects(append(restarted, old), changed);
  assert.deepEqual(readOwner(), baseline);
  await assert.rejects(restarted.claimCapture(id, old, 1), changed);
  const fresh = await restarted.claimCapture(id, old, 2);
  assert.equal(fresh.epoch, old.epoch + 1);
  await writer.releaseCapture(id, 2);
  await assert.rejects(append(writer, old), changed);
  assert.equal((await append(restarted, fresh)).through, 3);
  const third = await connect();
  const before = readOwner();
  await assert.rejects(append(third, fresh, true, 999), conflict);
  assert.equal((await append(third, fresh, true)).through, 3);
  await assert.rejects(third.append(path, [frame(4)], id, 0, fresh, true), PlaytestWriteUnconfirmedError);
  assert.deepEqual(readOwner(), before);
  const renewed = await third.claimCapture(id, fresh, 3);
  await third.releaseCapture(id, 2, old.epoch);
  await third.finish(path, 'complete', id, 0, renewed, 3);
  assert.equal(readOwner().active, 0);
  const last = await connect();
  assert.equal((await last.finish(path, 'complete', id, 0, renewed, 3, true)).through, 3);
  await assert.rejects(last.finish(path, 'aborted', id, 0, renewed, 3, true), conflict);
  await assert.rejects(last.claimCapture(id, renewed, 3), changed);
  assert.deepEqual((await last.frames(path, 1, 3)).map(f => f.store.count), [1, 102, 103]);
  const other = '/' + crypto.randomUUID() + '.godotrecord';
  const copied = await connect(other);
  await assert.rejects(copied.claimCapture(other, fresh, 3), changed);
  await assert.rejects(copied.append(path, [frame(3, 103)], other, 0, fresh, true), PlaytestWriteUnconfirmedError);
});

test('receipt failure rolls back frame, metadata and writer advancement together', async t => {
  const { id, file, connect, readOwner } = fixture(t);
  const writer = await connect();
  const grant = await writer.claimCapture(id, original);
  const before = readOwner();
  file.exec("CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON capture_receipts BEGIN SELECT RAISE(ABORT,'receipt error'); END;");
  await assert.rejects(writer.append('original', [frame(1)], id, 0, grant), /receipt error/);
  assert.deepEqual(readOwner(), before);
  assert.equal((await writer.summary()).paths[0].through, 0);
  file.exec('DROP TRIGGER fail_receipt');
  assert.equal((await writer.append('original', [frame(1)], id, 0, grant)).through, 1);
  await writer.releaseCapture(id, grant.generation);
  await assert.rejects(writer.append('original', [frame(2)], id, 0, grant), changed);
});

test('lost later batch selects lookup mode and never advances from an unrelated head', async () => {
  const calls = [];
  const recorder = new PlaytestRecording({
    async append(path, frames, receiptOnly) {
      calls.push(receiptOnly);
      if (frames[0].step === 1) return { through: 2 };
      if (!receiptOnly) throw new PlaytestWriteUnconfirmedError('missed response');
      return { through: 7 };
    },
    async reopen() {},
    async finish() { assert.fail('must not finalize a competing writer'); },
  }, 'original');
  recorder.frame(frame(1)); recorder.frame(frame(2));
  assert.equal(await recorder.waitForCommit(2), true);
  recorder.frame(frame(3)); recorder.frame(frame(4));
  const result = await recorder.end();
  assert.deepEqual(calls, [false, false, true]);
  assert.equal(result.observedHead, 7);
  assert.equal(result.committedThrough, 2);
  assert.equal(result.firstMissing, 3);
  assert.equal(result.reason, 'write-conflict');
});

test('512 KiB frame staging validates order, identity, complete digest and UTF-8 before delivery', async () => {
  const data = { long: 'x'.repeat(8191) + '😀' + '中'.repeat(175000) + '\n\u0000' };
  const { pieces, bytes } = splitCaptureFrame(data, 1024 * 1024);
  assert.ok(bytes > 512 * 1024 && pieces.length > 8);
  assert.ok(pieces.every(piece => Buffer.byteLength(piece) <= CAPTURE_PART_BYTES));
  const parts = [];
  const payload = new TextEncoder().encode(pieces.join(''));
  assert.equal(payload.length, bytes);
  const manifest = await transferCapture('scope', payload, async part => { parts.push(part); });
  const receiver = new CaptureReceiver();
  await assert.rejects(receiver.accept(parts[1]), /out-of-order/);
  await receiver.accept(parts[0]);
  await assert.rejects(receiver.accept(parts[0]), /out-of-order/);
  await assert.rejects(receiver.consume(manifest, 'scope'), /Incomplete/);
  await assert.rejects(receiver.accept({ ...parts[0], digest: 'bad' }), /Invalid/);
  const falseManifest = { ...manifest, digest: '0'.repeat(64) };
  for (const part of parts) await receiver.accept({ ...part, manifest: falseManifest });
  await assert.rejects(receiver.consume(falseManifest, 'scope'), /damaged/);
  for (const part of parts) await receiver.accept(part);
  await assert.rejects(receiver.consume(manifest, 'other'), /identity/);
  assert.deepEqual(await receiver.consume(manifest, 'scope'), data);
  await assert.rejects(receiver.consume(manifest, 'scope'), /identity/);
  await assert.rejects(transferCapture('scope', new Uint8Array(3 * 1024 * 1024), async () => assert.fail()), /budget/);
});

const bigFrame = (step, size = 512 * 1024) => ({ ...frame(step), store: { count: step, payload: 'x'.repeat(size) } });

test('large frames flush before the count and time thresholds exhaust staging space', async t => {
  let time = 0;
  t.mock.method(performance, 'now', () => time);
  const saved = [];
  const recorder = new PlaytestRecording({
    chunked: true,
    async append(_path, frames) { saved.push(...frames); return { through: frames.at(-1).step }; },
    publish(snapshot) {
      assert.equal(snapshot, saved[snapshot.step - 1]);
      assert.ok(Object.isFrozen(snapshot.store));
    },
    async finish() {},
  }, 'original');
  t.after(() => recorder.end());
  recorder.frame(frame(1), true);
  assert.ok(await recorder.waitForCommit(1));
  for (let step = 2; step <= 4; step++) {
    time += 1000 / 60;
    recorder.frame(bigFrame(step, 720 * 1024));
    await new Promise(resolve => setImmediate(resolve));
  }
  const result = await recorder.end();
  assert.equal(result.reason, 'complete', result.error);
  assert.equal(result.publishedThrough, 4);
  assert.deepEqual(saved.map(f => f.step), [1, 2, 3, 4]);
});

test('queue capacity reports exact missing step and never commits an oversized logical frame', async () => {
  const recorder = new PlaytestRecording({
    chunked: true,
    async append(path, frames) { assert.deepEqual(frames, [frame(1)]); return { through: 1 }; },
    async finish(path, state, through) { assert.equal(through, 1); assert.equal(state, 'queue-capacity'); },
  }, 'original');
  recorder.frame(frame(1));
  recorder.frame(bigFrame(2, 1024 * 1024));
  const result = await recorder.end();
  assert.equal(result.reason, 'queue-capacity');
  assert.equal(result.firstMissing, 2);
  assert.equal(result.committedThrough, 1);
});

test('V8 still rejects a reassembled oversized single frame but commits valid large batches', async t => {
  const { connect, id, readOwner } = fixture(t);
  const store = await connect();
  const grant = await store.claimCapture(id, original);
  await assert.rejects(store.append('original', [bigFrame(1)], id, 0, grant), /frame|budget|invalid/i);
  assert.equal(readOwner().through, 0);
  const frames = Array.from({ length: 24 }, (_, i) => bigFrame(i + 1, 24000));
  assert.equal((await store.append('original', frames, id, 0, grant)).through, 24);
  assert.equal(readOwner().through, 24);
  assert.deepEqual(await store.frames('original', 24, 24), [frames[23]]);
});

test('V9 queues one 512 KiB frame and advances only after the complete Worker transaction', async t => {
  let count = 0;
  const { connect, id, readOwner } = fixture(t, 9, data => {
    if (data.op === 'capture-part') {
      assert.equal(data.part.index, count++);
      assert.ok(data.part.bytes.length <= CAPTURE_PART_BYTES);
      assert.equal(readOwner().through, 0);
      assert.equal(recorder.writtenThrough, 0);
    }
    if (data.op === 'append') {
      assert.equal(data.frames, undefined);
      assert.equal(data.transfer.count, count);
    }
  });
  const store = await connect();
  const grant = await store.claimCapture(id, original);
  const recorder = new PlaytestRecording({
    chunked: true,
    append: (path, frames, lookup) => store.append(path, frames, id, 0, grant, lookup),
    finish: (path, state, through, lookup) => store.finish(path, state, id, 0, grant, through, lookup),
  }, 'original');
  const source = bigFrame(1);
  recorder.frame(source);
  source.store.payload = 'mutated after enqueue';
  const result = await recorder.end();
  assert.equal(result.reason, 'complete', result.error);
  assert.equal(result.committedThrough, 1);
  assert.equal(count, 9);
  const reopened = await connect();
  assert.deepEqual(await reopened.frames('original', 1, 1), [bigFrame(1)]);
});

test('a changed revision between inspection and claim is rejected before allocating an epoch', async t => {
  const { id, connect, file } = fixture(t, undefined, message => {
    if (message.op === 'claim-capture') file.prepare('UPDATE archive_revision SET token=?').run(crypto.randomUUID());
  });
  const writer = await connect();
  await assert.rejects(writer.claimCapture(id, original), { code: 'E_PLAYTEST_HEAD_CHANGED' });
  assert.equal(file.prepare("SELECT 1 FROM sqlite_schema WHERE name='capture_owner'").get(), undefined);
});

test('browser add-feedback retries a stable note ID without changing another note on that frame', async t => {
  const { id, connect } = fixture(t);
  const writer = await connect();
  const grant = await writer.claimCapture(id, original);
  await writer.append('original', [frame(1)], id, 0, grant);
  const first = await writer.addFeedback(id, { timeline: 'original', step: 1 }, 'earlier');
  const anchor = { timeline: 'original', step: 1, frameId: first.frameId };
  const noteId = crypto.randomUUID();
  const write = (text = 'later') => writer.addFeedback(id, anchor, text, undefined, noteId);
  const receipt = await write();
  assert.equal(receipt.feedbackId, noteId);
  assert.notEqual(first.feedbackId, noteId);
  assert.deepEqual(await write(), receipt);
  await assert.rejects(write('different'), { code: 'feedback_conflict' });
  const next = await writer.append('original', [frame(2)], id, 0, grant);
  assert.equal(next.through, 2);
  assert.deepEqual(await write(), receipt);
});

test('live notes preserve ownership but changed content with the same frame ID, step and revision fails', async t => {
  const { id, connect, file, readOwner } = fixture(t);
  const writer = await connect();
  const grant = await writer.claimCapture(id, original);
  await writer.append('original', [frame(1)], id, 0, grant);
  await writer.addFeedback(id, { timeline: 'original', step: 1 }, 'live note');
  await writer.append('original', [frame(2)], id, 0, grant);
  const before = readOwner();
  const row = file.prepare('SELECT json FROM frames WHERE step=2').get();
  file.prepare('UPDATE frames SET json=? WHERE step=2').run(JSON.stringify({ ...JSON.parse(row.json), native: { changed: true } }));
  await assert.rejects(writer.append('original', [frame(3)], id, 0, grant), { code: 'E_PLAYTEST_HEAD_CHANGED' });
  const reopened = await connect();
  assert.equal((await reopened.append('original', [frame(2)], id, 0, grant, true)).through, 2);
  await assert.rejects(reopened.claimCapture(id, grant, 2), changed);
  assert.deepEqual(readOwner(), before);
});

test('receipt expiry differs from an uncommitted batch and historical reads never transfer ownership', async t => {
  const { id, file, connect, readOwner } = fixture(t);
  const writer = await connect();
  const grant = await writer.claimCapture(id, original);
  for (let step = 1; step <= 257; step++) await writer.append('original', [frame(step)], id, 0, grant);
  assert.equal(file.prepare('SELECT count(*) AS n FROM capture_receipts').get().n, 256);
  const reopened = await connect();
  const before = readOwner();
  await assert.rejects(reopened.append('original', [frame(1)], id, 0, grant, true), /expired/);
  await assert.rejects(reopened.append('original', [frame(258)], id, 0, grant, true), /has not committed/);
  await assert.rejects(reopened.append('original', [frame(259)], id, 0, grant, true), /Unknown/);
  for (let i = 0; i < 2; i++) assert.equal((await reopened.append('original', [frame(2)], id, 0, grant, true)).through, 2);
  assert.deepEqual(readOwner(), before);
  await assert.rejects(reopened.append('original', [frame(258)], id, 0, grant), changed);
});

for (const competing of [false, true]) test('lost later ACK publishes storage once after renewal, competing=' + competing, async t => {
  const { id, connect } = fixture(t);
  let writer = await connect();
  let grant = await writer.claimCapture(id, original);
  const published = [];
  const recorder = new PlaytestRecording({
    chunked: true,
    async append(path, frames, lookup) {
      const receipt = await writer.append(path, frames, id, 0, grant, lookup);
      if (receipt.through === 2 && !lookup) throw new PlaytestWriteUnconfirmedError('lost ACK');
      if (lookup) grant = await writer.claimCapture(id, grant, receipt.through);
      return receipt;
    },
    publish(frame) { published.push(frame.store.count); },
    async reopen() {
      assert.deepEqual(published, [1]);
      writer = await connect();
      if (competing) {
        const next = await writer.claimCapture(id, { ...original, generation: 2, cut: 2, captureId: 2 });
        await writer.append('original', [frame(3, 300)], id, 0, next);
      }
    },
    finish: (path, state, through, lookup) => writer.finish(path, state, id, 0, grant, through, lookup),
  }, 'original');
  recorder.frame(frame(1));
  assert.equal(await recorder.waitForCommit(1), true);
  recorder.frame(frame(2));
  const result = await recorder.end();
  assert.equal(result.reason, competing ? 'write-conflict' : 'complete');
  assert.deepEqual(published, competing ? [1] : [1, 2]);
  assert.equal(result.committedThrough, competing ? 1 : 2);
  assert.equal(result.publishedThrough, result.confirmedThrough);
});

test('publication failure preserves confirmed data, stops at the first unpublished step and never retries a write', async () => {
  let writes = 0;
  const recorder = new PlaytestRecording({
    async append() { writes++; return { through: 3 }; },
    publish(frame) { if (frame.step === 2) throw Error('host conflict'); assert.equal(frame.step, 1); },
    async finish(_path, state, through) { assert.equal(state, 'publish-failed'); assert.equal(through, 3); },
    async reopen() { assert.fail('publication failure must not trigger write retries'); },
  }, 'original');
  for (let step = 1; step <= 3; step++) recorder.frame(frame(step));
  const result = await recorder.end();
  assert.equal(writes, 1);
  assert.equal(result.reason, 'publish-failed');
  assert.match(result.publicationError, /host conflict/);
  assert.equal(result.confirmedThrough, 3);
  assert.equal(result.publishedThrough, 1);
  assert.equal(result.firstMissing, null);
});

for (const takeover of [false, true]) test('commit barrier holds native advances and private host KV, takeover=' + takeover, () => {
  let host = { count: 0 };
  const published = [];
  const store = new ControlledPlaytestStore('test', { count: 0 }, undefined, { storageBinding: {
    snapshot: () => structuredClone(host),
    replace(next, expected) {
      assert.deepEqual(expected, host);
      host = { ...next };
      published.push(host.count);
    },
  } });
  let paused;
  const messages = [];
  const game = new PlaytestController({
    store, staged: {}, contract: { ...header.contract, storage: true },
    observe() { return { native: {}, assertions: { ok: true } }; },
    pause(value) { paused = value; }, publish(message) { messages.push(message); return true; },
    restore: { validate: () => true, rebuild() {}, present() {} },
    advance(step) {
      store.update(draft => { draft.count++; });
      store.writeStorage('count', step);
    },
  });
  const command = (command, fields = {}) => {
    game.command({ channel: PLAYTEST_CHANNEL, command, request: messages.length + 1, ...fields });
    return messages.at(-1);
  };
  const clock = frame(1).clock;
  const tick = () => { game.advance(1 / 60); game.postStep(clock); };
  game.ready(); game.postStep(clock);
  if (takeover) {
    const restore = command('restore-checkpoint', { frame: { ...frame(1), storage: host }, steps: 1 });
    assert.equal(restore.kind, 'ack', restore.reason);
  }
  const start = command(takeover ? 'takeover' : 'record', { commitBarrier: true });
  assert.equal(start.kind, 'ack', start.reason);
  game.input('step', true);
  game.postStep(clock);
  tick();
  const first = takeover ? 2 : 1;
  assert.equal(messages.at(-1).commitBarrier, true);
  assert.equal(paused, true);
  tick();
  assert.equal(store.step, first);
  assert.deepEqual(store.storageSnapshot(), { count: first });
  assert.deepEqual(published, []);
  assert.equal(command('confirm-capture', { step: first + 1 }).kind, 'rejected');
  assert.equal(command('end-recording').reason, 'capture-commit-pending');
  assert.equal(command('confirm-capture', { step: first }).kind, 'ack');
  assert.equal(command('confirm-capture', { step: first }).kind, 'rejected');
  assert.equal(paused, false);
  assert.deepEqual(published, [first]);
  tick(); tick();
  assert.equal(store.step, first + 1);
  assert.equal(paused, true);
  assert.deepEqual(published, [first]);
  command('end-recording', { cancelCommit: true });
  assert.deepEqual(store.storageSnapshot(), { count: first });
  assert.deepEqual(published, [first]);
  assert.equal(command('confirm-capture', { step: first + 1 }).kind, 'rejected');
});

test('V9 large frame clears the unmodified runtime message limit and receives a generation-scoped ACK', async () => {
  const posted = [];
  let parts = 0;
  const runner = new CaptureEventReceiver();
  const worker = createWorkerPlaytest('capture', {
    status: () => binding.playtestStatus(), startupComplete: () => true,
    post(message) {
      assert.ok(isProjectData(message), 'Every project message must fit the preview host budget');
      return runner.deliver(runner, message, event => posted.push(event));
    },
  });
  const binding = createRuntimeBinding({ sessionId: 'capture', role: 'engine',
    onPlaytest(message, serialized, owner) {
      assert.ok(Buffer.byteLength(serialized) < 256 * 1024);
      if (message.kind === 'capture-fragment') parts++;
      return worker.event(message, serialized, owner);
    },
    onPlaytestClosed: owner => worker.withdraw(owner),
  });
  binding.beginNativeEpoch('one');
  const entry = binding.openEntry();
  const channel = entry.capability.bindPlaytest(message => game.command(message));
  const store = new ControlledPlaytestStore('test', { count: 0 });
  const game = new PlaytestController({
    store, staged: {}, contract: { ...header.contract, archiveProtocol: 9 },
    observe() { return { native: {}, assertions: { ok: true } }; },
    pause() {}, publish: message => channel.emit(message),
    restore: { validate: () => true, rebuild() {}, present() {} },
    advance() { store.update(draft => { draft.count++; draft.payload = 'x'.repeat(600 * 1024); }); },
  });
  const send = async (command, request, fields) => {
    const message = { channel: PLAYTEST_CHANNEL, command, request, ...fields };
    assert.ok(worker.command(message, owner => binding.receivePlaytestCommand(message, owner)));
    await Promise.resolve();
    return posted.at(-1);
  };
  const clock = frame(1).clock;
  game.ready(); game.postStep(clock); channel.ready();
  const { captureId } = await send('record', 1, { commitBarrier: true });
  worker.beginIteration(13);
  worker.rendered(7, 13, 1);
  game.input('step', true);
  game.postStep(clock);
  game.advance(1 / 60);
  game.postStep(clock);
  assert.ok(parts >= 9, 'Runtime should fragment a large frame, received ' + posted.at(-1)?.reason);
  const message = posted.find(event => event.kind === 'frame');
  assert.equal(message.frame.store.payload.length, 600 * 1024);
  assert.equal(message.frame.clock.source, 'worker');
  assert.equal(message.frame.clock.iteration, 13);
  assert.equal(message.frame.clock.rendersBeforeStep, 7);
  assert.equal(message.transferId, undefined);
  assert.equal(message.captureId, captureId);
  assert.equal(message.commitBarrier, true);
  const receipt = await send('confirm-capture', 2, { step: 1, captureId });
  assert.equal(receipt.kind, 'ack');
  assert.equal(receipt.step, 1);
  assert.equal(receipt.captureId, captureId);
  channel.dispose();
});

test('an edited cut with unchanged HEAD after claim cannot seed the first fork frame', async t => {
  const { id, file, connect, readOwner } = fixture(t);
  const writer = await connect();
  const grant = await writer.claimCapture(id, original);
  await writer.append('original', [frame(1), frame(2)], id, 0, grant);
  await writer.finish('original', 'complete', id, 0, grant, 2);
  const expected = await writer.prepareFork(id, { timeline: 'original', step: 1 });
  const fork = await writer.claimCapture(id, { generation: 2, runId: run.runId, captureId: 2,
    parent: 'original', requestedPath: 'alt', cut: 1 });
  const before = readOwner();
  const row = file.prepare('SELECT json FROM frames WHERE step=1').get();
  file.prepare('UPDATE frames SET json=? WHERE step=1').run(JSON.stringify({ ...JSON.parse(row.json), native: { changed: true } }));
  await assert.rejects(writer.forkAndAppendFirst(id, 'alt', 'original', 1, frame(2), { run, captureId: 2 },
    expected.source.frameId, 0, fork, expected, false), { code: 'E_PLAYTEST_HEAD_CHANGED' });
  assert.deepEqual(readOwner(), before);
  assert.equal((await writer.summary()).paths.length, 1);
});

test('streaming capture waits at one unacknowledged batch and resumes only on its matching receipt', () => {
  const store = new ControlledPlaytestStore('test', { count: 0 });
  const messages = [];
  let paused;
  const game = new PlaytestController({
    store, staged: {}, contract: header.contract,
    restore: { validate: () => true, rebuild() {}, present() {} },
    observe() { return { native: {}, assertions: { ok: true } }; },
    pause(value) { paused = value; }, publish(message) { messages.push(message); return true; },
    advance() { store.update(draft => { draft.count++; }); },
  });
  const command = (command, fields = {}) => {
    game.command({ channel: PLAYTEST_CHANNEL, command, request: messages.length + 1, ...fields });
    return messages.at(-1);
  };
  const clock = frame(1).clock;
  const tick = () => { game.advance(1 / 60); game.postStep(clock); };
  game.ready(); game.postStep(clock);
  assert.equal(command('record', { commitBarrier: true, commitProgress: true }).kind, 'ack');
  game.input('step', true);
  game.postStep(clock);
  tick();
  assert.equal(command('confirm-capture', { step: 1 }).kind, 'ack');
  for (let n = 2; n <= 48; n++) tick();
  assert.equal(messages.at(-1).commitProgress, true);
  assert.equal(command('confirm-capture', { progress: true, step: 64 }).kind, 'rejected');
  assert.equal(command('confirm-capture', { progress: true, step: 32 }).kind, 'ack');
  for (let n = 49; n <= 96; n++) tick();
  assert.equal(paused, true);
  assert.equal(messages.at(-1).commitBarrier, true);
  tick();
  assert.equal(store.value.count, 96);
  assert.equal(command('confirm-capture', { progress: true, step: 80 }).kind, 'ack');
  assert.equal(paused, true);
  assert.equal(command('confirm-capture', { step: 96 }).kind, 'ack');
  tick();
  assert.equal(store.value.count, 97);
});
