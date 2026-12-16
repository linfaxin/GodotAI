// Pass --godot /path/to/godotjs to exercise both runtimes and reopen each other's recordings.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';

const { values } = parseArgs({ options: {
  site: { type: 'string' }, out: { type: 'string' }, godot: { type: 'string' },
  backend: { type: 'string' }, commits: { type: 'string' },
} });
const site = path.resolve(values.site ?? defaultTestDirectory());
const output = path.resolve(values.out ?? '.artifacts/playtest-store-handoff');
const backend = values.backend ?? (values.godot ? 'both' : 'web');
assert(['web', 'native', 'both'].includes(backend) && (backend === 'web' || values.godot),
  'Use --backend web, or --backend native|both with --godot EXECUTABLE');
const runtimes = backend === 'both' ? ['web', 'native'] : [backend];
const counts = values.commits ? [Number(values.commits)] : [64, 129, 256];
assert(counts.every(n => [64, 129, 256].includes(n)), 'Use --commits 64|129|256');
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
const project = JSON.parse(await readFile(path.join(site, 'playtest/native-template.json'), 'utf8'));
project.files['/src/Counter.ts'] = await readFile(new URL('./fixtures/playtest-store-handoff.ts', import.meta.url), 'utf8');
await mkdir(output, { recursive: true });

const run = (runtime, ...args) => execute(runtime, 0, ...args);
function execute(runtime, expectedStatus, ...args) {
  const options = runtime === 'native' ? ['--godot', values.godot] : [];
  const result = spawnSync(process.execPath, [cli, ...args, ...options], { encoding: 'utf8', timeout: 150_000 });
  const context = [runtime, ...args].join(' ');
  assert.equal(result.status, expectedStatus, [context, result.error, result.stderr, result.stdout].join('\n'));
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, expectedStatus === 0, context);
  assert.equal(report.execution?.backend === 'native', runtime === 'native', context);
  return report;
}

const pointer = phase => ({ device: 'touch', id: 7, phase, x: 0.5, y: 0.25 });
const step = phase => ({
  steps: 1, inputOnly: true, inputTimeMs: 0, pointers: [pointer(phase)],
  input: [{ action: 'hold', pressed: phase === 'down' }],
});
const digest = async file => createHash('sha256').update(await readFile(file)).digest('hex');

async function inspect(file, timeline, n, dryRun = false) {
  const { archive, close } = await readPlaytestArchive(file, { stateOnly: true, dryRun });
  try {
    assert.equal(archive.schemaVersion, n === 64 ? 7 : 9);
    assert.equal(archive.header.storeHistoryDurationMs, 10_000);
    assert.deepEqual(archive.header.contract.historyRequirement, { commits: 3 });
    assert.equal(archive.paths().length, timeline === 'original' ? 1 : 2);
    for (const branch of archive.paths()) assert.equal(branch.through, 2);
    const press = archive.frameTarget(timeline, 1);
    const release = archive.frameTarget(timeline, 2);
    assert.equal(press.ownerPath, 'original');
    assert.equal(release.ownerPath, timeline);
    assert(press.frameId && release.frameId && press.frameId !== release.frameId);
    if (n === 64) assert(Buffer.byteLength(JSON.stringify(press.frame)) <= 32 * 1024);
    assert.deepEqual(press.frame.pointers, [pointer('down')]);
    assert.deepEqual(press.frame.held, ['hold']);
    assert.deepEqual(press.frame.storage, { score: 0 });
    const { commits, mode } = archive.frameStoreHistory(timeline, 1);
    assert.equal(mode, n === 64 ? 'inline' : 'dense');
    assert.deepEqual(commits.map(c => c.store.v), Array.from({ length: n }, (_, i) => i + 1));
    const { coverage } = archive.checkpointStoreHistoryReceipt(timeline, 1);
    assert.equal(coverage.status, 'complete');
    assert.equal(coverage.entries, n + 1);
    assert.deepEqual(release.frame.store, { v: n, score: n - 3, count: 1, history: n + 1, initial: 0 });
    assert.deepEqual(release.frame.storage, { score: n - 3 });
    assert.deepEqual(release.frame.held, []);
    assert.deepEqual(release.frame.pointers, []);
    assert.deepEqual(release.frame.input, step('up').input);
    assert.deepEqual(release.frame.effects, [{ kind: 'external', name: 'playtest-pointer', value: pointer('up') }]);
    assert.deepEqual(archive.frameStoreHistory(timeline, 2).commits.map(c => c.reason), ['release']);
    for (const { frame } of [press, release]) {
      assert.equal(frame.kind, 'input-only');
      assert.equal(frame.inputTimeMs, 0);
      assert.equal(frame.simulationStep, 0);
    }
    const original = archive.frameTarget('original', 2);
    if (timeline !== 'original') {
      assert.notEqual(release.frameId, original.frameId);
      assert.equal(press.frameId, archive.frameTarget('original', 1).frameId);
      assert.deepEqual(release.frame.store, original.frame.store);
      assert.deepEqual(release.frame.storage, original.frame.storage);
    }
    return { pressId: press.frameId, originalId: original.frameId, digest: await archive.timelineDigest('original', 2) };
  } finally { close(); }
}

for (const n of counts) {
  project.files['/src/scenario.ts'] = `export const commits: number = ${n};`;
  const directory = await mkdtemp(path.join(output, n + '-'));
  const save = async (name, value) => {
    const file = path.join(directory, name + '.json');
    await writeFile(file, JSON.stringify(value));
    return file;
  };
  const source = await save('project', project);
  const continuous = await save('continuous', { steps: [step('down'), step('up')] });
  const handoff = await save('handoff', { steps: [step('up')] });
  for (const runtime of runtimes) {
    const reader = runtimes.find(other => other !== runtime) ?? runtime;
    const recorded = path.join(directory, runtime + '.godotrecord');
    const capture = run(runtime, 'record', source, '--site', site, '--input', continuous, '--out', recorded);
    assert.equal(capture.committedThrough, 2);
    const baseline = await inspect(recorded, 'original', n);
    const before = await digest(recorded);
    for (const pathName of ['checkpoint', 'prefix']) {
      const file = path.join(directory, runtime + '-' + pathName + '.godotrecord');
      const direct = pathName === 'checkpoint';
      const branch = run(runtime, 'branch', recorded, '--step', '1', '--name', pathName,
        '--input-handoff', 'script', '--input', handoff, '--out', file, ...(direct ? [] : ['--replay-prefix']));
      assert.equal(branch.restoredFrom, direct ? 1 : undefined);
      assert.equal(branch.committedThrough, 2);
      assert.deepEqual(await inspect(file, pathName, n), baseline);
      const verified = run(reader, 'verify', file, '--timeline', pathName, '--restore-from', '1');
      assert.equal(verified.checkpoint?.matched, true);
      assert.equal(verified.sourceTimelineSha256, branch.timelineSha256);
    }
    if (n === 64) {
      const trial = run(runtime, 'step', recorded, '--dry-run', '--frame-id', baseline.pressId, '--expect-head', '2',
        '--input-handoff', 'script', '--input', handoff);
      assert.equal(trial.restoredFrom, 1);
      assert.equal(trial.replacedSteps, 1);
      assert.equal(trial.swapCreated, true);
      const replacement = await inspect(recorded, 'original', n, true);
      assert.equal(replacement.pressId, baseline.pressId);
      assert.notEqual(replacement.originalId, baseline.originalId);
    }
    assert.equal(await digest(recorded), before);
    console.log(`${runtime} -> ${reader}, ${n} commits, score ${n - 3}, one release, replay and checkpoint passed in ${directory}`);
  }
}

if (counts.includes(256)) {
  // The second step exceeds the dense limit. Both CLIs must leave a readable first frame.
  const directory = await mkdtemp(path.join(output, 'overflow-'));
  const source = path.join(directory, 'project.json'), input = path.join(directory, 'input.json');
  project.files['/src/scenario.ts'] = 'export const commits: number = 257;';
  await writeFile(source, JSON.stringify(project));
  await writeFile(input, JSON.stringify({ steps: [{ steps: 1 }, step('down')] }));
  for (const runtime of runtimes) {
    const file = path.join(directory, runtime + '.godotrecord');
    const report = execute(runtime, 1, 'record', source, '--site', site, '--input', input, '--out', file);
    assert.deepEqual([report.reason, report.committedThrough, report.firstMissing], ['frame-capacity', 1, 2]);
    const { archive, close } = await readPlaytestArchive(file, { stateOnly: true });
    try {
      assert.deepEqual(archive.paths().map(p => [p.id, p.through, p.state]), [['original', 1, 'frame-capacity']]);
      assert.equal(archive.frameTarget('original', 1).frameId, report.frameId);
    } finally { close(); }
    console.log(`${runtime}: overflow at step 2 retained step 1`);
  }
}
