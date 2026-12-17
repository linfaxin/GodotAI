import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { checkpointHistorySatisfies, ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController } from '../dist/playtest/game.js';
import { contract, frame, header } from './fixtures/portable-record.mjs';

test('time seeks include the last write at an exact fixed tick, including restored history', () => {
  const make = () => new ControlledPlaytestStore('seek', { step: 0, collected: false });
  const live = make(), restored = make();
  for (let step = 1; step <= 120; step++) {
    live.begin(step);
    live.update(draft => { draft.step = step; });
    if (step === 60) live.update(draft => { draft.collected = true; });
    live.finish();
  }
  restored.storeHistory.restoreFromDump(live.storeHistory.dump());
  for (const store of [live, restored]) {
    for (const [ms, step] of [[250, 15], [500, 30], [999.999, 59], [1000, 60], [2000, 120]]) {
      store.storeHistory.onSeek(ms);
      assert.deepEqual(store.value, { step, collected: step >= 60 });
      assert.equal(store.storeHistory.getTickedTimeMs(), ms);
    }
    // Both stores advance from 1000 ms, independently of their simulation step.
    store.storeHistory.onSeek(1000);
    for (let i = 0; i < 60; i++) {
      store.begin(store.step + 1);
      store.update(draft => { draft.step++; });
      store.finish();
    }
    store.storeHistory.onSeek(2000);
    assert.deepEqual(store.value, { step: 120, collected: true });
  }
});

test('live Store advances from the local history clock after seek and dump restore', () => {
  const preview = () => {
    const store = new ControlledPlaytestStore('local', { count: 0 });
    const game = new PlaytestController({
      store, staged: {}, pause() {}, publish: () => true,
      contract: { version: 1, stateVersion: 'local', tickRate: 60, actions: ['go'], assertions: { ok: 'target' } },
      advance() { store.update(draft => { draft.count++; }); },
      observe: () => ({ native: {}, assertions: { ok: true } }),
    });
    game.ready();
    game.input('go', true);
    return { store, history: store.storeHistory, tick: () => game.advance(1 / 60) };
  };
  const live = preview(), restored = preview();
  for (let i = 0; i < 120; i++) live.tick();
  const dump = live.history.dump();
  restored.history.restoreFromDump(dump);
  live.history.onSeek(500);
  assert.equal(live.store.value.count, 30);
  for (const run of [live, restored]) {
    const before = run.history.getTickedTimeMs();
    run.tick();
    const time = before + 1000 / 60;
    assert.equal(run.history.getTickedTimeMs(), time);
    assert.equal(run.history.getFrameInfoAt(run.history.getCurrentFrameIndex()).tickedTimeMs, time);
  }
  assert.equal(restored.store.hasRequiredHistory({ durationMs: 1000 }), true);
});

test('a fixed history window expressed in ticks keeps the same baseline as milliseconds', t => {
  for (const [duration, undo] of [[500, 30], [30 * (1000 / 60), 30], [500.01, 31]]) {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    const initial = { count: 0 };
    const archive = PlaytestArchive.create(adaptPlaytestDatabase(db), {
      ...header, contract: { ...contract, historyRequirement: 'full' }, initial: { ...header.initial, store: initial },
      storeHistoryDurationMs: duration,
    });
    const make = () => new ControlledPlaytestStore(contract.stateVersion, initial, undefined, { maxHistoryDuration: duration });
    const live = make(), restored = make(), rows = [];
    for (let n = 1; n <= 31; n++) {
      live.begin(n);
      live.commit({ count: n });
      live.finish(true);
      rows.push({ ...frame(n, live.value), storeCommits: live.frameStoreCommits(live.value) });
    }
    archive.append('original', rows);
    const history = archive.checkpointStoreHistory('original', 31);
    restored.restoreCheckpoint(31, live.value, frame(31).checkpoint, {}, undefined, undefined, history);
    assert.equal(JSON.parse(history).currentFrameIndex, undo);
    for (const store of [live, restored]) {
      assert.equal(store.storeHistory.getCurrentFrameIndex(), undo);
      assert.equal(store.hasRequiredHistory('full'), undo === 31);
    }
    assert.equal(checkpointHistorySatisfies('full', history, 31, duration, 31), undo === 31);
  }
});

test('fixed history uses the last commit of the boundary tick on install and on continuation', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const initial = { count: 0 }, requirement = { commits: 2 };
  // Omit the archive retention hint. The runtime must still trim the installed window.
  const archive = PlaytestArchive.create(adaptPlaytestDatabase(db), {
    ...header, contract: { ...contract, historyRequirement: requirement }, initial: { ...header.initial, store: initial },
  });
  const make = () => new ControlledPlaytestStore(contract.stateVersion, initial);
  const live = make(), direct = make(), resumed = make(), rows = [];
  const advance = (store, n) => {
    store.begin(n);
    if (n === 15) for (const count of [1, 2, 3]) store.update(d => { d.count = count; });
    if (n >= 614) store.commit({ count: n });
    store.finish(true);
  };
  for (let n = 1; n <= 615; n++) {
    advance(live, n);
    rows.push({ ...frame(n, live.value), storeCommits: live.frameStoreCommits(live.value) });
    if (n % 32 === 0 || n >= 614) archive.append('original', rows.splice(0));
    if (n === 614) resumed.restoreCheckpoint(n, live.value, frame(n).checkpoint, {}, undefined, undefined,
      archive.checkpointStoreHistory('original', n));
  }
  advance(resumed, 615);
  const history = archive.checkpointStoreHistory('original', 615);
  direct.restoreCheckpoint(615, live.value, frame(615).checkpoint, {}, undefined, undefined, history);
  for (const store of [live, resumed, direct]) {
    assert.deepEqual(store.storeHistory.dump().frames.map(x => x.state.count), [3, 614, 615]);
    for (const req of [requirement, { commits: 3 }, { durationMs: 10_000 }, 'full']) {
      const expected = req === requirement || req.durationMs === 10_000;
      assert.equal(store.hasRequiredHistory(req), expected);
      assert.equal(checkpointHistorySatisfies(req, history, 615, 10_000, 615), expected);
    }
  }
});

test('a caught nested write with no final journal entry anchors the next undo at the settled value', () => {
  const store = new ControlledPlaytestStore('history', { count: 0 });
  store.begin(1);
  assert.throws(() => store.commitChangeCompat('outer', d => {
    d.count = 10;
    store.update(() => { throw Error('nested'); });
  }), /nested/);
  store.finish();
  assert.equal(store.frameStoreCommits(store.value), undefined);
  assert.equal(store.hasRequiredHistory({ commits: 1 }), false);
  store.begin(2);
  store.commit({ count: 11 });
  store.finish();
  assert.equal(store.hasRequiredHistory({ commits: 1 }), true);
  assert.equal(store.hasRequiredHistory('full'), false);
  store.storeHistory.travelToIndex(store.storeHistory.getCurrentFrameIndex() - 1);
  assert.equal(store.value.count, 10);
});

test('a replayed native effect without a checkpoint is valid only while the parked queue is unchanged', () => {
  for (const late of [false, true]) {
    const store = new ControlledPlaytestStore('native', { count: 0 });
    const project = { version: 1, stateVersion: 'native', actions: ['go'], assertions: { ok: 'target' },
      tickRate: 60, historyRequirement: { commits: 3 } };
    const events = [];
    const game = new PlaytestController({
      store, contract: project, staged: {}, pause() {},
      advance() { store.commit({ count: 1 }); store.enqueue('score', 9, 'native'); },
      observe: () => ({ native: {}, assertions: { ok: true } }),
      publish(e) { events.push(e); return true; },
    });
    const send = (command, args) => {
      game.command({ channel: PLAYTEST_CHANNEL, command, request: events.length + 1, ...args });
      return events.at(-1);
    };
    game.ready();
    game.postStep(clock(0));
    send('prepare', { contract: project, initial: events[0].initial, steps: 1 });
    send('source', { frames: [{ step: 1, store: { count: 1 }, native: {}, assertions: { ok: true },
      input: [], held: [], effects: [], clock: clock(1) }] });
    send('seek', { step: 1 });
    game.advance(1 / 60);
    game.postStep(clock(1));
    assert.equal(events.at(-1).kind, 'parked');
    // The full initial prefix qualifies, but there is only one actual undo.
    assert.equal(store.storeHistory.getCurrentFrameIndex(), 1);
    if (late) store.enqueue('changed', 1);
    assert.equal(send('verify-parked-fork', { step: 1 }).reason, 'fork-unavailable');
    const receipt = send('takeover');
    if (late) assert.equal(receipt.reason, 'takeover-state-changed');
    else assert.equal(receipt.kind, 'ack');
    assert.equal(store.pendingEffectCount, late ? 2 : 1);
  }
});

const deltas = [10, 10, 0, 0, 0, 30, 10, 8];
const clock = n => ({ iteration: n, physicsFrame: n, rendersBeforeStep: 0 });
function run(project, gap, kind, undo = false) {
  const store = new ControlledPlaytestStore(project.stateVersion, { count: 0 }, undefined, { maxHistoryDuration: 40 });
  const events = [];
  const game = new PlaytestController({
    store, contract: project, staged: {}, pause() {}, setPhysicsTimeScale() {},
    restore: { validate: () => true, rebuild: () => true, present() {} },
    observe: () => ({ native: {}, assertions: { reached: true } }),
    publish(e) { events.push(e); return true; },
    advance(n) {
      if (n <= 2) store.commit({ count: n }, 'checkpoint');
      if (n === 5) store.commit({ count: 6 });
      if (undo && n === 4) {
        const history = store.storeHistory;
        store.commit(history.getFrameInfoAt(history.getCurrentFrameIndex() - project.historyRequirement.commits).state);
      }
    },
    applyInput(_step, _input, _held, time) {
      if (time !== gap) return store.commit({ count: time }, 'checkpoint');
      if (kind === 'overflow') {
        for (let i = 1; i <= 64; i++) store.update(d => { d.count = 20 + i; });
        store.update(d => { d.count = time; });
      } else if (kind === 'caught') {
        assert.throws(() => store.commitChangeCompat('outer', d => {
          d.count = 81;
          store.update(() => { throw Error('nested'); });
        }), /nested/);
        store.commitChange('checkpoint', d => { d.count = time; });
      } else {
        store.update(d => { d.pad = 'x'.repeat(33_000); });
        store.update(d => { delete d.pad; d.count = time; });
      }
    },
  });
  game.ready();
  game.postStep(clock(0));
  function send(command, fields) {
    game.command({ channel: PLAYTEST_CHANNEL, request: events.length + 1, command, ...fields });
    return events.at(-1);
  }
  function tick(i) {
    const delta = deltas[i - 1];
    if (delta) {
      game.advance(delta / 1000);
      game.postStep(clock(i), 60, 1, delta / (1000 / 60));
    }
  }
  function capture(i) {
    const deltaMs = deltas[i - 1];
    send('capture-step', { advance: { steps: 1, inputTimeMs: i, ...(deltaMs ? { deltaMs } : { inputOnly: true }) } });
    tick(i);
    assert.equal(events.at(-1).kind, 'ack');
  }
  return { store, events, send, tick, capture };
}

for (const kind of ['overflow', 'caught', 'transport']) {
  test('history across same-time inputs, empty ticks and head pruning: ' + kind, t => {
    t.mock.method(Date, 'now', () => 1_740_000_000_000);
    const project = { ...contract, checkpointTakeover: true, inputFrames: true, variableDelta: true,
      historyRequirement: { commits: kind === 'transport' ? 4 : 2 } };
    const views = [];
    for (const gap of [3, 4]) {
      const original = run(project, gap, kind);
      original.send('record', { manual: true });
      for (let i = 1; i <= deltas.length; i++) original.capture(i);
      const db = new DatabaseSync(':memory:');
      t.after(() => db.close());
      const archive = PlaytestArchive.create(adaptPlaytestDatabase(db), {
        ...header, contract: project, initial: original.events[0].initial, storeHistoryDurationMs: 40,
      });
      const rows = original.events.filter(e => e.kind === 'frame').map(e => e.frame);
      assert.equal(rows[gap - 1].storeCommits, undefined);
      archive.append('original', rows);
      for (const end of [6, 7, 8]) {
        const { frameId } = archive.frameTarget('original', end);
        const history = archive.checkpointStoreHistory('original', end, frameId);
        const direct = run(project, gap, kind, end === 6);
        const installed = direct.send('restore-checkpoint', { frame: rows[end - 1], steps: end, history, expectedFrameId: frameId });
        const replay = run(project, gap, kind, end === 6);
        replay.send('prepare', { contract: project, initial: replay.events[0].initial, steps: end });
        replay.send('source', { frames: archive.frames('original', 1, end).map(({ storeCommits, ...row }) => row) });
        replay.send('seek', { step: end });
        for (let i = 1; i <= end; i++) replay.tick(i);
        assert.equal(replay.events.at(-1).kind, 'parked');
        if (end === 6) views.push(replay.store.storeHistory.dumpRange(0));
        const canInstall = end === 6 && gap === 3 && kind !== 'transport';
        assert.equal(installed.kind === 'ack', canInstall);
        if (canInstall) {
          assert.equal(direct.send('takeover', { manual: true }).kind, 'ack');
          direct.capture(7);
          assert.equal(direct.store.value.count, 3);
        } else assert.equal(installed.reason, 'checkpoint-history-insufficient');
        if (kind !== 'transport') for (const req of [{ commits: 1 }, { durationMs: 30 }, { durationMs: 40 }, 'full'])
          assert.equal(replay.store.hasRequiredHistory(req), checkpointHistorySatisfies(req, history, end, 40));
        const expected = canInstall || end === 6 && kind === 'transport';
        assert.equal(replay.send('verify-parked-fork', { step: end }).kind === 'ack', expected);
        const ack = replay.send('takeover', { manual: true });
        if (!expected) assert.equal(ack.reason, 'checkpoint-history-insufficient');
        else {
          assert.equal(ack.kind, 'ack');
          replay.capture(7);
          assert.equal(replay.store.value.count, kind === 'transport' ? 2 : 3);
        }
      }
    }
    if (kind !== 'transport') assert.deepEqual(views[0], views[1]);
  });
}
