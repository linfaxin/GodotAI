import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PlaytestArchive } from '@godot-js/engine/playtest/archive';
import { createDebugRecorder } from '../src/debug-api.ts';
import { createPlaygroundApi } from '../src/playground-api.ts';
import { candidateEvidenceJSON, candidateFeedback, candidatePlan, candidateTarget, readCandidateAdoption } from '../src/playtest-candidate.ts';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { verifyPlaytest } from '../../../scripts/playtest-run.mjs';
import { readPlaytestArchive, withPlaytestSnapshot } from '../../../scripts/playtest-archive.mjs';
import { writePlaytestArchive } from '../../../scripts/playtest-record-output.mjs';
import { runPlaytestSuite } from '../../../scripts/playtest-suite.mjs';

const hash = '1'.repeat(64);
const initial = { store: { count: 0 }, native: {}, assertions: { reached: false, saved: false } };
const header = { buildKey: hash, artifactId: hash, releaseId: hash, descriptorHash: hash, candidateId: hash,
  recordingRun: { runId: 'test', workerId: 'worker', runConfigurationHash: hash },
  sourceRevision: 0, compiled: {}, packs: [hash], initial,
  contract: { version: 1, stateVersion: 'fixture', tickRate: 60, actions: ['right'], assertions: { reached: 'target', saved: 'target' } } };
const options = { mode: 'repair', assertion: 'reached', preserveThrough: 1,
  checks: [{ at: 'last', field: '/store/count', equals: 2 }] };
test('adoption rechecks the observation limit after adding rollback and keeps the full plan', () => {
  const rollback = { status: 'ready', archiveId: 'prior', projectSha256: hash };
  const report = { plan: {checks: [{at: 1, field: '/store/id', equals: 'a'.repeat(64_200)}]},
    firstDifferenceDetail: {path: '/store/id', beforeFound: true, afterFound: true, before: 'b'.repeat(1_100)} };
  const initial = candidateEvidenceJSON(report);
  assert.equal(JSON.parse(initial).firstDifferenceDetail.before.length, 1_100);
  const saved = JSON.parse(candidateEvidenceJSON({...report, rollback}));
  assert.deepEqual(saved.plan, report.plan);
  assert.equal(saved.firstDifferenceDetail.valuesOmitted, true);
  assert.equal(saved.firstDifferenceDetail.before, undefined);
  assert.deepEqual(saved.rollback, rollback);
  assert.throws(() => candidateEvidenceJSON({...report, rollback, extra: 'x'.repeat(1_500)}), /budget/);
});

function database(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  return adaptPlaytestDatabase(sqlite);
}
const frame = step => ({...initial, step, input: [], held: [], effects: [],
  clock: {physicsFrame: step, iteration: step, rendersBeforeStep: step} });

async function clipFixture(t, last = 3) {
  const source = PlaytestArchive.create(database(t), header);
  source.setProject(JSON.stringify({ purpose: 'playtest-feedback' }));
  source.append('original', [frame(1), frame(2)]);
  source.finish('original', 'complete');
  source.fork('branch', 'original', 2);
  source.append('branch', [frame(3), frame(4)]);
  source.finish('branch', 'complete');
  const {frameId} = source.frameTarget('branch', 3);
  const {feedbackId} = source.addFeedback('branch', 3, 'fix count', frameId);
  const copy = database(t);
  await source.extractClip(copy, 'branch', 2, last, { referenceAssets: true, replayPrefix: true,
    feedbackTarget: {feedbackId, frameId, step: 3} });
  const archive = PlaytestArchive.open(copy);
  const digest = await archive.timelineDigest('original', last);
  const plan = async (criteria = options) => candidatePlan(archive.header, 'original', last,
    archive.frameTarget('original', last).frameId, digest, criteria,
    await candidateFeedback(cursor => archive.feedbackAt('original', 3, cursor), feedbackId), 'imported');
  return {archive, digest, plan, feedbackId, frameId};
}

test('candidate plan pins feedback text, local and origin addresses, terminal frame and criteria', async t => {
  const {archive, plan, digest, feedbackId, frameId} = await clipFixture(t);
  const original = await plan();
  assert.equal(original.localTimeline, 'original');
  assert.equal(original.sourceTimeline, 'branch');
  assert.equal(original.feedback.feedbackId, feedbackId);
  assert.equal(original.frameId, frameId);
  assert.equal(original.targetStep, 3);
  assert(!JSON.stringify(original).includes('fix count'));
  assert.deepEqual(original.checks, [{ at: 3, field: '/store/count', equals: 2 }]);
  assert.equal((await plan({...options, checks: original.checks})).planSha256, original.planSha256);
  for (const change of [{mode: 'regression', checks: undefined}, {preserveThrough: 2}, {assertion: 'saved'},
    {checks: [{...options.checks[0], equals: 3}]}, {checks: [{...options.checks[0], field: '/storage/slot'}]}])
    assert.notEqual((await plan({...options, ...change})).planSha256, original.planSha256);
  for (let i = 0; i < 64; i++) archive.addFeedback('original', 3, 'another note');
  assert.equal((await plan()).planSha256, original.planSha256);
  archive.updateFeedback('original', 3, 'fix speed', feedbackId, frameId);
  assert.equal(await archive.timelineDigest('original', 3), digest);
  assert.notEqual((await plan()).planSha256, original.planSha256);
});

test('candidate plan binds the ordered snapshot before hashing and fits one observation', async () => {
  const build = checks => candidatePlan(header, 'original', 2, undefined, hash, { ...options, checks });
  const input = [{ at: 0, field: '/store/count', equals: 0 }, { ...options.checks[0] }];
  const pending = build(input);
  input[1].equals = 10;
  input.reverse();
  const result = await pending;
  assert.equal(result.checks[1].equals, 2);
  assert(Object.isFrozen(result.checks) && result.checks.every(Object.isFrozen));
  assert.notEqual((await build([...result.checks].reverse())).planSha256, result.planSha256);
  await assert.rejects(build([{ ...options.checks[0], equals: '字'.repeat(22000) }]),
    { path: '/checks', message: /^\/checks .*64 KiB/ });
});

test('a nonterminal feedback clip needs an explicit end in the workbench and CLI', async t => {
  const {archive, plan, feedbackId} = await clipFixture(t, 4);
  assert.throws(() => candidateTarget(archive.header, 4, options), /验证末步/);
  await assert.rejects(verifyPlaytest(archive, '', { candidate: 'candidate', assertion: 'reached' }), /验证末步/);
  await assert.rejects(plan({...options, targetStep: 3}), /末步/);
  await assert.rejects(plan({...options, targetStep: 4, feedbackId: crypto.randomUUID()}), /编号/);
  const result = await plan({...options, feedbackId, targetStep: 4});
  assert.equal(result.feedback.step, 3);
  assert.equal(result.targetStep, 4);
  assert.notEqual(result.feedback.frameId, result.frameId);
});

test('a second feedback on the same frame cannot replace a pinned candidate target', async t => {
  const {archive, feedbackId} = await clipFixture(t, 4);
  const other = archive.addFeedback('original', 3, 'a different issue');
  const selected = {...options, feedbackStep: 3, targetStep: 4};
  assert.throws(() => candidateTarget(archive.header, 4, {...selected, feedbackId: other.feedbackId}), /反馈编号不匹配/);
  assert.equal(candidateTarget(archive.header, 4, {...selected, feedbackId}), feedbackId);
});

test('rollback finds a single matching adoption beyond page one and rejects changed evidence', async t => {
  const {plan, frameId, feedbackId, digest} = await clipFixture(t);
  const archive = PlaytestArchive.create(database(t), header);
  const source = {archiveId: 'imported', sourceTimeline: 'branch', path: 'original', frameId, feedbackId,
    buildKey: hash, artifactId: hash, releaseId: hash, sha256: digest, digestThrough: 3};
  const report = {...options, outcome: 'verified', passed: true, source, plan: await plan(),
    runId: 'test', buildKey: hash, artifactId: hash, releaseId: hash};
  archive.addObservation('original', 0, 'saved-candidate', report);
  for (let i = 0; i < 64; i++) archive.addFeedback('original', 0, 'note ' + i);
  const read = cursor => archive.observationsAt('original', 0, cursor);
  assert(!read(null).items.some(item => item.kind === 'saved-candidate'));
  assert.equal((await readCandidateAdoption(read, header)).archiveId, source.archiveId);
  await assert.rejects(readCandidateAdoption(read, {...header, artifactId: '2'.repeat(64)}), /构建/);
  await assert.rejects(readCandidateAdoption(() => ({items: [{kind: 'saved-candidate',
    data: {...report, preserveThrough: 0}}], next: null}), header), /计划/);
  archive.addObservation('original', 0, 'saved-candidate', report);
  await assert.rejects(readCandidateAdoption(read, header), /多个/);
});

test('Agent reports eligibility separately from comparison, validates adoption addresses and omits inbox secrets', async () => {
  const trace = [], calls = [];
  const result = {outcome: 'verified', evidenceSaveError: 'quota'};
  const {api, subscribe} = createPlaygroundApi(createDebugRecorder(), {
    playtestArchive: () => ({
      async verifyCandidate() {
        return {result, eligibility: {verification: 'verified', evidenceSaved: false, canAdopt: false, canRollback: false}};
      },
      async adoptCandidate(input) { calls.push(input); return {adopted: true, archiveId: 'next'}; },
    }),
  });
  subscribe(call => trace.push(call));
  const input = {archiveId: 'test', timeline: 'original', ...options};
  for (const checks of [undefined, [], [{...options.checks[0], field: '/assertions/reached'}]]) {
    const response = await api.verify_playtest_candidate({...input, checks});
    assert.equal(response.error.code, 'invalid_input');
    assert.match(response.error.message, /\/checks/);
  }
  const report = await api.verify_playtest_candidate(input);
  assert.deepEqual(report.result, result);
  assert.equal(report.canAdopt, false);
  assert.equal(report.evidenceSaved, false);
  assert.equal((await api.verify_playtest_candidate({...input, targetStep: 0})).error.code, 'invalid_input');
  const inbox = {origin: 'https://example.test', authorToken: crypto.randomUUID()};
  const adopt = {archiveId: 'test', artifactId: hash, runId: 'test', inbox, requireRollback: true, planSha256: hash};
  for (const change of [{planSha256: 'bad'}, {requireRollback: 1}, {rollbackArchiveId: 'ambiguous'}])
    assert.equal((await api.adopt_playtest_candidate({...adopt, ...change})).error.code, 'invalid_input');
  assert.equal((await api.adopt_playtest_candidate(adopt)).result.adopted, true);
  assert.deepEqual(calls, [adopt]);
  assert(!JSON.stringify(trace).includes(inbox.authorToken));
});

test('suite keeps the previous archive when feedback changes after the verification snapshot', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'playtest-candidate-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const out = join(directory, 'output'), config = join(directory, 'suite.json');
  await writeFile(config, JSON.stringify({version: 1, project: 'game.json', input: 'input.json',
    rounds: [{id: 'next', candidate: 'new.json', assertion: 'reached', feedback: 'fix count', checks: options.checks}]}));
  const record = path => {
    const db = new DatabaseSync(path);
    try {
      const archive = PlaytestArchive.create(adaptPlaytestDatabase(db), header);
      archive.append('original', [frame(1)]);
      archive.finish('original', 'complete');
      return {ok: true, committedThrough: 1, frameId: archive.frameTarget('original', 1).frameId};
    } finally { db.close(); }
  };
  const suite = await runPlaytestSuite(config, {site: directory, out, withSnapshot: withPlaytestSnapshot,
    async execute(operation, file, args) {
      if (operation === 'record') return record(args[args.indexOf('--out') + 1]);
      const {archive, close} = await readPlaytestArchive(file, {stateOnly: true});
      try {
        return {ok: true, timeline: 'original', through: 1, sourceTimelineSha256: await archive.timelineDigest('original', 1),
          source: {buildKey: hash, artifactId: hash}};
      } finally { close(); }
    },
    addFeedback: (file, {timeline, step, frameId}, text) => writePlaytestArchive(file, archive => ({
      feedback: archive.addFeedback(timeline, step, text, frameId),
    })),
    async verify(snapshot, {feedbackId, frameId, candidateOutput, checks}) {
      assert.deepEqual(checks, [{ at: 1, field: '/store/count', equals: 2 }]);
      const {archive, close} = await readPlaytestArchive(snapshot, {stateOnly: true});
      try { assert.equal(archive.feedbackById('original', feedbackId, {frameId}).text, 'fix count'); }
      finally { close(); }
      await writePlaytestArchive(join(out, 'baseline.godotrecord'),
        source => source.updateFeedback('original', 1, 'fix speed', feedbackId, frameId));
      record(candidateOutput);
      return {ok: true, through: 1, candidate: {buildKey: hash, artifactId: hash}};
    },
  });
  assert.equal(suite.ok, false);
  assert.match(suite.error, /feedback changed/);
  assert.equal(suite.accepted.id, 'baseline');
  await assert.rejects(stat(join(out, 'next.godotrecord')), {code: 'ENOENT'});
});
