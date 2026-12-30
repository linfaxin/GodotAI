import { nativeFixture } from './fixtures/native-store/project.mjs';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PlaytestArchive } from '@godot-js/engine/playtest/archive';
import { publishPlaytestArchive } from '../../../scripts/playtest-record-output.mjs';
import { counterConditionSteps } from './browser-playtest-live.mjs';
import { playtestDifferences } from '../../../packages/engine/dist/playtest/game.js';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const output = path.resolve(option('--out', '.artifacts/playtest-cli-branch'));
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
await mkdir(output, { recursive: true });
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 120_000 });
const check = (...args) => {
  const result = run(...args);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true, result.stdout);
  return report;
};
const predicateMiss = (through, ...args) => {
  const result = run(...args);
  assert.equal(result.status, 1, result.error?.message ?? result.stderr);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  const { ok, reason, committedThrough, acceptedThrough, firstMissing } = report;
  assert.deepEqual({ ok, reason, committedThrough, acceptedThrough, firstMissing }, {
    ok: false, reason: 'state-condition-not-met', committedThrough: through, acceptedThrough: through, firstMissing: through + 1,
  });
  return report;
};
const script = async (filename, steps) => {
  const target = path.join(output, filename + '.json');
  await writeFile(target, JSON.stringify({ steps }));
  return target;
};
const digest = async filename => createHash('sha256').update(await readFile(filename)).digest('hex');
const action = pressed => ({ action: 'increment', pressed });

const badKeys = path.join(output, 'bad-keys.json');
const badRecording = path.join(output, 'bad-keys.godotrecord');
await writeFile(badKeys, JSON.stringify({ actions: [{ key: 'Space', holdSteps: 2 }, { key: 'Spcae', holdSteps: 2 }] }));
const invalid = run('record', path.join(site, 'playtest/counter-template.json'), '--site', site, '--input', badKeys, '--out', badRecording);
assert.equal(invalid.status, 2, invalid.stderr);
assert.equal(JSON.parse(invalid.stderr).diagnostics.path, '/actions/1/key');
await assert.rejects(stat(badRecording), { code: 'ENOENT' });

const input = await script('record-input', [
  { steps: 2, input: [action(true)] },
  { steps: 1, input: [action(false)] },
  { steps: 1, input: [action(true)] },
]);
const source = path.join(output, 'original.godotrecord');
const recorded = check('record', path.join(site, 'playtest/counter-template.json'), '--site', site, '--input', input,
  '--out', source, '--feedback', 'Preserve the original ending');
assert.equal(recorded.committedThrough, 4);
const sourceDigest = await digest(source);

const branchInput = await script('branch-input', [
  { steps: 1 },
  { steps: 3, input: [action(true)], until: { path: '/count', equals: 2 } },
  { steps: 1, input: [action(false)] },
]);
const named = path.join(output, 'named.godotrecord');
check('branches', source, 'create', '--compat', '--name', 'route', '--out', named);
const conflicting = path.join(output, 'conflict.godotrecord');
const conflict = run('branch', named, '--timeline', 'original', '--name', 'route', '--input', branchInput, '--out', conflicting);
assert.notEqual(conflict.status, 0);
assert.match(conflict.stderr, /branch already exists/);
await assert.rejects(stat(conflicting), { code: 'ENOENT' });
assert.equal(JSON.parse(run('branches', named).stdout).branches.length, 2);

const branched = path.join(output, 'branched.godotrecord');
const branch = check('branch', source, '--step', '2', '--name', 'manual', '--input', branchInput, '--out', branched);
assert.equal(branch.committedThrough, 5);
assert.equal(branch.schemaVersion, 7);
const original = await readPlaytestArchive(source);
const copied = await readPlaytestArchive(branched);
try {
  assert.deepEqual(copied.archive.header, original.archive.header);
  assert.deepEqual(copied.archive.assetEntries(), original.archive.assetEntries());
  assert.deepEqual(copied.archive.feedbackAt('original', 4, null), original.archive.feedbackAt('original', 4, null));
  assert.deepEqual(copied.archive.frames('original', 1, 4), original.archive.frames('original', 1, 4));
  assert.deepEqual(copied.archive.frames('manual', 1, 2), original.archive.frames('original', 1, 2));
  const own = copied.archive.frames('manual', 3, 5);
  assert.deepEqual(own[0].input, [{ action: 'increment', pressed: false, cause: 'takeover' }]);
  assert.deepEqual(own.map(frame => frame.store.count), [1, 2, 2]);
  assert(copied.archive.observations('manual').some(item => item.kind === 'branch-origin' && item.step === 3));
  assert.equal(await original.archive.timelineDigest('original', 2), branch.sourceTimelineSha256);
} finally {
  original.close();
  copied.close();
}
const originalVerification = check('verify', branched, '--timeline', 'original');
const branchVerification = check('verify', branched, '--timeline', 'manual');
assert.equal(originalVerification.sourceTimelineSha256, recorded.sourceTimelineSha256);
assert.equal(branchVerification.sourceTimelineSha256, branch.timelineSha256);
console.log('手动分支保留原始数据并独立重放', { cut: branch.cut, through: branch.committedThrough });

const checkedOut = path.join(output, 'checked-out.godotrecord');
const checkout = run('branches', branched, 'checkout', '--timeline', 'manual', '--out', checkedOut);
assert.equal(checkout.status, 0, checkout.stderr);
const head = JSON.parse(checkout.stdout).head;
assert.equal(head.timeline, 'manual');
const frames = check('frame', 'list', checkedOut, '--limit', '1');
assert.equal(frames.timeline, 'manual');
assert.equal(frames.committedThrough, 5);
assert.equal(check('frame', 'query', checkedOut, '--step', '4', '--timeline', 'original').value.count, 2);
assert.equal(check('frame', 'query', checkedOut, '--frame-id', head.frameId).timeline, 'manual');
assert.equal(check('frame', 'diff', checkedOut, '--from', '3', '--to', '5', '--field', '/count').from.timeline, 'manual');
const planFile = path.join(output, 'active-branch-plan.json');
await writeFile(planFile, JSON.stringify([{ op: 'query', at: { frameId: head.frameId }, field: '/count' }]));
const plan = run('frame', 'plan', checkedOut, '--plan-file', planFile);
assert.equal(plan.status, 0, plan.stderr);
assert.equal(JSON.parse(plan.stdout).results[0].timeline, 'manual');
const note = check('feedback', 'add', checkedOut, '--frame-id', head.frameId, '--text', 'Active branch ending');
assert.equal(note.timeline, 'manual');
assert.equal(check('feedback', 'list', checkedOut, '--frame-id', head.frameId).items[0].text, 'Active branch ending');
assert.equal(check('extract', checkedOut, '--from', '4', '--to', '5', '--out', path.join(output, 'active-branch.json')).timeline, 'manual');

const nestedInput = await script('nested-input', [{ steps: 2, input: [action(true)] }]);
const nestedFile = path.join(output, 'nested.godotrecord');
const nested = check('branch', branched, '--timeline', 'manual', '--name', 'nested', '--input', nestedInput, '--out', nestedFile);
assert.equal(nested.cut, branch.committedThrough);
assert.equal(nested.committedThrough, 7);
assert.equal(nested.sourceTimelineSha256, branch.timelineSha256);
assert.equal(check('verify', nestedFile, '--timeline', 'nested').sourceTimelineSha256, nested.timelineSha256);

const unmet = await script('unmet-input', [
  { steps: 1 }, { steps: 2, until: { path: '/count', equals: 99 } }, { steps: 1, input: [action(true)] },
]);
const partialBranch = path.join(output, 'partial-branch.godotrecord');
const branchMiss = predicateMiss(5, 'branch', source, '--step', '2', '--name', 'unmet', '--input', unmet, '--out', partialBranch);
assert.equal(branchMiss.sourceTimelineSha256, branch.sourceTimelineSha256);
const partial = await readPlaytestArchive(partialBranch);
try {
  const unmatched = partial.archive.paths().find(item => item.id === 'unmet');
  assert.equal(unmatched.state, 'state-condition-not-met');
  assert.equal(unmatched.through, 5);
  assert.deepEqual(partial.archive.frames('unmet', 3, 5).map(frame => frame.store.count), [1, 1, 1]);
} finally { partial.close(); }
assert.equal(check('verify', partialBranch, '--timeline', 'original').sourceTimelineSha256, recorded.sourceTimelineSha256);
assert.equal(check('verify', partialBranch, '--timeline', 'unmet').sourceTimelineSha256, branchMiss.timelineSha256);
const runtimeFailure = await script('invalid-input-clock', [{ steps: 1, inputTimeMs: 100 }, { steps: 1, inputTimeMs: 0 }]);
const unpublished = path.join(output, 'unpublished.godotrecord');
const failedBranch = run('branch', source, '--step', '2', '--input', runtimeFailure, '--out', unpublished);
assert.equal(failedBranch.status, 1, failedBranch.error?.message ?? failedBranch.stderr);
assert.match(failedBranch.stderr, /invalid-input-time/);
await assert.rejects(stat(unpublished), { code: 'ENOENT' });
assert.equal(await digest(source), sourceDigest);

const stepped = path.join(output, 'stepped.godotrecord');
await copyFile(branched, stepped);
const stepInput = await script('step-input', [{ steps: 1, input: [action(true)] }, { steps: 1, input: [action(false)] }]);
const stepArgs = head => ['step', stepped, '--timeline', 'manual', '--expect-head', String(head), '--input', stepInput];
const firstStep = check(...stepArgs(5));
const secondStep = check(...stepArgs(7));
assert.equal(firstStep.committedThrough, 7);
assert.equal(secondStep.committedThrough, 9);
assert.notEqual(firstStep.committedRevision, secondStep.committedRevision);
assert.equal(firstStep.sourceTimelineSha256, branch.timelineSha256);
assert.equal(secondStep.sourceTimelineSha256, firstStep.timelineSha256);

const compete = promisify(execFile);
const race = await Promise.allSettled([1, 2].map(() =>
  compete(process.execPath, [cli, ...stepArgs(9)], { encoding: 'utf8', timeout: 120_000 })));
const winners = race.filter(result => result.status === 'fulfilled');
const losers = race.filter(result => result.status === 'rejected');
assert.equal(winners.length, 1, JSON.stringify(race));
assert.equal(losers.length, 1);
assert.match(losers[0].reason.stderr, /E_PLAYTEST_HEAD_CHANGED/);
assert.equal(losers[0].reason.stdout, '');
assert.doesNotMatch(losers[0].reason.stderr, /committedFrameId|committedRevision/);
const winner = JSON.parse(winners[0].value.stdout);
assert.equal(winner.previousHead, 9);
assert.equal(winner.committedThrough, 11);

const beforeFailedStep = await digest(stepped);
const failedStep = run('step', stepped, '--timeline', 'manual', '--expect-head', '11', '--input', runtimeFailure);
assert.equal(failedStep.status, 1, failedStep.error?.message ?? failedStep.stderr);
assert.match(failedStep.stderr, /invalid-input-time/);
assert.equal(await digest(stepped), beforeFailedStep);
const stepMiss = predicateMiss(14, 'step', stepped, '--timeline', 'manual', '--expect-head', '11', '--input', unmet);
assert.equal(stepMiss.previousHead, 11);
assert.equal(stepMiss.sourceTimelineSha256, winner.timelineSha256);
const headVerification = check('verify', stepped, '--timeline', 'manual');
assert.equal(headVerification.sourceTimelineSha256, stepMiss.timelineSha256);
assert.equal(check('verify', stepped, '--timeline', 'original').sourceTimelineSha256, originalVerification.sourceTimelineSha256);
const appended = await readPlaytestArchive(stepped);
try {
  for (const receipt of [firstStep, secondStep, winner, stepMiss]) {
    assert.equal(receipt.timeline, 'manual');
    assert.equal(receipt.committedFrameId, appended.archive.frameTarget('manual', receipt.committedThrough).frameId);
  }
  assert.equal(stepMiss.committedRevision, appended.archive.revision);
  assert.deepEqual(appended.archive.paths().map(path => [path.id, path.through, path.state]),
    [['manual', 14, 'state-condition-not-met'], ['original', 4, 'complete']]);
  assert.deepEqual(appended.archive.frames('manual', 6, 14).map(frame => frame.store.count), [3, 3, 4, 4, 5, 5, 5, 5, 5]);
  assert.deepEqual(appended.archive.observations('manual').filter(item => item.kind === 'head-append').map(item => item.step), [6, 8, 10, 12]);
} finally { appended.close(); }
const resumed = check(...stepArgs(14));
assert.equal(resumed.committedThrough, 16);
assert.equal(resumed.sourceTimelineSha256, stepMiss.timelineSha256);
assert.equal(check('verify', stepped, '--timeline', 'manual').sourceTimelineSha256, resumed.timelineSha256);

const empty = path.join(output, 'empty.godotrecord');
const invalidInput = await script('invalid-action', [{ steps: 1, input: [{ action: 'unknown-action', pressed: true }] }]);
const emptyRecording = run('record', path.join(site, 'playtest/counter-template.json'), '--site', site, '--input', invalidInput, '--out', empty);
assert.equal(emptyRecording.status, 1, emptyRecording.error?.message ?? emptyRecording.stderr);
assert.match(emptyRecording.stderr, /undeclared playtest action/);
await assert.rejects(stat(empty), { code: 'ENOENT' });
// Create the valid empty archive independently of the rejected recording.
const baseline = await readPlaytestArchive(source);
try {
  await publishPlaytestArchive(empty, async database => {
    const archive = PlaytestArchive.create(database, baseline.archive.header);
    archive.setProject(baseline.archive.project());
    await baseline.archive.validatePortable({ onAsset: asset => archive.addAsset(asset) });
    archive.finish('original', 'complete');
    await archive.validatePortable();
  });
} finally { baseline.close(); }
const initialEvidence = run('frame', 'evidence', empty, '--step', '0');
assert.equal(initialEvidence.status, 0, initialEvidence.error?.message ?? initialEvidence.stderr);
const { frameId: initialId } = JSON.parse(initialEvidence.stdout);
assert.match(initialId, /^initial:/);
const initialStep = check('step', empty, '--from', '0', '--frame-id', initialId, '--expect-head', '0', '--input', stepInput);
assert.equal(initialStep.frameId, initialId);
assert.equal(initialStep.from, 0);
assert.equal(initialStep.committedThrough, 2);
assert.equal(check('verify', empty).sourceTimelineSha256, initialStep.timelineSha256);

// Exercise both directions of the real preview channel, including the CLI writer.
const project = await nativeFixture(site);
project.files['/src/Counter.ts'] = project.files['/src/Counter.ts']
  .replace("historyRequirement: 'diagnostic'", "archiveProtocol: 9, historyRequirement: 'diagnostic'")
  .replace('{ count: 0 }', "{ count: 0, sample: 'i'.repeat(80 * 1024) }")
  .replace('draft.count += count;', "draft.count += count; draft.sample = 'x'.repeat(600 * 1024);");
const largeProject = path.join(output, 'large.json');
await writeFile(largeProject, JSON.stringify(project));
const largeInput = await script('large-input', [{ steps: 1, input: [action(true)] }]);
const largeFile = path.join(output, 'large.godotrecord');
const large = check('record', largeProject, '--site', site, '--input', largeInput, '--out', largeFile);
assert.equal(large.schemaVersion, 9);
assert.equal(large.committedThrough, 1);
assert.equal(check('verify', largeFile).through, 1);
const godot = option('--godot');
if (godot) {
  assert.equal(check('verify', largeFile, '--godot', godot).through, 1);
  const native = path.join(output, 'large-native.godotrecord');
  check('record', largeProject, '--site', site, '--input', largeInput, '--out', native, '--godot', godot);
  assert.equal(check('verify', native).through, 1);

  // Many tiny runtime files fit physically. The Native writer must enforce the same item cap as verify.
  const staged = await mkdtemp(path.join(output, 'native-budget-'));
  try {
    await cp(site, staged, { recursive: true });
    const manifest = JSON.parse(await readFile(path.join(staged, 'manifest.json'), 'utf8'));
    const { archive, close } = await readPlaytestArchive(native, { stateOnly: true });
    const count = archive.assetEntries().length;
    close();
    const receipt = { bytes: 1, sha256: createHash('sha256').update('x').digest('hex') };
    for (let i = count; i < 2049; i++) {
      const name = 'test-' + i;
      manifest.runtime.assets[name] = manifest.payloads[name] = receipt;
      await writeFile(path.join(staged, name), 'x');
    }
    await writeFile(path.join(staged, 'manifest.json'), JSON.stringify(manifest));
    const rejected = path.join(output, 'over-budget.godotrecord');
    const result = run('record', largeProject, '--site', staged, '--input', largeInput, '--out', rejected, '--godot', godot);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stderr).code, 'invalid_archive');
    await assert.rejects(stat(rejected), { code: 'ENOENT' });
  } finally { await rm(staged, { recursive: true, force: true }); }
}

// The untouched Counter template is shared with the Live test. Keep one idle frame before the branch.
const counter = path.join(site, 'playtest/counter-template.json');
const seed = path.join(output, 'counter-seed.godotrecord');
check('record', counter, '--site', site, '--input', await script('idle', [{ steps: 3 }]),
  '--out', seed, '--feedback', 'preserve frame 3');
async function seedIdentity(filename) {
  const { archive, close } = await readPlaytestArchive(filename, { stateOnly: true });
  try {
    assert.equal(archive.paths()[0].through, 3);
    const frames = [1, 2, 3].map(step => archive.frameTarget('original', step).frameId);
    const notes = archive.feedbackAt('original', 3, null, frames[2]).items;
    assert.equal(notes[0].text, 'preserve frame 3');
    return { revision: archive.revision, frames, notes };
  } finally { close(); }
}
const seedBefore = await seedIdentity(seed);
const counterCases = [];
for (const backend of godot ? ['web', 'native'] : ['web']) {
  const flags = backend === 'native' ? ['--godot', godot] : [];
  const replay = backend === 'web' && godot ? ['--godot', godot] : [];
  for (const expected of [0, 1]) {
    const name = 'counter-' + backend + '-' + expected;
    const steps = counterConditionSteps(expected);
    const file = await script(name, steps);
    for (const operation of ['record', 'branch', 'step']) {
      const out = path.join(output, name + '-' + operation + '.godotrecord');
      const start = operation === 'record' ? 0 : 1;
      const args = operation === 'record' ? ['record', counter, '--site', site, '--out', out]
        : operation === 'branch' ? ['branch', seed, '--step', '1', '--name', 'count', '--out', out]
        : ['step', out, '--from', '1', '--expect-head', '3'];
      if (operation === 'step') await copyFile(seed, out);
      args.push('--input', file, ...flags);
      const receipt = expected ? check(...args) : predicateMiss(start + 1, ...args);
      assert.equal(receipt.committedThrough, start + 1);
      assert.equal(receipt.execution?.backend === 'native', backend === 'native');
      const timeline = operation === 'branch' ? 'count' : 'original';
      const { archive, close } = await readPlaytestArchive(out, { stateOnly: true });
      try {
        const { frame, frameId } = archive.frameTarget(timeline, start + 1);
        if (operation === 'step') {
          assert.equal(receipt.committedFrameId, frameId);
          assert.notEqual(receipt.committedFrameId, seedBefore.frames[start]);
          assert.equal(receipt.committedRevision, archive.revision);
          assert.notEqual(receipt.committedRevision, seedBefore.revision);
        }
        assert.equal(frame.kind, 'input-only');
        assert.equal(frame.simulationStep, start);
        assert.equal(frame.store.count, 1);
        assert.deepEqual(frame.input, steps[1].input);
        assert.deepEqual(frame.held, []);
        assert.equal(archive.paths().find(line => line.id === timeline).through, start + 1);
      } finally { close(); }
      const verified = check('verify', out, '--timeline', timeline, ...replay);
      assert.equal(verified.through, start + 1);
      counterCases.push({ operation, backend, expected, reason: receipt.reason, through: verified.through, out });
    }
  }

  for (const missing of [false, true]) {
    const wait = await script('zero-' + backend + '-' + missing, [
      { steps: 3, until: { path: '/count', equals: 0 } },
      { steps: 3, until: { path: missing ? '/absent' : '/count', equals: 0 } },
    ]);
    for (const operation of ['record', 'branch', 'step']) {
      const out = path.join(output, 'empty-' + operation + '.godotrecord');
      const args = operation === 'record' ? ['record', counter, '--site', site, '--out', out]
        : operation === 'branch' ? ['branch', seed, '--step', '1', '--out', out] : ['step', seed, '--from', '1'];
      const success = operation === 'step' && !missing;
      const result = run(...args, '--input', wait, ...flags);
      assert.equal(result.status, success ? 0 : 1, result.error?.message ?? result.stderr);
      const receipt = JSON.parse(result.stdout);
      assert.equal(receipt.ok, success);
      assert.equal(receipt.reason, missing ? 'state-condition-not-met' : success ? 'complete' : 'no-new-frames');
      if (missing) assert.deepEqual(receipt.diagnostics, { code: 'path_missing', path: '/absent', index: 1 });
      for (const key of ['acceptedThrough', 'committedThrough', 'committedFrameId', 'committedRevision', 'captureId'])
        assert(!Object.hasOwn(receipt, key), key);
      if (operation === 'step') {
        assert.deepEqual([receipt.from, receipt.previousHead, receipt.replacedSteps], [1, 3, 0]);
        if (backend === 'web') {
          const rendered = run(...args, '--input', wait, '--check-render');
          assert.equal(rendered.status, result.status, rendered.stderr);
          assert.equal(JSON.parse(rendered.stdout).renderCheck.status, 'skipped');
        }
      } else await assert.rejects(stat(out), { code: 'ENOENT' });
    }
  }
  const trial = path.join(output, 'zero-trial-' + backend + '.godotrecord');
  await copyFile(seed, trial);
  const trialWait = await script('zero-trial-' + backend, [{ steps: 3, until: { path: '/count', equals: 0 } }]);
  const zeroTrial = () => {
    const receipt = check('step', trial, '--dry-run', '--from', '1', '--input', trialWait, ...flags);
    assert(!Object.hasOwn(receipt, 'committedFrameId') && !Object.hasOwn(receipt, 'committedRevision'));
    return receipt;
  };
  const first = zeroTrial();
  assert.equal(first.swapCreated, false);
  assert.equal(first.effectivePath, undefined);
  await assert.rejects(stat(trial + '.swp'), { code: 'ENOENT' });
  check('feedback', 'add', trial, '--dry-run', '--step', '1', '--text', 'keep this trial');
  const previous = await seedIdentity(trial + '.swp');
  const existing = zeroTrial();
  assert.equal(existing.swapCreated, false);
  assert.equal(existing.effectivePath, trial + '.swp');
  assert.deepEqual(await seedIdentity(trial + '.swp'), previous);
  assert.deepEqual(await seedIdentity(trial), seedBefore);
  assert.deepEqual(await seedIdentity(seed), seedBefore);
}

// Handoff in midair, one tick before the reward. No input on that tick must keep right held.
{
  const release = [{ action: 'right', pressed: false }];
  const suffix = [{ steps: 1 }, { steps: 1, input: release }];
  const jumpInput = await script('jump-input', [
    { steps: 1, input: [{ action: 'right', pressed: true }, { action: 'jump', pressed: true }] },
    { steps: 1, input: [{ action: 'jump', pressed: false }] },
    { steps: 10 },
    ...suffix,
  ]);
  const jumpSource = path.join(output, 'jump-source.godotrecord');
  const jumpBranch = path.join(output, 'jump-branch.godotrecord');
  const capture = check('record', path.join(site, 'playtest/store-template.json'), '--site', site,
    '--input', jumpInput, '--out', jumpSource);
  assert.equal(capture.committedThrough, 14);

  const baseline = await readPlaytestArchive(jumpSource, { stateOnly: true });
  let before, reward, released;
  try {
    [before, reward, released] = baseline.archive.frames('original', 12, 14);
  } finally {
    baseline.close();
  }
  assert.deepEqual(before.held, ['right']);
  assert.equal(before.store.score, 0);
  assert.deepEqual(before.checkpoint.timers, [['reward', 13]]);
  assert.deepEqual(reward.input, []);
  assert.deepEqual(reward.held, ['right']);
  assert.ok(reward.store.player.x > before.store.player.x);
  assert.ok(reward.store.player.y < before.store.player.y);
  assert.ok(reward.native.body.y > before.native.body.y);
  assert.deepEqual(reward.effects.filter(event => event.name === 'reward').map(event => event.kind), ['timer', 'random']);
  assert.equal(reward.store.score, 6);
  assert.deepEqual(released.input, release);
  assert.deepEqual(released.held, []);
  assert.equal(released.store.player.x, reward.store.player.x);
  assert.equal(released.store.score, 6);
  assert.ok(!released.effects.some(event => event.name === 'reward'));

  const child = check('branch', jumpSource, '--name', 'jump', '--step', '12', '--input-handoff', 'script',
    '--input', await script('jump-tail', suffix), '--out', jumpBranch);
  const { timeline, restoredFrom, recoveryEvidence } = child;
  console.log('跳跃接管恢复路径', JSON.stringify({ timeline, restoredFrom, recoveryEvidence }));
  assert.equal(child.committedThrough, 14);
  assert.equal(timeline, 'jump');
  assert.equal(restoredFrom, 12);
  assert.deepEqual(recoveryEvidence.targetReadback, { kind: 'checkpoint', step: 12 });
  assert.equal(recoveryEvidence.replayed, null);

  const { archive, close } = await readPlaytestArchive(jumpBranch, { stateOnly: true });
  try {
    assert.equal(archive.frameTarget(timeline, 12).ownerPath, 'original');
    for (const [step, expected] of [[13, reward], [14, released]]) {
      const { frame, ownerPath } = archive.frameTarget(timeline, step);
      assert.equal(ownerPath, 'jump');
      assert.equal(frame.step, step);
      assert.deepEqual(playtestDifferences(expected, frame), [], 'Jump diverged at step ' + step);
      assert.deepEqual(frame.checkpoint, expected.checkpoint);
    }
  } finally {
    close();
  }
}

const report = { counterCases, source, branched, nestedFile, originalVerifiedThrough: originalVerification.through,
  branchVerifiedThrough: branchVerification.through, cut: branch.cut, nestedCut: nested.cut,
  nestedVerifiedThrough: nested.committedThrough, sourceUnchanged: true, failedBranchUnpublished: true,
  partialBranch: { filename: partialBranch, through: branchMiss.committedThrough, reason: branchMiss.reason },
  step: { filename: stepped, heads: [5, 7, 9, 11, 14, 16], concurrentWriters: 2, acceptedWriters: winners.length,
    predicateMissVerifiedThrough: headVerification.through, predicateMissReason: stepMiss.reason, failedStepUnchanged: true,
    resumedThrough: resumed.committedThrough, verifiedFromZeroThrough: initialStep.committedThrough } };
await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
console.log('分支 HEAD 续录和未完成输出校验', report);
