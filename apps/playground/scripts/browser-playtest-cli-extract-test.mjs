import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { verifyReplayHtml } from './browser-playtest-replay-test.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const directory = path.resolve(option('--out', '.artifacts/playtest-cli-extract'));
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
await mkdir(directory, { recursive: true });
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 120_000 });
const check = (...args) => {
  const result = run(...args);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return JSON.parse(result.stdout);
};
const reject = (code, ...args) => {
  const result = run(...args);
  assert.equal(result.status, 1, result.error?.message ?? result.stdout);
  const error = JSON.parse(result.stderr);
  assert.equal(error.code, code);
  return error;
};
const hash = async filename => createHash('sha256').update(await readFile(filename)).digest('hex');
const input = path.join(directory, 'input.json');
const original = path.join(directory, 'original.godotrecord');
const main = path.join(directory, 'branched.godotrecord');
const swap = main + '.swp';
const baseline = path.join(directory, 'baseline.json');
const json = path.join(directory, 'trial.json');
const html = path.join(directory, 'trial.html');
const executable = path.join(directory, 'trial.godotrecord');
const stale = path.join(directory, 'stale.json');
const invalid = path.join(directory, 'invalid.json');

await writeFile(input, JSON.stringify({
  steps: [true, false].map(pressed => ({ steps: 1, input: [{ action: 'increment', pressed }] })),
}));
assert.equal(check('record', path.join(site, 'playtest/native-template.json'), '--site', site, '--input', input, '--out', original,
  '--store-delta').committedThrough, 2);
assert.equal(check('branch', original, '--step', '2', '--name', 'candidate', '--input', input, '--out', main).committedThrough, 4);
reject('E_PLAYTEST_SWAP_MISSING', 'extract', main, '--dry-run', '--from', '0', '--to', '0', '--out', invalid);
assert.equal(check('step', main, '--dry-run', '--timeline', 'candidate', '--expect-head', '4', '--input', input).committedThrough, 6);

const mainHash = await hash(main);
const swapHash = await hash(swap);
const range = ['--timeline', 'candidate', '--from', '2', '--to', '6', '--dry-run'];
assert.equal(check('extract', main, '--from', '0', '--to', '0', '--out', baseline).positions, 1);
const initial = JSON.parse(await readFile(baseline, 'utf8'));
assert.equal(initial.baseline.store.count, 0);
assert.deepEqual(initial.frames, []);
const exported = check('extract', main, ...range, '--out', json);
assert.equal(exported.dryRun, true);
assert.equal(exported.stale, false);
assert.equal(exported.schemaVersion, 2);
assert.equal(exported.effectivePath, swap);
assert.equal(exported.positions, 5);
const clip = JSON.parse(await readFile(json, 'utf8'));
assert.equal(clip.feedback, undefined);
assert.deepEqual(clip.frames.map(frame => [frame.step, frame.ownerPath]), [[2, 'original'], ...[3, 4, 5, 6].map(step => [step, 'candidate'])]);
for (const frame of clip.frames) {
  const query = check('frame', 'query', main, '--timeline', 'candidate', '--dry-run', '--step', String(frame.step));
  assert.deepEqual(frame.store, query.value);
}
assert.equal(check('extract', main, ...range, '--out', html).positions, 5);
const browser = await launchBrowser({ headless: true, args: ['--no-sandbox'] });
let offline;
try {
  offline = await verifyReplayHtml(browser, html, { file: process.argv.includes('--file'), expected: {
    clip, anchor: 2, path: 'candidate', stores: { first: clip.frames[0].store, last: clip.frames.at(-1).store },
  } });
} finally { await browser.close(); }

const cut = check('extract', main, ...range, '--out', executable);
assert.equal(cut.schemaVersion, 3);
assert.equal(cut.restoredFrom, 2);
assert.equal(cut.verifiedThrough, 6);
assert.deepEqual(cut.clip.owners, [{ path: 'original', first: 2, last: 2 }, { path: 'candidate', first: 3, last: 6 }]);
const replay = check('verify', executable);
assert.equal(replay.original.restoredFrom, 2);
assert.equal(replay.through, 6);
assert.equal(replay.source.digestFrom, 2);
assert.equal(replay.sourceTimelineSha256, cut.timelineSha256);
assert.deepEqual(replay.original.event.frame.store, clip.frames.at(-1).store);
const start = check('frame', 'evidence', main, '--timeline', 'candidate', '--dry-run', '--step', '2');
assert.equal(typeof start.frameId, 'string');
const boundary = check('verify', executable, '--frame-id', start.frameId);
assert.equal(boundary.frameId, start.frameId);
assert.equal(boundary.original.event.command, 'restore-checkpoint');
assert.equal(boundary.through, 2);
assert.equal(check('frame', 'evidence', executable, '--step', '6').sourceOwnerPath, 'candidate');
reject('E_PLAYTEST', 'frame', 'query', executable, '--step', '1');
reject('clip_read_only', 'step', executable, '--dry-run', '--input', input);
await assert.rejects(stat(executable + '.swp'), { code: 'ENOENT' });

const divergent = path.join(directory, 'divergent.godotrecord');
const unpublished = path.join(directory, 'unpublished.godotrecord');
await copyFile(executable, divergent);
const damage = new DatabaseSync(divergent);
try { damage.prepare("UPDATE frames SET store_kind='full',store_json=? WHERE step=6").run('{"count":99}'); }
finally { damage.close(); }
const failed = reject('E_PLAYTEST_CLIP_VERIFICATION', 'extract', divergent, '--from', '2', '--to', '6', '--out', unpublished);
assert.equal(failed.diagnostics.original.event.step, 6);
assert.equal(failed.diagnostics.original.event.reason, 'diverged');
assert.equal(failed.diagnostics.source.digestThrough, 5);
await assert.rejects(stat(unpublished), { code: 'ENOENT' });

const jsonHash = await hash(json);
reject('EEXIST', 'extract', main, ...range, '--out', json);
assert.equal(await hash(json), jsonHash);
reject('E_PLAYTEST', 'extract', main, '--timeline', 'candidate', '--dry-run', '--from', '2', '--to', '7', '--out', invalid);
await assert.rejects(stat(invalid), { code: 'ENOENT' });
assert.equal(await hash(main), mainHash);
assert.equal(await hash(swap), swapHash);

const editor = new DatabaseSync(main);
try {
  editor.prepare("INSERT INTO observations(path,step,kind,json) VALUES ('original',2,'feedback',?)")
    .run('{"text":"External edit after export"}');
} finally { editor.close(); }
const changedMainHash = await hash(main);
assert.equal(check('extract', main, '--timeline', 'candidate', '--dry-run', '--from', '6', '--to', '6', '--out', stale).stale, true);
assert.deepEqual(JSON.parse(await readFile(stale, 'utf8')).frames, clip.frames.slice(-1));
assert.equal(await hash(main), changedMainHash);
assert.equal(await hash(swap), swapHash);

const result = { exported, offline, executable: cut, boundaryVerified: true, boundaryFrameId: boundary.frameId,
  rejectedDivergenceAt: failed.diagnostics.original.event.step,
  firstStore: clip.frames[0].store, lastStore: clip.frames.at(-1).store,
  owners: clip.frames.map(frame => ({ step: frame.step, path: frame.ownerPath })), sourceBytesUnchanged: true,
  existingOutputUnchanged: true, staleSidecarExported: true };
await writeFile(path.join(directory, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
