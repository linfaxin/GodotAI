import { nativeFixture } from './fixtures/native-store/project.mjs';
// --backend both cross-checks Web and Native. Add --opfs to a Native run to exercise
// Chromium file exchange separately, without requiring a Web gameplay engine.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';

const { values } = parseArgs({ options: {
  site: { type: 'string' }, out: { type: 'string' }, godot: { type: 'string' },
  backend: { type: 'string' }, commits: { type: 'string' }, opfs: { type: 'boolean' },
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
const project = await nativeFixture(site);
// Keep the controller embedded in the candidate. Only the game and its scenario change.
project.files['/src/Counter.ts'] = await readFile(new URL('./fixtures/playtest-store-handoff.ts', import.meta.url), 'utf8');
await mkdir(output, { recursive: true });

async function save(directory, name, value) {
  const file = path.join(directory, name + '.json');
  await writeFile(file, JSON.stringify(value));
  return file;
}

function scenario(directory, commits, { version = 1, replaceEqual = false, extra = -1 } = {}) {
  project.files['/src/scenario.ts'] = `export const commits: number = ${commits};
export const version: 1 | 2 = ${version};
export const replaceEqual: boolean = ${replaceEqual};
export const extra: number = ${extra};`;
  return save(directory, version === 1 && replaceEqual ? 'equal-v1' : 'project', project);
}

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
    assert.equal(archive.header.contract.version, 1);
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
    assert.deepEqual(release.frame.store, { v: n, obj: { x: 1 }, score: n - 3, count: 1, history: n + 1, initial: 0 });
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

const held = { steps: 3, until: { path: '/count', equals: 0 } };
const released = { steps: 3, until: { path: '/count', equals: 1 } };
const changed = { steps: 3, until: { path: '/count', equals: 0, not: true } };
// One release changes the count. The same condition as a pure wait must then cost zero frames.
const release = { ...step('up'), until: changed.until };
for (const n of counts) {
  const directory = await mkdtemp(path.join(output, n + '-'));
  const source = await scenario(directory, n);
  const continuous = await save(directory, 'continuous', { steps: [step('down'), held, release, changed] });
  const handoff = await save(directory, 'handoff', { steps: [held, release, changed, released] });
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
      const wait = await save(directory, 'held', { steps: [held, { steps: 3, until: { ...released.until, not: true } }] });
      const idle = run(runtime, 'step', recorded, '--dry-run', '--frame-id', baseline.pressId, '--expect-head', '2',
        '--input-handoff', 'script', '--input', wait);
      assert.deepEqual([idle.from, idle.previousHead, idle.replacedSteps, idle.swapCreated], [1, 2, 0, false]);
      for (const key of ['committedThrough', 'acceptedThrough', 'captureId', 'recoveryEvidence']) assert(!Object.hasOwn(idle, key));
      await assert.rejects(stat(recorded + '.swp'), { code: 'ENOENT' });
      assert.deepEqual(await inspect(recorded, 'original', n), baseline);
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
  const source = await scenario(directory, 257);
  const input = await save(directory, 'input', { steps: [{ steps: 1 }, step('down')] });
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

const sameStep = (...phases) => ({
  ...step(phases[0]), pointers: phases.map(pointer), input: phases.flatMap(phase => phase === 'move' ? [] : step(phase).input),
});

// Same simulation time and same score do not identify a frame. Check the owner,
// the full parent path, and the independently stored KV for each selected head.
async function inspectGame(file, child) {
  const { archive, close } = await readPlaytestArchive(file, { stateOnly: true });
  try {
    assert.equal(archive.schemaVersion, 9);
    assert.equal(archive.header.contract.version, 2);
    assert.deepEqual(archive.header.contract.historyRequirement, { commits: 3 });
    assert.equal(archive.paths().length, child ? 2 : 1);
    for (const branch of archive.paths()) assert.equal(branch.through, branch.id === 'original' ? 3 : 2);
    const read = (timeline, step, owner, score, count) => {
      const { frame, frameId, ownerPath } = archive.frameTarget(timeline, step);
      assert(frameId);
      assert.equal(ownerPath, owner);
      assert.deepEqual([frame.kind, frame.inputTimeMs, frame.simulationStep], ['input-only', 0, 0]);
      assert.deepEqual([frame.store.score, frame.storage.score, frame.store.count], [score, score, count]);
      assert.deepEqual(frame.pointers, step === 1 ? [pointer('down')] : []);
      assert.deepEqual(frame.held, step === 1 ? ['hold'] : []);
      assert.deepEqual(frame.effects.map(effect => effect.value), (step === 1 ? ['down'] : step === 2 ? ['up'] : ['down', 'up']).map(pointer));
      return frameId;
    };
    const pressId = read('original', 1, 'original', 0, 0);
    const releaseId = read('original', 2, 'original', 127, 1);
    const frameId = read('original', 3, 'original', 1, 2);
    const press = archive.frameStoreHistory('original', 1).commits;
    assert.equal(press.length, 130);
    assert.equal(press.at(-1).reason, 'replace');
    assert.deepEqual(press.at(-1).store, press.at(-2).store);
    assert.deepEqual(archive.frameStoreHistory('original', 3).commits.map(c => c.store.v), [1, 2, 3, 4, 4]);
    const original = { pressId, releaseId, frameId, digest: await archive.timelineDigest('original', 3) };
    assert.equal(new Set([pressId, releaseId, frameId]).size, 3);
    if (!child) return { original };
    assert.equal(read(child, 1, 'original', 0, 0), pressId);
    const childId = read(child, 2, child, 127, 1);
    assert(![pressId, releaseId, frameId].includes(childId));
    assert.throws(() => archive.frameTarget(child, undefined, releaseId), { code: 'frame_unavailable' });
    assert.throws(() => archive.frameTarget('original', undefined, childId), { code: 'frame_unavailable' });
    assert.deepEqual(archive.frameStoreHistory(child, 2).commits.map(c => c.reason), ['release']);
    return { original, [child]: { frameId: childId, digest: await archive.timelineDigest(child, 2) } };
  } finally { close(); }
}

async function verifyGame(runtime, file, child, heads) {
  const before = await digest(file);
  for (const restore of [false, true]) {
    for (const timeline of ['original', child]) {
      const receipt = run(runtime, 'verify', file, '--timeline', timeline, '--frame-id', heads[timeline].frameId,
        ...(restore ? ['--restore-from', '1'] : []));
      assert.equal(receipt.through, timeline === 'original' ? 3 : 2);
      assert.equal(receipt.frameId, heads[timeline].frameId);
      assert.equal(receipt.sourceTimelineSha256, heads[timeline].digest);
      if (restore) assert.equal(receipt.checkpoint?.matched, true);
    }
  }
  assert.equal(await digest(file), before);
}

if (counts.includes(129)) {
  const directory = await mkdtemp(path.join(output, 'handoff-'));
  const equal = await save(directory, 'equal', { steps: [step('down'), step('up')] });
  const continuous = await save(directory, 'continuous', { steps: [step('down'), held, step('up'), sameStep('down', 'up')] });
  const handoff = await save(directory, 'handoff', { steps: [held, step('up'), released] });
  const old = await scenario(directory, 129, { replaceEqual: true });
  for (const runtime of runtimes) {
    const file = path.join(directory, runtime + '-equal-v1.godotrecord');
    run(runtime, 'record', old, '--site', site, '--input', equal, '--out', file);
    await inspect(file, 'original', 129);
  }
  const source = await scenario(directory, 129, { version: 2, replaceEqual: true });
  for (const runtime of runtimes) {
    const reader = runtimes.find(other => other !== runtime) ?? runtime;
    const recorded = path.join(directory, runtime + '.godotrecord');
    const capture = run(runtime, 'record', source, '--site', site, '--input', continuous, '--out', recorded);
    assert.equal(capture.committedThrough, 3);
    const { original } = await inspectGame(recorded);
    assert.equal(capture.frameId, original.frameId);
    assert.equal(capture.sourceTimelineSha256, original.digest);
    const before = await digest(recorded);
    for (const child of ['checkpoint', 'prefix']) {
      const file = path.join(directory, runtime + '-' + child + '.godotrecord');
      const direct = child === 'checkpoint';
      const branch = run(reader, 'branch', recorded, '--step', '1', '--name', child,
        '--input-handoff', 'script', '--input', handoff, '--out', file, ...(direct ? [] : ['--replay-prefix']));
      assert.equal(branch.restoredFrom, direct ? 1 : undefined);
      assert.equal(branch.committedThrough, 2);
      const heads = await inspectGame(file, child);
      assert.deepEqual(heads.original, original);
      assert.equal(heads[child].digest, branch.timelineSha256);
      await verifyGame(runtime, file, child, heads);
      if (values.opfs || backend !== 'native') {
        const { exchangeStoreGame } = await import('./playtest-store-exchange.mjs');
        const sourceDigest = await digest(file);
        const exported = await exchangeStoreGame(file, child, heads);
        assert.equal(await digest(file), sourceDigest);
        assert.deepEqual(await inspectGame(exported, child), heads);
        await verifyGame(reader, exported, child, heads);
      }
      assert.equal(await digest(recorded), before);
      console.log(`${runtime} -> ${reader} -> ${runtime}, ${child}, v2 Store and KV 1 -> 127 -> 1 -> 127, ${file}`);
    }
  }
}

// The unrestricted run also checks the short-history, timing and capacity boundaries.
// A release is itself a commit, so the 8,192-write case must release in another frame.
if (!values.commits) {
  const cases = [
    ...[0, 1, 3, 4].map(n => ({ n, score: Math.max(-1, n - 3), steps: [sameStep('down', 'up')] })),
    ...[129, 257, 1024, 1025, 8192].map(n => ({ n, score: n - 3, steps: [step('down'), step('up')] })),
    ...[[999, 1], [1000, 0], [1000, 1], [1000, 3], [1000, 4]].map(([deltaMs, extra]) => ({
      n: 129, extra, score: 126 + extra,
      steps: [step('down'), { steps: 1, deltaMs, pointers: [pointer('move')] }, step('up')],
    })),
    { n: 8193, steps: [{ steps: 1 }, step('down')] },
  ];
  for (const { n, steps, extra, score } of cases) {
    const directory = await mkdtemp(path.join(output, 'v2-' + n + '-'));
    const source = await scenario(directory, n, { version: 2, extra });
    const input = await save(directory, 'steps', { steps });
    for (const runtime of runtimes) {
      const file = path.join(directory, runtime + '.godotrecord');
      const capture = execute(runtime, n === 8193 ? 1 : 0, 'record', source, '--site', site, '--input', input, '--out', file);
      const { archive, close } = await readPlaytestArchive(file, { stateOnly: true });
      try {
        const { through } = archive.paths().find(p => p.id === 'original');
        assert.equal(through, capture.committedThrough);
        const { frame, frameId } = archive.frameTarget('original', through);
        assert.equal(frameId, capture.frameId);
        if (n === 8193) {
          assert.deepEqual([capture.reason, through, capture.firstMissing], ['frame-capacity', 1, 2]);
          assert.equal(frame.store.v, 0);
        } else {
          assert.equal(through, steps.length);
          assert.deepEqual([frame.store.score, frame.storage.score, frame.store.count], [score, score, 1]);
          assert.equal(archive.frameStoreHistory('original', 1).commits.length, n + Number(steps.length === 1));
          if (extra !== undefined) {
            assert.equal(frame.simulationTimeMs, steps[1].deltaMs);
            assert.equal(archive.frameStoreHistory('original', 2).commits.length, extra);
          }
        }
      } finally { close(); }
      if (steps.length > 1 && n !== 8193) {
        const verify = run(runtime, 'verify', file, '--frame-id', capture.frameId, '--restore-from', String(steps.length - 1));
        assert.equal(verify.checkpoint?.matched, true);
        assert.equal(verify.frameId, capture.frameId);
      }
      console.log(`${runtime} v2, ${n} writes, ${score === undefined ? 'overflow' : 'score ' + score}, ${file}`);
    }
  }
}
