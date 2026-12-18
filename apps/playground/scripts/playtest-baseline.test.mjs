import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveOf, checkpoint, denseProject, driver } from '../../../packages/engine/test/fixtures/strict-history.mjs';
import { confirmsPlaytestPosition, readPlaytestBaseline } from '../src/playtest-preview-context.ts';

const header = { contract: { version: 1, stateVersion: 'test', storage: true, tickRate: 60,
  assertions: { score: 'target' }, actions: ['up'], historyRequirement: 'full' }, storeHistoryDurationMs: 10_000 };
const saved = { score: 12 };
function preview(patch, skipSeed = false) {
  const calls = [];
  let storage = { score: 0 };
  return { calls, async send(command, input) {
    calls.push(command);
    if (command === 'seed-storage') {
      if (!skipSeed) storage = input.storage;
      return { step: 0 };
    }
    return { ...header, step: 0, controlled: true, recording: 'eligible', takeoverValidation: true,
      compareCommits: true, inputHandoff: 'script', initial: { store: {}, assertions: { score: false }, native: {}, storage },
      ...patch };
  } };
}

test('preview checks strict write capability and retention before seeding KV, even outside a capture run', async () => {
  const intent = { mode: 'write', header, inputHandoff: 'script' };
  for (const [patch, reason] of [
    [{ compareCommits: undefined }, /comparison-unavailable/],
    [{ inputHandoff: undefined }, /handoff-unavailable/],
    [{ storeHistoryDurationMs: 0 }, /duration-mismatch/],
    [{ contract: { ...header.contract, stateVersion: 'other' } }, /baseline-differs/],
  ]) {
    const driver = preview(patch);
    await assert.rejects(readPlaytestBaseline(driver, undefined, false, saved, intent), reason);
    assert.deepEqual(driver.calls, ['describe']);
  }
  const driver = preview();
  const result = await readPlaytestBaseline(driver, undefined, true, saved, intent);
  assert.equal(result.compareCommits, true);
  assert.deepEqual(result.initial.storage, saved);
  assert.deepEqual(driver.calls, ['describe', 'seed-storage', 'describe']);
  await assert.rejects(readPlaytestBaseline(preview({}, true), undefined, false, saved, intent), /KV/);
});

test('ordinary replay and older park-only drivers retain frame-end verification', async () => {
  const driver = preview({ compareCommits: undefined });
  const ordinary = await readPlaytestBaseline(driver, undefined, false, saved);
  assert.equal(ordinary.compareCommits, false);
  const parked = await readPlaytestBaseline(driver, undefined, false, saved, { mode: 'park', header });
  assert.equal(parked.compareCommits, false);
  const strong = await readPlaytestBaseline(preview(), undefined, false, saved, { mode: 'park', header });
  assert.equal(strong.compareCommits, true);
});

test('an in-place park accepts a legacy omitted echo but never a stale or missing modern position', () => {
  const legacy = { positionId: 1, takeoverValidation: true };
  const modern = { ...legacy, compareCommits: true, inputHandoff: 'script' };
  for (const command of ['verify-parked-fork', 'takeover']) {
    assert.equal(confirmsPlaytestPosition(legacy, { command }), true);
    assert.equal(confirmsPlaytestPosition(legacy, { command, positionId: 0 }), false);
    assert.equal(confirmsPlaytestPosition(modern, { command }), false);
    assert.equal(confirmsPlaytestPosition(modern, { command, positionId: 0 }), false);
    assert.equal(confirmsPlaytestPosition(modern, { command, positionId: 1 }), true);
  }
});

test('v2 parking and candidate compatibility are checked before injecting private storage', async () => {
  const contract = { ...header.contract, version: 2, storeHistoryMode: 'dense', archiveProtocol: 9 };
  const strict = { mode: 'park', header: { ...header, contract } };
  for (const patch of [{ compareCommits: undefined }, { storeHistoryDurationMs: 42 }]) {
    const driver = preview({ contract, ...patch });
    await assert.rejects(readPlaytestBaseline(driver, undefined, false, saved, strict), /comparison-unavailable|duration-mismatch/);
    assert.deepEqual(driver.calls, ['describe']);
  }
  const driver = preview();
  await assert.rejects(readPlaytestBaseline(driver, undefined, false, saved, { mode: 'candidate', contract }), /候选/);
  assert.deepEqual(driver.calls, ['describe']);
  const matching = preview({ contract });
  const result = await readPlaytestBaseline(matching, undefined, false, saved, { mode: 'candidate', contract });
  assert.equal(result.compareCommits, false);
  assert.deepEqual(result.initial.storage, saved);
});

test('a delayed v2 describe is retried with the same contract before seeding KV', async () => {
  const contract = { ...header.contract, version: 2, storeHistoryMode: 'dense', archiveProtocol: 9 };
  const driver = preview({ contract });
  const send = driver.send;
  let attempts = 0;
  driver.send = async (command, input) => {
    if (command === 'describe') {
      assert.equal(input.contractVersion, 2);
      if (!attempts++) throw Error('Playtest command unconfirmed');
    }
    return send(command, input);
  };
  await readPlaytestBaseline(driver, undefined, false, saved, { mode: 'park', header: { ...header, contract } });
  assert.equal(attempts, 3);
  assert.deepEqual(driver.calls, ['describe', 'seed-storage', 'describe']);
});

test('restoring a queued swap consumes the seeded delay once and scores on the next tick', async t => {
  const config = {
    game: { ...denseProject, storage: true },
    initial: { board: [1, 1, 2, 1], fall: 0, pending: false, score: 0 },
    applyInput(store, step, input) {
      if (input.some(edge => edge.action === 'right' && edge.pressed)) store.update(draft => { draft.pending = true; });
    },
    advance(store, step) {
      const score = store.read().score;
      const delay = step === 1 ? store.readStorage('slot') : store.read().fall;
      if (step === 1) store.writeStorage('slot', 0);
      store.update(draft => {
        draft.fall = Math.max(0, delay - 1);
        if (!draft.pending || draft.fall) return;
        draft.pending = false;
        const { board } = draft;
        [board[2], board[3]] = [board[3], board[2]];
        if (board[0] && board[0] === board[1] && board[0] === board[2]) {
          board[0] = board[1] = board[2] = 0;
          draft.score += 3;
        }
      });
      if (store.read().score !== score) store.writeStorage('score', store.read().score);
    },
  };
  const continuous = driver(t, config);
  const resumed = driver(t, config);
  for (const { store } of [continuous, resumed]) {
    t.mock.method(store, 'readStorage');
    t.mock.method(store, 'writeStorage');
  }
  const seed = { slot: 2 };
  const { contract, initial, storeHistoryDurationMs, compareCommits } =
    await readPlaytestBaseline(continuous.session, undefined, true, seed, { mode: 'write' });
  assert.deepEqual(initial.store, config.initial);
  assert.equal(compareCommits, true);
  await continuous.session.send('record', { manual: true, compareCommits });
  assert.equal(continuous.store.readStorage.mock.callCount(), 0);
  await continuous.capture(1);
  assert.equal(continuous.store.readStorage.mock.callCount(), 1);
  const press = [{ action: 'right', pressed: true }];
  await continuous.session.captureStep({ steps: 1, inputOnly: true, input: press });
  await continuous.capture(3);
  await continuous.capture(4);

  const frames = run => run.events.filter(event => event.kind === 'frame').map(event => event.frame);
  const recorded = frames(continuous);
  const { archive } = archiveOf(t, { contract, initial, storeHistoryDurationMs }, recorded);
  assert.deepEqual(seed, { slot: 2 });
  assert.deepEqual(archive.header.initial.storage, { slot: 2 });

  // A fresh run starts with the original seed. The parked frame has already consumed it.
  const baseline = await readPlaytestBaseline(resumed.session, undefined, true, archive.header.initial.storage,
    { mode: 'write', header: archive.header, inputHandoff: 'script' });
  assert.deepEqual(baseline.initial, archive.header.initial);
  assert.deepEqual(resumed.store.storageSnapshot(), { slot: 2 });
  await resumed.session.restore(...checkpoint(archive, 'original', 2));
  assert.deepEqual(resumed.store.storageSnapshot(), { slot: 0 });
  assert.deepEqual(resumed.store.reader.getSnapshot(), recorded[1].store);
  const { request } = await resumed.session.send('takeover', {
    step: 2, manual: true, positionId: 0, inputHandoff: 'script', compareCommits: baseline.compareCommits,
  });
  for (const step of [3, 4]) {
    const done = resumed.session.captureStep({ steps: 1 }, { fromStep: step - 1, takeoverRequest: request });
    resumed.tick(step);
    await done;
  }

  const outcome = ({ step, kind, simulationStep, input, held, store, storage, storeCommits }) =>
    ({ step, kind, simulationStep, input, held, store, storage, commits: storeCommits.length });
  const falling = { ...config.initial, fall: 1 };
  const settled = { board: [0, 0, 0, 2], fall: 0, pending: false, score: 3 };
  const scored = { kind: 'tick', input: [], held: ['right'], store: settled, storage: { slot: 0, score: 3 } };
  assert.deepEqual(recorded.map(outcome), [
    { step: 1, kind: 'tick', simulationStep: 1, input: [], held: [], store: falling, storage: { slot: 0 }, commits: 1 },
    { step: 2, kind: 'input-only', simulationStep: 1, input: press, held: ['right'],
      store: { ...falling, pending: true }, storage: { slot: 0 }, commits: 1 },
    { ...scored, step: 3, simulationStep: 2, commits: 1 },
    { ...scored, step: 4, simulationStep: 3, commits: 0 },
  ]);
  assert.deepEqual(frames(resumed).map(outcome), recorded.slice(2).map(outcome));
  const calls = method => method.mock.calls.map(call => call.arguments);
  assert.deepEqual(calls(continuous.store.readStorage), [['slot']]);
  assert.deepEqual(calls(resumed.store.readStorage), []);
  assert.deepEqual(calls(continuous.store.writeStorage), [['slot', 0], ['score', 3]]);
  assert.deepEqual(calls(resumed.store.writeStorage), [['score', 3]]);
});
