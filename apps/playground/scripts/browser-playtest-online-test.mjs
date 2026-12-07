import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { bundlePlaytestReplay, readPlaytestArchive, verifyPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { createPlaytestFeedbackServer } from '../../../scripts/playtest-feedback-server.mjs';
import { recordPlaytest } from '../../../scripts/playtest-run.mjs';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const { values } = parseArgs({ options: { archive: { type: 'string' }, site: { type: 'string' },
  candidate: { type: 'string' }, out: { type: 'string' }, 'long-prefix': { type: 'boolean' } } });
if (Boolean(values.archive) !== Boolean(values.candidate)) throw Error('Pass both --archive and --candidate, or use the built-in fixture');
const site = path.resolve(values.site ?? defaultTestDirectory());
const output = path.resolve(values.out ?? '.artifacts/playtest-online');
await mkdir(output, { recursive: true });
const scratch = await mkdtemp(path.join(tmpdir(), 'playtest-online-'));
const pointerScript = '/src/SavePointer.ts';
const listen = server => new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => server.close(resolve));
const origin = server => 'http://127.0.0.1:' + server.address().port;
const token = randomUUID() + randomUUID();
const editor = createStaticServer(site), preview = createStaticServer(site), player = createServer();
const serveEditor = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (request, response) => {
  if (request.url !== '/preview-config.json') return serveEditor(request, response);
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(preview) }));
});
let browser, feedbackServer;
try {
  let sourceFile = values.archive, candidateFile = values.candidate;
  if (!sourceFile) {
    const project = JSON.parse(await readFile(path.join(site, 'playtest/pointer-template.json'), 'utf8'));
    const original = path.join(scratch, 'original.json');
    const input = path.join(scratch, 'input.json');
    sourceFile = path.join(scratch, 'original.godotrecord');
    candidateFile = path.join(scratch, 'candidate.json');
    project.files[pointerScript] = project.files[pointerScript].replace('saved: state.count > 0', 'saved: state.count >= 3');
    await writeFile(original, JSON.stringify(project));
    project.files[pointerScript] = project.files[pointerScript].replace('event.x >= 0.5 ? 1 : 2', 'event.x >= 0.5 ? 1 : 3');
    await writeFile(candidateFile, JSON.stringify(project));
    await writeFile(input, JSON.stringify({ steps: [
      { steps: 1, pointers: [{ device: 'mouse', id: 0, phase: 'down', x: 0.25, y: 0.5 }] },
      { steps: 1, pointers: [{ device: 'mouse', id: 0, phase: 'up', x: 0.25, y: 0.5 }] },
      { steps: 1 },
    ] }));
    const recording = await recordPlaytest(original, { site, input, out: sourceFile });
    assert.equal(recording.ok, true, JSON.stringify(recording));
  }
  await Promise.all([listen(editor), listen(preview), listen(player)]);
  const { archive, close: closeArchive } = await readPlaytestArchive(sourceFile, { stateOnly: true });
  const originalBuild = archive.header;
  const originalFiles = JSON.parse(archive.project()).files;
  const originalScript = originalFiles[pointerScript] ?? originalFiles['res:/' + pointerScript];
  const candidateScript = JSON.parse(await readFile(candidateFile, 'utf8')).files[pointerScript];
  assert(originalScript && candidateScript && originalScript !== candidateScript);
  let bundle;
  try {
    bundle = await bundlePlaytestReplay(archive, { out: path.join(scratch, 'bundle'), previewBase: origin(preview),
      playerCapture: true, onlineFeedback: true });
  } finally { closeArchive(); }
  const inboxDir = path.join(scratch, 'private');
  feedbackServer = await createPlaytestFeedbackServer({ playerDir: bundle.player, previewDir: site, inboxDir,
    publicOrigin: origin(player), editorOrigin: origin(editor), authorToken: token });
  player.on('request', feedbackServer.listeners('request')[0]);
  const inboxUrl = origin(player) + '/api/feedback';
  const auth = { Authorization: 'Bearer ' + token };
  assert.equal((await fetch(inboxUrl)).status, 401);
  assert.equal((await fetch(inboxUrl, { headers: auth })).status, 200);

  browser = await launchBrowser({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  page.on('pageerror', error => console.error(error));
  await page.goto(origin(player));
  await page.locator('#start-capture').click();
  const status = page.locator('#status');
  await page.waitForFunction(() => document.getElementById('status').dataset.state === 'playing'
    || document.getElementById('status').textContent.includes('无法开始'), undefined, { timeout: 90_000 });
  assert.equal(await status.getAttribute('data-state'), 'playing', await status.textContent());
  const box = await page.frameLocator('#viewport iframe').locator('canvas').first().boundingBox();
  assert(box);
  await page.mouse.click(box.x + box.width / 4, box.y + box.height / 2, { delay: 150 });
  await page.waitForTimeout(values['long-prefix'] ? 12_000 : 350);
  const message = '左侧点一次后，存档目标仍未满足';
  await page.locator('#player-message').fill(message);
  await page.route(inboxUrl + '/*', route => route.fulfill({ status: 503 }), { times: 1 });
  await page.locator('#player-submit').click();
  await page.getByText('无法提交反馈', { exact: false }).waitFor({ timeout: 90_000 });
  assert(await page.locator('#player-portable').isVisible());
  const response = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().startsWith(inboxUrl));
  await page.locator('#player-submit').click();
  const submitted = await response;
  const receipt = await submitted.json();
  assert.equal(submitted.status(), 201, JSON.stringify(receipt));
  await page.waitForFunction(() => document.getElementById('status').dataset.state === 'submitted');
  assert.deepEqual(await page.evaluate(id => JSON.parse(localStorage.getItem('godotai.playtest.save/1:' + id)),
    originalBuild.artifactId), { slot: 2 });
  await page.close();

  const db = new DatabaseSync(path.join(inboxDir, 'feedback.sqlite'), { readOnly: true });
  let stored;
  try { stored = db.prepare('SELECT clip FROM feedback WHERE id=?').get(receipt.feedbackId).clip; }
  finally { db.close(); }
  const uploadUrl = inboxUrl + '/' + receipt.feedbackId;
  const uploadHeaders = { Origin: origin(player), 'Content-Type': 'application/octet-stream' };
  assert.equal((await fetch(uploadUrl, { method: 'PUT', headers: { ...uploadHeaders, Origin: origin(editor) }, body: stored })).status, 403);
  assert.equal((await fetch(uploadUrl + '.godotrecord')).status, 401);
  assert.equal((await fetch(uploadUrl, { method: 'PUT', headers: uploadHeaders, body: stored })).status, 201);
  assert.equal((await fetch(inboxUrl + '/' + randomUUID(), { method: 'PUT', headers: uploadHeaders, body: stored })).status, 422);
  const hydrated = await fetch(uploadUrl + '.godotrecord', { headers: auth });
  assert.equal(hydrated.status, 200);
  const portableFile = path.join(scratch, 'feedback.godotrecord');
  await writeFile(portableFile, new Uint8Array(await hydrated.arrayBuffer()));
  const portableBytes = (await stat(portableFile)).size;
  assert.equal(receipt.bytes, stored.byteLength);
  assert(stored.byteLength < portableBytes / 20);

  const author = await browser.newPage();
  author.on('pageerror', error => console.error(error));
  await author.goto(origin(editor));
  await author.waitForFunction(() => globalThis.godotPlayground?.open_online_playtest_feedback
    && globalThis.__playgroundWorkbench?.inspect().ready);
  const existing = await author.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
  await author.locator('#import').setInputFiles(candidateFile);
  await author.waitForFunction(({ id, file, script }) => {
    const state = globalThis.__playgroundWorkbench.inspect();
    return state.ready && state.projectId !== id && state.project.files[file] === script;
  }, { id: existing, file: pointerScript, script: candidateScript });
  await author.evaluate(() => Object.assign(document.body.appendChild(document.createElement('input')), {
    id: 'original-test-input', type: 'file',
  }));
  const input = author.locator('#original-test-input');
  await input.setInputFiles(sourceFile);
  const original = await input.evaluate(input => globalThis.godotPlayground.open_playtest_archive({ file: input.files[0] }));
  assert.equal(original.ok, true, JSON.stringify(original));
  const inbox = { origin: origin(player), authorToken: token };
  await author.locator('#playtest-toggle').click();
  await author.getByText('在线反馈收件箱', { exact: true }).click();
  await author.locator('#playtest-inbox-origin').fill(inbox.origin);
  await author.locator('#playtest-inbox-token').fill(token);
  await author.locator('#playtest-inbox-list').click();
  await author.locator('#playtest-inbox-feedback option').waitFor({ state: 'attached' });
  assert.equal(await author.locator('#playtest-inbox-feedback').inputValue(), receipt.feedbackId);
  await author.locator('#playtest-close').click();
  const listed = await author.evaluate(inbox => globalThis.godotPlayground.list_online_playtest_feedback(inbox), inbox);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal(listed.result.items.length, 1);
  assert.equal(listed.result.items[0].message, message);
  const older = await author.evaluate(input => globalThis.godotPlayground.list_online_playtest_feedback(input),
    { ...inbox, before: 1 });
  assert.deepEqual(older.result, { items: [], nextBefore: null });
  const opened = await author.evaluate(input => globalThis.godotPlayground.open_online_playtest_feedback(input),
    { ...inbox, feedbackId: receipt.feedbackId });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(opened.result.parked?.step, receipt.step, JSON.stringify(opened));
  assert.equal(opened.result.parked?.frameId, receipt.frameId);
  assert.equal(opened.result.feedback.text, message);
  if (values['long-prefix']) assert(opened.result.range.first > 0 && opened.result.replayPrefix);
  const source = { archiveId: opened.result.archiveId, timeline: opened.result.timeline };
  const archived = await author.evaluate(input => globalThis.godotPlayground.read_playtest_frame(input),
    { ...source, frameId: receipt.frameId });
  assert.equal(archived.result.frame.storage.slot, 2);
  assert.equal(archived.result.frame.assertions.saved, false);
  const currentScript = () => author.evaluate(file => globalThis.__playgroundWorkbench.inspect().project.files[file], pointerScript);
  assert.equal(await currentScript(), candidateScript);
  const verification = await author.evaluate(input => globalThis.godotPlayground.verify_playtest_candidate(input),
    { ...source, assertion: 'saved', preserveThrough: 0, mode: 'repair' });
  assert.equal(verification.ok, true, JSON.stringify(verification));
  const report = verification.result;
  assert.equal(report.outcome, 'verified', JSON.stringify(report));
  const adoptInput = { archiveId: source.archiveId, artifactId: report.artifactId, runId: report.runId };
  const rejected = await author.evaluate(input => globalThis.godotPlayground.adopt_playtest_candidate(input),
    { ...adoptInput, runId: randomUUID() });
  assert.equal(rejected.error.code, 'not_ready', JSON.stringify(rejected));
  const adoption = await author.evaluate(input => globalThis.godotPlayground.adopt_playtest_candidate(input), adoptInput);
  assert.equal(adoption.ok, true, JSON.stringify(adoption));
  assert.equal(adoption.result.source.sha256, report.sourceTimelineSha256);
  const candidateProject = await author.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
  const rollback = await author.evaluate(input => globalThis.godotPlayground.rollback_playtest_candidate(input),
    { archiveId: adoption.result.archiveId, rollbackArchiveId: original.result.archiveId });
  assert.equal(rollback.ok, true, JSON.stringify(rollback));
  assert.equal(rollback.result.artifactId, originalBuild.artifactId);
  const restored = await author.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
  assert.notEqual(restored, candidateProject);
  assert.equal(await currentScript(), originalScript);
  const independent = await verifyPlaytestArchive(portableFile, { candidate: candidateFile, site,
    assertion: 'saved', candidateMode: 'repair', browser });
  assert.equal(independent.candidate?.comparison.outcome, 'verified', JSON.stringify(independent));
  assert.equal(independent.through, receipt.step);
  await writeFile(path.join(output, 'result.json'), JSON.stringify({
    receipt, referenceBytes: stored.length, portableBytes, original: original.result,
    parked: opened.result.parked, verification: report, adoption: adoption.result, rollback: rollback.result,
    independent: { through: independent.through, source: independent.source, outcome: independent.candidate.comparison.outcome },
  }, null, 2) + '\n');
} finally {
  await browser?.close();
  await Promise.all([close(player), close(editor), close(preview)]);
  if (feedbackServer) feedbackServer.emit('close');
  await rm(scratch, { recursive: true, force: true });
}
