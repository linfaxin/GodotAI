import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { ControlledPlaytestStore, PlaytestController } from '../dist/playtest/game.js';
import { PlaytestCheckpointRolledBack, PlaytestSession } from '../dist/playtest/session.js';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';
import { CaptureEventReceiver } from '../dist/playtest/capture-frame-parts.js';
import { contract, createPortableFixture } from './fixtures/portable-record.mjs';

const pointer = phase => ({ steps: 1, inputOnly: true, inputTimeMs: 0,
  pointers: [{ device: 'mouse', phase, id: 0, x: 0.42, y: 0.4 }] });
const flush = () => new Promise(resolve => setImmediate(resolve));

// The up handler relies on history that predates takeover, including intermediate
// states produced by a single zero-duration input. Only drawing is simulated.
function launch(t, project, count, changeAt) {
  const identity = {}, receiver = new CaptureEventReceiver(), events = [];
  let listener, serial = 0;
  const worker = createWorkerPlaytest('capture', {
    status: () => ({ identity, ready: true }), startupComplete: () => true,
    post: event => receiver.deliver(identity, event, data => listener({ type: 'project', runId: 'test', data })),
  });
  const session = new PlaytestSession({
    subscribe(fn) { listener = fn; return () => {}; },
    command: data => worker.command(data, (_, message) => game.command(message)),
  }, 'test');
  t.after(() => session.close());
  const store = new ControlledPlaytestStore(project.stateVersion, { v: 0, score: 0, length: 0, initial: 0, ups: 0 },
    undefined, { storage: { score: 0 } });
  const game = new PlaytestController({
    store, contract: project, staged: { apply() {} }, pause() {}, advance() {},
    applyInput() {
      for (const { phase } of store.pointerEvents()) {
        if (phase === 'down') {
          for (let i = 1; i <= count; i++) store.commitChange('write', d => { d.v = i === changeAt ? 999 : i; });
        } else if (phase === 'up') {
          const h = store.storeHistory;
          const score = h.getFrameInfoAt(h.getCurrentFrameIndex() - 3).state.v;
          store.commitChange('up', d => {
            d.score = score;
            d.length = h.getHistoryLength();
            d.initial = h.getInitialState().v;
            d.ups++;
          });
          store.writeStorage('score', score);
        }
      }
    },
    restore: { validate: () => true, rebuild: () => true, present() {} },
    observe: () => ({ native: {}, assertions: { reached: true } }),
    publish(data) {
      const sent = worker.event(data, '', identity);
      if (data.afterDraw) queueMicrotask(() => worker.rendered(++serial, serial, 1));
      return sent;
    },
  });
  session.subscribe(e => events.push(e));
  game.ready();
  game.postStep({ physicsFrame: 1, iteration: 1, rendersBeforeStep: 0 });
  return { events, session, store, frames: () => events.filter(e => e.kind === 'frame').map(e => e.frame) };
}

for (const count of [64, 129, 256]) test(`${count} Store writes on down survive restore, resume and script handoff`, async t => {
  const dense = count > 64;
  const project = { ...contract, inputFrames: true, pointers: true, storage: true, checkpointTakeover: true,
    checkpointInPlace: true, historyRequirement: { commits: 3 }, ...(dense && { archiveProtocol: 9, storeHistoryMode: 'dense' }) };
  const baseline = launch(t, project, count);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sql = adaptPlaytestDatabase(db);
  const archive = await createPortableFixture(sql, dense ? 9 : 7, {
    contract: project, initial: baseline.events[0].initial, storeHistoryDurationMs: 10_000,
  });
  await baseline.session.send('record', { manual: true, compareCommits: true });
  await baseline.session.captureStep({ steps: 1, inputOnly: true, inputTimeMs: 0 });
  await baseline.session.captureStep(pointer('down'));
  await baseline.session.captureStep(pointer('up'));
  assert.deepEqual(baseline.frames().map(f => f.storeCommits.length), [0, count, 1]);
  archive.append('original', baseline.frames());
  archive.finish('original', 'complete');
  const reopened = PlaytestArchive.open(sql);
  await reopened.validatePortable();
  const read = async (first, last) => reopened.checkedReplayFrames('original', first, last);
  const checkpoint = step => {
    const { frame, frameId } = reopened.frameTarget('original', step);
    return [frame, 3, read, { expectedFrameId: frameId,
      history: reopened.checkpointStoreHistory('original', step, frameId), compareCommits: true }];
  };
  const expected = { v: count, score: count - 3, length: count + 1, initial: 0, ups: 1 };
  assert.deepEqual(baseline.frames()[2].store, expected);
  for (const mode of ['direct', 'in-place', 'prepare', 'resume', 'in-place-resume', 'rollback-resume']) {
    const resume = mode.endsWith('resume');
    const corruptAt = dense ? 75 : 35;
    // A checkpoint installed at step 2 does not replay the down handler.
    for (const drift of resume || mode === 'prepare' ? [false, true] : [false]) {
      const { events, session, store, frames } = launch(t, project, count, drift ? corruptAt : undefined);
      if (mode === 'prepare') await session.prepare(reopened.header, 3, 2, read, { compareCommits: true });
      else {
        await session.restore(...checkpoint(mode === 'direct' || mode === 'in-place-resume' ? 2 : 1));
        if (mode === 'in-place') await session.restoreInPlace(1, ...checkpoint(2));
        if (mode === 'in-place-resume') await session.restoreInPlace(2, ...checkpoint(1));
        if (mode === 'rollback-resume') {
          const params = checkpoint(2);
          params[3].beforeCommit = async () => { throw Error('cancel'); };
          await assert.rejects(session.restoreInPlace(1, ...params), PlaytestCheckpointRolledBack);
          assert.equal((await session.send('describe')).positionId, 0);
        }
        if (resume) await session.send('resume');
      }
      await flush();
      assert.equal(session.comparingCommits, true);
      if (drift) {
        const failure = events.findLast(e => e.kind === 'replay-ended');
        assert.equal(failure.step, 2);
        // Installation is not input replay. Only the from-start path verified step one.
        assert.equal(failure.verifiedThrough, resume ? 0 : 1, mode);
        assert.deepEqual(failure.differences, ['storeCommits.state-' + (corruptAt - 1)]);
        await assert.rejects(session.send('takeover', { manual: true, step: 2, compareCommits: true }));
        continue;
      }
      if (!resume) {
        const positionId = mode === 'in-place' ? 1 : 0;
        const cap = await session.send('takeover', { manual: true, inputHandoff: 'script', compareCommits: true, step: 2, positionId });
        const binding = { fromStep: 2, takeoverRequest: cap.request };
        assert.equal((await session.captureStep(pointer('up'), binding)).step, 3);
        await assert.rejects(session.captureStep(pointer('up'), binding), /stale-step/);
        assert.equal(events.filter(e => e.kind === 'started-branch').length, 1);
        assert.equal(frames().length, 1);
        assert.deepEqual(frames()[0].storage, { score: expected.score });
      } else assert.equal(events.findLast(e => e.kind === 'parked')?.step, 3);
      assert.deepEqual({ ...store.value }, expected, mode);
      assert.deepEqual(store.storageSnapshot(), { score: expected.score });
    }
  }
});
