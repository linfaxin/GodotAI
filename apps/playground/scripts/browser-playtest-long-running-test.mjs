import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { PLAYTEST_SCHEMA_VERSION, PlaytestArchive } from '../../../packages/engine/dist/playtest/archive.js';
import { MAX_PLAYTEST_STEPS } from '../../../packages/engine/dist/playtest/game.js';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const output = path.resolve(option('--out', '.artifacts/playtest-long-running'));
const cliFile = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
await mkdir(output, { recursive: true });

function cli(...args) {
  const report = JSON.parse(execFileSync(process.execPath, [cliFile, ...args], { encoding: 'utf8', timeout: 120_000 }));
  assert.equal(report.ok, true, JSON.stringify(report));
  return report;
}

const input = path.join(output, 'input.json');
await writeFile(input, JSON.stringify({ steps: [
  { steps: 1, input: [{ action: 'increment', pressed: true }] },
  { steps: 11, input: [{ action: 'increment', pressed: false }] },
] }));
const capture = path.join(output, 'short.godotrecord');
const seed = path.join(output, 'late-checkpoint.godotrecord');
const recorded = cli('record', path.join(site, 'playtest/counter-template.json'), '--site', site, '--input', input, '--out', capture);
const offset = MAX_PLAYTEST_STEPS - recorded.committedThrough - 4;
const seededThrough = offset + recorded.committedThrough;
const windowSteps = 600;

// Relocate a real counter checkpoint and its suffix to exercise the 10-minute boundary without waiting for quiet frames.
const { archive: source, close: closeSource } = await readPlaytestArchive(capture);
const db = new DatabaseSync(seed);
try {
  assert.equal(source.schemaVersion, PLAYTEST_SCHEMA_VERSION);
  const database = adaptPlaytestDatabase(db);
  const header = source.header;
  const first = offset + 1;
  const clip = { timeline: 'original', first, last: seededThrough, owners: [{ path: 'original', first, last: seededThrough }] };
  const shifted = PlaytestArchive.create(database, { ...header, clip });
  shifted.setProject(source.project());
  for (const { path: asset } of source.assetEntries()) await shifted.addAsset(await source.asset(asset));
  shifted.append('original', source.frames('original', 1, recorded.committedThrough).map(frame => {
    assert.deepEqual(frame.checkpoint.timers, []);
    assert.deepEqual(frame.effects, []);
    return { ...frame, step: frame.step + offset };
  }));
  shifted.finish('original', 'complete');
  db.exec('BEGIN IMMEDIATE;');
  database.exec('UPDATE header SET json=? WHERE id=1', JSON.stringify({ ...header, retentionSteps: windowSteps }));
  db.exec("UPDATE paths SET cut=0 WHERE id='original';");
  database.exec("INSERT INTO path_retention(path,first) VALUES ('original',?)", first);
  db.exec('COMMIT;');
  const reopened = PlaytestArchive.open(database);
  assert.equal(reopened.schemaVersion, PLAYTEST_SCHEMA_VERSION);
  await reopened.validatePortable();
} finally { db.close(); closeSource(); }

const cliArchive = path.join(output, 'cli-continued.godotrecord');
await copyFile(seed, cliArchive);
const cliStep = cli('step', cliArchive, '--input', input);
assert.equal(cliStep.previousHead, seededThrough);
assert.equal(cliStep.committedThrough, seededThrough + recorded.committedThrough);
const cliFrame = cli('frame', 'query', cliArchive, '--step', String(cliStep.committedThrough), '--field', '/count');
assert.equal(cliFrame.value, 2);
const cliVerified = cli('verify', cliArchive);
assert.equal(cliVerified.through, cliStep.committedThrough);
assert.equal(cliVerified.sourceTimelineSha256, cliStep.timelineSha256);

const editor = createStaticServer(site), preview = createStaticServer(site);
const origin = server => 'http://127.0.0.1:' + server.address().port;
const serve = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (req, res) => {
  if (req.url !== '/preview-config.json') return serve(req, res);
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(preview) }));
});
await Promise.all([editor, preview].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));

const control = (page, name) => page.locator('#playtest-' + name);
const status = async (page, text) => {
  try {
    await page.waitForFunction(text => document.getElementById('playtest-status').textContent.includes(text), text, { timeout: 90_000 });
  } catch (error) {
    throw Error('Expected ' + text + ', received ' + await control(page, 'status').textContent(), {cause: error});
  }
};
async function open(page, file) {
  await page.goto(origin(editor));
  await control(page, 'toggle').click();
  await control(page, 'file').setInputFiles(file);
  await control(page, 'open').click();
  await status(page, '归档已打开');
}
async function seek(page, step) {
  await control(page, 'step').fill(String(step));
  await control(page, 'seek').click();
  await status(page, '–' + step + ' 步');
}
async function pressSpace(page) {
  await page.locator('#preview iframe').contentFrame().locator('canvas').focus();
  await page.keyboard.press('Space', { delay: 45 });
}
async function waitForPath(page, through, branch = false) {
  const result = await page.waitForFunction(({ through, branch }) => {
    const path = globalThis.godotPlayground?.get_playtest_archive().result?.paths.find(path => (path.parent !== null) === branch);
    if (path?.through >= through) return path;
    const status = document.getElementById('playtest-status').textContent;
    return status.startsWith('录制结束') && { status, evidence: document.getElementById('playtest-evidence').textContent };
  }, { through, branch }, { timeout: 90_000 });
  const timeline = await result.jsonValue();
  assert(timeline.through >= through, JSON.stringify(timeline));
  return timeline;
}
async function finish(page) {
  await control(page, 'toggle').click();
  await control(page, 'finish').click();
  await status(page, '录制结束');
  const result = JSON.parse(await control(page, 'evidence').textContent());
  assert.equal(result.reason, 'complete', JSON.stringify(result));
  return result;
}

let browser;
try {
  browser = await launchBrowser({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const player = await browser.newPage();
  await open(player, seed);
  // Confirm that a declined replacement does not disturb the retained tail.
  await seek(player, seededThrough - 1);
  const decline = player.waitForEvent('dialog', { timeout: 15_000 }).then(async dialog => {
    const prompt = dialog.message();
    await dialog.dismiss();
    assert.equal(dialog.type(), 'confirm');
    assert(prompt.includes('第 ' + seededThrough + ' 步起替换 1 帧，删除 0 条后续反馈'), prompt);
  });
  await Promise.all([decline, control(player, 'continue-here').click()]);
  await status(player, '已取消替换，原记录保留');
  assert.equal(await player.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.paths[0].through), seededThrough);
  await seek(player, seededThrough);
  // Appending directly at HEAD discards no frames, so no confirmation is needed.
  await control(player, 'continue-here').click();
  await status(player, '续玩已就绪');
  await pressSpace(player);
  const running = await waitForPath(player, MAX_PLAYTEST_STEPS + windowSteps + 10);
  assert(running.retainedFrom > MAX_PLAYTEST_STEPS);

  const share = path.join(output, 'shared.godotrecord');
  await control(player, 'live-windows').getByRole('button', { name: '60 秒' }).click();
  const capture = await player.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result);
  assert(capture?.capture && capture.capturePaused !== true, 'The recording must be running when sharing');
  const [shared] = await Promise.all([player.waitForEvent('download', { timeout: 90_000 }), control(player, 'live-share').click()])
    .catch(async error => { throw Error('Live clip download: ' + await control(player, 'live-share-status').textContent(), { cause: error }); });
  await shared.saveAs(share);
  const captureResult = await finish(player);
  const archivePath = path.join(output, 'continued.godotrecord');
  const [exported] = await Promise.all([player.waitForEvent('download', { timeout: 90_000 }), control(player, 'export').click()]);
  await exported.saveAs(archivePath);
  await player.close();

  const { archive: clipped, close: closeClip } = await readPlaytestArchive(share);
  let sharedRange;
  try {
    assert.equal(clipped.schemaVersion, PLAYTEST_SCHEMA_VERSION);
    const { first, last } = clipped.header.clip;
    assert(first > MAX_PLAYTEST_STEPS);
    assert.equal(last - first + 1, windowSteps);
    assert(last <= captureResult.committedThrough);
    sharedRange = { first, last, lastFrameId: clipped.frameTarget('original', last).frameId };
  } finally { closeClip(); }

  const review = await browser.newPage();
  await open(review, archivePath);
  const retainedFrom = captureResult.committedThrough - windowSteps + 1;
  assert.equal(await control(review, 'step').getAttribute('min'), String(retainedFrom));
  const cut = captureResult.committedThrough - 8;
  await seek(review, cut);
  await control(review, 'continuation-retention').selectOption('0');
  await control(review, 'takeover').click();
  await status(review, '分支已就绪');
  await pressSpace(review);
  const branch = await waitForPath(review, cut + 12, true);
  assert.equal(branch.retainedFrom, retainedFrom);
  const branchResult = await finish(review);
  const reply = await review.evaluate(input => globalThis.godotPlayground.read_playtest_frame(input), {
    archiveId: await review.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.archiveId),
    timeline: branch.id, step: branchResult.committedThrough,
  });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.result.frame.store.count, 3);
  await review.close();

  const recipient = await browser.newPage();
  await recipient.goto(origin(editor));
  await control(recipient, 'file').setInputFiles(share);
  const replay = await recipient.evaluate(frameId => globalThis.godotPlayground.open_playtest_capture_clip({
    file: document.getElementById('playtest-file').files[0], startAt: { frameId },
  }), sharedRange.lastFrameId);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.result.verification.outcome, 'suffix-verified');
  assert.equal(replay.result.verification.verifiedThrough, sharedRange.last);
  const report = { limit: MAX_PLAYTEST_STEPS, seededThrough, cli: { continuedThrough: cliStep.committedThrough, coldVerified: cliVerified.ok },
    capture: { retainedFrom, through: captureResult.committedThrough },
    sharedRange, sharedVerifiedThrough: replay.result.verification.verifiedThrough,
    takeover: { cut, timeline: branch.id, through: branchResult.committedThrough, count: reply.result.frame.store.count } };
  await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report));
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
