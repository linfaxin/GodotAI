import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlaytestRecoveryEvidence, planPlaytestRecovery } from '../dist/playtest/recovery.js';

const inputReplay = { kind: 'input-replay', from: 0 };
const checkpoint = from => ({ kind: 'checkpoint', from });
const complete = { target: 80, visibleStart: 0, replayStart: 0 };

test('strict verification preserves the prefix and qualification is a separate attempt', () => {
  assert.deepEqual(planPlaytestRecovery({ ...complete, intent: 'verify', requestedCheckpoint: 80 }), {
    primary: inputReplay, fallback: null,
  });
  assert.deepEqual(planPlaytestRecovery({ ...complete, intent: 'qualify', requestedCheckpoint: 20 }), {
    primary: checkpoint(20), fallback: null,
  });
  assert.throws(() => planPlaytestRecovery({ ...complete, intent: 'qualify', requestedCheckpoint: 80 }), /earlier/);
});

test('visible clip coordinates do not discard a hidden input prefix', () => {
  assert.deepEqual(planPlaytestRecovery({ ...complete, intent: 'verify', visibleStart: 20 }), {
    primary: inputReplay, fallback: null,
  });
  assert.deepEqual(planPlaytestRecovery({ ...complete, intent: 'verify', visibleStart: 20, replayStart: 20 }), {
    primary: checkpoint(20), fallback: null,
  });
  assert.throws(() => planPlaytestRecovery({ ...complete, intent: 'prefix', visibleStart: 20, replayStart: 20 }), /pruned/);
  assert.throws(() => planPlaytestRecovery({ ...complete, intent: 'verify', visibleStart: 90 }), /range/);
});

test('checkpoint-based takeover falls back to the available root and never retries the same root', () => {
  const retained = { ...complete, intent: 'takeover', visibleStart: 20, replayStart: 20 };
  assert.deepEqual(planPlaytestRecovery({ ...retained, requestedCheckpoint: 80 }), {
    primary: checkpoint(80), fallback: checkpoint(20),
  });
  assert.deepEqual(planPlaytestRecovery({ ...retained, target: 20, requestedCheckpoint: 20 }), {
    primary: checkpoint(20), fallback: null,
  });
  assert.deepEqual(planPlaytestRecovery({ ...complete, intent: 'restore', requestedCheckpoint: 80 }), {
    primary: checkpoint(80), fallback: inputReplay,
  });
});

test('exact checkpoint readback attributes no input replay and does not infer native pixels', () => {
  const sameFrame = { attempt: checkpoint(80), target: 80, checkpointReadback: 80 };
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

test('evidence reports only the executed suffix and keeps partial mismatch evidence separate', () => {
  const intent = { host: 'browser', attempt: checkpoint(20), target: 80, checkpointReadback: 20 };
  const success = createPlaytestRecoveryEvidence({ ...intent, replayFrom: 25, terminal: { kind: 'parked', step: 80 }, takeover: 'eligible' });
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
