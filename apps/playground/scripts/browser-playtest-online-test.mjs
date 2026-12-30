import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { samePlaytestRuntime } from '@godot-js/engine/playtest/archive';
import { bundlePlaytestReplay, readPlaytestArchive, verifyPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { createPlaytestFeedbackServer } from '../../../scripts/playtest-feedback-server.mjs';
import { recordPlaytest } from '../../../scripts/playtest-run.mjs';
import { defaultTestDirectory, launchBrowser, readPlaytestPlayerSave } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const { values } = parseArgs({ options: { archive: { type: 'string' }, site: { type: 'string' },
  candidate: { type: 'string' }, out: { type: 'string' }, 'long-prefix': { type: 'boolean' },
  'project-versions': { type: 'boolean' }, 'historical-site': { type: 'string' }, 'legacy-first-draw': { type: 'boolean' } } });
if (Boolean(values.archive) !== Boolean(values.candidate)) throw Error('Pass both --archive and --candidate, or use the built-in fixture');
const site = path.resolve(values.site ?? defaultTestDirectory());
const sourceSite = path.resolve(values['historical-site'] ?? site);
const output = path.resolve(values.out ?? '.artifacts/playtest-online');
await mkdir(output, { recursive: true });
const scratch = await mkdtemp(path.join(tmpdir(), 'playtest-online-'));
const listen = server => new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
const close = server => new Promise(resolve => server.close(resolve));
const origin = server => 'http://127.0.0.1:' + server.address().port;
const token = randomUUID() + randomUUID();
const editor = createStaticServer(site), preview = createStaticServer(site), player = createServer();
let historical, historicalPrefix;
const serveEditor = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (request, response) => {
  if (request.url !== '/preview-config.json') return serveEditor(request, response);
  response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(preview),
    ...(historical && {playtestArchivePreviewBase: origin(historical) + '/releases/'}) }));
});
let browser, feedbackServer, firstUpload;
const projectMode = values['project-versions'];

async function submitFeedback({ url, endpoint, artifactId, message, slot, retry = false, settle = 0 }) {
  const page = await browser.newPage();
  try {
    page.on('pageerror', error => console.error(error));
    await page.goto(url);
    await page.waitForFunction(() => !document.querySelector('#player-mode option[value=online]')?.disabled);
    await page.locator('#player-mode').selectOption('online');
    await page.locator('#start-capture').click();
    const status = page.locator('#status');
    await page.waitForFunction(() => document.getElementById('status').dataset.state === 'playing'
      || document.getElementById('status').textContent.includes('无法开始'), undefined, { timeout: 90_000 });
    assert.equal(await status.getAttribute('data-state'), 'playing', await status.textContent());
    const box = await page.frameLocator('#viewport iframe').locator('canvas').first().boundingBox();
    assert(box);
    await page.mouse.click(box.x + box.width / 4, box.y + box.height / 2, { delay: 150 });
    if (settle) await page.waitForTimeout(settle);
    const saveDeadline = Date.now() + 30_000;
    let saved;
    do {
      saved = await readPlaytestPlayerSave(page, artifactId);
      if (saved?.slot === slot) break;
      await delay(100);
    } while (Date.now() < saveDeadline);
    assert.deepEqual(saved, { slot });
    await page.locator('#player-message').fill(message);
    if (retry) {
      await page.route(endpoint + '/*', route => {
        firstUpload = route.request().postDataBuffer();
        return route.fulfill({ status: 503 });
      }, { times: 1 });
      await page.locator('#player-submit').click();
      await page.getByText('无法提交反馈', { exact: false }).waitFor({ timeout: 90_000 });
      assert(await page.locator('#player-portable').isVisible());
      assert.match(await status.textContent(), /本机保存/);
      await page.reload();
      await page.getByRole('button', {name:'重试提交'}).waitFor();
    }
    const response = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().startsWith(endpoint));
    if (retry) await page.getByRole('button', {name:'重试提交'}).click();
    else await page.locator('#player-submit').click();
    const submitted = await response;
    const receipt = await submitted.json();
    assert.equal(submitted.status(), 201, JSON.stringify(receipt));
    if (retry) {
      await page.locator('#player-outbox').getByText('反馈已送达').waitFor();
    } else await page.waitForFunction(() => document.getElementById('status').dataset.state === 'submitted');
    return receipt;
  } finally { await page.close(); }
}

try {
  let sourceFile = values.archive, candidateFile = values.candidate;
  if (!sourceFile) {
    const project = JSON.parse(await readFile(path.join(sourceSite, 'playtest/pointer-template.json'), 'utf8'));
    const original = path.join(scratch, 'original.json');
    const input = path.join(scratch, 'input.json');
    sourceFile = path.join(scratch, 'original.godotrecord');
    candidateFile = path.join(scratch, 'candidate.json');
    // Historical release fixtures retain the rules in their own selected file.
    const pointerScript = project.editor.selected;
    const source = project.files[pointerScript];
    project.files[pointerScript] = source.replace('state.count > 0', 'state.count >= 3');
    assert.notEqual(source, project.files[pointerScript]);
    await writeFile(original, JSON.stringify(project));
    project.files[pointerScript] = project.files[pointerScript].replace('event.x >= 0.5 ? 1 : 2', 'event.x >= 0.5 ? 1 : 3');
    await writeFile(candidateFile, JSON.stringify(project));
    await writeFile(input, JSON.stringify({ steps: [
      { steps: 1, pointers: [{ device: 'mouse', id: 0, phase: 'down', x: 0.25, y: 0.5 }] },
      { steps: 1, pointers: [{ device: 'mouse', id: 0, phase: 'up', x: 0.25, y: 0.5 }] },
      { steps: 1 },
    ] }));
    const recording = await recordPlaytest(original, { site: sourceSite, input, out: sourceFile });
    assert.equal(recording.ok, true, JSON.stringify(recording));
  }
  await Promise.all([listen(editor), listen(preview), listen(player)]);
  const { archive, close: closeArchive } = await readPlaytestArchive(sourceFile, { stateOnly: true });
  const originalBuild = archive.header;
  if (values['historical-site']) {
    const documents = directory => Promise.all(['engine-release.json', 'manifest.json'].map(async name =>
      JSON.parse(await readFile(path.join(directory, name), 'utf8'))));
    assert.equal(samePlaytestRuntime(...await documents(sourceSite), ...await documents(site)), false);
    historicalPrefix = '/releases/' + originalBuild.descriptorHash + '/' + originalBuild.candidateId + '/';
    historical = createStaticServer(sourceSite, {urlPrefix: historicalPrefix});
    await listen(historical);
  }
  const originalFiles = JSON.parse(archive.project()).files;
  const candidateDocument = JSON.parse(await readFile(candidateFile, 'utf8'));
  const pointerScript = candidateDocument.editor.selected;
  const originalScript = originalFiles[pointerScript] ?? originalFiles['res:/' + pointerScript];
  const candidateScript = candidateDocument.files[pointerScript];
  assert(originalScript && candidateScript && originalScript !== candidateScript);
  let bundle;
  try {
    bundle = await bundlePlaytestReplay(archive, { out: path.join(scratch, 'bundle'), previewBase: historical ? origin(historical) + historicalPrefix : origin(preview),
      playerCapture: true, onlineFeedback: true });
  } finally { closeArchive(); }
  const inboxDir = path.join(scratch, 'private');
  const project = path.join(scratch, 'project.json');
  const releases = [{ id: 'r1', player: bundle.player, preview: sourceSite, archive: path.resolve(sourceFile) }];
  const config = { inboxDir, publicOrigin: origin(player), editorOrigin: origin(editor), authorToken: token };
  const configureProject = async () => {
    await writeFile(project, JSON.stringify({ version: 1, releases }));
    const server = await createPlaytestFeedbackServer({ ...config, project });
    feedbackServer?.emit('close');
    feedbackServer = server;
  };
  if (projectMode) {
    // A published source is served byte-for-byte. It must not depend on a journal or the server's cache.
    const staging = path.join(scratch, 'staging.godotrecord');
    await copyFile(sourceFile, staging);
    await writeFile(project, JSON.stringify({ version: 1, releases: [{ ...releases[0], archive: staging }] }));
    const db = new DatabaseSync(staging);
    try {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
      db.prepare('UPDATE archive_revision SET token=?').run(randomUUID());
      assert.ok((await stat(staging + '-wal')).size);
      await assert.rejects(createPlaytestFeedbackServer({ ...config, project }), /use recover/i);
      db.exec("PRAGMA journal_mode=DELETE; UPDATE assets SET encoding='shared', bytes=x'' WHERE path='manifest.json'");
      await assert.rejects(createPlaytestFeedbackServer({ ...config, project }), /repack --mode portable/);
    } finally { db.close(); }
    await configureProject();
  } else feedbackServer = await createPlaytestFeedbackServer({ ...config, playerDir: bundle.player, previewDir: sourceSite });
  player.on('request', (request, response) => feedbackServer.listeners('request')[0](request, response));
  const inboxUrl = origin(player) + '/api/feedback';
  const firstPlayer = origin(player) + (projectMode ? '/versions/r1/' : '/');
  const endpoint = firstPlayer + 'api/feedback';
  const auth = { Authorization: 'Bearer ' + token };
  assert.equal((await fetch(inboxUrl)).status, 401);
  assert.equal((await fetch(inboxUrl, { headers: auth })).status, 200);

  browser = await launchBrowser({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const message = '左侧点一次后，存档目标仍未满足';
  const receipt = await submitFeedback({ url: firstPlayer, endpoint, artifactId: originalBuild.artifactId, message, slot: 2,
    retry: true, settle: values['long-prefix'] ? 12_000 : 0 });

  const db = new DatabaseSync(path.join(inboxDir, 'feedback.sqlite'), { readOnly: true });
  let stored;
  try { stored = db.prepare('SELECT clip FROM feedback WHERE id=?').get(receipt.feedbackId).clip; }
  finally { db.close(); }
  // Chromium can omit the body of a File restored from IndexedDB in the network inspector.
  assert(firstUpload?.length);
  assert(firstUpload.equals(stored), 'Retry must preserve the original bytes');
  const uploadUrl = inboxUrl + '/' + receipt.feedbackId;
  const uploadHeaders = { Origin: origin(player), 'Content-Type': 'application/octet-stream' };
  assert.equal((await fetch(endpoint + '/' + receipt.feedbackId,
    { method: 'PUT', headers: { ...uploadHeaders, Origin: origin(editor) }, body: stored })).status, 403);
  assert.equal((await fetch(uploadUrl + '.godotrecord')).status, 401);
  assert.equal((await fetch(endpoint + '/' + receipt.feedbackId, { method: 'PUT', headers: uploadHeaders, body: stored })).status, 201);
  assert.equal((await fetch(endpoint + '/' + randomUUID(), { method: 'PUT', headers: uploadHeaders, body: stored })).status, 422);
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
  assert.equal(opened.result.localTimeline, 'original');
  assert.equal(opened.result.replayStart, 0);
  if (values['long-prefix']) assert(opened.result.range.first > 0 && opened.result.replayPrefix);
  const source = { archiveId: opened.result.archiveId, timeline: opened.result.timeline };
  const archived = await author.evaluate(input => globalThis.godotPlayground.read_playtest_frame(input),
    { ...source, frameId: receipt.frameId });
  assert.equal(archived.result.frame.storage.slot, 2);
  assert.equal(archived.result.frame.assertions.saved, false);
  if (historical && values['legacy-first-draw']) {
    const seek = await author.evaluate(input => globalThis.godotPlayground.seek_playtest_frame(input),
      { ...source, frameId: receipt.frameId, captureFirstDraw: true });
    assert.equal(seek.result?.parked?.frameId, receipt.frameId, JSON.stringify(seek));
    const firstDraw = await author.evaluate(input => globalThis.godotPlayground.read_playtest_render_evidence(input),
      { ...source, ...seek.result.parked, source: 'first-parked' });
    assert.equal(firstDraw.error?.code, 'not_ready');
  }
  const currentScript = () => author.evaluate(file => globalThis.__playgroundWorkbench.inspect().project.files[file], pointerScript);
  assert.equal(await currentScript(), candidateScript);
  const checks = ['/store/count', '/storage/slot'].map(field => ({ at: 'last', field, equals: 3 }));
  const verification = await author.evaluate(input => globalThis.godotPlayground.verify_playtest_candidate(input),
    { ...source, assertion: 'saved', preserveThrough: 0, mode: 'repair', checks });
  assert.equal(verification.ok, true, JSON.stringify(verification));
  const report = verification.result;
  assert.equal(report.outcome, 'verified', JSON.stringify(report));
  assert.equal(verification.evidenceSaved, true);
  assert.equal(verification.canAdopt, true);
  assert.deepEqual(report.checks.original.mismatched, [0, 1]);
  assert.deepEqual(report.checks.candidate.mismatched, []);
  assert(await author.locator('#playtest-save-candidate').isDisabled(), 'the unrelated panel must not offer API adoption');
  assert.equal(verification.canRollback, false, 'the imported player clip has no editable project');
  assert.equal(report.plan.feedback.feedbackId, receipt.feedbackId);
  assert.equal(report.plan.feedback.frameId, receipt.frameId);
  assert.equal(report.plan.targetStep, receipt.step);
  assert.equal(report.plan.localTimeline, opened.result.localTimeline);
  assert.equal(report.plan.sourceTimeline, opened.result.timeline);
  if (historical) {
    assert.equal(report.source.releaseId, originalBuild.releaseId);
    assert.notEqual(report.releaseId, report.source.releaseId);
  }
  const adoptInput = { archiveId: source.archiveId, artifactId: report.artifactId, runId: report.runId };
  const rejected = await author.evaluate(input => globalThis.godotPlayground.adopt_playtest_candidate(input),
    { ...adoptInput, runId: randomUUID() });
  assert.equal(rejected.error.code, 'not_ready', JSON.stringify(rejected));
  const wrongPlan = await author.evaluate(input => globalThis.godotPlayground.adopt_playtest_candidate(input),
    { ...adoptInput, planSha256: '0'.repeat(64) });
  assert.equal(wrongPlan.error?.code, 'not_ready', JSON.stringify(wrongPlan));
  const missingProject = await author.evaluate(input => globalThis.godotPlayground.adopt_playtest_candidate(input),
    { ...adoptInput, requireRollback: true });
  assert.equal(missingProject.error?.code, 'not_ready', JSON.stringify(missingProject));
  Object.assign(adoptInput, { planSha256: report.plan.planSha256, rollbackArchiveId: original.result.archiveId, requireRollback: true });
  const adoption = await author.evaluate(input => globalThis.godotPlayground.adopt_playtest_candidate(input), adoptInput);
  assert.equal(adoption.ok, true, JSON.stringify(adoption));
  assert.equal(adoption.result.adopted, true);
  assert.equal(adoption.result.canRollback, true);
  assert.equal(adoption.result.rollback.archiveId, original.result.archiveId);
  assert.equal(adoption.result.source.sha256, report.sourceTimelineSha256);
  if (projectMode) {
    const adoptedFile = path.join(scratch, 'adopted.godotrecord');
    const download = author.waitForEvent('download');
    const exported = await author.evaluate(async archiveId => {
      const result = await globalThis.godotPlayground.export_playtest_archive({ archiveId });
      if (!result.ok) return result;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(result.result.file);
      link.download = 'adopted.godotrecord';
      link.click();
      return { ok: true };
    }, adoption.result.archiveId);
    assert.equal(exported.ok, true, JSON.stringify(exported));
    await (await download).saveAs(adoptedFile);
    const adopted = await readPlaytestArchive(adoptedFile, { stateOnly: true });
    try {
      const next = await bundlePlaytestReplay(adopted.archive, { out: path.join(scratch, 'candidate-bundle'),
        previewBase: origin(preview), playerCapture: true, onlineFeedback: true });
      await assert.rejects(stat(path.join(next.player, "initial.json")), { code: "ENOENT" });
      releases.push({ id: 'r2', player: next.player, preview: site, archive: adoptedFile });
    } finally { adopted.close(); }
  }
  const candidateProject = await author.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
  const rollback = await author.evaluate(input => globalThis.godotPlayground.rollback_playtest_candidate(input),
    { archiveId: adoption.result.archiveId, rollbackArchiveId: original.result.archiveId });
  assert.equal(rollback.ok, true, JSON.stringify(rollback));
  assert.equal(rollback.result.artifactId, originalBuild.artifactId);
  const restored = await author.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
  assert.notEqual(restored, candidateProject);
  assert.equal(await currentScript(), originalScript);
  if (!historical && !values.archive) {
    const badSave = structuredClone(candidateDocument);
    badSave.files[pointerScript] = candidateScript.replace("writeStorage('slot', count)", "writeStorage('slot', 2)");
    assert.notEqual(badSave.files[pointerScript], candidateScript);
    const file = path.join(scratch, 'wrong-save.json');
    await writeFile(file, JSON.stringify(badSave));
    const wrong = await verifyPlaytestArchive(portableFile, { candidate: file, site,
      assertion: 'saved', candidateMode: 'repair', checks, browser });
    assert.equal(wrong.ok, false);
    assert.equal(wrong.candidate.comparison.outcome, 'mismatch');
    assert.deepEqual(wrong.candidate.comparison.checks.candidate.mismatched, [1]);
  }
  const independent = await verifyPlaytestArchive(portableFile, { candidate: candidateFile, site,
    assertion: 'saved', candidateMode: 'repair', checks, browser });
  assert.equal(independent.candidate?.comparison.outcome, 'verified', JSON.stringify(independent));
  assert.equal(independent.through, receipt.step);
  let projectHistory;
  if (projectMode) {
    await author.close();
    await configureProject();
    const nextPlayer = origin(player) + '/versions/r2/';
    assert.equal((await fetch(inboxUrl + '/' + receipt.feedbackId + '/source.godotrecord')).status, 401);
    assert.equal((await fetch(firstPlayer + 'original.godotrecord')).status, 404);
    assert.equal((await fetch(nextPlayer + 'api/feedback/' + receipt.feedbackId,
      { method: 'PUT', headers: uploadHeaders, body: stored })).status, 422);
    const nextReceipt = await submitFeedback({ url: nextPlayer, endpoint: nextPlayer + 'api/feedback',
      artifactId: adoption.result.artifactId, message: '新版本一次点击就完成存档', slot: 3 });
    const fresh = await browser.newPage();
    await fresh.goto(origin(editor));
    await fresh.waitForFunction(() => globalThis.godotPlayground?.restore_online_playtest_project
      && globalThis.__playgroundWorkbench?.inspect().ready);
    const history = await fresh.evaluate(async inbox => {
      const api = globalThis.godotPlayground;
      return { feedback: await api.list_online_playtest_feedback(inbox), versions: await api.list_online_playtest_releases(inbox) };
    }, inbox);
    assert.equal(history.feedback.ok, true, JSON.stringify(history.feedback));
    assert.equal(history.versions.ok, true, JSON.stringify(history.versions));
    assert.deepEqual(history.feedback.result.items.map(item => [item.version, item.id]), [
      ['r2', nextReceipt.feedbackId], ['r1', receipt.feedbackId],
    ]);
    assert.equal(history.versions.result.items[1].adoption.feedbackId, receipt.feedbackId);
    assert.equal(history.versions.result.items[1].adoption.sha256, report.sourceTimelineSha256);
    for (const item of [receipt, nextReceipt]) {
      const reopened = await fresh.evaluate(input => globalThis.godotPlayground.open_online_playtest_feedback(input),
        { ...inbox, feedbackId: item.feedbackId });
      assert.equal(reopened.result?.parked?.frameId, item.frameId, JSON.stringify(reopened));
    }
    const imported = await fresh.evaluate(input => globalThis.godotPlayground.restore_online_playtest_project(input),
      { ...inbox, version: 'r2' });
    assert.equal(imported.ok, true, JSON.stringify(imported));
    assert.equal(await fresh.evaluate(file => globalThis.__playgroundWorkbench.inspect().project.files[file], pointerScript), candidateScript);
    const crossSession = await fresh.evaluate(input => globalThis.godotPlayground.rollback_playtest_candidate(input),
      { archiveId: imported.result.archiveId, inbox });
    assert.equal(crossSession.ok, true, JSON.stringify(crossSession));
    assert.equal(crossSession.result.version, 'r1');
    assert.equal(crossSession.result.artifactId, originalBuild.artifactId);
    assert.equal(await fresh.evaluate(file => globalThis.__playgroundWorkbench.inspect().project.files[file], pointerScript), originalScript);
    const changed = path.join(scratch, 'changed-project.json');
    await writeFile(changed, JSON.stringify({ version: 1, releases: [{ ...releases[1], id: 'r1' }] }));
    await assert.rejects(createPlaytestFeedbackServer({ ...config, project: changed }), /already pinned/);
    projectHistory = { ...history, crossSession: crossSession.result, nextReceipt };
  }
  await writeFile(path.join(output, 'result.json'), JSON.stringify({
    receipt, referenceBytes: stored.length, portableBytes, original: original.result,
    parked: opened.result.parked, verification: report, adoption: adoption.result, rollback: rollback.result,
    independent: { through: independent.through, source: independent.source, outcome: independent.candidate.comparison.outcome },
    ...(projectHistory && { projectHistory }),
  }, null, 2) + '\n');
} finally {
  await browser?.close();
  await Promise.all([close(player), close(editor), close(preview), ...(historical ? [close(historical)] : [])]);
  if (feedbackServer) feedbackServer.emit('close');
  await rm(scratch, { recursive: true, force: true });
}
