import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const jolt = process.argv.includes('--jolt');
const withoutSolver = process.argv.includes('--without-solver');
const godot = option('--godot');
const site = path.resolve(option('--site', 'apps/playground/dist'));
const release = JSON.parse(await readFile(path.join(site, 'engine-release.json'), 'utf8'));
const solverPatch = jolt ? 'godotjs-playtest-jolt-v1' : 'godotjs-playtest-physics-2d-v1';
assert.equal(release.build?.engineRecipe?.patches?.some(patch => patch.patchId === solverPatch) ?? false, !withoutSolver,
  withoutSolver ? 'Use an ordinary build to test input replay fallback' : 'Build this test site with --experimental-playtest-physics');
const output = path.resolve(option('--out', jolt ? '.artifacts/playtest-jolt' : '.artifacts/playtest-joints'));
await mkdir(output, { recursive: true });
const editor = createStaticServer(site), preview = createStaticServer(site);
const origin = server => 'http://127.0.0.1:' + server.address().port;
const serve = editor.listeners('request')[0];
editor.removeAllListeners('request');
editor.on('request', (request, response) => {
  if (request.url === '/preview-config.json') {
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(preview) }));
  } else serve(request, response);
});
await Promise.all([editor, preview].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
const report = { releaseId: release.id, solver: withoutSolver ? null : solverPatch, checks: [], errors: [] };
const execute = promisify(execFile);
const cli = async (...args) => JSON.parse((await execute(process.execPath,
  [fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url)), ...args])).stdout);
let browser;
try {
  browser = await launchBrowser({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  report.browser = browser.version();
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
  page.on('pageerror', error => report.errors.push(error.message));
  await page.addInitScript(jolt => {
    globalThis.jointCommands = [];
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (message, ...rest) {
      if (message?.type === 'project-command' && message.data?.channel === 'godotai.playtest/1') {
        const { command, step, frames, native, frame } = message.data;
        globalThis.jointCommands.push({ command, step: step ?? frame?.step, first: frames?.[0]?.step, native });
        if (command === 'restore-checkpoint' && frame.step === globalThis.corruptJointFrame) {
          const native = { ...frame.native };
          if (jolt && globalThis.corruptJoltLayout) {
            const fields = native.solver.split(':');
            const bytes = atob(fields[3]);
            fields[3] = btoa('\x00' + bytes.slice(1));
            native.solver = fields.join(':');
          } else if (jolt) native.left = { ...native.left, x: native.left.x + 0.25 };
          else {
            const invalid = JSON.parse(native.solver);
            invalid[1][0][7] += 20;
            native.solver = JSON.stringify(invalid);
          }
          message = { ...message, data: { ...message.data, frame: { ...frame, native } } };
        }
      }
      return post.call(this, message, ...rest);
    };
  }, jolt);
  const input = name => page.locator('#playtest-' + name);
  const press = name => input(name).click();
  const canvas = page.locator('#preview iframe').contentFrame().locator('canvas');
  const panel = async () => { if (!await input('dialog').evaluate(dialog => dialog.open)) await press('toggle'); };
  const status = (value, timeout = 45_000) => page.waitForFunction(value =>
    document.querySelector('#playtest-status').textContent.includes(value), value, { timeout }).catch(async error => {
    throw Error('Expected ' + value + ', got ' + await input('status').textContent() + '\n'
      + (await page.locator('#logs').textContent()).slice(-5000), { cause: error });
  });
  const step = value => input('step').fill(String(value));
  const evidence = async () => JSON.parse(await input('evidence').textContent());
  const commands = () => page.evaluate(() => globalThis.jointCommands);
  const clearCommands = () => page.evaluate(() => { globalThis.jointCommands = []; });
  const reached = at => page.waitForFunction(at => globalThis.__playgroundWorkbench.inspect().events.some(event =>
    event.kind === 'frame' && event.frame?.step >= at), at);
  const exportTo = async filename => {
    const downloading = page.waitForEvent('download');
    await press('export');
    await (await downloading).saveAs(filename);
    await status('已导出试玩归档');
  };
  const check = (name, details = {}) => {
    report.checks.push({ name, ...details });
    console.log(name, details);
  };

  await page.goto(origin(editor));
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  if (jolt && withoutSolver) {
    // Ordinary Full builds ship the editable project without the experimental solver button.
    await page.locator('#import').setInputFiles(path.join(site, 'playtest/jolt-template.json'));
    await page.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().project.files['/src/JoltRig.ts']);
    await panel();
  } else {
    await panel();
    await press(jolt ? 'jolt-template' : 'joint-template');
    await status('模板已打开');
  }
  await press('record');
  await status('正在录制。', 90_000);
  await canvas.focus();
  await page.keyboard.press('Space', { delay: 70 });
  await reached(14);
  await page.keyboard.press('ArrowRight', { delay: 60 });
  await reached(72);
  await panel();
  await press('finish');
  await status('录制结束');
  const original = path.join(output, 'joint-original.godotrecord');
  await exportTo(original);
  const recorded = await readPlaytestArchive(original);
  let cut, moving, following, through, pushed;
  try {
    const { archive } = recorded;
    assert.equal(archive.schemaVersion, 7);
    const project = JSON.parse(archive.project());
    assert.match(project.files['/src/App.tsx'], /@godot-js\/react\/game/);
    assert(project.files['/src/Driver.ts']);
    assert.equal(project.files['/src/Playtest.ts'], undefined);
    through = archive.paths().find(timeline => timeline.id === 'original').through;
    const frames = archive.frames('original', 1, Math.min(72, through));
    const latched = frames.find(frame => frame.store.phase === 'latched' && frame.held.length === 0);
    assert(latched?.native.left.frozen && latched.native.right.frozen && latched.native.pin);
    assert.equal(archive.header.initial.native.pin, null);
    if (!jolt) assert.notEqual(latched.native.left.x, archive.header.initial.native.left.x);
    cut = latched.step;
    assert.equal(archive.header.contract.checkpointTakeover === true, !withoutSolver);
    if (withoutSolver) assert(frames.every(frame => frame.native.solver === undefined));
    pushed = frames.find(frame => frame.store.phase === 'moving');
    moving = frames.find(frame => {
      if (withoutSolver) return frame.assertions.driven;
      if (!frame.assertions.driven || !frame.native.solver) return false;
      if (jolt) {
        if (!/^jolt-v1:[0-9a-f]{64}:1:/.test(frame.native.solver)) return false;
        // The fixture has one PointConstraint. Its three accumulated impulse
        // components are the last fields of Jolt's version-one payload.
        const impulses = Buffer.from(frame.native.solver.split(':')[3], 'base64').subarray(-12);
        return [0, 4, 8].some(offset => Math.abs(impulses.readFloatLE(offset)) > 0);
      }
      const [, , joints, contacts] = JSON.parse(frame.native.solver);
      return joints[0]?.slice(7, 9).some(impulse => Math.abs(impulse) > 0)
        && contacts.some(pair => pair[8].some(contact => contact[6] > 0));
    });
    assert(pushed && moving && moving.step < through, 'Recording needs a warm pin and a warm contact in the same frame'
      + (jolt ? ' · ' + JSON.stringify({ capture: frames.filter(frame => frame.native.solver).length,
        contacts: frames.filter(frame => frame.native.solver?.split(':')[2] === '1').length,
        driven: frames.filter(frame => frame.assertions.driven).length }) : ''));
    [following] = archive.frames('original', moving.step + 1, moving.step + 1);
    assert.notEqual(moving.native.right.y, latched.native.right.y);
    assert(frames.some(frame => !frame.native.left.frozen && Math.abs(frame.native.left.spin) > 0));
  } finally { recorded.close(); }
  report.recovery = { latched:cut, moving:moving.step, through };
  check('joint transfers native motion from the pushed body', { latch: cut, push: pushed.step, moving: moving.step, through });

  await step(cut);
  await clearCommands();
  await press('restore');
  const replayFrozen = jolt && withoutSolver;
  if (replayFrozen) {
    await status('已核验并停在第 ' + cut + ' 步');
    assert.equal((await evidence()).restoredFrom, undefined);
    assert.equal((await commands()).find(item => item.command === 'source')?.first, 1);
    await clearCommands();
  } else {
    await status('已恢复第 ' + cut + ' 步');
    assert.equal((await evidence()).restoredFrom, cut);
    assert((await commands()).some(item => item.command === 'restore-checkpoint'));
    assert(!(await commands()).some(item => item.command === 'prepare'));
  }
  await press('resume');
  await status(replayFrozen ? '原记录已核验到末尾' : '已核验第 ' + (cut + 1) + '–' + through + ' 步');
  assert.equal((await evidence()).step, through);
  const resumed = await commands();
  assert.equal(resumed.find(item => item.command === 'source').first, cut + 1);
  assert(!resumed.some(item => item.command === 'prepare'));
  check(replayFrozen ? 'frozen Jolt rig resumes after verifying the input prefix'
    : 'frozen joint checkpoint restores without replaying the prefix', { from: cut, through });

  await panel();
  await step(cut);
  await clearCommands();
  await press('view');
  await status('正在浏览第 ' + cut + ' 步');
  const frozenImage = await canvas.screenshot();
  await input('view-slider').fill(String(moving.step));
  await status('正在浏览第 ' + moving.step + ' 步');
  const shown = (await commands()).find(item => item.command === 'view-frame' && item.step === moving.step);
  assert.deepEqual(shown?.native, moving.native);
  assert.notDeepEqual(await canvas.screenshot(), frozenImage);
  assert(!(await commands()).some(item => item.command === 'restore-checkpoint'));
  await clearCommands();
  await press('restore');
  if (withoutSolver) {
    await status('已核验并停在第 ' + moving.step + ' 步');
    const fallback = await commands();
    assert(fallback.some(item => item.command === 'prepare'));
    assert.equal(fallback.find(item => item.command === 'source')?.first, 1);
    const readback = await evidence();
    assert.equal(readback.restoredFrom, undefined);
    assert.deepEqual(readback.native, moving.native);
    report.recovery.replayedFrom = fallback.find(item => item.command === 'source').first;
    check('moving rig replays original input when the solver is unavailable', { step: moving.step });
  } else {
    await status('已恢复第 ' + moving.step + ' 步');
    const restored = await commands();
    assert(restored.some(item => item.command === 'restore-checkpoint'));
    assert(!restored.some(item => item.command === 'prepare' || item.command === 'source'));
    assert.deepEqual((await evidence()).native, moving.native);
    report.recovery.restoredFrom = moving.step;
    check('fresh run restores a warm joint and contact directly', { step: moving.step });

    await page.waitForFunction(() => !document.querySelector('#playtest-restore').disabled);
    const archiveId = await page.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.archiveId);
    const previousFrame = await page.locator('#preview iframe').elementHandle();
    await clearCommands();
    const failed = await page.evaluate(async ({ archiveId, badStep }) => {
      globalThis.corruptJointFrame = badStep;
      try { return await globalThis.godotPlayground.restore_playtest_checkpoint({ archiveId, timeline: 'original', step: badStep }); }
      finally { globalThis.corruptJointFrame = undefined; }
    }, { archiveId, badStep: following.step });
    assert.equal(failed.ok, true, JSON.stringify(failed));
    assert.equal(failed.result.restoredFrom, null);
    assert.equal(failed.result.parked.step, following.step);
    const failedCommands = await commands();
    assert(failedCommands.some(command => command.command === 'restore-checkpoint'));
    assert(failedCommands.some(command => command.command === 'prepare'));
    assert(!await previousFrame.evaluate(frame => frame.isConnected));
    assert.deepEqual((await evidence()).native, following.native);
    report.recovery.refusedAt = failed.result.parked.step;
    check('failed native restore falls back to verified input replay', { step: following.step });

    if (jolt) {
      const malformed = await page.evaluate(async ({ archiveId, badStep }) => {
        globalThis.corruptJoltLayout = true;
        globalThis.corruptJointFrame = badStep;
        try { return await globalThis.godotPlayground.restore_playtest_checkpoint({ archiveId, timeline: 'original', step: badStep }); }
        finally { globalThis.corruptJoltLayout = globalThis.corruptJointFrame = undefined; }
      }, { archiveId, badStep: following.step });
      assert.equal(malformed.ok, true, JSON.stringify(malformed));
      assert.equal(malformed.result.restoredFrom, null);
      assert.equal(malformed.result.parked.step, following.step);
      assert.deepEqual((await evidence()).native, following.native);
      report.recovery.layoutRejected = true;
      check('invalid Jolt layout is recovered by input replay', { step: following.step });
    }

    const replayFrame = await page.locator('#preview iframe').elementHandle();
    const recovered = await page.evaluate(({ archiveId, target }) =>
      globalThis.godotPlayground.restore_playtest_checkpoint({ archiveId, timeline: 'original', step: target }),
    { archiveId, target: following.step });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.result.restoredFrom, following.step);
    assert(!await replayFrame.evaluate(frame => frame.isConnected));
    assert.deepEqual((await evidence()).native, following.native);
    check('active joint and contact restore in a fresh Worker', { step: following.step });

    const continued = await page.evaluate(({ archiveId, parked }) => globalThis.godotPlayground.resume_playtest_replay({
      archiveId, timeline: 'original', ...parked,
    }), { archiveId, parked: recovered.result.parked });
    assert.equal(continued.ok, true, JSON.stringify(continued));
    assert.equal(continued.result.verification.verifiedThrough, through);
    check('restoration verifies the remaining solver steps', { through });

    const compact = path.join(output, 'active-joint-and-contact.godotrecord');
    const excerpt = await cli('extract', original, '--from', String(moving.step), '--to', String(through), '--out', compact);
    assert.equal(excerpt.restoredFrom, moving.step);
    assert.equal(excerpt.verifiedThrough, through);
    assert.equal(excerpt.clip.replayPrefix, undefined);
    const verified = await cli('verify', compact, '--step', String(through));
    assert.equal(verified.original?.restoredFrom, moving.step);
    assert.equal(verified.through, through);
    report.recovery.verifiedThrough = verified.through;
    check('trimmed archive verifies its suffix from an active native checkpoint', { first: moving.step, through });
    if (godot) {
      const [full, cold] = await Promise.all([
        cli('verify', original, '--godot', godot, '--step', String(through), '--restore-from', String(moving.step)),
        cli('verify', compact, '--godot', godot, '--step', String(through)),
      ]);
      assert.equal(full.execution.backend, 'native');
      assert.equal(full.checkpoint.from, moving.step);
      assert.equal(full.checkpoint.matched, true);
      assert.equal(cold.execution.backend, 'native');
      assert.equal(cold.original.restoredFrom, moving.step);
      assert.equal(cold.through, through);
      check('native Godot exactly verifies the Web archive and its prefix-free clip', { first: moving.step, through });
    }

    await panel();
    await step(moving.step);
    await clearCommands();
    await press('restore');
    await status('已恢复第 ' + moving.step + ' 步');
    await press('takeover');
    await status('分支已就绪');
    assert(!(await commands()).some(item => item.command === 'source' || item.command === 'prepare'));
    await page.waitForFunction(() => document.querySelectorAll('#preview iframe').length === 1);
    await canvas.focus();
    await page.keyboard.press('ArrowRight', { delay: 75 });
    await page.waitForFunction(step => globalThis.__playgroundWorkbench.inspect().events.some(event =>
      event.kind === 'started-branch' && event.step === step), moving.step);
    await panel();
    await press('finish');
    await status('录制结束');
    const branchFile = path.join(output, 'joint-branch.godotrecord');
    await exportTo(branchFile);
    const branched = await readPlaytestArchive(branchFile);
    try {
      const { archive } = branched;
      const branch = archive.paths().find(timeline => timeline.parent === 'original');
      assert.equal(branch.cut, moving.step);
      const [first] = archive.frames(branch.id, following.step, following.step);
      assert.equal(first.store.phase, 'moving');
      assert(first.input.some(edge => edge.action === 'push' && edge.pressed));
      assert.deepEqual(first.native, following.native);
      const reports = archive.observations('original', 0).filter(entry => entry.kind === 'replay-result').map(entry => entry.data);
      assert(reports.some(entry => entry.outcome === 'suffix-verified' && entry.verifiedThrough === through));
      const prepared = reports.findLast(entry => entry.phase === 'seek' && entry.restoredFrom === moving.step);
      assert.equal(prepared?.verifiedThrough, moving.step);
      const origin = archive.observations(branch.id, 0).find(entry => entry.kind === 'branch-origin');
      assert.equal(origin.data.restoredFrom, moving.step);
      assert.equal(origin.data.run.runId, prepared.run.runId);
      report.recovery.branchFirst = first.step;
      check('takeover continues solving the active joint and contact from the restored Worker', { branch: branch.id, first: first.step });
    } finally { branched.close(); }
  }
  assert.deepEqual(report.errors, []);
} catch (error) {
  report.failure = String(error.stack ?? error);
  throw error;
} finally {
  await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
