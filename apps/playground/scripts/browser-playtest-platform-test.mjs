import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { checkPhysicsResume } from './playtest-physics-seek.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const directory = path.resolve(option('--out', '.artifacts/playtest-platform'));
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
  encoding: 'utf8', timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
});
function check(...args) {
  const result = run(...args);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return JSON.parse(result.stdout);
}

await mkdir(directory, { recursive: true });
const input = path.join(directory, 'input.json');
const original = path.join(directory, 'platform.godotrecord');
const jump = pressed => ({ steps: 1, input: [{ action: 'jump', pressed }] });
const last = 110;
const turnAt = 81;
const leaveAt = 92;
await writeFile(input, JSON.stringify({ steps: [
  jump(true), { steps: leaveAt - 3 }, jump(false), jump(true), jump(false), { steps: last - leaveAt - 1 },
] }));
const recording = check('record', path.join(site, 'playtest/platform-template.json'), '--site', site,
  '--input', input, '--out', original, '--store-delta');
assert.equal(recording.schemaVersion, 7);
assert.equal(recording.committedThrough, last);
const { archive, close } = await readPlaytestArchive(original, { stateOnly: true });
let frames;
try { frames = archive.frames('original', 1, last); }
finally { close(); }
assert.equal(frames.length, last);
for (const frame of frames) assert.deepEqual(frame.store, frame.native, 'native writeback at step ' + frame.step);

const at = step => frames[step - 1];
const rider = step => at(step).native.rider;
assert.equal(rider(1).contact, null);
const landed = frames.find(frame => frame.native.rider.contact)?.step;
assert(landed > 1 && landed < 49);
for (let step = landed; step < leaveAt; step++)
  assert.equal(rider(step).contact?.path, 'Platform', 'floor identity at step ' + step);
assert.equal(rider(49).x - rider(48).x, 2);
assert.equal(rider(91).x - rider(90).x, -2);
assert(at(49).native.platform.vx > 119 && at(91).native.platform.vx < -119);
assert(rider(turnAt).contact.vx > 119 && at(turnAt).native.platform.vx < -119);
assert.equal(rider(turnAt + 1).x - rider(turnAt).x, -2);
assert.equal(rider(leaveAt).contact, null);
assert.equal(rider(leaveAt).vx, rider(leaveAt - 1).contact.vx);
assert(rider(leaveAt).vx < -119 && rider(leaveAt).vy < 0);
assert.equal(at(leaveAt).assertions.inheritsVelocity, true);
assert.deepEqual(at(turnAt).checkpoint.heldOrder, ['jump']);

const clips = [];
for (const first of [49, turnAt, leaveAt - 1]) {
  const filename = path.join(directory, 'from-' + first + '.godotrecord');
  const cut = check('extract', original, '--from', String(first), '--to', String(last), '--out', filename);
  assert.equal(cut.schemaVersion, 7);
  assert.equal(cut.restoredFrom, first);
  assert.equal(cut.verifiedThrough, last);
  assert.equal(cut.clip.replayPrefix, undefined);
  const restored = check('verify', filename, '--step', String(first));
  assert.equal(restored.original.event.kind, 'ack');
  assert.equal(restored.original.event.command, 'restore-checkpoint');
  assert.equal(restored.original.restoredFrom, first);
  assert.equal(restored.through, first);
  assert.equal(restored.recoveryEvidence.replayed, null);
  assert.deepEqual(restored.recoveryEvidence.targetReadback, { kind: 'checkpoint', step: first });
  assert.equal(restored.recoveryEvidence.visual.kind, 'rendered');
  assert.equal(restored.recoveryEvidence.takeover, 'ineligible');
  const target = first === turnAt ? turnAt + 1 : leaveAt;
  const resumed = check('verify', filename, '--step', String(target));
  assert.equal(resumed.original.restoredFrom, first);
  assert.equal(resumed.source.digestFrom, first);
  assert.equal(resumed.through, target);
  assert.deepEqual(resumed.recoveryEvidence.replayed, { first: first + 1, last: target });
  assert.deepEqual(resumed.original.event.frame.store, at(target).store);
  assert.deepEqual(resumed.original.event.frame.native, at(target).native);
  clips.push({ first, verifiedThrough: cut.verifiedThrough, timelineSha256: cut.timelineSha256 });
}

const damaged = path.join(directory, 'different-contact.godotrecord');
const unpublished = path.join(directory, 'unpublished.godotrecord');
await copyFile(original, damaged);
const database = new DatabaseSync(damaged);
try {
  const change = database.prepare(`UPDATE frames SET json=json_set(json,'$.native.rider.contact.path',?)
    WHERE path='original' AND step=?`).run('DifferentPlatform', leaveAt - 1);
  assert.equal(change.changes, 1);
} finally { database.close(); }
const failure = run('extract', damaged, '--from', String(leaveAt - 1), '--to', String(last), '--out', unpublished);
assert.equal(failure.status, 1, failure.error?.message ?? failure.stdout);
const extractionError = JSON.parse(failure.stderr);
assert.match(extractionError.error, /checkpoint-failed/);
assert.equal(extractionError.diagnostics.recoveryEvidence.targetReadback, null);
await assert.rejects(stat(unpublished), { code: 'ENOENT' });
console.log('CLI cold restore and rejected contact mismatch', { clips, inheritedVx: rider(leaveAt).vx });

const branchInput = path.join(directory, 'branch-input.json');
await writeFile(branchInput, JSON.stringify({ steps: [jump(true), jump(false), { steps: 6 }] }));
const branchName = 'jump-at-turn';
const branchRange = ['--input', branchInput, '--name', branchName, '--step', String(turnAt)];
const coldArchive = path.join(directory, 'cold-branch.godotrecord');
const replayArchive = path.join(directory, 'replayed-branch.godotrecord');
const cold = check('branch', original, ...branchRange, '--out', coldArchive);
const replayed = check('branch', original, ...branchRange, '--out', replayArchive, '--replay-prefix');
assert.equal(cold.restoredFrom, turnAt);
assert.equal(replayed.restoredFrom, undefined);
assert.equal(cold.sourceTimelineSha256, replayed.sourceTimelineSha256);
assert.equal(cold.committedThrough, turnAt + 8);
assert.equal(replayed.committedThrough, cold.committedThrough);
assert.equal(cold.recoveryEvidence.replayed, null);
assert.deepEqual(cold.recoveryEvidence.targetReadback, { kind: 'checkpoint', step: turnAt });
assert.equal(cold.recoveryEvidence.takeover, 'eligible');
assert.deepEqual(replayed.recoveryEvidence.replayed, { first: 1, last: turnAt });

async function branchEvidence(filename, timeline) {
  const { archive, close } = await readPlaytestArchive(filename, { stateOnly: true });
  try {
    const branch = archive.paths().find(path => path.id === timeline);
    const observations = archive.observations(branch.id);
    const frames = archive.frames(branch.id, branch.cut + 1, branch.through);
    // Independent Workers have different absolute clock readings and commit timestamps.
    return { frames: frames.map(({ clock, storeCommits, ...frame }) => ({ ...frame,
      ...(storeCommits === undefined ? {} : { storeCommits: storeCommits.map(({ timestamp, ...commit }) => commit) }),
    })), observations };
  } finally { close(); }
}
const coldBranch = await branchEvidence(coldArchive, branchName);
const replayBranch = await branchEvidence(replayArchive, branchName);
assert.deepEqual(coldBranch.frames, replayBranch.frames);
assert.equal(coldBranch.observations.find(note => note.kind === 'branch-origin').data.restoredFrom, turnAt);
assert(coldBranch.observations.every(note => note.kind !== 'branch-prefix-verified'));
assert(replayBranch.observations.some(note => note.kind === 'branch-prefix-verified'));
const firstBranch = coldBranch.frames[0];
assert.deepEqual(firstBranch.input, [{ action: 'jump', pressed: false, cause: 'takeover' }, { action: 'jump', pressed: true }]);
assert.deepEqual(firstBranch.held, ['jump']);
assert.equal(firstBranch.native.rider.contact, null);
assert.equal(firstBranch.native.rider.vx, at(turnAt).native.platform.vx);
assert.equal(at(firstBranch.step).native.rider.contact.path, 'Platform');

const advanced = check('step', coldArchive, '--timeline', branchName, '--expect-head', String(cold.committedThrough),
  '--input', branchInput);
const replayAdvanced = check('step', replayArchive, '--timeline', branchName, '--expect-head', String(cold.committedThrough),
  '--input', branchInput, '--replay-prefix');
assert.equal(advanced.restoredFrom, cold.committedThrough);
assert.equal(replayAdvanced.restoredFrom, undefined);
const continued = await branchEvidence(coldArchive, branchName);
assert.deepEqual(continued.frames, (await branchEvidence(replayArchive, branchName)).frames);
assert.equal(continued.observations.find(note => note.kind === 'head-append').data.restoredFrom, cold.committedThrough);
assert.equal(check('verify', coldArchive, '--timeline', branchName).through, advanced.committedThrough);
console.log('CLI branch and HEAD append match complete input replay', { cut: turnAt, through: advanced.committedThrough });

// Exercise an actual rebuild refusal while keeping the complete input history usable.
const template = JSON.parse(await readFile(path.join(site, 'playtest/platform-template.json'), 'utf8'));
const source = '/src/MovingPlatform.ts';
const refusal = 'rebuild: state => this.rebuild(state),';
assert(template.files[source].includes(refusal));
template.files[source] = template.files[source].replace(refusal,
  'rebuild: state => state.platform.vx >= 0 && this.rebuild(state),');
const refusingProject = path.join(directory, 'refusing-project.json');
await writeFile(refusingProject, JSON.stringify(template));
const refusingArchive = path.join(directory, 'refusing.godotrecord');
assert.equal(check('record', refusingProject, '--site', site, '--input', input, '--out', refusingArchive,
  '--store-delta').committedThrough, last);
const refusedThrough = turnAt + 8;
const qualification = run('verify', refusingArchive, '--step', String(refusedThrough), '--restore-from', String(turnAt));
assert.equal(qualification.status, 1, qualification.error?.message ?? qualification.stderr);
const qualificationReport = JSON.parse(qualification.stdout);
assert.equal(qualificationReport.checkpoint.matched, false);
assert.equal(qualificationReport.checkpoint.reason, 'checkpoint-unavailable');
assert.deepEqual(qualificationReport.recoveryEvidence.replayed, { first: 1, last: refusedThrough });
assert.deepEqual(qualificationReport.checkpoint.recoveryEvidence.strategy, { kind: 'checkpoint', from: turnAt });
assert.equal(qualificationReport.checkpoint.recoveryEvidence.targetReadback, null);
assert.equal(qualificationReport.checkpoint.recoveryEvidence.replayed, null);
const fallbackArchive = path.join(directory, 'fallback-branch.godotrecord');
const fallback = check('branch', refusingArchive, ...branchRange, '--out', fallbackArchive);
assert.equal(fallback.restoredFrom, undefined);
assert.deepEqual(fallback.recoveryEvidence.replayed, { first: 1, last: turnAt });
const fallbackBranch = await branchEvidence(fallbackArchive, branchName);
assert.deepEqual(fallbackBranch.frames, replayBranch.frames);
assert(fallbackBranch.observations.some(note => note.kind === 'branch-prefix-verified'));

const editor = createStaticServer(site);
const preview = createStaticServer(site);
const origin = server => 'http://127.0.0.1:' + server.address().port;
const serve = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (request, response) => {
  if (request.url !== '/preview-config.json') return serve(request, response);
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(preview) }));
});
await Promise.all([editor, preview].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
let browser;
let workbench;
try {
  browser = await launchBrowser({ headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  const control = name => page.locator('#playtest-' + name);
  const click = name => control(name).click();
  const open = async () => { if (!(await control('dialog').evaluate(dialog => dialog.open))) await click('toggle'); };
  const status = value => page.waitForFunction(expected => document.querySelector('#playtest-status').textContent.includes(expected),
    value, { timeout: 60_000 }).catch(async error => {
    throw Error(await control('status').textContent() + '\n' + (await page.locator('#logs').textContent()).slice(-3000), { cause: error });
  });
  const waitFrame = (airborne, from) => page.waitForFunction(({ airborne, from }) => globalThis.__playgroundWorkbench.inspect().events
    .find(event => event.kind === 'frame' && event.frame.step >= from && (airborne ? event.frame.assertions.inheritsVelocity
      : event.frame.native.rider?.contact?.path === 'Platform'))?.frame,
  { airborne, from }, { timeout: 60_000 }).then(handle => handle.jsonValue());

  await page.goto(origin(editor));
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await open();
  await click('platform-template');
  await status('模板已打开');
  await click('record');
  await status('正在录制。');
  await page.locator('#preview iframe').contentFrame().locator('canvas').focus();
  await page.keyboard.press('Space');
  const grounded = await waitFrame(false, 35);
  await waitFrame(false, grounded.step + 8);
  await page.keyboard.press('Space');
  const airborne = await waitFrame(true, grounded.step + 8);
  assert(airborne.step > grounded.step);
  assert.deepEqual(airborne.store.rider, airborne.native.rider);
  await open();
  await click('finish');
  await status('录制结束');
  const panelSeek = await checkPhysicsResume(page, grounded.step);
  await open();
  await control('step').fill(String(grounded.step));
  await click('restore');
  await status('已恢复第 ' + grounded.step + ' 步');
  await click('resume');
  await status('已核验第 ' + (grounded.step + 1) + '–');
  const resumed = await control('status').textContent();
  await open();
  await control('step').fill(String(grounded.step));
  await click('restore');
  await status('已恢复第 ' + grounded.step + ' 步');
  await click('takeover');
  await status('分支已就绪');
  await page.locator('#preview iframe').contentFrame().locator('canvas').focus();
  await page.keyboard.press('Space');
  await page.waitForFunction(cut => {
    const events = globalThis.__playgroundWorkbench.inspect().events;
    const start = events.findLastIndex(event => event.kind === 'started-branch' && event.step === cut);
    return start >= 0 && events.slice(start + 1).some(event => event.kind === 'frame' && event.frame.step === cut + 1);
  }, grounded.step);
  await open();
  await click('finish');
  await status('录制结束');
  const download = page.waitForEvent('download');
  await click('export');
  const workbenchFile = path.join(directory, 'workbench-branch.godotrecord');
  await (await download).saveAs(workbenchFile);
  const { archive: exported, close: closeExported } = await readPlaytestArchive(workbenchFile);
  try {
    const branch = exported.paths().find(timeline => timeline.parent === 'original');
    assert.equal(branch.cut, grounded.step);
    const step = branch.cut + 1;
    const [sourceFrame] = exported.frames('original', step, step);
    const [newFrame] = exported.frames(branch.id, step, step);
    assert.equal(sourceFrame.native.rider.contact.path, 'Platform');
    assert.equal(newFrame.native.rider.contact, null);
    const origin = exported.observations(branch.id).find(note => note.kind === 'branch-origin').data;
    assert.equal(origin.restoredFrom, grounded.step);
    const restores = exported.observations('original', 0, grounded.step).filter(note => note.kind === 'checkpoint-restored');
    assert.deepEqual(origin.run, restores.at(-1).data.run);
    workbench = { browser: browser.version(), panelSeek, restoredFrom: grounded.step, originalJump: airborne.step, branchJump: step,
      inheritedVx: newFrame.native.rider.vx, resumed };
  } finally { closeExported(); }

  // A clip made during capture can carry a checkpoint that the game later refuses to restore.
  const refusingClip = path.join(directory, 'refusing-clip.godotrecord');
  const { archive: refusing, close: closeRefusing } = await readPlaytestArchive(refusingArchive);
  const clipDb = new DatabaseSync(refusingClip);
  try { await refusing.extractClip(adaptPlaytestDatabase(clipDb), 'original', turnAt, refusedThrough); }
  finally { clipDb.close(); closeRefusing(); }

  const clipVerification = run('verify', refusingClip, '--step', String(refusedThrough));
  assert.equal(clipVerification.status, 1, clipVerification.error?.message ?? clipVerification.stderr);
  const clipReport = JSON.parse(clipVerification.stdout);
  assert.equal(clipReport.original.event.reason, 'checkpoint-unavailable');
  assert.deepEqual(clipReport.recoveryEvidence, { ...qualificationReport.checkpoint.recoveryEvidence, takeover: 'ineligible' });

  await control('file').setInputFiles(refusingClip);
  const refused = await page.evaluate(step => globalThis.godotPlayground.open_playtest_capture_clip({
    file: document.getElementById('playtest-file').files[0], startAt: { step },
  }), turnAt);
  assert.equal(refused.ok, true, JSON.stringify(refused));
  assert.equal(refused.result.parked, null);
  const verification = refused.result.verification;
  assert.equal(verification.reason, 'checkpoint-unavailable');
  assert.deepEqual(verification.recoveryEvidence.strategy, { kind: 'checkpoint', from: turnAt });
  assert.equal(verification.recoveryEvidence.targetReadback, null);
  assert.equal(verification.recoveryEvidence.replayed, null);
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}

const result = { recording: { schemaVersion: recording.schemaVersion, through: last }, landed, clips,
  turn: { step: turnAt, contactVx: rider(turnAt).contact.vx, platformVx: at(turnAt).native.platform.vx },
  leave: { step: leaveAt, vx: rider(leaveAt).vx, vy: rider(leaveAt).vy }, rejectedContactAt: leaveAt - 1,
  takeover: { branchFrom: cold.restoredFrom, sourceHeldReleased: true, inheritedVx: firstBranch.native.rider.vx,
    stepFrom: advanced.restoredFrom, through: advanced.committedThrough, matchesPrefixReplay: true, rebuildRefusalRecovered: true },
  workbench };
await writeFile(path.join(directory, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
