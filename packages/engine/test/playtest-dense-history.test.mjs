import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { CaptureEventReceiver } from '../dist/playtest/capture-frame-parts.js';
import { ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController, validPlaytestContract, validPlaytestFrame } from '../dist/playtest/game.js';
import { contract, frame, header } from './fixtures/portable-record.mjs';

const dense = { ...contract, archiveProtocol: 9, storeHistoryMode: 'dense' };
const clock = n => ({ physicsFrame: n, iteration: n, rendersBeforeStep: 0 });

function capture(t, advance, { project = dense, initial = { count: 0 }, manual = true, recordOperations = false, resume } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const db = adaptPlaytestDatabase(sqlite);
  const store = new ControlledPlaytestStore(project.stateVersion, initial, undefined,
    { recordOperations, scopedStorage: project.scopedStorage });
  const events = [], owner = {}, receiver = new CaptureEventReceiver();
  const controller = new PlaytestController({
    store, contract: project, staged: {}, pause() {},
    restore: { validate: () => true, rebuild: () => true, present() {} },
    advance: step => advance(store, step),
    observe: () => ({ native: {}, assertions: { reached: true } }),
    publish: event => receiver.deliver(owner, event, packet => events.push(packet)),
  });
  let request = 0;
  function send(command, fields = {}) {
    controller.command({ channel: PLAYTEST_CHANNEL, command, request: ++request, ...fields });
  }
  controller.ready();
  controller.postStep(clock(0));
  const archive = PlaytestArchive.create(db, { ...header, contract: project, initial: events[0].initial });
  if (resume) {
    archive.append('original', resume);
    archive.finish('original', 'complete');
    send('restore-checkpoint', { frame: resume[0], steps: resume.length });
    assert.equal(events.at(-1).kind, 'ack');
    send('takeover', { manual });
  } else send('record', { manual });
  assert.equal(events.at(-1).kind, 'ack');
  function tick(step) {
    send('capture-step', { advance: { steps: 1 } });
    controller.advance(1 / 60);
    controller.postStep(clock(step));
  }
  return { archive, db, events, send, tick };
}

function increment(store, count) {
  for (let i = 0; i < count; i++) store.commitChange('inc', draft => { draft.count++; });
}

test('dense requires explicit protocol 9 and leaves both existing v9 limits intact', t => {
  assert.equal(validPlaytestContract({ ...contract, storeHistoryMode: 'dense' }), false);
  assert.equal(validPlaytestContract({ ...dense, archiveProtocol: 8 }), false);
  assert.equal(validPlaytestContract(dense), true);
  for (const [mode, limit] of [[undefined, 64], ['detailed', 128]]) {
    const project = { ...contract, archiveProtocol: 9, ...(mode && { storeHistoryMode: mode }) };
    const { tick, events } = capture(t, (store, step) => increment(store, limit + step - 1), { project });
    tick(1);
    tick(2);
    const frames = events.filter(e => e.kind === 'frame').map(e => e.frame);
    assert.equal(frames[0].storeCommits.length, limit);
    assert.equal(frames[1].storeCommits, undefined);
    assert.equal(frames[1].store.count, 2 * limit + 1);
  }
});

for (const count of [129, 256]) test('dense keeps ' + count + ' effective writes and their operations', t => {
  const { archive, db, events, tick } = capture(t, store => {
    for (let n = 1; n <= count; n++) {
      store.commitChange('inc', draft => { draft.count = n; });
      store.commitChange('noop', draft => { draft.count = n; });
    }
  }, { recordOperations: true });
  tick(1);
  const recorded = events.find(e => e.kind === 'frame').frame;
  assert.equal(recorded.storeCommits.length, count);
  assert.equal(validPlaytestFrame(recorded, { ...dense, storeHistoryMode: 'detailed' }, 1), false);
  archive.append('original', [recorded]);
  archive.finish('original', 'complete');
  const restored = PlaytestArchive.open(db).frameStoreHistory('original', 1);
  assert.equal(restored.mode, 'dense');
  assert.equal(restored.commits.length, count);
  assert.equal(restored.commits.at(-4).store.count, count - 3);
  assert(restored.commits.every(c => c.reason === 'inc' && c.operations?.length === 1));
});

test('dense counts decoded UTF-8, operations, separators and the final state at exactly 8 MiB', () => {
  const rows = Array.from({ length: 129 }, (_, i) => ({
    reason: 'inc', timestamp: i, operations: [{ kind: 'set', path: ['count'], value: i + 1 }],
    state: { count: i + 1, text: '' },
  }));
  const available = 8 * 1024 * 1024 - Buffer.byteLength(JSON.stringify(rows));
  const padding = Math.floor(available / rows.length);
  const text = 'é'.repeat(Math.floor(padding / 2)) + 'x'.repeat(padding % 2);
  rows.forEach((row, index) => {
    row.state.text = text;
    if (index < available % rows.length) row.reason += '!';
  });
  const recorded = frame(1, rows.at(-1).state);
  recorded.storeCommits = rows.map(({ state, ...entry }, i) => i === rows.length - 1 ? entry : {
    ...entry, state: { kind: 'delta', json: JSON.stringify([['set', ['count'], state.count]]) },
  });
  assert(Buffer.byteLength(JSON.stringify(recorded)) < 1024 * 1024);
  assert.equal(validPlaytestFrame(recorded, dense, 1), true);
  recorded.storeCommits[0].reason += '!';
  assert.equal(validPlaytestFrame(recorded, dense, 1), false);
});

for (const [cause, overflow, initial] of [
  ['257 commits', store => increment(store, 257)],
  ['expanded snapshots', store => increment(store, 129), { count: 0, text: 'x'.repeat(65536) }],
  ['encoded journal', store => {
    store.update(draft => { draft.large = 'x'.repeat(1024 * 1024); });
    store.update(draft => { delete draft.large; draft.count++; });
  }],
]) test('dense stops before publishing a frame with oversized ' + cause, t => {
  const { archive, db, events, tick, send } = capture(t, (store, step) => {
    if (step === 1) increment(store, 1);
    else overflow(store);
  }, { initial });
  tick(1);
  archive.append('original', [events.find(e => e.kind === 'frame').frame]);
  const before = archive.frameTarget('original', 1);
  tick(2);
  assert.deepEqual(events.filter(e => e.kind === 'frame').map(e => e.frame.step), [1]);
  const ended = events.at(-1);
  assert.equal(ended.kind, 'capture-ended');
  assert.equal(ended.reason, 'frame-capacity');
  assert.equal(ended.through, 1);
  assert.equal(events.at(-2).kind, 'rejected');
  assert.equal(events.at(-2).command, 'capture-step');
  send('describe');
  assert.equal(events.at(-1).mode, 'failed');
  archive.finish('original', ended.reason);
  const reopened = PlaytestArchive.open(db);
  assert.equal(reopened.paths()[0].through, 1);
  assert.deepEqual(reopened.frameTarget('original', 1), before);
});

test('dense takeover replaces the original suffix only when its first journal fits', t => {
  const project = { ...dense, checkpointTakeover: true };
  const resume = [1, 2].map(step => ({ ...frame(step, { count: step }), assertions: { reached: true },
    storeCommits: [{ reason: 'inc', timestamp: step }] }));
  for (const count of [256, 257]) {
    const { archive, db, events, tick } = capture(t, store => increment(store, count), { project, resume });
    const expected = archive.continuationExpectation('original', 1);
    const tail = archive.frameTarget('original', 2);
    tick(2);
    assert.equal(events.find(e => e.kind === 'started-branch').step, 1);
    for (const event of events.filter(e => e.kind === 'frame')) {
      archive.continueAndAppendFirst(expected, 'child', event.frame, { run: header.recordingRun, captureId: 1 });
      archive.finish('original', 'complete');
    }
    const reopened = PlaytestArchive.open(db);
    assert.deepEqual(reopened.paths(), [expected.head]);
    if (count === 256) assert.equal(reopened.frameTarget('original', 2).frame.store.count, 257);
    else {
      assert.equal(events.at(-1).reason, 'frame-capacity');
      assert.equal(events.at(-1).through, 1);
      assert.deepEqual(reopened.frameTarget('original', 2), tail);
    }
  }
});

test('dense publishes explicit empty journals for idle ticks, input-only frames and storage-only frames', t => {
  const project = { ...dense, inputFrames: true, scopedStorage: true, storage: true };
  for (const manual of [true, false]) {
    const { archive, db, events, send, tick } = capture(t, () => {}, { project, manual });
    if (manual) {
      tick(1);
      send('capture-step', { advance: { steps: 1, inputOnly: true, inputTimeMs: 0 } });
    } else {
      send('capture-storage', { changes: [{ op: 'set', scope: 'save', key: 'slot', value: 7 }] });
    }
    const frames = events.filter(e => e.kind === 'frame').map(e => e.frame);
    if (manual) assert.deepEqual(frames.map(f => f.kind), ['tick', 'input-only']);
    else {
      assert.equal(frames.length, 1);
      assert.equal(frames[0].storageOnly, true);
      assert.equal(frames[0].storage.save.slot, 7);
    }
    archive.append('original', frames);
    archive.finish('original', 'complete');
    const reopened = PlaytestArchive.open(db);
    for (const { step } of frames) assert.deepEqual(reopened.frameTarget('original', step).frame.storeCommits, []);
  }
});
