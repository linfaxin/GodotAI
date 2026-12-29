import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { CaptureEventReceiver } from '../dist/playtest/capture-frame-parts.js';
import { ControlledPlaytestStore, PLAYTEST_CHANNEL as channel, PlaytestController, playtestFrameBudget } from '../dist/playtest/game.js';
import { PlaytestRecording } from '../dist/playtest/recording.js';
import { PlaytestCommandRejected, PlaytestSession } from '../dist/playtest/session.js';
import { contract, frame, header } from './fixtures/portable-record.mjs';

const base = { ...contract, inputFrames: true, seed: 1, randomAlgorithm: 'xorshift32-v1' };
const input = { steps: 1, inputOnly: true, inputTimeMs: 0 };
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const effects = { kind: 'effects', step: 3, simulationStep: 2, storeCommit: 'aborted', actual: 65, limit: 64,
  counts: { random: 64, timer: 1, native: 0, external: 0 } };

function setup(t, change, { declaration = base, workerClock = false, staged = true } = {}) {
  const owner = {}, events = [], receiver = new CaptureEventReceiver();
  const store = new ControlledPlaytestStore(declaration.stateVersion, { score: 0 }, declaration.seed);
  let receive, step = 0;
  const deliver = data => receiver.deliver(owner, data, message => receive({ type: 'project', runId: 'run', data: message }));
  const worker = workerClock && createWorkerPlaytest('capture', {
    status: () => ({ identity: owner, ready: true }), startupComplete: () => true, post: deliver,
  });
  const game = new PlaytestController({
    contract: declaration, store, ...(staged && { staged: {} }), pause() {},
    advance: n => change(store, n), applyInput: n => change(store, n),
    observe: () => ({ native: {}, assertions: { reached: true } }),
    restore: { validate: () => true, rebuild() {}, present() {} },
    publish: data => worker ? worker.event(data, JSON.stringify(data), owner) : deliver(data),
  });
  const session = new PlaytestSession({
    subscribe(fn) { receive = fn; return () => {}; },
    command: packet => worker ? worker.command(packet, () => game.command(packet)) : game.command(packet),
  }, 'run');
  t.after(() => session.close());
  session.subscribe(event => events.push(event));
  const settle = () => game.postStep({ physicsFrame: step, iteration: step, rendersBeforeStep: 0 });
  game.ready();
  settle();
  return { store, session, events, game, tick() { step++; worker && worker.beginIteration(step); game.advance(1 / 60); settle(); } };
}

test('effect budget counts due events and identifies the attempted tick after an input-only step', async t => {
  for (const [random, timer] of [[63, true], [64, false], [64, true]]) {
    const h = setup(t, (store, n) => {
      if (timer && n === 1) store.schedule('bonus', 2);
      if (n === 2) for (let i = 0; i < random; i++) store.random('enemy');
      store.update(draft => { draft.score++; });
    });
    await h.session.send('record', { manual: true });
    await h.session.captureStep(input);
    const result = h.session.captureStep({ steps: 2 });
    h.tick();
    h.tick();
    if (random + Number(timer) === 64) {
      assert.equal((await result).step, 3);
      assert.equal(h.events.findLast(e => e.kind === 'frame').frame.effects.length, 64);
      assert.equal(h.store.value.score, 3);
      continue;
    }
    await assert.rejects(result, error => {
      assert(error instanceof PlaytestCommandRejected);
      assert.deepEqual(error.budget, effects);
      return true;
    });
    const [rejected, ended] = h.events.slice(-2);
    assert.deepEqual([rejected.kind, rejected.step, ended.kind, ended.through], ['rejected', 2, 'capture-ended', 2]);
    assert.deepEqual(ended.budget, effects);
    assert.equal(h.store.value.score, 2);
  }
});

test('controller checks UTF-8 frame bytes before input commit and after tick commit', async t => {
  for (const [inputOnly, staged] of [[true, true], [true, false], [false, true], [false, false]]) {
    const limit = playtestFrameBudget(base);
    async function capture(padding) {
      const h = setup(t, store => store.update(draft => { draft.score++; draft.pad = '分🎲' + 'x'.repeat(padding); }), { staged });
      await h.session.send('record', { manual: true });
      const result = h.session.captureStep(inputOnly ? input : { steps: 1 });
      if (!inputOnly) h.tick();
      return { ...h, result };
    }
    const measured = await capture(0);
    await measured.result;
    const { storeCommits, ...frame } = measured.events.find(e => e.kind === 'frame').frame;
    const exact = await capture(limit - bytes(frame));
    await exact.result;
    assert.equal(bytes(exact.events.find(e => e.kind === 'frame').frame), limit);
    const over = await capture(limit - bytes(frame) + 1);
    const budget = { kind: 'frameBytes', limit, actual: limit + 1, step: 1, simulationStep: inputOnly ? 0 : 1,
      storeCommit: inputOnly ? 'aborted' : 'committed' };
    await assert.rejects(over.result, { message: inputOnly ? 'controlled-input-invalid' : 'frame-capacity', budget });
    assert.deepEqual(over.events.at(-1).budget, budget);
    assert.equal(over.events.at(-1).through, 0);
    assert.equal(over.store.value.score, inputOnly ? 0 : 1);
  }
});

test('ordinary capture reports a failed tick, not a pending queue or a lookalike project error', async t => {
  for (const real of [true, false]) {
    const h = setup(t, store => {
      if (!real) throw Error('Controlled effects exceed budget');
      for (let i = 0; i < 65; i++) store.random('enemy');
    }, { workerClock: true });
    const start = await h.session.send('record');
    h.game.input('right', true);
    h.tick();
    const end = h.events.at(-1);
    assert.equal(end.kind, 'capture-ended');
    assert.equal(end.captureId, start.captureId);
    assert.equal(end.reason, 'controlled-step-invalid');
    assert.deepEqual(end.budget, real ? { ...effects, step: 1, simulationStep: 1,
      counts: { ...effects.counts, random: 65, timer: 0 } } : undefined);
  }
});

test('recording keeps the initial budget when a queued write fails after termination', async () => {
  const stale = new PlaytestRecording({ async finish() {} }, 'original');
  assert.equal((await stale.end('controlled-step-invalid', undefined, effects)).budget, undefined);
  for (const conflict of [true, false]) {
    const recorder = new PlaytestRecording({
      async append() { return { through: conflict ? 4 : 2 }; },
      async publish(frame) { if (frame.step === 2) throw Error('publication'); },
      async finish() { throw Error('finalization'); },
    }, 'original');
    recorder.frame({ step: 1 });
    recorder.frame({ step: 2 });
    const done = recorder.end('controlled-step-invalid', undefined, effects);
    assert.equal(recorder.end('recording-failed'), done);
    const result = await done;
    assert.deepEqual(result.budget, effects);
    assert.equal(result.sourceReason, 'controlled-step-invalid');
    assert.equal(result.confirmedThrough, conflict ? 0 : 2);
    assert.equal(result.publishedThrough, conflict ? 0 : 1);
    if (conflict) assert.equal(result.observedHead, 4);
    else {
      assert.match(result.publicationError, /publication/);
      assert.match(result.finalizationError, /finalization/);
    }
  }
});

test('worker clock metadata can exceed the host limit after a successful controller step', async t => {
  for (const declaration of [base, { ...base, version: 2, archiveProtocol: 9, storeHistoryMode: 'dense' }]) {
    const limit = playtestFrameBudget(declaration);
    async function run(size) {
      const h = setup(t, store => store.update(draft => { draft.score++; draft.pad = 'x'.repeat(size); }),
        { declaration, workerClock: true });
      await h.session.send('record', { manual: true });
      const result = h.session.captureStep({ steps: 1 });
      h.tick();
      assert.equal((await result).step, 1);
      assert.equal(h.store.value.score, 1);
      return h.events.find(e => e.kind === 'frame').frame;
    }
    const overhead = bytes(await run(10_000)) - 10_000;
    for (const extra of [0, 1]) {
      const frame = await run(limit - overhead + extra);
      assert.equal(bytes(frame), limit + extra);
      assert.equal(frame.clock.source, 'worker');
      const db = new DatabaseSync(':memory:');
      t.after(() => db.close());
      const archive = PlaytestArchive.create(adaptPlaytestDatabase(db), { ...header, contract: declaration,
        initial: { ...header.initial, store: { score: 0 } } });
      const recorder = new PlaytestRecording({ chunked: true, contractVersion: declaration.version,
        async append(path, frames) { return archive.append(path, frames); }, async finish() {},
      }, 'original');
      recorder.frame(frame);
      const report = await recorder.end();
      assert.equal(report.budget, undefined);
      assert.equal(report.reason, !extra ? 'complete' : declaration.version === 2 ? 'frame-capacity' : 'write-failed');
      assert.equal(report.confirmedThrough, extra ? 0 : 1);
      assert.equal(archive.paths()[0].through, report.confirmedThrough);
    }
  }
});

test('a failed second frame cannot imply that the first was durably recorded', async t => {
  for (const separate of [true, false]) {
    const sqlite = new DatabaseSync(':memory:');
    t.after(() => sqlite.close());
    const db = adaptPlaytestDatabase(sqlite);
    const archive = PlaytestArchive.create(db, header);
    const recorder = new PlaytestRecording({ chunked: true, contractVersion: 1,
      async append(path, frames) { return archive.append(path, frames); },
      async finish(path, reason) { archive.finish(path, reason); },
    }, 'original');
    recorder.frame(frame(1));
    if (separate) assert(await recorder.waitForCommit(1));
    recorder.frame(frame(2, { count: 2, pad: 'x'.repeat(playtestFrameBudget(contract)) }));
    const report = await recorder.end();
    assert.equal(report.reason, 'write-failed');
    assert.equal(report.budget, undefined);
    assert.equal(report.acceptedThrough, 2);
    assert.equal(report.confirmedThrough, separate ? 1 : 0);
    const reopened = PlaytestArchive.open(db);
    assert.equal(reopened.frameTarget('original', report.confirmedThrough).frame.store.count, report.confirmedThrough);
  }
});

test('a rejected command only carries validated measurements from its own request', async t => {
  let receive, pending;
  const session = new PlaytestSession({
    subscribe(fn) { receive = fn; return () => {}; },
    command(packet) { pending = packet; return true; },
  }, 'run');
  t.after(() => session.close());
  const events = [];
  session.subscribe(event => events.push(event));
  const reject = (budget, reason = 'controlled-step-invalid', request = pending.request, step = 2) =>
    receive({ type: 'project', runId: 'run', data: { channel, command: 'capture-step', kind: 'rejected', request, reason, budget, step } });
  const first = session.captureStep({ steps: 1 });
  reject(effects);
  await assert.rejects(first, { budget: effects });
  for (const invalid of [null, { kind: 'effects' }, { ...effects, step: -1 }, { ...effects, simulationStep: 4 },
    { ...effects, actual: 64 }, { ...effects, actual: 66 }, { ...effects, limit: 1 }, { ...effects, limit: { toString: null } },
    { ...effects, step: 4 }, { ...effects, simulationStep: 0 },
    { ...effects, counts: { ...effects.counts, timer: -1, random: 66 } },
    { ...effects, counts: { ...effects.counts, random: 63.5, native: 0.5 } }]) {
    const next = session.captureStep({ steps: 1 });
    reject(effects, 'controlled-step-invalid', 1);
    reject(invalid);
    await assert.rejects(next, { message: 'controlled-step-invalid', budget: undefined });
    assert.equal(events.at(-1).budget, undefined);
  }
  const ordinary = session.captureStep({ steps: 1 });
  reject(effects, 'capture-step-unavailable');
  await assert.rejects(ordinary, { message: 'capture-step-unavailable', budget: undefined });
  assert.equal(events.length, pending.request);
  receive({ type: 'project', runId: 'run', data: { channel, kind: 'capture-ended', reason: 'controlled-step-invalid',
    through: 1, budget: effects } });
  assert.equal(events.at(-1).budget, undefined);
});

test('protocol 9 on v1 measures a full MiB before committing an input-only frame', async t => {
  const declaration = { ...base, archiveProtocol: 9 };
  const limit = 1024 * 1024;
  const h = setup(t, store => store.update(draft => { draft.pad = '字'.repeat(Math.ceil(limit / 3)); }), { declaration });
  await h.session.send('record', { manual: true });
  await assert.rejects(h.session.captureStep(input), error => {
    assert.equal(error.budget.limit, limit);
    assert(error.budget.actual > limit);
    assert.equal(error.budget.storeCommit, 'aborted');
    return true;
  });
  assert.equal(h.store.value.pad, undefined);
});
