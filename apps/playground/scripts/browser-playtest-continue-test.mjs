import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const out = path.resolve(option('--out', '.artifacts/playtest-continue'));
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
const command = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 120_000 }));
await mkdir(out, { recursive: true });
const original = path.join(out, 'original.godotrecord');
const shared = path.join(out, 'shared.godotrecord');
const input = path.join(out, 'input.json');
const branchInput = path.join(out, 'branch-input.json');
const cut = 49;
const previousHead = 150;
const jump = { steps: 1, input: [{ action: 'jump', pressed: true }] };
await writeFile(input, JSON.stringify({ steps: [jump, { steps: 75 }, { steps: previousHead - 76 }] }));
await writeFile(branchInput, JSON.stringify({ steps: [jump, { steps: 7 }] }));
assert.equal(command('record', path.join(site, 'playtest/platform-template.json'), '--site', site, '--input', input, '--out', original,
  '--store-delta').committedThrough, previousHead);
const db = new DatabaseSync(original);
try {
  const note = db.prepare("INSERT INTO observations(path,step,kind,json) VALUES ('original',?,'feedback',?)");
  note.run(cut, '{"text":"retained feedback"}');
  note.run(cut + 1, '{"text":"old feedback at a reused step"}');
} finally { db.close(); }
const keeperCut = 72;
const keeper = command('branch', original, '--step', String(keeperCut), '--name', 'keeper', '--input', branchInput, '--out', shared);
assert.equal(keeper.committedThrough, keeperCut + 8);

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
const result = { cut, previousHead };
try {
  browser = await launchBrowser({ headless: true,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: origin(editor) });
  await page.addInitScript(() => {
    globalThis.continuations = { requests: [], receiptOnly: [], dropNext: false, lost: 0 };
    const drops = new WeakMap();
    const post = Worker.prototype.postMessage;
    const listen = Worker.prototype.addEventListener;
    Worker.prototype.postMessage = function (message, ...rest) {
      if (message?.op === 'continue-and-append-first' || message?.op === 'fork-and-append-first') {
        globalThis.continuations.requests.push({ archive: message.expectedArchiveId,
          fallback: message.fallback ?? message.path, frameId: message.head?.source.frameId ?? message.frameId });
        globalThis.continuations.receiptOnly.push(message.receiptOnly);
        if (globalThis.continuations.dropNext) {
          drops.set(this, message.id);
          globalThis.continuationWorker = this;
          globalThis.continuations.dropNext = false;
        }
      }
      return post.call(this, message, ...rest);
    };
    Worker.prototype.addEventListener = function (type, listener, ...rest) {
      return listen.call(this, type,
        type === 'message' && typeof listener === 'function' ? function (event) {
          if (drops.has(this) && event.data?.id === drops.get(this) && !event.data.error) {
            drops.delete(this);
            globalThis.continuations.lost++;
            return;
          }
          return listener.call(this, event);
        } : listener, ...rest);
    };
  });
  const control = name => page.locator('#playtest-' + name);
  const click = name => control(name).click();
  const panel = async () => { if (!(await control('dialog').evaluate(dialog => dialog.open))) await click('toggle'); };
  const status = text => page.waitForFunction(expected => document.querySelector('#playtest-status').textContent.includes(expected),
    text, { polling: 100, timeout: 120_000 }).catch(async error => {
    throw Error(await control('status').textContent() + '\n' + (await page.locator('#logs').textContent()).slice(-3000), { cause: error });
  });
  const workbenchReady = () => page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  const open = async file => {
    await panel();
    await control('file').setInputFiles(file);
    await click('open');
    await page.waitForFunction(() => !document.getElementById('playtest-open').disabled, undefined, { timeout: 60_000 });
    await status('归档已打开');
  };
  const copyLink = async () => {
    await click('feedback-link');
    await status('已复制');
    return page.evaluate(() => navigator.clipboard.readText());
  };
  const confirmReplacement = async accept => {
    const answer = page.waitForEvent('dialog', { timeout: 15_000 }).then(async dialog => {
      const prompt = dialog.message();
      if (accept) await dialog.accept();
      else await dialog.dismiss();
      assert.equal(dialog.type(), 'confirm');
      assert(prompt.includes('时间线「original」将从第 ' + (cut + 1) + ' 步起替换 ' + (previousHead - cut) + ' 帧'), prompt);
      assert(prompt.includes('删除 1 条后续反馈'), prompt);
    });
    await Promise.all([answer, click('continue-here')]);
  };
  const continueHere = async ({ occupied = false, declineFirst = false } = {}) => {
    await panel();
    await control('step').fill(String(cut));
    await click('restore');
    await status('已恢复第 ' + cut + ' 步');
    if (declineFirst) {
      await confirmReplacement(false);
      await status('已取消替换，原记录保留');
      assert.deepEqual(await page.evaluate(() => globalThis.continuations.requests), []);
    }
    if (occupied) await click('continue-here');
    else await confirmReplacement(true);
    await status('续玩已就绪');
  };
  const download = async name => {
    const event = page.waitForEvent('download', { timeout: 180_000 }); // The snapshot embeds the Web runtime.
    await click('export');
    const file = path.join(out, name + '.godotrecord');
    await (await event).saveAs(file);
    return file;
  };
  const read = async (file, check) => {
    const { archive, close } = await readPlaytestArchive(file);
    try { return await check(archive); }
    finally { close(); }
  };
  const browserFrame = position => page.evaluate(position => {
    const api = globalThis.godotPlayground;
    return api.read_playtest_frame({ archiveId: api.get_playtest_archive().result.archiveId, timeline: 'original', ...position });
  }, position);
  const play = async settled => {
    const requests = await page.evaluate(() => {
      globalThis.continuations.dropNext = true;
      return globalThis.continuations.requests.length;
    });
    await page.locator('#preview iframe').contentFrame().locator('canvas').focus();
    await page.keyboard.press('Space');
    await page.waitForFunction(requests => globalThis.continuations.requests.length > requests, requests);
    await panel();
    await click('finish');
    await status(settled);
    const details = JSON.parse(await control('evidence').textContent());
    assert.equal(details.reason, 'complete');
    return details;
  };

  await page.goto(origin(editor));
  await workbenchReady();
  await open(original);
  const retained = (await browserFrame({ step: cut })).result.frameId;
  const replacedId = (await browserFrame({ step: cut + 1 })).result.frameId;
  assert.equal(typeof retained, 'string');
  assert.equal(typeof replacedId, 'string');
  await control('step').fill(String(cut + 1));
  await click('replay-open');
  await status('回放页面已准备好');
  const retiredLink = await copyLink();
  assert.equal(new URLSearchParams(new URL(retiredLink).hash.slice(1)).get('frameId'), replacedId);
  await continueHere({ declineFirst: true });
  await panel();
  await click('cancel');
  await status('接管已取消，预览已停止');
  assert.deepEqual(await page.evaluate(() => globalThis.continuations.requests), []);
  const untouched = await download('cancelled');
  const originalHash = await read(original, archive => archive.timelineDigest('original', previousHead));
  assert.equal(await read(untouched, archive => archive.timelineDigest('original', previousHead)), originalHash);
  assert.equal(await read(untouched, archive => archive.observations('original').filter(note => note.kind === 'feedback').length), 2);
  console.log('Cancelled continuation before first input', { retainedThrough: previousHead });

  await continueHere();
  const replaced = await play('已续写当前时间线');
  assert.equal(replaced.timeline, 'original');
  assert.equal(replaced.keptBranch, false);
  assert.equal((await browserFrame({ frameId: retained })).result.step, cut);
  assert.equal((await browserFrame({ frameId: replacedId })).error.code, 'not_found');
  const newId = (await browserFrame({ step: cut + 1 })).result.frameId;
  assert.notEqual(newId, replacedId);
  await control('step').fill(String(cut + 1));
  await click('read');
  await status('正在查看第 ' + (cut + 1) + ' 步的记录');
  assert.equal(JSON.parse(await control('evidence').textContent()).frameId, newId);
  await control('feedback').fill('New frame feedback');
  await click('note');
  await status('已保存该帧反馈');
  await click('replay-open');
  await status('回放页面已准备好');
  const currentLink = await copyLink();
  const currentLinkParams = new URLSearchParams(new URL(currentLink).hash.slice(1));
  assert.equal(currentLinkParams.get('frameId'), newId);
  assert(currentLinkParams.get('recordingRunId'));
  const feedbackId = currentLinkParams.get('feedbackId');
  assert(feedbackId);
  await control('feedback').fill('Newer feedback on the same frame');
  await click('note');
  await status('已保存该帧反馈');
  const replacedFile = await download('replaced');
  await read(replacedFile, archive => {
    assert.deepEqual(archive.paths().map(item => item.id), ['original']);
    assert(replaced.committedThrough < previousHead);
    assert.equal(archive.paths()[0].through, replaced.committedThrough);
    assert.equal(archive.frames('original', cut + 1, cut + 1)[0].store.rider.contact, null);
    const notes = archive.observations('original');
    assert.deepEqual(notes.filter(note => note.kind === 'feedback').map(note => note.data.text),
      ['retained feedback', 'New frame feedback', 'Newer feedback on the same frame']);
    assert.equal(archive.feedbackAt('original', cut + 1, null).items[0].frameId, newId);
    const selected = archive.feedbackById('original', feedbackId);
    assert.equal(selected.frameId, newId);
    assert.equal(selected.text, 'New frame feedback');
    const replace = notes.filter(note => note.kind === 'head-replace');
    assert.equal(replace.length, 1);
    assert.equal(replace[0].step, cut);
    assert.equal(replace[0].data.restoredFrom, cut);
  });
  assert.equal(command('verify', replacedFile).through, replaced.committedThrough);
  assert.equal(command('frame', 'query', replacedFile, '--frame-id', retained).step, cut);
  assert.equal(command('frame', 'evidence', replacedFile, '--frame-id', newId).step, cut + 1);
  assert.throws(() => command('frame', 'query', replacedFile, '--frame-id', replacedId),
    error => JSON.parse(error.stderr).code === 'frame_unavailable');
  const destination = path.join(out, 'selected-feedback');
  const bundle = command('bundle-replay', replacedFile, '--feedback-id', feedbackId,
    '--preview-base', origin(preview), '--out', destination, '--before', '0', '--after', '0');
  const bundled = JSON.parse(await readFile(path.join(bundle.player, 'clip.json'), 'utf8'));
  assert.equal(bundled.range.anchor, cut + 1);
  assert.equal(bundled.feedback.feedbackId, feedbackId);
  assert.equal(bundled.feedback.text, 'New frame feedback');
  assert.equal(bundle.feedbackId, feedbackId);
  const mismatched = path.join(out, 'mismatched-feedback');
  assert.throws(() => command('bundle-replay', replacedFile, '--feedback-id', feedbackId, '--step', String(cut),
    '--preview-base', origin(preview), '--out', mismatched), error => JSON.parse(error.stderr).code === 'frame_unavailable');
  await assert.rejects(stat(mismatched), { code: 'ENOENT' });
  console.log('Replaced exclusive suffix after losing the write receipt', { through: replaced.committedThrough });

  await control('step').fill('1');
  await control('frame-id').fill(newId);
  await click('restore');
  await status('已恢复第 ' + (cut + 1) + ' 步');
  assert.equal(JSON.parse(await control('evidence').textContent()).frameId, newId);
  assert.equal(await control('step').inputValue(), String(cut + 1));
  await page.waitForFunction(() => !document.getElementById('playtest-seek').disabled);
  const previewFrame = await page.locator('#preview iframe').elementHandle();
  await page.evaluate(url => { location.hash = new URL(url).hash; }, retiredLink);
  await status('此帧已失效或不在所选时间线');
  assert(await previewFrame.evaluate(frame => frame === document.querySelector('#preview iframe')));
  for (const action of ['seek', 'restore']) {
    await control('frame-id').fill(replacedId);
    await click(action);
    await status('此帧已失效或不在所选时间线');
    await page.waitForFunction(action => !document.getElementById('playtest-' + action).disabled, action);
    assert(await previewFrame.evaluate(frame => frame === document.querySelector('#preview iframe')));
    assert.equal(JSON.parse(await control('evidence').textContent()).frameId, newId);
  }
  currentLinkParams.set('feedbackId', 'missing');
  await page.evaluate(hash => { location.hash = hash; }, currentLinkParams.toString());
  await status('此反馈已失效或不在所选时间线');
  assert(await previewFrame.evaluate(frame => frame === document.querySelector('#preview iframe')));
  await page.evaluate(url => { location.hash = new URL(url).hash; }, currentLink);
  await status('回放页面已准备好');
  assert.equal(JSON.parse(await control('evidence').textContent()).frameId, newId);
  assert.match(await control('replay-summary').textContent(), /New frame feedback$/);
  currentLinkParams.delete('feedbackId');
  currentLinkParams.delete('recordingRunId');
  await page.evaluate(hash => { location.hash = hash; }, currentLinkParams.toString());
  // Finishing during the first-write barrier can leave exactly one new frame.
  const playheadStatus = replaced.committedThrough === cut + 1 ? '原记录已核验到末尾' : '已核验并停在第 ' + (cut + 1) + ' 步';
  await status(playheadStatus);
  assert.equal(JSON.parse(await control('evidence').textContent()).frameId, newId);
  result.selectedFeedback = { feedbackId, bundleAnchor: bundled.range.anchor, localLink: true,
    missingFeedbackRejected: true, frameOnlyLinkStillOpens: true };
  await page.evaluate(() => history.replaceState(history.state, '', location.pathname + location.search));
  console.log('Rejected retired playback targets and reopened the live feedback target', { step: cut + 1 });

  await open(shared);
  await continueHere({ occupied: true });
  const branched = await play('已保留原路线并建立分支');
  assert.equal(branched.keptBranch, true);
  assert.notEqual(branched.timeline, 'original');
  const exported = await download('auto-branch');
  const traces = await page.evaluate(() => globalThis.continuations);
  assert.equal(traces.lost, 2);
  assert.equal(traces.requests.length, 4);
  assert.deepEqual(traces.receiptOnly, [false, true, false, true]);
  assert.deepEqual(traces.requests[0], traces.requests[1]);
  assert.deepEqual(traces.requests[2], traces.requests[3]);
  assert(traces.requests.every(request => request.frameId === retained));
  assert.equal(traces.requests[2].fallback, branched.timeline);
  const keeperDigest = await read(shared, archive => archive.timelineDigest('keeper', keeper.committedThrough));
  await read(exported, async archive => {
    assert.equal(await archive.timelineDigest('original', previousHead), originalHash);
    assert.equal(await archive.timelineDigest('keeper', keeper.committedThrough), keeperDigest);
    const timeline = archive.paths().find(item => item.id === branched.timeline);
    assert.equal(timeline.parent, 'original');
    assert.equal(timeline.cut, cut);
    assert.equal(archive.frames(timeline.id, cut + 1, cut + 1)[0].store.rider.contact, null);
    assert.equal(archive.observations(timeline.id).filter(note => note.kind === 'branch-origin').length, 1);
  });

  // Verify all original inputs on each reopened timeline, even when checkpoint seek is the default.
  await page.goto(origin(editor) + '/?playtestCheckpointSeek=0');
  await workbenchReady();
  await panel();
  await click('recover-list');
  await status('请选择本地归档');
  await control('local').selectOption(traces.requests[2].archive);
  await click('recover');
  await status('已打开最后一次提交的数据');
  for (const [timeline, last] of [['original', previousHead], ['keeper', keeper.committedThrough],
    [branched.timeline, branched.committedThrough]]) {
    const frameId = await read(exported, archive => archive.frameTarget(timeline, last).frameId);
    await control('path').selectOption(timeline);
    await control('step').fill(String(last));
    await click('seek');
    await page.waitForFunction(({ last, frameId }) => {
      const evidence = JSON.parse(document.querySelector('#playtest-evidence').textContent || '{}');
      return evidence.step === last && evidence.frameId === frameId
        && document.querySelector('#playtest-status').textContent.includes('原记录已核验到末尾');
    }, { last, frameId }, { timeout: 60_000 });
  }
  await page.evaluate(url => history.replaceState(history.state, '', url), currentLink);
  await page.reload();
  await status('回放页面已准备好');
  assert.equal(JSON.parse(await control('evidence').textContent()).frameId, newId);
  assert.match(await control('replay-summary').textContent(), /New frame feedback$/);

  const wrongRecording = path.join(out, 'wrong-recording.godotrecord');
  await copyFile(replacedFile, wrongRecording);
  const mismatchedHeader = new DatabaseSync(wrongRecording);
  try { mismatchedHeader.exec("UPDATE header SET json=json_set(json,'$.recordingRun.runId','unrelated-recording') WHERE id=1"); }
  finally { mismatchedHeader.close(); }
  const recipient = await browser.newContext();
  try {
    const sharedPage = await recipient.newPage();
    const sharedControl = name => sharedPage.locator('#playtest-' + name);
    // A recipient may be importing a complete build in a background browser context.
    // Poll the status independently of the preview's animation frames.
    const sharedStatus = message => sharedPage.waitForFunction(expected =>
      document.querySelector('#playtest-status').textContent.includes(expected), message, { polling: 100, timeout: 120_000 }).catch(async error => {
      throw Error('Expected ' + message + ', received ' + await sharedControl('status').textContent(), { cause: error });
    });
    const archiveId = () => sharedPage.evaluate(() => globalThis.godotPlayground?.get_playtest_archive().result?.archiveId ?? null);
    const importFile = async file => {
      await sharedControl('file').setInputFiles(file);
      await sharedControl('open').click();
    };
    await sharedPage.goto(currentLink);
    await sharedStatus('请选择并打开包含此反馈的试玩归档');
    assert.equal(await archiveId(), null);
    await importFile(wrongRecording);
    await sharedStatus('录制身份与分享链接不符');
    assert.equal(await archiveId(), null);
    await importFile(replacedFile);
    await sharedStatus('回放页面已准备好');
    assert.match(await sharedControl('replay-summary').textContent(), /New frame feedback$/);
    const importedId = await archiveId();
    assert(importedId);
    assert.notEqual(importedId, new URLSearchParams(new URL(currentLink).hash.slice(1)).get('playtest-archive'));
    await sharedPage.reload();
    await sharedStatus('回放页面已准备好');
    assert.equal(await archiveId(), importedId);
    assert.match(await sharedControl('replay-summary').textContent(), /New frame feedback$/);
    const importedPreview = await sharedPage.locator('#preview iframe').elementHandle();
    const missing = new URLSearchParams(new URL(currentLink).hash.slice(1));
    missing.set('feedbackId', 'not-in-shared-file');
    await sharedPage.evaluate(hash => { location.hash = hash; }, missing.toString());
    await sharedStatus('请选择并打开包含此反馈的试玩归档');
    await importFile(replacedFile);
    await sharedStatus('此反馈已失效或不在所选时间线');
    assert.equal(await archiveId(), importedId);
    assert(await importedPreview.evaluate(frame => frame === document.querySelector('#preview iframe')));
    await sharedPage.evaluate(() => history.replaceState(history.state, '', location.pathname + location.search));
    await sharedPage.reload();
    await sharedPage.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
    await sharedControl('toggle').click();
    await importFile(replacedFile);
    await sharedStatus(playheadStatus);
    assert.equal(JSON.parse(await sharedControl('evidence').textContent()).frameId, newId);
    assert.notEqual(await archiveId(), importedId);
    await sharedPage.evaluate(url => history.replaceState(history.state, '', url), currentLink);
    await sharedPage.reload();
    await sharedStatus('找到多个匹配副本');
    assert.equal(await archiveId(), null);
    result.portableFeedbackLink = { isolatedBrowserContext: true, importedId, differentLocalId: true,
      resolvedOnReload: true, rejectedWrongRecording: true, unmatchedImportPreservedPreview: true, ambiguousCopiesNeedSelection: true };
  } finally { await recipient.close(); }

  const hostContinue = async input => page.evaluate(input => {
    const api = globalThis.godotPlayground;
    const { archiveId } = api.get_playtest_archive().result;
    const controller = new AbortController();
    const pending = { controller, reply: undefined };
    globalThis.hostTakeover = pending;
    void api.continue_playtest_from_frame({ archiveId, timeline: 'original', ...input }, controller.signal)
      .then(reply => { pending.reply = reply; });
    return archiveId;
  }, input);
  const hostReply = async () => (await page.waitForFunction(() => globalThis.hostTakeover.reply, undefined, { polling: 100, timeout: 120_000 })).jsonValue();
  const hostReady = async text => {
    const observed = await page.waitForFunction(text => globalThis.hostTakeover.reply
      || !document.getElementById('playtest-dialog').open && document.getElementById('playtest-status').textContent.includes(text),
    text, { polling: 100, timeout: 120_000 });
    const ready = await observed.jsonValue();
    assert.equal(ready, true, JSON.stringify(ready));
  };
  const hostInput = async () => {
    await page.locator('#preview iframe').contentFrame().locator('canvas').focus();
    await page.keyboard.press('Space');
  };
  const finishHostCapture = async (reasons = ['complete']) => {
    await panel();
    await click('finish');
    await status('录制结束');
    const details = JSON.parse(await control('evidence').textContent());
    assert(reasons.includes(details.reason), JSON.stringify(details));
    assert.equal(details.committedThrough, details.acceptedThrough);
  };

  await open(shared);
  const hostArchiveId = await hostContinue({ step: cut, mode: 'replace' });
  await hostReady('续玩已就绪');
  const pendingHost = await page.evaluate(({ archiveId, step }) => {
    const api = globalThis.godotPlayground;
    return api.continue_playtest_from_frame({ archiveId, timeline: 'original', step, mode: 'fork' });
  }, { archiveId: hostArchiveId, step: cut });
  assert.equal(pendingHost.error.code, 'busy');
  assert.equal(await page.evaluate(() => globalThis.hostTakeover.reply), undefined);
  await page.evaluate(() => globalThis.hostTakeover.controller.abort());
  assert.equal((await hostReply()).error.code, 'cancelled');
  await status('接管已取消，预览已停止');
  assert.equal(await page.evaluate(() => globalThis.continuations.requests.length), 0);

  await hostContinue({ frameId: retained, mode: 'replace' });
  await hostReady('续玩已就绪');
  await page.evaluate(() => { globalThis.continuations.dropNext = true; });
  await hostInput();
  await page.waitForFunction(() => globalThis.continuations.lost === 1);
  await page.evaluate(() => {
    globalThis.hostTakeover.controller.abort();
    globalThis.continuationWorker.dispatchEvent(new Event('messageerror'));
  });
  const fallback = await hostReply();
  assert.equal(fallback.ok, true, JSON.stringify(fallback));
  assert.deepEqual(fallback.result, { schema: 'godotai.playtest.continuation/1', archiveId: hostArchiveId,
    runId: fallback.result.runId, source: { timeline: 'original', step: cut, frameId: retained }, mode: 'replace',
    recovery: { basis: 'declared-checkpoint', coverage: 'declared-runtime-state', step: cut, restoredFrom: cut },
    timeline: fallback.result.timeline, keptBranch: true, retentionSeconds: 0, range: { first: 0, last: cut + 1 } });
  assert.equal(typeof fallback.result.runId, 'string');
  assert.notEqual(fallback.result.timeline, 'original');
  const hostWrites = await page.evaluate(() => globalThis.continuations.requests);
  assert.deepEqual(hostWrites, [hostWrites[0], hostWrites[0]]);
  assert.equal(hostWrites[0].fallback, fallback.result.timeline);
  await finishHostCapture(['complete', 'queue-capacity']);
  const hostFallbackFile = await download('host-fallback');
  await read(hostFallbackFile, async archive => {
    assert.equal(await archive.timelineDigest('original', previousHead), originalHash);
    assert.equal(await archive.timelineDigest('keeper', keeper.committedThrough), keeperDigest);
    assert.deepEqual(archive.paths().map(item => item.id), [fallback.result.timeline, 'keeper', 'original']);
    assert.equal(archive.observations(fallback.result.timeline).filter(note => note.kind === 'branch-origin').length, 1);
  });

  await open(original);
  await hostContinue({ step: cut, mode: 'replace', retentionSeconds: 0 });
  await hostReady('续玩已就绪');
  await hostInput();
  const hostReplace = await hostReply();
  assert.equal(hostReplace.ok, true, JSON.stringify(hostReplace));
  assert.equal(hostReplace.result.timeline, 'original');
  assert.equal(hostReplace.result.keptBranch, false);
  assert.equal(hostReplace.result.retentionSeconds, 0);
  assert.equal(hostReplace.result.range.last, cut + 1);
  await finishHostCapture();

  const rolling = path.join(out, 'host-rolling.godotrecord');
  const rollingInput = path.join(out, 'rolling-input.json');
  await writeFile(rollingInput, JSON.stringify({ steps: Array.from({ length: 5 }, () => ({ steps: 104 })) }));
  assert.equal(command('record', path.join(site, 'playtest/native-template.json'), '--site', site, '--input', rollingInput,
    '--out', rolling, '--store-delta').committedThrough, 520);
  await writeFile(rollingInput, JSON.stringify({ steps: [{ steps: 104 }] }));
  const rolled = command('step', rolling, '--input', rollingInput, '--retain-seconds', '10');
  const rollingFirst = await read(rolling, archive => archive.visibleStartFor('original'));
  assert(rollingFirst > 0);
  await open(rolling);
  await hostContinue({ step: rolled.committedThrough, mode: 'fork', retentionSeconds: 30 });
  await hostReady('分支已就绪');
  await hostInput();
  const hostFork = await hostReply();
  assert.equal(hostFork.ok, true, JSON.stringify(hostFork));
  assert.equal(hostFork.result.keptBranch, true);
  assert.equal(hostFork.result.retentionSeconds, 30);
  assert.deepEqual(hostFork.result.range, { first: rollingFirst, last: rolled.committedThrough + 1 });
  await finishHostCapture();
  result.hostContinuation = { cancelledBeforeInput: true, receiptRecoveredAfterAbort: true, replacedInPlace: true,
    fallback: fallback.result.timeline, fork: hostFork.result.timeline, range: hostFork.result.range };
  console.log('Verified host continuation against committed timelines', result.hostContinuation);

  const legacyFile = path.join(out, 'without-frame-ids.godotrecord');
  await copyFile(original, legacyFile);
  const legacyDb = new DatabaseSync(legacyFile);
  try { legacyDb.exec('DROP TABLE frame_ids'); }
  finally { legacyDb.close(); }
  await open(legacyFile);
  await control('step').fill(String(cut));
  await click('restore');
  await status('已恢复第 ' + cut + ' 步');
  await page.waitForFunction(() => !document.getElementById('playtest-takeover').disabled);
  assert(await control('continue-here').isDisabled());
  assert(await control('continue-hint').isVisible());
  await click('takeover');
  await status('分支已就绪');
  await finishHostCapture();

  // Completed strict branches can fork both before and after their cut.
  const counter = JSON.parse(await readFile(path.join(site, 'playtest/native-template.json'), 'utf8'));
  counter.files['/src/Counter.ts'] = counter.files['/src/Counter.ts']
    .replace('version: 1, stateVersion:', "version: 2, archiveProtocol: 9, storeHistoryMode: 'dense', stateVersion:")
    .replace("historyRequirement: 'diagnostic'", 'historyRequirement: { commits: 3 }');
  const project = path.join(out, 'strict-counter.json');
  const strictFile = path.join(out, 'strict-rolling.godotrecord');
  await writeFile(project, JSON.stringify(counter));
  command('record', project, '--site', site, '--input', rollingInput, '--out', strictFile);
  const strictDb = new DatabaseSync(strictFile);
  try { strictDb.exec("UPDATE header SET json=json_set(json,'$.retentionSteps',600) WHERE id=1"); }
  finally { strictDb.close(); }
  await open(strictFile);
  await control('frame-id').fill((await browserFrame({ step: 0 })).result.frameId);
  assert(await control('create-branch').isDisabled());
  await control('step').fill('0');
  assert(await control('create-branch').isDisabled());
  await control('step').fill('2');
  await control('branch-name').fill('child');
  await click('create-branch');
  await status('创建分支 child');
  const checkout = await page.evaluate(() => {
    const api = globalThis.godotPlayground;
    return api.checkout_playtest_branch({ archiveId: api.get_playtest_archive().result.archiveId, timeline: 'child' });
  });
  assert(checkout.ok, JSON.stringify(checkout));
  assert.equal(checkout.result.parked.step, 2);
  assert.equal(JSON.parse(await control('evidence').textContent()).restoredFrom, 2);
  const restoreStrict = async (timeline, step) => {
    await control('path').selectOption(timeline);
    await control('step').fill(String(step));
    await click('restore');
    await status('已恢复第 ' + step + ' 步');
    await page.waitForFunction(() => !document.getElementById('playtest-restore').disabled);
  };
  for (const [timeline, step] of [['original', 3], ['child', 1], ['child', 2], ['original', 3]]) {
    await restoreStrict(timeline, step);
    for (const name of ['takeover', 'fork-current', 'create-branch'])
      assert(await control(name).isEnabled(), name);
    assert.equal(await control('continue-here').isVisible(), timeline === 'child');
    assert.equal(await control('continue-here').isEnabled(), timeline === 'child' && step >= 2);
  }
  assert(await control('takeover').isVisible());
  await click('takeover');
  await status('分支已就绪');
  await finishHostCapture();

  // CLI branches from the child's own suffix. The workbench must also preserve it after a lost first ACK.
  const childFile = path.join(out, 'strict-child.godotrecord');
  const grandFile = path.join(out, 'strict-grand.godotrecord');
  const child = command('branch', strictFile, '--step', '2', '--name', 'child', '--input', rollingInput, '--out', childFile);
  assert.equal(child.committedThrough, 106);
  const sourceHash = await read(childFile, archive => archive.timelineDigest('child', 106));
  const nested = command('branch', childFile, '--timeline', 'child', '--step', '4', '--name', 'nested',
    '--input', rollingInput, '--out', grandFile);
  assert.equal(nested.committedThrough, 108);
  const checkNested = (file, name, expectedCount) => read(file, async archive => {
    assert.equal(archive.paths().length, 3);
    const head = archive.paths().find(p => p.id === name);
    assert.equal(head.parent, 'child');
    assert.equal(head.cut, 4);
    assert.equal(archive.frameTarget(name, head.through).frame.store.count, expectedCount);
    assert.equal(archive.frameTarget(name, 4).frameId, archive.frameTarget('child', 4).frameId);
    assert.notEqual(archive.frameTarget(name, 5).frameId, archive.frameTarget('child', 5).frameId);
    assert.equal(await archive.timelineDigest('child', 106), sourceHash);
  });
  await checkNested(grandFile, 'nested', 0);
  assert.equal(await read(childFile, archive => archive.paths().length), 2);
  const interrupted = new DatabaseSync(grandFile);
  try { interrupted.exec("UPDATE paths SET state='interrupted' WHERE id='child'"); }
  finally { interrupted.close(); }
  await open(grandFile);
  for (const step of [3, 4, 106]) {
    await restoreStrict('child', step);
    assert(await control('takeover').isDisabled());
    assert.equal(await control('continue-here').isEnabled(), step >= 4);
  }
  await open(childFile);
  const start = await page.evaluate(() => globalThis.continuations.requests.length);
  const selection = { timeline: 'child', step: 4, mode: 'fork' };
  await hostContinue(selection);
  await hostReady('分支已就绪');
  await page.evaluate(() => globalThis.hostTakeover.controller.abort());
  assert.equal((await hostReply()).error.code, 'cancelled');
  await status('接管已取消，预览已停止');
  await hostContinue(selection);
  await hostReady('分支已就绪');
  const lost = await page.evaluate(() => {
    globalThis.continuations.dropNext = true;
    return globalThis.continuations.lost;
  });
  await hostInput();
  await page.waitForFunction(count => globalThis.continuations.lost > count, lost);
  await page.evaluate(() => globalThis.continuationWorker.dispatchEvent(new Event('messageerror')));
  const recovered = await hostReply();
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.result.source.timeline, 'child');
  assert.equal(recovered.result.retentionSeconds, 0);
  const writes = await page.evaluate(() => globalThis.continuations);
  assert.deepEqual(writes.receiptOnly.slice(start), [false, true]);
  assert.deepEqual(writes.requests.slice(start), [writes.requests[start], writes.requests[start]]);
  assert.equal(writes.requests[start].fallback, recovered.result.timeline);
  await finishHostCapture(['complete', 'queue-capacity']);
  await checkNested(await download('strict-recovered'), recovered.result.timeline, 1);
  result.strictNested = { cli: true, cancelledBeforeInput: true, recoveredFirstWrite: true };

  Object.assign(result, { cancelledBeforeInput: true, replacedThrough: replaced.committedThrough,
    automaticBranch: branched.timeline, branchThrough: branched.committedThrough, receiptsRecovered: traces.lost,
    reopenedTimelinesVerified: 3, frameIdentity: { retained, replaced: replacedId, current: newId, feedbackVerified: true },
    frameNavigation: { restoredById: cut + 1, soughtFromFeedbackLink: cut + 1, openedLinkOnStartup: true,
      retiredTargetsPreservedPreview: true, takeoversGuarded: true } });
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}

await writeFile(path.join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
