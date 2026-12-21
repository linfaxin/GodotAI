import assert from 'node:assert/strict';
import test from 'node:test';
import {runLiveCases, settleLiveOperation, stopAndWait} from './browser-playtest-live.mjs';
import {createPlaygroundApi} from '../src/playground-api.ts';
import {createDebugRecorder, debugFailure} from '../src/debug-api.ts';
import {PlaytestArchiveError} from '@godot-js/engine/playtest/archive';
import {PlaytestWriteUnconfirmedError} from '@godot-js/engine/playtest/recording';

const release = {releaseId: 'a'.repeat(64), engineProfile: 'full-engine-v1', descriptorSha256: 'b'.repeat(64)};
const configuration = {executionBackend: 'worker', presentationBackend: 'direct'};
const projectId = 'project', editorRevision = 7;
const request = {projectId, expectedEditorRevision: editorRevision};
const sourceHash = 'c'.repeat(64), buildKey = 'd'.repeat(64), artifactId = 'e'.repeat(64);
const typeError = {category: 'error', code: 2322, message: 'Type mismatch', file: '/src/start.ts', line: 4, column: 6};
const unwrap = response => {
  assert.equal(response.ok, true, JSON.stringify(response));
  return response.result;
};

function fixture(beforeCheck = () => {}, observation, runtimeWrite, runtimeProperties) {
  const recorder = createDebugRecorder();
  const calls = {check: 0, play: 0, stop: []};
  const agent = createPlaygroundApi(recorder, {
    supportsProject: () => true,
    check: async () => {
      calls.check++;
      const check = recorder.startCheck(projectId, editorRevision);
      await beforeCheck(calls.check);
      return recorder.finishCheck(check, {diagnostics: [typeError], sourceHash});
    },
    play: () => {
      calls.play++;
      return recorder.startBuild(projectId, editorRevision);
    },
    stopRun: id => {
      calls.stop.push(id);
      return Promise.resolve();
    },
    observation: () => observation,
    runtimeWrite: () => runtimeWrite,
    runtimeProperties: () => runtimeProperties,
  });
  recorder.setContext({projectId, editorRevision, release: {status: 'available', value: release},
    preview: {status: 'available', value: configuration}});
  const {api} = agent;
  function start(attemptId = unwrap(api.play(request)).attemptId, revision = editorRevision) {
    const variant = 'single-pack';
    recorder.recordCompileResponse(attemptId, {variant, pack: new Uint8Array([1]),
      manifest: {variant, buildKey, artifactId}, diagnostics: [], sourceHash});
    recorder.beginPreview(attemptId);
    const identity = {runId: 'run-' + attemptId, generation: 'generation-' + attemptId,
      documentId: 'doc-' + attemptId, workerId: 'worker-' + attemptId, revision, buildKey, runConfigurationHash: 'f'.repeat(64)};
    recorder.registerPreview(attemptId, {generation: identity.generation, release, configuration});
    const state = state => recorder.recordRunEvent({type: 'state', state, ...identity});
    const exit = () => recorder.recordRunEvent({type: 'exit', report: {...identity, reason: 'forced-frame-disposal'}});
    state('loading-frame');
    return {identity, state, exit};
  }
  return {recorder, api, agent, calls, start};
}

test('feedback clip export forwards a stable selection and keeps binary bytes out of diagnostics', async () => {
  const input = {archiveId: 'archive', timeline: 'candidate', feedbackId: 'feedback:1', before: 2, after: 1};
  const file = new File(['snapshot'], 'playtest-2-5.godotrecord');
  const receipt = {schema: 'godotai.playtest.feedback-share/1', file, recordingRunId: 'run', timeline: 'candidate',
    feedback: {step: 4, frameId: 'frame-4', feedbackId: input.feedbackId, text: 'Test feedback'}, range: {first: 2, last: 5}, replayPrefix: false};
  const calls = [], trace = [];
  const {api, subscribe} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async exportFeedbackShare(selection, signal) {
        calls.push({selection, signal});
        if (selection.feedbackId === 'missing') throw new PlaytestArchiveError('feedback_unavailable', 'Feedback not found');
        return receipt;
      },
    }),
  });
  subscribe(call => trace.push(call));
  for (const invalid of [undefined, {...input, before: -1}, {...input, after: 600}, {...input, feedbackId: 'bad id'},
    {...input, step: 0}, {...input, replayPrefix: 'true'}, {...input, endAtFeedback: true}, {...input, endAtFeedback: 1, after: 0}])
    assert.equal((await api.export_playtest_feedback_clip(invalid)).error.code, 'invalid_input');
  assert.equal((await api.export_playtest_feedback_clip(input, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal((await api.export_playtest_feedback_clip({...input, feedbackId: 'missing'})).error.code, 'not_found');
  const signal = new AbortController().signal;
  assert.equal(unwrap(await api.export_playtest_feedback_clip(input, signal)).file, file);
  assert.deepEqual(calls.at(-1), {selection: input, signal});
  assert.deepEqual(unwrap(trace.at(-1).result), {...receipt, file: {name: file.name, byteLength: file.size}});
  const exact = {...input, after: 0, endAtFeedback: true, replayPrefix: true};
  assert.equal(unwrap(await api.export_playtest_feedback_clip(exact, signal)).file, file);
  assert.deepEqual(calls.at(-1), {selection: exact, signal});
});

test('opening a feedback clip forwards its File while recording only file metadata', async () => {
  const file = new File([new Uint8Array(512)], 'playtest-2-5.godotrecord');
  const receipt = {schema: 'godotai.playtest.feedback-replay/1', archiveId: 'received', recordingRunId: 'run',
    timeline: 'candidate', parked: {step: 4, frameId: 'frame-4'}, verification: {outcome: 'suffix-verified', verifiedThrough: 4}};
  const calls = [], trace = [];
  const {api, subscribe} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async openFeedbackClip(file, signal) {
        calls.push({file, signal});
        return receipt;
      },
    }),
  });
  subscribe(call => trace.push(call));
  for (const invalid of [undefined, {}, {file: new Blob([])}, {file: new File(['empty'], 'clip.godotrecord')}])
    assert.equal((await api.open_playtest_feedback_clip(invalid)).error.code, 'invalid_input');
  assert.equal((await api.open_playtest_feedback_clip({file}, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  const signal = new AbortController().signal;
  assert.deepEqual(unwrap(await api.open_playtest_feedback_clip({file}, signal)), receipt);
  assert.deepEqual(calls, [{file, signal}]);
  assert.deepEqual(trace.at(-1).input, {file: {name: file.name, byteLength: file.size}});
});

test('capture sharing accepts absolute frame addresses and keeps file bytes out of diagnostics', async () => {
  const file = new File([new Uint8Array(512)], 'playtest-2-3.godotrecord');
  const frameId = '63d60765-280c-4360-8601-b353b90a3ee5';
  const input = {archiveId: 'archive', timeline: 'candidate', from: {frameId}, to: {step: 3}};
  const payload = {schema: 'godotai.playtest.capture-share/1', file, timeline: 'candidate', range: {first: 2, last: 3}};
  const receipt = {schema: 'godotai.playtest.capture-replay/1', parked: {step: 3}, verification: {outcome: 'suffix-verified'}};
  const calls = [], trace = [];
  const {api, subscribe} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async exportCaptureShare(input, signal) { calls.push({input, signal}); return payload; },
      async openCaptureClip(file, startAt, signal) { calls.push({file, startAt, signal}); return receipt; },
    }),
  });
  subscribe(call => trace.push(call));
  assert.equal((await api.export_playtest_capture_clip({...input, from: {frameId: 'bad'}})).error.code, 'invalid_input');
  assert.equal((await api.open_playtest_capture_clip({file, startAt: {step: 0}})).error.code, 'invalid_input');
  assert.equal((await api.open_playtest_capture_clip({file}, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  const signal = new AbortController().signal;
  assert.equal(unwrap(await api.export_playtest_capture_clip(input, signal)).file, file);
  assert.deepEqual(unwrap(trace.at(-1).result), {...payload, file: {name: file.name, byteLength: file.size}});
  const startAt = {step: 3};
  assert.deepEqual(unwrap(await api.open_playtest_capture_clip({file, startAt}, signal)), receipt);
  assert.deepEqual(trace.at(-1).input, {file: {name: file.name, byteLength: file.size}, startAt});
  assert.deepEqual(calls, [{input, signal}, {file, startAt, signal}]);
});

test('live capture snapshots validate the rolling window and report a capture with no committed frames', async () => {
  const file = new File([new Uint8Array(512)], 'playtest-2-3.godotrecord');
  const payload = {schema: 'godotai.playtest.capture-share/1', file, timeline: 'original', range: {first: 2, last: 3}};
  const calls = [], trace = [];
  const {api, subscribe} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async exportLiveCaptureShare(input, signal) {
        calls.push({input, signal});
        if (input.archiveId === 'empty') throw new PlaytestArchiveError('not_ready', 'No committed frames');
        return payload;
      },
    }),
  });
  subscribe(call => trace.push(call));
  const input = {archiveId: 'live', recentSteps: 2};
  for (const recentSteps of [0, -1, 1.5, 36001])
    assert.equal((await api.export_playtest_live_capture_clip({...input, recentSteps})).error.code, 'invalid_input');
  assert.equal((await api.export_playtest_live_capture_clip(input, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal((await api.export_playtest_live_capture_clip({archiveId: 'empty'})).error.code, 'not_ready');
  const signal = new AbortController().signal;
  assert.equal(unwrap(await api.export_playtest_live_capture_clip(input, signal)).file, file);
  assert.deepEqual(calls.at(-1), {input, signal});
  assert.deepEqual(unwrap(trace.at(-1).result), {...payload, file: {name: file.name, byteLength: file.size}});
});

test('Store render evidence validates parked coordinates and keeps PNG bytes out of the tool trace', async () => {
  const bytes = Uint8Array.of(137, 80, 78, 71).buffer;
  const image = {bytes, mimeType: 'image/png', width: 160, height: 90};
  const receipt = {schema: 'godotai.playtest.render-evidence/1', step: 12, image};
  const calls = [], trace = [];
  const {api, subscribe} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async readRenderEvidence(input, signal) {
        calls.push({input, signal});
        if (input.archiveId === 'missing') return undefined;
        if (input.runId === 'stale') throw new PlaytestArchiveError('not_ready', 'Frame moved');
        return receipt;
      },
    }),
  });
  subscribe(call => trace.push(call));
  const input = {archiveId: 'archive', timeline: 'original', step: 12, runId: 'parked-run'};
  for (const invalid of [{step: 0}, {step: undefined}, {frameId: 'bad'}, {timeline: ''}, {runId: ''}])
    assert.equal((await api.read_playtest_render_evidence({...input, ...invalid})).error.code, 'invalid_input');
  assert.equal((await api.read_playtest_render_evidence(input, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal((await api.read_playtest_render_evidence({...input, archiveId: 'missing'})).error.code, 'not_found');
  assert.equal((await api.read_playtest_render_evidence({...input, runId: 'stale'})).error.code, 'not_ready');
  const signal = new AbortController().signal;
  assert.equal(unwrap(await api.read_playtest_render_evidence(input, signal)).image.bytes, bytes);
  assert.deepEqual(calls.at(-1), {input, signal});
  assert.deepEqual(unwrap(trace.at(-1).result).image, {mimeType: 'image/png', width: 160, height: 90, byteLength: 4});
});

test('full Store archive APIs carry the verified playhead and summarize File payloads in the trace', async () => {
  const file = new File([new Uint8Array(512)], 'playtest.godotrecord');
  const playhead = {timeline: 'fork', step: 8, frameId: '41b034e7-611b-4014-93d6-61cc09c7b124'};
  const exported = {schema: 'godotai.playtest.archive-export/1', archiveId: 'source', file, playhead};
  const opened = {schema: 'godotai.playtest.archive-open/1', archiveId: 'opened', playhead, parked: {...playhead, runId: 'restored'}};
  const calls = [], trace = [], signal = new AbortController().signal;
  const {api, subscribe} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async exportFullArchive(archiveId, signal) {
        calls.push({archiveId, signal});
        if (archiveId === 'busy') throw new PlaytestArchiveError('busy', 'Capture running');
        return archiveId === 'source' ? exported : undefined;
      },
      async openFullArchive(file, signal) { calls.push({file, signal}); return opened; },
    }),
  });
  subscribe(call => trace.push(call));
  assert.equal((await api.export_playtest_archive({})).error.code, 'invalid_input');
  assert.equal((await api.open_playtest_archive({file: new File([], file.name)})).error.code, 'invalid_input');
  assert.equal((await api.open_playtest_archive({file}, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal((await api.export_playtest_archive({archiveId: 'missing'})).error.code, 'not_found');
  assert.equal((await api.export_playtest_archive({archiveId: 'busy'})).error.code, 'busy');
  assert.equal(unwrap(await api.export_playtest_archive({archiveId: 'source'}, signal)).file, file);
  const fileInfo = {name: file.name, byteLength: file.size};
  assert.deepEqual(unwrap(trace.at(-1).result), {...exported, file: fileInfo});
  assert.deepEqual(unwrap(await api.open_playtest_archive({file}, signal)), opened);
  assert.deepEqual(trace.at(-1).input.file, fileInfo);
  assert.deepEqual(calls.slice(-2), [{archiveId: 'source', signal}, {file, signal}]);
});

test('Store continuation validates the source and preserves the durable receipt after caller abort', async () => {
  const receipt = {schema: 'godotai.playtest.continuation/1', timeline: 'branch', range: {first: 2, last: 8}};
  const controller = new AbortController(), calls = [];
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async continueFromFrame(input, signal) {
        calls.push({input, signal});
        if (input.archiveId === 'unknown') return undefined;
        if (input.archiveId === 'unconfirmed') throw new PlaytestWriteUnconfirmedError('Need to reopen');
        controller.abort();
        return receipt;
      },
    }),
  });
  const input = {archiveId: 'opened', timeline: 'original', step: 7, mode: 'replace', retentionSeconds: 10};
  for (const invalid of [{step: 0}, {step: undefined}, {frameId: 'junk'}, {mode: 'truncate'}, {retentionSeconds: 15}, {retentionSeconds: '10'}])
    assert.equal((await api.continue_playtest_from_frame({...input, ...invalid})).error.code, 'invalid_input');
  assert.equal((await api.continue_playtest_from_frame(input, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal((await api.continue_playtest_from_frame({...input, archiveId: 'unknown'})).error.code, 'not_found');
  assert.equal((await api.continue_playtest_from_frame({...input, archiveId: 'unconfirmed'})).error.code, 'write_unconfirmed');
  assert.deepEqual(unwrap(await api.continue_playtest_from_frame(input, controller.signal)), receipt);
  assert.deepEqual(calls.at(-1), {input, signal: controller.signal});
  const initial = {...input, mode: 'fork', step: 0};
  assert.deepEqual(unwrap(await api.continue_playtest_from_frame(initial)), receipt);
  assert.deepEqual(calls.at(-1).input, initial);
});

test('Store replay controls validate coordinates and preserve verification outcomes', async () => {
  const calls = [], signal = new AbortController().signal;
  const mismatch = {parked: null, verification: {outcome: 'mismatch', verifiedThrough: 8}};
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async seekFrame(input, signal) {
        calls.push({input, signal});
        if (input.archiveId === 'missing') return undefined;
        if (input.replayId === 'stale') throw new PlaytestArchiveError('not_ready', 'No matching replay');
        return mismatch;
      },
      async resumeReplay(input, signal) {
        calls.push({input, signal});
        if (input.runId === 'stale') throw new PlaytestArchiveError('not_ready', 'No matching parked run');
        return mismatch;
      },
    }),
  });
  const input = {archiveId: 'opened', timeline: 'original', step: 9};
  const activeSeek = {...input, replayId: 'playing'};
  for (const invalid of [{step: 0}, {step: undefined}, {frameId: 'junk'}, {timeline: ''}, {replayId: ''}, {replayId: 1}])
    assert.equal((await api.seek_playtest_frame({...input, ...invalid})).error.code, 'invalid_input');
  assert.equal((await api.seek_playtest_frame(activeSeek, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal((await api.resume_playtest_replay(input)).error.code, 'invalid_input');
  assert.equal((await api.resume_playtest_replay({...input, runId: 'parked-run'}, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal((await api.seek_playtest_frame({...input, archiveId: 'missing'})).error.code, 'not_found');
  assert.equal((await api.seek_playtest_frame({...activeSeek, replayId: 'stale'})).error.code, 'not_ready');
  assert.equal((await api.resume_playtest_replay({...input, runId: 'stale'})).error.code, 'not_ready');
  assert.deepEqual(unwrap(await api.seek_playtest_frame(input, signal)), mismatch);
  assert.deepEqual(unwrap(await api.seek_playtest_frame(activeSeek, signal)), mismatch);
  const resume = {...input, runId: 'parked-run'};
  assert.deepEqual(unwrap(await api.resume_playtest_replay(resume, signal)), mismatch);
  assert.deepEqual(calls.slice(-3), [input, activeSeek, resume].map(input => ({input, signal})));
});

test('Store replay state validates archive access and subscription callbacks', () => {
  const calls = [], controller = new AbortController(), unsubscribe = () => {};
  const active = {archiveId: 'playing', status: 'playing', verifiedThrough: 16};
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      getReplayState(archiveId) { return archiveId === 'playing' ? active : archiveId === 'opened' ? null : undefined; },
      subscribeReplayState(archiveId, observer, signal) {
        calls.push({archiveId, observer, signal});
        if (archiveId === 'missing') return undefined;
        observer(active);
        return unsubscribe;
      },
    }),
  });
  assert.equal(api.get_playtest_replay_state({}).error.code, 'invalid_input');
  assert.equal(api.get_playtest_replay_state({archiveId: 'missing'}).error.code, 'not_found');
  assert.equal(unwrap(api.get_playtest_replay_state({archiveId: 'opened'})), null);
  assert.deepEqual(unwrap(api.get_playtest_replay_state({archiveId: 'playing'})), active);
  const observed = [], observer = state => observed.push(state);
  assert.equal(api.subscribe_playtest_replay_state({archiveId: 'playing'}, null).error.code, 'invalid_input');
  assert.equal(api.subscribe_playtest_replay_state({archiveId: 'playing'}, observer, AbortSignal.abort()).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal(api.subscribe_playtest_replay_state({archiveId: 'missing'}, observer).error.code, 'not_found');
  assert.equal(unwrap(api.subscribe_playtest_replay_state({archiveId: 'playing'}, observer, controller.signal)).unsubscribe, unsubscribe);
  assert.deepEqual(calls.at(-1), {archiveId: 'playing', observer, signal: controller.signal});
  assert.deepEqual(observed, [active]);
});

test('Store replay scrub accepts finite slider coordinates and preserves verified seek receipts', async () => {
  const calls = [], signal = new AbortController().signal;
  const receipt = {schema: 'godotai.playtest.replay-seek/1', parked: {step: 1, runId: 'parked-run'}};
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async scrubReplay(input, signal) {
        calls.push({input, signal});
        return input.archiveId === 'opened' ? receipt : undefined;
      },
    }),
  });
  const input = {archiveId: 'opened', timeline: 'original', step: -2.5};
  for (const invalid of [{step: NaN}, {step: Infinity}, {step: '2'}, {step: undefined}, {timeline: ''}])
    assert.equal((await api.scrub_playtest_replay({...input, ...invalid})).error.code, 'invalid_input');
  assert.equal((await api.scrub_playtest_replay(input, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal((await api.scrub_playtest_replay({...input, archiveId: 'missing'})).error.code, 'not_found');
  assert.deepEqual(unwrap(await api.scrub_playtest_replay(input, signal)), receipt);
  assert.deepEqual(calls.at(-1), {input, signal});
});

test('Store capture scrub validates capture identity and returns the shared receipt after a late abort', async () => {
  const abort = new AbortController(), calls = [];
  const receipt = {schema: 'godotai.playtest.replay-seek/1', parked: {step: 23}, capture: {range: {first: 8, last: 23}}};
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async scrubReplay(input, signal) {
        calls.push({input, signal});
        abort.abort();
        return receipt;
      },
    }),
  });
  const input = {archiveId: 'opened', timeline: 'original', step: 99, capture: {runId: 'capture-run', captureId: 2}};
  for (const capture of [null, {}, {runId: '', captureId: 2}, {runId: 'capture-run', captureId: 0}])
    assert.equal((await api.scrub_playtest_replay({...input, capture})).error.code, 'invalid_input');
  assert.equal((await api.scrub_playtest_replay(input, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.deepEqual(unwrap(await api.scrub_playtest_replay(input, abort.signal)), receipt);
  assert.deepEqual(calls, [{input, signal: abort.signal}]);
});

test('Store replay rates validate input and acknowledge archived driver capabilities', async () => {
  const calls = [];
  const active = {replayId: 'playing', rate: 0.5, rateSupported: true};
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      getReplayState(archiveId) { return archiveId === 'opened' ? active : archiveId === 'new' ? null : undefined; },
      async setReplayRate(input) {
        calls.push(input);
        if (input.archiveId === 'legacy') throw new PlaytestArchiveError('unsupported', 'Fixed replay rate');
        return input;
      },
      async resumeReplay(input) { calls.push(input); return input; },
    }),
  });
  const set = {archiveId: 'opened', replayId: 'playing', rate: 4};
  const resume = {archiveId: 'opened', timeline: 'original', step: 9, runId: 'parked-run', rate: 0.25};
  const queuedResume = {archiveId: 'opened', timeline: 'original', rate: 0.25};
  for (const rate of [0, 0.24, 4.01, NaN, Infinity, '2']) {
    assert.equal((await api.set_playtest_replay_rate({...set, rate})).error.code, 'invalid_input');
    assert.equal((await api.resume_playtest_replay({...resume, rate})).error.code, 'invalid_input');
  }
  assert.equal((await api.set_playtest_replay_rate(set, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal(api.get_playtest_replay_rate({archiveId: 'missing'}).error.code, 'not_found');
  assert.deepEqual(unwrap(api.get_playtest_replay_rate({archiveId: 'new'})), {archiveId: 'new', replayId: null, rate: 1, supported: null});
  assert.deepEqual(unwrap(api.get_playtest_replay_rate(set)), {archiveId: 'opened', replayId: 'playing', rate: 0.5, supported: true});
  assert.equal((await api.set_playtest_replay_rate({...set, archiveId: 'legacy'})).error.code, 'unsupported');
  assert.deepEqual(unwrap(await api.set_playtest_replay_rate(set)), set);
  assert.deepEqual(unwrap(await api.resume_playtest_replay(resume)), resume);
  assert.equal((await api.resume_playtest_replay({...queuedResume, step: 9})).error.code, 'invalid_input');
  assert.deepEqual(unwrap(await api.resume_playtest_replay(queuedResume)), queuedResume);
  assert.deepEqual(calls.slice(-3), [set, resume, queuedResume]);
});

test('Store pause and relative stepping validate active and parked playback addresses', async () => {
  const calls = [], signal = new AbortController().signal;
  const pause = {paused: true, parked: {step: 8, runId: 'parked-run'}};
  const step = {moved: false, parked: pause.parked};
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async pauseReplay(input, signal) {
        calls.push({input, signal});
        if (input.replayId === 'stale') throw new PlaytestArchiveError('not_ready', 'No matching replay');
        return pause;
      },
      async stepReplay(input, signal) {
        calls.push({input, signal});
        return step;
      },
    }),
  });
  const playback = {archiveId: 'opened', replayId: 'playing'};
  const input = {archiveId: 'opened', timeline: 'original', runId: 'parked-run', step: 8, delta: 1};
  const active = {...playback, timeline: input.timeline, delta: -4};
  const queued = {archiveId: input.archiveId, timeline: input.timeline, delta: -1};
  assert.equal((await api.pause_playtest_replay({archiveId: playback.archiveId})).error.code, 'invalid_input');
  assert.equal((await api.pause_playtest_replay(playback, AbortSignal.abort())).error.code, 'cancelled');
  for (const delta of [undefined, 0, 0.5, -1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, '1'])
    assert.equal((await api.step_playtest_replay({...input, delta})).error.code, 'invalid_input');
  assert.equal((await api.step_playtest_replay(input, AbortSignal.abort())).error.code, 'cancelled');
  for (const invalid of [{...active, replayId: ''}, {...active, timeline: ''}, {...active, runId: input.runId},
    {...active, step: 8}, {...active, frameId: 'frame:unrelated'}, {...active, delta: 0}]) {
    assert.equal((await api.step_playtest_replay(invalid)).error.code, 'invalid_input');
  }
  assert.equal((await api.step_playtest_replay(active, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal((await api.pause_playtest_replay({...playback, replayId: 'stale'})).error.code, 'not_ready');
  assert.deepEqual(unwrap(await api.pause_playtest_replay(playback, signal)), pause);
  const jumps = [1, -2, 8, Number.MAX_SAFE_INTEGER].map(delta => ({...input, delta}));
  for (const jump of jumps) assert.deepEqual(unwrap(await api.step_playtest_replay(jump, signal)), step);
  assert.deepEqual(unwrap(await api.step_playtest_replay(active, signal)), step);
  assert.deepEqual(unwrap(await api.step_playtest_replay(queued, signal)), step);
  assert.deepEqual(calls.slice(1), [playback, ...jumps, active, queued].map(input => ({input, signal})));
});

test('Store positioning preserves the committed parked receipt when an observer cancels', async () => {
  const address = {archiveId: 'opened', timeline: 'original', step: 9};
  const parked = {step: address.step, runId: 'new-run'};
  const receipt = {parked};
  for (const method of ['seek_playtest_frame', 'scrub_playtest_replay', 'restore_playtest_checkpoint',
    'step_playtest_replay', 'stop_playtest_replay']) {
    for (const committed of [false, true]) {
      const controller = new AbortController();
      const position = async () => {
        controller.abort();
        return committed ? receipt : {parked: null};
      };
      const {api} = createPlaygroundApi(createDebugRecorder(), {
        playtestArchive: () => ({
          seekFrame: position, scrubReplay: position, restoreCheckpoint: position, stepReplay: position, stopReplay: position,
        }),
      });
      const input = method === 'step_playtest_replay' ? { ...address, runId: 'old-run', delta: 1 } : address;
      const result = await api[method](input, controller.signal);
      if (committed) assert.deepEqual(unwrap(result), receipt, method);
      else assert.equal(result.error?.code, 'cancelled', method);
    }
  }
});

test('Store capture steps infer the recorded timeline and return the result after a late abort', async () => {
  const abort = new AbortController(), calls = [];
  const receipt = {schema: 'godotai.playtest.replay-step/1', from: {step: 23}, target: {step: 20},
    capture: {timeline: 'actual-branch', range: {first: 8, last: 23}}};
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async stepReplay(input, signal) {
        calls.push({input, signal});
        abort.abort();
        return receipt;
      },
    }),
  });
  const input = {archiveId: 'opened', capture: {runId: 'capture-run', captureId: 2}, delta: -3};
  for (const invalid of [{capture: null}, {capture: {}}, {capture: {runId: '', captureId: 2}},
    {capture: {runId: 'capture-run', captureId: 0}}, {timeline: 'original'}, {replayId: 'replay'},
    {runId: 'parked-run'}, {step: 23}, {frameId: 'frame'}, {delta: 0}, {delta: 1.5}])
    assert.equal((await api.step_playtest_replay({...input, ...invalid})).error.code, 'invalid_input');
  assert.equal((await api.step_playtest_replay(input, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.deepEqual(unwrap(await api.step_playtest_replay(input, abort.signal)), receipt);
  assert.deepEqual(calls, [{input, signal: abort.signal}]);
});

test('Store stop resets a named timeline with an optional playback identity', async () => {
  const calls = [], signal = new AbortController().signal;
  const receipt = {schema: 'godotai.playtest.replay-stop/1', parked: {step: 1, runId: 'reset-run'}};
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async stopReplay(input, signal) {
        calls.push({input, signal});
        return receipt;
      },
    }),
  });
  const address = {archiveId: 'opened', timeline: 'original'};
  const input = {...address, replayId: 'playing'};
  for (const invalid of [{...address, archiveId: ''}, {...address, timeline: ''}, {...address, replayId: ''}])
    assert.equal((await api.stop_playtest_replay(invalid)).error.code, 'invalid_input');
  assert.equal((await api.stop_playtest_replay(input, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.deepEqual(unwrap(await api.stop_playtest_replay(address)), receipt);
  assert.deepEqual(unwrap(await api.stop_playtest_replay(input, signal)), receipt);
  assert.deepEqual(calls, [{input: address, signal: undefined}, {input, signal}]);
});

test('Store capture stop validates the capture and reports the durable reset after a late abort', async () => {
  const abort = new AbortController(), calls = [];
  const receipt = {schema: 'godotai.playtest.replay-stop/1', timeline: 'actual-branch', parked: {step: 8},
    capture: {range: {first: 8, last: 23}}};
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async stopReplay(input, signal) {
        calls.push({input, signal});
        abort.abort();
        return receipt;
      },
    }),
  });
  const input = {archiveId: 'opened', capture: {runId: 'capture-run', captureId: 2}};
  for (const invalid of [{capture: null}, {capture: {}}, {capture: {runId: '', captureId: 2}},
    {capture: {runId: 'capture-run', captureId: 0}}, {timeline: 'original'}, {replayId: 'playing'}])
    assert.equal((await api.stop_playtest_replay({...input, ...invalid})).error.code, 'invalid_input');
  assert.equal((await api.stop_playtest_replay(input, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.deepEqual(unwrap(await api.stop_playtest_replay(input, abort.signal)), receipt);
  assert.deepEqual(calls, [{input, signal: abort.signal}]);
});

test('capture stop requires an exact recorded frame and preserves a failed parking receipt', async () => {
  const controller = new AbortController(), calls = [];
  const input = {archiveId: 'opened', capture: {runId: 'capture-run', captureId: 2}};
  const address = {timeline: 'original', frameId: '41b034e7-611b-4014-93d6-61cc09c7b124'};
  const receipt = {schema: 'godotai.playtest.replay-stop/1', timeline: address.timeline, parked: null,
    target: {step: 7, frameId: address.frameId}, capture: {range: {first: 8, last: 23}}, parkingError: 'frame unavailable'};
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async stopReplay(request, signal) {
        calls.push({request, signal});
        controller.abort();
        return receipt;
      },
    }),
  });
  for (const invalid of [{frameId: address.frameId}, {...address, timeline: ''}, {...address, frameId: 'invalid'},
    {...address, frameId: 'initial:run'}, {...address, replayId: 'playing'}, {...address, step: 7},
    {...address, capture: undefined}, {step: 7}, {target: address}])
    assert.equal((await api.stop_playtest_replay({...input, ...invalid})).error.code, 'invalid_input');
  assert.equal(calls.length, 0);
  const request = {...input, ...address};
  assert.deepEqual(unwrap(await api.stop_playtest_replay(request, controller.signal)), receipt);
  assert.deepEqual(calls, [{request, signal: controller.signal}]);
});

test('finishing a Store capture validates its run and returns the confirmed result after abort', async () => {
  const controller = new AbortController(), calls = [];
  const receipt = {schema: 'godotai.playtest.capture-finish/1', range: {first: 10, last: 22}, parked: {step: 22}};
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async finishCapture(input, signal) {
        calls.push({input, signal});
        if (input.archiveId === 'unknown') return undefined;
        if (input.runId === 'stale') throw new PlaytestArchiveError('not_ready', 'No matching capture');
        if (input.runId === 'unconfirmed') throw new PlaytestWriteUnconfirmedError('Final write receipt missing');
        controller.abort();
        return receipt;
      },
    }),
  });
  const input = {archiveId: 'opened', runId: 'recording-run', captureId: 2};
  for (const captureId of [undefined, 0, -1, 1.5, '2'])
    assert.equal((await api.finish_playtest_capture({...input, captureId})).error.code, 'invalid_input');
  assert.equal((await api.finish_playtest_capture({...input, runId: undefined})).error.code, 'invalid_input');
  assert.equal((await api.finish_playtest_capture(input, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal((await api.finish_playtest_capture({...input, archiveId: 'unknown'})).error.code, 'not_found');
  assert.equal((await api.finish_playtest_capture({...input, runId: 'stale'})).error.code, 'not_ready');
  assert.equal((await api.finish_playtest_capture({...input, runId: 'unconfirmed'})).error.code, 'write_unconfirmed');
  assert.deepEqual(unwrap(await api.finish_playtest_capture(input, controller.signal)), receipt);
  assert.deepEqual(calls.at(-1), {input, signal: controller.signal});
});

test('seeking during Store capture validates the capture identity and returns the durable receipt', async () => {
  const controller = new AbortController(), calls = [];
  const receipt = {schema: 'godotai.playtest.replay-seek/1', capture: {range: {first: 1, last: 22}}, parked: {step: 8}};
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async seekFrame(input, signal) {
        calls.push({input, signal});
        if (input.capture.runId === 'stale') throw new PlaytestArchiveError('not_ready', 'No matching capture');
        controller.abort();
        return receipt;
      },
    }),
  });
  const input = {archiveId: 'opened', timeline: 'original', step: 8, capture: {runId: 'recording-run', captureId: 2}};
  for (const capture of [null, {}, {runId: '', captureId: 2}, {runId: 'recording-run', captureId: 0}])
    assert.equal((await api.seek_playtest_frame({...input, capture})).error.code, 'invalid_input');
  assert.equal((await api.seek_playtest_frame({...input, replayId: 'playing'})).error.code, 'invalid_input');
  assert.equal((await api.seek_playtest_frame(input, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  assert.equal((await api.seek_playtest_frame({...input, capture: {...input.capture, runId: 'stale'}})).error.code, 'not_ready');
  assert.deepEqual(unwrap(await api.seek_playtest_frame(input, controller.signal)), receipt);
  assert.deepEqual(calls.at(-1), {input, signal: controller.signal});
});

test('Summer project context reports the active run and its observed capabilities', () => {
  let observation = {supported: null, ready: false};
  const {agent, api, recorder, start} = fixture(undefined, {observationState: () => observation});
  assert.deepEqual(agent.getSummerProjectContext(false, null), api.get_project_context());
  assert.equal(unwrap(agent.getSummerProjectContext(true, null)).capabilityDetails.run, null);

  const {identity, state, exit} = start();
  recorder.setContext({projectId: 'other-project', editorRevision: editorRevision + 1});
  const pending = unwrap(agent.getSummerProjectContext(true, 'pending'));
  assert.equal(pending.projectId, 'other-project');
  assert.equal(pending.capabilityDetails.pendingAttemptId, 'pending');
  assert.equal(pending.capabilityDetails.run.runId, identity.runId);
  assert.equal(pending.capabilityDetails.run.projectId, projectId);
  assert.equal(pending.capabilityDetails.run.revision, editorRevision);
  assert.deepEqual(pending.capabilityDetails.run.capabilities.observation, {supported: null, ready: false});
  assert.deepEqual(pending.capabilityDetails.run.capabilities.inputScript, {supported: false, ready: false});

  observation = {supported: true, ready: true};
  state('running');
  const ready = unwrap(agent.getSummerProjectContext(true, null)).capabilityDetails.run;
  assert.equal(ready.state, 'running');
  assert.deepEqual(ready.capabilities.observation, unwrap(api.get_run({runId: identity.runId})).observation);
  exit();
  assert.equal(unwrap(agent.getSummerProjectContext(true, null)).capabilityDetails.run, null);
});

test('runtime_set validates inputs and only forwards writes for the requested live run', async () => {
  const writes = [];
  const {api, agent, start} = fixture(undefined, undefined, {
    runtimeWriteState: () => ({supported: true, ready: true, version: 1}),
    async setRuntimeProperty(input, signal) {
      writes.push({input, signal});
      return {ok: true, result: {outcome: 'applied', observedValue: input.value}};
    },
  });
  const run = start();
  run.state('running');
  const {runId} = run.identity;
  const input = {runId, path: '/root/Player', expectedInstanceId: '9007199254740993',
    property: 'position', value: {x: 192, y: 256}};
  const trace = [];
  agent.subscribe(call => trace.push(call));
  assert.deepEqual(api.get_run({runId}).result.runtimeWrite, {supported: true, ready: true, version: 1});
  assert.equal((await api.runtime_set({...input, property: 'visible'})).error.code, 'invalid_input');
  let getterCalls = 0;
  assert.equal((await api.runtime_set({...input, value: {get x() { return ++getterCalls; }, y: 256}})).error.code, 'invalid_input');
  assert.equal(getterCalls, 0);
  assert.deepEqual(trace.at(-1).input, {omitted: true});
  assert.equal((await api.runtime_set({...input, runId: 'other'})).error.code, 'not_found');
  assert.equal((await api.runtime_set(input, AbortSignal.abort())).error.code, 'cancelled');
  const reply = unwrap(await api.runtime_set(input));
  assert.deepEqual(reply.observedValue, input.value);
  assert.deepEqual(writes, [{input: {...input, timeoutMs: 5000}, signal: undefined}]);
  run.exit();
  assert.equal((await api.runtime_set(input)).error.code, 'run_ended');
  assert.equal(writes.length, 1);
});

test('check admission, original revision, and diagnostic projection preserve source facts', async () => {
  const {recorder, api, calls} = fixture();
  assert.equal((await api.check({...request, expectedEditorRevision: 6})).error.code, 'revision_conflict');
  assert.equal(api.play({...request, projectId: 'previous'}).error.code, 'revision_conflict');
  assert.deepEqual(calls, {check: 0, play: 0, stop: []});

  const completed = unwrap(await api.check(request));
  assert.equal(completed.status, 'completed');
  assert.equal(completed.scope, 'typecheck');
  assert.equal(completed.sourceHash, sourceHash);
  assert.equal(completed.diagnostics.items[0].code, 2322);
  const recordInput = {projectId, editorRevision, checkId: completed.checkId};
  const projected = unwrap(api.get_diagnostics({...recordInput, path: 'res://other.ts'}));
  assert.equal(projected.check.diagnostics.counts.error, 1);
  assert.deepEqual(projected.check.diagnostics.items, []);
  assert.equal(calls.check, 1);

  const first = recorder.startCheck(projectId, editorRevision);
  recorder.setContext({editorRevision: 8});
  const next = recorder.startCheck(projectId, 8);
  recorder.finishCheck(next, {diagnostics: [], sourceHash});
  const late = recorder.finishCheck(first, undefined, debugFailure('check-request', Error('Worker lost')));
  assert.equal(late.status, 'failed');
  assert.equal(late.sourceHash, undefined);
  assert.equal(late.diagnostics.observed, false);
  assert.equal(unwrap(api.get_diagnostics({projectId, editorRevision: 8})).check.checkId, next.checkId);
  assert.equal(unwrap(api.get_diagnostics({...recordInput, checkId: late.checkId})).check.error.stage, 'check-request');

  const rejected = recorder.finishCheck(recorder.startCheck(projectId, 8),
    {error: 'Error: E_SOURCE_SYNC: failed', diagnostics: [typeError]});
  assert.equal(rejected.error.diagnostic.code, 'E_SOURCE_SYNC');
  assert.equal(rejected.diagnostics.observed, false);
});

test('script check scopes raw diagnostics before truncation and retains the original project check', async () => {
  const recorder = createDebugRecorder();
  const otherErrors = Array.from({length: 110}, () => ({...typeError, file: '/src/other.ts'}));
  let checks = 0, finish;
  const agent = createPlaygroundApi(recorder, {
    supportsProject: () => true,
    hasScript: path => path === typeError.file,
    check(path) {
      const context = recorder.api.getContext().result;
      const request = recorder.startCheck(context.projectId, context.editorRevision);
      checks++;
      return new Promise(resolve => {finish = response => resolve(recorder.finishCheck(request, response, undefined, path));});
    },
    play: () => assert.fail('Script checking must not start a build'),
    stopRun: () => assert.fail('Script checking must not stop a run'),
  });
  assert.equal((await agent.getScriptErrors(typeError.file)).error.code, 'not_ready');
  recorder.setContext({projectId, editorRevision, release: {status: 'available', value: release}});
  assert.equal((await agent.getScriptErrors('/src/missing.ts')).error.code, 'not_found');
  assert.equal(checks, 0);

  const pending = agent.getScriptErrors(typeError.file);
  recorder.setContext({editorRevision: 8});
  finish({diagnostics: [...otherErrors, typeError], sourceHash});
  const scoped = unwrap(await pending);
  assert.equal(scoped.editorRevision, editorRevision);
  assert.equal(scoped.sourceHash, sourceHash);
  assert.equal(scoped.path, 'res://src/start.ts');
  assert.deepEqual(scoped.diagnostics, {observed: true, counts: {error: 1, warning: 0, info: 0}, omittedCount: 0,
    items: [{severity: 'error', code: 2322, message: typeError.message, location: {file: typeError.file, line: 4, column: 6}}]});
  const retained = recorder.getCheck(scoped.checkId);
  assert.equal(retained.diagnostics.counts.error, 111);
  assert(retained.diagnostics.items.every(item => item.location.file === '/src/other.ts'));

  const clean = agent.getScriptErrors(typeError.file);
  finish({diagnostics: otherErrors, sourceHash});
  assert.equal(unwrap(await clean).diagnostics.counts.error, 0);
  const failed = agent.getScriptErrors(typeError.file);
  finish({error: 'Worker reported an error'});
  assert.equal(unwrap(await failed).status, 'failed');
  assert.equal(unwrap(await failed).diagnostics.observed, false);
});

test('an out-of-order check is queryable when returned and does not supersede a newer default', async () => {
  let finishFirst;
  const gate = new Promise(resolve => { finishFirst = resolve; });
  const {api} = fixture(sequence => sequence === 1 ? gate : undefined);
  const pending = api.check(request);
  const completed = [];
  for (let index = 0; index < 16; index++) completed.push(unwrap(await api.check(request)));
  finishFirst();

  const late = unwrap(await pending);
  const query = {projectId, editorRevision};
  assert.equal(unwrap(api.get_diagnostics({...query, checkId: late.checkId})).check.checkId, late.checkId);
  assert.equal(unwrap(api.get_diagnostics(query)).check.checkId, completed.at(-1).checkId);
  assert.equal(api.get_diagnostics({...query, checkId: completed[0].checkId}).error.code, 'not_found');
});

test('Summer diagnostics follows the newest attempt for the captured editor version', () => {
  const {agent, api, recorder, calls, start} = fixture();
  recorder.setContext({editorRevision: null});
  assert.equal(agent.getSummerDiagnostics().error.code, 'not_ready');
  recorder.setContext({editorRevision});
  assert.deepEqual(unwrap(agent.getSummerDiagnostics()), {projectId, editorRevision, check: null, build: null, run: null});
  const attemptId = recorder.startBuild(projectId, editorRevision);
  const original = start(attemptId);
  original.state('running');
  assert.equal(unwrap(agent.getSummerDiagnostics()).run.identity.runId, original.identity.runId);
  assert.equal(unwrap(api.get_diagnostics({projectId, editorRevision})).run, null);
  const newer = recorder.startBuild(projectId, editorRevision);
  const pending = unwrap(agent.getSummerDiagnostics());
  assert.equal(pending.build.attemptId, newer);
  assert.equal(pending.build.status, 'pending');
  assert.equal(pending.build.diagnostics.observed, false);
  assert.equal(pending.build.diagnostics.counts, undefined);
  assert.equal(pending.run, null);
  recorder.recordCompileResponse(newer, {diagnostics: [typeError]});
  assert.equal(unwrap(agent.getSummerDiagnostics()).build.status, 'failed');
  assert.equal(unwrap(agent.getSummerDiagnostics()).run, null);
  assert.equal(unwrap(api.get_run({runId: original.identity.runId})).state, 'running');

  const previous = recorder.startCheck(projectId, editorRevision);
  recorder.setContext({editorRevision: editorRevision + 1});
  const repaired = recorder.startCheck(projectId, editorRevision + 1);
  recorder.finishCheck(repaired, {diagnostics: [], sourceHash});
  recorder.finishCheck(previous, {diagnostics: [typeError], sourceHash});
  const scoped = unwrap(agent.getSummerDiagnostics());
  assert.equal(scoped.check.checkId, repaired.checkId);
  assert.equal(scoped.check.diagnostics.counts.error, 0);
  assert.equal(scoped.build, null);
  assert.equal(scoped.run, null);
  recorder.setContext({projectId: 'another-project'});
  assert.equal(unwrap(agent.getSummerDiagnostics()).check, null);
  assert.deepEqual(calls, {check: 0, play: 0, stop: []});
});

test('Summer debugger errors distinguishes open launch intent from a build that ended without a session', () => {
  const {agent, recorder, api, start} = fixture();
  const query = (pendingAttemptId = null) => unwrap(agent.getSummerDebuggerErrors(false, pendingAttemptId));
  recorder.setContext({editorRevision: null});
  assert.equal(agent.getSummerDebuggerErrors(false, null).error.code, 'not_ready');
  recorder.setContext({editorRevision});
  assert.deepEqual(query(), {projectId, editorRevision, status: 'no_session', reason: 'no_retained_attempt', entries: []});
  const old = start();
  old.state('running');

  const attemptId = recorder.startBuild(projectId, editorRevision);
  assert.equal(query().status, 'pending');
  const variant = 'single-pack';
  recorder.recordCompileResponse(attemptId, {variant, pack: new Uint8Array([1]),
    manifest: {variant, buildKey, artifactId}, diagnostics: [], sourceHash});
  assert.deepEqual(query(attemptId), {projectId, editorRevision, status: 'pending', entries: [],
    build: {attemptId, sourceHash}});
  recorder.beginPreview(attemptId);
  assert.equal(query().status, 'pending');
  recorder.skipPreview(attemptId);
  assert.equal(query().status, 'no_session');
  assert.equal(query().reason, 'attempt_ended_without_session');
  assert.equal(unwrap(api.get_run({runId: old.identity.runId})).state, 'running');
});

test('Summer debugger errors preserves run scope, real capture and independent terminal facts', () => {
  const {agent, recorder, api, start} = fixture();
  const query = (stack = false) => unwrap(agent.getSummerDebuggerErrors(stack, null));
  // A valid multibyte stack must fit in the exit event even with session facts.
  const diagnostic = {source: 'godotjs', message: 'shared marker', stack: '错'.repeat(32768)};
  function hostExit(run, capture, failure) {
    recorder.recordRunEvent({type: 'exit', report: {...run.identity, reason: failure ? 'crashed' : 'clean-exit', code: 0,
      engineOutcome: {kind: 'native-exit', code: 0}, hostCleanup: {status: 'complete'},
      ...(capture ? {runtimeFailureCapture: capture} : {}),
      ...(failure ? {diagnostic: failure} : {}),
      sessionFacts: {schemaVersion: 1, nativeExit: {code: 0}, hostCleanup: 'complete',
        runtimeSummary: 'sealed', entryCleanup: 'complete', forcedTerminationIssued: false,
        ...(failure ? {failure: {kind: 'runtime', message: failure.message, stack: failure.stack}} : {})}}});
  }
  const failed = start();
  recorder.recordRunEvent({type: 'log', ...failed.identity, level: 'error', text: diagnostic.message, untrusted: true});
  assert.equal(query().status, 'pending');
  const stale = {...failed, identity: {...failed.identity, workerId: 'old-worker'}};
  hostExit(stale, 'observed', diagnostic);
  assert.equal(query().status, 'pending');
  hostExit(failed, 'observed', diagnostic);
  const data = query();
  assert.equal(data.status, 'observed');
  assert.equal(data.runId, failed.identity.runId);
  assert.equal(data.build.sourceHash, sourceHash);
  assert.deepEqual(data.entries, [{source: 'runtime-binding', diagnostic: {source: 'godotjs', message: diagnostic.message}}]);
  assert.equal(data.exit, undefined);
  assert(!JSON.stringify(data).includes(diagnostic.stack));
  assert.deepEqual(query(true).entries[0].diagnostic, diagnostic);
  const exit = unwrap(api.get_run({runId: failed.identity.runId})).exit;
  assert.equal(exit.report.runtimeFailureCapture, 'observed');
  assert.equal(exit.report.code, 0);
  assert.equal(exit.report.reason, 'crashed');
  assert.deepEqual(exit.report.diagnostic, diagnostic);
  const {items} = unwrap(api.read_run_events({runId: failed.identity.runId, kinds: ['exit']}));
  assert.equal(items.length, 1);
  assert.deepEqual(items[0].event.exit, exit);

  const nextRevision = editorRevision + 1;
  recorder.setContext({editorRevision: nextRevision});
  const repaired = start(recorder.startBuild(projectId, nextRevision), nextRevision);
  repaired.state('running');
  recorder.recordRunEvent({type: 'log', ...repaired.identity, level: 'error', text: diagnostic.message, untrusted: true});
  assert.deepEqual(query().entries, []);
  assert.equal(query().status, 'pending');
  hostExit(repaired, 'settled_empty');
  assert.equal(query().status, 'no_reported_error');
  assert.deepEqual(unwrap(api.get_run({runId: failed.identity.runId})).exit, exit);

  const oldAsset = start(recorder.startBuild(projectId, nextRevision), nextRevision);
  hostExit(oldAsset, undefined);
  assert.equal(query().reason, 'capture_unconfirmed');
  const lost = start(recorder.startBuild(projectId, nextRevision), nextRevision);
  lost.exit();
  assert.equal(query().status, 'unavailable');
  assert.equal(unwrap(api.get_run({runId: lost.identity.runId})).exit.evidence, 'editor-local');
  recorder.setContext({editorRevision});
  assert.equal(query().reason, 'run_evicted');
  assert.equal(query().runId, failed.identity.runId);
});

test('diagnostics prioritize errors before truncation and preserve source counts and exit evidence', () => {
  const {agent, api, recorder, start} = fixture();
  const report = [typeError, {...typeError, code: 9000}];
  const input = [...Array.from({length: 100}, () => ({...typeError, category: 'warning'})),
    ...report, {...typeError, category: 'info'}];
  recorder.finishCheck(recorder.startCheck(projectId, editorRevision), {diagnostics: input, sourceHash});
  const attemptId = recorder.startBuild(projectId, editorRevision);
  const original = start(attemptId);
  original.state('exited');
  assert.equal(unwrap(agent.getSummerDiagnostics()).run.exit, null);
  recorder.recordRunEvent({type: 'exit', report: {...original.identity, reason: 'crashed',
    diagnostic: {source: 'browser', message: 'Worker crashed', stack: 'retained only on the run', filename: '/src/start.ts', line: 4}}});
  const data = unwrap(agent.getSummerDiagnostics());
  assert.equal(data.run.availability, 'retained');
  assert.deepEqual(data.run.identity, original.identity);
  assert.equal(data.run.artifactId, artifactId);
  assert.equal(data.run.exit.evidence, 'editor-local');
  assert.equal(data.run.exit.reason, 'crashed');
  assert.equal(data.run.exit.diagnostic.line, 4);
  assert.equal(Object.hasOwn(data.run.exit.diagnostic, 'stack'), false);
  assert.equal(unwrap(api.get_run({runId: original.identity.runId})).exit.report.diagnostic.stack, 'retained only on the run');
  assert.deepEqual(data.check.diagnostics.counts, {warning: 100, error: 2, info: 1});
  assert.equal(data.check.diagnostics.omittedCount, 3);
  assert.deepEqual(data.check.diagnostics.items.slice(0, 3).map(item => [item.severity, item.code]),
    [['error', 2322], ['error', 9000], ['warning', 2322]]);
  assert.deepEqual(unwrap(api.get_diagnostics({projectId, editorRevision})).check.diagnostics, data.check.diagnostics);
  assert.equal(data.build.diagnostics.counts.error, 0);

  for (let revision = editorRevision + 1; revision <= editorRevision + 2; revision++) {
    start(recorder.startBuild(projectId, revision), revision).exit();
  }
  assert.deepEqual(unwrap(agent.getSummerDiagnostics()).run, {availability: 'unavailable', runId: original.identity.runId, attemptId});
});

test('attempt waits bind their own run, while exit requires a receipt', async () => {
  const {recorder, api, start} = fixture();
  const attemptId = unwrap(api.play(request)).attemptId;
  const pending = api.wait_for_event({attemptId, until: 'running'});
  const first = start(attemptId);
  first.state('running');
  const ready = unwrap(await pending);
  assert.equal(ready.build.attemptId, attemptId);
  assert.equal(ready.run.runId, first.identity.runId);
  assert.equal(unwrap(await api.wait_for_event({runId: first.identity.runId, until: 'running'})).outcome, 'reached');

  let settled = false;
  const exit = api.wait_for_event({runId: first.identity.runId, until: 'exited'}).then(value => { settled = true; return value; });
  first.state('exited');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  first.exit();
  assert.equal(unwrap(await exit).run.exit.evidence, 'editor-local');
  assert.equal(unwrap(await api.wait_for_event({attemptId, until: 'running'})).outcome, 'exited_before_condition');

  const second = start();
  second.state('running');
  recorder.recordRunEvent({type: 'log', ...second.identity, level: 'error', text: 'an untrusted message'});
  const diagnostic = unwrap(api.get_diagnostics({projectId, editorRevision, runId: second.identity.runId}));
  assert.equal(diagnostic.run.observed, false);
  assert.equal(diagnostic.build.attemptId, diagnostic.run.attemptId);
  assert.equal(api.get_diagnostics({projectId, editorRevision, attemptId, runId: second.identity.runId}).error.code, 'revision_conflict');
});

test('wait pins an accepted attempt across eviction and settles failures without a session', async () => {
  const {recorder, api} = fixture();
  const attemptId = unwrap(api.play(request)).attemptId;
  const pending = api.wait_for_event({attemptId, until: 'running'});
  for (let index = 0; index < 20; index++) recorder.startBuild(projectId, editorRevision);
  assert.equal(unwrap(api.get_build({attemptId})).status, 'pending');
  recorder.recordCompileResponse(attemptId, {diagnostics: [typeError]});
  const observed = unwrap(await pending);
  assert.equal(observed.outcome, 'no_session');
  assert.equal(observed.build.status, 'failed');
  assert.equal(observed.run, undefined);
  assert.equal(api.get_build({attemptId}).error.code, 'not_found');
});

test('waits reject invalid cancellation signals and release references after genuine aborts', async () => {
  const {recorder, api} = fixture();
  const attemptId = unwrap(api.play(request)).attemptId;
  const input = {attemptId, until: 'running'};
  for (const invalid of [null, {}, new EventTarget(), {aborted: true}]) {
    assert.equal((await api.wait_for_event(input, invalid)).error.code, 'invalid_input');
  }

  const controller = new AbortController();
  const pending = api.wait_for_event(input, controller.signal);
  for (let index = 0; index < 20; index++) recorder.startBuild(projectId, editorRevision);
  assert.equal(unwrap(api.get_build({attemptId})).status, 'pending');
  controller.abort();
  assert.equal((await pending).error.code, 'cancelled');
  assert.equal(api.get_build({attemptId}).error.code, 'not_found');
  assert.equal((await api.wait_for_event(input, controller.signal)).error.code, 'cancelled');
});

test('wait timeouts and cancellation leave operations alone, and stopping checks the run ID', async () => {
  const {api, agent, calls, start} = fixture();
  const first = start();
  const runId = first.identity.runId;
  assert.equal(unwrap(await api.wait_for_event({runId, until: 'running', timeoutMs: 5})).outcome, 'timeout');
  assert.equal(unwrap(api.get_run({runId})).state, 'loading-frame');
  const pending = api.wait_for_event({runId, until: 'running'});
  agent.cancelWaits();
  assert.equal((await pending).error.code, 'cancelled');
  assert.equal(api.stop({runId: 'unknown'}).error.code, 'not_found');
  assert.equal(unwrap(api.stop({runId})).status, 'stopping');
  assert.deepEqual(calls.stop, [runId]);
  first.exit();
  const next = start();
  next.state('running');
  assert.equal(unwrap(api.stop({runId})).status, 'exited');
  assert.deepEqual(calls.stop, [runId]);
  assert.equal(unwrap(api.get_run({runId: next.identity.runId})).state, 'running');
});

test('runtime observation validates input before abort and checks retained ownership before dispatch', async () => {
  const observed = [];
  const {api, start} = fixture(undefined, {
    observationState: () => ({supported: true, ready: true, version: 1}),
    async getRuntimeTree(input) {
      observed.push(input.runId);
      return {ok: true, result: {nodes: []}};
    },
    async inspectRuntimeNode(input) {
      observed.push(input.runId);
      return {ok: false, error: {code: 'node_not_found', message: 'missing node'}};
    },
  });
  const first = start();
  first.state('running');
  const {runId} = first.identity;
  const node = {runId, path: '/root/Main/Player', properties: ['position']};
  const cancelled = AbortSignal.abort();
  assert.equal((await api.get_runtime_tree({runId: 'unknown', depth: -1}, cancelled)).error.code, 'invalid_input');
  assert.equal((await api.get_runtime_tree({runId: 'unknown'}, cancelled)).error.code, 'cancelled');
  assert.equal((await api.get_runtime_tree({runId: 'unknown'})).error.code, 'not_found');
  assert.equal((await api.inspect_runtime_node({...node, properties: ['script']})).error.code, 'invalid_input');
  assert.deepEqual(observed, []);

  const run = unwrap(api.get_run({runId}));
  assert.deepEqual(run.observation, {supported: true, ready: true, version: 1});
  assert.deepEqual(run.interaction, {supported: false, ready: false});
  assert.deepEqual(unwrap(await api.get_runtime_tree({runId})), {nodes: []});
  assert.equal((await api.inspect_runtime_node(node)).error.code, 'node_not_found');
  first.state('stopping');
  assert.equal((await api.inspect_runtime_node(node)).error.code, 'run_ended');
  first.exit();
  assert.equal((await api.get_runtime_tree({runId})).error.code, 'run_ended');
  for (let index = 0; index < 4; index++) start().exit();
  assert.equal((await api.get_runtime_tree({runId})).error.code, 'not_found');
  assert.deepEqual(observed, [runId, runId]);
});

test('runtime observation reports unsupported for a known run without an observation backend', async () => {
  const {api, start} = fixture();
  const run = start();
  run.state('running');
  const {runId} = run.identity;
  assert.deepEqual(unwrap(api.get_run({runId})).observation, {supported: false, ready: false});
  assert.equal((await api.get_runtime_tree({runId})).error.code, 'unsupported');
});


test('new property methods validate and bind the requested retained run before backend access', async () => {
  const calls = [];
  const backend = {
    runtimePropertiesState: () => ({supported: true, ready: true, version: 1}),
    describeRuntimeProperties: async value => {calls.push(['describe', value]); return {ok: true, result: {mode: 'enumerate'}};},
    readRuntimeProperties: async value => {calls.push(['read', value]); return {ok: true, result: {outcome: 'completed'}};},
    writeRuntimeProperty: async value => {calls.push(['write', value]); return {ok: true, result: {outcome: 'applied'}};},
  };
  const {api, start} = fixture(undefined, undefined, undefined, backend);
  const run = start(); run.state('running');
  const target = {runId: run.identity.runId, path: '/root/Player', expectedInstanceId: '33'};
  assert.equal(api.get_run({runId: target.runId}).result.runtimeProperties.ready, true);
  assert.equal((await api.read_runtime_properties({...target, properties: []})).error.code, 'invalid_input');
  assert.equal((await api.describe_runtime_properties({...target, runId: 'foreign'})).error.code, 'not_found');
  assert.equal((await api.write_runtime_property({...target, property: 'health', value: {type: 'int', value: 1.5}})).error.code, 'invalid_input');
  assert.equal((await api.read_runtime_properties({...target, properties: [{name: 'health', expectedType: 'int'}]}, AbortSignal.abort())).error.code, 'cancelled');
  assert.equal(calls.length, 0);
  await api.describe_runtime_properties(target);
  await api.read_runtime_properties({...target, properties: [{name: 'health', expectedType: 'int'}]});
  await api.write_runtime_property({...target, property: 'health', value: {type: 'int', value: 40}});
  assert.deepEqual(calls.map(([kind]) => kind), ['describe', 'read', 'write']);
  for (const [,input] of calls) {
    assert.equal(input.runId, target.runId); assert.equal(input.timeoutMs, 5000);
    assert.equal(Object.hasOwn(input, 'kind'), false);
  }
  run.exit();
  assert.equal((await api.describe_runtime_properties(target)).error.code, 'run_ended');
  assert.equal(calls.length, 3);
});

test('missing property backend reports an explicit unsupported capability', async () => {
  const {api, start} = fixture(); const run = start(); run.state('running');
  assert.deepEqual(api.get_run({runId: run.identity.runId}).result.runtimeProperties, {supported: false, ready: false});
  assert.equal((await api.describe_runtime_properties({runId: run.identity.runId, path: '/root/Player', expectedInstanceId: '33'})).error.code, 'unsupported');
});

test('property tracing never calls inherited array hooks or rejected input accessors', async () => {
  let getters = 0;
  class Names extends Array {
    get every() {getters++; throw Error('every');}
    get [Symbol.iterator]() {getters++; throw Error('iterator');}
    get toJSON() {getters++; throw Error('toJSON');}
  }
  const inputs = [], trace = [];
  const backend = {describeRuntimeProperties: async input => {inputs.push(input); return {ok: true, result: {mode: 'names'}};}};
  const {api, agent, start} = fixture(undefined, undefined, undefined, backend);
  const run = start();run.state('running');
  const unsubscribe = agent.subscribe(call => trace.push(call));
  const target = {runId: run.identity.runId, path: '/root/Player', expectedInstanceId: '33'};
  assert.equal((await api.describe_runtime_properties({...target, names: new Names('health')})).ok, true);
  assert.deepEqual(inputs[0].names, ['health']);
  assert.deepEqual(trace[0].input.names, ['health']);
  const rejected = {...target, get names() {getters++; return ['health'];}};
  assert.equal((await api.describe_runtime_properties(rejected)).error.code, 'invalid_input');
  assert.deepEqual(trace.at(-1).input, {omitted: true});
  assert.equal(getters, 0);
  unsubscribe();
});

test('full live runs reject custom counter targets before opening the browser', async () => {
  for (const counterTarget of [0, 3]) {
    await assert.rejects(runLiveCases({output:import.meta.filename, counterTarget}), /counterTarget must be 1/);
  }
});

test('live preview requires a clean exit for both immediate and deferred stops', async () => {
  const runId = 'run';
  for (const deferred of [false, true]) {
    const exit = {report:{runId, reason:'clean-exit'}};
    const call = async (method, input) => {
      assert.equal(input.runId, runId);
      if (method === 'stop') return {ok:true, result:deferred ? {status:'stopping'} : {status:'exited', exit}};
      assert.equal(method, 'wait_for_event');
      assert.equal(input.until, 'exited');
      return {ok:true, result:{outcome:'reached', run:{exit}}};
    };
    const clean = {};
    await stopAndWait(call, runId, clean);
    assert.equal(clean.exitReason, 'clean-exit');
    assert(clean.stopElapsedMs >= 0);
    assert.equal(clean.stopFailure, undefined);
    const failed = {};
    exit.report.reason = 'forced-worker-termination';
    exit.report.engineOutcome = {kind:'terminate-issued'};
    await assert.rejects(stopAndWait(call, runId, failed), /forced-worker-termination/);
    assert.equal(failed.exitReason, exit.report.reason);
    assert.deepEqual(failed.stopFailure, {runId, exit});
    assert(failed.stopElapsedMs >= 0);
  }
});

test('live control recovers a committed input by key after a Runner timeout', async () => {
  const key = {runId:'run', owner:1, operationId:2};
  const action = {kind:'step', steps:1, inputOnly:true};
  const receipt = {status:'advanced', owner:1, operationId:2};
  const record = {key, action};
  const calls = [];
  const call = async (method, {timeoutMs, ...input}) => {
    calls.push([method, input]);
    if (method === 'control_live_playtest') return {ok:false, error:{code:'timeout'}};
    return {ok:true, result:receipt};
  };
  assert.deepEqual(await settleLiveOperation(call, record), receipt);
  assert.deepEqual(calls, [['control_live_playtest', {...key, ...action}], ['get_live_playtest_operation', key]]);
  assert(record.queried);
});

test('only pending extends the settlement window and repeated replies cannot restart it', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const record = {key:{runId:'run', owner:1, operationId:2}, action:{kind:'step', steps:10}};
  const deadlines = [];
  const repliesAt = [2000, 3000, 7000, 11000, 14000];
  const call = async (method, input, deadline) => {
    deadlines.push(deadline);
    now = repliesAt.shift();
    if (now === 2000) return {ok:false, error:{code:'timeout'}};
    return {ok:true, result:{status:repliesAt.length ? 'pending' : 'advanced'}};
  };
  assert.equal((await settleLiveOperation(call, record)).status, 'advanced');
  assert.deepEqual(deadlines, [5000, 5000, 8000, 12000, 15000]);
});

test('playtest writes reject unknown request keys without filtering stored business data', async () => {
  const calls = [];
  const {api} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async captureInputFrame(_, advance) { calls.push(advance); return {step: 1}; },
      async writeStorage(_, changes) { calls.push(changes); return {step: 2}; },
    }),
  });
  const identity = {archiveId: 'archive', runId: 'run', captureId: 1};
  const changes = [{op: 'set', scope: 'player', key: 'level', value: {events: [], dryRun: true}}];
  const frame = {...identity, inputTimeMs: 15};
  for (const request of [{...frame, events: []}, {...frame, input: Array(1)}, {...frame, pointers: Array(1)}])
    assert.equal((await api.capture_playtest_input_frame(request)).error?.code, 'invalid_input');
  for (const request of [{...identity, changes, dryRun: true}, {...identity, changes: Array(1)}])
    assert.equal((await api.write_playtest_storage(request)).error?.code, 'invalid_input');
  assert.deepEqual(calls, []);
  unwrap(await api.capture_playtest_input_frame({...frame, storage: changes}));
  unwrap(await api.write_playtest_storage({...identity, changes}));
  assert.deepEqual(calls, [{steps: 1, inputOnly: true, inputTimeMs: 15, storage: changes}, changes]);
});
