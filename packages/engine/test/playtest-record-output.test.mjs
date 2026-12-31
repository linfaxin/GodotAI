import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { mixedFramePlan, readPlaytestArchive, withPlaytestSnapshot } from '../../../scripts/playtest-archive.mjs';
import { checkStepRender, verifyPlaytest } from '../../../scripts/playtest-run.mjs';
import { stepSceneQuery } from '../../../scripts/playtest-render.mjs';
import { runProjectPlaytests } from '../../../scripts/playtest-project-tests.mjs';
import { runPlaytestSuite } from '../../../scripts/playtest-suite.mjs';
import { publishPlaytestArchive, publishPlaytestCopy, publishPlaytestRecording, recoverPlaytestRecording, withPlaytestArchiveCopy, writePlaytestArchive } from '../../../scripts/playtest-record-output.mjs';
import { finishPlaytestDryRun, markPlaytestDryRun, readPlaytestDryRun } from '../../../scripts/playtest-dry-run.mjs';
import { PLAYTEST_STORE_DELTA_VERSION, PlaytestArchive, playtestDigest } from '../dist/playtest/archive.js';

const countChecks = [{ at: 'last', field: '/store/count', equals: 4 }];

async function fixture() {
  const identity = '1'.repeat(64);
  const bytes = Buffer.from('fixture');
  const sha256 = await playtestDigest(bytes);
  const receipt = { sha256, bytes: bytes.byteLength };
  const files = ['preview.html', 'demo-release.json', 'engine.js', 'engine.wasm'];
  const descriptor = Buffer.from(JSON.stringify({ id: identity, engine: {
    javascript: { path: 'engine.js', ...receipt }, wasm: { path: 'engine.wasm', ...receipt },
  } }));
  const manifest = Buffer.from(JSON.stringify({ engineReleaseId: identity,
    payloads: Object.fromEntries(files.map(name => [name, receipt])) }));
  const descriptorHash = await playtestDigest(descriptor), candidateId = await playtestDigest(manifest);
  const initial = { store: { count: 0 }, native: {}, assertions: { counted: false } };
  return {
    header: { buildKey: identity, artifactId: identity, releaseId: identity, descriptorHash, candidateId,
      recordingRun: { runId: 'record-test', workerId: 'record-worker', runConfigurationHash: identity },
      sourceRevision: 0, compiled: { buildKey: identity, artifactId: identity, engineReleaseId: identity, packSha256: sha256 },
      packs: [sha256], contract: { version: 1, stateVersion: 'fixture-v1', tickRate: 60, actions: ['press'],
        assertions: { counted: 'target' } }, initial },
    assets: [
      { path: 'engine-release.json', sha256: descriptorHash, bytes: descriptor.toString('utf8') },
      { path: 'manifest.json', sha256: candidateId, bytes: manifest.toString('utf8') },
      ...[...files, `packs/${sha256}.pck`].map(path => ({ path, sha256, bytes: bytes.toString('utf8') })),
    ],
    frame: { step: 1, ...initial, input: [], held: [], effects: [], clock: { physicsFrame: 1, iteration: 1, rendersBeforeStep: 1 } },
  };
}

async function storeFixture(archive, { assets }) {
  archive.setProject('{}');
  for (const asset of assets) await archive.addAsset({ ...asset, bytes: Buffer.from(asset.bytes) });
}

async function writeThreeFrameFixture(filename) {
  const data = await fixture();
  const writer = await publishPlaytestRecording(filename, data.header, archive => storeFixture(archive, data));
  try {
    const frames = [1, 2, 3].map(step => ({ ...data.frame, step, store: { count: step } }));
    writer.archive.append('original', frames);
    writer.archive.finish('original', 'complete');
    return writer.archive.frameList('original').items.map(item => item.frameId);
  } finally { writer.close(); }
}

async function replaceFinalFrame(filename, count) {
  return writePlaytestArchive(filename, archive => {
    const old = archive.frameTarget('original', 3);
    const expected = archive.continuationExpectation('original', 2);
    archive.continueAndAppendFirst(expected, 'fallback', { ...old.frame, store: { count } },
      { run: archive.header.recordingRun, captureId: 1 });
    archive.finish('original', 'complete');
    return archive.frameTarget('original', 3).frameId;
  });
}

test('project assertions share the verified snapshot and annotate only their original frame', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-project-snapshot-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manifest = path.join(directory, 'tests.json');
  await writeFile(manifest, JSON.stringify({ version: 1, tests: [{ name: 'counter', project: 'project.json', input: 'input.json',
    checks: [{ at: 'last', field: '/store/count', equals: 99 }, { at: 2, field: '/store/count', equals: 0 }] }] }));
  let source, ids, replacement;
  const report = await runProjectPlaytests(manifest, {
    site: directory, out: path.join(directory, 'output'), withSnapshot: withPlaytestSnapshot,
    async record(project, { input, out }) {
      assert.equal(project, path.join(directory, 'project.json'));
      assert.equal(input, path.join(directory, 'input.json'));
      source = out;
      ids = await writeThreeFrameFixture(source);
      return { ok: true, committedThrough: 3, frameId: ids[3] };
    },
    async execute(operation, filename) {
      assert.equal(operation, 'verify');
      assert.notEqual(filename, source);
      replacement = await replaceFinalFrame(source, 99);
      return { ok: true, through: 3 };
    },
    addFeedback: (filename, { timeline, step, frameId }, text) => writePlaytestArchive(filename, archive =>
      ({ feedback: archive.addFeedback(timeline, step, text, frameId) })),
  });
  const [result] = report.tests;
  assert.equal(report.ok, false);
  assert.equal(result.error, undefined);
  assert.notEqual(replacement, ids[3]);
  assert.deepEqual(result.checks.map(check => [check.frameId, check.actual, check.feedback.status]),
    [[ids[3], 3, 'unavailable'], [ids[2], 2, 'attached']]);
  assert.equal(result.checks[0].feedback.code, 'frame_unavailable');
  const { archive, close } = await readPlaytestArchive(source, { stateOnly: true });
  try {
    assert.equal(archive.feedbackAt('original', 3, null, replacement).items.length, 0);
    assert.equal(archive.feedbackAt('original', 2, null, ids[2]).items[0].frameId, ids[2]);
  } finally { close(); }
});

test('project and suite verification reject a content-identical head replacement before their snapshot', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-captured-head-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const manifest = path.join(directory, 'tests.json');
  const suite = path.join(directory, 'suite.json');
  await writeFile(manifest, JSON.stringify({ version: 1, tests: [{ name: 'counter', project: 'game.json', input: 'input.json',
    checks: [{ at: 'last', field: '/store/count', equals: 3 }] }] }));
  await writeFile(suite, JSON.stringify({ version: 1, project: 'game.json', input: 'input.json',
    rounds: [{ id: 'next', candidate: 'candidate.json', assertion: 'counted', checks: countChecks, feedback: 'use original frame' }] }));
  const options = {
    site: directory, withSnapshot: withPlaytestSnapshot,
    execute(operation, filename, args) {
      assert.equal(operation, 'record');
      return options.record(filename, { out: args[args.indexOf('--out') + 1] });
    },
    async record(project, { out: source }) {
      const frameId = (await writeThreeFrameFixture(source))[3];
      assert.notEqual(await replaceFinalFrame(source, 3), frameId);
      return { ok: true, committedThrough: 3, frameId };
    },
    addFeedback: () => assert.fail('replacement must not receive feedback'),
    verify: () => assert.fail('replacement must not be used as a candidate source'),
  };
  const projects = await runProjectPlaytests(manifest, { ...options, out: path.join(directory, 'projects') });
  assert.equal(projects.ok, false);
  assert.match(projects.tests[0].error, /Captured playtest head changed/);
  assert.equal(projects.tests[0].replay, undefined);
  const rounds = await runPlaytestSuite(suite, { ...options, out: path.join(directory, 'rounds') });
  assert.equal(rounds.ok, false);
  assert.match(rounds.error, /Captured playtest head changed/);
  assert.equal(rounds.accepted, null);
});

test('suite refuses feedback or candidate comparison after a content-identical re-recording of its accepted head', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-suite-snapshot-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = path.join(directory, 'suite.json');
  await writeFile(config, JSON.stringify({ version: 1, project: 'game.json', input: 'input.json',
    rounds: [{ id: 'second', candidate: 'candidate.json', assertion: 'counted', checks: countChecks, feedback: 'preserve this frame' }] }));
  let source, sourceTimelineSha256, originalId, newId;
  const result = await runPlaytestSuite(config, {
    site: directory, out: path.join(directory, 'output'), withSnapshot: withPlaytestSnapshot,
    async execute(operation, filename, args) {
      if (operation === 'record') {
        source = args[args.indexOf('--out') + 1];
        originalId = (await writeThreeFrameFixture(source))[3];
        return { ok: true, committedThrough: 3, frameId: originalId };
      }
      assert.equal(operation, 'verify');
      const reader = await readPlaytestArchive(filename, { stateOnly: true });
      try { sourceTimelineSha256 = await reader.archive.timelineDigest('original', 3); }
      finally { reader.close(); }
      newId = await replaceFinalFrame(source, 3);
      return { ok: true, through: 3, timeline: 'original', sourceTimelineSha256, source: { buildKey: 'a', artifactId: 'b' } };
    },
    addFeedback: () => assert.fail('mismatched accepted version must not receive feedback'),
    verify: () => assert.fail('mismatched accepted version must not be replayed as candidate source'),
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /Accepted suite version changed/);
  assert.equal(result.accepted.frameId, originalId);
  assert.notEqual(originalId, newId);
  const reader = await readPlaytestArchive(source, { stateOnly: true });
  try { assert.equal(await reader.archive.timelineDigest('original', 3), sourceTimelineSha256); }
  finally { reader.close(); }
});

async function checkSuitePublication(t, replayPasses) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-suite-publish-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const config = path.join(directory, 'suite.json');
  const out = path.join(directory, 'output');
  const published = path.join(out, 'candidate.godotrecord');
  await writeFile(config, JSON.stringify({ version: 1, project: 'game.json', input: 'input.json',
    rounds: [{ id: 'candidate', candidate: 'candidate.json', assertion: 'counted', checks: countChecks, feedback: 'use original frame' }] }));
  let originalHead, candidateHead, replayCount = 0;
  const result = await runPlaytestSuite(config, {
    site: directory, out, withSnapshot: withPlaytestSnapshot,
    async execute(operation, filename, args) {
      if (operation === 'record') {
        originalHead = (await writeThreeFrameFixture(args[args.indexOf('--out') + 1]))[3];
        return { ok: true, committedThrough: 3, frameId: originalHead };
      }
      assert.equal(operation, 'verify');
      assert.notEqual(filename, published);
      assert.notEqual(filename, path.join(out, 'baseline.godotrecord'));
      await assert.rejects(stat(published), { code: 'ENOENT' });
      const reader = await readPlaytestArchive(filename, { stateOnly: true });
      try {
        const candidate = replayCount++ > 0;
        assert.equal(reader.archive.frameTarget('original', 3).frameId, candidate ? candidateHead : originalHead);
        if (candidate && !replayPasses) return { ok: false, reason: 'diverged' };
        const { buildKey, artifactId } = reader.archive.header;
        return { ok: true, through: 3, timeline: 'original', sourceTimelineSha256: await reader.archive.timelineDigest('original', 3),
          source: { buildKey, artifactId } };
      } finally { reader.close(); }
    },
    addFeedback: (filename, { timeline, step, frameId }, text) => writePlaytestArchive(filename, archive => {
      assert.equal(frameId, originalHead);
      return { feedback: archive.addFeedback(timeline, step, text, frameId) };
    }),
    async verify(snapshot, { timeline, step, frameId, candidateOutput, checks }) {
      assert.deepEqual(checks, [{ ...countChecks[0], at: step }]);
      assert.equal(timeline, 'original');
      assert.equal(step, 3);
      assert.equal(frameId, originalHead);
      assert.notEqual(candidateOutput, published);
      const reader = await readPlaytestArchive(snapshot, { stateOnly: true });
      try {
        assert.equal(reader.archive.frameTarget(timeline, step, frameId).frameId, originalHead);
        candidateHead = (await writeThreeFrameFixture(candidateOutput))[3];
        const { buildKey, artifactId } = reader.archive.header;
        return { ok: true, through: 3, candidate: { buildKey, artifactId } };
      } finally { reader.close(); }
    },
  });
  assert.equal(result.ok, replayPasses);
  assert.equal(replayCount, 2);
  if (!replayPasses) {
    assert.equal(result.accepted.frameId, originalHead);
    await assert.rejects(stat(published), {code:'ENOENT'});
    return;
  }
  assert.equal(result.accepted.frameId, candidateHead);
  assert.equal(result.accepted.archive, published);
  const reader = await readPlaytestArchive(published, { stateOnly: true });
  try { assert.equal(reader.archive.frameTarget('original', 3).frameId, candidateHead); }
  finally { reader.close(); }
}

test('CLI rejects bad repair checks before opening the archive', async () => {
  const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
  const candidate = ['--candidate', 'v2', '--site', 'site', '--assertion', 'counted'];
  const repair = [...candidate, '--candidate-mode', 'repair'];
  for (const [args, location] of [
    [repair, '/checks'],
    [[...repair, '--checks', '{'], '/checks'],
    [[...candidate, '--checks', '[]'], '/checks'],
    [['--checks', '[]'], '/checks'],
    [[...repair, '--checks', JSON.stringify([{ ...countChecks[0], field: '/assertions/counted' }])], '/checks/0/field'],
  ]) {
    await assert.rejects(promisify(execFile)(process.execPath, [cli, 'verify', 'missing.godotrecord', ...args]), error => {
      const result = JSON.parse(error.stderr.trim().split('\n').at(-1));
      assert.equal(error.code, 2);
      assert.equal(result.code, 'CLI_BAD_ARGS');
      assert.equal(result.diagnostics.path, location);
      assert.equal(result.error.split(location).length, 2, 'report the argument path exactly once');
      return true;
    });
  }
});

test('invalid repair checks in a later round prevent baseline recording and feedback writes', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-suite-checks-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'suite.json'), out = path.join(directory, 'out');
  const round = { candidate: 'candidate.json', assertion: 'counted', feedback: 'one more' };
  await writeFile(file, JSON.stringify({ version: 1, project: 'game.json', input: 'input.json',
    rounds: [{ ...round, id: 'first', checks: countChecks }, { ...round, id: 'second' }] }));
  await assert.rejects(runPlaytestSuite(file, { out, execute: assert.fail, addFeedback: assert.fail }),
    { code: 'CLI_BAD_ARGS', diagnostics: { path: '/rounds/1/checks' }, message: /^\/rounds\/1\/checks: 修复验证需要/ });
  await assert.rejects(stat(out), { code: 'ENOENT' });
});

test('suite publishes a replayed candidate', t => checkSuitePublication(t, true));
test('suite keeps a failed candidate unpublished', t => checkSuitePublication(t, false));

test('CLI mixed plans pin one snapshot, preserve order and use only the parked Store reply', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-hit-plan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'archive.godotrecord');
  const ids = await writeThreeFrameFixture(file);
  const at = { step: 3 }, point = { x: 0.25, y: 0.5 }, field = '/count';
  const task = { op: 'hit', at, point, field };
  const tasks = [
    { ...task, taskId: 'live' },
    { taskId: 'saved', op: 'query', at, field },
    { ...task, taskId: 'bad-point', point: { x: 1, y: 0 } },
    { ...task, taskId: 'bad-field', field: 'no-slash' },
    { ...task, taskId: 'unsupported' },
    { ...task, taskId: 'stale' },
    { taskId: 'plain', op: 'hit', at: { frameId: ids[3] }, point },
  ];
  let calls = 0, snapshot;
  const hit = { point: { x: 100, y: 100 }, viewport: { x: 400, y: 200 }, target: null };
  const runtimeStore = { field, found: true, value: 42, storeRevision: 1 };
  const verify = async (filename, request) => {
    calls++;
    if (calls === 1) {
      snapshot = filename;
      await replaceFinalFrame(file, 99);
    }
    assert.notEqual(filename, file);
    assert.equal(filename, snapshot);
    assert.equal(request.frameId, ids[3]);
    assert.deepEqual(request.hit, point);
    assert.equal(request.hitField, calls === 4 ? undefined : field);
    const reader = await readPlaytestArchive(filename, { stateOnly: true });
    try { assert.equal(reader.archive.frameTarget('original', 3, request.frameId).frame.store.count, 3); }
    finally { reader.close(); }
    if (calls === 2) throw Error('unsupported');
    return { ok: true, timeline: request.timeline, through: request.step, frameId: calls === 3 ? ids[2] : request.frameId,
      original: { hit, run: { runId: 'parked' }, ...(request.hitField && { runtimeStore }) } };
  };
  await assert.rejects(mixedFramePlan(file, tasks, { expectedRevision: 'old' }, verify), /revision/);
  await assert.rejects(mixedFramePlan(file, [tasks[0], tasks[0]], {}, verify), /taskId/);
  assert.equal(calls, 0);
  const plan = await mixedFramePlan(file, tasks, { compatibility: '1game' }, verify);
  assert.equal(calls, 4);
  assert.deepEqual(plan.results.map(row => row.taskId), tasks.map(task => task.taskId));
  assert.deepEqual(plan.failures, ['bad-point', 'bad-field', 'unsupported', 'stale']);
  assert.equal(plan.ok, false);
  const [live, saved, , , unsupported, stale, plain] = plan.results;
  assert.equal(live.frameId, ids[3]);
  assert.equal(live.runId, 'parked');
  assert.deepEqual(live.runtimeStore, runtimeStore);
  assert.deepEqual(live.hit, hit);
  assert.equal(saved.value, 3);
  assert.match(unsupported.error.message, /unsupported/);
  assert.match(stale.error.message, /mismatched/);
  assert.equal(plain.ok, true);
  assert.equal('runtimeStore' in plain, false);
  await assert.rejects(stat(snapshot), { code: 'ENOENT' });
});

const visible = { path: '/root/Button', property: 'visible' };

test('step rejects invalid render options before starting a capture or creating a trial', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-render-args-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'archive.godotrecord'), input = path.join(directory, 'script.json');
  await writeThreeFrameFixture(file);
  const bytes = await readFile(file);
  const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
  const step = (...args) => promisify(execFile)(process.execPath, [cli, 'step', file, '--dry-run', '--input', input, ...args]);
  await writeFile(input, JSON.stringify({ steps: [{ steps: 1 }] }));
  await assert.rejects(step('--render-props', input), /requires --check-render/);
  await assert.rejects(step('--check-render', '--render-props', input), /render probes/);
  await assert.rejects(step('--check-render', '--godot', 'unused'), /manual Web steps/);
  await writeFile(input, JSON.stringify({ actions: [{ key: 'Space', holdSteps: 1 }] }));
  await assert.rejects(step('--check-render'), /manual Web steps/);
  assert.deepEqual(await readFile(file), bytes);
  await assert.rejects(stat(file + '.swp'), { code: 'ENOENT' });
});

test('failed first dry-run preflights leave no trial blocking the original archive', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-trial-preflight-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'archive.godotrecord'), input = path.join(directory, 'script.json');
  const ids = await writeThreeFrameFixture(file);
  await writePlaytestArchive(file, archive => archive.addFeedback('original', 3, 'keep', ids[3]));
  const before = await readFile(file);
  const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
  const reject = async (args, expected) => {
    await assert.rejects(promisify(execFile)(process.execPath, [cli, 'step', file, '--dry-run', ...args]), expected);
    await assert.rejects(stat(file + '.swp'), { code: 'ENOENT' });
    assert.deepEqual(await readFile(file), before);
  };
  await writeFile(input, JSON.stringify({ steps: [{ steps: 1 }] }));
  await reject(['--input', input, '--from', '4'], /E_PLAYTEST_STEP_RANGE/);
  await reject(['--input', input, '--expect-head', '2'], /E_PLAYTEST_HEAD_CHANGED/);
  await reject(['--ms', '16'], /variableDelta/);
  await writeFile(input, JSON.stringify({ steps: [{ steps: 1, input: [{ action: 'unknown', pressed: true }] }] }));
  await reject(['--input', input], /undeclared/);
});

function sceneFixture(header, runId, step = 3) {
  const run = { ...header.recordingRun, runId, buildKey: header.buildKey };
  return { step, run, releaseId: header.releaseId, requestId: runId + ':probe:1', mode: 'state', image: null,
    frame: { iteration: 10 }, viewport: { width: 600, height: 300, dpr: 2 },
    properties: [{ ...visible, status: 'value', value: true, instanceId: '2' }],
    tree: { status: 'sampled', truncated: false, nodes: [
      { path: '/root', parentPath: null, name: 'root', type: 'Window', instanceId: '1' },
      { path: visible.path, parentPath: '/root', name: 'Button', type: 'Button', instanceId: '2' },
    ] } };
}

function drawnScene(header, runId, renderSerial, epoch) {
  const { viewport, ...scene } = sceneFixture(header, runId);
  const frame = { iteration: 10, renderSerial };
  return { ...scene, mode: 'rendered', frame, image: {
    ...frame, geometry: { ...viewport, epoch }, sourceWidth: 1200, sourceHeight: 600, width: 16, height: 8,
    mimeType: 'image/png', bytes: [...Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAICAYAAADwdn+XAAAAD0lEQVR4nGNgGAWjgIEBAAIIAAHpSvXHAAAAAElFTkSuQmCC', 'base64')],
  } };
}

test('step scene checks bind the recording and replay to different runs and the committed revision', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-step-scene-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'archive.godotrecord');
  const frameId = (await writeThreeFrameFixture(file))[3];
  const reader = await readPlaytestArchive(file);
  const { header, revision } = reader.archive;
  reader.close();
  const render = stepSceneQuery(header.contract, [visible]);
  assert.throws(() => stepSceneQuery(header.contract, [{ ...visible, property: 'scale' }]), /render probes/);
  const before = drawnScene(header, 'before', 41, 2);
  const sample = { captureId: 1, render: before, clock: { source: 'worker', iteration: 9, rendersBeforeStep: 40 } };
  const capture = { run: before.run, captureId: 1, committedThrough: 3 };
  const committed = { committedFrameId: frameId, committedRevision: revision };
  let calls = 0;
  const after = drawnScene(header, 'after', 3, 1);
  const event = { kind: 'ack', command: 'restore-checkpoint', step: 3, ...after.frame, geometryEpoch: 1 };
  const verify = async (filename, request) => {
    calls++;
    return { ok: filename === file && request.expectedRevision === revision && request.render === render,
      timeline: request.timeline, through: request.step, frameId: request.frameId, original: { run: after.run, render: after, event, restoredFrom: 3 } };
  };
  const check = changes => checkStepRender(file, { header, timeline: 'original', start: 2, capture, sample, committed, render, verify, ...changes });
  assert.equal((await check({ start: 3 })).status, 'skipped');
  assert.equal((await check({ sample: { ...sample, captureId: 2 } })).status, 'unavailable');
  assert.equal((await check({ sample: { ...sample, render: { ...before, step: 2 } } })).status, 'unavailable');
  assert.equal((await check({ sample: { ...sample, render: sceneFixture(header, 'before') } })).status, 'unavailable');
  assert.equal((await check({ sample: { ...sample, clock: { ...sample.clock, rendersBeforeStep: 41 } } })).status, 'unavailable');
  assert.equal(calls, 0);
  assert.equal((await check()).status, 'match');
  event.geometryEpoch = 2;
  assert.equal((await check()).status, 'unavailable');
  event.geometryEpoch = 1;
  after.image.geometry.dpr = 1;
  Object.assign(after.image, { sourceWidth: 600, sourceHeight: 300 });
  assert.equal((await check()).reason, 'viewport');
  after.image.geometry.dpr = 2;
  Object.assign(after.image, { sourceWidth: 1200, sourceHeight: 600 });
  Object.assign(after.tree, { truncated: true, truncationReason: 'node_limit' });
  assert.equal((await check()).reason, 'tree-coverage');
  after.properties[0].value = false;
  assert.equal((await check()).reason, 'tree-coverage');
  after.tree.truncated = false;
  delete after.tree.truncationReason;
  assert.equal((await check()).status, 'mismatch');
  after.run.buildKey = 'different';
  assert.equal((await check()).status, 'unavailable');
  delete after.run.buildKey;
  assert.equal((await check()).status, 'unavailable');
  after.run = before.run;
  after.requestId = before.requestId;
  assert.equal((await check()).reason, 'run-identity');

  await writePlaytestArchive(file, archive => archive.addFeedback('original', 3, 'metadata only', frameId));
  const current = await readPlaytestArchive(file);
  try {
    assert.equal(current.archive.frameTarget('original', 3).frameId, frameId);
    const changed = await check({ verify: (_, request) => verifyPlaytest(current.archive, directory, request) });
    assert.equal(changed.status, 'unavailable');
    assert.match(changed.reason, /revision changed/);
  } finally { current.close(); }
});

test('hit-render preflights budgets and validates each joint receipt against its single restored frame', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-joint-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'archive.godotrecord');
  const ids = await writeThreeFrameFixture(file);
  const { header } = await fixture();
  const at = { frameId: ids[3] }, point = { x: 1 / 3, y: 0.999999 };
  const task = { op: 'hit-render', at, point, render: { tree: { depth: 4 }, props: [visible] } };
  const cases = [
    ['fraction', { field: '' }], ['missing', { field: '/missing' }], ['null', { field: '/nullable' }],
    ['wrong-run'], ['wrong-position'], ['lost-property'], ['lost-hit'], ['offset'], ['rounded-out', { point: { x: 1 - Number.EPSILON, y: 0 } }],
    ['not-ready'], ['wrong-source'],
  ];
  const tasks = [
    { taskId: 'offline', op: 'query', at, field: '/count' },
    { ...task, taskId: 'limit', render: { tree: { limit: 501 } } },
    { ...task, taskId: 'duplicates', render: { tree: {}, props: [visible, visible] } },
    { ...task, taskId: 'override', render: { tree: {}, screenshot: true } },
    ...cases.map(([taskId, changes]) => ({ ...task, taskId, ...changes })),
  ];
  let calls = 0;
  const verify = async (_, request) => {
    const [id] = cases[calls++];
    const { timeline, step, frameId, hitField: field } = request;
    const render = sceneFixture(header, 'web');
    const hit = { point: { x: 100, y: 149.99984741210938 }, viewport: { x: 300, y: 150 }, target: null };
    const { buildKey, artifactId, releaseId } = header;
    const source = { buildKey, artifactId, releaseId, path: timeline, digestThrough: step };
    const runtimeStore = field === '/missing' ? { field, found: false, storeRevision: 1 }
      : { field, found: true, value: field === '' ? { count: 3 } : null, storeRevision: 1 };
    if (id === 'not-ready') throw Error('not_ready');
    if (id === 'offset') hit.point.x++;
    if (id === 'rounded-out') hit.point = { x: 300, y: 0 };
    if (id !== 'lost-hit') render.hit = hit;
    if (id === 'lost-property') render.properties = [];
    if (id === 'wrong-source') source.artifactId = 'unrelated';
    return { ok: request.render.screenshot === false && !!request.expectedRevision, timeline, through: step,
      frameId: id === 'wrong-position' ? ids[2] : frameId, source, original: { buildKey, artifactId, releaseId, runtimeStore,
        run: { ...render.run, runId: id === 'wrong-run' ? 'other' : 'web' }, render, hit: { ...hit, runId: 'web', releaseId, step } } };
  };
  await assert.rejects(mixedFramePlan(file, tasks, { expectedRevision: 'stale' }, verify), /revision/);
  assert.equal(calls, 0);
  const plan = await mixedFramePlan(file, tasks, { compatibility: '1game' }, verify);
  assert.equal(calls, cases.length);
  assert.deepEqual(plan.failures, ['limit', 'duplicates', 'override', ...cases.slice(3).map(([id]) => id)]);
  assert.equal(plan.results[0].value, 3);
  const [fraction, missing, nullable] = plan.results.slice(4);
  assert.equal(fraction.hit.target, null);
  assert.equal(fraction.render.properties[0].value, true);
  assert.deepEqual(fraction.runtimeStore.value, { count: 3 });
  assert.equal('value' in missing.runtimeStore, false);
  assert.equal(nullable.runtimeStore.value, null);
  assert.match(plan.results.find(row => row.taskId === 'not-ready').error.message, /not_ready/);
});

test('CLI frame plans return offline results in order without execution assets', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-mixed-plan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const archive = path.join(directory, 'archive.godotrecord');
  const ids = await writeThreeFrameFixture(archive);
  const db = new DatabaseSync(archive);
  try { assert.equal(db.prepare("DELETE FROM assets WHERE path='engine.wasm'").run().changes, 1); }
  finally { db.close(); }
  const before = await readFile(archive);
  const plan = path.join(directory, 'plan.json');
  await writeFile(plan, JSON.stringify([
    { op: 'query', at: { frameId: ids[1] }, field: '/count' },
    { op: 'render', at: { frameId: ids[2] } },
    { op: 'events', at: { frameId: ids[3] } },
    { op: 'hit', at: { frameId: ids[1] }, point: { x: 1, y: 0 } },
    { op: 'evidence', at: { frameId: ids[1] } },
    { op: 'diff', from: { frameId: ids[1] }, to: { frameId: ids[3] }, field: '/count' },
  ]));
  const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, 'frame', 'plan', archive, '--plan-file', plan], { timeout: 20_000 });
  const { results } = JSON.parse(stdout);
  assert.deepEqual(results.map(result => result.op), ['query', undefined, 'events', undefined, 'evidence', 'diff']);
  assert.deepEqual(results.map(result => result.ok), [true, false, true, false, true, true]);
  assert.equal(results[0].value, 1);
  assert.equal(results[1].error.code, 'invalid_task');
  assert.equal(results[2].frameId, ids[3]);
  assert.equal(results[3].error.code, 'invalid_task');
  assert.equal(results[4].frameId, ids[1]);
  assert.deepEqual(results[5].changes, [{ path: '/count', kind: 'changed', before: 1, after: 3 }]);

  const at = { frameId: ids[1] };
  await writeFile(plan, JSON.stringify([
    { taskId: 'live', op: 'hit', at, point: { x: 0.5, y: 0.5 }, field: '/count' },
    { taskId: 'saved', op: 'query', at, field: '/count' },
  ]));
  const mixed = await promisify(execFile)(process.execPath, [cli, 'frame', 'plan', archive, '--plan-file', plan], { timeout: 20_000 });
  const partial = JSON.parse(mixed.stdout);
  assert.deepEqual(partial.failures, ['live']);
  assert.equal(partial.results[0].error.code, 'read_failed');
  assert.equal(partial.results[1].value, 1);
  assert.deepEqual(await readFile(archive), before);
});

test('CLI feedback paginates inherited frames and writes atomically to main or trial archives', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-feedback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = path.join(directory, 'source.godotrecord');
  const swap = main + '.swp';
  const data = await fixture();
  const writer = await publishPlaytestRecording(main, data.header, archive => storeFixture(archive, data));
  const frames = [1, 2, 3].map(step => ({ ...data.frame, step }));
  let sharedId, retiredId, siblingId;
  try {
    const { archive } = writer;
    archive.append('original', frames);
    archive.finish('original', 'complete');
    archive.forkAndAppendFirst('branch', 'original', 2, frames[2]);
    archive.finish('branch', 'complete');
    sharedId = archive.frameTarget('original', 2).frameId;
    retiredId = archive.frameTarget('original', 3).frameId;
    siblingId = archive.frameTarget('branch', 3).frameId;
    archive.addFeedback('original', 2, '1', sharedId, 'review:oldest');
    archive.addFeedback('original', 3, 'After fork', retiredId, 'review:outside');
    for (let index = 2; index <= 65; index++) archive.addObservation('original', 2, 'feedback', { text: String(index) });
  } finally { writer.close(); }
  const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
  const run = promisify(execFile);
  const command = (...args) => run(process.execPath, ['--no-warnings', cli, ...args], { timeout: 10_000 });
  const feedback = async (op, filename, ...args) => JSON.parse((await command('feedback', op, filename, ...args)).stdout);
  const reject = (code, ...args) => assert.rejects(command('feedback', ...args), error => JSON.parse(error.stderr).code === code);
  const selected = ['--timeline', 'branch', '--frame-id', sharedId];
  const stable = ['--feedback-id', 'review:branch'];
  const text = '同一前缀上的分支反馈';
  const [added, retried] = await Promise.all([
    feedback('add', main, ...selected, ...stable, '--step', '2', '--text', text),
    feedback('add', main, ...selected, ...stable, '--text', text),
  ]);
  assert.deepEqual(added.feedback, { ownerPath: 'branch', id: added.feedback.id, step: 2, frameId: sharedId, feedbackId: stable[1], text });
  assert.deepEqual(retried.feedback, added.feedback);
  assert.equal((await feedback('list', main, '--step', '2')).items[0].text, '65');
  const page = await feedback('list', main, ...selected);
  assert.equal(page.items.length, 64);
  assert.deepEqual(page.items[0], added.feedback);
  const tail = await feedback('list', main, ...selected, '--before-id', String(page.next));
  assert.deepEqual(tail.items.map(note => note.text), ['2', '1']);
  assert.equal(tail.next, null);
  const { archive, close } = await readPlaytestArchive(main, { stateOnly: true });
  try {
    assert.deepEqual(archive.feedbackById('branch', 'review:oldest', { frameId: sharedId }), tail.items[1]);
    assert.throws(() => archive.feedbackById('branch', 'review:outside'), { code: 'feedback_unavailable' });
    assert.throws(() => archive.feedbackById('branch', 'review:oldest', { frameId: siblingId }), { code: 'frame_unavailable' });
    await assert.rejects(archive.excerpt({ path: 'branch', feedback: { ...tail.items[1], feedbackId: 'review:wrong' },
      before: 0, after: 0 }), { code: 'feedback_unavailable' });
  } finally { close(); }
  const edited = '修订分支反馈';
  await reject('feedback_conflict', 'add', main, ...selected, ...stable, '--text', edited);
  await reject('feedback_conflict', 'add', main, '--frame-id', sharedId, ...stable, '--text', text);
  await reject('feedback_conflict', 'update', main, '--timeline', 'branch', '--frame-id', siblingId, ...stable, '--text', edited);
  await reject('E_PLAYTEST', 'add', main, '--timeline', 'branch', '--step', '2', ...stable, '--text', text);
  const edit = await feedback('update', main, ...selected, ...stable, '--text', edited);
  assert.deepEqual(edit.feedback, { ...added.feedback, text: edited });
  assert.deepEqual((await feedback('update', main, ...selected, ...stable, '--text', edited)).feedback, edit.feedback);
  await reject('feedback_conflict', 'add', main, ...selected, ...stable, '--text', text);
  const editedPage = await feedback('list', main, ...selected);
  assert.deepEqual(editedPage.items, [edit.feedback, ...page.items.slice(1)]);
  assert.equal(editedPage.next, page.next);
  await reject('frame_unavailable', 'add', main, '--frame-id', siblingId, '--text', 'wrong timeline');
  const retired = ['--feedback-id', 'review:retired'];
  await feedback('add', main, '--frame-id', retiredId, ...retired, '--text', 'retired frame');
  await writePlaytestArchive(main, archive => {
    const expected = archive.continuationExpectation('original', 2);
    archive.continueAndAppendFirst(expected, 'unused', frames[2], { run: data.header.recordingRun, captureId: 1 });
    archive.finish('original', 'complete');
  });
  const unchanged = await readFile(main);
  await reject('frame_unavailable', 'add', main, '--frame-id', retiredId, ...retired, '--text', 'retired frame', '--dry-run');
  await reject('feedback_unavailable', 'update', main, '--step', '3', ...retired, '--text', 'removed note', '--dry-run');
  await reject('frame_unavailable', 'list', main, '--frame-id', retiredId);
  await reject('E_PLAYTEST', 'add', main, ...selected, '--text', '界'.repeat(22_000), '--dry-run');
  await assert.rejects(stat(swap), { code: 'ENOENT' });
  assert.deepEqual(await readFile(main), unchanged);

  const trialId = ['--feedback-id', 'review:trial'];
  const trial = await feedback('add', main, ...selected, ...trialId, '--text', 'first trial', '--dry-run');
  assert.equal(trial.swapCreated, true);
  assert.equal(trial.effectivePath, swap);
  assert.deepEqual((await feedback('add', swap, ...selected, ...trialId, '--text', 'first trial')).feedback, trial.feedback);
  const revisedTrial = await feedback('update', main, ...selected, ...trialId, '--text', 'revised trial', '--dry-run');
  assert.deepEqual(revisedTrial.feedback, { ...trial.feedback, text: 'revised trial' });
  await reject('E_PLAYTEST_SWAP_EXISTS', 'add', main, ...selected, '--text', 'blocked main');
  const concurrent = await Promise.all([
    feedback('add', main, ...selected, '--text', 'second trial', '--dry-run'),
    feedback('add', swap, ...selected, '--text', 'direct trial'),
  ]);
  assert(concurrent.every(result => result.effectivePath === swap && !result.swapCreated));
  assert.notEqual(concurrent[0].feedback.id, concurrent[1].feedback.id);
  assert.notEqual(concurrent[0].feedback.feedbackId, concurrent[1].feedback.feedbackId);
  assert(concurrent.every(result => typeof result.feedback.feedbackId === 'string'));
  const trialList = await feedback('list', main, ...selected, '--dry-run');
  assert.deepEqual(trialList.items.slice(0, 2).map(note => note.id).sort(),
    concurrent.map(result => result.feedback.id).sort());
  assert.equal((await feedback('list', main, ...selected)).items[0].text, edited);
  assert.deepEqual(await readFile(main), unchanged);
  assert.equal((await finishPlaytestDryRun(main, 'adopt')).adopted, true);
  assert.deepEqual(await feedback('list', main, ...selected), {
    ok: true, timeline: 'branch', step: 2, frameId: sharedId, items: trialList.items, next: trialList.next,
  });
  assert.deepEqual((await feedback('add', main, ...selected, ...trialId, '--text', 'revised trial')).feedback, revisedTrial.feedback);

  await feedback('add', main, ...selected, '--text', 'new trial', '--dry-run');
  await writePlaytestArchive(main, archive => archive.addObservation('original', 2, 'feedback', { text: 'external edit' }));
  const staleTrial = await readFile(swap);
  await reject('E_PLAYTEST_SWAP_STALE', 'add', main, ...selected, '--text', 'blocked trial', '--dry-run');
  const inspected = await command('inspect', main, '--dry-run');
  assert.equal(JSON.parse(inspected.stdout).stale, true);
  const locked = new DatabaseSync(main);
  try {
    locked.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;');
    const listed = await feedback('list', main, ...selected, '--dry-run');
    assert.equal(listed.effectivePath, swap);
    assert.equal(listed.items[0].text, 'new trial');
    assert.equal(Object.hasOwn(listed, 'stale'), false);
    const queried = await command('frame', 'query', main, ...selected, '--field', '/count', '--dry-run');
    assert.equal(JSON.parse(queried.stdout).found, true);
  } finally { locked.close(); }
  assert.deepEqual(await readFile(swap), staleTrial);
});

test('recording publication requires a portable archive and preserves an existing output', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-output-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'capture.godotrecord');
  const data = await fixture();
  await assert.rejects(publishPlaytestRecording(output, data.header, archive => archive.setProject('{}')), /Missing required playtest asset/);
  await assert.rejects(stat(output), { code: 'ENOENT' });
  await writeFile(output + '-wal', 'existing journal');
  await assert.rejects(publishPlaytestRecording(output, data.header, archive => storeFixture(archive, data)), { code: 'EEXIST' });
  assert.equal(await readFile(output + '-wal', 'utf8'), 'existing journal');
  await rm(output + '-wal');
  const writer = await publishPlaytestRecording(output, data.header, archive => storeFixture(archive, data));
  try {
    const baseline = await readPlaytestArchive(output);
    try { assert.equal(baseline.archive.paths()[0].through, 0); }
    finally { baseline.close(); }
    writer.archive.append('original', [data.frame]);
    writer.archive.finish('original', 'signal-interrupted');
  } finally {
    writer.close();
  }
  await assert.rejects(stat(output + '-wal'), { code: 'ENOENT' });
  await assert.rejects(publishPlaytestRecording(output, data.header, archive => storeFixture(archive, data)), { code: 'EEXIST' });
  const saved = await readPlaytestArchive(output);
  try {
    assert.equal(saved.archive.paths()[0].state, 'signal-interrupted');
    assert.deepEqual(saved.archive.frames('original', 1, 1), [data.frame]);
  } finally { saved.close(); }
});

test('a hard-killed recording preserves only committed frames and exports them as one portable file', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = path.join(directory, 'hard-kill.godotrecord');
  const destination = path.join(directory, 'saved-prefix.godotrecord');
  const helper = new URL('../../../scripts/playtest-record-output.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '--eval', `
    import { DatabaseSync } from 'node:sqlite';
    import { publishPlaytestRecording } from ${JSON.stringify(helper)};
    const [output, json] = process.argv.slice(1);
    const { header, frame, assets } = JSON.parse(json);
    const writer = await publishPlaytestRecording(output, header, async archive => {
      archive.setProject('{}');
      for (const asset of assets) await archive.addAsset({ ...asset, bytes: Buffer.from(asset.bytes) });
    });
    writer.archive.append('original', [frame]);
    const db = new DatabaseSync(output);
    db.exec("BEGIN IMMEDIATE; UPDATE paths SET through=2 WHERE id='original'");
    process.stdout.write('ready');
    setInterval(() => {}, 1000);
  `, output, JSON.stringify(await fixture())], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(child, 'exit');
  t.after(() => child.kill('SIGKILL'));
  const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
  assert.match(String(ready), /ready/);
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  assert.ok((await stat(output + '-wal')).size > 0);
  const interrupted = await readPlaytestArchive(output);
  try { assert.equal(interrupted.archive.paths()[0].through, 1); }
  finally { interrupted.close(); }
  const recovered = await recoverPlaytestRecording(output, destination);
  assert.equal(recovered.reason, 'unfinalized-recording');
  assert.equal(recovered.committedThrough, 1);
  assert.equal(recovered.firstMissing, 2);
  await assert.rejects(stat(destination + '-wal'), { code: 'ENOENT' });
  await assert.rejects(recoverPlaytestRecording(output, destination), { code: 'EEXIST' });
  const saved = await readPlaytestArchive(destination);
  try {
    assert.equal(saved.archive.frames('original', 1, 1)[0].step, 1);
    assert.throws(() => saved.archive.frames('original', 2, 2));
  } finally { saved.close(); }
});

test('branch copy publication keeps the source and discards failed private writes', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-branch-copy-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source.godotrecord');
  const destination = path.join(directory, 'branch.godotrecord');
  const data = await fixture();
  await publishPlaytestArchive(source, async database => {
    const archive = PlaytestArchive.create(database, data.header, PLAYTEST_STORE_DELTA_VERSION);
    await storeFixture(archive, data);
    archive.append('original', [data.frame, { ...data.frame, step: 2 }]);
    archive.finish('original', 'complete');
  });

  const original = await readFile(source);
  assert.equal(await publishPlaytestCopy(source, destination, () => false, undefined,
    () => assert.fail('Skipped copy should not be verified for publication')), false);
  await assert.rejects(stat(destination), { code: 'ENOENT' });
  const append = archive => archive.forkAndAppendFirst('branch', 'original', 1, {
    ...data.frame, step: 2, store: { count: 9 },
  });
  await assert.rejects(publishPlaytestCopy(source, destination, archive => {
    append(archive);
    throw Error('capture failed');
  }), /capture failed/);
  await assert.rejects(stat(destination), { code: 'ENOENT' });
  assert.deepEqual(await readdir(directory), ['source.godotrecord']);

  await publishPlaytestCopy(source, destination, archive => {
    append(archive);
    archive.finish('branch', 'complete');
    return { ok: false };
  });
  assert.deepEqual(await readFile(source), original);
  const saved = await readPlaytestArchive(destination);
  try {
    assert.equal(saved.archive.schemaVersion, PLAYTEST_STORE_DELTA_VERSION);
    assert.deepEqual(saved.archive.frames('original', 1, 2), [data.frame, { ...data.frame, step: 2 }]);
    assert.equal(saved.archive.frames('branch', 2, 2)[0].store.count, 9);
  } finally { saved.close(); }

  await assert.rejects(publishPlaytestCopy(source, destination, append), { code: 'EEXIST' });
});

function assertHeadReceipt(archive, timeline, through, receipt) {
  const { frameId } = archive.frameTarget(timeline, through);
  assert.ok(frameId && archive.revision);
  assert.deepEqual(receipt, { through, committedFrameId: frameId, committedRevision: archive.revision });
}

test('HEAD append rolls back every batch on late failure and refuses a changed prefix at the same step', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-head-write-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'existing.godotrecord');
  const missing = path.join(directory, 'missing.godotrecord');
  await assert.rejects(writePlaytestArchive(missing, () => assert.fail('Unexpected archive')));
  await assert.rejects(stat(missing), { code: 'ENOENT' });
  const data = await fixture();
  const writer = await publishPlaytestRecording(filename, data.header, archive => storeFixture(archive, data));
  writer.archive.append('original', [data.frame]);
  writer.archive.finish('original', 'complete');
  const branchFrame = step => ({ ...data.frame, step, store: { count: step } });
  writer.archive.forkAndAppendFirst('branch', 'original', 1, branchFrame(2));
  writer.archive.finish('branch', 'complete');
  const branch = writer.archive.paths().find(item => item.id === 'branch');
  const atHead = (archive, selected) => ({ ...selected,
    source: { revision: archive.revision, frameId: archive.frameTarget(selected.id, selected.through).frameId } });
  const head = atHead(writer.archive, branch);
  let prefixSha256 = await writer.archive.timelineDigest(head.id, head.through);
  writer.close();
  const origin = { run: data.header.recordingRun, captureId: 1 };
  const read = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => branchFrame(first + index));

  await withPlaytestArchiveCopy(filename, path.join(directory, 'missing-id'), async (archive, db) => {
    // Lose the new frame ID after all frame writes, before the commit can be acknowledged.
    db.exec(`CREATE TEMP TRIGGER lose_id AFTER INSERT ON archive_revision BEGIN
      DELETE FROM frame_ids WHERE path='branch' AND step=3; END`);
    await assert.rejects(archive.appendAtHead(head, prefixSha256, 3, read, origin), { code: 'invalid_archive' });
    assert.equal(archive.revision, head.source.revision);
    assert.deepEqual(archive.paths().find(item => item.id === head.id), branch);
    assert.deepEqual(archive.observations(head.id), []);
  });

  await assert.rejects(writePlaytestArchive(filename, archive => archive.appendAtHead(branch, prefixSha256, 3, read, origin)),
    { code: 'E_PLAYTEST_HEAD_CHANGED' });
  await assert.rejects(writePlaytestArchive(filename, archive => archive.appendAtHead(head, prefixSha256, 35, (first, last) => {
    if (first === 35) return [];
    return read(first, last);
  }, origin, undefined, head.through, undefined, 0, 'state-condition-not-met')), /Incomplete playtest HEAD append/);
  const afterFailure = await readPlaytestArchive(filename);
  try {
    assert.deepEqual(afterFailure.archive.paths().find(item => item.id === head.id), branch);
    assert.equal(await afterFailure.archive.timelineDigest(head.id, head.through), prefixSha256);
    assert.deepEqual(afterFailure.archive.observations(head.id), []);
  } finally { afterFailure.close(); }

  const writerAtSameHead = new DatabaseSync(filename);
  try {
    writerAtSameHead.prepare("UPDATE frames SET store_json=? WHERE path='branch' AND step=2").run('{"count":99}');
  } finally { writerAtSameHead.close(); }
  await assert.rejects(writePlaytestArchive(filename, archive => archive.appendAtHead(head, prefixSha256, 3, read, origin)),
    { code: 'E_PLAYTEST_HEAD_CHANGED' });

  await writePlaytestArchive(filename, async archive => {
    prefixSha256 = await archive.timelineDigest(head.id, head.through);
    const appended = await archive.appendAtHead(head, prefixSha256, 4, read, origin);
    assertHeadReceipt(archive, head.id, 4, appended);
    assert.notEqual(appended.committedRevision, head.source.revision);
    await assert.rejects(archive.appendAtHead(head, prefixSha256, 4, read, origin), { code: 'E_PLAYTEST_HEAD_CHANGED' });
    assert.equal(archive.observations(head.id)[0].kind, 'head-append');
    assert.deepEqual(archive.frames('original', 1, 1), [data.frame]);
    assert.deepEqual(archive.frames(head.id, 2, 4).map(frame => frame.store.count), [99, 3, 4]);
    const nextHead = atHead(archive, archive.paths().find(item => item.id === 'branch'));
    assert.equal(nextHead.state, 'complete');
    const nextDigest = await archive.timelineDigest(nextHead.id, nextHead.through);
    const partial = await archive.appendAtHead(nextHead, nextDigest, 6, read, origin, undefined, nextHead.through, undefined, 0, 'state-condition-not-met');
    assertHeadReceipt(archive, nextHead.id, 6, partial);
    assert.notEqual(partial.committedRevision, appended.committedRevision);
    assert.equal(archive.paths().find(item => item.id === 'branch').state, 'state-condition-not-met');
    const result = archive.observations(nextHead.id, 0, 6).find(note => note.kind === 'recording-result');
    assert.deepEqual(result.data, { ok: false, reason: 'state-condition-not-met', committedThrough: 6, acceptedThrough: 6, firstMissing: 7 });
  });
});

for (const version of [1, 2]) test('contract ' + version + ' pins implicit HEAD and historical continuation to the source revision', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-pinned-head-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'source.godotrecord');
  const data = await fixture();
  if (version === 2) Object.assign(data.header.contract, { version, archiveProtocol: 9, storeHistoryMode: 'dense' });
  const frame = step => ({ ...data.frame, step, ...(version === 2 && { storeCommits: [] }) });
  const writer = await publishPlaytestRecording(filename, data.header, archive => storeFixture(archive, data));
  try {
    writer.archive.append('original', [1, 2, 3].map(frame));
    writer.archive.finish('original', 'complete');
  } finally { writer.close(); }

  if (version === 2) await withPlaytestArchiveCopy(filename, path.join(directory, 'damaged'), async (archive, db) => {
    db.exec("DELETE FROM frame_ids WHERE path='original' AND step=3");
    const revision = archive.revision;
    await assert.rejects(archive.prepareContinuationCapture('original', { from: 1 }), /identity/);
    assert.equal(archive.revision, revision);
    assert.equal(archive.paths()[0].through, 3);
  });

  const prepare = (name, from) => withPlaytestArchiveCopy(filename, path.join(directory, name), async archive => ({
    digest: await archive.timelineDigest('original', 3), id: archive.frameTarget('original', 3).frameId,
    ...await archive.prepareContinuationCapture('original', { from }),
  }));
  const commit = plan => writePlaytestArchive(filename, archive =>
    archive.appendAtHead(plan.head, plan.baseSha256 ?? plan.digest, plan.start + 1, () => [frame(plan.start + 1)],
      { run: data.header.recordingRun, captureId: 2 }, undefined, plan.start));
  const stale = await prepare('first');
  const replaced = await replaceFinalFrame(filename, 0);
  assert.notEqual(replaced, stale.id);
  const next = await prepare('second');
  assert.equal(next.digest, stale.digest);
  await assert.rejects(commit(stale), { code: 'E_PLAYTEST_HEAD_CHANGED' });
  const historical = await prepare('historical', 1);
  await writePlaytestArchive(filename, archive => archive.addObservation('original', 1, 'feedback', { text: 'changed' }));
  await assert.rejects(commit(next), { code: 'E_PLAYTEST_HEAD_CHANGED' });
  await assert.rejects(commit(historical), { code: 'E_PLAYTEST_HEAD_CHANGED' });
  const receipt = await commit(await prepare('fresh'));
  const reopened = await readPlaytestArchive(filename);
  try { assertHeadReceipt(reopened.archive, 'original', 4, receipt); }
  finally { reopened.close(); }
});

test('historical continuation replaces only an exclusive suffix and rolls back frames and observations together', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-replace-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'source.godotrecord');
  const data = await fixture();
  const writer = await publishPlaytestRecording(filename, data.header, archive => storeFixture(archive, data));
  const frame = (step, count = step) => ({ ...data.frame, step, store: { count, label: 'stable state '.repeat(20) } });
  const oldHead = 38;
  const from = 35;
  const original = Array.from({ length: oldHead }, (_, index) => frame(index + 1));
  try {
    writer.archive.append('original', original);
    writer.archive.finish('original', 'complete');
    // A child using the retained boundary can stay attached to the same timeline.
    writer.archive.forkAndAppendFirst('keeper', 'original', from, frame(from + 1, 2));
    writer.archive.finish('keeper', 'complete');
    writer.archive.addObservation('original', from, 'feedback', { text: 'keep' });
    writer.archive.addObservation('original', from + 1, 'feedback', { text: 'replace' });
    writer.archive.addObservation('keeper', from + 1, 'feedback', { text: 'child' });
    writer.archive.setExportedPlayhead({ timeline: 'original', step: oldHead });
  } finally { writer.close(); }

  let copyIndex = 0;
  const prepare = (timeline, from, frameId) => withPlaytestArchiveCopy(filename, path.join(directory, 'capture-' + ++copyIndex), async archive =>
    archive.prepareContinuationCapture(timeline, { from, frameId }));
  await assert.rejects(prepare('keeper', from - 1), { code: 'E_PLAYTEST_STEP_RANGE' });
  await assert.rejects(prepare('original', from - 1), { code: 'E_PLAYTEST_SUFFIX_OCCUPIED' });
  const plan = await prepare('original', from);
  assert.equal(plan.head.through, oldHead);
  const origin = { run: data.header.recordingRun, captureId: 2 };
  const read = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => frame(first + index, 200 + first + index));
  const commit = (file, plan, through, readBatch = read, frameId) => writePlaytestArchive(file, archive =>
    archive.appendAtHead(plan.head, plan.baseSha256, through, readBatch, origin, undefined, plan.start, frameId));
  const before = await readFile(filename);
  await assert.rejects(commit(filename, plan, from + 33, (first, last) => first > from + 32 ? [] : read(first, last)),
    /Incomplete playtest HEAD append/);
  assert.deepEqual(await readFile(filename), before);

  const shared = path.join(directory, 'shared.godotrecord');
  await publishPlaytestCopy(filename, shared, archive => { archive.fork('late-child', 'original', from + 2); });
  await assert.rejects(commit(shared, plan, oldHead), { code: 'E_PLAYTEST_HEAD_CHANGED' });
  await writePlaytestArchive(filename, archive =>
    archive.addObservation('original', oldHead, 'feedback', { text: 'arrived during capture' }));
  await assert.rejects(commit(filename, plan, oldHead), { code: 'E_PLAYTEST_HEAD_CHANGED' });

  const identical = path.join(directory, 'same-head.godotrecord');
  const { frameId, digest } = await publishPlaytestCopy(filename, identical, async archive => ({
    frameId: archive.frameTarget('original', oldHead).frameId,
    digest: await archive.timelineDigest('original', oldHead),
  }));
  const pendingAppend = await prepare('original', undefined, frameId);
  assert.equal(pendingAppend.start, oldHead);
  const samePrefix = await prepare('original', from);
  const sameFrames = await commit(identical, samePrefix, oldHead, (first, last) => original.slice(first - 1, last));
  const rewritten = await readPlaytestArchive(identical);
  try {
    assertHeadReceipt(rewritten.archive, 'original', oldHead, sameFrames);
    assert.notEqual(sameFrames.committedFrameId, frameId);
    assert.equal(await rewritten.archive.timelineDigest('original', oldHead), digest);
  } finally { rewritten.close(); }
  const beforeStaleAppend = await readFile(identical);
  await assert.rejects(commit(identical, { ...pendingAppend, baseSha256: digest }, oldHead + 1, read, frameId),
    { code: 'E_PLAYTEST_HEAD_CHANGED' });
  assert.deepEqual(await readFile(identical), beforeStaleAppend);

  const refreshed = await prepare('original', from);
  const receipt = await commit(filename, refreshed, oldHead);
  await assert.rejects(commit(filename, refreshed, oldHead), { code: 'E_PLAYTEST_HEAD_CHANGED' });
  const reopened = await readPlaytestArchive(filename);
  try {
    const { archive } = reopened;
    assertHeadReceipt(archive, 'original', oldHead, receipt);
    assert.equal(archive.exportedPlayhead(), undefined);
    assert.deepEqual(archive.frames('original', 1, oldHead), [...original.slice(0, from), ...read(from + 1, oldHead)]);
    assert.deepEqual(archive.frames('keeper', from, from + 1), [frame(from), frame(from + 1, 2)]);
    const [retained, replacement] = archive.observations('original');
    assert.equal(archive.observations('original').length, 2);
    assert.equal(retained.data.text, 'keep');
    assert.equal(replacement.kind, 'head-replace');
    assert.equal(replacement.step, from);
    assert.equal(replacement.data.previousHead, oldHead);
    assert.equal(replacement.data.through, oldHead);
    assert(replacement.id > 4);
    assert.equal(archive.observations('keeper')[0].data.text, 'child');
  } finally { reopened.close(); }
});

test('dry-run identity follows committed WAL data and survives a checkpoint', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-dry-run-source-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = path.join(directory, 'source.godotrecord');
  const swap = main + '.swp';
  const data = await fixture();
  const writer = await publishPlaytestRecording(main, data.header, archive => storeFixture(archive, data));
  try {
    writer.archive.append('original', [data.frame]);
    writer.archive.finish('original', 'complete');
    await publishPlaytestCopy(main, swap, (archive, db) => {
      assert.equal(archive.paths()[0].through, 1);
      markPlaytestDryRun(db, () => {});
    });
    assert.equal(readPlaytestDryRun(main).stale, false);
  } finally { writer.close(); }
  assert.equal(readPlaytestDryRun(main).stale, false);

  const update = new DatabaseSync(main);
  try {
    update.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    const bytes = await readFile(main);
    update.prepare("INSERT INTO observations(path,step,kind,json) VALUES ('original',1,'feedback',?)").run('{"text":"external write"}');
    assert.deepEqual(await readFile(main), bytes);
    assert.equal(readPlaytestDryRun(main).stale, true);
  } finally { update.close(); }
  assert.equal(readPlaytestDryRun(main).stale, true);
  const trial = await readPlaytestArchive(swap);
  try { assert.equal(trial.archive.frames('original', 1, 1)[0].step, 1); }
  finally { trial.close(); }
});

test('dry-run adoption requires exclusive SQLite access and keeps committed WAL data', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-dry-run-adopt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = path.join(directory, 'source.godotrecord');
  const swap = main + '.swp';
  const data = await fixture();
  const writer = await publishPlaytestRecording(main, data.header, archive => storeFixture(archive, data));
  writer.archive.append('original', [data.frame]);
  writer.archive.finish('original', 'complete');
  writer.close();
  await publishPlaytestCopy(main, swap, (_archive, db) => markPlaytestDryRun(db));
  const baseline = await readFile(main);
  const sourceReader = await readPlaytestArchive(main, { stateOnly: true });
  try {
    await assert.rejects(finishPlaytestDryRun(main, 'adopt'), { code: 'E_PLAYTEST_HEAD_BUSY' });
    assert.deepEqual(await readFile(main), baseline);
    assert.equal(readPlaytestDryRun(main).stale, false);
  } finally { sourceReader.close(); }

  // A killed writer leaves feedback only in the WAL. The next adopter must carry it forward.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    db.prepare("INSERT INTO observations(path,step,kind,json) VALUES ('original',1,'feedback',?)").run('{"text":"From the WAL"}');
    process.kill(process.pid, 'SIGKILL');
  `, swap]);
  assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
  assert.ok((await stat(swap + '-wal')).size > 0);
  assert.equal((await finishPlaytestDryRun(main, 'adopt')).adopted, true);
  await assert.rejects(stat(swap), { code: 'ENOENT' });
  for (const archivePath of [main, swap])
    for (const suffix of ['-wal', '-shm', '-journal']) await assert.rejects(stat(archivePath + suffix), { code: 'ENOENT' });
  const adopted = await readPlaytestArchive(main);
  try {
    assert.equal(adopted.archive.paths()[0].through, 1);
    assert.equal(adopted.archive.feedbackAt('original', 1, null).items[0].text, 'From the WAL');
  } finally { adopted.close(); }
});

test('dry-run settlement protects the main archive from a damaged or stale trial', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-dry-run-discard-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = path.join(directory, 'source.godotrecord');
  const swap = main + '.swp';
  const data = await fixture();
  const writer = await publishPlaytestRecording(main, data.header, archive => storeFixture(archive, data));
  writer.archive.append('original', [data.frame]);
  writer.archive.finish('original', 'complete');
  writer.close();
  await publishPlaytestCopy(main, swap, (_archive, db) => markPlaytestDryRun(db));
  const before = await readFile(main);
  const damage = new DatabaseSync(swap);
  try { damage.exec("DELETE FROM assets WHERE path='manifest.json'"); }
  finally { damage.close(); }
  const damagedTrial = await readFile(swap);
  await assert.rejects(finishPlaytestDryRun(main, 'adopt'), { code: 'missing_asset' });
  assert.deepEqual(await readFile(main), before);
  assert.deepEqual(await readFile(swap), damagedTrial);

  await writePlaytestArchive(main, archive => archive.addObservation('original', 1, 'feedback', { text: 'New main content' }));
  const edited = await readFile(main);
  await assert.rejects(finishPlaytestDryRun(main, 'adopt'), { code: 'E_PLAYTEST_SWAP_STALE' });
  await assert.rejects(finishPlaytestDryRun(swap, 'discard'), { code: 'E_PLAYTEST_SWAP_INVALID' });
  const trialReader = await readPlaytestArchive(swap, { stateOnly: true });
  try { await assert.rejects(finishPlaytestDryRun(main, 'discard'), { code: 'E_PLAYTEST_HEAD_BUSY' }); }
  finally { trialReader.close(); }
  const trialWriter = new DatabaseSync(swap);
  try {
    trialWriter.exec('BEGIN EXCLUSIVE');
    await assert.rejects(finishPlaytestDryRun(main, 'discard'), { code: 'E_PLAYTEST_HEAD_BUSY' });
  } finally { trialWriter.close(); }
  assert.equal((await finishPlaytestDryRun(main, 'discard')).discarded, true);
  assert.deepEqual(await readFile(main), edited);
  await assert.rejects(finishPlaytestDryRun(main, 'discard'), { code: 'E_PLAYTEST_SWAP_MISSING' });
});

test('dry-run adoption refuses a source whose checkout or exported playhead changed', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-dry-run-position-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const main = path.join(directory, 'source.godotrecord');
  const swap = main + '.swp';
  const checked = path.join(directory, 'checked.godotrecord');
  const data = await fixture();
  const writer = await publishPlaytestRecording(main, data.header, archive => storeFixture(archive, data));
  try {
    writer.archive.append('original', [data.frame]);
    writer.archive.finish('original', 'complete');
    writer.archive.forkAndAppendFirst('branch', 'original', 1, { ...data.frame, step: 2 });
    writer.archive.finish('branch', 'complete');
  } finally { writer.close(); }

  await publishPlaytestCopy(main, swap, (_archive, db) => markPlaytestDryRun(db));
  await publishPlaytestCopy(main, checked, archive => archive.checkoutBranch('branch'));
  await rename(checked, main);
  assert.equal(readPlaytestDryRun(main).stale, true);
  await assert.rejects(finishPlaytestDryRun(main, 'adopt'), { code: 'E_PLAYTEST_SWAP_STALE' });
  const checkedOut = await readPlaytestArchive(main, { stateOnly: true });
  try { assert.equal(checkedOut.archive.branchState().activeTimeline, 'branch'); }
  finally { checkedOut.close(); }
  await finishPlaytestDryRun(main, 'discard');

  await publishPlaytestCopy(main, swap, (_archive, db) => markPlaytestDryRun(db));
  await writePlaytestArchive(main, archive => archive.setExportedPlayhead({ timeline: 'branch', step: 2 }));
  const withPlayhead = await readFile(main);
  assert.equal(readPlaytestDryRun(main).stale, true);
  await assert.rejects(finishPlaytestDryRun(main, 'adopt'), { code: 'E_PLAYTEST_SWAP_STALE' });
  assert.deepEqual(await readFile(main), withPlayhead);
});

test('zero-step observation reads the baseline without accepting it as a replay or checkpoint', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-initial-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'initial.godotrecord');
  const data = await fixture();
  await publishPlaytestArchive(file, async database => {
    const archive = PlaytestArchive.create(database, data.header);
    await storeFixture(archive, data);
    archive.finish('original', 'complete');
  });
  const before = await readFile(file);
  const { archive, close } = await readPlaytestArchive(file);
  t.after(close);
  const { header } = archive;
  const { frameId } = archive.frameTarget('original', 0);
  const identity = { ...header.recordingRun, runId: 'observation' };
  const run = { identity, initial: header.initial, contract: header.contract, target: { releaseId: header.releaseId } };
  const event = { kind: 'ack', command: 'view-frame', step: 0, renderSerial: 1, geometryEpoch: 0 };
  const image = { step: 0, runId: identity.runId, releaseId: header.releaseId, renderSerial: 1 };
  let sample = { event, image }, observations = 0, closes = 0;
  const page = {
    async goto() {}, async waitForFunction() {},
    async evaluate(fn, args) {
      if (args?.root) return run;
      if (!args) return;
      observations++;
      assert.deepEqual(args.initial, header.initial);
      assert.equal(args.runId, identity.runId);
      return sample;
    },
  };
  const browser = { newContext: async () => ({ route() {}, newPage: () => page, close() { closes++; } }) };
  const verify = options => verifyPlaytest(archive, directory, { browser, ...options });
  for (const options of [{ step: 0 }, { frameId }, { step: 0, render: { screenshot: true } }, { step: 0, hit: {}, restoreFrom: 1 }])
    await assert.rejects(verify(options), /outside the committed timeline/);
  await assert.rejects(verify({ screenshot: true, frameId: 'initial:elsewhere' }), /unavailable/);
  run.initial = { ...header.initial, store: { count: 9 } };
  await assert.rejects(verify({ screenshot: true }), /Initial state differs/);
  assert.equal(observations, 0);
  run.initial = header.initial;
  const report = await verify({ screenshot: true });
  assert.equal(report.ok, true);
  assert.deepEqual(report.recoveryEvidence.targetReadback, { kind: 'baseline', step: 0 });
  assert.equal(report.recoveryEvidence.replayed, null);
  assert.equal(report.source.digestThrough, 0);
  sample = { event, hit: { ...image, runId: 'stale' } };
  await assert.rejects(verify({ frameId, hit: { x: 0, y: 0 } }), /position differs/);
  sample = { event: { ...event, command: 'present-parked' }, image };
  await assert.rejects(verify({ step: 0, screenshot: true }), /position differs/);
  sample = new Promise(() => {});
  await assert.rejects(verify({ step: 0, screenshot: true, timeout: 10 }), { name: 'TimeoutError' });
  assert.equal(closes, 5);
  assert.deepEqual(await readFile(file), before);
});

test('initial plan resolves step and ID on an existing recording and rejects a point rounded outside the viewport', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-initial-plan-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'frames.godotrecord');
  const [frameId] = await writeThreeFrameFixture(file);
  const { header } = await fixture();
  const { buildKey, artifactId, releaseId } = header;
  const at = { frameId }, point = { x: 0.25, y: 0.5 };
  const tasks = [
    { taskId: 'saved', op: 'query', at, field: '/count' },
    { taskId: 'hit', op: 'hit', at: { step: 0 }, point },
    { taskId: 'joint', op: 'hit-render', at, point, render: { tree: { depth: 4 }, props: [visible] } },
    { taskId: 'edge', op: 'hit', at, point: { x: 1 - Number.EPSILON, y: 0.5 } },
  ];
  const verify = async (_, request) => {
    assert.equal(request.step, 0);
    assert.equal(request.frameId, frameId);
    const render = sceneFixture(header, 'view', 0);
    const hit = { point: { x: Math.fround(request.hit.x) * 300, y: 75 }, viewport: { x: 300, y: 150 }, target: null };
    render.hit = hit;
    return { ok: true, timeline: request.timeline, through: 0, frameId,
      source: { path: request.timeline, digestThrough: 0, buildKey, artifactId, releaseId },
      original: { buildKey, artifactId, releaseId, run: render.run, render, hit: { ...hit, step: 0, releaseId, runId: 'view' } } };
  };
  for (const options of [{}, { compatibility: '1game' }]) {
    const plan = await mixedFramePlan(file, tasks, options, verify);
    assert.deepEqual(plan.failures, ['edge']);
    assert.equal(plan.results[0].value, 0);
    assert.equal(plan.results[1].hit.target, null);
    assert.equal(plan.results[2].render.step, 0);
    assert.match(plan.results[3].error.message, /point differs/);
  }
});

test('interrupting a project test keeps the capture and skips later cases', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'playtest-interrupt-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'tests.json');
  await writeFile(file, JSON.stringify({ version: 1, tests: ['first', 'second'].map(name => ({
    name, project: 'game', input: 'input.json', storage: 'save.json', checks: countChecks,
  })) }));
  for (const stage of ['record', 'verify', 'between']) {
    const stop = new AbortController();
    const report = await runProjectPlaytests(file, {
      out: path.join(directory, stage), signal: stop.signal,
      async record(_, { storage }) {
        assert.equal(storage, path.join(directory, 'save.json'));
        if (stage === 'record') return { ok: false, committedThrough: 1, signal: 'SIGTERM' };
        return { ok: true, committedThrough: 1 };
      },
      async execute() {
        if (stage === 'verify') stop.abort(Error('interrupted'));
        return { ok: true };
      },
      async withSnapshot(name, use) {
        await use(name, { frameTarget: () => ({ frameId: 'frame', frame: { store: { count: 4 } } }) });
        if (stage === 'between') stop.abort();
      },
    });
    assert.equal(report.ok, false);
    assert.equal(report.tests.length, 1);
    const [first] = report.tests;
    assert.equal(first.ok, stage === 'between');
    assert.equal(first.archive, path.join(directory, stage, 'first.godotrecord'));
    if (stage === 'verify') assert.equal(first.error, 'interrupted');
  }
});
