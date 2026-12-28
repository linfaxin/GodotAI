import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { compileProject } from '@godot-js/project-tools/compiler';
import { prepareNodeProject } from '@godot-js/project-tools/node';
import { approvePlayerContinuation } from '../../../scripts/playtest-player-approval.mjs';
import { bundlePlaytestReplay, readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { recordPlaytest } from '../../../scripts/playtest-run.mjs';
import { fileHash } from '../../../scripts/test/store-parity-evidence.mjs';
import { defaultTestDirectory, launchBrowser, readPlaytestPlayerSave } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const { values } = parseArgs({ options: { site:{ type:'string' }, out:{ type:'string' } } });
const site = resolve(values.site ?? defaultTestDirectory()), out = resolve(values.out ?? '.artifacts/playtest-continuation');
await mkdir(out, { recursive:true });
const input = join(out, 'actions.json'), storage = join(out, 'initial.json'), file = join(out, 'source.godotrecord');
const approvals = JSON.parse(await readFile(join(site, 'playtest/approved.json')));
const artifactSet = approvals.find(item => item.template === 'pointer').variant === 'pack-set';
await writeFile(storage, JSON.stringify({ slot:8 }));
const steps = [.25, .25, .75, .75].flatMap(x => ['down', 'up'].map(phase =>
  ({ steps:1, pointers:[{ device:'mouse', id:0, phase, x, y:.5 }] })));
await writeFile(input, JSON.stringify({ steps }));
await recordPlaytest(join(site, 'playtest/pointer-template.json'), { site, input, storage, out:file, artifactSet });
const hash = await fileHash(file), cut = 6;
const bundle = join(out, 'bundle');
const preview = createStaticServer(site), player = createStaticServer(join(bundle, 'player'));
const origin = server => 'http://127.0.0.1:' + server.address().port;
await Promise.all([preview, player].map(server => new Promise(resolve => server.listen(0,'127.0.0.1',resolve))));
let browser, page;
try {
  const { archive, close } = await readPlaytestArchive(file, { stateOnly:true });
  const { artifactId, candidateId } = archive.header;
  const sourceIds = Array.from({ length:steps.length + 1 }, (_, step) => archive.frameTarget('original', step).frameId);
  try {
    assert.equal(archive.header.initial.storage.slot, 8);
    assert.equal(archive.frameTarget('original', cut).frame.storage.slot, 13);
    // Compile a lookalike with a second save outside the controlled slot.
    // Admission must reject its build without executing the project.
    const project = JSON.parse(await readFile(join(site, 'playtest/pointer-template.json')));
    const source = project.files['/src/App.tsx'];
    const call = "writeStorage('slot', count);";
    assert(source.includes(call));
    project.files['/src/App.tsx'] = `import { ProjectSettings } from 'godot';\n`
      + source.replace(call, call + " ProjectSettings.set_setting('playtest/slot', count);");
    const rebound = join(out, 'bound-save.json'), root = new URL(origin(preview));
    await writeFile(rebound, JSON.stringify(project));
    const request = await prepareNodeProject({ project:rebound, release:join(site, 'engine-release.json') });
    const build = await compileProject({ ...request, artifactSet });
    const header = { ...archive.header, buildKey:build.buildKey, artifactId:build.artifactId };
    await assert.rejects(approvePlayerContinuation({ header, asset() { assert.fail('unexpected pack read'); } }, site, root), /未核准/);
    await assert.rejects(approvePlayerContinuation({ header:archive.header, async asset(name) {
      const { bytes } = await archive.asset(name), changed = bytes.slice();
      changed[0] ^= 1;
      return { bytes:changed };
    } }, site, root), /pack|artifact|sha256/i);
    await bundlePlaytestReplay(archive, { out:bundle, previewBase:origin(preview), playerCapture:true, site });
  } finally { close(); }

  browser = await launchBrowser({ browser:'chromium', headless:true,
    args:['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  page = await browser.newPage({ viewport:{ width:1360, height:960 } });
  page.setDefaultTimeout(180_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin(player));
  const key = 'godotai.playtest.save/1:' + artifactId;
  await page.evaluate(key => new Promise((resolve, reject) => {
    localStorage.setItem(key, JSON.stringify({slot:800}));
    const request = indexedDB.open('godotai.playtest.player-saves', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('latest');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction('latest', 'readwrite');
      tx.objectStore('latest').put({slot:900}, key);
      tx.onabort = () => reject(tx.error);
      tx.oncomplete = () => {
        db.close();
        globalThis.playerReads = [];
        const open = indexedDB.open.bind(indexedDB), read = Storage.prototype.getItem;
        indexedDB.open = (name, ...args) => {
          if (name === 'godotai.playtest.player-saves') globalThis.playerReads.push(name);
          return open(name, ...args);
        };
        Storage.prototype.getItem = function(name) {
          if (name === key) globalThis.playerReads.push(name);
          return read.call(this, name);
        };
        resolve();
      };
    };
  }), key);
  const control = name => page.locator('#archive-' + name);
  const ready = async () => {
    await page.waitForSelector('#archive-controls:not([disabled])');
    assert.equal(await control('status').getAttribute('data-error'), null, await control('status').innerText());
  };
  const open = async filename => {
    await control('file').setInputFiles(filename);
    await control('import').click();
    await ready();
  };
  const at = async step => {
    await control('step').fill(String(step));
    await page.waitForFunction(n => JSON.parse(document.querySelector('#archive-state').textContent).step === n
      && !document.querySelector('#archive-continue').disabled, step);
  };
  const current = async () => JSON.parse(await control('state').textContent());
  const begin = async () => {
    await control('continue').click();
    await page.waitForSelector('#archive-finish:visible, #archive-status[data-error]');
    assert(await control('finish').isVisible(), await control('status').innerText());
  };
  const finish = async () => { await control('finish').click(); await ready(); };
  await control('open').click();
  await ready();
  await open(file);
  assert.equal(await control('status').innerText(), '已打开本机副本。');
  await at(cut);
  assert.equal((await current()).frameId, sourceIds[cut]);

  // Hold the pack request before any runtime starts. Leaving must cancel it and release the OPFS copy.
  const copy = await control('copy').inputValue();
  const stalled = page.waitForRequest('**/packs/*.pck');
  await page.route('**/packs/*.pck', () => {}, { times:1 });
  await control('continue').click();
  const pending = await stalled;
  const aborted = page.waitForEvent('requestfailed', { predicate:request => request === pending, timeout:10_000 });
  await control('exit').click({ timeout:5_000 });
  await aborted;
  await control('open').click();
  await ready();
  await control('copy').selectOption(copy);
  await control('reopen').click();
  await ready();
  assert.equal(await control('route').locator('option').count(), 1);
  assert.equal(await page.locator('#viewport iframe').count(), 0);
  await at(cut);
  assert.equal((await current()).frameId, sourceIds[cut]);
  await control('preview').click();
  await ready();
  await begin();
  await finish();
  assert.equal(await control('route').locator('option').count(), 1);
  assert.equal((await current()).frameId, sourceIds[cut]);

  await begin();
  const canvas = page.frameLocator('#viewport iframe').locator('canvas').first();
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  await page.mouse.click(box.x + box.width * .25, box.y + box.height * .5, { delay:75 });
  await page.waitForFunction(() => document.querySelector('#archive-status').textContent.includes('已保存至'));
  await page.waitForTimeout(300);
  await finish();
  const branch = await control('route').inputValue(), last = await current();
  assert.notEqual(branch, 'original');
  assert.equal(last.storage.slot, 15);
  const exported = join(out, 'result.godotrecord'), download = page.waitForEvent('download');
  await control('export').click();
  await (await download).saveAs(exported);
  await ready();
  const saved = await readPlaytestArchive(exported, { stateOnly:true });
  try {
    assert.equal(saved.archive.paths().length, 2);
    assert.equal(saved.archive.paths().find(path => path.id === branch).cut, cut);
    assert.equal(saved.archive.frameTarget(branch, last.step).frame.storage.slot, 15);
    sourceIds.forEach((id, step) => assert.equal(saved.archive.frameTarget('original', step).frameId, id));
  } finally { saved.close(); }
  await open(exported);
  assert.equal((await current()).frameId, last.frameId);
  assert.equal((await current()).storage.slot, 15);
  await control('route').selectOption('original');
  await ready();
  await at(0);
  await begin();
  await finish();
  assert.equal(await control('route').locator('option').count(), 2);
  assert.equal((await current()).storage.slot, 8);
  assert.deepEqual(await page.evaluate(() => globalThis.playerReads), []);
  assert.deepEqual(await readPlaytestPlayerSave(page, artifactId), {slot:900});
  assert.deepEqual(await page.evaluate(key => JSON.parse(localStorage.getItem(key)), key), {slot:800});
  assert.equal(await fileHash(file), hash);
  assert.deepEqual(errors, []);
  await writeFile(join(out, 'result.json'), JSON.stringify({ status:'passed', candidateId, artifactId, sourceSha256:hash,
    cut, sourceFrameId:sourceIds[cut], branch, step:last.step, frameId:last.frameId, slot:last.storage.slot }, null, 2));
  console.log('PASS continuation, Chromium ' + browser.version());
} catch (error) {
  if (page) console.error(await page.locator('#archive-status').textContent().catch(() => ''));
  throw error;
} finally {
  await browser?.close();
  preview.close();
  player.close();
}
