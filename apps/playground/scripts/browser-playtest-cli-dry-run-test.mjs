import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { defaultTestDirectory } from './browser-harness.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const output = path.resolve(option('--out', '.artifacts/playtest-cli-dry-run'));
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
await mkdir(output, { recursive: true });
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 120_000 });
const check = (...args) => {
  const result = run(...args);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return JSON.parse(result.stdout);
};
const reject = (code, ...args) => {
  const result = run(...args);
  assert.equal(result.status, 1, result.error?.message ?? result.stdout);
  assert.equal(JSON.parse(result.stderr).code, code);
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
const hash = async filename => createHash('sha256').update(await readFile(filename)).digest('hex');
const frameIdAt = (filename, step, ...flags) => {
  const { frameId } = check('frame', 'evidence', filename, '--step', String(step), ...flags);
  assert.equal(typeof frameId, 'string');
  return frameId;
};
const main = path.join(output, 'source.godotrecord');
const swap = main + '.swp';
const input = path.join(output, 'input.json');
const unmet = path.join(output, 'unmet.json');
await writeFile(input, JSON.stringify({
  steps: [true, false].map(pressed => ({ steps: 1, input: [{ action: 'increment', pressed }] })),
}));
await writeFile(unmet, JSON.stringify({ steps: [{ steps: 2, until: { path: '/count', equals: 99 } }] }));
assert.equal(check('record', path.join(site, 'playtest/counter-template.json'), '--site', site, '--input', input, '--out', main).committedThrough, 2);
const mainHash = await hash(main);

reject('E_PLAYTEST_SWAP_MISSING', 'inspect', main, '--dry-run');
await assert.rejects(stat(swap), { code: 'ENOENT' });
const unknown = path.join(output, 'unknown-action.json');
await writeFile(unknown, JSON.stringify({ steps: [{ steps: 1 }, { steps: 1, input: [{ action: 'typo', pressed: true }] }] }));
const originalHead = frameIdAt(main, 2);
const originalRevision = check('inspect', main).revision;
for (const [error, ...args] of [
  [/E_PLAYTEST_STEP_RANGE/, '--from', '4', '--input', input],
  [/E_PLAYTEST_HEAD_CHANGED/, '--expect-head', '1', '--input', input],
  [/undeclared playtest action/, '--input', unknown],
  [/variableDelta/, '--ms', '16'],
]) {
  const result = run('step', main, '--dry-run', ...args);
  assert.equal(result.status, 1, result.error?.message ?? result.stdout);
  assert.match(result.stderr, error);
  assert.equal(check('inspect', main).revision, originalRevision);
  assert.equal(frameIdAt(main, 2), originalHead);
  await assert.rejects(stat(swap), { code: 'ENOENT' });
}
const first = check('step', main, '--dry-run', '--expect-head', '2', '--input', input);
assert.equal(first.committedFrameId, frameIdAt(main, 4, '--dry-run'));
assert.equal(first.committedRevision, check('inspect', main, '--dry-run').revision);
assert.notEqual(first.committedRevision, originalRevision);
const second = check('step', main, '--dry-run', '--expect-head', '4', '--input', input);
assert.equal(second.committedFrameId, frameIdAt(main, 6, '--dry-run'));
assert.equal(second.committedRevision, check('inspect', main, '--dry-run').revision);
assert.notEqual(second.committedRevision, first.committedRevision);
assert.equal(first.swapCreated, true);
assert.equal(second.swapCreated, false);
assert.equal(first.committedThrough, 4);
assert.equal(second.committedThrough, 6);
assert.equal(second.sourceTimelineSha256, first.timelineSha256);
assert.equal(second.effectivePath, swap);
assert.equal(check('frame', 'query', main, '--dry-run', '--step', '6', '--field', '/count').value, 3);
const diff = check('frame', 'diff', main, '--dry-run', '--from', '2', '--to', '6', '--field', '/count');
assert.equal(diff.dryRun, true);
assert.equal(diff.changes[0].after, 3);
assert.equal(check('verify', main, '--dry-run').sourceTimelineSha256, second.timelineSha256);
assert.equal(check('inspect', main).paths[0].through, 2);
reject('E_PLAYTEST_SWAP_EXISTS', 'step', main, '--input', input);
assert.equal(await hash(main), mainHash);

// A failed first trial still publishes the single settled action, never the following increment.
const firstMiss = path.join(output, 'first-miss.godotrecord');
await copyFile(main, firstMiss);
const interrupted = path.join(output, 'first-miss.json');
const press = { steps: 1, inputOnly: true, input: [{ action: 'increment', pressed: true }, { action: 'increment', pressed: false }] };
await writeFile(interrupted, JSON.stringify({ steps: [{ ...press, until: { path: '/missing', equals: 1 } }, press] }));
const failedTrial = predicateMiss(3, 'step', firstMiss, '--dry-run', '--input', interrupted);
assert.equal(failedTrial.swapCreated, true);
assert.deepEqual(failedTrial.diagnostics, { code: 'path_missing', index: 0, path: '/missing' });
assert.equal(failedTrial.committedRevision, check('inspect', firstMiss, '--dry-run').revision);
assert.equal(check('frame', 'query', firstMiss, '--dry-run', '--step', '3', '--frame-id', failedTrial.committedFrameId, '--field', '/count').value, 2);
assert.equal(check('verify', firstMiss, '--dry-run').sourceTimelineSha256, failedTrial.timelineSha256);
assert.equal(check('inspect', firstMiss).revision, originalRevision);

const originalSwapHash = await hash(swap);
const partialTrial = path.join(output, 'partial-trial.godotrecord');
await copyFile(main, partialTrial);
await copyFile(swap, partialTrial + '.swp');
const unmatchedTrial = predicateMiss(8, 'step', partialTrial, '--dry-run', '--expect-head', '6', '--input', unmet);
assert.equal(unmatchedTrial.effectivePath, partialTrial + '.swp');
assert.equal(unmatchedTrial.sourceTimelineSha256, second.timelineSha256);
assert.equal(check('inspect', partialTrial, '--dry-run').paths[0].state, 'state-condition-not-met');
assert.equal(check('inspect', partialTrial).paths[0].through, 2);
assert.equal(await hash(partialTrial), mainHash);
assert.equal(check('dry-run', 'adopt', partialTrial).paths[0].through, 8);
assert.equal(check('verify', partialTrial).sourceTimelineSha256, unmatchedTrial.timelineSha256);
assert.equal(await hash(swap), originalSwapHash);

const accepted = path.join(output, 'adopted.godotrecord');
await copyFile(main, accepted);
await copyFile(swap, accepted + '.swp');
const adoption = check('dry-run', 'adopt', accepted);
assert.equal(adoption.adopted, true);
assert.equal(adoption.paths[0].through, 6);
await assert.rejects(stat(accepted + '.swp'), { code: 'ENOENT' });
assert.equal(check('frame', 'query', accepted, '--step', '6', '--field', '/count').value, 3);
const adoptedVerification = check('verify', accepted);
assert.equal(adoptedVerification.sourceTimelineSha256, second.timelineSha256);
assert.equal(adoptedVerification.through, 6);

const historical = path.join(output, 'historical.godotrecord');
const historicalSwap = historical + '.swp';
const idle = path.join(output, 'idle.json');
await writeFile(idle, JSON.stringify({ steps: [{ steps: 2 }] }));
await copyFile(accepted, historical);
const annotations = new DatabaseSync(historical);
try {
  const mark = annotations.prepare("INSERT INTO observations(path,step,kind,json) VALUES ('original',?,'feedback',?)");
  mark.run(2, '{"text":"retained feedback"}');
  mark.run(3, '{"text":"old feedback at a reused step"}');
  mark.run(6, '{"text":"removed feedback"}');
} finally { annotations.close(); }
const historicalMainHash = await hash(historical);
const retained = check('frames', historical, 'original', '1', '2');
const retainedId = frameIdAt(historical, 2);
const retiredId = frameIdAt(historical, 4);
reject('frame_unavailable', 'step', historical, '--dry-run', '--from', '3', '--frame-id', retainedId, '--input', idle);
await assert.rejects(stat(historicalSwap), { code: 'ENOENT' });
const replaced = check('step', historical, '--dry-run', '--frame-id', retainedId, '--expect-head', '6', '--input', idle);
assert.equal(replaced.frameId, retainedId);
assert.equal(replaced.previousHead, 6);
assert.equal(replaced.from, 2);
assert.equal(replaced.replacedSteps, 4);
assert.equal(replaced.committedThrough, 4);
assert.deepEqual(check('frames', historicalSwap, 'original', '1', '2'), retained);
assert.equal(check('frame', 'query', historical, '--dry-run', '--step', '4', '--field', '/count').value, 1);
assert.equal(check('frame', 'query', historical, '--step', '6', '--field', '/count').value, 3);
const notes = check('observations', historicalSwap, 'original');
assert.deepEqual(notes.map(note => [note.kind, note.step]), [['feedback', 2], ['head-replace', 2]]);
assert.equal(notes[0].data.text, 'retained feedback');
const newHeadId = frameIdAt(historical, 4, '--dry-run');
assert.equal(replaced.committedFrameId, newHeadId);
assert.equal(replaced.committedRevision, check('inspect', historical, '--dry-run').revision);
assert.notEqual(newHeadId, retiredId);
const trialVerification = check('verify', historical, '--dry-run', '--step', '4', '--frame-id', newHeadId);
assert.equal(trialVerification.frameId, newHeadId);
assert.equal(trialVerification.sourceTimelineSha256, replaced.timelineSha256);
reject('frame_unavailable', 'verify', historical, '--dry-run', '--step', '2', '--frame-id', newHeadId);
reject('frame_unavailable', 'verify', historical, '--dry-run', '--frame-id', retiredId);
reject('frame_unavailable', 'step', historical, '--dry-run', '--frame-id', retiredId, '--input', idle);
assert.equal(await hash(historical), historicalMainHash);
const historicalUnmet = path.join(output, 'historical-unmet.json');
await writeFile(historicalUnmet, JSON.stringify({ steps: [{ steps: 1, until: { path: '/count', equals: 99 } }] }));
const partialReplacement = predicateMiss(3, 'step', historical, '--dry-run', '--from', '2', '--frame-id', retainedId,
  '--expect-head', '4', '--input', historicalUnmet);
assert.equal(partialReplacement.replacedSteps, 2);
assert.equal(partialReplacement.frameId, retainedId);
assert.equal(check('inspect', historical, '--dry-run').paths[0].state, 'state-condition-not-met');
assert.equal(frameIdAt(historical, 2, '--dry-run'), retainedId);
reject('frame_unavailable', 'verify', historical, '--dry-run', '--frame-id', newHeadId);
assert.equal(await hash(historical), historicalMainHash);
assert.equal(check('dry-run', 'adopt', historical).paths[0].through, 3);
assert.equal(check('verify', historical, '--frame-id', frameIdAt(historical, 3)).sourceTimelineSha256, partialReplacement.timelineSha256);

const shared = path.join(output, 'shared-suffix.godotrecord');
reject('frame_unavailable', 'branch', historical, '--frame-id', retiredId, '--input', idle, '--out', shared);
reject('frame_unavailable', 'branch', accepted, '--step', '3', '--frame-id', retiredId, '--input', idle, '--out', shared);
await assert.rejects(stat(shared), { code: 'ENOENT' });
const branched = check('branch', accepted, '--frame-id', retiredId, '--name', 'keeper', '--input', idle, '--out', shared);
assert.equal(branched.cut, 4);
assert.equal(branched.frameId, retiredId);
assert.equal(frameIdAt(shared, 4, '--timeline', 'keeper'), retiredId);
const sharedHash = await hash(shared);
reject('E_PLAYTEST_SUFFIX_OCCUPIED', 'step', shared, '--from', '3', '--expect-head', '6', '--input', idle);
reject('E_PLAYTEST_STEP_RANGE', 'step', shared, '--timeline', 'keeper', '--frame-id', retainedId, '--input', idle);
reject('frame_unavailable', 'verify', shared, '--timeline', 'keeper', '--frame-id', frameIdAt(shared, 6));
assert.equal(await hash(shared), sharedHash);

const raced = path.join(output, 'raced.godotrecord');
await copyFile(main, raced);
const compete = promisify(execFile);
const race = await Promise.allSettled([[], ['--dry-run']].map(flags =>
  compete(process.execPath, [cli, 'step', raced, ...flags, '--expect-head', '2', '--input', input], { timeout: 120_000 })));
const [normal, trial] = race;
assert.equal(race.filter(result => result.status === 'fulfilled').length, 1, JSON.stringify(race));
if (normal.status === 'fulfilled') {
  assert.match(trial.reason.stderr, /E_PLAYTEST_HEAD_CHANGED/);
  assert.equal(check('inspect', raced).paths[0].through, 4);
  await assert.rejects(stat(raced + '.swp'), { code: 'ENOENT' });
} else {
  assert.match(normal.reason.stderr, /E_PLAYTEST_SWAP_EXISTS/);
  assert.equal(check('inspect', raced).paths[0].through, 2);
  assert.equal(JSON.parse(trial.value.stdout).swapCreated, true);
  assert.equal(check('inspect', raced, '--dry-run').paths[0].through, 4);
}

// Race two first-time trial writers on the same unmodified source. Use the winning trial for settlement.
const concurrent = path.join(output, 'concurrent.godotrecord');
await copyFile(main, concurrent);
const trials = await Promise.allSettled([1, 2].map(() => compete(process.execPath,
  [cli, 'step', concurrent, '--dry-run', '--expect-head', '2', '--input', input], { timeout: 120_000 })));
assert.equal(trials.filter(result => result.status === 'fulfilled').length, 1, JSON.stringify(trials));
assert.equal(JSON.parse(trials.find(result => result.status === 'fulfilled').value.stdout).swapCreated, true);
assert.match(trials.find(result => result.status === 'rejected').reason.stderr, /E_PLAYTEST_(HEAD_CHANGED|SWAP_EXISTS)/);
assert.equal(check('inspect', concurrent).revision, originalRevision);
assert.equal(check('inspect', concurrent, '--dry-run').paths[0].through, 4);
assert.equal(check('inspect', concurrent, '--dry-run').stale, false);
const raceMainHash = await hash(concurrent);
const raceSwapHash = await hash(concurrent + '.swp');
const settlement = await Promise.allSettled(['adopt', 'discard'].map(operation =>
  compete(process.execPath, [cli, 'dry-run', operation, concurrent], { timeout: 120_000 })));
const [adopt, discard] = settlement;
assert.equal(settlement.filter(result => result.status === 'fulfilled').length, 1, JSON.stringify(settlement));
if (adopt.status === 'fulfilled') {
  assert.match(discard.reason.stderr, /E_PLAYTEST_SWAP_MISSING/);
  assert.equal(await hash(concurrent), raceSwapHash);
} else {
  assert.match(adopt.reason.stderr, /E_PLAYTEST_SWAP_MISSING/);
  assert.equal(await hash(concurrent), raceMainHash);
}
await assert.rejects(stat(concurrent + '.swp'), { code: 'ENOENT' });

// Simulate a writer outside this CLI editing the main archive behind an existing trial.
const outsider = new DatabaseSync(main);
try {
  outsider.prepare("INSERT INTO observations(path,step,kind,json) VALUES ('original',2,'feedback',?)")
    .run('{"text":"Main archive changed outside this CLI"}');
} finally { outsider.close(); }
const query = check('frame', 'query', main, '--dry-run', '--step', '6', '--field', '/count');
assert.equal(query.value, 3);
assert.equal(Object.hasOwn(query, 'stale'), false);
assert.equal(check('inspect', main, '--dry-run').stale, true);
reject('E_PLAYTEST_SWAP_STALE', 'step', main, '--dry-run', '--expect-head', '6', '--input', input);
assert.equal(await hash(swap), originalSwapHash);
const verification = check('verify', main, '--dry-run');
assert.equal(verification.ok, true);
assert.equal(verification.effectivePath, swap);
assert.equal(verification.sourceTimelineSha256, second.timelineSha256);
const editedMainHash = await hash(main);
reject('E_PLAYTEST_SWAP_STALE', 'dry-run', 'adopt', main);
assert.equal(await hash(main), editedMainHash);
assert.equal(await hash(swap), originalSwapHash);
assert.equal(check('dry-run', 'discard', main).discarded, true);
assert.equal(await hash(main), editedMainHash);
assert.equal(check('inspect', main).paths[0].through, 2);
reject('E_PLAYTEST_SWAP_MISSING', 'inspect', main, '--dry-run');
assert.equal(check('step', main, '--expect-head', '2', '--input', input).committedThrough, 4);

const report = { heads: [2, 4, 6], main, mainUnchangedBeforeExternalWrite: true,
  partialTrial: { filename: partialTrial, priorHead: 6, adoptedThrough: unmatchedTrial.committedThrough, reason: unmatchedTrial.reason },
  historical: { previousHead: replaced.previousHead, from: replaced.from, replacedSteps: replaced.replacedSteps,
    adoptedThrough: partialReplacement.committedThrough, reason: partialReplacement.reason, sharedSuffixUnchanged: true, inheritedStartRejected: true },
  frameTargets: { retainedId, retiredId, newHeadId, verifiedThrough: trialVerification.through, branchCut: branched.cut,
    mismatchedStepRejected: true, retiredIdRejected: true, siblingFrameRejected: true },
  conflictingWritersAccepted: 1, raceWinner: normal.status === 'fulfilled' ? 'main' : 'dry-run',
  stale: true, staleVerifiedThrough: verification.through, accepted, adoptedVerifiedThrough: adoptedVerification.through,
  staleAdoptionUnchanged: true, discardUnchanged: true, mainWritableAfterDiscard: true,
  settlementWinner: adopt.status === 'fulfilled' ? 'adopt' : 'discard' };
await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report));
