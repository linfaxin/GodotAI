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
async function native(options, source = [], change = event => event) {
  const config = { contract, target: source.length, expected: source.at(-1), framesDirectory: 'frames', first: 1, ...options };
  const commands = [], captured = [];
  const files = { config: JSON.stringify(config), 'frames/0.json': JSON.stringify(source) };
  const module = {};
  const godot = {
    Node: class {}, DisplayServer: { get_name: () => 'headless' }, OS: { get_environment: () => 'config' },
    FileAccess: { get_file_as_string: name => files[name], ModeFlags: {},
      open: () => ({ store_line: text => captured.push(JSON.parse(text)), get_error: () => 0, close() {} }) },
  };
  loadDriver(module, name => name === 'godot' ? godot : { internal: {} });
  const driver = new module.exports.default();
  let result;
  driver.finish = output => { result = output; };
  const store = new ControlledPlaytestStore('native', { count: 0 }, undefined, { storage: {} });
  const controller = new PlaytestController({
    contract, store, staged: {}, pause() {}, restore: { validate: () => true, rebuild() {}, present() {} },
    observe: state => ({ native: {}, assertions: { reached: state.count >= 2 } }),
    advance: (_step, _input, held) => { if (held.has('increment')) store.update(draft => { draft.count++; }); },
    publish(event) { driver.deliver?.(change(event)); return true; },
  });
  const clock = { physicsFrame: 1, iteration: 1, rendersBeforeStep: 0 };
  controller.ready();
  controller.postStep(clock);
  driver.binding = { receivePlaytestCommand(value) {
    commands.push(value);
    controller.command(value);
    for (let i = 0; controller.budget() && i < 8; i++) { controller.advance(1 / 60); controller.postStep(clock); }
    return true;
  } };
  try { await driver.verify({}); }
  catch (error) { result = { ok: false, reason: error.message }; }
  finally { driver.session.close(); }
  return { result, commands, captured };
}

const release = { action: 'increment', pressed: false };
async function fixture() {
  const recording = await native({ initialStorage: { level: 1 }, advances: [{ steps: 1, input: [{ ...release, pressed: true }] }] });
  assert.equal(recording.result.ok, true);
  assert.equal(recording.commands.find(c => c.command === 'record').compareCommits, true);
  const source = recording.captured;
  const options = { initial: recording.result.initial, inputHandoff: 'script', advances: [
    { steps: 5, until: { field: '/count', equals: 2 } }, { steps: 1, input: [release] },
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
