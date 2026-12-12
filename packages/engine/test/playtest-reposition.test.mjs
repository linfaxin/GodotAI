import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ControlledPlaytestStore, PlaytestController, PLAYTEST_CHANNEL } from '../dist/playtest/game.js';
import { PlaytestCheckpointRolledBack, PlaytestSession } from '../dist/playtest/session.js';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';

const clock = n => ({ physicsFrame: n, iteration: n, rendersBeforeStep: n });
const pointer = { device: 'touch', id: 7, x: 0.5, y: 0.25, phase: 'down' };
const frame = n => ({
  step: n, clock: clock(n), store: { count: n }, native: { marker: n }, assertions: { valid: true },
  storage: { score: n }, pointers: [], effects: [], held: ['go'], input: [],
  checkpoint: { timers: [], pending: [], heldOrder: ['go'] },
});
const flush = () => new Promise(resolve => setImmediate(resolve));

// Exercise the actual Session, Worker presentation gate, controller and Store using an in-process port.
// Only the native ticks, compositor and optional host storage are simulated.
function harness(t, { staged = true, declared = true, oldWorker = false, asyncPresentation = false, seed } = {}) {
  const owner = {}, runId = 'reposition';
  const events = [], reads = [], commands = [];
  let listener, serial = 0, host = { score: 0 }, shown = 0;
  const faults = { present: new Set(), storage: false };
  const contract = {
    version: 1, tickRate: 60, stateVersion: 'counter', actions: ['go', 'stop'], storage: true, pointers: true,
    checkpointVersion: 1, checkpointTakeover: true, ...(declared && { checkpointInPlace: true }),
    ...(seed && { seed, randomAlgorithm: 'xorshift32-v1' }),
    assertions: { valid: 'invariant' },
  };
  const post = data => {
    if (oldWorker) delete data.checkpointDrawCommit;
    events.push(data);
    listener?.({ type: 'project', runId, data });
    return true;
  };
  const worker = createWorkerPlaytest('capture', { status: () => ({ identity: owner, ready: true }), startupComplete: () => true, post });
  const store = new ControlledPlaytestStore('counter', { count: 0 }, seed, {
    storageBinding: {
      snapshot: () => host,
      replace(next, previous) {
        assert.deepEqual(host, previous);
        if (faults.storage) throw Error('KV changed');
        host = next;
      },
    },
  });
  const draw = () => worker.rendered(++serial, serial, 1);
  const game = new PlaytestController({
    contract, store, pause() {}, ...(staged && { staged: { apply: state => { shown = state.count; } } }),
    publish(data) {
      const sent = worker.event(data, '', owner);
      if (data.afterDraw) queueMicrotask(draw);
      return sent;
    },
    advance(n) { shown = n; store.commit({ count: n }); store.writeStorage('score', n); },
    observe() { return { native: { marker: shown }, assertions: { valid: true } }; },
    restore: {
      validate: state => Number.isSafeInteger(state.count), rebuild: () => true,
      present(state) {
        const paint = () => {
          shown = state.count;
          if (faults.present.has(shown)) throw Error('presentation failed');
        };
        return asyncPresentation ? Promise.resolve().then(paint) : paint();
      },
    },
  });
  const session = new PlaytestSession({
    subscribe(callback) { listener = callback; return () => { listener = undefined; }; },
    command(packet) {
      commands.push(packet);
      return worker.command(packet, (_, message) => game.command(message));
    },
  }, runId);
  game.ready();
  game.postStep(clock(0));
  t.after(() => session.close());
  const read = name => async (from, through) => {
    reads.push([name, from, through]);
    return Array.from({ length: through - from + 1 }, (_, index) => frame(from + index));
  };
  return {
    session, worker, game, store, events, reads, commands, faults, read, post, draw,
    state() { return [shown, store.reader.getSnapshot().count, store.value.count, host.score, store.step]; },
    async install(initial = frame(2), end = 8) {
      await session.restore(initial, end, read('old'));
      session.retainReplaySource();
    },
    tick(n) { game.advance(1 / 60); game.postStep(clock(n)); },
  };
}

for (const asyncPresentation of [false, true]) {
  test('a drawn replacement swaps the Store, host KV and prefetched input exactly once, async=' + asyncPresentation, async t => {
    const h = harness(t, { asyncPresentation });
    await h.install();
    await h.session.send('resume');
    await flush();
    await h.session.send('pause-replay');
    h.tick(3);
    assert.deepEqual(h.reads, [['old', 3, 8]]);
    const receipt = await h.session.restoreInPlace(3, frame(5), 7, h.read('new'), {
      async beforeCommit() {
        assert.deepEqual(h.state(), [5, 5, 3, 3, 3]);
        await assert.rejects(h.session.send('resume'), /presentation-unconfirmed/);
        await assert.rejects(h.session.send('takeover'), /presentation-unconfirmed/);
      },
    });
    assert.equal(receipt.positionId, 1);
    assert.deepEqual(h.state(), [5, 5, 5, 5, 5]);
    assert.equal(h.session.replaySourceEnd, 7);
    h.session.retainReplaySource();
    const observed = [];
    h.session.subscribe(event => observed.push(event.kind));
    for (const kind of ['source-needed', 'parked', 'replay-ended', 'replay-progress'])
      h.post({ channel: PLAYTEST_CHANNEL, kind, step: 5, through: 7 });
    assert.deepEqual(observed, []);
    await h.session.send('resume');
    await flush();
    h.tick(6);
    h.tick(7);
    assert.deepEqual(h.reads, [['old', 3, 8], ['new', 6, 7]]);
    assert.equal(h.events.at(-1).kind, 'parked');
    assert.equal(h.events.at(-1).step, 7);
    await h.session.restoreInPlace(7, frame(2), 8, h.read('back'));
    assert.equal((await h.session.send('describe')).positionId, 2);
    assert.deepEqual(h.state(), [2, 2, 2, 2, 2]);
    await assert.rejects(h.session.send('source-ready', { positionId: 1 }), /source-replaced/);
  });
}

test('rejection or cancellation restores native presentation, Store history and old source', async t => {
  const h = harness(t, { asyncPresentation: true });
  await h.install();
  const history = h.store.storeHistory.dump();
  const abort = new AbortController();
  await assert.rejects(h.session.restoreInPlace(2, frame(6), 9, h.read('cancelled'), {
    signal: abort.signal, async beforeCommit() { abort.abort(); },
  }), error => error instanceof PlaytestCheckpointRolledBack && error.cause.name === 'AbortError'
    && error.receipt.renderSerial === 3 && error.receipt.step === 2);
  h.faults.present.add(4);
  await assert.rejects(h.session.restoreInPlace(2, frame(4), 9, h.read('failed')), PlaytestCheckpointRolledBack);
  assert.deepEqual(h.state(), [2, 2, 2, 2, 2]);
  assert.deepEqual(h.store.storeHistory.dump(), history);
  assert.deepEqual(h.store.captureCheckpoint(new Set(['go'])), frame(2).checkpoint);
  assert.equal(h.session.replaySourceEnd, 8);
  await h.session.send('resume');
  await flush();
  h.tick(3);
  assert.deepEqual(h.reads, [['old', 3, 8]]);
  assert.deepEqual(h.state(), [3, 3, 3, 3, 3]);
});

test('cancelled projection preserves RNG, timers, pending effects and pointers until the next confirmed commit', async t => {
  const h = harness(t, { seed: 23 });
  const origin = frame(2), next = frame(6);
  origin.checkpoint = { rng: 37, timers: [['cooldown', 5]], heldOrder: ['go'],
    pending: [{ kind: 'native', name: 'score', value: 9 }] };
  origin.pointers = [pointer];
  next.checkpoint = { rng: 82, timers: [['respawn', 14]], heldOrder: ['go'],
    pending: [{ kind: 'external', name: 'reward', value: { id: 2 } }] };
  await h.install(origin);
  const assertState = target => {
    assert.deepEqual(h.store.captureCheckpoint(new Set(['go'])), target.checkpoint);
    assert.deepEqual(h.store.activePointers(), target.pointers);
  };
  await assert.rejects(h.session.restoreInPlace(2, next, 8, h.read('ignored'), {
    async beforeCommit() {
      assertState(origin);
      assert.equal(h.store.queuePointers([{ ...pointer, phase: 'up' }]), false);
      throw Error('target changed');
    },
  }), error => error instanceof PlaytestCheckpointRolledBack && error.cause.message === 'target changed');
  assertState(origin);
  await h.session.restoreInPlace(2, next, 8, h.read('used'));
  assertState(next);
});

test('a failed rollback or unconfirmed KV commit retires the session', async t => {
  for (const failCommit of [false, true]) {
    const h = harness(t);
    await h.install();
    if (failCommit) h.faults.storage = true;
    else { h.faults.present.add(6); h.faults.present.add(2); }
    await assert.rejects(h.session.restoreInPlace(2, frame(6), 8, h.read('discarded')),
      failCommit ? /checkpoint-commit-failed/ : /checkpoint-rollback-unconfirmed/);
    await assert.rejects(h.session.send('takeover'), /ended/);
    assert.equal(h.session.replaySourceEnd, undefined);
  }
});

test('chunked history and draw receipts bind to one replacement generation', async t => {
  const h = harness(t);
  await h.install();
  const next = frame(4);
  const history = JSON.stringify({ initialState: { count: 0 }, tickedTimeMs: 4 * (1000 / 60), currentFrameIndex: 1199,
    frames: Array.from({ length: 1200 }, (_, i) => ({ reason: '编辑 ' + i, timestamp: i, tickedTimeMs: 0,
      state: i === 1199 ? next.store : { count: i, text: '🚀'.repeat(16) } })) });
  await h.session.restoreInPlace(2, next, 8, h.read('new'), { history });
  const parts = h.commands.filter(c => c.command === 'checkpoint-history-chunk');
  assert(parts.length > 1);
  assert(parts.every((chunk, n) => chunk.index === n && chunk.positionId === 1));
  assert.equal(parts.map(part => part.chunk).join(''), history);
  assert.equal(h.store.storeHistory.getHistoryLength(), 1200);
  await assert.rejects(h.session.send('checkpoint-history-chunk', { index: 0, positionId: 1, chunk: 'old' }),
    /checkpoint-history-unavailable/);
  await assert.rejects(h.session.send('commit-checkpoint', { positionId: 1 }), /presentation-unconfirmed/);
  assert.deepEqual(h.state(), [4, 4, 4, 4, 4]);
});

test('old workers, non-staged projects and missing declarations keep fresh-run-only behavior', async t => {
  for (const options of [{ oldWorker: true }, { staged: false }, { declared: false }]) {
    const h = harness(t, options);
    await h.install();
    await assert.rejects(h.session.restoreInPlace(2, frame(4), 8, h.read('unused')), /checkpoint-unavailable/);
    assert.equal(h.commands.filter(c => c.command === 'restore-checkpoint').length, 1);
    assert.deepEqual(h.state(), [2, 2, 2, 2, 2]);
  }
});

test('a repositioned takeover cancels inherited pointers and releases held actions before new input', async t => {
  const h = harness(t);
  await h.install();
  await h.session.restoreInPlace(2, { ...frame(5), pointers: [pointer] }, 8, h.read('unused'));
  const { captureId } = await h.session.send('takeover');
  assert.equal((await h.session.send('capture-state', { captureId })).pendingEventCount, 1);
  await assert.rejects(h.session.send('end-recording', { forSeek: true }), /capture-input-pending/);
  h.game.input('stop', true);
  h.game.postStep(clock(6));
  h.tick(7);
  const branch = h.events.find(event => event.kind === 'frame').frame;
  assert.equal(branch.step, 6);
  assert.deepEqual(branch.input, [{ action: 'go', pressed: false, cause: 'takeover' }, { action: 'stop', pressed: true }]);
  assert.equal(branch.effects[0].value.phase, 'cancel');
  assert.deepEqual(branch.held, ['stop']);
  assert.deepEqual(h.reads, []);
});

test('safe stop rejects unconsumed input and in-flight solves yet permits a settled held key or touch', async t => {
  for (const touch of [true, false]) {
    const h = harness(t);
    const { captureId } = await h.session.send('record');
    await assert.rejects(h.session.send('end-recording', { forSeek: true, captureId: captureId + 1 }), /capture-not-active/);
    if (touch) assert(h.game.pointer(pointer));
    else h.game.input('go', true);
    const stop = () => h.session.send('end-recording', { forSeek: true });
    await assert.rejects(stop(), /capture-input-pending/);
    h.game.postStep(clock(1));
    h.game.advance(1 / 60);
    assert.equal((await h.session.send('capture-state', { captureId })).pendingEventCount, 0);
    await assert.rejects(stop(), /step-settling/);
    h.game.postStep(clock(2));
    const stopped = await stop();
    assert.equal(stopped.captureSeek, true);
    assert.equal(stopped.step, 1);
    await assert.rejects(h.session.confirmParkedDraw(1), /not-parked/);
  }
});
