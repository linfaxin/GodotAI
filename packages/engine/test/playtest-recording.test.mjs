import assert from 'node:assert/strict';
import test from 'node:test';
import { PlaytestRecording, PlaytestWriteUnconfirmedError } from '../dist/playtest/recording.js';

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
    async confirmInitial() { assert.fail('unexpected readback'); },
    async finish() { assert.fail('unexpected finalization'); },
    ...overrides,
  }, 'branch-example', 4, stopSource, { initial: 'first-frame' });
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

test('the readback confirms an exact first write after a lost acknowledgement without retrying', async () => {
  const original = frame(5);
  let persisted;
  let attempts = 0;
  let readbacks = 0;
  const recorder = initialRecorder({
    async appendInitial(_path, _cut, first) {
      attempts++;
      persisted = structuredClone(first);
      first.store.count = 100;
      throw new PlaytestWriteUnconfirmedError('Response lost');
    },
    async confirmInitial(_path, _cut, first) {
      readbacks++;
      assert.deepEqual(first, persisted);
      return { through: first.step, committedThrough: first.step };
    },
    async finish() {},
  });
  recorder.frame(original);
  original.store.count = 0;
  assert.equal((await recorder.end()).committedThrough, 5);
  assert.equal(attempts, 1);
  assert.equal(readbacks, 1);
});

test('an absent first commit gets one exact retry and reconciles a second lost acknowledgement', async () => {
  const events = [];
  const recorder = initialRecorder({
    async appendInitial(_path, cut, first) {
      events.push('append');
      assert.equal(cut, 4);
      assert.deepEqual(first, frame(5));
      first.store.count = 100;
      throw new PlaytestWriteUnconfirmedError('Connection interrupted');
    },
    async confirmInitial(_path, _cut, first) {
      events.push('confirm');
      assert.deepEqual(first, frame(5));
      return events.length === 2 ? null : { through: first.step };
    },
    async finish() { events.push('finish'); },
  });
  recorder.frame(frame(5));
  assert.equal((await recorder.end()).committedThrough, 5);
  assert.deepEqual(events, ['append', 'confirm', 'append', 'confirm', 'finish']);
});

test('a second confirmed absence stops without a third write', async () => {
  let attempts = 0;
  let readbacks = 0;
  const recorder = initialRecorder({
    async appendInitial() { attempts++; throw new PlaytestWriteUnconfirmedError('Response lost'); },
    async confirmInitial() { readbacks++; return null; },
  });
  recorder.frame(frame(5));
  const result = await recorder.end();
  assert.equal(result.reason, 'write-failed');
  assert.equal(result.committedThrough, 4);
  assert.equal(attempts, 2);
  assert.equal(readbacks, 2);
});

test('a readback that cannot inspect the archive preserves uncertainty', async () => {
  let attempts = 0;
  const recorder = initialRecorder({
    async appendInitial() { attempts++; throw new PlaytestWriteUnconfirmedError('Response lost'); },
    async confirmInitial() { throw new PlaytestWriteUnconfirmedError('Archive could not be reopened'); },
  });
  recorder.frame(frame(5));
  const result = await recorder.end();
  assert.equal(result.reason, 'write-unconfirmed');
  assert.equal(result.committedThrough, 4);
  assert.equal(attempts, 1);
});

test('a matching confirmed frame with a newer durable tail does not overwrite that tail', async () => {
  const recorder = initialRecorder({
    async appendInitial() { throw new PlaytestWriteUnconfirmedError('Response lost'); },
    async confirmInitial() { return { through: 5, committedThrough: 8 }; },
  });
  recorder.frame(frame(5));
  recorder.frame(frame(6));
  const result = await recorder.end();
  assert.equal(result.reason, 'write-conflict');
  assert.equal(result.acceptedThrough, 6);
  assert.equal(result.committedThrough, 8);
  assert.equal(result.firstMissing, 9);
});

test('an existing-path writer can independently reconcile a normal batch', async () => {
  const events = [];
  const recorder = new PlaytestRecording({
    async append(_path, frames) {
      events.push('append');
      assert.deepEqual(frames, [frame(1), frame(2)]);
      throw new PlaytestWriteUnconfirmedError('Response lost');
    },
    async confirmAppend(_path, frames) {
      events.push('confirm');
      assert.deepEqual(frames, [frame(1), frame(2)]);
      return { through: 2 };
    },
    async finish() { events.push('finish'); },
  }, 'original');
  recorder.frame(frame(1));
  recorder.frame(frame(2));
  assert.equal((await recorder.end()).committedThrough, 2);
  assert.deepEqual(events, ['append', 'confirm', 'finish']);
});
