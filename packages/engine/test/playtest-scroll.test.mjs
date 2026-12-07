import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController } from '../dist/playtest/game.js';
import { bindPlaytestScroll } from '../dist/playtest/scroll.js';

const clock = step => ({ physicsFrame: step, iteration: step, rendersBeforeStep: 0 });
const zero = { x: 0, y: 0 };

function fixture() {
  const store = new ControlledPlaytestStore('scroll-v1', { active: 'a', revision: 0, a: zero, b: zero });
  let offset = zero, listener, paused, receipt, projections = 0;
  const scrollTo = sample => { offset = { ...sample }; listener?.(); };
  const messages = [];
  const contract = { version: 1, stateVersion: store.stateVersion, tickRate: 60, checkpointVersion: 1,
    actions: ['switch'], assertions: { scrolled: 'target' } };
  const playtest = new PlaytestController({
    store, contract,
    staged: { apply: state => scroll.present(state) },
    pause: value => { paused = value; },
    observe: state => ({ native: { offset }, assertions: { scrolled: state[state.active].y > 0 } }),
    advance: (_step, input) => {
      for (const edge of input) {
        if (!edge.pressed) continue;
        store.update(state => {
          state.revision++;
          state.active = state.active === 'a' ? 'b' : 'a';
        });
      }
      receipt = scroll.advance();
    },
    publish: message => { messages.push(message); return true; },
    restore: { validate: () => true, present: state => scroll.present(state) },
  });
  const scroll = bindPlaytestScroll({
    store, playtest, effect: 'scroll',
    select: state => state[state.active],
    bindingKey: state => state.active + ':' + state.revision,
    viewport: {
      read: () => offset,
      write: sample => { projections++; scrollTo(sample); },
      subscribe: callback => { listener = callback; return () => { listener = undefined; }; },
    },
  });
  scroll.present(store.value);
  playtest.ready();
  playtest.postStep(clock(0));
  return {
    store, contract, playtest, scroll, scrollTo, messages,
    offset: () => offset, paused: () => paused, receipt: () => receipt, projections: () => projections,
    send: (command, fields) => playtest.command({ channel: PLAYTEST_CHANNEL, command, ...fields }),
    step(step) {
      playtest.postStep(clock(step - 1));
      assert.equal(paused, false);
      playtest.advance(1 / 60);
      playtest.postStep(clock(step));
      return messages.findLast(message => message.kind === 'frame' && message.frame.step === step)?.frame;
    },
  };
}

test('native scroll wakes recording, coalesces the latest offset and rejects input for a replaced binding', () => {
  const live = fixture();
  live.send('record');
  live.scrollTo({ x: 10, y: 25 });
  live.scrollTo({ x: 10, y: 40 });
  const first = live.step(1);
  assert.deepEqual(first.input, []);
  assert.deepEqual(first.store.a, { x: 10, y: 40 });
  assert.deepEqual(first.effects, [{ kind: 'external', name: 'scroll', value: { binding: 'a:0', x: 10, y: 40 } }]);
  assert.equal(live.receipt().status, 'confirmed');

  live.scrollTo({ x: 0, y: 80 });
  live.playtest.input('switch', true);
  live.playtest.input('switch', false);
  const switched = live.step(2);
  assert.equal(switched.store.active, 'b');
  assert.deepEqual(switched.store.a, first.store.a);
  assert.deepEqual(switched.store.b, zero);
  assert.deepEqual(switched.native.offset, zero);
  assert.equal(switched.effects[0].value.binding, 'a:0');
  assert.equal(live.receipt(), undefined);

  live.scrollTo({ x: 0, y: 31 });
  const secondPane = live.step(3);
  assert.deepEqual(secondPane.store.b, { x: 0, y: 31 });
  assert.equal(secondPane.effects[0].value.binding, 'b:1');
  assert.deepEqual(live.step(4).effects, []);
});

test('read-only scroll stays on the historical offset and restored scroll starts a branch', () => {
  const live = fixture();
  live.send('record');
  live.scrollTo({ x: 0, y: 58 });
  const frame = live.step(1);

  const viewer = fixture();
  viewer.send('view-frame', { step: 1, store: frame.store, native: frame.native });
  viewer.scrollTo({ x: 0, y: 91 });
  assert.deepEqual(viewer.offset(), frame.native.offset);
  assert.equal(viewer.store.step, 0);
  assert.deepEqual(viewer.store.reader.getSnapshot(), frame.store);
  assert.equal(viewer.paused(), true);

  const restored = fixture();
  restored.send('restore-checkpoint', { frame, steps: 1 });
  assert.deepEqual(restored.messages.at(-1), { channel: PLAYTEST_CHANNEL, kind: 'ack',
    command: 'restore-checkpoint', request: null, step: 1, afterDraw: true });
  assert.deepEqual(restored.offset(), frame.native.offset);
  restored.scrollTo({ x: 0, y: 80 });
  assert.deepEqual(restored.offset(), frame.native.offset);
  restored.send('takeover');
  restored.scrollTo({ x: 0, y: 96 });
  const branch = restored.step(2);
  assert(restored.messages.some(message => message.kind === 'started-branch'));
  assert.deepEqual(branch.native.offset, { x: 0, y: 96 });
  assert.deepEqual(branch.effects.map(effect => effect.value.y), [96]);

  const replay = fixture();
  replay.send('prepare', { contract: live.contract, initial: live.messages[0].initial, steps: 2 });
  replay.send('source', { frames: [frame, branch] });
  replay.send('seek', { step: 2 });
  replay.step(1);
  replay.step(2);
  assert.equal(replay.messages.at(-1).kind, 'parked');
  assert.deepEqual(replay.messages.at(-1).frame.store, branch.store);
});

test('disposing a viewport drops a queued sample before it can start recording', () => {
  const live = fixture();
  live.send('record');
  live.scrollTo({ x: 0, y: 15 });
  live.scroll.dispose();
  live.playtest.postStep(clock(0));
  live.playtest.advance(1 / 60);
  live.playtest.postStep(clock(1));
  assert.equal(live.paused(), true);
  assert.equal(live.store.step, 0);
  assert.equal(live.messages.some(message => message.kind === 'frame'), false);
});

test('a rebinding projects even if the viewport already has the same coordinates', () => {
  const live = fixture();
  live.send('record');
  live.playtest.input('switch', true);
  const frame = live.step(1);
  assert.deepEqual(frame.native.offset, zero);
  assert.equal(frame.store.active, 'b');
  assert.equal(live.projections(), 2);
  assert.deepEqual(live.step(2).effects, []);
});
