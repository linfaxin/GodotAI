import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { adaptPlaytestDatabase } from '../../../../scripts/playtest-sqlite.mjs';
import { createWorkerPlaytest } from '../../dist/browser/dedicated/worker-playtest.js';
import { PlaytestArchive } from '../../dist/playtest/archive.js';
import { ControlledPlaytestStore, PlaytestController } from '../../dist/playtest/game.js';
import { PlaytestSession } from '../../dist/playtest/session.js';
import { contract, header } from './portable-record.mjs';

export const project = { ...contract, checkpointTakeover: true, checkpointInPlace: true, historyRequirement: { commits: 2 } };
export const strict = { compareCommits: true };
const clock = n => ({ physicsFrame: n, iteration: n, rendersBeforeStep: 0 });
export const write = (store, count, reason = 'write') => store.commitChange(reason, draft => { draft.count = count; });

// Use the real draw gate, including the two-phase replacement of a parked frame.
export function driver(t, { game = project, retention = 10_000, advance = write, staged = true, initial = { count: 0 },
  storageBinding, applyInput, apply, writeback, rebuild = () => true, deltaAt = () => 10 } = {}) {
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
    contract: game, store, ...(staged && { staged: { apply, writeback } }), pause() {}, setPhysicsTimeScale() {},
    applyInput: applyInput && ((...args) => applyInput(store, ...args)),
    advance(n) { advance(store, n); },
    observe: () => ({ native: {}, assertions: { reached: true } }),
    restore: { validate: () => true, rebuild, present() {} },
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
  function tick(n, deltaMs = game.variableDelta ? deltaAt(n) : 1000 / 60) {
    controller.advance(deltaMs / 1000);
    controller.postStep(clock(n), 60, 1, deltaMs / (1000 / 60));
  }
  async function capture(n) {
    const deltaMs = game.variableDelta ? deltaAt(n) : undefined;
    const done = session.captureStep({ steps: 1, ...(game.variableDelta && { deltaMs }) });
    tick(n, deltaMs);
    assert.equal((await done).step, n);
    return events.findLast(e => e.kind === 'frame').frame;
  }
  return { session, store, events, commands, tick, capture };
}

export function archiveOf(t, declaration, rows, db = new DatabaseSync(':memory:')) {
  t.after(() => { if (db.isOpen) db.close(); });
  const archive = PlaytestArchive.create(adaptPlaytestDatabase(db), { ...header, ...declaration });
  for (let i = 0; i < rows.length; i += 32) archive.append('original', rows.slice(i, i + 32));
  archive.finish('original', 'complete');
  const read = async (first, last) => archive.checkedReplayFrames('original', first, last);
  const options = step => {
    const { frameId } = archive.frameTarget('original', step);
    return { ...strict, expectedFrameId: frameId, history: archive.checkpointStoreHistory('original', step, frameId) };
  };
  return { archive, rows, read, options };
}

export async function record(t, n, config = {}, db) {
  const { session, events, capture } = driver(t, config);
  assert.equal((await session.send('record', { manual: true, ...strict })).compareCommits, true);
  const rows = [];
  for (let step = 1; step <= n; step++) rows.push(await capture(step));
  const { contract, initial } = events[0];
  return archiveOf(t, { contract, initial, storeHistoryDurationMs: config.retention ?? 10_000 }, rows, db);
}

export const denseProject = { ...project, version: 2, archiveProtocol: 9, storeHistoryMode: 'dense',
  inputFrames: true, historyRequirement: { commits: 1 } };

export function checkpoint(archive, path, step, through = step) {
  const { frame, frameId } = archive.frameTarget(path, step);
  const history = archive.checkpointStoreHistory(path, step, frameId);
  return [frame, through, async (from, to) => archive.checkedReplayFrames(path, from, to),
    { ...strict, history, expectedFrameId: frameId }];
}
