import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { parsePlaytestActions } from '../../../scripts/playtest-action-script.mjs';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { ControlledPlaytestStore, PlaytestController, validPlaytestFrame, validPlaytestCheckpointFields,
  validPlaytestStep, playtestPointerRoot, assertPlaytestPointerFrame } from '../dist/playtest/game.js';
import { PlaytestSession } from '../dist/playtest/session.js';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';
import { createPhysicalInputSource } from '../dist/browser/dedicated/worker-input-samples.js';
import { contract, createPortableFixture } from './fixtures/portable-record.mjs';

const legacy = { ...contract, pointers: true, inputFrames: true, checkpointTakeover: true };
const project = { ...legacy, version: 2, archiveProtocol: 9, storeHistoryMode: 'dense' };
const map = { keys: {}, canvasPointers: true };
const point = (id, phase = 'down', x = 0.4) => ({ device: 'touch', id, phase, x, y: 0.2 });
const input = (...pointers) => ({ steps: 1, inputOnly: true, inputTimeMs: 0, pointers });
const pointerEffect = value => ({ kind: 'external', name: 'playtest-pointer', value });

function launch(t, contract = project) {
  const owner = {}, events = [];
  let listener;
  const worker = createWorkerPlaytest('capture', {
    status: () => ({ identity: owner, ready: true }), startupComplete: () => true,
    post(data) { listener({ type: 'project', runId: 'test', data }); return true; },
  });
  const session = new PlaytestSession({
    subscribe(fn) { listener = fn; return () => {}; },
    command: data => worker.command(data, (_, message) => game.command(message)),
  }, 'test');
  t.after(() => session.close());
  const store = new ControlledPlaytestStore(contract.stateVersion, { down: 0, up: 0, cancel: 0, clicks: 0, inside: {} });
  const game = new PlaytestController({
    store, contract, inputMap: map, staged: {}, pause() {}, advance() {},
    applyInput() {
      for (const { phase, id, x } of store.pointerEvents()) store.commitChange('pointer', d => {
        if (phase !== 'move') d[phase]++;
        if (phase === 'down') d.inside[id] = x < 0.5;
        if (phase === 'up' && d.inside[id] && x < 0.5) d.clicks++;
        if (phase === 'up' || phase === 'cancel') delete d.inside[id];
      });
    },
    restore: { validate: () => true, rebuild: () => true, present() {} },
    observe: () => ({ native: {}, assertions: { reached: true } }),
    publish(data) {
      const sent = worker.event(data, '', owner);
      if (data.afterDraw) queueMicrotask(() => worker.rendered(1, 1, 1));
      return sent;
    },
  });
  session.subscribe(event => events.push(event));
  game.ready();
  game.postStep({ physicsFrame: 1, iteration: 1, rendersBeforeStep: 0 });
  return { worker, session, game, store, initial: events[0].initial, frames: () => events.filter(e => e.kind === 'frame').map(e => e.frame) };
}

async function fixture(t, source) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sql = adaptPlaytestDatabase(db);
  const writer = await createPortableFixture(sql, 9, { contract: project, initial: source.initial });
  const frames = source.frames();
  for (let i = 0; i < frames.length; i += 32) writer.append('original', frames.slice(i, i + 32));
  writer.finish('original', 'complete');
  const archive = PlaytestArchive.open(sql);
  await archive.validatePortable();
  return { archive, sql };
}

async function restore(t, archive, step) {
  const copy = launch(t);
  const target = archive.frameTarget('original', step);
  await copy.session.restore(target.frame, archive.paths()[0].through,
    (first, last) => archive.checkedReplayFrames('original', first, last),
    { history: archive.checkpointStoreHistory('original', step) });
  return { ...copy, target };
}

for (const id of [-7, 0, 65535, 65536, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER])
  test('script touch ' + id + ' survives a re-press, reopen and handoff', async t => {
    const source = launch(t);
    const { steps } = parsePlaytestActions({ steps: [input(point(id)), input(point(id, 'down', 0.3)), input(point(id, 'up'))] });
    await source.session.send('record', { manual: true });
    for (const advance of steps) await source.session.captureStep(advance);
    const { archive } = await fixture(t, source);
    const { session, target, frames } = await restore(t, archive, 2);
    assert.deepEqual(target.frame.pointers, steps[1].pointers);
    const handoff = { manual: true, inputHandoff: 'script', step: 2, positionId: 0 };
    await assert.rejects(session.send('takeover', { ...handoff, positionId: 1 }));
    const ack = await session.send('takeover', handoff);
    const binding = { fromStep: 2, takeoverRequest: ack.request };
    await assert.rejects(session.captureStep(steps[2], { ...binding, takeoverRequest: ack.request - 1 }), /stale-capture/);
    for (const phase of ['move', 'up', 'cancel'])
      await assert.rejects(session.captureStep(input(point(id, 'up'), point(11, phase)), binding), /invalid-pointer-sequence/);
    assert.equal(frames().length, 0);
    const receipt = await session.captureStep(steps[2], binding);
    await assert.rejects(session.captureStep(steps[0], binding), /stale-step/);
    await session.captureStep(steps[0], { ...binding, fromStep: receipt.step });
    const [child] = frames();
    assert.deepEqual(child.store, { down: 2, up: 1, cancel: 0, clicks: 1, inside: {} });
    assert.deepEqual(child.effects, [pointerEffect(point(id, 'up'))]);

    const canceled = await restore(t, archive, 2);
    const { request } = await canceled.session.send('takeover', handoff);
    await canceled.session.captureStep(input(point(id, 'cancel')), { fromStep: 2, takeoverRequest: request });
    const [cancel] = canceled.frames();
    assert.deepEqual(cancel.pointers, []);
    assert.deepEqual(cancel.store, { down: 2, up: 0, cancel: 1, clicks: 0, inside: {} });

    archive.forkAndAppendFirst('child', 'original', 2, child, undefined, target.frameId);
    archive.finish('child', 'complete');
    await archive.validatePortable();
    assert.deepEqual(archive.frameTarget('child', 3).frame.store, archive.frameTarget('original', 3).frame.store);
  });

test('only v2 manual touch can replace a press, even at the eight-pointer limit', async t => {
  const { session, frames } = launch(t);
  await session.send('record', { manual: true });
  await session.captureStep(input(...Array.from({ length: 8 }, (_, id) => point(id, 'down', 0.8))));
  await session.captureStep(input(point(7)));
  await assert.rejects(session.captureStep(input(point(8))), /invalid-pointer-sequence/);
  await session.captureStep(input(point(7, 'up')));
  assert.equal(frames().at(-1).store.clicks, 1);
  const mouse = { ...point(0), device: 'mouse' };
  await session.captureStep(input(mouse));
  await assert.rejects(session.captureStep(input(mouse)), /invalid-pointer-sequence/);
  for (const bad of [point(1.2), point(2 ** 53), { ...mouse, id: 1 }])
    assert.throws(() => parsePlaytestActions({ steps: [input(bad)] }));
  const old = launch(t, legacy);
  await old.session.send('record', { manual: true });
  await old.session.captureStep(input(point(1)));
  await assert.rejects(old.session.captureStep(input(point(1))));
  const [first] = old.frames();
  for (const id of [-7, 65536]) {
    assert.equal(validPlaytestStep(input(point(id))), false);
    await assert.rejects(old.session.captureStep(input(point(id))));
    const events = [pointerEffect(point(id))];
    assert.equal(validPlaytestFrame({ ...first, pointers: [point(id)] }, legacy, 1), false);
    assert.equal(validPlaytestFrame({ ...first, effects: events }, legacy, 1), false);
    assert.equal(validPlaytestCheckpointFields({ ...first, checkpoint: { ...first.checkpoint, pending: events } }, legacy), false);
  }
});

test('ordinary takeover cancels inherited touches by their logical IDs and a missing release cannot fork', async t => {
  const source = launch(t);
  await source.session.send('record', { manual: true });
  await source.session.captureStep(input(point(-7), point(65536)));
  const { archive } = await fixture(t, source);
  const { session, target, frames } = await restore(t, archive, 1);
  await session.send('takeover', { manual: true, step: 1 });
  await session.captureStep(input());
  const [child] = frames();
  assert.deepEqual(child.pointers, []);
  assert.deepEqual(child.effects, [-7, 65536].map(id => pointerEffect(point(id, 'cancel'))));
  const broken = { ...child, effects: child.effects.slice(1) };
  assert.throws(() => archive.forkAndAppendFirst('bad', 'original', 1, broken, undefined, target.frameId), /pointer sequence/);
  assert.equal(archive.paths().length, 1);
});

test('audit crosses frame pages and never applies pending input early', async t => {
  const source = launch(t);
  await source.session.send('record', { manual: true });
  await source.session.captureStep(input());
  await source.session.captureStep(input(point(-7)));
  for (let i = 3; i <= 130; i++) await source.session.captureStep(input());
  const [first] = source.frames();
  first.checkpoint.pending = [pointerEffect(point(-7))];
  assert.equal(playtestPointerRoot(first), false);
  assertPlaytestPointerFrame(project, source.initial, first);
  const { sql } = await fixture(t, source);
  for (const steps of ['129', '128,129']) {
    sql.exec("UPDATE frames SET json=json_set(json,'$.pointers[0].id',33) WHERE step IN (" + steps + ')');
    await assert.rejects(PlaytestArchive.open(sql).validatePortable(), /pointer sequence/);
  }
});

test('physical input uses device slots and a rejected packet does not consume slot zero', async t => {
  const { worker, game, session, frames } = launch(t);
  const { captureId } = await session.send('record', { manual: false });
  const send = packet => worker.physicalInput(captureId, packet, (_, event, admit) => admit() && game.command(event));
  const batches = [];
  const source = createPhysicalInputSource(batch => batches.push(batch), () => 150, 'source-a');
  source.begin(1);
  source.activate(1, captureId, map);
  for (const pointerId of [-7, Number.MAX_SAFE_INTEGER])
    source.event('pointerdown', { pointerId, pointerType: 'touch', normalizedX: 0.5, normalizedY: 0.2 }, true);
  const [handoff, first, second] = batches;
  assert.equal(send(handoff), true);
  for (const pointerId of [-7, 8, 65536, Number.MAX_SAFE_INTEGER]) {
    const forged = structuredClone(first);
    forged.samples[0].pointerId = pointerId;
    assert.equal(send(forged), false);
  }
  assert.equal(send(first), true);
  assert.equal(send(second), true);
  game.postStep({ physicsFrame: 1, iteration: 1, rendersBeforeStep: 0 });
  game.advance(1 / 60);
  game.postStep({ physicsFrame: 2, iteration: 2, rendersBeforeStep: 0 });
  assert.deepEqual(frames().at(-1).pointers.map(p => p.id), [0, 1]);
  await session.send('pause-capture', { captureId });
  const live = id => session.send('capture-input-frame', { captureId, advance: { ...input(point(id)), inputTimeMs: 5000 } });
  await assert.rejects(live(-7));
  await assert.rejects(live(0));
  await live(2);
});
