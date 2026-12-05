import test from 'node:test';
import assert from 'node:assert/strict';
import { ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController } from '../dist/playtest/game.js';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';

const contract = { version: 1, stateVersion: 'test', tickRate: 60, actions: ['increment'], assertions: { reached: 'target' } };

test('manual capture pauses at the first matching settled step and records logical edges', () => {
  const store = new ControlledPlaytestStore('test', { count: 0, values: { '/~': [null] } });
  const events = [];
  let paused;
  const controller = new PlaytestController({
    contract, store, staged: {}, pause: value => { paused = value; },
    observe: state => ({ native: {}, assertions: { reached: state.count >= 2 } }),
    advance: (_step, _input, held) => store.update(draft => { if (held.has('increment')) draft.count++; }),
    publish: event => { events.push(event); return true; },
  });
  const clock = { physicsFrame: 0, iteration: 0, rendersBeforeStep: 0 };
  const tick = () => { controller.advance(1 / 60); controller.postStep(clock); };
  const command = (name, request, fields = {}) => controller.command({ channel: PLAYTEST_CHANNEL, command: name, request, ...fields });
  controller.ready({ pause: false });
  controller.postStep(clock);
  command('record', 1, { manual: true });
  assert.equal(events.at(-1).manual, true);
  tick();
  assert.equal(store.step, 0);
  command('capture-step', 2, { advance: { steps: 5, input: [{ action: 'increment', pressed: true }], until: { field: '/count', equals: 2 } } });
  assert.equal(controller.budget(), 1);
  assert.equal(paused, false);
  command('capture-step', 3, { advance: { steps: 1 } });
  assert.equal(events.at(-1).reason, 'capture-step-unavailable');
  tick();
  controller.input('increment', false);
  controller.releaseInput();
  tick();
  assert.deepEqual(events.filter(event => event.kind === 'frame').map(({ frame }) => [frame.step, frame.store.count, frame.input]),
    [[1, 1, [{ action: 'increment', pressed: true }]], [2, 2, []]]);
  assert.deepEqual(events.at(-1), { channel: PLAYTEST_CHANNEL, kind: 'ack', command: 'capture-step', request: 2, step: 2, matched: true });
  assert.equal(paused, true);
  assert.equal(controller.budget(), 0);
  tick();
  assert.equal(store.step, 2);
  command('capture-step', 4, { advance: { steps: 1, input: [{ action: 'increment', pressed: false }],
    until: { field: '/values/~1~0/0', equals: null } } });
  tick();
  assert.deepEqual(events.at(-2).frame.held, []);
  assert.equal(events.at(-1).matched, true);
  command('capture-step', 5, { advance: { steps: 2, until: { field: '/missing', equals: null } } });
  tick();
  tick();
  assert.equal(events.at(-1).step, 5);
  assert.equal(events.at(-1).matched, false);
});

test('the worker admits capture-step only for a current manual capture owner', () => {
  const identity = {};
  const output = [];
  const worker = createWorkerPlaytest('capture', { status: () => ({ identity, ready: true }), startupComplete: () => true,
    post: event => { output.push(event); return true; } });
  const packet = (command, request, fields) => ({ channel: PLAYTEST_CHANNEL, command, request, ...fields });
  assert.equal(worker.command(packet('capture-step', 1), () => true), false);
  worker.command(packet('record', 2, { manual: true }), () => true);
  worker.event({ ...packet('record', 2, { manual: true }), kind: 'ack' }, '', identity);
  assert.equal(worker.acceptsInput(output.at(-1).captureId), false);
  assert.equal(worker.command(packet('capture-step', 3), owner => owner === identity), true);
});

test('manual takeover preserves the parked prefix and releases inherited input on the first scripted step', () => {
  const store = new ControlledPlaytestStore('test', { count: 0 });
  const events = [];
  let paused;
  const controller = new PlaytestController({
    contract, store, staged: {}, pause: value => { paused = value; },
    observe: state => ({ native: {}, assertions: { reached: state.count >= 2 } }),
    advance: (_step, _input, held) => store.update(draft => { if (held.has('increment')) draft.count++; }),
    publish: event => { events.push(event); return true; },
  });
  const clock = { physicsFrame: 1, iteration: 1, rendersBeforeStep: 0 };
  const tick = () => { controller.advance(1 / 60); controller.postStep(clock); };
  const command = (name, request, fields = {}) => controller.command({ channel: PLAYTEST_CHANNEL, command: name, request, ...fields });
  controller.ready();
  controller.postStep(clock);
  const { initial } = events[0];
  const input = [{ action: 'increment', pressed: true }];
  const held = ['increment'];
  command('prepare', 1, { contract, initial, steps: 1 });
  command('source', 2, { frames: [{
    step: 1, store: { count: 1 }, native: {}, assertions: { reached: false }, input, held, effects: [], clock,
  }] });
  command('seek', 3, { step: 1 });
  tick();
  assert.equal(events.at(-1).kind, 'parked');
  assert.equal(paused, true);

  command('takeover', 4, { manual: true });
  assert.equal(events.at(-1).manual, true);
  assert.equal(events.at(-1).step, 1);
  controller.input('increment', true);
  tick();
  assert.equal(store.step, 1);
  command('capture-step', 5, { advance: { steps: 1 } });
  assert.equal(events.at(-1).kind, 'started-branch');
  tick();
  assert.equal(paused, true);
  const first = events.find(event => event.kind === 'frame').frame;
  assert.deepEqual(first.input, [{ action: 'increment', pressed: false, cause: 'takeover' }]);
  assert.equal(first.store.count, 1);
  command('capture-step', 6, { advance: { steps: 1, input } });
  tick();
  assert.equal(store.value.count, 2);
  assert.deepEqual(events.filter(event => event.kind === 'started-branch').map(event => event.step), [1]);
  command('end-recording', 7);
  assert.equal(events.at(-1).step, 3);
});
