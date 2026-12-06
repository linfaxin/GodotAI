import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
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
  jump(true), jump(false), { steps: leaveAt - 3 }, jump(true), jump(false), { steps: last - leaveAt - 1 },
] }));
const recording = check('record', path.join(site, 'playtest/platform-template.json'), '--site', site,
  '--input', input, '--out', original, '--store-delta');
assert.equal(recording.schemaVersion, 2);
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

const clips = [];
for (const first of [49, turnAt, leaveAt - 1]) {
  const filename = path.join(directory, 'from-' + first + '.godotrecord');
  const cut = check('extract', original, '--from', String(first), '--to', String(last), '--out', filename);
  assert.equal(cut.schemaVersion, 3);
  assert.equal(cut.restoredFrom, first);
  assert.equal(cut.verifiedThrough, last);
  assert.equal(cut.clip.replayPrefix, undefined);
  const restored = check('verify', filename, '--step', String(first));
  assert.equal(restored.original.event.kind, 'ack');
  assert.equal(restored.original.event.command, 'restore-checkpoint');
  assert.equal(restored.original.restoredFrom, first);
  assert.equal(restored.through, first);
  const target = first === turnAt ? turnAt + 1 : leaveAt;
  const resumed = check('verify', filename, '--step', String(target));
  assert.equal(resumed.original.restoredFrom, first);
  assert.equal(resumed.source.digestFrom, first);
  assert.equal(resumed.through, target);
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
assert.match(JSON.parse(failure.stderr).error, /checkpoint-failed/);
await assert.rejects(stat(unpublished), { code: 'ENOENT' });
console.log('CLI cold restore and rejected contact mismatch', { clips, inheritedVx: rider(leaveAt).vx });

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
  const waitFrame = airborne => page.waitForFunction(airborne => globalThis.__playgroundWorkbench.inspect().events
    .find(event => event.kind === 'frame' && (airborne ? event.frame.assertions.inheritsVelocity
      : event.frame.step >= 35 && event.frame.native.rider?.contact?.path === 'Platform'))?.frame,
  airborne, { timeout: 60_000 }).then(handle => handle.jsonValue());

  await page.goto(origin(editor));
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await open();
  await click('platform-template');
  await status('模板已打开');
  await click('record');
  await status('正在录制。');
  await page.locator('#preview iframe').contentFrame().locator('canvas').focus();
  await page.keyboard.press('Space');
  const grounded = await waitFrame(false);
  await page.keyboard.press('Space');
  const airborne = await waitFrame(true);
  assert(airborne.step > grounded.step);
  assert.deepEqual(airborne.store.rider, airborne.native.rider);
  await open();
  await click('finish');
  await status('录制结束');
  await control('step').fill(String(grounded.step));
  await click('restore');
  await status('已恢复第 ' + grounded.step + ' 步');
  await click('resume');
  await status('已核验第 ' + (grounded.step + 1) + '–');
  workbench = { browser: browser.version(), restoredFrom: grounded.step, leftAt: airborne.step,
    inheritedVx: airborne.native.rider.vx, status: await control('status').textContent() };
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}

const result = { recording: { schemaVersion: recording.schemaVersion, through: last }, landed, clips,
  turn: { step: turnAt, contactVx: rider(turnAt).contact.vx, platformVx: at(turnAt).native.platform.vx },
  leave: { step: leaveAt, vx: rider(leaveAt).vx, vy: rider(leaveAt).vy }, rejectedContactAt: leaveAt - 1, workbench };
await writeFile(path.join(directory, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
