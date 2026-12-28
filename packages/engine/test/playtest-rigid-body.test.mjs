import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController } from '../dist/playtest/game.js';
import { createPlaytestRigidBody2DWriteback } from '../dist/playtest/rigid-body.js';

const pose = (x, vx = 0) => ({ x, y: 0, angle: 0, vx, vy: 0, spin: 0, frozen: false });
const clock = step => ({ physicsFrame: step, iteration: step, rendersBeforeStep: 0 });

function fixture({ afterGather, replaceRoot = false, preview = false } = {}) {
  const store = new ControlledPlaytestStore('rigid-pair-v1', { left: pose(0), right: pose(10), count: 0 });
  const bodies = createPlaytestRigidBody2DWriteback(store);
  const frames = [];
  const messages = [];
  const native = { left: pose(0), right: pose(10) };
  const prepared = [];
  const receipts = [];
  let assertWritePhase;
  const controller = new PlaytestController({
    store,
    contract: { version: 1, stateVersion: store.stateVersion, tickRate: 60, actions: ['launch'], assertions: { hit: 'target' } },
    staged: {
      apply: state => prepared.push(state),
      writeback: () => {
        assertWritePhase?.();
        receipts.push(...bodies.writeback());
        afterGather?.();
      },
    },
    pause() {},
    advance: step => {
      if (replaceRoot) store.commit({ ...store.value, count: step });
      else store.update(draft => { draft.count = step; });
    },
    observe: state => ({ native, assertions: { hit: state.right.vx > 1 } }),
    publish: message => {
      messages.push(message);
      if (message.kind === 'frame') frames.push(message.frame);
      return true;
    },
  });
  controller.ready({ pause: !preview });
  if (!preview) {
    controller.postStep(clock(0));
    controller.command({ channel: PLAYTEST_CHANNEL, command: 'record' });
  }
  controller.input('launch', true);
  if (!preview) controller.postStep(clock(0));
  return { bodies, store, controller, native, prepared, receipts, frames, messages,
    assertWritePhase: callback => { assertWritePhase = callback; } };
}

test('post-solve scenes stop before a preview can advance without a qualified clock', () => {
  for (const invalid of [undefined, [30, 1, 1], [60, 2, 1], [60, 1, 0.5]]) {
    const run = fixture({ preview: true });
    if (invalid) run.controller.postStep(clock(0), ...invalid);
    run.controller.advance(1 / 60);
    assert.equal(run.store.step, 0);
    assert.equal(run.prepared.length, 0);
    assert.equal(run.receipts.length, 0);
    assert.equal(run.messages.at(-1).reason, 'unqualified-clock');
    assert.equal(run.messages.at(-1).through, 0);
  }
});

test('losing the settle hook preserves the last solved step and never publishes the pending pose', () => {
  for (const missing of [false, true]) {
    const run = fixture();
    run.controller.advance(1 / 60);
    run.controller.postStep(clock(1));
    const confirmed = run.store.value;
    run.controller.advance(1 / 60);
    if (missing) run.controller.advance(1 / 60);
    else run.controller.postStep(clock(2), 60, 2);
    assert.equal(run.store.value, confirmed);
    assert.equal(run.store.step, 1);
    assert.equal(run.frames.length, 1);
    assert.equal(run.messages.at(-1).through, 1);
    assert.equal(run.messages.at(-1).reason, missing ? 'controlled-step-unsettled' : 'unqualified-clock');
  }
});

test('a root replacement and two solved poses publish once, after observation', async () => {
  const run = fixture({ replaceRoot: true });
  const readBeforeWrite = [];
  run.bodies.bind('left', state => state.left, () => run.native.left);
  run.bodies.bind('right', state => state.right, () => {
    readBeforeWrite.push(run.store.read().left.x);
    return run.native.right;
  });
  run.assertWritePhase(() => {
    assert.throws(() => run.store.update(() => {}), /writable step/);
    assert.throws(() => run.store.schedule('later', 2), /Invalid controlled timer/);
    assert.equal(run.store.enqueue('feedback', 1, 'native'), false);
  });
  const published = [];
  run.store.reader.subscribe(() => published.push({
    step: run.store.step, store: run.store.reader.getSnapshot(), native: run.store.native,
  }));
  run.controller.advance(1 / 60);
  assert.equal(run.prepared[0].count, 1);
  assert.equal(run.prepared[0].left.x, 0);
  assert.deepEqual(published, []);
  run.native.left = pose(8, 3);
  run.native.right = pose(12, 7);
  run.controller.postStep(clock(1));
  assert.deepEqual(readBeforeWrite, [0]);
  assert.deepEqual(published, [{ step: 1, store: { count: 1, ...run.native }, native: run.native }]);
  assert.deepEqual(run.frames[0].store, published[0].store);
  assert.equal(run.frames[0].assertions.hit, true);
  assert.deepEqual(await Promise.all(run.receipts.map(receipt => receipt.settled)),
    [{ status: 'confirmed' }, { status: 'confirmed' }]);
});

test('replacing a binding during sampling drops its old pose, even when the old disposer runs', () => {
  const run = fixture();
  const dispose = run.bodies.bind('left', state => state.left, () => pose(99, 9));
  const read = () => pose(7, 2);
  run.bodies.bind('right', state => state.right, () => {
    if (run.store.step === 0) {
      run.bodies.bind('left', state => state.left, read);
      dispose();
    }
    return pose(12, 5);
  });
  run.controller.advance(1 / 60);
  run.controller.postStep(clock(1));
  assert.equal(run.store.value.left.x, 0);
  assert.equal(run.store.value.right.x, 12);
  run.controller.advance(1 / 60);
  run.controller.postStep(clock(2));
  assert.equal(run.store.value.left.x, 7);
});

test('a native failure discards prepared gameplay and every pending pose receipt', async () => {
  const run = fixture({ afterGather: () => { throw Error('native solve failed'); } });
  const before = run.store.value;
  const published = [];
  run.store.reader.subscribe(() => published.push(run.store.value));
  run.bodies.bind('left', state => state.left, () => pose(6, 10));
  run.bodies.bind('right', state => state.right, () => pose(14, 15));
  run.controller.advance(1 / 60);
  run.controller.postStep(clock(1));
  assert.equal(run.store.step, 0);
  assert.equal(run.store.value, before);
  assert.deepEqual(published, []);
  assert.deepEqual(run.frames, []);
  assert.equal(run.messages.at(-1).reason, 'controlled-observation-invalid');
  assert.equal(run.receipts.length, 2);
  for (const receipt of run.receipts) {
    const result = await receipt.settled;
    assert.equal(result.status, 'failed');
    assert.match(result.error.message, /native solve failed/);
  }
});

test('sleep is distinct from freeze and cannot silently go stale on a tracked pose', () => {
  const run = fixture();
  run.bodies.bind('left', state => state.left, () => run.native.left);
  for (const [step, sleeping] of [[1, true], [2, false]]) {
    run.native.left = { ...pose(step), sleeping };
    run.controller.advance(1 / 60);
    run.controller.postStep(clock(step));
    assert.deepEqual(run.frames.at(-1).store.left, run.native.left);
  }
  run.native.left = pose(3);
  run.controller.advance(1 / 60);
  run.controller.postStep(clock(3));
  assert.equal(run.store.step, 2);
  assert.equal(run.messages.at(-1).reason, 'controlled-observation-invalid');
});

test('malformed sleep data aborts gathering before either pose is staged', () => {
  const run = fixture();
  run.bodies.bind('left', state => state.left, () => pose(5));
  run.bodies.bind('right', state => state.right, () => ({ ...pose(8), sleeping: 1 }));
  run.controller.advance(1 / 60);
  run.controller.postStep(clock(1));
  assert.equal(run.receipts.length, 0);
  assert.equal(run.store.step, 0);
  assert.equal(run.messages.at(-1).reason, 'controlled-observation-invalid');
});
