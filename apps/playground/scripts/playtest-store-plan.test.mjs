import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlaygroundApi } from '../src/playground-api.ts';
import { createDebugRecorder } from '../src/debug-api.ts';

const archiveId = 'archive', timeline = 'original', frameId = crypto.randomUUID();
const agent = actions => createPlaygroundApi(createDebugRecorder(), { playtestArchive: () => actions }).api;
const tasks = ['first', 'second'].map(taskId => ({ taskId, op: 'query', at: { step: 1 } }));

test('Agent reorders by taskId, exposes partial failure, and refuses missing results', async () => {
  const receipt = { op: 'query', step: 1, frameId, timeline, field: '' };
  const rows = [{ ...receipt, taskId: 'second', ok: true }, { ...receipt, taskId: 'first', ok: false, code: 'read_failed' }];
  const api = agent({ async storePlan() { return { archiveId, results: rows }; } });
  const plan = { archiveId, tasks, compatibility: '1game' };
  const failed = await api.read_playtest_store_plan(plan);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.result.failures, ['first']);
  assert.deepEqual(failed.result.results, rows.toReversed());
  rows[1].ok = true;
  assert.equal((await api.read_playtest_store_plan(plan)).ok, true);
  rows[1].step = 2;
  assert.equal((await api.read_playtest_store_plan(plan)).ok, false);
  rows.pop();
  assert.equal((await api.read_playtest_store_plan(plan)).ok, false);
});

test('history pages validate bounds and forward the complete cursor', async () => {
  const cursor = { revision: 'v1', recordingRunId: 'run', timeline, direction: 'forward', from: 0, to: 3, step: 1, frameId, index: 2, checksum: 'abc' };
  const args = { archiveId, timeline, cursor, limit: 1 };
  let calls = 0;
  const api = agent({ async historyPage(request) { calls++; assert.deepEqual(request, args); return { archiveId, entries: [] }; } });
  for (const patch of [{limit: 129}, {limit: 0}, {direction: 'unknown'}, {cursor: {...cursor, timeline: 'other'}}])
    assert.equal((await api.read_playtest_history_page({ ...args, ...patch })).ok, false);
  assert.equal((await api.read_playtest_history_page(args)).ok, true);
  assert.equal(calls, 1);
});

test('immediate fork requires the exact parked identity and preserves a committed receipt after cancellation', async () => {
  const input = { archiveId, timeline, frameId, step: 1, runId: 'parked', positionId: 2 };
  let calls = 0;
  const abort = new AbortController();
  const api = agent({ async forkFromCurrentFrame(args) {
    calls++;
    assert.deepEqual(input, args);
    abort.abort();
    return { archiveId, ready: false, head: { timeline: 'new' } };
  } });
  for (const patch of [{frameId: undefined}, {step: 0}, {runId: undefined}, {positionId: -1}, {positionId: 1.5}])
    assert.equal((await api.fork_playtest_from_current_frame({...input, ...patch})).ok, false);
  const response = await api.fork_playtest_from_current_frame(input, abort.signal);
  assert.equal(response.ok, true);
  assert.equal(response.result.head.timeline, 'new');
  assert.equal(calls, 1);
});
