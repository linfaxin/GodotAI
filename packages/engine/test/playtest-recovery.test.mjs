import assert from 'node:assert/strict';
import test from 'node:test';
import { choosePlaytestCheckpoint, createPlaytestRecoveryEvidence, playtestParkedFrame } from '../dist/playtest/recovery.js';

test('a usable checkpoint falls back to the archive start only when they differ', () => {
  assert.deepEqual(choosePlaytestCheckpoint(0), { from: 0, fallback: null });
  assert.deepEqual(choosePlaytestCheckpoint(20), { from: 20, fallback: null });
  assert.deepEqual(choosePlaytestCheckpoint(20, 20), { from: 20, fallback: null });
  assert.deepEqual(choosePlaytestCheckpoint(20, 80), { from: 80, fallback: 20 });
  assert.deepEqual(choosePlaytestCheckpoint(0, 80), { from: 80, fallback: 0 });
});

test('exact checkpoint readback attributes no input replay and does not infer native pixels', () => {
  const sameFrame = { checkpoint: 80, target: 80, checkpointReadback: 80 };
  const native = createPlaytestRecoveryEvidence({ ...sameFrame, host: 'native', replayFrom: 79,
    terminal: { kind: 'parked', step: 80, renderSerial: 10, geometryEpoch: 0 } });
  assert.equal(native.replayed, null);
  assert.deepEqual(native.targetReadback, { kind: 'checkpoint', step: 80 });
  assert.equal(native.visual, null);
  assert.equal(native.takeover, 'unconfirmed');
  const browser = createPlaytestRecoveryEvidence({ ...sameFrame, host: 'browser', terminal: {
    kind: 'ack', step: 80, renderSerial: 13, geometryEpoch: 0,
  } });
  assert.equal(browser.replayed, null);
  assert.deepEqual(browser.visual, { kind: 'rendered', renderSerial: 13, geometryEpoch: 0 });
});

test('a parked notification needs a matching returned frame to establish replay readback', () => {
  for (const event of [{ kind: 'parked', step: 80 }, { kind: 'parked', step: 80, frame: { step: 79 } }]) {
    const targetFrame = playtestParkedFrame(event, 80);
    assert.equal(targetFrame, undefined);
    const evidence = createPlaytestRecoveryEvidence({ host: 'browser', target: 80, terminal: event, targetFrame, takeover: 'eligible' });
    assert.equal(evidence.targetReadback, null);
    assert.equal(evidence.replayed, null);
    assert.equal(evidence.takeover, 'unconfirmed');
  }
});

test('evidence reports only the executed suffix and keeps partial mismatch evidence separate', () => {
  const intent = { host: 'browser', checkpoint: 20, target: 80, checkpointReadback: 20 };
  const parked = { kind: 'parked', step: 80, frame: { step: 80 } };
  const success = createPlaytestRecoveryEvidence({ ...intent, replayFrom: 25, terminal: parked,
    targetFrame: playtestParkedFrame(parked, 80), takeover: 'eligible' });
  assert.deepEqual(success.replayed, { first: 26, last: 80 });
  assert.deepEqual(success.targetReadback, { kind: 'replay', step: 80 });
  assert.equal(success.takeover, 'eligible');
  const failure = createPlaytestRecoveryEvidence({ ...intent, terminal: { kind: 'replay-ended', step: 61, verifiedThrough: 60,
    reason: 'diverged', differences: ['native'] }, takeover: 'eligible' });
  assert.deepEqual(failure.replayed, { first: 21, last: 60 });
  assert.deepEqual(failure.mismatch, { step: 61, fields: ['native'] });
  assert.equal(failure.targetReadback, null);
  assert.equal(failure.takeover, 'unconfirmed');
  const refused = createPlaytestRecoveryEvidence({ ...intent, checkpointReadback: undefined,
    terminal: { kind: 'unavailable', verifiedThrough: 20, reason: 'checkpoint-failed' } });
  assert.equal(refused.replayed, null);
  assert.equal(refused.targetReadback, null);
});
