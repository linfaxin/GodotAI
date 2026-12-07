import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController } from '../dist/playtest/game.js';

test('preparing a full commit reuses its immutable snapshot', () => {
  const store = new ControlledPlaytestStore('commit-v1', { count: 0 });
  store.begin(1);
  store.commit({ count: 1 });
  const snapshot = store.read();
  assert(Object.isFrozen(snapshot));
  assert.equal(store.prepare(), snapshot);
  store.finish();
  assert.equal(store.reader.getSnapshot(), snapshot);
});

test('scoped writes share one immutable snapshot and publish only the final changed branches', () => {
  const initial = { players: { hero: { hp: 3 }, ally: { hp: 4 } }, order: ['hero', 'ally'] };
  const results = [];
  const store = new ControlledPlaytestStore('scope-v1', initial);
  const before = store.reader.getSnapshot();
  let leakedDraft;
  store.reader.subscribe(() => { throw Error('observer error'); });
  store.reader.subscribe(() => results.push(store.reader.getSnapshot()));
  store.begin(1);
  const leakedScope = store.scope(['players', 'hero']);
  leakedScope.update(hero => { leakedDraft = hero; hero.hp--; });
  assert.equal(store.read().players.hero.hp, 2);
  store.update(draft => {
    assert.equal(draft.players.hero.hp, 2);
    draft.players.hero.hp++;
    draft.order.push('guest');
    draft.order.pop();
  });
  store.finish();
  assert.equal(store.reader.getSnapshot(), before);
  assert.throws(() => { leakedDraft.hp = 99; }, /revoked/);
  assert.throws(() => leakedScope.update(hero => { hero.hp = 99; }), /expired/);
  assert.deepEqual(results, []);
  store.begin(2);
  store.scope(['players', 'hero']).update(hero => { hero.hp--; });
  store.finish();
  const after = store.reader.getSnapshot();
  assert.equal(after.players.hero.hp, 2);
  assert.equal(after.players.ally, before.players.ally);
  assert.equal(after.order, before.order);
  assert(Object.isFrozen(after.players.hero));
  assert.deepEqual(results, [after]);
  assert.deepEqual(initial.players.hero, { hp: 3 });
});

test('reusable and nested scopes follow entity IDs across steps and publish only their selected snapshot', () => {
  const store = new ControlledPlaytestStore('scope-v1', {
    players: [{ id: 'hero', stats: { hp: 3 } }, { id: 'ally', stats: { hp: 5 } }],
    phase: 'ready',
  });
  const hero = store.createScope(state => state.players.find(player => player.id === 'hero'));
  const health = hero.createScope(player => player.stats);
  const updates = [];
  const detach = health.reader.subscribe(() => updates.push(health.reader.getSnapshot()?.hp));

  const initial = health.reader.getSnapshot();
  store.begin(1);
  store.update(state => { state.players[1].stats.hp--; });
  store.finish();
  assert.equal(health.reader.getSnapshot(), initial);
  assert.deepEqual(updates, []);

  store.begin(2);
  store.update(state => { state.players.reverse(); });
  health.update(stats => { stats.hp += 3; });
  health.update(stats => { stats.hp--; });
  assert.equal(health.read().hp, 5);
  assert.equal(health.reader.getSnapshot().hp, 3);
  assert.deepEqual(updates, []);
  store.finish();
  assert.deepEqual(store.value.players.map(player => [player.id, player.stats.hp]), [['ally', 4], ['hero', 5]]);
  assert.deepEqual(updates, [5]);

  store.begin(3);
  store.update(state => { state.players.pop(); });
  store.finish();
  assert.equal(hero.read(), undefined);
  assert.equal(health.reader.getSnapshot(), undefined);
  assert.deepEqual(updates, [5, undefined]);
  store.begin(4);
  store.update(state => { state.phase = 'changed'; });
  assert.throws(() => health.update(stats => { stats.hp++; }), /scope is unavailable/);
  assert.throws(() => store.finish(), /scope is unavailable/);
  store.abort();
  assert.equal(store.value.phase, 'ready');
  assert.deepEqual(store.value.players, [{ id: 'ally', stats: { hp: 4 } }]);

  detach();
  store.begin(4);
  store.update(state => { state.players.unshift({ id: 'hero', stats: { hp: 1 } }); });
  health.update(stats => { stats.hp++; });
  store.finish();
  assert.equal(health.reader.getSnapshot().hp, 2);
  assert.deepEqual(updates, [5, undefined]);
  assert.throws(() => health.update(stats => { stats.hp++; }), /writable step/);
});

test('scope resolution rejects copies, stale targets and other trees', () => {
  const store = new ControlledPlaytestStore('scope-v1', { player: { hp: 3 }, ally: { hp: 4 } });
  const other = new ControlledPlaytestStore('scope-v1', { player: { hp: 3 } });
  const original = store.value.player;
  const player = store.createScope(state => state.player);
  assert.throws(() => store.createScope(state => ({ ...state.player })), /current snapshot/);
  assert.throws(() => store.createScope(() => other.value.player), /current snapshot/);
  assert.throws(() => player.createScope(() => store.value.ally), /current snapshot/);

  const captured = store.createScope(() => original);
  store.begin(1);
  store.update(state => { state.player.hp = 2; });
  assert.throws(() => captured.update(state => { state.hp = 1; }), /current snapshot/);
  assert.throws(() => store.finish(), /current snapshot/);
  store.abort();
  assert.equal(player.read(), original);
  assert(Object.isFrozen(player.read()));
  store.begin(1);
  store.update(state => { state.player = 0; });
  assert.throws(() => player.read(), /current snapshot/);
  store.abort();
});

test('a scope reader follows archive presentation independently of gameplay state', () => {
  const store = new ControlledPlaytestStore('scope-v1', { player: { hp: 3 }, ally: { hp: 4 } });
  const scope = store.createScope(state => state.player);
  const published = [];
  scope.reader.subscribe(() => published.push(scope.reader.getSnapshot().hp));
  const finishProjection = store.beginProjection();
  store.viewSnapshot({ player: { hp: 7 }, ally: { hp: 4 } });
  store.viewSnapshot({ player: { hp: 7 }, ally: { hp: 8 } });
  assert.equal(scope.read().hp, 3);
  assert.equal(scope.reader.getSnapshot().hp, 7);
  assert.deepEqual(published, [7]);
  assert.throws(() => scope.update(player => { player.hp++; }), /writable step/);
  finishProjection();
  store.restoreCheckpoint(1, { player: { hp: 7 }, ally: { hp: 8 } }, { timers: [], pending: [], heldOrder: [] });
  assert.equal(scope.read().hp, 7);
  assert.deepEqual(published, [7]);
});

test('writeback confirms only committed fields and preserves disjoint writes on one target', async () => {
  const store = new ControlledPlaytestStore('writeback-v1', {
    body: { pose: { x: 0 }, dx: 0, grounded: false }, counter: 0,
  });
  const body = store.createScope(state => state.body);
  const patch = { pose: { x: 4 } };
  assert.throws(() => body.writeback(patch), /writable step/);

  store.begin(1);
  const original = body.read();
  const first = body.writeback(patch, { expectedTarget: original });
  patch.pose.x = 99;
  const overwritten = body.writeback({ dx: 5 });
  const latest = body.writeback({ dx: 6, grounded: true });
  const stale = body.writeback({ dx: 99 }, { expectedTarget: original });
  store.update(draft => { draft.counter++; });
  assert.equal(body.reader.getSnapshot(), original);
  assert.deepEqual(await stale.settled, { status: 'superseded' });
  const notified = [];
  body.reader.subscribe(() => notified.push([first.status, body.reader.getSnapshot().dx, store.step]));
  store.prepare();
  assert.equal(first.status, 'pending');
  assert.equal(latest.status, 'pending');
  store.finish();
  assert.deepEqual(notified, [['pending', 6, 1]]);
  assert.deepEqual(await first.settled, { status: 'confirmed' });
  assert.deepEqual(await overwritten.settled, { status: 'superseded' });
  assert.deepEqual(await latest.settled, { status: 'confirmed' });
  assert.deepEqual(body.read(), { pose: { x: 4 }, dx: 6, grounded: true });
});

test('writeback refuses missing targets and detects selector rebinding and replacements', async () => {
  const store = new ControlledPlaytestStore('writeback-v1', {
    selected: 'a', objects: { a: { x: 0, tag: 'original' }, b: { x: 0, tag: 'original' } },
  });
  const objects = store.createScope(state => state.objects);
  const selected = store.createScope(state => state.objects[state.selected]);
  const a = objects.createScope(objects => objects.a);

  store.begin(1);
  const before = selected.writeback({ x: 5 });
  store.update(draft => { draft.selected = 'b'; draft.objects.b.x = 5; });
  const replaced = a.writeback({ x: 9 });
  objects.update(draft => { draft.a = { x: 9, tag: 'replacement' }; });
  store.finish();
  assert.deepEqual(await before.settled, { status: 'superseded' });
  assert.deepEqual(await replaced.settled, { status: 'superseded' });

  store.begin(2);
  store.update(draft => { delete draft.objects.b; });
  const missing = selected.writeback({ x: 7 });
  store.finish();
  assert.deepEqual(await missing.settled, { status: 'superseded' });
  assert.equal(selected.read(), undefined);
  assert.equal(a.read().x, 9);
});

test('writeback checks the selector against the published snapshot after reconciliation', async () => {
  const store = new ControlledPlaytestStore('writeback-v1', {
    a: { x: 0, y: 3 }, b: { x: 0, y: 3 },
  });
  const initial = store.value.a;
  const scope = store.createScope(state => state.a === initial ? state.b : state.a);
  store.begin(1);
  store.update(state => { state.a.x = 1; });
  const receipt = scope.writeback({ y: 3 });
  store.update(state => { state.a.x = 0; });
  assert.equal(scope.read(), store.read().a);
  store.finish();
  assert.equal(scope.reader.getSnapshot(), store.value.b);
  assert.deepEqual(await receipt.settled, { status: 'superseded' });
});

test('a caught write failure poisons the transaction and async work cannot write a later snapshot', async () => {
  const store = new ControlledPlaytestStore('scope-v1', { nested: { n: 0 }, sequence: [1, 2, 3] });
  const before = store.reader.getSnapshot();
  store.begin(1);
  store.update(value => { value.nested.n++; });
  assert.throws(() => store.update(value => { delete value.sequence[1]; }), /dense/);
  assert.throws(() => store.finish(), /dense/);
  store.abort();
  assert.equal(store.reader.getSnapshot(), before);

  store.begin(1);
  assert.throws(() => store.update(async draft => {
    draft.nested.n++;
    await Promise.resolve();
    draft.nested.n++;
  }), /synchronous/);
  store.abort();
  store.begin(1);
  store.update(value => { [value.sequence[0], value.sequence[2]] = [value.sequence[2], value.sequence[0]]; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.reader.getSnapshot(), before);
  store.finish();
  assert.deepEqual(store.reader.getSnapshot(), { nested: { n: 0 }, sequence: [3, 2, 1] });
});

test('Store canonicalizes own data and rejects accessor side effects and cyclic drafts', () => {
  let accessed = 0;
  assert.throws(() => new ControlledPlaytestStore('scope-v1', { get invalid() { accessed++; return 1; } }), /data properties/);
  assert.equal(accessed, 0);
  const store = new ControlledPlaytestStore('scope-v1', { z: { x: 1 }, a: 2 });
  assert.deepEqual(Object.keys(store.reader.getSnapshot()), ['a', 'z']);
  store.begin(1);
  assert.throws(() => store.update(value => { value.z = value; }), /Invalid Store data/);
  store.abort();
  assert.equal(store.step, 0);
});

const clock = frame => ({ physicsFrame: frame, iteration: frame, rendersBeforeStep: 0 });

function fixture({ failObserve = false, failUpdate = false, asynchronous = false } = {}) {
  const events = [];
  const store = new ControlledPlaytestStore('stage-v1', { count: 0 }, 19);
  const scope = store.createScope(state => state);
  const writebacks = [];
  let shown = 0, paused = false, finishPresentation, deferredEffect;
  const received = [];
  const contract = {
    version: 1, stateVersion: store.stateVersion, tickRate: 60, checkpointVersion: 1,
    seed: store.seed, randomAlgorithm: 'xorshift32-v1', actions: ['count'], assertions: { counted: 'target' },
  };
  const controller = new PlaytestController({
    contract, store,
    staged: { apply: state => {
      shown = state.count;
      if (shown === 1 && store.step === 0) store.enqueue('native-added', 7, 'native');
    } },
    observe: state => {
      if (failObserve && shown > 0) throw Error('broken sample');
      return { native: { shown }, assertions: { counted: state.count > 0 } };
    },
    advance: (step, input) => {
      received.push({ step, values: store.external('native-added') });
      if (step === 1) store.schedule('first-timer', 2);
      if (store.timerDue('first-timer')) store.random('timer-random');
      writebacks.push(scope.writeback({ count: store.read().count + input.filter(edge => edge.pressed).length }));
      if (failUpdate) {
        try { store.scope([]).update(() => { throw Error('late write'); }); } catch { /* Test poisoned transaction. */ }
      }
    },
    pause: value => { paused = value; },
    publish: value => { events.push(value); return true; },
    restore: { validate: state => Number.isSafeInteger(state.count), present: state => {
      shown = state.count;
      store.enqueue('native-added', 7, 'native');
      deferredEffect = store.bindEffect('native');
      if (asynchronous) return new Promise(resolve => { finishPresentation = resolve; });
    } },
  });
  const send = (command, data = {}) => controller.command({ channel: PLAYTEST_CHANNEL, command, ...data });
  controller.ready({ pause: false });
  return {
    events, store, contract, controller, send, received, writebacks,
    paused: () => paused,
    finishPresentation: () => finishPresentation(),
    lateEffect: () => deferredEffect('native-added', 7),
    record() {
      controller.postStep(clock(0));
      send('record');
      controller.input('count', true);
      controller.postStep(clock(0));
    },
  };
}

test('pausing an in-flight capture confirms its frame and preserves the next input and Store effects', () => {
  const owner = fixture();
  owner.record();
  owner.controller.advance(1 / 60);
  owner.send('capture-state');
  assert.deepEqual(owner.events.at(-1), { channel: PLAYTEST_CHANNEL, kind: 'ack', command: 'capture-state',
    request: null, step: 0, captureStatus: 'recording', pendingEventCount: 1 });
  owner.controller.input('count', false);
  owner.controller.input('count', true);
  owner.controller.input('count', false);
  assert(owner.controller.inputEffect('intent', 12));
  assert(owner.store.enqueue('future-result', 34));
  owner.send('pause-capture', { request: 1 });
  assert.equal(owner.paused(), false);
  assert(!owner.events.some(event => event.request === 1));
  owner.send('capture-state');
  assert.equal(owner.events.at(-1).captureStatus, 'pausing');
  assert.equal(owner.events.at(-1).pendingEventCount, 6);
  owner.controller.postStep(clock(1));
  const [frameEvent, pause] = owner.events.slice(-2);
  assert.equal(frameEvent.frame.step, 1);
  assert.deepEqual(pause, { channel: PLAYTEST_CHANNEL, kind: 'ack', command: 'pause-capture', request: 1, step: 1, capturePaused: true });
  assert(owner.paused());
  owner.send('capture-state');
  assert.equal(owner.events.at(-1).captureStatus, 'paused');
  assert.equal(owner.events.at(-1).pendingEventCount, 6);
  owner.controller.advance(1 / 60);
  owner.controller.postStep(clock(2));
  assert.equal(owner.store.step, 1);
  owner.send('pause-capture', { request: 2 });
  assert.equal(owner.events.at(-1).step, 1);
  owner.send('end-recording', { forSeek: true });
  assert.equal(owner.events.at(-1).reason, 'capture-input-pending');
  owner.send('resume-capture', { request: 3 });
  assert.deepEqual(owner.events.at(-1), { channel: PLAYTEST_CHANNEL, kind: 'ack', command: 'resume-capture', request: 3, step: 1, capturePaused: false });
  assert.equal(owner.paused(), false);
  owner.controller.advance(1 / 60);
  owner.controller.postStep(clock(3));
  const resumed = owner.events.at(-1).frame;
  assert.equal(resumed.step, 2);
  assert.deepEqual(resumed.input, [false, true, false].map(pressed => ({ action: 'count', pressed })));
  assert.deepEqual(resumed.held, []);
  assert.deepEqual(resumed.effects.filter(effect => effect.kind === 'external'), [
    { kind: 'external', name: 'future-result', value: 34 }, { kind: 'external', name: 'intent', value: 12 },
  ]);
  owner.controller.advance(1 / 60);
  owner.controller.postStep(clock(4));
  assert.deepEqual(owner.events.at(-1).frame.input, []);
  assert.deepEqual(owner.events.at(-1).frame.effects, []);
  assert.equal(owner.store.value.count, 2);
  owner.send('capture-state');
  assert.equal(owner.events.at(-1).captureStatus, 'recording');
  assert.equal(owner.events.at(-1).step, 3);
  assert.equal(owner.events.at(-1).pendingEventCount, 0);
});

test('a qualified step publishes after native observation and records no-change timer and native effects', () => {
  const owner = fixture();
  const observed = [];
  owner.store.reader.subscribe(() => observed.push(owner.store.value.count));
  owner.record();
  owner.controller.advance(1 / 60);
  assert.equal(owner.writebacks[0].status, 'pending');
  assert.equal(owner.store.value.count, 0);
  assert.deepEqual(observed, []);
  owner.controller.postStep(clock(1));
  assert.equal(owner.writebacks[0].status, 'confirmed');
  const first = owner.events.at(-1).frame;
  assert.deepEqual(first.store, { count: 1 });
  assert.deepEqual(first.checkpoint.pending, [{ kind: 'native', name: 'native-added', value: 7 }]);
  assert.throws(() => { first.checkpoint.pending[0].name = 'changed'; }, TypeError);
  assert.deepEqual(observed, [1]);
  owner.controller.advance(1 / 60);
  owner.controller.postStep(clock(2));
  const second = owner.events.at(-1).frame;
  assert.equal(second.step, 2);
  assert.equal(first.store, second.store);
  assert.deepEqual(observed, [1]);
  assert.deepEqual(second.effects.map(effect => effect.name), ['first-timer', 'native-added', 'timer-random']);
});

test('failed reduction, observation and clock abort the prepared step and keep the published prefix', async () => {
  for (const fault of ['update', 'observe', 'clock']) {
    const owner = fixture({ failObserve: fault === 'observe', failUpdate: fault === 'update' });
    const before = owner.store.value;
    const observed = [];
    owner.store.reader.subscribe(() => observed.push(owner.store.reader.getSnapshot()));
    const checkpoint = owner.store.captureCheckpoint(new Set());
    owner.record();
    owner.controller.advance(1 / 60);
    owner.controller.postStep(clock(1), fault === 'clock' ? 30 : 60);
    const result = await owner.writebacks[0].settled;
    assert.equal(result.status, 'failed', fault);
    assert.match(result.error.message, {
      update: /late write/, observe: /broken sample/, clock: /unqualified-clock/,
    }[fault]);
    assert.equal(owner.store.value, before, fault);
    assert.equal(owner.store.step, 0, fault);
    assert.deepEqual(observed, [], fault);
    assert.deepEqual(owner.store.captureCheckpoint(new Set()), checkpoint, fault);
    assert(owner.paused(), fault);
    assert.deepEqual(owner.events.at(-1), {
      channel: PLAYTEST_CHANNEL, kind: 'capture-ended', through: 0,
      reason: fault === 'update' ? 'controlled-step-invalid'
        : fault === 'observe' ? 'controlled-observation-invalid' : 'unqualified-clock',
    });
  }
});

test('ordinary staged previews remain playable without a native post-step hook', () => {
  const owner = fixture();
  owner.send('record');
  assert.equal(owner.events.at(-1).reason, 'unqualified-clock');
  owner.controller.input('count', true);
  owner.controller.advance(1 / 60);
  assert.equal(owner.store.value.count, 1);
  assert(!owner.paused());
  assert(!owner.events.some(event => event.kind === 'frame'));
});

test('asynchronous read-only projections cannot add live effects or admit takeover before restore', async () => {
  const original = fixture();
  original.record();
  original.controller.advance(1 / 60);
  original.controller.postStep(clock(1));
  const frame = original.events.at(-1).frame;
  const viewer = fixture({ asynchronous: true });
  viewer.controller.postStep(clock(0));
  viewer.send('view-frame', { step: 1, store: frame.store, request: 1 });
  assert.equal(viewer.store.value.count, 0);
  assert.equal(viewer.store.reader.getSnapshot().count, 1);
  viewer.send('takeover', { request: 2 });
  assert.equal(viewer.events.at(-1).reason, 'presentation-pending');
  viewer.finishPresentation();
  await Promise.resolve();
  assert.equal(viewer.events.at(-1).request, 1);
  assert.equal(viewer.events.at(-1).afterDraw, true);
  assert.equal(viewer.lateEffect(), false);
  assert.deepEqual(viewer.store.captureCheckpoint(new Set()).pending, []);

  const restored = fixture({ asynchronous: true });
  const observed = [];
  restored.store.reader.subscribe(() => observed.push(restored.store.reader.getSnapshot()));
  restored.controller.postStep(clock(0));
  restored.send('restore-checkpoint', { frame, steps: 2, request: 3 });
  assert.equal(restored.store.step, 0);
  assert.equal(restored.store.value.count, 0);
  restored.finishPresentation();
  await Promise.resolve();
  assert.equal(restored.events.at(-1).request, 3);
  assert.equal(restored.events.at(-1).afterDraw, true);
  assert.equal(restored.store.step, 1);
  assert.deepEqual(observed, [{ count: 1 }]);
  assert.equal(restored.lateEffect(), false);
  assert.deepEqual(restored.store.captureCheckpoint(new Set()).pending, frame.checkpoint.pending);
  restored.send('takeover');
  restored.controller.input('count', true);
  restored.controller.postStep(clock(1));
  restored.controller.advance(1 / 60);
  restored.controller.postStep(clock(2));
  assert.deepEqual(restored.received, [{ step: 2, values: [7] }]);
});

test('controlled save changes publish with the gameplay step and restore into a private session', () => {
  const source = new ControlledPlaytestStore('save-v1', { count: 0 }, undefined, { storage: { slot: { level: 2 } } });
  source.begin(1);
  source.writeStorage('slot', { level: 3 });
  source.abort();
  assert.deepEqual(source.readStorage('slot'), { level: 2 });

  source.begin(1);
  source.writeStorage('slot', { level: 4 });
  source.update(draft => { draft.count++; });
  let observed;
  source.reader.subscribe(() => { observed = source.readStorage('slot'); });
  source.finish();
  assert.deepEqual(observed, { level: 4 });

  const fork = new ControlledPlaytestStore('save-v1', { count: 0 }, undefined, { storage: {} });
  fork.restoreCheckpoint(1, source.value, source.captureCheckpoint(new Set()), undefined, source.storageSnapshot());
  fork.begin(2);
  fork.writeStorage('slot', undefined);
  fork.finish(true);
  assert.equal(fork.readStorage('slot'), undefined);
  assert.deepEqual(source.readStorage('slot'), { level: 4 });
  assert.throws(() => source.writeStorage('slot', 7), /writable step/);
});

test('pointer drag order is replayable and restoration releases stale held input before takeover', () => {
  const source = new ControlledPlaytestStore('pointer-v1', { count: 0 });
  source.enablePointers();
  const press = { device: 'touch', id: 1, phase: 'down', x: 0, y: 1 };
  const move = { ...press, phase: 'move', x: 0.5 };
  assert.equal(source.queuePointers([move]), false);
  assert.equal(source.queuePointers([press, move]), true);
  source.begin(1);
  assert.deepEqual(source.pointerEvents(), [press, move]);
  const effects = source.finish(true);
  assert.deepEqual(source.activePointers(), [{ ...press, x: 0.5 }]);

  const replay = new ControlledPlaytestStore('pointer-v1', { count: 0 });
  replay.enablePointers();
  replay.begin(1, effects);
  replay.finish(true);
  assert.deepEqual(replay.activePointers(), source.activePointers());

  const branch = new ControlledPlaytestStore('pointer-v1', { count: 0 });
  branch.enablePointers();
  branch.restoreCheckpoint(1, source.value, source.captureCheckpoint(new Set()), undefined, undefined, source.activePointers());
  branch.releasePointers(true);
  assert.equal(branch.hasPendingPointerPress, false);
  assert.equal(branch.queuePointers([press]), true);
  branch.begin(2);
  assert.deepEqual(branch.pointerEvents(), [{ ...move, phase: 'cancel' }, press]);
  branch.finish(true);
  assert.deepEqual(branch.activePointers(), [press]);
  assert.deepEqual(source.activePointers(), [{ ...press, x: 0.5 }]);
});
