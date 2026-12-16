import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { recordPlaytest } from '../../../scripts/playtest-run.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';
import { runStoreCase, waitForStarterPreview } from './playtest-acceptance.mjs';

const { values } = parseArgs({ options: {site:{type:'string'}, out:{type:'string'}} });
const site = path.resolve(values.site ?? defaultTestDirectory());
const out = path.resolve(values.out ?? '.artifacts/playtest-trial');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
await runStoreCase({ site, out, name:'trial' }, async ({ page, start, control, press, status, panel, canvas, call, open, download, report }) => {
  const file = path.join(out, 'pointer.godotrecord');
  const input = path.join(out, 'input.json');
  const pointer = (phase, x) => ({ steps:1, pointers:[{device:'mouse', id:0, phase, x, y:0.5}] });
  await writeFile(input, JSON.stringify({steps:[pointer('down',0.25), pointer('up',0.25), pointer('down',0.75), pointer('up',0.75)]}));
  const recorded = await recordPlaytest(path.join(site, 'playtest/pointer-template.json'), { site, input, out:file });
  assert.equal(recorded.committedThrough, 4);
  await start();
  const address = await open(file);
  await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    const writes = new Set(['append', 'create-branch', 'finish', 'fork-and-append-first', 'observe', 'create', 'acquire-capture']);
    globalThis.trialWrites = [];
    Worker.prototype.postMessage = function (message, ...args) {
      if (writes.has(message?.op)) globalThis.trialWrites.push(message.op);
      return send.call(this, message, ...args);
    };
  });
  const fingerprint = async label => {
    const filename = path.join(out, label + '.godotrecord');
    await download(filename);
    return digest(await readFile(filename));
  };
  const enterTrial = async () => {
    await page.evaluate(() => { globalThis.trialWrites.length = 0; });
    await press('trial');
    await page.waitForFunction(() => !document.querySelector('#playtest-dialog').open ||
      !document.querySelector('#playtest-view').disabled && !document.querySelector('#playtest-trial').disabled);
    assert.equal(await control('dialog').evaluate(dialog => dialog.open), false, await control('status').textContent());
    assert.equal((await call('get_playtest_archive')).capture, undefined);
  };
  report.positions = [];
  let two, three;
  for (const step of [0,3]) {
    const target = await call('read_playtest_frame', { ...address, step });
    if (step === 0) {
      await control('step').fill(String(step));
      await press('view');
    }
    await status('正在浏览第 ' + step + ' 步');
    await page.waitForFunction(() => !document.querySelector('#playtest-trial').disabled);
    const before = await fingerprint('before-' + step);
    const context = await call('get_playtest_archive');
    if (step === 3) {
      await press('trial');
      await page.waitForFunction(() => document.querySelector('#preview').inert && document.querySelector('#playtest-step').disabled);
      await press('cancel');
      await page.waitForFunction(() => !document.querySelector('#playtest-step').disabled);
      assert(await control('takeover').isEnabled(), await control('status').textContent());
      assert.equal(JSON.parse(await control('evidence').textContent()).frameId, target.frameId);
      assert.deepEqual(await page.evaluate(() => globalThis.trialWrites), []);
    }
    await enterTrial();
    const box = await canvas.boundingBox();
    const x = box.x + box.width * 0.75, y = box.y + box.height * 0.65;
    // The fixed label shows the live slot. Exclude the moving pointer marker.
    const label = async () => digest(await page.screenshot({clip:{x:box.x, y:box.y, width:Math.min(300,box.width), height:58}}));
    const initial = await label();
    assert.equal(target.frame.storage.slot, step === 0 ? 0 : 2);
    if (step === 3) assert.equal(initial, two, 'Two right clicks from 0 must show the recorded value 2');
    await canvas.evaluate(el => el.addEventListener('pointerdown', e => {
      el.dataset.trialPointer = String(e.pointerId);
    }, { once: true }));
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.keyboard.down('Space');
    await canvas.evaluate(el => el.dispatchEvent(new PointerEvent('pointercancel', {
      pointerId:Number(el.dataset.trialPointer), pointerType:'mouse', isPrimary:true, bubbles:true,
    })));
    await page.mouse.up();
    await page.waitForTimeout(250);
    assert.equal(await label(), initial);
    assert.equal(await canvas.evaluate(el => document.activeElement === el), true);
    await page.mouse.down();
    await page.keyboard.down('KeyA');
    const other = await page.context().browser().newPage();
    await other.bringToFront();
    await other.close();
    await page.bringToFront();
    await page.locator('#playtest-toggle').focus();
    await page.mouse.up();
    await page.keyboard.up('KeyA');
    await page.keyboard.up('Space');
    await page.waitForTimeout(250);
    assert.equal(await label(), initial, 'Forced release must not increment the temporary slot');
    const click = async () => {
      const prior = await label();
      await page.mouse.click(x, y, { delay:75 });
      await page.waitForTimeout(250);
      const next = await label();
      assert.notEqual(next, prior, 'A fresh click must still reach the temporary game');
      return next;
    };
    const next = await click();
    if (step === 0) {
      two = await click();
      three = await click();
    } else {
      assert.equal(next, three, 'A right click from the restored slot 2 must show slot 3');
    }
    assert.equal((await call('get_playtest_archive')).capture, undefined);
    await panel();
    await status('已返回第 ' + step + ' 步');
    assert.deepEqual(await page.evaluate(() => globalThis.trialWrites), []);
    const after = await fingerprint('after-' + step);
    assert.equal(after, before, 'Trial must not change the local archive, playhead, revision or observations');
    assert.deepEqual(await call('get_playtest_archive'), context);
    const restored = await call('read_playtest_frame', { ...address, step });
    assert.equal(restored.frameId, target.frameId);
    assert.deepEqual(restored.frame.storage, target.frame.storage);
    assert.equal(await control('step').inputValue(), String(step));
    report.positions.push({ step, frameId:target.frameId, sha256:after, slot:restored.frame.storage.slot });
    if (step === 0) {
      await control('view-slider').fill('3');
      await status('正在浏览第 3 步');
    }
  }
  // Only the explicit return button may reopen the archive and restore its frame.
  for (const action of ['stop', 'run']) {
    if (action === 'run') {
      await panel();
      await control('step').fill('0');
      await press('view');
      await status('正在浏览第 0 步');
    }
    await enterTrial();
    await page.locator('#' + action).click();
    await page.waitForFunction(() => document.querySelector('#playtest-toggle').textContent === '试玩归档');
    assert.equal(await control('dialog').evaluate(dialog => dialog.open), false, action);
    if (action === 'stop') await page.locator('#preview iframe').waitFor({ state: 'detached' });
    else await waitForStarterPreview(page);
    assert.deepEqual(await page.evaluate(() => globalThis.trialWrites), []);
  }
});
