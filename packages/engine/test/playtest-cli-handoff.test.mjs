import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compileFunction } from 'node:vm';
import { buildPlaytestNativeDriver } from '../../../scripts/playtest-browser-build.mjs';
import { recordNativePlaytest, verifyNativePlaytest } from '../../../scripts/playtest-native-run.mjs';
import { packProject } from '../../project-tools/dist/pck.js';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { ControlledPlaytestStore, PlaytestController } from '../dist/playtest/game.js';
import { createPortableFixture, frame } from './fixtures/portable-record.mjs';

test('CLI rejects invalid handoffs before creating a branch or dry-run copy', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-handoff-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
  const run = (operation, ...args) => promisify(execFile)(process.execPath, [cli, operation, 'source.godotrecord', ...args], { cwd: directory });
  await writeFile(path.join(directory, 'keys.json'), JSON.stringify({ actions: [{ key: 'Space', holdSteps: 1 }] }));
  await assert.rejects(run('branch', '--input', 'keys.json', '--out', 'new.godotrecord', '--input-handoff', 'script'), /requires manual steps/);
  await assert.rejects(run('step', '--ms', '16', '--dry-run', '--input-handoff', 'auto'), /--input-handoff script requires/);
  await assert.rejects(run('step', '--ms', '16', '--dry-run', '--input-handoff', 'script', '--from', '0'), /nonzero frame/);
  assert.deepEqual(await readdir(directory), ['keys.json']);

  // An omitted --from selects the checked-out branch, which can still be at the initial frame.
  const database = new DatabaseSync(path.join(directory, 'source.godotrecord'));
  try {
    const archive = await createPortableFixture(adaptPlaytestDatabase(database));
    archive.append('original', [frame(1)]);
    archive.finish('original', 'complete');
    archive.createAndCheckoutBranch('start', { timeline: 'original', frameId: archive.frameTarget('original', 0).frameId });
  } finally { database.close(); }
  await assert.rejects(run('step', '--ms', '16', '--dry-run', '--input-handoff', 'script'), /nonzero frame/);
  assert.equal((await readdir(directory)).includes('source.godotrecord.swp'), false);
});

const contract = { version: 1, stateVersion: 'native', tickRate: 60, actions: ['increment'], assertions: { reached: 'target' },
  storage: true, checkpointVersion: 1, checkpointTakeover: true, historyRequirement: { commits: 1 } };
const loadDriver = compileFunction(Buffer.from(await buildPlaytestNativeDriver()).toString(), ['module', 'require']);

// Exercise the actual bundled driver, session and controller with in-memory files and a synchronous physics clock.
async function native(options, source = [], change = event => event, game = () => ({})) {
  const config = { contract, target: source.length, expected: source.at(-1), framesDirectory: 'frames', first: 1, ...options };
  const commands = [], captured = [];
  let opened = false;
  const files = { config: JSON.stringify(config), 'frames/0.json': JSON.stringify(source) };
  const module = {};
  const godot = {
    Node: class {}, DisplayServer: { get_name: () => 'headless' }, OS: { get_environment: () => 'config' },
    FileAccess: { get_file_as_string: name => files[name], ModeFlags: {},
      open() {
        opened = true;
        return { store_line: text => captured.push(JSON.parse(text)), get_error: () => 0, close() {} };
      } },
  };
  const native_runtime = { playtestHit: (x, y) => JSON.stringify({
    point: { x: x * 200, y: y * 100 }, viewport: { x: 200, y: 100 }, target: { path: '/root/Front', type: 'Button' },
  }) };
  loadDriver(module, name => name === 'godot' ? godot : { internal: { native_runtime } });
  const driver = new module.exports.default();
  let result;
  driver.finish = output => { result = output; };
  const store = new ControlledPlaytestStore('native', { count: 0 }, undefined, { storage: {} });
  const controller = new PlaytestController({
    contract, store, staged: {}, pause() {}, restore: { validate: () => true, rebuild() {}, present() {} },
    observe: state => ({ native: {}, assertions: { reached: state.count >= 2 } }),
    advance: (_step, _input, held) => { if (held.has('increment')) store.update(draft => { draft.count++; }); },
    ...game(store),
    publish(event) { driver.deliver?.(change(event)); return true; },
  });
  const clock = { physicsFrame: 1, iteration: 1, rendersBeforeStep: 0 };
  controller.ready();
  controller.postStep(clock);
  driver.binding = { receivePlaytestCommand(value) {
    commands.push(value);
    controller.command(value);
    for (let i = 0; controller.budget() && i < 120; i++) { controller.advance(1 / 60); controller.postStep(clock); }
    return true;
  } };
  try { await driver.verify({}); }
  catch (error) { result = { ok: false, reason: error.message }; }
  finally { driver.session.close(); }
  return { result, commands, captured, opened };
}

const release = { action: 'increment', pressed: false };
async function fixture() {
  const recording = await native({ initialStorage: { level: 1 }, advances: [{ steps: 1, input: [{ ...release, pressed: true }] }] });
  assert.equal(recording.result.ok, true);
  assert.equal(recording.commands.find(c => c.command === 'record').compareCommits, true);
  const source = recording.captured;
  const options = { initial: recording.result.initial, inputHandoff: 'script', advances: [
    { steps: 5, until: { path: '/count', equals: 2 } }, { steps: 1, input: [release] },
  ] };
  const database = new DatabaseSync(':memory:');
  try {
    const archive = await createPortableFixture(adaptPlaytestDatabase(database), undefined, { contract, initial: options.initial });
    archive.append('original', source);
    archive.finish('original', 'complete');
    const { frameId, frame } = archive.frameTarget('original', 1);
    return { options, source, checkpoint: { checkpoint: frame, expectedFrameId: frameId,
      history: archive.checkpointStoreHistory('original', 1, frameId) } };
  } finally { database.close(); }
}

test('native handoff never retries a checkpoint identity error as a prefix replay', async () => {
  const { options, source, checkpoint } = await fixture();
  const wrong = { ...checkpoint, expectedFrameId: crypto.randomUUID() };
  const { result, commands, captured } = await native({ ...options, ...wrong }, source);
  assert.equal(result.ok, false);
  assert.match(result.reason, /invalid-checkpoint-history/);
  assert.equal(result.checkpointFailed, false);
  assert(!commands.some(c => ['restore-checkpoint', 'prepare', 'takeover'].includes(c.command)));
  assert.deepEqual(captured, []);
});

test('native script handoff uses the actual until receipt after both strict replay and direct checkpoint recovery', async () => {
  const { options, source, checkpoint } = await fixture();
  for (const restore of [false, true]) {
    const { result, commands, captured } = await native({ ...options, ...(restore && checkpoint) }, source);
    assert.equal(result.ok, true);
    assert.equal(result.event.kind, restore ? 'ack' : 'parked');
    if (restore) {
      assert.equal(result.event.command, 'restore-checkpoint');
      assert.equal(result.event.frame, undefined);
      assert.equal(result.checkpointReadback, 1);
    } else assert.deepEqual(commands.find(c => c.command === 'source').frames[0].storeCommits, source[0].storeCommits);
    assert.equal(commands.find(c => c.command === (restore ? 'restore-checkpoint' : 'prepare')).compareCommits, true);
    const takeover = commands.find(c => c.command === 'takeover');
    assert.deepEqual([takeover.compareCommits, takeover.inputHandoff, takeover.step, takeover.positionId], [true, 'script', 1, 0]);
    assert.deepEqual(commands.filter(c => c.command === 'capture-step').map(c => [c.fromStep, c.takeoverRequest]),
      [[1, takeover.request], [2, takeover.request]]);
    assert.equal(commands.at(-1).takeoverRequest, takeover.request);
    assert.deepEqual(captured.map(frame => [frame.step, frame.store.count, frame.input]), [[2, 2, []], [3, 2, [release]]]);
  }
  const ordinary = await native({ initial: options.initial, advances: [{ steps: 1 }] }, source);
  assert.deepEqual(ordinary.captured[0].input, [{ ...release, cause: 'takeover' }]);
  assert.equal(ordinary.commands.at(-1).takeoverRequest, undefined);
});

test('native writes negotiate before seeding storage and old drivers still allow read-only playback', async () => {
  const { options, source } = await fixture();
  const old = event => event.command === 'describe' ? { ...event, compareCommits: undefined, inputHandoff: undefined } : event;
  for (const [fields, reason] of [
    [{ compareCommits: undefined }, 'store-commit-comparison-unavailable'],
    [{ inputHandoff: undefined }, 'input-handoff-unavailable'],
    [{ storeHistoryDurationMs: 5 }, 'store-history-duration-mismatch'],
  ]) {
    const { result, commands } = await native({ ...options, storeHistoryDurationMs: 10000 }, source, event => ({ ...event, ...fields }));
    assert.equal(result.reason, reason);
    assert.deepEqual(commands.map(c => c.command), ['describe']);
  }
  const { result, commands } = await native({ initial: options.initial }, source, old);
  assert.equal(result.ok, true);
  assert.equal(commands.find(c => c.command === 'source').frames[0].storeCommits, undefined);
  const ignored = await native({ initialStorage: { level: 1 }, advances: options.advances }, [], event =>
    event.command === 'describe' ? { ...event, initial: { ...event.initial, storage: {} } } : event);
  assert.match(ignored.result.reason, /storage differs after seeding/);
  assert.deepEqual(ignored.commands.map(c => c.command), ['describe', 'seed-storage', 'describe']);
});

test('native fallback requires a pre-install refusal and never masks a failed receipt or divergent commit', async () => {
  const { options, source, checkpoint } = await fixture();
  const preflight = await native({ ...options, checkpoint: source[0] }, source);
  assert.equal(preflight.result.checkpointFailed, true);
  assert.equal(preflight.commands.some(c => c.command === 'restore-checkpoint'), false);
  const unconfirmed = await native({ ...options, ...checkpoint }, source, event =>
    event.command === 'restore-checkpoint' ? { ...event, compareCommits: undefined } : event);
  assert.equal(unconfirmed.result.ok, false);
  assert.equal(unconfirmed.result.checkpointFailed, false);
  assert.deepEqual(unconfirmed.captured, []);
  const noHandoff = await native(options, source, event => event.command === 'takeover' ? { ...event, inputHandoff: undefined } : event);
  assert.equal(noHandoff.result.reason, 'playtest-capability-unconfirmed');
  assert.deepEqual(noHandoff.captured, []);
  const stale = await native({ ...options, inputHandoff: undefined }, source, event =>
    event.command === 'takeover' ? { ...event, positionId: 1 } : event);
  assert.match(stale.result.reason, /recording boundary/);
  assert.deepEqual(stale.captured, []);
  source[0].storeCommits[0].reason = 'different';
  const diverged = await native(options, source);
  assert.equal(diverged.result.ok, false);
  assert.equal(diverged.result.event.step, 1);
  assert.deepEqual(diverged.result.event.differences, ['storeCommits.reason-0']);
  assert.equal(diverged.commands.some(c => c.command === 'takeover'), false);
});

const waitFor = (equals, steps = 3, path = '/count') => ({ steps, until: { path, equals } });
const missing = waitFor(null, 3, '/missing');
const missingAt = index => ({ code: 'path_missing', index, path: '/missing' });

test('native checks the entire script before opening a transcript or starting a zero-step request', async () => {
  for (const invalid of [
    { input: [{ action: 'unknown', pressed: true }] }, { inputTimeMs: 0 }, { deltaMs: 16 },
    { pointers: [{ device: 'mouse', phase: 'down', id: 0, x: 0, y: 0 }] }, { storage: [{ op: 'clear-all' }] },
  ]) {
    const { result, commands, opened } = await native({ advances: [missing, { steps: 1, ...invalid }] });
    assert.equal(result.ok, false);
    assert.equal(opened, false);
    assert.deepEqual(commands.map(c => c.command), ['describe']);
  }
});

test('native zero-step scripts leave the seeded initial state and recovered held inputs untouched', async () => {
  const { options, source, checkpoint } = await fixture();
  for (const [start, frames, count] of [
    [{ initialStorage: { level: 1 } }, [], 0], [options, source, 1], [{ ...options, ...checkpoint }, source, 1],
  ]) {
    for (const fail of [false, true]) {
      const advances = [waitFor(count), ...(fail ? [missing, { steps: 1 }] : [waitFor(count)])];
      const { result, commands, opened } = await native({ ...start, advances }, frames);
      assert.equal(result.ok, true, result.reason);
      assert.equal(result.empty, true);
      assert.equal(result.captureReason, fail ? 'state-condition-not-met' : 'complete');
      assert.deepEqual(result.diagnostics, fail ? missingAt(1) : undefined);
      assert.equal(result.capturedThrough, undefined);
      assert.equal(opened, false);
      assert.ok(!commands.some(c => ['record', 'takeover', 'capture-step', 'end-recording'].includes(c.command)));
    }
  }
});

test('native condition batches stop at the limit, skip settled waits and preserve the real failure index', async () => {
  const { options, source, checkpoint } = await fixture();
  for (const start of [options, { ...options, ...checkpoint }]) {
    const advances = [waitFor(1), waitFor(121, 120), waitFor(121),
      { ...waitFor(121), input: [release] }, waitFor(121), missing, { steps: 1 }];
    const { result, commands, captured } = await native({ ...start, advances }, source);
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.captureReason, 'state-condition-not-met');
    assert.deepEqual(result.diagnostics, missingAt(5));
    assert.equal(result.capturedThrough, 122);
    assert.equal(captured.length, 121);
    assert.deepEqual(captured.at(-1).input, [release]);
    assert.deepEqual(captured.at(-1).held, []);
    assert.equal(captured.at(-1).store.count, 121);
    assert.deepEqual(commands.filter(c => c.command === 'capture-step').map(c => c.fromStep), [1, 121]);
    assert.equal(commands.at(-1).command, 'end-recording');
  }
});

test('native retains a settled frame when a field disappears after advancing', async () => {
  const advances = [waitFor(0), waitFor(3), { steps: 1 }];
  const { result, commands, captured } = await native({ advances }, [], undefined, store => ({
    advance: () => store.update(draft => { delete draft.count; }),
  }));
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.captureReason, 'state-condition-not-met');
  assert.deepEqual(result.diagnostics, { code: 'path_missing', index: 1, path: '/count' });
  assert.equal(captured.length, 1);
  assert.equal(commands.at(-1).command, 'end-recording');
});

test('native delta alone permits a zero-step wait, while explicit input times require delivery', async () => {
  const advances = [{ ...waitFor(0), deltaMs: 16 },
    ...[0, 80].map(inputTimeMs => ({ ...waitFor(0, 1), inputTimeMs, inputOnly: true }))];
  const { result, commands, captured } = await native({ advances }, [], undefined, () => ({
    contract: { ...contract, inputFrames: true, variableDelta: true },
    setPhysicsTimeScale() { assert.fail('A satisfied wait changed the physics time scale'); },
  }));
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.captureReason, 'complete');
  assert.deepEqual(captured.map(f => [f.inputTimeMs, f.simulationStep]), [[0, 0], [80, 0]]);
  assert.equal(commands.filter(c => c.command === 'capture-step').length, 2);
});

test('native counts a single input-only action before testing its condition, ignoring fabricated match flags', async () => {
  const notEqual = equals => ({ steps: 3, until: { path: '/count', equals, not: true } });
  for (const [wait, success] of [[waitFor(0), false], [waitFor(1), true], [notEqual(0), true], [notEqual(1), false]]) {
    let deliveries = 0;
    const input = [{ ...release, pressed: true }, release];
    const advances = [waitFor(0), { ...wait, steps: 1, inputOnly: true, input }, wait];
    const { result, commands, captured } = await native({ advances }, [], event =>
      event.command === 'capture-step' ? { ...event, matched: !success } : event, store => ({
      contract: { ...contract, inputFrames: true },
      applyInput: (_step, edges) => {
        deliveries++;
        store.update(draft => { draft.count += edges.filter(edge => edge.pressed).length; });
      },
    }));
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.captureReason, success ? 'complete' : 'state-condition-not-met');
    assert.equal(deliveries, 1);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].simulationStep, 0);
    assert.equal(captured[0].store.count, 1);
    assert.deepEqual(captured[0].held, []);
    assert.equal(commands.filter(c => c.command === 'capture-step').length, 1);
    assert.equal(commands.at(-1).command, 'end-recording');
  }
});

test('native rejects contradictory receipts, wrong or missing frames and unconfirmed stops on both recovery paths', async () => {
  const { options, source, checkpoint } = await fixture();
  for (const start of [options, { ...options, ...checkpoint }]) {
    for (const change of [
      e => e.command === 'capture-step' ? { ...e, reason: 'path_missing' } : e,
      e => e.command === 'capture-step' ? { ...e, step: 1 } : e,
      e => e.command === 'capture-step' ? { ...e, step: 3 } : e,
      e => e.kind === 'frame' ? undefined : e,
      e => e.kind === 'frame' ? { ...e, frame: { ...e.frame, step: 3 } } : e,
      e => e.kind === 'frame' ? { ...e, frame: { ...e.frame, store: { count: 1 } } } : e,
      e => e.command === 'end-recording' ? { ...e, step: 1 } : e,
    ]) {
      const { result } = await native({ ...start, advances: [waitFor(2)] }, source, change);
      assert.equal(result.ok, false, String(change));
      assert.equal(result.capturedThrough, undefined);
    }
  }
});

// Supply real in-memory driver receipts through the native process boundary, then perturb the evidence.
test('native host verifies zero-step receipts before bypassing publication and transcript consumption', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-native-receipt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const godot = path.join(directory, 'receipt.mjs');
  const reply = path.join(directory, 'reply.json');
  await writeFile(godot, `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('4.8.stable.custom_build'); process.exit(0); }
const config = JSON.parse(readFileSync(process.env.GODOTAI_NATIVE_PLAYTEST_CONFIG));
const { result, transcript, exitCode } = JSON.parse(readFileSync(${JSON.stringify(reply)}));
writeFileSync(config.result, JSON.stringify(result));
if (transcript !== undefined) writeFileSync(config.capturedFrames, transcript);
process.exitCode = exitCode;
`, { mode: 0o755 });
  const answer = (result, transcript, exitCode = 0) => writeFile(reply, JSON.stringify({ result, transcript, exitCode }));
  const { pack } = packProject(new Map([['project.godot', Buffer.from('fixture')]]));
  const noPublish = () => assert.fail('An empty capture must not start a write');
  const record = advances => recordNativePlaytest(pack, { godot, advances }, noPublish);
  const advances = [waitFor(0)];
  const { result } = await native({ advances });
  await answer(result);
  const newer = packProject(new Map([['project.godot', Buffer.from('fixture')]]), { engineVersion: [4, 8, 1] });
  await assert.rejects(recordNativePlaytest(newer.pack, { godot, advances }, noPublish), /does not match the pack version 4\.8\.1/);
  const empty = await record(advances);
  assert.equal(empty.ok, false);
  assert.equal(empty.reason, 'no-new-frames');
  assert.equal(empty.execution.backend, 'native');
  for (const key of ['out', 'acceptedThrough', 'committedThrough']) assert.ok(!(key in empty));
  await assert.rejects(record([{ steps: 1 }]), /zero-step result/);
  await assert.rejects(record([waitFor(1)]), /zero-step result/);
  await answer(result, '');
  await assert.rejects(record(advances), /Unexpected native capture transcript/);
  await answer({ ...result, capturedThrough: 0 });
  await assert.rejects(record(advances), /zero-step baseline/);
  await answer(result, undefined, 1);
  await assert.rejects(record(advances), /did not close cleanly/);
  const absent = [waitFor(0), missing];
  const failed = await native({ advances: absent });
  await answer(failed.result);
  assert.deepEqual((await record(absent)).diagnostics, missingAt(1));
  await answer({ ...failed.result, diagnostics: missingAt(0) });
  await assert.rejects(record(absent), /zero-step result/);

  const delivered = [waitFor(0), { ...missing, input: [{ ...release, pressed: true }] }, { steps: 1 }];
  const partial = await native({ advances: delivered });
  assert.equal(partial.captured.length, 1);
  const consume = (run, capture) => {
    assert.equal(run.reason, 'state-condition-not-met');
    assert.deepEqual(run.diagnostics, missingAt(1));
    return capture(frames => assert.deepEqual(frames, partial.captured));
  };
  await answer(partial.result, JSON.stringify(partial.captured[0]) + '\n');
  assert.equal(await recordNativePlaytest(pack, { godot, advances: delivered }, consume), 1);
  await answer(partial.result, '');
  await assert.rejects(recordNativePlaytest(pack, { godot, advances: delivered }, consume), /transcript is incomplete/);

  const { options, source, checkpoint } = await fixture();
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  const archive = await createPortableFixture(adaptPlaytestDatabase(database), undefined, { contract, initial: options.initial });
  archive.append('original', source);
  archive.finish('original', 'complete');
  // The portable fixture's pack is a text placeholder. Supply a PCK for the host's version check.
  const read = archive.asset.bind(archive);
  archive.asset = async name => name.startsWith('packs/') ? { ...await read(name), bytes: pack } : read(name);
  for (const takeoverCheckpoint of [false, true]) {
    const steps = [waitFor(1), missing];
    const run = await native({ ...options, ...(takeoverCheckpoint && checkpoint), advances: steps }, source);
    const verify = () => verifyNativePlaytest(archive, { godot, advances: steps, takeoverCheckpoint, acceptFrames: noPublish });
    await answer(run.result);
    const report = await verify();
    assert.equal(report.ok, true);
    assert.equal(report.empty, true);
    assert.equal(report.captureReason, 'state-condition-not-met');
    assert.deepEqual(report.diagnostics, missingAt(1));
    assert.ok(!('committedThrough' in report));
    assert.equal(report.recoveryEvidence.takeover, 'unconfirmed');
    assert.equal(report.recoveryEvidence.targetReadback.kind, takeoverCheckpoint ? 'checkpoint' : 'replay');
    await answer({ ...run.result, event: undefined });
    await assert.rejects(verify(), /zero-step (replay|checkpoint)/);
  }
});

test('native initial observation draws once, never advances and rejects incomplete evidence', async () => {
  const { options: { initial } } = await fixture();
  const hit = { x: 0.25, y: 0.5 };
  const { result, commands, captured, opened } = await native({ initial, hit });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.hit.target.path, '/root/Front');
  assert.equal(result.event.step, 0);
  assert.equal(result.event.afterDraw, true);
  assert.equal(opened, false);
  assert.deepEqual(captured, []);
  assert.deepEqual(commands.filter(c => c.command !== 'describe').map(c => c.command), ['seed-storage', 'view-frame']);
  assert.match((await native({ initial })).result.reason, /recorded frame/);
  assert.match((await native({ initial, screenshot: 'test.png' })).result.reason, /graphical/);
  const failed = await native({ initial, hit }, [], event =>
    event.command === 'view-frame' ? { ...event, afterDraw: undefined } : event);
  assert.equal(failed.result.ok, false);
  assert.equal(failed.result.hit, undefined);
  const unsupported = await native({ initial, hit }, [], undefined, () => ({ restore: { validate: () => false, rebuild() {}, present() {} } }));
  assert.equal(unsupported.result.ok, false);
  assert.equal(unsupported.result.hit, undefined);
});
