import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
const script = async (filename, steps) => {
  const target = path.join(output, filename + '.json');
  await writeFile(target, JSON.stringify({ steps }));
  return target;
};
const digest = async filename => createHash('sha256').update(await readFile(filename)).digest('hex');
const action = pressed => ({ action: 'increment', pressed });

const input = await script('record-input', [
  { steps: 2, input: [action(true)] },
  { steps: 1, input: [action(false)] },
  { steps: 1, input: [action(true)] },
]);
const source = path.join(output, 'original.godotrecord');
const recorded = check('record', path.join(site, 'playtest/native-template.json'), '--site', site, '--input', input,
  '--out', source, '--feedback', 'Preserve the original ending');
assert.equal(recorded.committedThrough, 4);
const sourceDigest = await digest(source);

const branchInput = await script('branch-input', [
  { steps: 1 },
  { steps: 3, input: [action(true)], until: { field: '/count', equals: 2 } },
  { steps: 1, input: [action(false)] },
]);
const branched = path.join(output, 'branched.godotrecord');
const branch = check('branch', source, '--step', '2', '--name', 'manual', '--input', branchInput, '--out', branched);
assert.equal(branch.committedThrough, 5);
assert.equal(branch.schemaVersion, 1);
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

const nestedInput = await script('nested-input', [{ steps: 2, input: [action(true)] }]);
const nestedFile = path.join(output, 'nested.godotrecord');
const nested = check('branch', branched, '--timeline', 'manual', '--name', 'nested', '--input', nestedInput, '--out', nestedFile);
assert.equal(nested.cut, branch.committedThrough);
assert.equal(nested.committedThrough, 7);
assert.equal(nested.sourceTimelineSha256, branch.timelineSha256);
assert.equal(check('verify', nestedFile, '--timeline', 'nested').sourceTimelineSha256, nested.timelineSha256);

const unmet = await script('unmet-input', [{ steps: 1 }, { steps: 2, until: { field: '/count', equals: 99 } }]);
const failure = path.join(output, 'unpublished.godotrecord');
const failed = run('branch', source, '--step', '2', '--input', unmet, '--out', failure);
assert.equal(failed.status, 1, failed.error?.message ?? failed.stderr);
assert.match(failed.stderr, /state-condition-not-met/);
await assert.rejects(stat(failure), { code: 'ENOENT' });
assert.equal(await digest(source), sourceDigest);

const report = { source, branched, nestedFile, originalVerifiedThrough: originalVerification.through,
  branchVerifiedThrough: branchVerification.through, cut: branch.cut, nestedCut: nested.cut,
  nestedVerifiedThrough: nested.committedThrough, sourceUnchanged: true, failedBranchUnpublished: true };
await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2));
console.log('分支 HEAD 续录和未完成输出校验', report);
