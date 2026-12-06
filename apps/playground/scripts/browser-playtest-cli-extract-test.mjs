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
const frameIdAt = (filename, step, ...flags) => {
  const { frameId } = check('frame', 'evidence', filename, '--step', String(step), ...flags);
  assert.equal(typeof frameId, 'string');
  return frameId;
};
const input = path.join(directory, 'input.json');
const replacement = path.join(directory, 'replacement.json');
const original = path.join(directory, 'original.godotrecord');
const main = path.join(directory, 'branched.godotrecord');
const swap = main + '.swp';
const baseline = path.join(directory, 'baseline.json');
const json = path.join(directory, 'trial.json');
const html = path.join(directory, 'trial.html');
const executable = path.join(directory, 'trial.godotrecord');
const stale = path.join(directory, 'stale.json');
const invalid = path.join(directory, 'invalid.json');

const steps = [true, false].map(pressed => ({ steps: 1, input: [{ action: 'increment', pressed }] }));
await writeFile(input, JSON.stringify({ steps }));
await writeFile(replacement, JSON.stringify({ steps: [...steps, ...steps] }));
assert.equal(check('record', path.join(site, 'playtest/native-template.json'), '--site', site, '--input', input, '--out', original,
  '--store-delta').committedThrough, 2);
assert.equal(check('branch', original, '--step', '2', '--name', 'candidate', '--input', input, '--out', main).committedThrough, 4);
const retiredId = frameIdAt(main, 4, '--timeline', 'candidate');
reject('E_PLAYTEST_SWAP_MISSING', 'extract', main, '--dry-run', '--from', '0', '--to', '0', '--out', invalid);
assert.equal(check('step', main, '--dry-run', '--timeline', 'candidate', '--expect-head', '4', '--from', '2',
  '--input', replacement).committedThrough, 6);

const mainHash = await hash(main);
const swapHash = await hash(swap);
const trial = ['--timeline', 'candidate', '--dry-run'];
const firstPage = check('frame', 'list', main, ...trial, '--from', '2', '--limit', '3');
assert.equal(firstPage.effectivePath, swap);
assert.equal(firstPage.nextStep, 5);
const secondPage = check('frame', 'list', main, ...trial, '--from', String(firstPage.nextStep), '--to', String(firstPage.toStep));
assert.equal(secondPage.nextStep, null);
const listed = [...firstPage.items, ...secondPage.items];
assert.deepEqual(listed.map(row => [row.step, row.ownerPath]), [
  [2, 'original'], [3, 'candidate'], [4, 'candidate'], [5, 'candidate'], [6, 'candidate'],
]);
const { frameId: startId } = listed[0];
const { frameId: endId } = listed.at(-1);
assert.equal(startId, frameIdAt(original, 2));
assert.equal(endId, frameIdAt(main, 6, ...trial));
assert.notEqual(retiredId, listed[2].frameId);
reject('frame_unavailable', 'frame', 'list', main, ...trial, '--from-frame-id', retiredId);
assert.deepEqual(check('frames', main, 'candidate', '2', '3').map(row => row.step), [2, 3]);
const expectedCoordinates = { fromStep: 2, toStep: 6, fromFrameId: startId, toFrameId: endId };
const coordinates = ({ fromStep, toStep, fromFrameId, toFrameId }) => ({ fromStep, toStep, fromFrameId, toFrameId });
const range = [...trial, '--from-frame-id', startId, '--to-frame-id', endId];
const initialId = frameIdAt(main, 0);
const opening = check('extract', main, '--from-frame-id', initialId, '--to', '0', '--out', baseline);
assert.equal(opening.positions, 1);
assert.deepEqual(coordinates(opening), { fromStep: 0, toStep: 0, fromFrameId: initialId, toFrameId: initialId });
const initial = JSON.parse(await readFile(baseline, 'utf8'));
assert.equal(initial.baseline.store.count, 0);
assert.deepEqual(initial.frames, []);
const exported = check('extract', main, ...range, '--out', json);
assert.equal(exported.dryRun, true);
assert.equal(exported.stale, false);
assert.equal(exported.schemaVersion, 2);
assert.equal(exported.effectivePath, swap);
assert.equal(exported.positions, 5);
assert.deepEqual(coordinates(exported), expectedCoordinates);
const clip = JSON.parse(await readFile(json, 'utf8'));
assert.equal(clip.feedback, undefined);
assert.deepEqual(clip.frames.map(frame => [frame.step, frame.ownerPath]), [[2, 'original'], ...[3, 4, 5, 6].map(step => [step, 'candidate'])]);
for (const frame of clip.frames) {
  const query = check('frame', 'query', main, '--timeline', 'candidate', '--dry-run', '--step', String(frame.step));
  assert.deepEqual(frame.store, query.value);
}
const offlineExport = check('extract', main, ...trial, '--from', '2', '--from-frame-id', startId, '--to', '6', '--out', html);
assert.equal(offlineExport.positions, 5);
assert.deepEqual(coordinates(offlineExport), expectedCoordinates);
const browser = await launchBrowser({ headless: true, args: ['--no-sandbox'] });
let offline;
try {
  offline = await verifyReplayHtml(browser, html, { file: process.argv.includes('--file'), expected: {
    clip, anchor: 2, path: 'candidate', stores: { first: clip.frames[0].store, last: clip.frames.at(-1).store },
  } });
} finally { await browser.close(); }

const cut = check('extract', main, ...range, '--out', executable);
assert.deepEqual(coordinates(cut), expectedCoordinates);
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
const boundary = check('verify', executable, '--frame-id', startId);
assert.equal(boundary.frameId, startId);
assert.equal(boundary.original.event.command, 'restore-checkpoint');
assert.equal(boundary.through, 2);
const end = check('frame', 'evidence', executable, '--frame-id', endId);
assert.equal(end.step, 6);
assert.equal(end.sourceOwnerPath, 'candidate');
const clipListing = check('frame', 'list', executable, '--from-frame-id', startId, '--to-frame-id', endId);
assert.deepEqual(clipListing.items, listed.map(row => ({ ...row, ownerPath: 'original', sourceOwnerPath: row.ownerPath })));
reject('E_PLAYTEST', 'frame', 'query', executable, '--step', '1');
reject('clip_read_only', 'step', executable, '--dry-run', '--input', input);
await assert.rejects(stat(executable + '.swp'), { code: 'ENOENT' });

const reexport = path.join(directory, 'reexported.json');
assert.deepEqual(coordinates(check('extract', executable, '--from-frame-id', startId, '--to-frame-id', endId,
  '--out', reexport)), expectedCoordinates);
assert.deepEqual(JSON.parse(await readFile(reexport, 'utf8')).frames, clip.frames);
reject('frame_unavailable', 'extract', executable, '--from-frame-id', initialId, '--to-frame-id', endId, '--out', invalid);
reject('E_PLAYTEST', 'extract', main, ...trial, '--from-frame-id', endId, '--to-frame-id', startId, '--out', invalid);
reject('frame_unavailable', 'extract', main, ...range, '--from', '3', '--out', invalid);
reject('frame_unavailable', 'extract', main, ...trial, '--from', '2', '--to', '5', '--to-frame-id', endId, '--out', invalid);
await assert.rejects(stat(invalid), { code: 'ENOENT' });
const invalidHtml = path.join(directory, 'wrong-path.html');
reject('frame_unavailable', 'extract', main, '--from-frame-id', startId, '--to-frame-id', retiredId, '--out', invalidHtml);
await assert.rejects(stat(invalidHtml), { code: 'ENOENT' });
const invalidClip = path.join(directory, 'retired.godotrecord');
reject('frame_unavailable', 'extract', main, ...trial, '--from-frame-id', startId, '--to-frame-id', retiredId, '--out', invalidClip);
await assert.rejects(stat(invalidClip), { code: 'ENOENT' });

const legacy = path.join(directory, 'legacy.godotrecord');
const legacyJson = path.join(directory, 'legacy.json');
await copyFile(original, legacy);
const legacyDB = new DatabaseSync(legacy);
try { legacyDB.exec('DROP TABLE frame_ids'); }
finally { legacyDB.close(); }
const legacyExport = check('extract', legacy, '--from', '1', '--to', '2', '--out', legacyJson);
assert.equal(legacyExport.fromStep, 1);
assert.equal(legacyExport.toStep, 2);
assert.equal('fromFrameId' in legacyExport, false);
assert.equal('toFrameId' in legacyExport, false);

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
assert.equal(check('extract', main, ...trial, '--from-frame-id', endId, '--to-frame-id', endId, '--out', stale).stale, true);
assert.deepEqual(JSON.parse(await readFile(stale, 'utf8')).frames, clip.frames.slice(-1));
assert.equal(await hash(main), changedMainHash);
assert.equal(await hash(swap), swapHash);

const result = { exported, offline, executable: cut, boundaryVerified: true, boundaryFrameId: boundary.frameId,
  frameList: { firstPage, secondPage, clipListing, usedForExtraction: true },
  frameTargets: { ...expectedCoordinates, initialId, retiredId, wrongTimelineRejected: true, retiredIdRejected: true,
    mismatchedStepRejected: true, reexportedById: true, legacyNumericRange: true },
  rejectedDivergenceAt: failed.diagnostics.original.event.step,
  firstStore: clip.frames[0].store, lastStore: clip.frames.at(-1).store,
  owners: clip.frames.map(frame => ({ step: frame.step, path: frame.ownerPath })), sourceBytesUnchanged: true,
  existingOutputUnchanged: true, staleSidecarExported: true };
await writeFile(path.join(directory, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
