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
      store.update(draft => { draft.count += input.filter(edge => edge.pressed).length; });
      const scope = store.scope([]);
      if (failUpdate) {
        try { scope.update(() => { throw Error('late write'); }); } catch { /* Test poisoned transaction. */ }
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
    events, store, contract, controller, send, received,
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

test('a qualified step publishes after native observation and records no-change timer and native effects', () => {
  const owner = fixture();
  const observed = [];
  owner.store.reader.subscribe(() => observed.push(owner.store.value.count));
  owner.record();
  owner.controller.advance(1 / 60);
  assert.equal(owner.store.value.count, 0);
  assert.deepEqual(observed, []);
  owner.controller.postStep(clock(1));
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

test('failed reduction, observation and clock abort the prepared step and keep the published prefix', () => {
  for (const fault of ['update', 'observe', 'clock']) {
    const owner = fixture({ failObserve: fault === 'observe', failUpdate: fault === 'update' });
    const before = owner.store.value;
    const observed = [];
    owner.store.reader.subscribe(() => observed.push(owner.store.reader.getSnapshot()));
    const checkpoint = owner.store.captureCheckpoint(new Set());
    owner.record();
    owner.controller.advance(1 / 60);
    owner.controller.postStep(clock(1), fault === 'clock' ? 30 : 60);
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
