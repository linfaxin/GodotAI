import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { PlaytestArchive, verifyPlaytestHeader } from '../dist/playtest/archive.js';
import { retainedCommits, supportsPlaytestRetention, validPlaytestContract } from '../dist/playtest/game.js';
import { checkPlaytestWrite } from '../dist/playtest/session.js';
import { createPortableFixture, header } from './fixtures/portable-record.mjs';
import { checkpoint, denseProject, driver, record, strict, write } from './fixtures/strict-history.mjs';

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

test('a matching terminal Store cannot authorize another branch’s history, even in place', async t => {
  const config = first => ({ game: { ...game, storage: true }, retention: 0,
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
  const other = archive.frameTarget('other', 2);
  assert.deepEqual(frame.store, other.frame.store);
  assert.notEqual(correct.expectedFrameId, other.frameId);
  const invalid = [{ history: correct.history }, { expectedFrameId: correct.expectedFrameId,
    history: archive.checkpointStoreHistory('other', 2, other.frameId) }];
  const raw = driver(t, config(1));
  await assert.rejects(raw.session.send('restore-checkpoint', { frame, steps: 2, ...strict, ...invalid[1] }),
    /invalid-checkpoint-history/);
  assert.equal(raw.store.read().count, 0);
  const { session, commands, events } = driver(t, config(1));
  for (const options of invalid) {
    await assert.rejects(session.restore(frame, 2, read, options), /invalid-checkpoint-history/);
  }
  assert(!commands.some(c => c.command === 'restore-checkpoint'));
  await session.restore(frame, 2, read, correct);
  for (const options of invalid) {
    await assert.rejects(session.restoreInPlace(2, frame, 2, read, options), /invalid-checkpoint-history/);
  }
  assert.equal(commands.filter(c => c.command === 'restore-checkpoint').length, 1);
  const cap = await session.send('takeover', { step: 2, manual: true, inputHandoff: 'script', positionId: 0, ...strict });
  await session.captureStep({ steps: 1, inputOnly: true, inputTimeMs: 5000, input: [{ action: 'right', pressed: true }] },
    { fromStep: 2, takeoverRequest: cap.request });
  assert.equal(events.findLast(e => e.kind === 'frame').frame.storage.score, 1);
});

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
