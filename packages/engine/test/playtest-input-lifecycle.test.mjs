import test from 'node:test';
import assert from 'node:assert/strict';
import { createPhysicalInputSource } from '../dist/browser/dedicated/worker-input-samples.js';
import { PlaytestSession } from '../dist/playtest/session.js';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';
import { ControlledPlaytestStore, PlaytestController, PLAYTEST_CHANNEL, validPlaytestFrame } from '../dist/playtest/game.js';

const map = { keys: { Space: 'hold', KeyA: 'hold', ArrowRight: 'jump', 'Gamepad0.Button0': 'hold' }, canvasPointers: true };
const contract = {
  version: 1,
  stateVersion: 'hold',
  tickRate: 60,
  inputFrames: true,
  pointers: true,
  checkpointVersion: 1,
  checkpointTakeover: true,
  actions: ['hold', 'jump'],
  assertions: { ok: 'target' },
};
const clock = { physicsFrame: 1, iteration: 1, rendersBeforeStep: 0 };
const frame = {
  step: 1,
  kind: 'tick',
  simulationStep: 1,
  inputTimeMs: 1000,
  clock,
  store: { count: 0 },
  native: {},
  input: [],
  held: [],
  pointers: [],
  effects: [],
  assertions: { ok: true },
  checkpoint: { timers: [], pending: [], heldOrder: [] },
};
function project(origin = frame, manual = false, commitBarrier = false) {
  const store = new ControlledPlaytestStore('hold', { count: 0 }),
    messages = [],
    trace = [];
  const game = new PlaytestController({
    store,
    staged: {},
    contract,
    inputMap: map,
    pause() {},
    applyInput() {},
    publish(e) {
      messages.push(e);
      return true;
    },
    observe: () => ({ native: {}, assertions: { ok: true } }),
    advance(step, input, held, delta, time, evidence) {
      const completed = (evidence?.samples ?? []).filter((s) => s.phase === 'up' && s.sampleMs - s.downMs >= 500);
      if (completed.length)
        store.update((draft) => {
          draft.count += completed.length;
        });
      trace.push({ step, input, held: [...held], time, evidence });
    },
    restore: { validate: () => true, rebuild() {}, present() {} },
  });
  let iteration = 1;
  const command = (command, fields = {}) => {
    game.command({ channel: PLAYTEST_CHANNEL, command, request: messages.length + 1, ...fields });
    assert.equal(messages.at(-1).kind, 'ack', JSON.stringify(messages.at(-1)));
    return messages.at(-1);
  };
  game.ready();
  game.postStep(clock);
  if (origin) command('restore-checkpoint', { frame: origin, steps: origin.step });
  const ack = command(origin ? 'takeover' : 'record', { manual, commitBarrier });
  assert.deepEqual(ack.inputMap, manual ? undefined : map);
  return {
    game,
    trace,
    command,
    messages,
    deliver(batch) {
      return game.command({ channel: PLAYTEST_CHANNEL + '/physical', batch });
    },
    tick() {
      game.postStep(clock);
      game.advance(1 / 60);
      game.postStep({ ...clock, physicsFrame: ++iteration, iteration });
      return messages.findLast((m) => m.kind === 'frame')?.frame;
    },
  };
}
function setup(t, origin = frame, readMouseRect) {
  let current = project(origin),
    now = 8,
    generation = 1;
  t.mock.method(Date, 'now', () => now);
  const batches = [];
  const source = createPhysicalInputSource(
    (batch) => {
      batches.push(batch);
      assert(current.deliver(batch));
    },
    () => now,
    'source-a',
    readMouseRect
  );
  source.begin(1);
  source.activate(1, 1, map);
  return {
    source,
    batches,
    get current() {
      return current;
    },
    at(ms) {
      now = ms;
    },
    key(type, code = 'Space', repeat = false) {
      source.event(type, { code, repeat }, true);
    },
    touch(type, pointerId = 8, x = 0.5) {
      source.event(type, { pointerId, pointerType: 'touch', normalizedX: x, normalizedY: 0.2 }, true);
    },
    restore(snapshot, beforeAck = () => {}) {
      source.retire();
      current = project(snapshot);
      source.begin(++generation);
      beforeAck();
      source.activate(generation, generation, map);
    },
  };
}

for (const [release, count] of [
  [508, 0],
  [509, 1],
  [510, 2],
  [511, 2],
]) {
  test('same touch and key survive two handoffs, release at ' + release + ' ms', (t) => {
    const h = setup(t);
    h.key('keydown', 'ArrowRight');
    h.key('keyup', 'ArrowRight');
    h.at(9);
    h.touch('pointerdown');
    h.at(10);
    h.key('keydown');
    let snapshot = h.current.tick();
    assert.equal(snapshot.inputTimeMs, 1002);
    for (const at of [50, 300]) {
      h.at(at);
      h.restore(snapshot);
      snapshot = h.current.tick();
      assert.deepEqual(snapshot.input, []);
      assert.deepEqual(snapshot.held, ['hold']);
      assert.equal(snapshot.pointers.length, 1);
      assert.equal(snapshot.inputTimeMs, at + 992);
      assert.deepEqual(
        snapshot.inputEvidence.held.map((s) => [s.downMs, s.offsetMs]),
        [
          [9, 992],
          [10, 992],
        ]
      );
    }
    h.at(release);
    h.touch('pointerup');
    h.key('keyup');
    snapshot = h.current.tick();
    assert.equal(snapshot.store.count, count);
    assert.equal(snapshot.inputTimeMs, release + 992);
    assert.deepEqual(snapshot.inputEvidence.held, []);
    assert.deepEqual(snapshot.held, []);
    assert.deepEqual(snapshot.pointers, []);
    h.key('keyup');
    h.touch('pointerup');
    assert.equal(h.current.tick().store.count, count);
  });
}

test('handoff release wins, repeat cannot create a new press, and a post-boundary tap is admitted once', (t) => {
  const h = setup(t);
  h.key('keydown');
  const first = h.current.tick();
  h.at(22);
  h.restore(first, () => {
    h.key('keyup');
    h.key('keydown', 'Space', true);
  });
  assert.equal(h.current.tick(), undefined);
  assert.equal(h.current.deliver(h.batches[0]), false);
  h.at(36);
  h.restore(first, () => {
    h.key('keydown');
    h.key('keyup');
  });
  const next = h.current.tick();
  assert.deepEqual(next.input, [
    { action: 'hold', pressed: false, cause: 'takeover' },
    { action: 'hold', pressed: true },
    { action: 'hold', pressed: false },
  ]);
  assert.notEqual(next.inputEvidence.samples[0].pressId, first.inputEvidence.held[0].pressId);
  assert.equal(h.current.deliver(h.batches.at(-1)), false);
});

test('cancel affects one contact, losing keyboard focus preserves touch and gamepad, failed poll cannot resurrect a press', (t) => {
  const h = setup(t, null);
  const pad = (pressed) => h.source.gamepads([{ index: 0, connected: true, id: 'test', buttons: [{ pressed }] }]);
  h.key('keydown');
  h.touch('pointerdown', 2);
  h.touch('pointerdown', 3);
  pad(true);
  const first = h.current.tick();
  assert.equal(first.input.length, 1);
  h.touch('pointercancel', 2);
  h.source.blurKeyboard();
  h.key('keyup');
  const second = h.current.tick();
  assert.equal(second.pointers.length, 1);
  assert.deepEqual(second.held, ['hold']);
  assert.deepEqual(
    second.inputEvidence.samples.map((s) => [s.device, s.phase]),
    [
      ['touch', 'cancel'],
      ['keyboard', 'cancel'],
    ]
  );
  h.source.gamepads([]);
  pad(true);
  const third = h.current.tick();
  assert.deepEqual(third.input, [{ action: 'hold', pressed: false, cause: 'focus-lost' }]);
  pad(false);
  pad(true);
  const fourth = h.current.tick();
  assert.deepEqual(fourth.input, [{ action: 'hold', pressed: true }]);
  h.source.reset();
  assert.deepEqual(h.current.tick().pointers, []);
});

test('a paused takeover drops restored holds and waits for new input', (t) => {
  const h = setup(t);
  h.key('keydown');
  const first = h.current.tick();
  h.restore(first);
  h.current.command('pause-capture');
  h.current.command('resume-capture');
  assert.equal(h.current.tick(), undefined);
  h.key('keyup');
  h.key('keydown', 'ArrowRight');
  assert.deepEqual(h.current.tick().input, [
    { action: 'hold', pressed: false, cause: 'takeover' },
    { action: 'jump', pressed: true },
  ]);
});

test('fresh sampling anchors either side of the restored clock and legacy frames keep working', (t) => {
  const h = setup(t);
  assert(validPlaytestFrame(frame, contract, 1));
  for (const start of [32, 2040]) {
    h.at(start);
    h.restore(frame);
    h.key('keydown');
    const first = h.current.tick();
    assert.equal(first.inputTimeMs, 1000);
    assert.equal(first.inputEvidence.samples[0].offsetMs, 1000 - start);
    h.at(start + 16);
    h.key('keyup');
    assert.equal(h.current.tick().inputTimeMs, 1016);
    const invalid = structuredClone(first);
    invalid.inputEvidence.held[0].action = 'jump';
    assert.equal(validPlaytestFrame(invalid, contract, 2), false);
  }
});

test('physical delivery revalidates the active owner at dequeue and rejects editor injection', () => {
  const owner = {},
    acknowledgements = [];
  let identity = owner,
    queued;
  const runtime = createWorkerPlaytest('capture', {
    status: () => ({ identity, ready: true }),
    startupComplete: () => true,
    post: (m) => {
      acknowledgements.push(m);
      return true;
    },
  });
  const request = { channel: PLAYTEST_CHANNEL, command: 'record', request: 1 };
  assert(runtime.command(request, () => true));
  assert(runtime.event({ ...request, kind: 'ack', inputMap: map }, undefined, owner));
  const batch = { captureId: 1 };
  const deliver = (target, packet, admit) => {
    assert.equal(target, owner);
    queued = { packet, admit };
    return true;
  };
  assert.equal(runtime.physicalInput(2, batch, deliver), false);
  assert(runtime.physicalInput(1, batch, deliver));
  assert(queued.admit());
  assert.equal(runtime.command(queued.packet, deliver), false);
  identity = {};
  assert.equal(queued.admit(), false);
});

test('manual advance respects explicit input clocks and holds previous time when absent', () => {
  const p = project(frame, true);
  for (const [request, inputTimeMs] of [
    [44, undefined],
    [45, 1070],
    [46, undefined],
  ]) {
    assert(
      p.game.command({
        channel: PLAYTEST_CHANNEL,
        command: 'capture-step',
        request,
        advance: { steps: 1, ...(inputTimeMs !== undefined && { inputTimeMs }) },
      })
    );
    p.tick();
  }
  assert.deepEqual(
    p.trace.map((s) => s.time),
    [1000, 1070, 1070]
  );
  assert(p.trace.every((s) => s.evidence === undefined));
});

test('scripted release overrides a physical press without generating a second release', (t) => {
  const h = setup(t);
  h.key('keydown');
  h.current.tick();
  h.current.command('pause-capture');
  h.current.command('capture-input-frame', {
    advance: { steps: 1, inputOnly: true, input: [{ action: 'hold', pressed: false }] },
  });
  const scripted = h.current.messages.findLast((m) => m.kind === 'frame').frame;
  assert.equal(scripted.kind, 'input-only');
  assert.deepEqual(scripted.held, []);
  h.key('keyup');
  h.current.command('resume-capture');
  assert.deepEqual(h.current.tick().input, []);
});

test('source changes and browser pointer id reuse invalidate restored contacts', (t) => {
  const h = setup(t);
  h.touch('pointerdown', 9);
  const first = h.current.tick();
  h.at(23);
  h.restore(first, () => {
    h.touch('pointerup', 9);
    h.touch('pointerdown', 9, 0.8);
  });
  const next = h.current.tick();
  assert.deepEqual(
    next.effects.map((e) => e.value.phase),
    ['cancel', 'down']
  );
  assert.notEqual(first.inputEvidence.held[0].pressId, next.inputEvidence.held[0].pressId);
  const foreign = structuredClone(next);
  foreign.inputEvidence.source = 'different-host';
  h.restore(foreign);
  assert.equal(h.current.tick(), undefined);
  h.key('keydown');
  assert.deepEqual(
    h.current.tick().effects.map((e) => e.value.phase),
    ['cancel']
  );
});

test('mouse release outside the canvas and keyboard focus changes have independent lifetimes', (t) => {
  const h = setup(t);
  const mouse = (type, x) => h.source.event(type, { button: 0, normalizedX: x, normalizedY: 0.3 }, true);
  mouse('mousedown', 0.1);
  h.key('keydown');
  h.source.blurKeyboard();
  h.current.game.releaseInput('native-focus');
  const first = h.current.tick();
  assert.equal(first.pointers.length, 1);
  assert.deepEqual(first.held, []);
  mouse('mousemove', 1.2);
  mouse('mouseup', 1.5);
  const last = h.current.tick();
  assert.deepEqual(
    last.effects.map((e) => [e.value.phase, e.value.x]),
    [
      ['move', 1],
      ['up', 1],
    ]
  );
});

test('two movements while waiting for the Worker remain ordered after a retained touch', (t) => {
  const h = setup(t);
  h.touch('pointerdown');
  const first = h.current.tick();
  h.restore(first, () => {
    h.at(19);
    h.touch('pointermove', 8, 0.3);
    h.at(22);
    h.touch('pointermove', 8, 0.8);
  });
  const next = h.current.tick();
  assert.deepEqual(
    next.effects.map((effect) => effect.value.x),
    [0.3, 0.8]
  );
  assert.deepEqual(
    next.inputEvidence.samples.map((s) => s.sampleMs),
    [19, 22]
  );
});

test('handoff reports a full buffer instead of silently discarding a partial gesture', () => {
  const source = createPhysicalInputSource(
    () => assert.fail('partial handoff'),
    () => 20,
    'demo'
  );
  source.begin(1);
  for (let i = 0; i < 26; i++) for (const kind of ['keydown', 'keyup']) source.event(kind, { code: 'Space' }, true);
  assert.equal(source.activate(1, 1, map), false);
});

for (const change of ['roundtrip', 'sampled', 'shift', 'full', 'repressed']) {
  test('mouse handoff uses the observed canvas mapping and the original press only: ' + change, t => {
    const rect = { left: 0, top: 0, width: 400, height: 200 };
    const h = setup(t, frame, () => ({ ...rect }));
    const mouse = (type, x = 240) => h.source.event(type, { button: 0, normalizedX: x / rect.width, normalizedY: .5 }, true);
    mouse('mousedown');
    h.key('keydown');
    const first = h.current.tick();
    const old = first.inputEvidence.held.find(s => s.device === 'mouse');
    h.restore(first, () => {
      rect.width = 800;
      if (change === 'sampled' || change === 'full') {
        for (let i = 0; i < (change === 'full' ? 48 : 1); i++) mouse('mousemove');
      }
      if (change === 'repressed') { mouse('mouseup'); mouse('mousedown'); }
      rect.width = 400;
      if (change === 'shift') rect.left = 40;
    });
    const next = h.current.tick();
    assert.deepEqual(next.held, ['hold']);
    const retained = next.inputEvidence.held.find(s => s.device === 'mouse');
    const phases = next.effects.map(e => e.value.phase);
    if (change === 'roundtrip') {
      assert.equal(retained.pressId, old.pressId);
      assert.deepEqual(phases, []);
    } else if (change === 'repressed') {
      assert.notEqual(retained.pressId, old.pressId);
      assert.deepEqual(phases, ['cancel', 'down']);
    } else {
      assert.equal(retained, undefined);
      assert.deepEqual(phases, ['cancel']);
    }
    if (change === 'full') assert.equal(h.batches.at(-1).samples.length, 48);
    mouse('mouseup');
    assert.deepEqual(h.current.tick().effects.map(e => e.value.phase), retained ? ['up'] : []);
  });
}

test('a rejected handoff leaves a resized live drag intact', t => {
  let width = 400;
  const h = setup(t, frame, () => ({left: 0, top: 0, width, height: 200}));
  const mouse = type => h.source.event(type, {button: 0, normalizedX: 240 / width, normalizedY: .5}, true);
  mouse('mousedown');
  width = 800;
  h.source.begin(5);
  mouse('mousemove');
  h.source.reject(5);
  mouse('mouseup');
  assert.deepEqual(h.current.tick().effects.map(e => e.value.phase), ['down', 'move', 'up']);
});

for (const paused of [false, true]) test('a release during the first write preserves the prior pause on stop, paused=' + paused, async t => {
  const p = project(null, false, true);
  let receive;
  const session = new PlaytestSession({
    subscribe(fn) { receive = fn; return () => {}; },
    command(request) {
      p.game.command(request);
      receive({ type: 'project', runId: 'run', data: { ...p.messages.at(-1), captureId: 1 } });
      return true;
    },
  }, 'run');
  t.after(() => session.close());
  p.game.input('hold', true);
  p.tick();
  assert.equal(p.messages.at(-1).commitBarrier, true);
  if (paused) p.command('pause-capture');
  p.game.input('hold', false);
  const recording = {
    receivedThrough: 1,
    async waitForCommit(step) { await session.confirmCapture(1, step); return true; },
  };
  await assert.rejects(session.endCapture(1, recording, true), /capture-input-pending/);
  assert.equal(p.command('capture-state').captureStatus, paused ? 'paused' : 'recording');
  if (paused) p.command('resume-capture');
  const next = p.tick();
  assert.deepEqual(next.held, []);
  recording.receivedThrough = next.step;
  assert.equal((await session.endCapture(1, recording, true)).step, 2);
});
