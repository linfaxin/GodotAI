import assert from 'node:assert/strict';
import test from 'node:test';
import { canSubmitRecording } from '../src/playtest-player-review.ts';
import { prepareFeedback, sendFeedback } from '../src/playtest-feedback-outbox.ts';

const launch = { releaseId: 'r1', descriptorHash: 'd', candidateId: 'c', buildKey: 'build', artifactId: 'artifact' };
const file = new File(['recording'], 'issue.godotrecord');
const feedback = { feedbackId: crypto.randomUUID(), frameId: crypto.randomUUID(), step: 5 };
const share = { range: { first: 3, last: 5 }, recordingRunId: 'run', file, feedback };

test('only a confirmed player recording or a fully saved capacity stop can be shared', () => {
  const result = { acceptedThrough: 36000, committedThrough: 36000, reason: 'step-capacity', firstMissing: 36001 };
  assert(canSubmitRecording(result));
  assert(canSubmitRecording({ ...result, reason: 'input-capacity' }));
  assert(canSubmitRecording({ ...result, reason: 'complete', firstMissing: null }, 36000));
  assert(!canSubmitRecording(result, 35999));
  assert(!canSubmitRecording({ ...result, committedThrough: 35999 }));
  assert(!canSubmitRecording({ ...result, finalizationError: 'unconfirmed' }));
  for (const reason of ['write-conflict', 'write-unconfirmed', 'runtime-unconfirmed', 'sequence-gap'])
    assert(!canSubmitRecording({ ...result, reason }));
});

function player(t) {
  globalThis.location = new URL('https://example.org/versions/one/?source=test#step=5');
  t.after(() => { delete globalThis.location; });
}

test('reject a shifted target and an oversized upload without truncating either', async t => {
  player(t);
  await assert.rejects(prepareFeedback(launch, 'archive', { ...share, range: { first: 3, last: 6 } }), /目标帧/);
  await assert.rejects(prepareFeedback(launch, 'archive', { ...share, file: { size: 24 * 1024 * 1024 + 1 } }), /24 MiB/);
});

test('pending feedback stays bound to the version path, build and exact bytes', async t => {
  player(t);
  const request = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected upload'); });
  const item = await prepareFeedback(launch, 'archive', share);
  for (const key of Object.keys(launch)) await assert.rejects(sendFeedback({ ...launch, [key]: 'changed' }, item), /已改变/);
  await assert.rejects(sendFeedback(launch, { ...item, file: new File(['different'], file.name) }), /已改变/);
  location.pathname = '/versions/two/';
  await assert.rejects(sendFeedback(launch, item), /已改变/);
  assert.equal(request.mock.callCount(), 0);
});

test('require the full acknowledgement and reuse the same bytes on retry', async t => {
  player(t);
  const item = await prepareFeedback(launch, 'archive', share);
  const receipt = { ...feedback, bytes: file.size, sha256: item.sha256, deployment: launch };
  let status = 503, body = receipt;
  const request = t.mock.method(globalThis, 'fetch', (url, options) => {
    assert.equal(url.href, 'https://example.org/versions/one/api/feedback/' + feedback.feedbackId);
    assert.equal(options.body, file);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    return Response.json(body, { status });
  });
  await assert.rejects(sendFeedback(launch, item), /503/);
  status = 201;
  for (const key of Object.keys(receipt)) {
    body = { ...receipt, [key]: undefined };
    await assert.rejects(sendFeedback(launch, item), /回执/);
  }
  body = receipt;
  assert.equal(await sendFeedback(launch, item), feedback.feedbackId);
  assert.equal(request.mock.callCount(), Object.keys(receipt).length + 2);
});

test('non-UUID feedback stays local and a stale deployment receipt never clears the queue', async t => {
  player(t);
  await assert.rejects(prepareFeedback(launch, 'archive', { ...share, feedback: { ...feedback, feedbackId: 'issue:1' } }), /编号/);
  const item = await prepareFeedback(launch, 'archive', share);
  let response = { ...feedback, bytes: file.size, sha256: item.sha256, deployment: { ...launch, artifactId: 'other' } };
  t.mock.method(globalThis, 'fetch', () => Response.json(response, { status: 201 }));
  await assert.rejects(sendFeedback(launch, item), /回执/);
  response = { ...response, sha256: 'a'.repeat(64), deployment: launch };
  await assert.rejects(sendFeedback(launch, item), /回执/);
});
