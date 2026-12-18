import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { checkpointHistorySatisfies } from '../dist/playtest/game.js';
import { PlaytestCheckpointRolledBack } from '../dist/playtest/session.js';
import { frame } from './fixtures/portable-record.mjs';
import { archiveOf, checkpoint, denseProject, driver, project, record, strict, write } from './fixtures/strict-history.mjs';

const insufficient = /checkpoint-history-insufficient/;

for (const variableDelta of [false, true]) test('v2 exposes pending commits only during gameplay, variable=' + variableDelta, async t => {
  const game = { ...denseProject, ...(variableDelta && { variableDelta }) };
  const times = [], seen = [], projected = [];
  const sample = () => {
    const index = history.getCurrentFrameIndex();
    times.push(history.getTickedTimeMs());
    seen.push([index, history.getHistoryLength(), history.getCurrentStateDetail().count,
      history.getFrameInfoAt(index).state.count, history.dumpRange(1).frames.length, store.reader.getSnapshot().count]);
  };
  const { store, session, capture } = driver(t, { game,
    advance(s) {
      write(s, 10);
      s.commitChangeCompat('outer', draft => {
        draft.count = 20;
        s.update(next => {
          sample();
          next.count = 30;
          s.update(last => { sample(); last.count = 50; });
        });
        s.update(next => { next.count += 10; });
      });
      sample();
      projected.push(s.settledHistoryPosition().index);
    },
    apply() { projected.push(history.getCurrentFrameIndex()); },
    writeback() { projected.push(history.getCurrentFrameIndex()); },
    applyInput() {
      write(store, 60);
      sample();
      const score = history.getFrameInfoAt(history.getCurrentFrameIndex() - 3).state.count;
      write(store, score, 'up');
    },
  });
  const history = store.storeHistory;
  await session.send('record', { manual: true, ...strict });
  const tick = await capture(1);
  assert.deepEqual(tick.storeCommits.map(c => c.reason), ['write', 'outer']);
  assert.deepEqual(projected, [0, 0, 0]);
  await session.captureStep({ steps: 1, inputOnly: true, inputTimeMs: 100 });
  assert.deepEqual(seen, [[1, 2, 20, 10, 1, 0], [1, 2, 40, 10, 1, 0], [2, 3, 50, 50, 2, 0], [3, 4, 60, 60, 3, 50]]);
  const expectedTime = variableDelta ? 10 : 1000 / 60;
  assert.deepEqual(times, Array(4).fill(expectedTime));
  assert.equal(history.getTickedTimeMs(), expectedTime);
  assert.deepEqual(history.dump().frames.map(f => f.state.count), [0, 10, 50, 60, 0]);
});

test('v2 strict recording and replay stop on a failed compatibility round before the gap can expire', async t => {
  const config = { game: denseProject, retention: 20, initial: { count: 0, hero: { hp: 1 } } };
  const advance = (s, n, fail) => {
    if (n !== 2) return write(s, n);
    try {
      s.commitChangeCompat('replace', draft => {
        draft.hero = { hp: 1 };
        if (fail) s.update(() => { throw Error('inner'); });
      });
    } catch (error) { assert.match(error.message, /inner/); }
  };
  const source = await record(t, 5, { ...config, advance });
  const broken = () => driver(t, { ...config, advance: (s, n) => advance(s, n, true) });
  const capture = broken();
  await capture.session.send('record', { manual: true, ...strict });
  await capture.capture(1);
  await assert.rejects(capture.capture(2), /store-history-gap/);
  assert.deepEqual(capture.events.filter(e => e.kind === 'frame').map(e => e.frame.step), [1]);
  for (const target of [2, 5]) {
    const { session, tick, events } = broken();
    await session.prepare(source.archive.header, 5, target, source.read, strict);
    for (let step = 1; step <= target; step++) tick(step);
    const failed = events.findLast(event => event.kind === 'replay-ended');
    assert.deepEqual([failed.reason, failed.step, failed.verifiedThrough, failed.differences],
      ['diverged', 2, 1, ['storeCommits.gap']]);
    await assert.rejects(session.send('takeover', { step: target, manual: true, ...strict }), /takeover-unavailable/);
  }
});

test('v2 fresh and in-place checkpoints restore only valid pending gameplay samples', async t => {
  for (const valid of [true, false]) {
    function config() {
      let sample, projected;
      return {
        game: denseProject,
        initial: { count: 0, left: { hp: 1 }, right: { hp: 1 }, pending: true },
        rebuild(state) { projected = state.left; return true; },
        advance(store, n) {
          const left = store.createScope(s => s.left);
          if (n === 1) {
            sample = left.read();
            write(store, n);
          } else if (n === 2) {
            store.update(d => { d[valid ? 'right' : 'left'] = { hp: 1 }; d.pending = valid; });
          } else {
            if (projected) {
              assert.notEqual(left.read(), projected);
              if (!store.read().pending) return;
              sample = left.read();
            }
            left.writeback({ hp: 9 }, { expectedTarget: sample });
          }
        },
      };
    }
    const source = await record(t, 3, config());
    assert.equal(source.rows[2].store.left.hp, valid ? 9 : 1);
    for (const inPlace of [false, true]) {
      const { session, capture } = driver(t, config());
      const target = n => [source.rows[n - 1], 3, source.read, source.options(n)];
      await session.restore(...target(inPlace ? 1 : 2));
      if (inPlace) await session.restoreInPlace(1, ...target(2));
      await session.send('takeover', { step: 2, positionId: inPlace ? 1 : 0, manual: true, ...strict });
      const frame = await capture(3);
      assert.deepEqual(frame.store, source.rows[2].store);
      assert.equal(frame.storeCommits.length, valid ? 1 : 0);
    }
  }
});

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
      await session.restore(rows[0], 2, read, { ...options(1), compareCommits: route !== 'replace' });
      if (route === 'replace') await session.restoreInPlace(1, rows[0], 2, read, options(1));
      if (route === 'rollback') await assert.rejects(session.restoreInPlace(1, rows[1], 2, read, {
        ...options(2), compareCommits: false, async beforeCommit() { throw Error('cancelled'); },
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

const retained = { ...denseProject, historyRequirement: { commits: 3, retain: true } };

const counts = store => store.storeHistory.dump().frames.map(f => f.state.count);

// One extra tick gives in-place recovery a distinct position to rewind from.
for (const [writes, ticks, ms] of [
  [0, 60], [1, 60], [2, 60], [3, 60], [4, 59], [4, 60], [129, 61],
  [4, 2, 999], [4, 2, 1000], [129, 2, 1001],
]) test('retained commits: ' + writes + ' writes, idle ' + (ms ? ms + ' ms' : ticks + ' ticks'), async t => {
  const at = 1 + ticks, end = at + 1;
  const config = {
    game: { ...retained, storage: true, ...(ms && { variableDelta: true }) },
    retention: 1000,
    deltaAt: n => n === 2 ? 500 : n === 3 ? ms - 500 : 10,
    advance(s, n) {
      if (n === 1) for (let i = 1; i <= writes; i++) write(s, i);
      if (n === end) write(s, 999);
    },
    applyInput(s) {
      const h = s.storeHistory;
      const score = h.getFrameInfoAt(h.getCurrentFrameIndex() - 3)?.state.count ?? -1;
      write(s, 1000 + score);
      s.writeStorage('score', score);
    },
  };
  const dir = await mkdtemp(join(tmpdir(), 'playtest-retain-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'archive.db');
  const db = new DatabaseSync(file);
  const { archive, read } = await record(t, end, config, db);
  const expected = Array.from({ length: writes + 1 }, (_, i) => i);
  if (ms ? ms >= 1000 : ticks >= 60) expected.splice(0, Math.max(0, writes - 3));
  const score = writes < 3 ? -1 : writes - 3;
  const routes = ['direct', 'in-place', 'replay'];
  for (const route of routes) {
    const { session, store, events, tick } = driver(t, config);
    if (route === 'replay') {
      await session.prepare(archive.header, end, at, read, strict);
      for (let n = 1; n <= at; n++) {
        tick(n);
        if (n % 32 === 0) await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(events.at(-1).kind, 'parked');
    } else if (route === 'in-place') {
      await session.restore(...checkpoint(archive, 'original', end));
      await session.restoreInPlace(end, ...checkpoint(archive, 'original', at, end));
    } else await session.restore(...checkpoint(archive, 'original', at, end));
    assert.deepEqual(counts(store), expected, route);
    await session.send('takeover', { manual: true, step: at, positionId: route === 'in-place' ? 1 : 0, ...strict });
    await session.captureStep({ steps: 1, inputOnly: true, inputTimeMs: 1 });
    const first = events.findLast(e => e.kind === 'frame').frame;
    assert.deepEqual([first.store.count, first.storage.score], [1000 + score, score]);
    archive.forkAndAppendFirst(route, 'original', at, first);
    archive.finish(route, 'complete');
  }
  db.close();
  const reopened = new DatabaseSync(file);
  try {
    const saved = PlaytestArchive.open(adaptPlaytestDatabase(reopened));
    assert.equal(saved.frameTarget('original', end).frame.store.count, 999);
    for (const route of routes) {
      const { session, store } = driver(t, config);
      await session.restore(...checkpoint(saved, route, end));
      assert.deepEqual([store.value.count, store.readStorage('score')], [1000 + score, score]);
    }
  } finally { reopened.close(); }
});

test('retained history counts same-time commits, not KV-only writes, after idle', async t => {
  const config = {
    game: { ...retained, variableDelta: true, storage: true }, retention: 10,
    advance(s, n) { if (n === 1) for (let i = 1; i <= 7; i++) write(s, i); },
    applyInput(s, step, input, held, time) {
      if (time === 1) s.writeStorage('slot', 7);
      else for (let i = 8; i <= 12; i++) write(s, i);
    },
  };
  const live = driver(t, config);
  await live.session.send('record', { manual: true, ...strict });
  await live.capture(1);
  await live.capture(2);
  for (const inputTimeMs of [1, 2]) {
    await live.session.captureStep({ steps: 1, inputOnly: true, inputTimeMs });
    assert.deepEqual(counts(live.store), inputTimeMs === 1 ? [4, 5, 6, 7] : [7, 8, 9, 10, 11, 12]);
  }
  const rows = live.events.filter(e => e.kind === 'frame').map(e => e.frame);
  assert.deepEqual(rows.map(row => row.storeCommits.length), [7, 0, 0, 5]);
  const { archive } = archiveOf(t, { contract: config.game, initial: live.events[0].initial, storeHistoryDurationMs: 10 }, rows);
  const cold = driver(t, config);
  await cold.session.restore(...checkpoint(archive, 'original', 4));
  assert.deepEqual(counts(cold.store), counts(live.store));
  assert.equal(cold.store.readStorage('slot'), 7);
});

test('zero duration stops at the required baseline even with 400 writes at time zero', async t => {
  const config = { game: retained, retention: 0, initial: { count: 0, padding: 'x'.repeat(24_000) },
    applyInput(s, step, input, held, time) { write(s, time); } };
  const live = driver(t, config);
  await live.session.send('record', { manual: true, ...strict });
  for (let i = 1; i <= 400; i++) await live.session.captureStep({ steps: 1, inputOnly: true, inputTimeMs: i });
  const rows = live.events.filter(e => e.kind === 'frame').map(e => e.frame);
  const { archive } = archiveOf(t, { contract: retained, initial: live.events[0].initial, storeHistoryDurationMs: 0 }, rows);
  const { coverage } = archive.checkpointStoreHistoryReceipt('original', 400);
  assert.deepEqual([coverage.status, coverage.entries, coverage.fromStep], ['complete', 4, 397]);
  const cold = driver(t, config);
  await cold.session.restore(...checkpoint(archive, 'original', 400));
  assert.deepEqual(counts(cold.store), [397, 398, 399, 400]);
});

test('8191 retained commits leave exactly one baseline slot across frames', async t => {
  const config = {
    game: { ...denseProject, historyRequirement: { commits: 8191, retain: true } }, retention: 0,
    advance(s, n) {
      // 130 small frames of 63 commits, then three individual commits.
      const through = n <= 130 ? n * 63 : 8190 + n - 130;
      for (let i = s.read().count + 1; i <= through; i++) write(s, i);
    },
  };
  const { archive } = await record(t, 133, config);
  for (const [step, value] of [[130, undefined], [131, 0], [132, 1], [133, 2]]) {
    const { session, store } = driver(t, config);
    await session.restore(...checkpoint(archive, 'original', step, 133));
    const h = store.storeHistory;
    assert.equal(h.getHistoryLength(), step === 130 ? 8191 : 8192);
    assert.equal(h.getInitialState().count, 0);
    assert.equal(h.getFrameInfoAt(h.getCurrentFrameIndex() - 8191)?.state.count, value);
  }
});

test('same-time press after takeover inherits input time and sees the new held set', async t => {
  const config = {
    game: { ...denseProject, variableDelta: true }, deltaAt: () => 96,
    initial: { score: 0, start: 0, motion: 0, pressedAt: 0 },
    advance(store) {
      store.commitChange('animate', d => { d.motion = store.storeHistory.getTickedTimeMs() - d.start; });
    },
    applyInput(store, step, edges, held, time) {
      for (const edge of edges) {
        if (!edge.pressed || !held.has(edge.action)) continue;
        store.commitChange('press', d => {
          d.score += 8;
          d.elapsed = time - d.pressedAt;
          d.pressedAt = time;
          d.start = store.storeHistory.getTickedTimeMs();
          d.motion = 0;
        });
      }
    },
  };
  const key = (pressed, inputTimeMs) => ({ steps: 1, inputOnly: true, input: [{ action: 'right', pressed }],
    ...(inputTimeMs !== undefined && { inputTimeMs }) });
  const live = driver(t, config);
  await live.session.send('record', { manual: true, ...strict });
  await live.session.captureStep(key(true, 1000));
  await live.capture(2);
  await live.session.captureStep(key(false, 1096));
  await live.session.captureStep(key(true, 1096));
  const rows = live.events.filter(e => e.kind === 'frame').map(e => e.frame);
  assert.deepEqual(rows.map(row => row.store.score), [8, 8, 8, 16]);
  assert.deepEqual(rows.map(row => row.store.motion), [0, 96, 96, 0]);
  assert.equal(rows[3].store.elapsed, 96);

  const { archive } = archiveOf(t, { contract: config.game, initial: live.events[0].initial, storeHistoryDurationMs: 10_000 }, rows);
  const cold = driver(t, config);
  await cold.session.restore(...checkpoint(archive, 'original', 3));
  const { request } = await cold.session.send('takeover', { step: 3, manual: true, inputHandoff: 'script', positionId: 0, ...strict });
  await cold.session.captureStep(key(true), { fromStep: 3, takeoverRequest: request });
  assert.deepEqual(cold.store.read(), rows[3].store);
  assert.equal(cold.events.findLast(e => e.kind === 'frame').frame.inputTimeMs, 1096);
});

test('reselect after idle rejection, then persist the same first move as continuous play with private KV', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'playtest-reselect-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'archive.db');
  const config = {
    game: { ...denseProject, storage: true, historyRequirement: { commits: 3 } }, retention: 100,
    advance(store, step) {
      if (step === 1) write(store, 4);
      if (step >= 8 && step <= 10) write(store, step);
      if (step === 11) {
        const history = store.storeHistory;
        const score = history.getFrameInfoAt(history.getCurrentFrameIndex() - 3).state.count;
        write(store, 1000 + score);
        store.writeStorage('score', score);
      }
    },
  };
  function run() {
    let saved = { score: 0 };
    return { ...config, storageBinding: {
      snapshot: () => saved,
      replace(next, expected) { assert.deepEqual(expected, saved); saved = next; },
    } };
  }
  const original = run();
  const db = new DatabaseSync(file);
  const { archive, read } = await record(t, 11, original, db);
  const digest = await archive.timelineDigest('original', 11);
  const end = archive.frameTarget('original', 11);
  const originalSave = original.storageBinding.snapshot();
  assert.equal(originalSave.score, 4);
  for (const step of [7, 10]) {
    const replay = run();
    const { session, store, events, tick, capture } = driver(t, replay);
    await session.prepare(archive.header, 11, step, read, strict);
    for (let n = 1; n <= step; n++) tick(n);
    assert.equal(events.at(-1).kind, 'parked');
    assert.deepEqual(counts(store), step === 7 ? [4] : [4, 8, 9, 10]);
    assert.equal(replay.storageBinding.snapshot().score, 0);
    const attempt = session.send('takeover', { step, manual: true, positionId: 0, ...strict });
    if (step === 7) {
      await assert.rejects(attempt, insufficient);
      assert(!events.some(event => event.kind === 'frame'));
      assert.equal(archive.paths().length, 1);
      continue;
    }
    await attempt;
    const first = await capture(11);
    assert.deepEqual([first.store.count, first.storage.score], [1004, 4]);
    assert.deepEqual(first.store, end.frame.store);
    assert.deepEqual(first.storage, end.frame.storage);
    assert.equal(replay.storageBinding.snapshot().score, 4);
    assert.equal(original.storageBinding.snapshot(), originalSave);
    archive.forkAndAppendFirst('child', 'original', step, first, undefined, archive.frameTarget('original', step).frameId);
    archive.finish('child', 'complete');
  }
  db.close();
  const reopened = new DatabaseSync(file);
  try {
    const saved = PlaytestArchive.open(adaptPlaytestDatabase(reopened));
    assert.equal(await saved.timelineDigest('original', 11), digest);
    const child = saved.frameTarget('child', 11);
    assert.notEqual(child.frameId, end.frameId);
    assert.deepEqual(child.frame.store, end.frame.store);
    assert.deepEqual(child.frame.storage, end.frame.storage);
  } finally { reopened.close(); }
});
