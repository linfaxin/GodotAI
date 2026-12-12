import assert from 'node:assert/strict';
import test from 'node:test';
import { PlaytestRecording, PlaytestWriteUnconfirmedError } from '../dist/playtest/recording.js';
import { PlaytestCaptureWrites } from '../dist/playtest/capture-writes.js';
import { BrowserPlaytestStore } from '../dist/playtest/browser-store.js';

function frame(step) {
  return {
    step,
    store: { count: step },
    native: {},
    assertions: { counted: true },
    input: [],
    held: [],
    clock: { physicsFrame: step, iteration: step, rendersBeforeStep: step },
    effects: [],
  };
}

function initialRecorder(overrides = {}, stopSource) {
  return new PlaytestRecording({
    async append() { assert.fail('unexpected later write'); },
    async appendInitial() { assert.fail('unexpected first write'); },
    async reopen() { assert.fail('unexpected reopen'); },
    async finish() { assert.fail('unexpected finalization'); },
    ...overrides,
  }, 'branch-example', 4, stopSource);
}

test('ending an armed branch without input neither creates nor finalizes a path', async () => {
  let stops = 0;
  const recorder = initialRecorder({}, () => { stops++; });
  const completion = recorder.end('takeover-cancelled');
  recorder.frame(frame(5));
  assert.equal(recorder.end(), completion);
  assert.deepEqual(await completion, {
    reason: 'takeover-cancelled', acceptedThrough: 4, committedThrough: 4, firstMissing: 5,
  });
  assert.equal(stops, 1);
});

test('only the first frame creates the branch before queued frames drain', async () => {
  const events = [];
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const recorder = initialRecorder({
    async appendInitial(path, cut, first) {
      assert.equal(path, 'branch-example');
      assert.equal(cut, 4);
      events.push(['initial', first.step]);
      await ready;
      return { through: first.step };
    },
    async append(path, frames) {
      assert.equal(path, 'branch-example');
      events.push(['append', ...frames.map(frame => frame.step)]);
      return { through: frames.at(-1).step };
    },
    async finish(path, state) { events.push(['finish', path, state]); },
  }, () => { events.push(['stop']); });
  recorder.frame(frame(5));
  recorder.frame(frame(6));
  recorder.frame(frame(7));
  const result = recorder.end();
  assert.deepEqual(events, [['initial', 5], ['stop']]);
  release();
  assert.deepEqual(await result, {
    reason: 'complete', acceptedThrough: 7, committedThrough: 7, firstMissing: null,
  });
  assert.deepEqual(events, [['initial', 5], ['stop'], ['append', 6, 7], ['finish', 'branch-example', 'complete']]);
});

test('a known first write rejection drops the queued suffix without retry or finish', async () => {
  let attempts = 0;
  let stops = 0;
  const recorder = initialRecorder({
    async appendInitial() { attempts++; throw Error('Known quota rejection'); },
  }, () => { stops++; });
  recorder.frame(frame(5));
  recorder.frame(frame(6));
  const result = await recorder.result;
  assert.equal(result.reason, 'write-failed');
  assert.equal(result.acceptedThrough, 6);
  assert.equal(result.committedThrough, 4);
  assert.equal(result.firstMissing, 5);
  assert.match(result.error, /Known quota rejection/);
  assert.equal(attempts, 1);
  assert.equal(stops, 1);
});

test('a lost first-frame acknowledgement reopens the archive and retries the same frame', async () => {
  const original = frame(5);
  let persisted;
  let attempts = 0;
  let reopens = 0;
  const recorder = initialRecorder({
    async appendInitial(_path, _cut, first) {
      attempts++;
      if (attempts === 2) {
        assert.deepEqual(first, persisted);
        return { through: first.step };
      }
      persisted = structuredClone(first);
      first.store.count = 100;
      throw new PlaytestWriteUnconfirmedError('Response lost');
    },
    async reopen() { reopens++; },
    async finish() {},
  });
  recorder.frame(original);
  original.store.count = 0;
  assert.equal((await recorder.end()).committedThrough, 5);
  assert.equal(attempts, 2);
  assert.equal(reopens, 1);
});

test('a malformed write acknowledgement reopens once and waits for the same committed frame', async () => {
  const events = [];
  const recorder = initialRecorder({
    async appendInitial(_path, _cut, first) {
      events.push(first.step);
      return events.length === 1 ? {} : { through: first.step };
    },
    async reopen() { events.push('reopen'); },
    async finish(_path, state, through) { return { state, through }; },
  });
  recorder.frame(frame(5));
  assert.equal((await recorder.end()).committedThrough, 5);
  assert.deepEqual(events, [5, 'reopen', 5]);
});

test('capture ownership rejects delayed first writes, appends and finalization from a prior generation', () => {
  const writes = new PlaytestCaptureWrites();
  const lease = { generation: 1, runId: 'runtime', captureId: 1, cut: 4, parent: 'original', requestedPath: 'branch' };
  const owner = writes.initial(lease, 'branch', 'original', 4, 'runtime', 1);
  owner.destination = 'original';
  assert.equal(writes.path(lease, 'original'), owner);
  for (const change of [{ runId: 'other' }, { captureId: 99 }, { cut: 3 }, { requestedPath: 'different' }, { destination: 'branch' }])
    assert.throws(() => writes.path({ ...lease, ...change }, 'original'), { code: 'E_PLAYTEST_CAPTURE_CHANGED' });
  owner.finished = true;
  assert.throws(() => writes.path(lease, 'original'), { code: 'E_PLAYTEST_CAPTURE_CHANGED' });
  assert.equal(writes.path(lease, 'original', true), owner);
  writes.release(lease.generation);
  assert.throws(() => writes.initial(lease, 'branch', 'original', 4, 'runtime', 1), { code: 'E_PLAYTEST_CAPTURE_CHANGED' });
  const next = { ...lease, generation: 2, captureId: 2, destination: 'original' };
  assert.equal(writes.path(next, 'original').captureId, 2);
  writes.release(lease.generation);
  assert.throws(() => writes.path(lease, 'original'), { code: 'E_PLAYTEST_CAPTURE_CHANGED' });
  assert.throws(() => writes.path(lease, 'original', true), { code: 'E_PLAYTEST_CAPTURE_CHANGED' });
  assert.equal(writes.path(next, 'original').captureId, 2);
  writes.reset();
  assert.throws(() => writes.path(next, 'original'), { code: 'E_PLAYTEST_CAPTURE_CHANGED' });
});

test('losing the first archive write response reopens and retries the same capture without a separate claim', async () => {
  const ops = [];
  let committed;
  class ArchiveWorker extends EventTarget {
    writes = new PlaytestCaptureWrites();
    terminate() {}
    postMessage(message) {
      ops.push(message.op);
      queueMicrotask(() => {
        let value;
        if (message.op === 'append') {
          this.writes.path(message.lease, message.path);
          if (!committed) {
            committed = structuredClone(message);
            this.dispatchEvent(new Event('messageerror'));
            return;
          }
          assert.deepEqual(message.lease, committed.lease);
          assert.deepEqual(message.frames, committed.frames);
          value = { through: committed.frames[0].step };
        } else if (message.op === 'finish') {
          this.writes.path(message.lease, message.path, true);
          value = { path: message.path, state: message.state, through: message.through };
        }
        this.dispatchEvent(new MessageEvent('message', { data: { id: message.id, value } }));
      });
    }
  }
  const archive = '/fixture.godotrecord';
  const lease = { generation: BrowserPlaytestStore.nextCaptureGeneration(), runId: 'runtime', captureId: 1,
    cut: 0, requestedPath: 'original', destination: 'original' };
  let store = new BrowserPlaytestStore(new ArchiveWorker());
  const recorder = new PlaytestRecording({
    append: (path, frames) => store.append(path, frames, archive, 0, lease),
    finish: (path, state, through) => store.finish(path, state, archive, 0, lease, through),
    async reopen() {
      assert.equal(store.available, false);
      store = new BrowserPlaytestStore(new ArchiveWorker());
      await store.reopen(archive);
    },
  }, 'original');
  recorder.frame(frame(1));
  assert.equal((await recorder.end()).committedThrough, 1);
  assert.deepEqual(ops, ['append', 'reopen', 'append', 'finish']);
});

for (const mode of ['fork', 'replace']) test(mode + ' first write after Worker loss is a receipt lookup, not a new mutation', async () => {
  const sent = [];
  class ArchiveWorker extends EventTarget {
    terminate() {}
    postMessage(message) {
      sent.push(structuredClone(message));
      queueMicrotask(() => {
        if (sent.length === 1) this.dispatchEvent(new Event('messageerror'));
        else this.dispatchEvent(new MessageEvent('message', { data: { id: message.id, unconfirmed: true, error: 'missing receipt' } }));
      });
    }
  }
  const lease = { generation: BrowserPlaytestStore.nextCaptureGeneration(), runId: 'runtime', captureId: 1,
    cut: 4, parent: 'original', requestedPath: 'branch' };
  const expected = { generation: 'scope', source: { timeline: 'original', step: 4 } };
  const origin = { run: { runId: 'runtime' }, captureId: 1 };
  let store = new BrowserPlaytestStore(new ArchiveWorker());
  const recorder = initialRecorder({
    appendInitial(_path, cut, first, receiptOnly) {
      // A reopened writer can reconstruct the lease from its fields.
      const current = { ...lease };
      return mode === 'fork'
        ? store.forkAndAppendFirst('archive', 'branch', 'original', cut, first, origin, undefined, 0, current, expected, receiptOnly)
        : store.continueAndAppendFirst('archive', expected, 'branch', first, origin, 0, current, receiptOnly);
    },
    async reopen() { store = new BrowserPlaytestStore(new ArchiveWorker()); },
  });
  recorder.frame(frame(5));
  const result = await recorder.end();
  assert.equal(result.reason, 'write-unconfirmed');
  assert.equal(result.committedThrough, 4);
  assert.deepEqual(sent.map(message => message.receiptOnly), [false, true]);
  assert.deepEqual(sent[1].lease, sent[0].lease);
  store.close();
});

test('a lost first commit response gets one receipt lookup and can finish', async () => {
  const events = [];
  const recorder = initialRecorder({
    async appendInitial(_path, cut, first, receiptOnly) {
      events.push(receiptOnly ? 'lookup' : 'append');
      assert.equal(cut, 4);
      assert.deepEqual(first, frame(5));
      if (receiptOnly) return { through: first.step };
      first.store.count = 100;
      throw new PlaytestWriteUnconfirmedError('Connection interrupted');
    },
    async reopen() { events.push('reopen'); },
    async finish() { events.push('finish'); },
  });
  recorder.frame(frame(5));
  assert.equal((await recorder.end()).committedThrough, 5);
  assert.deepEqual(events, ['append', 'reopen', 'lookup', 'finish']);
});

test('a second lost acknowledgement stops without a third write', async () => {
  let attempts = 0;
  let reopens = 0;
  const recorder = initialRecorder({
    async appendInitial() { attempts++; throw new PlaytestWriteUnconfirmedError('Response lost'); },
    async reopen() { reopens++; },
  });
  recorder.frame(frame(5));
  const result = await recorder.end();
  assert.equal(result.reason, 'write-unconfirmed');
  assert.equal(result.committedThrough, 4);
  assert.equal(attempts, 2);
  assert.equal(reopens, 1);
});

test('failure to reopen preserves uncertainty', async () => {
  let attempts = 0;
  const recorder = initialRecorder({
    async appendInitial() { attempts++; throw new PlaytestWriteUnconfirmedError('Response lost'); },
    async reopen() { throw new PlaytestWriteUnconfirmedError('Archive could not be reopened'); },
  });
  recorder.frame(frame(5));
  const result = await recorder.end();
  assert.equal(result.reason, 'write-unconfirmed');
  assert.equal(result.committedThrough, 4);
  assert.equal(attempts, 1);
});

test('a matching retry with a newer durable tail does not overwrite that tail', async () => {
  let reopened = false;
  const recorder = initialRecorder({
    async appendInitial() {
      if (reopened) return { through: 8 };
      throw new PlaytestWriteUnconfirmedError('Response lost');
    },
    async reopen() { reopened = true; },
  });
  recorder.frame(frame(5));
  recorder.frame(frame(6));
  const result = await recorder.end();
  assert.equal(result.reason, 'write-conflict');
  assert.equal(result.acceptedThrough, 6);
  assert.equal(result.committedThrough, 8);
  assert.equal(result.firstMissing, 9);
  assert.equal(result.finalizationError, undefined);
});

test('an existing-path writer can retry a normal batch after reopening', async () => {
  const events = [];
  const recorder = new PlaytestRecording({
    async append(_path, frames) {
      events.push('append');
      assert.deepEqual(frames, [frame(1), frame(2)]);
      if (events.length === 3) return { through: 2 };
      throw new PlaytestWriteUnconfirmedError('Response lost');
    },
    async reopen() { events.push('reopen'); },
    async finish() { events.push('finish'); },
  }, 'original');
  recorder.frame(frame(1));
  recorder.frame(frame(2));
  assert.equal((await recorder.end()).committedThrough, 2);
  assert.deepEqual(events, ['append', 'reopen', 'append', 'finish']);
});

test('a lost finalization acknowledgement retries only the terminal state', async () => {
  const events = [];
  let reopened = false;
  const recorder = new PlaytestRecording({
    async append(_path, frames) { events.push('append'); return { through: frames.at(-1).step }; },
    async reopen() { events.push('reopen'); reopened = true; },
    async finish(path, state) {
      events.push(['finish', path, state]);
      if (!reopened) throw new PlaytestWriteUnconfirmedError('Response lost');
    },
  }, 'original');
  recorder.frame(frame(1));
  assert.deepEqual(await recorder.end(), {
    reason: 'complete', acceptedThrough: 1, committedThrough: 1, firstMissing: null,
  });
  assert.deepEqual(events, ['append', ['finish', 'original', 'complete'], 'reopen', ['finish', 'original', 'complete']]);
});

test('an interrupted recording drains accepted frames and preserves its original reason', async () => {
  const recorder = new PlaytestRecording({
    async append(_path, frames) { return { through: frames.at(-1).step }; },
    async finish(_path, state) {
      assert.equal(state, 'signal-interrupted');
      throw Error('Disk is unavailable for finalization');
    },
  }, 'original');
  recorder.frame(frame(1));
  recorder.frame(frame(2));
  const result = await recorder.end('signal-interrupted', 'SIGTERM');
  assert.deepEqual(result, {
    reason: 'signal-interrupted', error: 'SIGTERM', finalizationError: 'Error: Disk is unavailable for finalization',
    acceptedThrough: 2, committedThrough: 2, firstMissing: 3,
  });
});

test('an existing path records write failure and retains the earlier source cutoff', async () => {
  let state;
  const recorder = new PlaytestRecording({
    async append() { throw Error('SQLite write failed'); },
    async finish(_path, terminal) { state = terminal; },
  }, 'original');
  recorder.frame(frame(1));
  const result = await recorder.end('input-capacity');
  assert.deepEqual(result, {
    reason: 'write-failed', sourceReason: 'input-capacity', error: 'Error: SQLite write failed',
    acceptedThrough: 1, committedThrough: 0, firstMissing: 1,
  });
  assert.equal(state, 'write-failed');
});
