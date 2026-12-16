import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { checkpointHistorySatisfies, ControlledPlaytestStore, PlaytestController } from '../dist/playtest/game.js';
import { PlaytestCheckpointRolledBack, PlaytestSession } from '../dist/playtest/session.js';
import { contract, frame, header } from './fixtures/portable-record.mjs';

const project = { ...contract, checkpointTakeover: true, checkpointInPlace: true, historyRequirement: { commits: 2 } };
const strict = { compareCommits: true };
const clock = n => ({ physicsFrame: n, iteration: n, rendersBeforeStep: 0 });
const write = (store, count, reason = 'write') => store.commitChange(reason, draft => { draft.count = count; });
const insufficient = /checkpoint-history-insufficient/;

// Use the real draw gate, including the two-phase replacement of a parked frame.
function driver(t, { game = project, retention = 10_000, advance = write, staged = true, initial = { count: 0 }, storageBinding } = {}) {
  const store = new ControlledPlaytestStore(game.stateVersion, initial, undefined, {
    maxHistoryDuration: retention, storageBinding, ...(game.storage && !storageBinding && { storage: {} }),
  });
  const events = [], commands = [], owner = {};
  let listener, serial = 0;
  const worker = createWorkerPlaytest('capture', {
    status: () => ({ identity: owner, ready: true }), startupComplete: () => true,
    post(data) {
      events.push(data);
      listener({ type: 'project', runId: 'strict', data });
      return true;
    },
  });
  const controller = new PlaytestController({
    contract: game, store, ...(staged && { staged: {} }), pause() {}, setPhysicsTimeScale() {},
    advance(n) { advance(store, n); },
    observe: () => ({ native: {}, assertions: { reached: true } }),
    restore: { validate: () => true, rebuild: () => true, present() {} },
    publish(data) {
      const sent = worker.event(data, '', owner);
      if (data.afterDraw) queueMicrotask(() => worker.rendered(++serial, serial, 1));
      return sent;
    },
  });
  const session = new PlaytestSession({
    subscribe(fn) { listener = fn; return () => {}; },
    command(packet) {
      commands.push(packet);
      return worker.command(packet, (_, message) => controller.command(message));
    },
  }, 'strict');
  t.after(() => session.close());
  controller.ready();
  controller.postStep(clock(0));
  const deltaMs = game.variableDelta ? 10 : 1000 / 60;
  function tick(n) {
    controller.advance(deltaMs / 1000);
    controller.postStep(clock(n), 60, 1, deltaMs / (1000 / 60));
  }
  async function capture(n) {
    const done = session.captureStep({ steps: 1, ...(game.variableDelta && { deltaMs }) });
    tick(n);
    assert.equal((await done).step, n);
    return events.findLast(e => e.kind === 'frame').frame;
  }
  return { session, store, events, commands, tick, capture };
}

function archiveOf(t, declaration, rows) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const archive = PlaytestArchive.create(adaptPlaytestDatabase(db), { ...header, ...declaration });
  for (let i = 0; i < rows.length; i += 32) archive.append('original', rows.slice(i, i + 32));
  archive.finish('original', 'complete');
  const read = async (first, last) => archive.checkedReplayFrames('original', first, last);
  const options = step => ({ ...strict, history: archive.checkpointStoreHistory('original', step) });
  return { archive, rows, read, options };
}

async function record(t, n, config = {}) {
  const { session, events, capture } = driver(t, config);
  assert.equal((await session.send('record', { manual: true, ...strict })).compareCommits, true);
  const rows = [];
  for (let step = 1; step <= n; step++) rows.push(await capture(step));
  const { contract, initial } = events[0];
  return archiveOf(t, { contract, initial, storeHistoryDurationMs: config.retention ?? 10_000 }, rows);
}

test('strict startup checks the actual initial state and provenance even when the settled Store agrees', async t => {
  const { archive, read, rows, options } = await record(t, 1);
  for (const command of ['record', 'prepare', 'restore']) {
    const { store, session } = driver(t);
    const history = store.storeHistory;
    const dump = history.dump();
    if (command !== 'prepare') dump.initialState.count = 99;
    history.restoreFromDump(dump);
    assert.equal(store.value.count, 0);
    const action = command === 'record' ? session.send('record', { manual: true, ...strict })
      : command === 'prepare' ? session.prepare(archive.header, 1, 1, read, strict)
      : session.restore(rows[0], 1, read, options(1));
    await assert.rejects(action, /baseline-differs/);
  }
});

test('frame-end replay ignores intermediate changes, but cannot be promoted to a strict fork', async t => {
  const { archive, read } = await record(t, 1);
  const { session, tick, events } = driver(t, { advance(store, n) { write(store, 99); write(store, n); } });
  await session.prepare(archive.header, 1, 1, read);
  tick(1);
  assert.equal(events.at(-1).kind, 'parked');
  await assert.rejects(session.send('verify-parked-fork', { step: 1, ...strict }), insufficient);
  await assert.rejects(session.send('takeover', { manual: true, step: 1, ...strict }), insufficient);
  assert.equal((await session.send('takeover', { manual: true })).step, 1);
});

for (const route of ['replay', 'replace', 'rollback']) {
  test('strict ' + route + ' stops at the first changed commit despite an equal settled Store', async t => {
    const advance = (store, n, changed) => {
      if (n === 2) write(store, changed ? 99 : 2);
      write(store, n === 2 ? 3 : n);
    };
    const { archive, rows, read, options } = await record(t, 2, { advance });
    const { session, tick, events } = driver(t, { staged: route !== 'replay', advance: (s, n) => advance(s, n, true) });
    if (route === 'replay') {
      await session.prepare(archive.header, 2, 2, read, strict);
      tick(1);
    } else {
      await session.restore(rows[0], 2, read, route === 'replace' ? { history: options(1).history } : options(1));
      if (route === 'replace') await session.restoreInPlace(1, rows[0], 2, read, options(1));
      if (route === 'rollback') await assert.rejects(session.restoreInPlace(1, rows[1], 2, read, {
        history: options(2).history, async beforeCommit() { throw Error('cancelled'); },
      }), PlaytestCheckpointRolledBack);
      assert.equal(session.comparingCommits, true);
      await session.send('resume');
      await new Promise(resolve => setImmediate(resolve));
    }
    tick(2);
    const end = events.at(-1);
    assert.equal(end.kind, 'replay-ended');
    assert.deepEqual([end.reason, end.step, end.verifiedThrough, end.differences],
      ['diverged', 2, route === 'replay' ? 1 : 0, ['storeCommits.state-0']]);
    await assert.rejects(session.send('takeover', { manual: true, step: 2, ...strict }), /takeover-unavailable/);
  });
}

test('strict replay compares the reason and exact count, even when extra commits cancel each other', async t => {
  const { archive, read } = await record(t, 1);
  for (const [advance, difference] of [
    [store => write(store, 1, 'edited'), 'storeCommits.reason-0'],
    [store => { write(store, 1); write(store, 2); write(store, 1); }, 'storeCommits.count-1'],
  ]) {
    const { session, tick, events } = driver(t, { advance });
    await session.prepare(archive.header, 1, 1, read, strict);
    tick(1);
    assert.deepEqual(events.at(-1).differences, [difference]);
  }
});

test('the driver does not confirm an installation when the host ignores the KV replacement', async t => {
  const game = { ...project, storage: true };
  const { rows, read, options } = await record(t, 1, { game, advance(store, n) {
    write(store, n);
    store.writeStorage('score', n);
  } });
  const storageBinding = { snapshot: () => ({}), replace() {} };
  const { session, store } = driver(t, { game, storageBinding });
  await assert.rejects(session.restore(rows[0], 1, read, options(1)), /checkpoint-failed/);
  assert.equal(store.storageSnapshot().score, 1);
  assert.equal(session.comparingCommits, false);
});

test('incomplete history rejects a seek before staging and preserves the original strict park', async t => {
  const { rows, read, options } = await record(t, 8, { advance(store, n) {
    if (n === 3) for (let i = 1; i <= 64; i++) write(store, -i);
    write(store, n);
  } });
  assert.equal(rows[2].storeCommits, undefined);
  const { session, commands } = driver(t);
  await session.restore(rows[1], 8, read, options(2));
  const start = commands.length;
  await assert.rejects(session.restoreInPlace(2, rows[4], 8, read, options(5)), insufficient);
  assert.deepEqual(commands.slice(start).map(c => c.command), ['describe']);
  assert.equal(session.replaySourceEnd, 8);
  await session.send('verify-parked-fork', { step: 2, positionId: 0, ...strict });
  await session.send('takeover', { step: 2, positionId: 0, manual: true, ...strict });
});

test('zero retention can still satisfy a duration requirement after an idle tick', async t => {
  const config = { game: { ...project, inputFrames: true, variableDelta: true, historyRequirement: { durationMs: 1 } },
    retention: 0, advance(store, n) { if (n === 1) write(store, n); } };
  const { archive, rows, read, options } = await record(t, 2, config);
  assert.deepEqual(rows[1].storeCommits, []);
  const replay = driver(t, config), direct = driver(t, config);
  await replay.session.prepare(archive.header, 2, 2, read, strict);
  replay.tick(1);
  replay.tick(2);
  await direct.session.restore(rows[1], 2, read, options(2));
  for (const { store, session } of [direct, replay]) {
    assert.equal(store.storeHistory.getHistoryLength(), 1);
    assert.equal(store.storeHistory.getFrameInfoAt(0).tickedTimeMs, 10);
    assert.equal(store.hasRequiredHistory({ commits: 1 }), false);
    await session.send('takeover', { manual: true, step: 2, ...strict });
  }
});

for (const idle of [false, true]) {
  test('the last commit at the retention boundary controls whether a gap is still visible, idle=' + idle, async t => {
    const config = {
      game: { ...project, inputFrames: true, variableDelta: true }, retention: 40,
      advance(store, n) {
        if (idle && n === 3) return;
        if (n === 2) {
          // The first state exceeds the ordinary frame budget. The settled frame remains small.
          store.update(d => { d.padding = 'x'.repeat(33_000); });
          store.update(d => { delete d.padding; d.count = n; });
        } else write(store, n === 8 ? store.storeHistory.getFrameInfoAt(0).state.count + 100 : n);
      },
    };
    const { archive, rows, options, read } = await record(t, 7, config);
    assert.equal(rows[1].storeCommits, undefined);
    const replay = driver(t, config), direct = driver(t, config);
    await replay.session.prepare(archive.header, 7, 7, read, strict);
    for (let n = 1; n <= 7; n++) replay.tick(n);
    assert.equal(replay.events.at(-1).kind, 'parked');
    const restore = direct.session.restore(rows[6], 7, read, options(7));
    if (idle) {
      assert.equal(replay.store.hasRequiredHistory(project.historyRequirement), true);
      await assert.rejects(restore, insufficient);
      assert(!direct.commands.some(c => c.command === 'restore-checkpoint'));
      await assert.rejects(replay.session.send('verify-parked-fork', { step: 7, ...strict }), insufficient);
      await assert.rejects(replay.session.send('takeover', { manual: true, step: 7, ...strict }), insufficient);
      return;
    }
    await restore;
    for (const h of [replay, direct]) {
      assert.deepEqual(h.store.storeHistory.dump().frames.map(f => f.state.count), [3, 4, 5, 6, 7]);
      await h.session.send('verify-parked-fork', { step: 7, ...strict });
      await h.session.send('takeover', { manual: true, step: 7, ...strict });
      assert.equal((await h.capture(8)).store.count, 103);
    }
  });
}

test('an 8 MiB receipt may satisfy the project minimum but omit visible history in a legacy archive', async t => {
  const initial = { count: 0, padding: 'x'.repeat(24_000) };
  const declaration = { contract: project, initial: { store: initial, native: {}, assertions: { reached: true } } };
  const { archive, rows, read, options } = archiveOf(t, declaration, Array.from({ length: 400 }, (_, i) => ({
    ...frame(i + 1, { ...initial, count: i + 1 }), assertions: { reached: true },
    storeCommits: [{ reason: 'write', timestamp: 1_735_000_000_000 }],
  })));
  const settings = options(400);
  assert.equal(JSON.parse(settings.history).frames.length, 346);
  assert.equal(checkpointHistorySatisfies(project.historyRequirement, settings.history, 400, 10_000, 400), true);
  const h = driver(t, { initial });
  await assert.rejects(h.session.restore(rows.at(-1), 400, read, settings), insufficient);
  assert(!h.commands.some(c => ['restore-checkpoint', 'checkpoint-history-chunk'].includes(c.command)));
  await h.session.prepare(archive.header, 400, 400, read, strict);
  for (let n = 1; n <= 400; n++) {
    h.tick(n);
    if (n % 32 === 0) await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(h.events.at(-1).kind, 'parked');
  assert.equal(h.store.storeHistory.getHistoryLength(), 401);
  await h.session.send('verify-parked-fork', { step: 400, ...strict });
  const short = driver(t, { initial, retention: 100 });
  await short.session.restore(rows.at(-1), 400, read, settings);
  assert.deepEqual(short.store.storeHistory.dump().frames.map(f => f.state.count), [394, 395, 396, 397, 398, 399, 400]);
  await short.session.send('verify-parked-fork', { step: 400, ...strict });
});
