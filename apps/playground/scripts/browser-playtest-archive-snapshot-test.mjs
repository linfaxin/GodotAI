import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { browserLaunchArgumentEvidence, defaultTestDirectory } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const out = path.resolve(option('--out', '.artifacts/playtest-archive-snapshot'));
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
const command = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], {encoding: 'utf8', timeout: 120_000}));
await mkdir(out, {recursive: true});
const input = path.join(out, 'input.json'), source = path.join(out, 'original.godotrecord'), branched = path.join(out, 'branched.godotrecord');
const action = pressed => ({action: 'increment', pressed});
await writeFile(input, JSON.stringify({steps: [{steps: 2, input: [action(true)]}, {steps: 1, input: [action(false)]}, {steps: 1, input: [action(true)]}]}));
const recorded = command('record', path.join(site, 'playtest/counter-template.json'), '--site', site, '--input', input,
  '--out', source, '--feedback', 'Original ending');
assert.equal(recorded.committedThrough, 4);
await writeFile(input, JSON.stringify({steps: [{steps: 1}, {steps: 1, input: [action(true)]}, {steps: 1, input: [action(false)]}]}));
const branch = command('branch', source, '--step', '2', '--name', 'manual', '--input', input, '--out', branched);
assert.equal(branch.committedThrough, 5);
command('feedback', 'add', branched, '--timeline', 'manual', '--step', '4', '--text', 'Branch checkpoint');

const editor = createStaticServer(site), preview = createStaticServer(site);
const origin = server => 'http://127.0.0.1:' + server.address().port;
const serve = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (request, response) => {
  if (request.url !== '/preview-config.json') return serve(request, response);
  response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify({previewOrigin: origin(preview)}));
});
await Promise.all([editor, preview].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));

let context;
try {
  // Use disk-backed OPFS for repeated full-database backups. Playwright owns and removes the temporary profile.
  const playwright = await import(process.env.PLAYWRIGHT_MODULE ?? 'playwright');
  const browser = process.env.BROWSER ?? 'chromium';
  const executablePath = process.env['PLAYWRIGHT_' + browser.toUpperCase() + '_EXECUTABLE']
    || (browser === 'chromium' && existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  const {launchArgs} = browserLaunchArgumentEvidence(['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'], {browser});
  context = await playwright[browser].launchPersistentContext('', {headless: process.env.BROWSER_HEADLESS !== '0',
    executablePath, args: launchArgs, viewport: {width: 1440, height: 960}});
  const page = context.pages()[0] ?? await context.newPage();
  page.setDefaultTimeout(120_000);
  const control = name => page.locator('#playtest-' + name);
  const call = (method, input) => page.evaluate(({method, input}) => globalThis.godotPlayground[method](input), {method, input});
  const unwrap = response => {
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.result;
  };
  await page.goto(origin(editor));
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await control('toggle').click();
  await control('file').setInputFiles(branched);
  const openedLegacy = unwrap(await control('file').evaluate(input => globalThis.godotPlayground.open_playtest_archive({file: input.files[0]})));
  assert.equal(openedLegacy.playhead, null);
  assert.equal(openedLegacy.parked, null);
  const {archiveId} = openedLegacy;
  const idle = unwrap(await page.evaluate(async archiveId => {
    const response = await globalThis.godotPlayground.export_playtest_archive({archiveId});
    if (!response.ok) return response;
    const {file, ...details} = response.result;
    return {ok: true, result: {...details, bytes: file.size}};
  }, archiveId));
  assert.equal(idle.playhead, null);
  assert(idle.bytes > 0);

  const timeline = 'manual';
  const sought = unwrap(await call('seek_playtest_frame', {archiveId, timeline, step: 4}));
  assert.equal(sought.verification.outcome, 'verified', JSON.stringify(sought.verification));
  const {step, frameId, runId} = sought.parked;
  const playhead = {timeline, step, frameId};
  assert(frameId);
  const snapshot = unwrap(await page.evaluate(async archiveId => {
    const response = await globalThis.godotPlayground.export_playtest_archive({archiveId});
    if (!response.ok) return response;
    const {file, ...details} = response.result;
    globalThis.snapshotFile = file;
    return {ok: true, result: {...details, file: {name: file.name, size: file.size}}};
  }, archiveId));
  assert.equal(snapshot.schema, 'godotai.playtest.archive-export/1');
  assert.deepEqual(snapshot.playhead, playhead);
  assert.deepEqual(snapshot.paths, openedLegacy.paths);
  assert.equal(snapshot.recordingRunId, recorded.run.runId);

  const resumed = unwrap(await call('resume_playtest_replay', {archiveId, ...playhead, runId}));
  assert.equal(resumed.parked.step, 5);
  assert.equal(resumed.parked.runId, runId);
  const reopened = unwrap(await page.evaluate(() => globalThis.godotPlayground.open_playtest_archive({file: globalThis.snapshotFile})));
  assert.equal(reopened.schema, 'godotai.playtest.archive-open/1');
  assert.notEqual(reopened.archiveId, archiveId);
  assert.deepEqual(reopened.paths, snapshot.paths);
  assert.equal(reopened.recordingRunId, snapshot.recordingRunId);
  assert.deepEqual(reopened.playhead, playhead);
  assert.equal(reopened.parked.frameId, frameId);
  assert.equal(reopened.parked.step, step);
  assert.notEqual(reopened.parked.runId, runId);
  assert.equal(reopened.verification.source.sha256, sought.verification.source.sha256);

  const saved = path.join(out, 'snapshot.godotrecord');
  const download = page.waitForEvent('download');
  await page.evaluate(() => {
    const url = URL.createObjectURL(globalThis.snapshotFile);
    const link = document.createElement('a');
    link.href = url;
    link.download = globalThis.snapshotFile.name;
    link.click();
  });
  await (await download).saveAs(saved);
  const before = await readPlaytestArchive(branched), after = await readPlaytestArchive(saved);
  try {
    assert.deepEqual(after.archive.paths(), before.archive.paths());
    assert.deepEqual(after.archive.assetEntries(), before.archive.assetEntries());
    assert.deepEqual(after.archive.header, before.archive.header);
    assert.equal(after.archive.project(), before.archive.project());
    assert.equal(before.archive.exportedPlayhead(), undefined);
    assert.deepEqual(after.archive.exportedPlayhead(), before.archive.frameTarget(timeline, step, frameId));
    for (const [route, at] of [['original', 4], [timeline, 4]]) {
      assert.deepEqual(after.archive.frameTarget(route, at), before.archive.frameTarget(route, at));
      assert.deepEqual(after.archive.feedbackAt(route, at, null), before.archive.feedbackAt(route, at, null));
      assert.equal(await after.archive.timelineDigest(route, at), await before.archive.timelineDigest(route, at));
    }
  } finally { before.close(); after.close(); }

  if (!(await control('dialog').evaluate(dialog => dialog.open))) await control('toggle').click();
  await control('file').setInputFiles(saved);
  await control('open').click();
  await page.waitForFunction(({archiveId, frameId}) => {
    const api = globalThis.godotPlayground, context = api.get_playtest_archive();
    const text = document.getElementById('playtest-evidence').textContent;
    return context.ok && context.result.archiveId !== archiveId && !document.getElementById('playtest-open').disabled
      && text && JSON.parse(text).frameId === frameId;
  }, {archiveId: reopened.archiveId, frameId}, {timeout: 90_000}).catch(async cause => {
    throw Error('Panel did not restore the exported frame: ' + await control('status').textContent(), {cause});
  });
  assert.equal(await control('path').inputValue(), timeline);

  // The manual preview stays parked while the user reads another route's data.
  // Neither export entry point may borrow the old route's position.
  const exportSelection = async () => unwrap(await page.evaluate(async () => {
    const api = globalThis.godotPlayground;
    const {archiveId} = api.get_playtest_archive().result;
    const response = await api.export_playtest_archive({archiveId});
    if (!response.ok) return response;
    globalThis.selectionFile = response.result.file;
    return {ok: true, result: response.result.playhead};
  }));
  const readFrame = async step => {
    await control('step').fill(String(step));
    await control('read').click();
    await page.waitForFunction(() => !document.getElementById('playtest-read').disabled);
    const evidence = JSON.parse(await control('evidence').textContent());
    assert.equal(evidence.timeline, 'original');
    assert.equal(evidence.step, step);
    return evidence;
  };
  await control('path').selectOption('original');
  assert.equal(await exportSelection(), null);
  const other = await readFrame(4);
  assert.notEqual(other.frameId, frameId);
  assert.deepEqual(await exportSelection(), {timeline: 'original', step: 4, frameId: other.frameId});
  const switched = path.join(out, 'switched.godotrecord');
  const switchedDownload = page.waitForEvent('download');
  await control('export').click();
  await (await switchedDownload).saveAs(switched);
  const switchedFile = await readPlaytestArchive(switched, {stateOnly: true});
  try {
    assert.deepEqual(switchedFile.archive.exportedPlayhead(), switchedFile.archive.frameTarget('original', 4, other.frameId));
  } finally { switchedFile.close(); }

  await readFrame(0);
  const initial = {timeline: 'original', step: 0, frameId: 'initial:' + snapshot.recordingRunId};
  assert.deepEqual(await exportSelection(), initial);
  const atStart = unwrap(await page.evaluate(() => globalThis.godotPlayground.open_playtest_archive({file: globalThis.selectionFile})));
  assert.equal(atStart.parked, null);
  assert.equal(atStart.verification, null);
  assert.deepEqual(atStart.playhead, initial);
  assert.deepEqual(await exportSelection(), initial);
  await writeFile(path.join(out, 'result.json'), JSON.stringify({snapshot, reopened}, null, 2) + '\n');
  console.log(JSON.stringify({paths: snapshot.paths.length, playhead, verifiedThrough: reopened.verification.verifiedThrough,
    fileBytes: snapshot.file.size, panelRestored: true}));
} finally {
  await context?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
