import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { PlaytestArchive, verifyPlaytestHeader } from '../dist/playtest/archive.js';
import { retainedCommits, supportsPlaytestRetention, validPlaytestContract } from '../dist/playtest/game.js';
import { checkPlaytestWrite } from '../dist/playtest/session.js';
import { createPortableFixture, header } from './fixtures/portable-record.mjs';
import { checkpoint, denseProject, driver, project, record, strict, write } from './fixtures/strict-history.mjs';

const legacy = { ...denseProject, checkpointRetention: true, historyRequirement: { commits: 3 } };
const game = { ...legacy, historyRequirement: { commits: 3, retain: true } };

function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return adaptPlaytestDatabase(db);
}

test('retaining commits requires an explicit dense v2 declaration and excludes rolling even at N=3', () => {
  assert(validPlaytestContract(game));
  assert(!validPlaytestContract({ ...game, version: 1 }));
  for (const historyRequirement of [{ retain: true }, { durationMs: 1, retain: true }, { commits: 3, retain: false },
    { commits: 3, retain: 'true' }, { ...game.historyRequirement, extra: true },
    ...[0, 1.5, '3', 8192].map(commits => ({ commits, retain: true }))]) {
    assert(!validPlaytestContract({ ...game, historyRequirement }));
  }
  assert.equal(retainedCommits(Object.assign(Object.create({ retain: true }), { commits: 3 })), 0);
  assert.equal(retainedCommits(Object.assign(Object.create({ commits: 3 }), { retain: true })), 0);
  const rolling = { ...header, contract: legacy, retentionSteps: 64, storeHistoryDurationMs: 1000 };
  assert(supportsPlaytestRetention(legacy));
  verifyPlaytestHeader(rolling);
  assert(!supportsPlaytestRetention(game));
  assert.throws(() => verifyPlaytestHeader({ ...rolling, contract: game }), /Rolling retention/);
});

test('only legacy archives may omit the duration and resume with the old policy', t => {
  const old = { ...header, contract: legacy }, current = { ...header, contract: game };
  const source = { ...strict, contract: game, storeHistoryDurationMs: 0 };
  assert(checkPlaytestWrite(source));
  assert(checkPlaytestWrite(source, { ...current, storeHistoryDurationMs: 0 }));
  assert.throws(() => checkPlaytestWrite(source, old), /baseline-differs/);
  assert.throws(() => checkPlaytestWrite({ ...source, contract: legacy }, current), /baseline-differs/);
  assert.throws(() => checkPlaytestWrite(source, current), /store-history-duration-mismatch/);
  assert.throws(() => checkPlaytestWrite(source, { ...current, storeHistoryDurationMs: 1 }), /store-history-duration-mismatch/);
  for (const storeHistoryDurationMs of [undefined, -1, NaN, Infinity]) {
    assert.throws(() => verifyPlaytestHeader({ ...current, storeHistoryDurationMs }), /Invalid playtest header/);
  }
  const db = database(t);
  PlaytestArchive.create(db, old, 9);
  assert(checkPlaytestWrite({ ...source, contract: legacy }, PlaytestArchive.open(db).header));
  db.exec('UPDATE header SET json=?', JSON.stringify(current));
  assert.throws(() => PlaytestArchive.open(db), /Invalid playtest archive header/);
});

test('an ID-less v1 archive can still restore by position and cannot satisfy an explicit target ID', async t => {
  const db = new DatabaseSync(':memory:');
  const { archive } = await record(t, 3, {}, db);
  const { frameId } = archive.frameTarget('original', 3);
  assert.ok(frameId);
  db.exec('DROP TABLE frame_ids');
  const reopened = PlaytestArchive.open(adaptPlaytestDatabase(db));
  const [frame, end, read, options] = checkpoint(reopened, 'original', 3);
  assert.equal(options.expectedFrameId, undefined);
  assert.equal(JSON.parse(options.history).coverage.toFrameId, undefined);
  const { session, store } = driver(t);
  await assert.rejects(session.restore(frame, end, read, { ...options, expectedFrameId: frameId }), /invalid-checkpoint-history/);
  await assert.rejects(session.restore(frame, end, read, { history: options.history, expectedFrameId: frameId }), /invalid-checkpoint-history/);
  await session.restore(frame, end, read, { history: options.history });
  assert.equal(store.read().count, 3);
});

test('strict v1 checks the selected frame before staging even without commit comparison',
  t => checkSelectedFrame(t, project, true));

for (const base of [project, denseProject]) for (const historyRequirement of ['diagnostic', undefined]) {
  const contract = { ...base };
  if (historyRequirement) contract.historyRequirement = historyRequirement;
  else delete contract.historyRequirement;
  for (const staged of [false, true]) {
    test(`v${base.version} ${historyRequirement ?? 'undeclared'} checks the selected frame before ${staged ? 'staging' : 'inline restore'}`,
      t => checkSelectedFrame(t, contract, staged));
  }
}

async function checkSelectedFrame(t, contract, staged) {
  const config = first => ({
    game: contract, initial: { count: 0, padding: 'x'.repeat(staged ? 20_500 : 0) },
    advance(store, step) { if (step === 2) for (const n of [first, 2, 3, 4]) write(store, n); },
  });
  const { archive } = await record(t, 2, config(1));
  const { rows } = await record(t, 2, config(99));
  archive.forkAndAppendFirst('other', 'original', 1, rows[1]);
  archive.finish('other', 'complete');
  const [frame, end, read, { expectedFrameId, history }] = checkpoint(archive, 'original', 2);
  const other = checkpoint(archive, 'other', 2);
  assert.deepEqual(frame.store, other[0].store);
  assert.notEqual(expectedFrameId, other[3].expectedFrameId);
  if (!contract.historyRequirement || contract.historyRequirement === 'diagnostic') {
    assert.deepEqual(JSON.parse(history).coverage, { toFrameId: expectedFrameId });
    assert.deepEqual(JSON.parse(other[3].history).coverage, { toFrameId: other[3].expectedFrameId });
  }
  for (const route of ['restore', 'restoreState', 'restoreInPlace']) {
    // Exercise both spellings without repeating every route for each one.
    const comparison = route === 'restoreState' ? { compareCommits: false } : {};
    await t.test(route, async t => {
      const { session, commands, store } = driver(t, config(1));
      const replace = route === 'restoreInPlace';
      if (replace) await session.restore(other[0], other[1], other[2], { ...comparison,
        expectedFrameId: other[3].expectedFrameId, history: other[3].history });
      const before = store.storeHistory.dump();
      const parked = replace && await session.send('describe');
      const start = commands.length;
      const install = payload => {
        const options = { ...comparison, expectedFrameId, history: payload };
        return replace ? session.restoreInPlace(end, frame, end, read, options)
          : session[route](frame, end, read, options);
      };
      await assert.rejects(install(other[3].history), /invalid-checkpoint-history/);
      assert(!commands.slice(start).some(c => ['checkpoint-history-chunk', 'restore-checkpoint', 'commit-checkpoint'].includes(c.command)));
      assert.deepEqual(store.storeHistory.dump(), before);
      if (parked) {
        const { mode, step, positionId } = await session.send('describe');
        assert.deepEqual([mode, step, positionId], ['parked', parked.step, parked.positionId]);
      }
      await install(history);
      assert.equal(commands.slice(start).some(c => c.command === 'checkpoint-history-chunk'), staged);
      const h = store.storeHistory;
      assert.equal(h.getFrameInfoAt(h.getCurrentFrameIndex() - 3).state.count, 1);
    });
  }
}

test('diagnostic restores accept legacy payloads and shared physical prefixes without weakening explicit comparison', async t => {
  const config = { game: { ...denseProject, historyRequirement: 'diagnostic' } };
  const { archive, rows } = await record(t, 3, config);
  archive.forkAndAppendFirst('other', 'original', 1, rows[1]);
  archive.finish('other', 'complete');
  archive.forkAndAppendFirst('grandchild', 'other', 2, rows[2]);
  archive.finish('grandchild', 'complete');
  const [frame, end, read, { history, expectedFrameId }] = checkpoint(archive, 'grandchild', 2);
  assert.equal(expectedFrameId, archive.frameTarget('other', 2).frameId);
  const { coverage, ...legacy } = JSON.parse(history);
  assert.deepEqual(coverage, { toFrameId: expectedFrameId });
  for (const options of [{ history, expectedFrameId }, { history: JSON.stringify(legacy), expectedFrameId }, { history }, {}]) {
    const { session, store } = driver(t, config);
    await session.restore(frame, end, read, options);
    assert.equal(store.read().count, 2);
  }
  const { session } = driver(t, config);
  await assert.rejects(session.restore(frame, end, read, { ...strict, history, expectedFrameId }),
    /checkpoint-history-insufficient/);
  await assert.rejects(session.restore(frame, end, read, { ...strict, history,
    expectedFrameId: archive.frameTarget('original', 2).frameId }), /invalid-checkpoint-history/);
});

test('direct diagnostic commands reject a sibling ID but keep oversized payload errors', async t => {
  const config = { game: { ...project, historyRequirement: 'diagnostic' } };
  const { archive, rows } = await record(t, 2, config);
  archive.forkAndAppendFirst('other', 'original', 1, rows[1]);
  archive.finish('other', 'complete');
  const [frame, steps, , { history }] = checkpoint(archive, 'original', 2);
  const expectedFrameId = archive.frameTarget('other', 2).frameId;
  for (const [suffix, reason] of [['', /invalid-checkpoint-history/], [' '.repeat(8 * 1024 * 1024), /checkpoint-failed/]]) {
    const { session, store } = driver(t, config);
    await assert.rejects(session.send('restore-checkpoint', { frame, steps, expectedFrameId, history: history + suffix }), reason);
    assert.equal(store.read().count, 0);
  }
});

test('v1 identity checks distinguish missing IDs from unavailable history', async t => {
  const { archive } = await record(t, 3);
  const [frame, end, read, { expectedFrameId, history }] = checkpoint(archive, 'original', 3);
  const { coverage, ...body } = JSON.parse(history);
  const { session, commands } = driver(t);
  for (const options of [{ history }, { expectedFrameId, history: JSON.stringify(body) }]) {
    await assert.rejects(session.restore(frame, end, read, options), /invalid-checkpoint-history/);
  }
  assert(!commands.some(c => c.command === 'restore-checkpoint'));
  for (const missing of [undefined, 'null', '{']) {
    const fresh = driver(t);
    await assert.rejects(fresh.session.restore(frame, end, read, { expectedFrameId, history: missing }),
      /checkpoint-history-insufficient/);
  }
});

for (const historyRequirement of [game.historyRequirement, { commits: 3 }, { durationMs: 1000 }, 'full']) {
  test('bind strict history to the selected frame: ' + JSON.stringify(historyRequirement), async t => {
    const config = first => ({ game: { ...game, historyRequirement, storage: true },
      retention: historyRequirement.retain ? 0 : 10_000,
      advance(s, step) { if (step === 2) for (const n of [first, 2, 3, 4]) write(s, n); },
      applyInput(s) {
        const h = s.storeHistory;
        s.writeStorage('score', h.getFrameInfoAt(h.getCurrentFrameIndex() - 3).state.count);
      } });
    const { archive } = await record(t, 2, config(1));
    const { rows } = await record(t, 2, config(99));
    archive.forkAndAppendFirst('other', 'original', 1, rows[1]);
    archive.finish('other', 'complete');
    const [frame, , read, correct] = checkpoint(archive, 'original', 2);
    const other = checkpoint(archive, 'other', 2);
    const [sibling, , , siblingOptions] = other;
    assert.deepEqual(frame.store, sibling.store);
    assert.notEqual(correct.expectedFrameId, siblingOptions.expectedFrameId);
    const mixed = { ...correct, history: siblingOptions.history };
    const unbound = JSON.parse(correct.history);
    delete unbound.coverage.toFrameId;

    await t.test('controller rejects a mismatched packet even without SDK preflight', async t => {
      const { session, store } = driver(t, config(1));
      await assert.rejects(session.send('restore-checkpoint', { frame, steps: 2, ...mixed }), /invalid-checkpoint-history/);
      assert.equal(store.read().count, 0);
    });

    for (const route of ['restore', 'restoreState', 'restoreInPlace']) await t.test(route, async t => {
      const { session, store, commands, events } = driver(t, config(1));
      const replace = route === 'restoreInPlace';
      if (replace) await session.restore(...other);
      const install = options => replace ? session.restoreInPlace(2, frame, 2, read, options)
        : session[route](frame, 2, read, options);
      const before = store.storeHistory.dump();
      const start = commands.length;
      for (const options of [mixed, { ...strict, history: correct.history },
        { ...correct, history: JSON.stringify(unbound) }, { ...strict, history: JSON.stringify(unbound) }]) {
        await assert.rejects(install(options), /invalid-checkpoint-history/);
      }
      assert.deepEqual(store.storeHistory.dump(), before);
      assert(!commands.slice(start).some(c => ['checkpoint-history-chunk', 'restore-checkpoint', 'commit-checkpoint'].includes(c.command)));

      // A rejected request must leave the session usable, including the already parked sibling.
      const receipt = await install(correct);
      const cap = await session.send('takeover', { step: 2, manual: true, inputHandoff: 'script',
        positionId: receipt.positionId ?? 0, ...strict });
      await session.captureStep({ steps: 1, inputOnly: true, inputTimeMs: 5000, input: [{ action: 'right', pressed: true }] },
        { fromStep: 2, takeoverRequest: cap.request });
      assert.equal(events.findLast(e => e.kind === 'frame').frame.storage.score, 1);
    });
  });
}

test('state-only restore checks identity before staging and sends it with the final packet', async t => {
  const config = { game, initial: { count: 0, padding: 'x'.repeat(24_000) }, retention: 0 };
  const { archive } = await record(t, 4, config);
  const [frame, end, read, options] = checkpoint(archive, 'original', 4);
  const { session, commands, store } = driver(t, config);
  await assert.rejects(session.restoreState(frame, end, read, {
    ...options, expectedFrameId: archive.frameTarget('original', 3).frameId,
  }), /invalid-checkpoint-history/);
  assert(!commands.some(c => c.command === 'checkpoint-history-chunk' || c.command === 'restore-checkpoint'));
  await session.restoreState(frame, end, read, options);
  const packet = commands.find(c => c.command === 'restore-checkpoint');
  assert.equal(packet.stagedHistory, true);
  assert.equal(packet.expectedFrameId, options.expectedFrameId);
  assert.equal(store.storeHistory.getFrameInfoAt(0).state.count, 1);
});

for (const retention of [0, 1000]) test('clips preserve retained commits by direct restore or hidden prefix, ms=' + retention, async t => {
  const config = { game, retention, advance(s, step) { if (step <= 4) write(s, step); } };
  const { archive, rows } = await record(t, 68, config);
  const source = await createPortableFixture(database(t), 9, { contract: game, initial: archive.header.initial,
    storeHistoryDurationMs: retention });
  for (let i = 0; i < rows.length; i += 32) source.append('original', rows.slice(i, i + 32));
  source.finish('original', 'complete');
  const id = source.frameTarget('original', 65).frameId;
  for (const first of [1, 17, 65]) {
    if (first > 1) await assert.rejects(source.extractClip(database(t), 'original', first, 68, { replayPrefix: false }),
      e => e.code === 'checkpoint_unavailable');
    const db = database(t);
    await source.extractClip(db, 'original', first, 68, { replayPrefix: first > 1 });
    const clip = PlaytestArchive.open(db);
    await clip.validatePortable();
    assert.equal(clip.header.storeHistoryDurationMs, retention);
    assert.deepEqual(clip.header.contract.historyRequirement, game.historyRequirement);
    const target = checkpoint(clip, 'original', 65, 68);
    const [, , read, options] = target;
    assert.equal(options.expectedFrameId, id);
    const { session, store, tick, events } = driver(t, config);
    const restore = session.restore(...target);
    if (first === 1) await restore;
    else {
      await assert.rejects(restore, /checkpoint-history-insufficient/);
      await session.prepare(clip.header, 68, 65, read, strict);
      for (let step = 1; step <= 65; step++) {
        tick(step);
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(events.at(-1).kind, 'parked');
    }
    const h = store.storeHistory;
    assert.equal(h.getFrameInfoAt(h.getCurrentFrameIndex() - 3).state.count, 1);
  }
  assert.equal(source.frameTarget('original', 65).frameId, id);
  await source.validatePortable();
});
