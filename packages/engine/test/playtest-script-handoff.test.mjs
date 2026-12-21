import assert from 'node:assert/strict';
import test from 'node:test';
import { ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController } from '../dist/playtest/game.js';

const clock = n => ({ physicsFrame: n, iteration: n, rendersBeforeStep: 0 });
const key = (pressed, action = 'right') => ({ action, pressed });
const point = (phase, x = 0.25, device = 'mouse') => ({ device, id: 0, phase, x, y: 0.5 });
const script = { manual: true, inputHandoff: 'script', step: 1, positionId: 0 };

// A zero-time checkpoint holds two actions in press order and the left button.
function setup({ applyInput = true, pointers = [point('down')], pending = [], heldOrder = ['right', 'left'] } = {}) {
  const store = new ControlledPlaytestStore('script-test', { count: 0 }, undefined, { scopedStorage: true });
  const events = [], delivered = [];
  function deliver(step, input, held, time) {
    const pointers = store.pointerEvents();
    delivered.push({ step, input, held: [...held], time, pointers });
    for (const p of pointers) if (p.phase === 'up') {
      const count = store.read().count + (p.x >= 0.5 ? 1 : 2);
      store.update(draft => { draft.count = count; });
      store.storageScope('save').set('slot', count);
    }
  }
  const game = new PlaytestController({
    contract: { version: 1, tickRate: 60, stateVersion: store.stateVersion, checkpointVersion: 1, checkpointTakeover: true,
      storage: true, scopedStorage: true, inputFrames: true, pointers: true, actions: ['left', 'right'], assertions: { saved: 'target' } },
    store, staged: {}, pause() {},
    advance(step, input, held, _delta, time) { deliver(step, input, held, time); },
    ...(applyInput && { applyInput: deliver }),
    observe: state => ({ native: {}, assertions: { saved: state.count > 0 } }),
    publish(event) { events.push(event); return true; },
    restore: { validate: () => true, rebuild() {}, present() {} },
  });
  let request = 0, tick = 0;
  const send = (command, args = {}) => {
    game.command({ channel: PLAYTEST_CHANNEL, command, request: ++request, ...args });
    return events.at(-1);
  };
  game.ready();
  game.postStep(clock(0));
  const frame = {
    ...events[0].initial, storage: { save: { slot: 0 } }, step: 1, kind: 'input-only', simulationStep: 0, inputTimeMs: 1000,
    input: heldOrder.map(action => key(true, action)), held: [...heldOrder].sort(), pointers, clock: clock(0),
    effects: pointers.map(value => ({ kind: 'external', name: 'playtest-pointer', value })),
    checkpoint: { timers: [], pending, heldOrder },
  };
  assert.equal(send('describe').inputHandoff, 'script');
  assert.equal(send('record', { manual: true, inputHandoff: 'script' }).kind, 'rejected');
  assert.equal(send('restore-checkpoint', { frame, steps: 1 }).kind, 'ack');
  return {
    game, send, events, store, delivered,
    tick(beforeSolve) { game.advance(1 / 60); beforeSolve?.(); game.postStep(clock(++tick)); return events.at(-1); },
    start() {
      const receipt = send('takeover', script);
      assert.equal(receipt.kind, 'ack');
      assert.equal(receipt.inputHandoff, 'script');
      assert.equal(receipt.positionId, 0);
      const takeoverRequest = receipt.request;
      return {
        step: (fromStep, advance) => send('capture-step', { takeoverRequest, fromStep, advance: { steps: 1, ...advance } }),
        stop: forSeek => send('end-recording', { takeoverRequest, forSeek }),
      };
    },
  };
}

test('script continuation inherits input order and consumes the actual release once in Store and KV', () => {
  for (const [p, expected] of [[point('up'), 2], [point('up', 0.8), 1], [point('cancel'), 0]]) {
    const h = setup();
    const run = h.start();
    assert.equal(run.step(1, { inputOnly: true, input: [key(true), key(true)] }).step, 2);
    assert.deepEqual(h.delivered[0], { step: 0, input: [], held: ['right', 'left'], time: 1000, pointers: [] });
    const input = [key(false), key(false), key(true), key(true), key(false)];
    assert.equal(run.step(2, { inputOnly: true, pointers: [p], input }).step, 3);
    assert.deepEqual(h.delivered[1], { step: 0, input: [key(false), key(true), key(false)], held: ['left'], time: 1000, pointers: [p] });
    assert.equal(h.store.value.count, expected);
    assert.equal(h.store.storageSnapshot().save.slot, expected);
    assert.equal(h.events.filter(e => e.kind === 'started-branch').length, 1);
  }
});

test('invalid batches leave pointer and action ownership intact for a corrected request', () => {
  const pointers = [point('down'), point('down', 0.3, 'touch')];
  const h = setup({ pointers });
  const run = h.start();
  const step = { inputOnly: true, input: [key(false)] };
  assert.equal(run.step(1, { ...step, inputTimeMs: 999 }).reason, 'invalid-input-time');
  assert.equal(run.step(1, { ...step, pointers: [point('up'), point('up')] }).reason, 'invalid-pointer-sequence');
  assert.equal(run.step(1, { ...step, pointers: [point('down')] }).reason, 'invalid-pointer-sequence');
  assert.equal(run.step(1, { ...step, pointers: Array(25).fill(point('move')) }).reason, 'invalid-capture-step');
  assert.equal(h.store.hasPendingEffects, false);
  assert.deepEqual(h.store.activePointers(), pointers);
  assert.equal(h.events.some(e => e.kind === 'started-branch'), false);
  const sequence = [point('move'), point('up'), point('cancel', 0.3, 'touch'), point('down', 0.8, 'touch')];
  assert.equal(run.step(1, { ...step, pointers: sequence, inputTimeMs: 1020 }).kind, 'ack');
  assert.deepEqual(h.delivered[0], { step: 0, input: [key(false)], held: ['left'], time: 1020, pointers: sequence });
  assert.deepEqual(h.store.activePointers(), [sequence.at(-1)]);
});

test('the first tick must fit queued effects, pointers and KV changes together before admitting input', () => {
  const pending = Array.from({length:40}, () => ({kind:'native', name:'sample', value:0}));
  const h = setup({ pending });
  const run = h.start();
  const request = { input:[key(false)], pointers:[point('up')], storage:Array(24).fill({op:'clear-all'}) };
  assert.equal(run.step(1,request).reason,'input-capacity');
  assert.equal(h.events.some(e => e.kind==='started-branch'),false);
  assert.equal(h.store.pendingEffectCount,40);
  assert.deepEqual(h.delivered,[]);
  run.step(1,{...request,storage:request.storage.slice(1)});
  assert.equal(h.tick().step,2);
  assert.deepEqual(h.delivered[0].pointers,[point('up')]);
  assert.deepEqual(h.delivered[0].input,[key(false)]);
});

test('a project without applyInput may receive a clock or KV update, but actual input needs a tick', () => {
  const h = setup({ applyInput: false });
  const run = h.start();
  for (const request of [{ input: [key(false)] }, { pointers: [point('up')] }])
    assert.equal(run.step(1, { inputOnly: true, ...request }).reason, 'input-frame-unavailable');
  assert.equal(h.events.some(e => e.kind === 'started-branch'), false);
  assert.equal(h.store.hasPendingEffects, false);
  assert.equal(run.step(1, { inputOnly: true, input: [key(true)] }).kind, 'ack');
  assert.equal(run.step(2, { inputOnly: true, inputTimeMs: 1020,
    storage: [{ op: 'set', scope: 'save', key: 'other', value: 7 }] }).kind, 'ack');
  assert.equal(h.store.storageSnapshot().save.other, 7);
  run.step(3, { steps: 5, until: { path: '/count', equals: 2 }, input: [key(false)], pointers: [point('up')] });
  const receipt = h.tick();
  assert.equal(h.store.value.count, 2);
  assert.equal(receipt.step, 4);
  assert.deepEqual(h.delivered, [{ step: 1, input: [key(false)], held: ['left'], time: 1020, pointers: [point('up')] }]);
  assert.equal(run.step(8, {}).reason, 'stale-step');
  assert.equal(run.step(receipt.step, { inputOnly: true, inputTimeMs: 1020 }).step, 5);
});

test('default takeover without applyInput preserves automatic releases for the next tick', () => {
  for (const { heldOrder, pointers } of [
    { heldOrder: ['right', 'left'], pointers: [] },
    { heldOrder: [], pointers: [point('down')] },
  ]) {
    const h = setup({ applyInput: false, heldOrder, pointers });
    assert.equal(h.send('takeover', { manual: true, step: 1, positionId: 0 }).kind, 'ack');
    const advance = { steps: 1, inputOnly: true, inputTimeMs: 1020 };
    assert.equal(h.send('capture-step', { advance }).reason, 'input-frame-unavailable');
    assert.equal(h.events.some(e => e.kind === 'started-branch'), false);
    h.send('capture-step', { advance: { steps: 1 } });
    assert.equal(h.tick().step, 2);
    assert.deepEqual(h.delivered, [{ step: 1, held: [], time: 1000,
      input: heldOrder.map(action => ({ ...key(false, action), cause: 'takeover' })),
      pointers: pointers.map(() => point('cancel')) }]);
  }
});

test('a paused capture cannot drain queued physical input without applyInput', () => {
  const h = setup({ applyInput: false, heldOrder: [], pointers: [] });
  assert.equal(h.send('takeover', { step: 1, positionId: 0 }).kind, 'ack');
  h.game.input('right', true);
  assert.equal(h.send('pause-capture').kind, 'ack');
  const advance = { steps: 1, inputOnly: true, inputTimeMs: 1020 };
  assert.equal(h.send('capture-input-frame', { advance }).reason, 'input-frame-unavailable');
  assert.equal(h.send('capture-state').pendingEventCount, 1);
  assert.equal(h.send('resume-capture').kind, 'ack');
  h.game.postStep(clock(0));
  h.tick();
  assert.deepEqual(h.delivered[0].input, [key(true)]);
});

test('script takeover requires a manual parked target without any pending pointer phase', () => {
  for (const phase of ['down', 'move', 'up', 'cancel']) {
    const value = phase === 'down' ? point('down', 0.5, 'touch') : point(phase);
    const h = setup({ pending: [{ kind: 'external', name: 'playtest-pointer', value }] });
    assert.equal(h.send('takeover', { ...script, manual: false }).reason, 'invalid-input-handoff');
    assert.equal(h.send('takeover', { ...script, inputHandoff: 'unknown' }).reason, 'invalid-input-handoff');
    assert.equal(h.send('takeover', { ...script, step: 0 }).reason, 'takeover-unavailable');
    assert.equal(h.send('takeover', script).reason, 'capture-input-pending');
    assert.equal(h.send('describe').mode, 'parked');
    assert.equal(h.store.pendingEffectCount, 1);
  }
});

test('neither stop path can interrupt a script batch before or during a pending solve', () => {
  for (const forSeek of [false, true]) {
    const h = setup();
    const run = h.start();
    run.step(1, { steps: 2, input: [key(false)], pointers: [point('up')] });
    assert.equal(run.stop(forSeek).reason, 'capture-input-pending');
    h.tick(() => assert.equal(run.stop(forSeek).reason, 'capture-input-pending'));
    assert.equal(run.stop(forSeek).reason, 'capture-input-pending');
    assert.equal(h.tick().step, 3);
    const stopped = run.stop(forSeek);
    assert.equal(stopped.kind, 'ack');
    assert.equal(stopped.step, 3);
    assert.equal(h.store.value.count, 2);
    assert.deepEqual(h.delivered.map(d => d.input), [[key(false)], []]);
    assert.deepEqual(h.delivered.map(d => d.pointers), [[point('up')], []]);
    assert.equal(run.stop(forSeek).reason, 'stale-capture');
  }
});

test('a stopped script cannot steal a later ordinary manual capture', () => {
  const h = setup();
  const run = h.start();
  assert.equal(run.stop(true).kind, 'ack');
  assert.equal(h.send('takeover', { manual: true }).kind, 'ack');
  assert.equal(run.step(1, { inputOnly: true, input: [key(false)] }).reason, 'stale-capture');
  assert.equal(run.stop().reason, 'stale-capture');
  assert.equal(h.send('capture-step', { advance: { steps: 1, inputOnly: true, inputTimeMs: 1000 } }).kind, 'ack');
  assert.deepEqual(h.delivered[0].input, ['right', 'left'].map(action => ({ action, pressed: false, cause: 'takeover' })));
  assert.deepEqual(h.delivered[0].pointers, [point('cancel')]);
});
