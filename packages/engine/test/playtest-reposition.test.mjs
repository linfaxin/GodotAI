import assert from 'node:assert/strict';
import { test } from 'node:test';
import { playtestSimulationTimeMs, ControlledPlaytestStore, PlaytestController, PLAYTEST_CHANNEL } from '../dist/playtest/game.js';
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
function harness(t, { staged = true, declared = true, oldWorker = false, asyncPresentation = false, seed, historyRequirement, archiveProtocol, version = 1 } = {}) {
  const owner = {}, runId = 'reposition';
  const events = [], reads = [], commands = [];
  let listener, serial = 0, host = { score: 0 }, shown = 0;
  const faults = { present: new Set(), storage: false };
  const contract = {
    version, tickRate: 60, stateVersion: 'counter', actions: ['go', 'stop'], storage: true, pointers: true,
    ...(version === 2 && { archiveProtocol: 9, storeHistoryMode: 'dense' }),
    checkpointVersion: 1, checkpointTakeover: true, ...(declared && { checkpointInPlace: true }),
    ...(seed && { seed, randomAlgorithm: 'xorshift32-v1' }), ...(historyRequirement && { historyRequirement }), ...(archiveProtocol && { archiveProtocol }),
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
      snapshot: () => faults.changedHost ? { score: -1 } : host,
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
    advance(n) {
      shown = historyRequirement ? store.storeHistory.dump().frames.at(-4).state.count : n;
      store.commit({ count: shown });
      store.writeStorage('score', shown);
    },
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
      if (faults.corruptHistory && packet.historyChecksum !== undefined) packet.historyChecksum++;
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

function chunkedHistory(next) {
  return JSON.stringify({ initialState: { count: 0 }, tickedTimeMs: playtestSimulationTimeMs(next), currentFrameIndex: 1199,
    frames: Array.from({ length: 1200 }, (_, i) => ({ reason: '编辑 ' + i, timestamp: i, tickedTimeMs: 0,
      state: i === 1199 ? next.store : { count: i, text: '🚀'.repeat(16) } })) });
}

test('a rejected v2 history transfer leaves the prior parked frame resumable', async t => {
  const h = harness(t, { version: 2 });
  await h.install();
  h.faults.corruptHistory = true;
  const next = frame(4);
  await assert.rejects(h.session.restoreInPlace(2, next, 8, h.read('new'), { history: chunkedHistory(next) }),
    /invalid-checkpoint-history/);
  assert.deepEqual(h.state(), [2, 2, 2, 2, 2]);
  await h.session.send('resume');
  await flush();
  h.tick(3);
  assert.equal(h.store.step, 3);
});

test('chunked history and draw receipts bind to one replacement generation', async t => {
  const h = harness(t);
  await h.install();
  const next = frame(4);
  const history = chunkedHistory(next);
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
  const { step, positionId } = await h.session.restoreInPlace(2, { ...frame(5), pointers: [pointer] }, 8, h.read('unused'));
  const { captureId } = await h.session.send('takeover', { step, positionId });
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

for (const staged of [true, false]) {
  for (const fault of ['ack-abort', 'present-error', 'pre-abort']) {
    test(`first checkpoint candidate cannot escape without a source (${fault}, staged=${staged})`, async t => {
      const h = harness(t, { asyncPresentation: true, staged });
      const ac = new AbortController();
      if (fault === 'pre-abort') ac.abort();
      if (fault === 'present-error') h.faults.present.add(5);
      let premature;
      h.session.subscribe(e => {
        if (e.command === 'restore-checkpoint' && e.kind === 'ack') {
          premature = assert.rejects(h.session.send('takeover'), /presentation-unconfirmed/);
          if (fault === 'ack-abort') ac.abort();
        }
      });
      await assert.rejects(h.session.restore(frame(5), 8, h.read('new'), { signal: ac.signal }),
        fault === 'present-error' ? /checkpoint-failed/ : { name: 'AbortError' });
      await premature;
      assert.equal(h.session.replaySourceEnd, undefined);
      await assert.rejects(h.session.send('takeover'), fault === 'pre-abort' ? /source-unavailable/ : /ended/);
      if (fault === 'pre-abort') await h.install();
    });
  }
}

test('explicit fork checks the committed projection under the checkpoint barrier', async t => {
  const h = harness(t, { asyncPresentation: true });
  const verify = (step, positionId) => h.session.send('verify-parked-fork', { step, positionId });
  await assert.rejects(verify(1), /fork-unavailable/);
  await h.install();
  assert.equal((await verify(2)).mode, 'parked');
  await assert.rejects(verify(3), /fork-unavailable/);
  h.faults.changedHost = true;
  await assert.rejects(verify(2), /fork-state-changed/);
  h.faults.changedHost = false;
  await assert.rejects(h.session.restoreInPlace(2, frame(5), 7, h.read('refused'), {
    async beforeCommit() {
      await assert.rejects(verify(5), /fork-unavailable/);
      throw Error('checkout denied');
    },
  }), PlaytestCheckpointRolledBack);
  assert.deepEqual(h.state(), [2, 2, 2, 2, 2]);
  assert.equal((await verify(2)).step, 2);
  const { positionId } = await h.session.restoreInPlace(2, frame(5), 7, h.read('accepted'), {
    async beforeCommit() { await assert.rejects(verify(5), /fork-unavailable/); },
  });
  assert.deepEqual(h.state(), [5, 5, 5, 5, 5]);
  assert.equal((await verify(5, positionId)).step, 5);
  await h.session.send('takeover', { step: 5, positionId });
  await assert.rejects(verify(5, positionId), /fork-unavailable/);
});

test('a fresh position at the same step invalidates earlier fork and takeover requests', async t => {
  const h = harness(t);
  await h.install();
  const { positionId: old } = await h.session.restoreInPlace(2, frame(5), 8, h.read('first'));
  const { step, positionId } = await h.session.restoreInPlace(5, frame(5), 8, h.read('second'));
  assert.notEqual(old, positionId);
  for (const stale of [{ step }, { step, positionId: old }, { step: 4, positionId }]) {
    await assert.rejects(h.session.send('verify-parked-fork', stale), /fork-unavailable/);
    await assert.rejects(h.session.send('takeover', stale), /takeover-unavailable/);
  }
  await assert.rejects(h.session.send('takeover', { positionId }), /takeover-unavailable/);
  assert.equal((await h.session.send('verify-parked-fork', { step, positionId })).positionId, positionId);
  assert.equal((await h.session.send('takeover', { step, positionId })).positionId, positionId);
});

test('an earlier script cannot advance or end a new capture at the same parked position', async t => {
  const h = harness(t);
  await h.install(frame(5));
  const command = { manual: true, inputHandoff: 'script', step: 5, positionId: 0 };
  const first = await h.session.send('takeover', command);
  await h.session.send('end-recording', { takeoverRequest: first.request, forSeek: true });
  const second = await h.session.send('takeover', command);
  assert.notEqual(first.captureId, second.captureId);
  const advance = { steps: 1, input: [{ action: 'go', pressed: false }] };
  for (const takeoverRequest of [undefined, first.request]) {
    await assert.rejects(h.session.send('capture-step', { takeoverRequest, fromStep: 5, advance }), /stale-capture/);
    await assert.rejects(h.session.send('end-recording', { takeoverRequest }), /stale-capture/);
  }
  assert.equal(h.events.some(event => event.kind === 'started-branch'), false);
  const active = { takeoverRequest: second.request, fromStep: 5 };
  const writing = h.session.captureStep(advance, active);
  h.tick(6);
  assert.equal((await writing).step, 6);
  await assert.rejects(h.session.captureStep(advance, active), /stale-step/);
  assert.deepEqual(h.events.filter(event => event.kind === 'frame').map(event => event.captureId), [second.captureId]);
  assert.equal((await h.session.send('end-recording', { takeoverRequest: second.request })).step, 6);
});

test('initial recording and both takeover modes recheck the actual host binding before touching input', async t => {
  const h = harness(t);
  assert.equal((await h.session.send('describe')).takeoverValidation, true);
  h.faults.changedHost = true;
  await assert.rejects(h.session.send('record'), /takeover-state-changed/);
  assert.equal((await h.session.send('describe')).mode, 'idle');
  h.faults.changedHost = false;
  await h.install({ ...frame(2), pointers: [pointer] });
  h.faults.changedHost = true;
  for (const manual of [true, false]) {
    await assert.rejects(h.session.send('takeover', { manual }), /takeover-state-changed/);
    assert.equal((await h.session.send('describe')).mode, 'parked');
    assert.deepEqual(h.store.activePointers(), [pointer]);
    assert.equal(h.store.hasPendingEffects, false);
  }
  h.faults.changedHost = false;
  h.store.enqueue('late', 7);
  await assert.rejects(h.session.send('takeover'), /takeover-state-changed/);
  assert.equal(h.store.pendingEffectCount, 1);
});

test('an empty takeover rolls back its pointer cancel but never discards later effects', async t => {
  const h = harness(t);
  const source = { ...frame(2), pointers: [pointer] };
  const pending = source.checkpoint.pending = [{ kind: 'native', name: 'score', value: 9 }];
  await h.install(source);
  const effects = () => h.store.captureCheckpoint(new Set(['go'])).pending;
  await h.session.send('takeover');
  assert.equal(effects().at(-1).value.phase, 'cancel');
  await h.session.send('end-recording');
  assert.deepEqual(effects(), pending);
  await h.session.send('takeover');
  h.store.enqueue('late', 42);
  await h.session.send('end-recording');
  assert.equal(effects().at(-1).name, 'late');
  await assert.rejects(h.session.send('takeover'), /takeover-state-changed/);
});

test('an input received before cancellation requires a fresh preparation', async t => {
  const h = harness(t);
  await h.install();
  await h.session.send('takeover');
  h.game.input('stop', true);
  await h.session.send('end-recording');
  await assert.rejects(h.session.send('takeover'), /takeover-state-changed/);
  await assert.rejects(h.session.send('resume'), /takeover-state-changed/);
});

test('a cancelled replacement cannot publish its shorter history or remove initial coverage', async t => {
  const h = harness(t, { historyRequirement: { commits: 3 } });
  const history = (from, to) => {
    const frames = Array.from({ length: to - from + 1 }, (_, index) => {
      const n = from + index;
      return { state: { count: n }, tickedTimeMs: playtestSimulationTimeMs(frame(n)), timestamp: n, reason: n ? 'tick' : 'init' };
    });
    return JSON.stringify({ frames, initialState: { count: 0 }, currentFrameIndex: frames.length - 1,
      tickedTimeMs: frames.at(-1).tickedTimeMs, coverage: { entries: frames.length, fromStep: from, fromIndex: 0,
        toStep: to, toIndex: 0, gaps: [] } });
  };
  await h.session.restore(frame(2), 8, h.read('old'), { history: history(0, 2) });
  h.session.retainReplaySource();
  assert.equal(h.store.hasRequiredHistory('full'), true);
  await assert.rejects(h.session.restoreInPlace(2, frame(5), 8, h.read('interrupted'), {
    history: history(2, 5), async beforeCommit() { throw Error('cancelled'); },
  }), PlaytestCheckpointRolledBack);
  assert.equal(h.store.hasRequiredHistory('full'), true);
  assert.equal(h.store.storeHistory.getCurrentFrameIndex(), 2);
  await h.session.restoreInPlace(2, frame(5), 8, h.read('new'), { history: history(2, 5) });
  assert.equal(h.store.hasRequiredHistory('full'), false);
  assert.equal(h.store.hasRequiredHistory({ commits: 3 }), true);
  assert.equal(h.store.hasRequiredHistory({ commits: 4 }), false);
});

test('a pending effect blocks explicit fork without consuming the event', async t => {
  const h = harness(t);
  const source = frame(2);
  source.checkpoint.pending = [{ kind: 'native', name: 'score', value: 9 }];
  await h.install(source);
  await assert.rejects(h.session.send('verify-parked-fork', { step: 2 }), /fork-unavailable/);
  assert.deepEqual(h.store.captureCheckpoint(new Set(['go'])).pending, source.checkpoint.pending);
});

for (const base of [0, 2, 4, null]) {
  test('first gameplay undo needs three prior commits, retained baseline=' + base, async t => {
    const h = harness(t, { historyRequirement: { commits: 3 } });
    const frames = Array.from({ length: 6 }, (_, n) => ({ state: { count: n }, tickedTimeMs: playtestSimulationTimeMs(frame(n)),
      timestamp: n, reason: n ? 'tick' : 'init' })).slice(base ?? 0);
    const history = base === null ? undefined : JSON.stringify({ frames, initialState: { count: 0 }, currentFrameIndex: frames.length - 1,
      tickedTimeMs: frames.at(-1).tickedTimeMs, coverage: { entries: frames.length, fromStep: base, fromIndex: 0,
        toStep: 5, toIndex: 0, gaps: [] } });
    const restore = h.session.restore(frame(5), 8, h.read('undo'), { history });
    if (base === null || base > 2) {
      await assert.rejects(restore, /checkpoint-history-insufficient/);
      await assert.rejects(h.session.send('takeover'), /ended/);
      assert.deepEqual(h.state(), [0, 0, 0, 0, 0]);
      return;
    }
    await restore;
    await h.session.send('takeover');
    h.game.input('stop', true);
    h.game.postStep(clock(6));
    h.tick(7);
    assert.equal(h.events.find(event => event.kind === 'frame').frame.store.count, 2);
    assert.deepEqual(h.state(), [2, 2, 2, 2, 6]);
  });
}

test('v9 replay accepts one validated fragmented source frame above the batch limit', async t => {
  const h = harness(t, { archiveProtocol: 9 });
  const header = await h.session.send('describe');
  const large = { ...frame(1), store: { count: 1, blob: 'x'.repeat(600 * 1024) } };
  await h.session.prepare(header, 1, 1, async () => [large]);
  assert.ok(h.commands.some(c => c.command === 'source' && c.transferId));
});

test('v9 large checkpoint crosses the Worker in bounded commands and retains the exact draw target', async t => {
  const h = harness(t, { archiveProtocol: 9 });
  const blob = '✓'.repeat(180000);
  const large = n => ({ ...frame(n), store: { count: n, blob } });
  await h.session.restore(large(2), 8, h.read('large'));
  assert.equal(h.store.value.blob, blob);
  await h.session.restoreInPlace(2, large(5), 8, h.read('large'));
  assert.deepEqual(h.state(), [5, 5, 5, 5, 5]);
  assert.ok(h.commands.filter(c => c.command === 'command-payload-part').length >= 16);
  for (const packet of h.commands) assert.ok(Buffer.byteLength(JSON.stringify(packet)) < 256 * 1024);
});

test('stop for a seek waits once for a consumed step without advancing it again', async t => {
  const h = harness(t);
  const { captureId } = await h.session.send('record');
  h.game.input('go', true);
  h.game.postStep(clock(1));
  h.game.advance(1 / 60);
  const waits = [];
  const result = h.session.endCapture(captureId, {
    get receivedThrough() { return h.events.filter(event => event.kind === 'frame').length; },
    async waitForCommit(step) { waits.push(step); return true; },
  }, true);
  await flush();
  assert.equal(h.commands.at(-1).command, 'pause-capture');
  assert.deepEqual(waits, []);
  h.game.postStep(clock(2));
  assert.equal((await result).step, 1);
  assert.deepEqual(waits, [1]);
  assert.deepEqual(h.events.filter(event => event.command === 'end-recording').map(event => event.reason ?? event.step),
    ['step-settling', 1]);
});

test('a stale, malformed or mismatched stop receipt must never trigger a second stop', async t => {
  for (const invalid of [{ captureId: 2 }, { command: 'record' }, { step: null }, { captureSeek: false }]) {
    let receive, stops = 0;
    const session = new PlaytestSession({
      subscribe(fn) { receive = fn; return () => {}; },
      command(packet) {
        ++stops;
        receive({ type: 'project', runId: 'run', data: { ...packet, kind: 'ack', captureSeek: true, step: 3, ...invalid } });
        return true;
      },
    }, 'run');
    t.after(() => session.close());
    await assert.rejects(session.endCapture(1, { receivedThrough: 3 }, true), /capture-stop-unconfirmed|Playtest command unconfirmed/);
    assert.equal(stops, 1);
  }
});
