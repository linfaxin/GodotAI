import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parsePlaytestActions as parse, validatePreparedInput as prepared } from '../../../scripts/playtest-action-script.mjs';
import { runProjectPlaytests } from '../../../scripts/playtest-project-tests.mjs';
import { recordPlaytest, stepPlaytest } from '../../../scripts/playtest-run.mjs';
import { isProjectData } from '../dist/browser/protocol.js';
import { readLiveStoreCommand } from '../dist/playtest/live.js';
import { checkPlaytestAdvances } from '../dist/playtest/session.js';

const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
async function scratch(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'playtest-input-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
const bad = path => ({ code: 'CLI_BAD_ARGS', diagnostics: { path } });

test('record, step and branch report the wrong script field before reading the project or archive', async t => {
  const cwd = await scratch(t);
  await writeFile(path.join(cwd, 'input.json'), JSON.stringify({ steps: [{ steps: 1 }, { steps: 1, events: [] }] }));
  for (const args of [
    ['record', 'absent.json', '--site', '.', '--out', 'new.godotrecord'],
    ['step', 'absent.godotrecord', '--dry-run'],
    ['branch', 'absent.godotrecord', '--out', 'new.godotrecord'],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args, '--input', 'input.json'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr);
    assert.equal(error.code, 'CLI_BAD_ARGS');
    assert.equal(error.diagnostics.path, '/steps/1/events');
  }
  const script = { kind: 'manual', steps: [{ steps: 1 }, { steps: 1, events: [] }] };
  const absent = path.join(cwd, 'absent.godotrecord');
  await assert.rejects(recordPlaytest(absent, { site: cwd, out: absent, script }), bad('/steps/1/events'));
  await assert.rejects(stepPlaytest(absent, { dryRun: true, script }), bad('/steps/1/events'));
  assert.deepEqual(await readdir(cwd), ['input.json']);
});

test('script envelopes, keyboard actions and prepared inputs do not drop unknown fields', () => {
  const action = { key: 'Space', holdSteps: 2 };
  const steps = [{ steps: 1 }];
  assert.throws(() => parse({ steps, dryRun: true }), bad('/dryRun'));
  assert.throws(() => parse({ steps, actions: [action] }), { code: 'CLI_BAD_ARGS' });
  assert.throws(() => parse({ steps: [{ steps: 1, 'a/b~': true }] }), bad('/steps/0/a~1b~0'));
  assert.throws(() => parse({ actions: [{ ...action, waitStep: 2 }] }), bad('/actions/0/waitStep'));
  assert.throws(() => parse({ actions: Array(1) }), bad('/actions/0'));
  assert.throws(() => parse({ steps: Array(1) }), bad('/steps/0'));
  for (const key of ['input', 'pointers', 'storage'])
    assert.throws(() => parse({ steps: [{ steps: 1, [key]: Array(1) }] }), bad('/steps/0/' + key + '/0'));

  assert.deepEqual(prepared(parse({ actions: [action] })), { kind: 'keyboard', actions: [{ ...action, waitSteps: 1 }] });
  assert.deepEqual(prepared({ kind: 'manual', steps: [{ steps: 2, deltaMs: 16 }] }).steps, [{ steps: 2, deltaMs: 16 }]);
  assert.throws(() => prepared({ kind: 'manual', actions: [action] }), { code: 'CLI_BAD_ARGS' });
  assert.throws(() => prepared({ kind: 'keyboard', actions: [action], dryRun: true }), bad('/dryRun'));
  assert.throws(() => prepared({ kind: 'manual', steps: [{ steps: 1, inputs: [] }] }), bad('/steps/0/inputs'));
  const click = { kind: 'manual', steps: [{ click: 'plus', expectHit: 'plus' }] };
  assert.throws(() => prepared(click), { code: 'CLI_BAD_ARGS' });
  assert.deepEqual(prepared(click, { ui: true }), click);
});

test('the script condition uses path and a 4096-byte JSON budget, without restricting business keys', () => {
  const wait = until => parse({ steps: [{ steps: 1, until }] });
  const target = { path: '/count', equals: 'é'.repeat(2047) };
  assert.equal(wait(target).steps[0].until.equals, target.equals);
  assert.throws(() => wait({ ...target, equals: target.equals + 'x' }), { code: 'CLI_BAD_ARGS' });
  assert.deepEqual(wait({ ...target, not: true }).steps[0].until, { ...target, not: true });
  assert.throws(() => wait({ ...target, not: true, equals: target.equals + 'x' }), bad('/steps/0'));
  for (const not of [false, 'true', 1, null, undefined]) assert.throws(() => wait({ ...target, not }), bad('/steps/0'));
  assert.throws(() => wait({ ...target, not: true, extra: true }), bad('/steps/0/until/extra'));
  assert.throws(() => wait({ field: '/count', equals: 1 }), bad('/steps/0/until/field'));
  assert.equal(wait({ path: '', equals: { events: [], dryRun: true, not: false } }).kind, 'manual');
});

test('manual and Live conditions fit the project channel before any step runs', () => {
  let equals = 1;
  for (let depth = 0; depth < 13; depth++) equals = { child: equals };
  const advance = { steps: 1, until: { path: '/count', equals } };
  const script = { steps: [{ steps: 1 }, advance] };
  const live = { kind: 'step', owner: 1, operationId: 1, ...advance };
  assert.equal(isProjectData({ advance }), true);
  assert.equal(parse(script).kind, 'manual');
  assert.ok(readLiveStoreCommand(live));

  advance.until.equals = { child: equals };
  assert.equal(isProjectData({ advance }), false);
  assert.throws(() => parse(script), bad('/steps/1'));
  assert.equal(readLiveStoreCommand(live), undefined);
});

test('whole-script preflight checks project capabilities even after a satisfied wait', () => {
  const initialWait = { steps: 1, until: { path: '/count', equals: 0 } };
  const project = { version: 1, actions: ['increment'] };
  const touch = { device: 'touch', id: -7, phase: 'down', x: 1, y: 0 };
  const check = (step, contract = project) =>
    checkPlaytestAdvances(parse({ steps: [initialWait, { steps: 1, ...step }] }).steps, contract);
  assert.throws(() => check({ input: [{ action: 'unknown', pressed: true }] }), /undeclared/);
  assert.throws(() => check({ storage: [{ op: 'clear-all' }] }), /storage unavailable/);
  assert.throws(() => check({ inputTimeMs: 0 }), /Input frames/);
  assert.throws(() => check({ deltaMs: 16 }), /variableDelta/);
  assert.throws(() => check({ pointers: [touch] }), /Pointer input/);
  assert.throws(() => check({ pointers: [touch] }, { ...project, pointers: true }), /Invalid controlled step/);
  check({ pointers: [touch] }, { ...project, version: 2, pointers: true });
  check({ inputTimeMs: 0, inputOnly: true }, { ...project, inputFrames: true });
});

test('project validation isolates invalid cases before recording, keeping clicks and complete-frame checks', async t => {
  const directory = await scratch(t);
  const filename = path.join(directory, 'cases.mjs');
  await writeFile(filename, `
    const base = { project: 'counter.json', steps: [{ click: 'plus' }] };
    const check = { at: 'last', field: '/store/count', equals: 2 };
    export default { version: 1, tests: [
      { ...base, name: 'typo', check: [check] },
      { ...base, name: 'click' },
      { ...base, name: 'extra', checks: [{ ...check, not: true }] },
      { ...base, name: 'sparse', checks: Array(1) },
      { ...base, name: 'wrongStep', steps: [{ steps: 1, inputs: [] }] },
      { ...base, name: 'valid', checks: [check] },
      { ...base, name: 'unchecked', steps: [{ steps: 1 }] },
      { ...base, name: 'condition', steps: [{ steps: 1, until: { path: '/count', equals: 2 } }] }
    ] };
  `);
  const recorded = [];
  const report = await runProjectPlaytests(filename, {
    out: path.join(directory, 'report'),
    async record(_, { out, script }) {
      recorded.push(path.basename(out));
      if (out.endsWith('condition.godotrecord')) assert.equal(script.steps[0].until.path, '/count');
      else assert.equal(script.steps[0].click, 'plus');
      return { ok: true, committedThrough: 1 };
    },
    async execute(operation) { assert.equal(operation, 'verify'); return { ok: true }; },
    async withSnapshot(file, use) {
      await use(file, { frameTarget: () => ({ frameId: 'first', frame: { store: { count: 2 } } }) });
    },
  });
  assert.equal(report.ok, false);
  assert.deepEqual(recorded, ['click.godotrecord', 'valid.godotrecord', 'condition.godotrecord']);
  assert.deepEqual(report.tests.map(test => test.ok), [false, true, false, false, false, true, false, true]);
  assert.equal(report.tests[0].archive, undefined);
  assert.equal(report.tests[0].diagnostics.path, '/tests/0/check');
  assert.equal(report.tests[2].diagnostics.path, '/tests/2/checks/0/not');
  assert.equal(report.tests[3].diagnostics.path, '/tests/3/checks/0');
  assert.equal(report.tests[4].diagnostics.path, '/tests/4/steps/0/inputs');
  assert.equal(report.tests[5].checks[0].actual, 2);
  assert.equal(report.tests[6].diagnostics.path, '/tests/6/checks');
  assert.equal(report.tests[6].archive, undefined);
});

test('bad manifests fail before creating a project results directory', async t => {
  const directory = await scratch(t);
  const filename = path.join(directory, 'cases.json');
  const item = { name: 'click', project: 'counter.json', steps: [{ click: 'plus' }] };
  for (const config of [{ version: 1, tests: [item], steps: [] }, { version: 1, tests: [item, item] }]) {
    await writeFile(filename, JSON.stringify(config));
    await assert.rejects(runProjectPlaytests(filename, { out: path.join(directory, 'report') }), { code: 'CLI_BAD_ARGS' });
  }
  assert.deepEqual(await readdir(directory), ['cases.json']);
});
