import assert from 'node:assert/strict';
import test from 'node:test';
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
