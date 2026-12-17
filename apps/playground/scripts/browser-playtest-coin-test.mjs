// Like browser-playtest-store-handoff-test, use the public CLI and reopen SQLite.
// Keep both children in one archive so checking either path also exercises ownership.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';
import { runStoreCase } from './playtest-acceptance.mjs';
import { coinProject } from './fixtures/coin-v7/project.mjs';

const { values } = parseArgs({ options: {
  site: { type: 'string' }, out: { type: 'string' }, godot: { type: 'string' }, backend: { type: 'string' },
} });
const backend = values.backend ?? (values.godot ? 'both' : 'web');
assert(['web', 'native', 'both'].includes(backend) && (backend === 'web' || values.godot),
  'Use --backend web, or --backend native|both with --godot EXECUTABLE');
const runtimes = backend === 'both' ? ['web', 'native'] : [backend];
const site = path.resolve(values.site ?? defaultTestDirectory());
const output = path.resolve(values.out ?? '.artifacts/playtest-coin');
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
await mkdir(output, { recursive: true });

function command(...args) {
  const result = JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 150_000 }));
  assert.equal(result.ok, true);
  return result;
}

function run(runtime, ...args) {
  const result = command(...args, ...(runtime === 'native' ? ['--godot', values.godot] : []));
  assert.equal(result.execution?.backend === 'native', runtime === 'native');
  return result;
}

const toss = pressed => ({ steps: 1, input: [{ action: 'toss', pressed }] });
const suffix = [toss(false), { steps: 1 }];

for (const retain of [false, true]) {
  const cut = retain ? 61 : 1;
  const end = cut + 2;
  const directory = await mkdtemp(path.join(output, retain ? 'retain-' : 'short-'));
  async function save(name, data) {
    const file = path.join(directory, name + '.json');
    await writeFile(file, JSON.stringify(data));
    return file;
  }
  const project = await save('project', await coinProject(site, { retain }));
  const input = await save('input', { steps: [toss(true), ...(retain ? [{ steps: 60 }] : []), ...suffix] });
  const handoff = await save('handoff', { steps: suffix });
  for (const runtime of runtimes) {
    const reader = runtimes.find(other => other !== runtime) ?? runtime;
    const file = name => path.join(directory, runtime + '-' + name + '.godotrecord');
    let current = file('original');
    const capture = run(runtime, 'record', project, '--site', site, '--input', input, '--out', current);
    assert.equal(capture.committedThrough, end);
    if (runtime === 'web' && retain) await checkKeyboard(current, directory, cut, capture.sourceTimelineSha256);
    const digests = { original: capture.sourceTimelineSha256 };
    for (const child of ['checkpoint', 'prefix']) {
      const branch = run(reader, 'branch', current, '--timeline', 'original', '--step', String(cut), '--name', child,
        '--input-handoff', 'script', '--input', handoff, '--out', file(child), ...(child === 'prefix' ? ['--replay-prefix'] : []));
      assert.equal(branch.restoredFrom, child === 'checkpoint' ? cut : undefined);
      assert.equal(branch.committedThrough, end);
      digests[child] = branch.timelineSha256;
      current = file(child);
    }
    // Attach notes before reopening so identical step numbers cannot mask ownership mistakes.
    for (const timeline of Object.keys(digests)) {
      command('feedback', 'add', current, '--timeline', timeline, '--step', String(end), '--text', 'coin-' + timeline);
    }
    const { archive, close } = await readPlaytestArchive(current, { stateOnly: true });
    try {
      const { contract, storeHistoryDurationMs, buildKey, artifactId, releaseId } = archive.header;
      assert.deepEqual([archive.schemaVersion, contract.version, contract.stateVersion, storeHistoryDurationMs], [9, 2, 'coin-v7', 1000]);
      assert.deepEqual(contract.historyRequirement, retain ? { commits: 3, retain: true } : { commits: 3 });
      assert.deepEqual([buildKey, artifactId, releaseId], [capture.buildKey, capture.artifactId, capture.releaseId]);
      assert.deepEqual(archive.frameTarget('original', 1).frame.input, toss(true).input);
      assert.equal(archive.frameStoreHistory('original', 1).commits.length, 129);
      const parked = archive.frameTarget('original', cut);
      assert.deepEqual(parked.frame.held, ['toss']);
      assert.deepEqual(parked.frame.checkpoint.timers, [['bonus', end]]);
      assert.equal(parked.frame.checkpoint.rng, 4596240);
      assert.equal(parked.frame.storage.score, 0);
      const history = JSON.parse(archive.checkpointStoreHistory('original', cut, parked.frameId));
      if (retain) assert.deepEqual(history.frames.map(frame => frame.state.count), [126, 127, 128, 129]);
      const ids = new Set();
      for (const [timeline, digest] of Object.entries(digests)) {
        assert.equal(archive.frameTarget(timeline, cut).frameId, parked.frameId);
        const release = archive.frameTarget(timeline, cut + 1);
        assert.equal(release.ownerPath, timeline);
        assert.deepEqual(release.frame.input, toss(false).input);
        assert.deepEqual(release.frame.held, []);
        const { frame, frameId, ownerPath } = archive.frameTarget(timeline, end);
        assert.equal(ownerPath, timeline);
        if (timeline === 'original') assert.equal(frameId, capture.frameId);
        ids.add(frameId);
        const notes = archive.feedbackAt(timeline, end, null, frameId).items;
        assert.deepEqual(notes.map(note => [note.frameId, note.text]), [[frameId, 'coin-' + timeline]]);
        assert.deepEqual(frame.input, []);
        assert.deepEqual(frame.store, { count: 129, score: 126 });
        assert.deepEqual(frame.storage, { score: 126 });
        assert.deepEqual(frame.effects, [
          { kind: 'timer', name: 'bonus', value: end }, { kind: 'random', name: 'award', value: 1150042706 },
        ]);
        assert.deepEqual(frame.checkpoint.timers, []);
        assert.equal(frame.checkpoint.rng, 1150042706);
        assert.equal(await archive.timelineDigest(timeline, end), digest);
        const verified = run(runtime, 'verify', current, '--timeline', timeline, '--frame-id', frameId, '--restore-from', String(cut));
        assert.equal(verified.checkpoint?.matched, true);
        assert.equal(verified.frameId, frameId);
        assert.equal(verified.sourceTimelineSha256, digest);
        assert.deepEqual([verified.source.buildKey, verified.source.artifactId, verified.source.releaseId], [buildKey, artifactId, releaseId]);
      }
      assert.equal(ids.size, 3);
    } finally { close(); }
    console.log(`${runtime} -> ${reader} -> ${runtime}, coin-v7 step ${cut}, score 126 on all three paths, ${current}`);
  }
}

// Unlike script handoff, a person has not pressed Z when arriving at the parked frame.
async function checkKeyboard(file, out, step, digest) {
  await runStoreCase({ site, out, name: 'coin-keyboard' }, async ({ start, open, page, canvas, call, panel, download, report }) => {
    await start();
    const address = await open(file);
    const begin = async () => {
      await page.evaluate(input => {
        const controller = new AbortController();
        const pending = globalThis.coinTakeover = { controller };
        pending.reply = globalThis.godotPlayground.continue_playtest_from_frame(input, controller.signal)
          .then(reply => pending.result = reply);
      }, { ...address, step, mode: 'fork', retentionSeconds: 0 });
      const ready = await page.waitForFunction(() => globalThis.coinTakeover.result ||
        !document.getElementById('playtest-dialog').open && !!globalThis.godotPlayground.get_playtest_archive().result?.capture?.runId);
      assert.equal(await ready.jsonValue(), true);
    };
    await begin();
    const cancelled = await page.evaluate(() => {
      globalThis.coinTakeover.controller.abort();
      return globalThis.coinTakeover.reply;
    });
    assert.equal(cancelled.error.code, 'cancelled');
    assert.deepEqual((await call('get_playtest_archive')).paths.map(path => path.id), ['original']);

    await begin();
    await canvas.focus();
    await page.keyboard.press('KeyZ');
    const reply = await (await page.waitForFunction(() => globalThis.coinTakeover.result)).jsonValue();
    assert(reply.ok, JSON.stringify(reply));
    const { timeline } = reply.result;
    assert.notEqual(timeline, 'original');
    const { archiveId, capture } = await call('get_playtest_archive');
    const identity = { archiveId, ...capture };
    const deadline = Date.now() + 90_000;
    while ((await call('get_playtest_capture_state', identity)).committedThrough < step + 64) {
      assert(Date.now() < deadline, 'Timed out waiting for the keyboard branch to commit the bonus');
      await delay(100);
    }
    const finished = await call('finish_playtest_capture', identity);
    assert.equal(finished.timeline, timeline);
    const { committedThrough } = finished.recording;
    assert(committedThrough >= step + 64);
    await panel();
    const outputFile = path.join(out, 'keyboard.godotrecord');
    await download(outputFile);
    const { archive, close } = await readPlaytestArchive(outputFile, { stateOnly: true });
    try {
      assert.equal(await archive.timelineDigest('original', step + 2), digest);
      const paths = archive.paths();
      assert.equal(paths.length, 2);
      assert.equal(paths.find(path => path.id === timeline)?.through, committedThrough);
      // Live capture can keep advancing between the bonus and the stop receipt.
      const rows = [];
      for (let first = step + 1; first <= committedThrough; first += 128)
        rows.push(...archive.frames(timeline, first, Math.min(first + 127, committedThrough)));
      assert.deepEqual(rows.flatMap(row => row.input), [
        { action: 'toss', pressed: false, cause: 'takeover' }, ...toss(true).input, ...toss(false).input,
      ]);
      const last = rows.at(-1);
      assert.deepEqual(last.store, { count: 258, score: 255 });
      assert.equal(last.storage.score, 255);
      assert.deepEqual(last.held, []);
      assert.deepEqual(last.checkpoint.timers, []);
      report.handoff = { timeline, step, committedThrough, score: last.storage.score };
    } finally { close(); }
  });
}
