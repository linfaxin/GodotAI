// Exercise real Worker recording, the public CLI suite and the JSX project shipped by this site.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { recordPlaytest } from '../../../scripts/playtest-run.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';

const { values } = parseArgs({ options: { site: { type: 'string' }, out: { type: 'string' } } });
const site = path.resolve(values.site ?? defaultTestDirectory());
const out = path.resolve(values.out ?? '.artifacts/playtest-author');
await mkdir(out, { recursive: true });
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const project = await json(path.join(site, 'playtest/jsx-template.json'));
const app = '/src/App.tsx', source = project.files[app];
const write = async (name, data) => {
  const file = path.join(out, name + '.json');
  await writeFile(file, JSON.stringify(data));
  return file;
};
const game = (name, code) => write(name, { ...project, files: { ...project.files, [app]: code } });
const input = await write('space', { steps: [true, false].map(pressed => ({ steps: 1, input: [{ action: 'add', pressed }] })) });
const original = await game('original', source);
const record = (name, file, script = input) => recordPlaytest(file, { site, input: script, out: path.join(out, name + '.godotrecord') });

const invalid = await game('invalid', source.replace("add: ['Space']", "add: ['Space', 'Space']"));
await assert.rejects(record('invalid', invalid), /GAME_KEY \/actions\/add\/1.*\/actions\/add\/0/);
const overflow = await game('effects', source.replace('  bindStore,', '  bindStore, seed: 1,')
  .replace('tick({ input, delta, commitChange }) {', `tick({ input, delta, commitChange, random, schedule, step }) {
    if (step === 1) schedule('reward', 2)
    for (let i = 0; i < 64; i++) random('enemy')`));
const keyboard = await write('keyboard', { actions: [{ key: 'Space', holdSteps: 3 }] });
for (const [name, script] of [['manual', input], ['keyboard', keyboard]]) {
  const receipt = await record(name, overflow, script);
  assert.equal(receipt.reason, 'controlled-step-invalid', JSON.stringify(receipt));
  assert.equal(receipt.confirmedThrough, receipt.budget.step - 1);
  assert.equal(receipt.budget.storeCommit, 'aborted');
  assert.equal(receipt.budget.simulationStep, 2);
  assert.deepEqual(receipt.budget.counts, { random: 64, timer: 1, native: 0, external: 0 });
  const reader = await readPlaytestArchive(receipt.out, { stateOnly: true });
  try {
    const saved = reader.archive.observations('original').find(item => item.kind === 'recording-result');
    assert.deepEqual(saved.data.budget, receipt.budget);
  } finally { reader.close(); }
}

const score = await game('score', source.replace('d.score += n', 'd.score += 2 * n'));
const move = code => code.replace('d.score += n', 'd.score += n; d.x = 110');
const lost = await game('lost', move(source));
const fixed = await game('fixed', move(source).replace('d.score += n', 'd.score += 2 * n'));
const round = (id, candidate, x) => ({ id, candidate, feedback: 'Score 2, x = ' + x, assertion: 'scored',
  checks: [{ at: 'last', field: '/store/score', equals: 2 }, { at: 'last', field: '/store/x', equals: x }] });
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
for (const [name, candidate, ok] of [['regressed', lost, false], ['repaired', fixed, true]]) {
  const suite = await write(name, { version: 1, project: original, input, rounds: [round('score', score, 100), round('move', candidate, 110)] });
  const run = spawnSync(process.execPath, [cli, 'suite', suite, '--site', site, '--out', path.join(out, name)], { encoding: 'utf8' });
  assert.equal(run.status, ok ? 0 : 1, run.stderr || run.stdout);
  const result = JSON.parse(run.stdout);
  assert.equal(result.accepted?.id, ok ? 'move' : 'score', run.stdout);
  const report = await json(result.rounds[1].report);
  assert.deepEqual(report.candidate.comparison.checks.candidate.mismatched, ok ? [] : [0]);
  assert.equal(report.verification, ok ? 'verified' : 'mismatch');
}
console.log('Verified startup errors, keyboard and manual capture budgets, and two-round repair suites.');
