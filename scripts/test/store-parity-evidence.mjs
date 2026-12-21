import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { canonical, digest } from '../../apps/playground/scripts/site-evidence.mjs';
import { takeoverDurations } from '../../apps/playground/scripts/playtest-takeover-timing.mjs';
import { assessViewBenchmark } from '../../apps/playground/scripts/playtest-view-budget.mjs';
import { PLAYTEST_JOLT_PATCH } from '../release/patch-playtest-jolt.mjs';
import { PLAYTEST_PHYSICS_2D_PATCH } from '../release/patch-playtest-physics-2d.mjs';
import { verifyStoreRecords, verifyPlayerRecords } from './store-parity-records.mjs';
import { storeBrowserPlan, validateStoreTarget } from './store-parity-plan.mjs';

const json = async file => JSON.parse(await readFile(file, 'utf8'));
const hash = /^[a-f0-9]{64}$/;
const templates = ['native', 'react'];
const negative = 'reject-mismatched-archive';
const packedChecks = ['sdk-pack-consumers', 'build-playtest-kit', 'pack-playtest-kit', 'install-playtest-kit',
  ...templates.flatMap(renderer => ['inspect', 'replay', 'materialize'].map(name => name + '-' + renderer)),
  'rebuild-installed-projects', 'query-original-archive', 'query-mismatched-archive', negative, 'packed-examples'];

export function machineEvidence(device) {
  return { platform:process.platform, arch:process.arch, node:process.version,
    hostHash:digest(os.hostname()), ...(device?.trim() && { inventoryHash:digest(device.trim()) }) };
}

export function storeSources(build, testSources) {
  const source = { moduleCommit:build.engineSource.commit, moduleHash:build.engineSource.snapshotHash,
    godotCommit:build.godotSource.commit, sdkSource:build.sdkBuild.sourceSnapshotHash,
    sdkOutput:build.sdkBuild.outputSnapshotHash, tests:digest(canonical(testSources)) };
  for (const [key,value] of Object.entries(source))
    assert(typeof value === 'string' && (key.endsWith('Commit') ? /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/ : hash).test(value),
      'Missing source identity ' + key);
  return source;
}

export async function fileHash(filename) {
  const info = await lstat(filename);
  assert(info.isFile() && info.size > 0, 'Missing or empty evidence ' + filename);
  const h = createHash('sha256');
  for await (const bytes of createReadStream(filename)) h.update(bytes);
  return h.digest('hex');
}

export function checkExecution(check) {
  const expectedExit = check.name === negative ? 1 : 0;
  assert(check.executed === true && check.skipped === false && check.ok === true && check.signal === null
    && check.expectedExit === expectedExit && check.exitCode === expectedExit,
    'Invalid invocation or exit status for ' + check.name);
  if (check.name === negative) assert.equal(check.observedCode, 'corrupt_asset');
}

export function checkPlayerResult(report, release, sourceHash, copyHash) {
  assert.equal(report.status, 'passed');
  assert.equal(report.executed, true);
  assert.equal(report.skipped, false);
  assert.deepEqual(report.release, release);
  assert(hash.test(sourceHash) && hash.test(copyHash) && sourceHash !== copyHash);
  assert.equal(report.sourceSha256, sourceHash);
  assert.equal(report.derivedSha256, copyHash);
  assert.equal(report.operation, 'player-capture');
  assert(report.feedback?.feedbackId && report.feedback.frameId && report.through >= report.feedback.step
    && report.through > 0 && report.reopened === true && report.offlineExport === true);
}

export function checkBrowserReport(name, report, result) {
  const { release, suite } = result;
  assert(report && !report.failure && report.skipped !== true && report.executed !== false
    && (report.status === undefined || report.status === 'passed'), 'Incomplete case ' + name);
  if (report.release) assert.deepEqual(report.release, release);
  if (name === 'archive-version') {
    assert(report.checkedCorruptManifest && report.historicalRequests > 4 && report.parked?.frameId);
    assert(report.releaseId && report.historicalCandidateId && report.historicalCandidateId !== release.candidateId);
  } else if (report.releaseId) assert.equal(report.releaseId, release.releaseId);
  if (name === 'replay-control') assert(report.resumed?.parked?.step > 0 && report.cancellation && report.scrub?.finalScrub);
  if (name === 'replay-rate') {
    assert(report.slow?.ms > report.fast?.ms * 1.5 && report.changed?.finalRate?.rate === 2);
    for (const run of [report.slow, report.fast, report.changed]) assert.equal(run.replay.verification.outcome, 'verified');
  }
  if (name === 'continue') assert(report.hostContinuation?.receiptRecoveredAfterAbort && report.portableFeedbackLink?.isolatedBrowserContext);
  if (name === 'cli-branch') assert(report.sourceUnchanged && report.failedBranchUnpublished && report.step?.acceptedWriters === 1);
  if (name === 'archive-snapshot') {
    assert.equal(report.snapshot?.schema, 'godotai.playtest.archive-export/1');
    assert(report.snapshot.recordingRunId && report.reopened?.recordingRunId === report.snapshot.recordingRunId);
    assert.deepEqual(report.reopened.paths, report.snapshot.paths);
  }
  if (name === 'long-running') assert(report.cli?.coldVerified && report.cli.continuedThrough > report.seededThrough);
  if (name === 'cli-extract') assert(report.boundaryVerified && report.boundaryFrameId);
  if (name === 'cli-hit-unavailable') {
    assert.equal(result.lane, '2d-playtest');
    assert.equal(release.profile, 'engine-2d-v1');
    assert.equal(report.sourceUnchanged, true);
    assert.deepEqual(report.rejected, { backend: 'web', reason: 'unsupported', exitCode: 1 });
    assert.equal(report.hits.length, 0);
  }
  if (name === 'cli-hit') {
    const web = report.hits.find(hit => hit.backend === 'web');
    assert(report.sourceUnchanged && web.before.frameId && web.before.target.path.endsWith('/Front')
      && web.after.target.path.endsWith('/Back') && web.miss.target === null);
  }
  if (name === 'store-jump' || name.startsWith('joint-') || name === 'jolt-solver') {
    assert.deepEqual(report.errors, []);
    assert(report.checks.length);
  }
  if (name.startsWith('joint-') || name === 'jolt-solver') {
    const { recovery, solver } = report;
    assert.equal(report.releaseId, release.releaseId);
    assert(recovery.latched > 0 && recovery.moving > recovery.latched && recovery.through > recovery.moving);
    if (name === 'joint-replay') {
      assert.equal(solver, null);
      assert.equal(recovery.replayedFrom, 1);
      assert.equal(recovery.restoredFrom, undefined);
    } else {
      assert.equal(solver, name === 'jolt-solver' ? PLAYTEST_JOLT_PATCH : PLAYTEST_PHYSICS_2D_PATCH);
      assert.equal(recovery.restoredFrom, recovery.moving);
      assert.equal(recovery.refusedAt, recovery.moving + 1);
      assert.equal(recovery.branchFirst, recovery.moving + 1);
      assert.equal(recovery.verifiedThrough, recovery.through);
      if (name === 'jolt-solver') assert.equal(recovery.layoutRejected, true);
    }
  }
  if (name === 'moving-platform') {
    assert(report.takeover?.matchesPrefixReplay && report.takeover?.rebuildRefusalRecovered && report.takeover?.sourceHeldReleased);
    assert.equal(report.takeover.branchFrom, report.turn.step);
    assert.equal(report.takeover.inheritedVx, report.turn.platformVx);
    assert.equal(report.workbench.branchJump, report.workbench.restoredFrom + 1);
  }
  if (name === 'rigid-pair') {
    assert(report.sleepObserved && report.branch && report.armed > 0 && report.separated > report.armed
      && report.collision > report.separated && report.detached > report.collision && report.attached > report.detached);
    assert.equal(report.branchStart, report.collision + 1);
    assert.equal(report.restoredFrom, report.separated);
    assert.equal(report.replayedThrough, report.collision);
  }
  if (name === 'scroll') assert(report.readonlyIgnoredWheel && report.branchStart > 0);
  if (name === 'render-evidence') assert.equal(report.candidate?.outcome, 'verified');
  if (name.startsWith('history-')) {
    assert(report.hostFinish?.recoveredFinishReceipt && report.playerShare?.resumedKeyboardInput);
    assert.equal(Boolean(report.rolling),name === 'history-enabled');
  }
  if (name === 'live-store') {
    assert.equal(report.test, 'playtest-live');
    assert.equal(report.status, 'passed');
    assert.equal(report.candidateId, release.candidateId);
    assert.equal(report.acceptanceBatchId, result.batchId);
    assert.deepEqual(Object.keys(report.cases ?? {}).sort(), ['counter', 'jump', 'native', 'pointer', 'react']);
    assert(Array.isArray(report.sessions), 'Missing Live Worker sessions');
    const sessions = new Map(report.sessions.map(session => [session.runId, session]));
    assert.equal(sessions.size, report.sessions.length, 'Duplicate Live Worker session');
    function checkExit(label, runId, checkpoint) {
      const session = sessions.get(runId);
      assert(runId && session, label + ' has no matching unused Worker session');
      sessions.delete(runId);
      assert.equal(checkpoint?.exitReason, 'clean-exit', label + ' did not exit cleanly');
      assert.equal(session.workerState, 'native-exited', label);
      assert.equal(session.exit?.runId, runId, label);
      assert.equal(session.exit.reason, checkpoint.exitReason, label);
      assert.deepEqual(session.exit.engineOutcome, {kind:'native-exit',code:0}, label);
    }
    for (const [runtime, proof] of Object.entries(report.cases)) {
      assert.equal(proof?.runtime, runtime);
      checkExit(runtime, proof.runId, proof.checkpoints);
      if (templates.includes(runtime)) {
        const restart = proof.checkpoints.replacement;
        checkExit(runtime + ' restart', restart?.runId, restart);
      }
    }
    assert.equal(report.cases.counter.checkpoints?.target, 1);
    const { operations, retry } = report.cases.pointer.checkpoints;
    assert.equal(operations.length, 3);
    assert.equal(operations[0].values.count, 0);
    assert.deepEqual(retry, operations[1].receipt);
    for (const i of [1, 2]) {
      const { receipt, manual, values } = operations[i];
      assert.equal(receipt.status, 'advanced');
      assert.equal(receipt.through, operations[i - 1].receipt.through + 1);
      assert.equal(values.count, i);
      assert(manual.frameId);
      assert.equal(manual.slot, i);
      assert.deepEqual(manual.store, values);
    }
    const miss = report.cases.counter.miss;
    assert.equal(miss?.runtime, 'counter', 'Missing Live counter miss scenario');
    checkExit('counter miss', miss.runId, miss.checkpoints);
  }
  if (name === '2d-playtest') {
    assert.equal(report.independent.source.releaseId, release.releaseId);
    assert.equal(report.independent.outcome, 'verified');
    assert.equal(report.projectHistory.crossSession.version, 'r1');
    assert(report.adoption.adopted && report.adoption.canRollback && report.rollback?.artifactId);
  }
  if (name === 'player-pointer') assert(report.reopened && report.feedback?.frameId && report.interactions?.length);
  if (name === 'detailed-history') assert(report.ok === true && report.checkpoint?.matched === true);
  if (name.startsWith('view-') || name === 'pointer' || name === 'reject-uncontrolled') {
    assert.equal(report.status, 'passed');
    assert.deepEqual(report.release, release);
    assert.deepEqual(report.errors, []);
    if (name === 'reject-uncontrolled') assert.equal(report.capture, 'unsupported');
  }
  if (name.startsWith('view-')) {
    assert.equal(report.name, name);
    assert.equal(report.benchmark, suite === 'performance');
    if (report.benchmark) {
      const budget = assessViewBenchmark(report.measurement);
      assert.deepEqual(report.budget, budget, 'Stale benchmark summary');
      assert(budget.passed, 'View raw sample validation failed');
    }
  }
}

// Native/React, history and checkpoint runners publish archives rather than result.json.
const archiveCases = { native:'native.godotrecord', react:'react.godotrecord',
  'store-history':'store-history.godotrecord', 'checkpoint-seek':'source.godotrecord' };

export function extraEvidenceFiles(name) {
  if (name === 'live-store') return ['pointer.godotrecord'];
  if (name === 'archive-version') return ['historical.godotrecord'];
  if (name === 'store-jump') return ['store.godotrecord', 'branched.godotrecord'];
  if (name === 'moving-platform') return ['workbench-branch.godotrecord', 'refusing-clip.godotrecord'];
  if (name === 'rigid-pair') return ['rigid-body.godotrecord'];
  if (name === 'scroll') return ['scroll.godotrecord'];
  if (name === 'joint-replay') return ['joint-original.godotrecord'];
  if (name === 'joint-solver' || name === 'jolt-solver')
    return ['joint-original.godotrecord', 'joint-branch.godotrecord', 'active-joint-and-contact.godotrecord'];
  if (name === 'archive-snapshot') return ['snapshot.godotrecord'];
  if (name === 'cli-hit' || name === 'cli-hit-unavailable') return ['hits.godotrecord'];
  if (name === 'replay-control') return ['long-seek.json'];
  return [];
}

export function expectedCheckNames(lane, plan) {
  const names = ['chromium-version', ...plan.map(item => item.name)];
  if (lane === 'packed') names.push(...packedChecks);
  if (lane === '2d') names.push('2d-demos');
  return names;
}

export function checkPlan(result) {
  const { lane, suite, checks, target } = result;
  const plan = storeBrowserPlan(lane, suite, target);
  assert.deepEqual(result.plan, plan);
  assert.deepEqual(checks.map(c => c.name), expectedCheckNames(lane, plan), 'Missing, reordered or duplicate checks');
  for (const check of checks) {
    checkExecution(check);
    assert.equal(check.candidateId, result.release.candidateId);
    assert.equal(check.batchId, result.batchId);
  }
}

// Calculate these from the actual files both before publishing and at consumption time.
// No artifact path from a child report is used to select a different suite or archive.
export async function suiteEvidence(dir, result) {
  checkPlan(result);
  const artifacts = {};
  async function add(file) {
    const filename = path.join(dir, file);
    artifacts[file] = await fileHash(filename);
    return filename;
  }
  const start = await json(await add('site-preflight/site-start.json'));
  const engine = await json(await add('site-preflight/engine-release.json'));
  const manifest = await json(await add('site-preflight/manifest.json'));
  assert.equal(artifacts['site-preflight/engine-release.json'], result.release.descriptorHash);
  assert.equal(artifacts['site-preflight/manifest.json'], result.release.candidateId);
  assert.equal(engine.id, result.release.releaseId);
  assert.equal(manifest.runtimeProfile, result.release.profile);
  assert.deepEqual(result.source, storeSources(engine.build, start.testSources));
  assert.deepEqual(result.target, validateStoreTarget(result.lane, result.suite, manifest, engine));
  for (const key of ['profile','candidateId','descriptorHash','releaseId','siteHash'])
    assert.equal(start[key], result.release[key], 'Wrong preflight ' + key);
  assert(start.acceptanceBatchId && start.acceptanceBatchId === result.batchId);
  assert.equal(digest(canonical(start.payloads)), result.release.siteHash);
  for (const check of result.checks) {
    assert.equal(check.log, check.name + '.log');
    const log = path.join(dir, check.log);
    // Some assertion scripts intentionally have no stdout.
    const data = await readFile(log);
    assert.equal(digest(data), check.logSha256, 'Altered log ' + check.name);
    if (check.name === negative) {
      const raw = await json(await add('reject-mismatched-archive.json'));
      assert.equal(raw.code, 'corrupt_asset');
      assert(data.toString().includes(JSON.stringify(raw)) || data.toString().includes('corrupt_asset'));
    }
  }
  for (const { name } of result.plan) {
    const archive = archiveCases[name];
    if (archive) {
      const original = await add(name + '/' + archive);
      if (templates.includes(name)) {
        const branched = await add(name + '/' + name + '-branched.godotrecord');
        const timing = await json(await add(name + '/takeover.json'));
        assert.equal(timing.renderer, name);
        assert.equal(timing.strategy, 'parked-checkpoint');
        assert.deepEqual(timing.durations, takeoverDurations(timing.sample));
        assert.equal(timing.originalBytes, (await lstat(original)).size);
        assert.equal(timing.branchedBytes, (await lstat(branched)).size);
        await add(name + '/independent.godotrecord');
      }
    } else {
      const file = name === 'detailed-history' ? 'verification.json' : 'result.json';
      const report = await json(await add(name + '/' + file));
      checkBrowserReport(name, report, result);
      for (const file of extraEvidenceFiles(name)) await add(path.posix.join(name, file));
      if (name.startsWith('view-')) await add(name + '/reference.godotrecord');
    }
  }
  if (result.lane === '2d') {
    const demos = await json(await add('2d-demos.json'));
    assert(demos.status === 'passed' && demos.candidateId === result.release.candidateId);
  }
  if (result.lane === 'packed') {
    const { tarball, sha256 } = result.package;
    assert(path.basename(tarball) === tarball && tarball.endsWith('.tgz'));
    await add(tarball);
    assert.equal(artifacts[tarball], sha256);
    const lock = await json(await add('consumer-package-lock.json'));
    const installed = lock.packages?.['node_modules/@godot-js/playtest'];
    assert.equal(result.package.name, '@godot-js/playtest');
    assert(installed?.version && installed.version === result.package.version, 'Installed version differs from the kit');
    const hash = createHash('sha512');
    for await (const bytes of createReadStream(path.join(dir, tarball))) hash.update(bytes);
    assert.equal(installed.integrity, 'sha512-' + hash.digest('base64'), 'Installed bytes differ from the kit');
    const rebuilt = await json(await add('project-tests/result.json'));
    assert.equal(rebuilt.ok, true);
    assert.deepEqual(rebuilt.tests.map(test => test.name), templates);
    for (const test of rebuilt.tests) {
      await add('project-tests/' + test.name + '.godotrecord');
      assert(test.ok && test.capture.ok && test.replay.ok);
      assert.equal(test.replay.source.releaseId, result.release.releaseId);
      assert.deepEqual(test.replay.original.externalOrigins, []);
      assert.deepEqual(test.checks.map(check => [check.field, check.actual, check.ok]),
        [['/store/count',0,true],['/store/count',1,true],['/assertions/counted',true,true]]);
    }
    const examples = await json(await add('examples/result.json'));
    assert.deepEqual(await json(await add('examples/miss.json')), { steps: [{ steps: 2, until: { path: '/count', equals: 99 } }] });
    for (const [name, end, queries] of [
      ['counter', 6, [[4, '/count', 2], [6, '/count', 2]]],
      ['jump', 5, [[4, '/jumpHeld', true], [5, '/jumpHeld', false]]],
      ['pointer', 4, [[3, '/count', 0], [4, '/count', 1]]],
    ]) {
      await add('examples/' + name + '.godotrecord');
      const report = examples[name];
      assert(report.capture.ok && report.replay.ok);
      assert.equal(report.capture.releaseId, result.release.releaseId);
      assert.equal(report.replay.source.releaseId, result.release.releaseId);
      assert.deepEqual(report.replay.original.externalOrigins, []);
      assert.equal(report.capture.committedThrough, name === 'counter' ? 2 : end);
      assert.equal(report.replay.through, end);
      assert(report.queries.every(query => query.ok && query.found && query.timeline === 'original'));
      assert.deepEqual(report.queries.map(({ step, field, value }) => [step, field, value]), queries);
    }
    const { step, miss, queries } = examples.counter;
    assert(step.ok && step.committedThrough === 4 && step.committedFrameId && step.committedRevision);
    assert.equal(miss.ok, false);
    assert.equal(miss.reason, 'state-condition-not-met');
    assert.equal(miss.committedThrough, 6);
    assert(miss.committedFrameId && miss.committedRevision);
    assert.notEqual(miss.committedRevision, step.committedRevision);
    assert.equal(queries[1].frameId, miss.committedFrameId, 'Failed wait query must use the committed frame ID');
  }
  return artifacts;
}

export async function readStoreSuite(dir, lane, suite) {
  const report = await json(path.join(dir, 'result.json'));
  assert.equal(report.schemaVersion, 2, 'Re-run Store checks to collect raw evidence');
  assert.equal(report.lane, lane);
  assert.equal(report.suite, suite);
  assert.equal(report.status, 'passed');
  assert.deepEqual(await suiteEvidence(dir, report), report.artifacts, 'Changed suite artifacts');
  return report;
}

export function archiveHashes(release) {
  return Object.fromEntries(templates.map(name => {
    const sha = release.artifacts[name + '/' + archiveCases[name]];
    assert(hash.test(sha), 'Missing archive ' + name);
    return [name, sha];
  }));
}

export function checkDevice(source, destination) {
  for (const id of ['inventoryHash','hostHash']) {
    assert(hash.test(source?.[id]) && hash.test(destination?.[id]), 'Missing device evidence: supply --device');
    assert.notEqual(source[id], destination[id], 'Player verification requires an independent device');
  }
}

export async function playerEvidence(dir, player, release) {
  assert.equal(player.schemaVersion, 2);
  assert.equal(player.lane, 'player');
  assert.deepEqual(player.release, release.release);
  assert.deepEqual(player.source, release.source);
  assert.equal(player.batchId, release.batchId);
  assert.deepEqual(player.archives, archiveHashes(release));
  checkDevice(release.machine, player.machine);
  assert.deepEqual(player.checks.map(check => check.name), templates);
  const artifacts = {};
  for (const check of player.checks) {
    checkExecution(check);
    const name = check.name;
    assert.equal(check.candidateId, release.release.candidateId);
    assert.equal(check.batchId, release.batchId);
    assert.equal(digest(await readFile(path.join(dir, name + '.log'))), check.logSha256);
    const output = path.join(dir, name, 'result.json');
    const copyHash = await fileHash(path.join(dir, name, 'player-feedback.godotrecord'));
    const report = await json(output);
    checkPlayerResult(report, release.release, player.archives[name], copyHash);
    artifacts[name] = { report:await fileHash(output), copy:copyHash };
  }
  return artifacts;
}

// The receipt pass alone cannot certify a release. The aggregate command always reopens
// original and derived records after checking file hashes and invocation receipts.
export async function collectStoreReceipts(root) {
  const summary = { suites:{}, players:{}, performance:{}, takeover:{} };
  for (const lane of ['full','2d','2d-playtest','packed']) {
    const playable = lane === 'full' || lane === '2d-playtest';
    for (const suite of playable ? ['release','physics','performance','extended'] : ['release']) {
      const dir = path.join(root, lane, suite);
      const report = await readStoreSuite(dir, lane, suite);
      summary.source ??= report.source;
      assert.deepEqual(report.source, summary.source, 'Different SDK, engine or test sources');
      const release = summary.suites[lane + '/release'];
      if (release) {
        assert.deepEqual(report.release, release.release);
        assert.deepEqual(report.target, release.target);
      }
      if (playable && suite === 'release') {
        for (const name of templates) summary.takeover[lane + '/' + name] = await json(path.join(dir, name, 'takeover.json'));
      }
      if (suite === 'performance') {
        for (const template of templates) {
          const raw = await json(path.join(dir, 'view-' + template, 'result.json'));
          summary.performance[lane + '/' + template] = assessViewBenchmark(raw.measurement);
        }
      }
      summary.suites[lane + '/' + suite] = report;
    }
    if (playable) {
      const dir = path.join(root, lane, 'player');
      const player = await json(path.join(dir, 'result.json'));
      assert.equal(player.status, 'passed');
      assert.deepEqual(await playerEvidence(dir, player, summary.suites[lane + '/release']), player.artifacts);
      summary.players[lane] = player;
    }
  }
  const packed = summary.suites['packed/release'];
  const full = summary.suites['full/release'];
  assert.deepEqual(packed.release, full.release);
  assert.deepEqual(packed.archives, archiveHashes(full));
  assert.equal(packed.fullBatchId, full.batchId);
  assert.equal(new Set(['full','2d','2d-playtest'].map(lane => summary.suites[lane+'/release'].release.candidateId)).size, 3);
  return summary;
}

export async function aggregateStoreResults(root) {
  const summary = await collectStoreReceipts(root);
  for (const [key, result] of Object.entries(summary.suites))
    await verifyStoreRecords(path.join(root, key), result);
  for (const [lane, result] of Object.entries(summary.players))
    await verifyPlayerRecords(path.join(root,lane,'player'), path.join(root,lane,'release'), result.release);
  return summary;
}
