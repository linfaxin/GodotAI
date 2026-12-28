import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { recordPlaytest } from '../../../scripts/playtest-run.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';
import { runStoreCase, waitForStarterPreview } from './playtest-acceptance.mjs';

const {values} = parseArgs({options:{site:{type:'string'},out:{type:'string'},'expect-unavailable':{type:'boolean'}}});
const site = path.resolve(values.site ?? defaultTestDirectory());
const out = path.resolve(values.out ?? '.artifacts/playtest-pointer');
await runStoreCase({site, out, name:'pointer', hasTouch:true}, async ({page, start, report, panel, press, status, call, open, canvas, pixels, download, control, checkArchive}) => {
  await start('?playtestCheckpointSeek=1');
  await panel();
  for (const id of ['platform-template', 'rigid-body-template'])
    assert.equal(await control(id).isVisible(), !values['expect-unavailable'], id);
  if (values['expect-unavailable']) {
    await press('pointer-template');
    await status('模板已打开');
    await press('record');
    await status('试玩归档需要支持受控步进的 Direct 预览');
    assert.equal(await control('path').locator('option').count(), 0);
    report.capture = 'unsupported';
    // An engine without recording support must still run the game.
    await press('close');
    await page.locator('#run').click();
    await waitForStarterPreview(page);
    const box = await canvas.boundingBox();
    assert(box);
    let previous = await pixels('initial');
    for (const [name, x] of [['left', 0.25], ['right', 0.75]]) {
      await page.touchscreen.tap(box.x + box.width * x, box.y + box.height / 2);
      const deadline = Date.now() + 10_000;
      let current;
      do { current = await pixels(name); } while (current === previous && Date.now() < deadline);
      assert.notEqual(current, previous, 'The marker should move on a tap to the ' + name);
      previous = current;
    }
    return;
  }

  // Exercise the real canvas and host controls. A visible dialog is not a commit barrier.
  await press('pointer-template');
  await status('模板已打开');
  await press('record');
  await status('正在录制。');
  const {archiveId, capture} = await call('get_playtest_archive');
  const identity = {archiveId, ...capture};
  const tap = async (fraction, expectedSlot) => {
    const box = await canvas.boundingBox();
    assert(box);
    await page.touchscreen.tap(box.x + box.width * fraction, box.y + box.height / 2);
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const { committedThrough: step } = await call('get_playtest_capture_state', identity);
      if (step) {
        const { frame } = await call('read_playtest_frame', { archiveId, timeline:'original', step });
        if (frame.storage.slot === expectedSlot) return step;
      }
      await page.waitForTimeout(50);
    }
    throw Error('Touch was not committed to the expected storage slot ' + expectedSlot);
  };
  const firstTap = await tap(0.25, 2);
  const paused = await call('pause_playtest_capture', identity);
  assert.equal(paused.committedThrough, paused.step);
  assert(paused.step >= firstTap);
  await control('toggle').tap();
  await control('close').tap();
  const resumed = await call('resume_playtest_capture', identity);
  assert.equal(resumed.step, paused.step);
  const secondTap = await tap(0.75, 3);
  const finished = await call('finish_playtest_capture', identity);
  await panel();
  // Read the confirmed archive via the host so a physical input test need not copy the runtime.
  const through = finished.recording.committedThrough;
  const deliveries = await page.evaluate(async ({ archiveId, through }) => {
    const ticks = [];
    for (let step = 1; step <= through; step++) {
      const receipt = await globalThis.godotPlayground.read_playtest_frame({ archiveId, timeline:'original', step });
      if (!receipt.ok) throw Error(JSON.stringify(receipt));
      for (const effect of receipt.result.frame.effects) {
        if (effect.name === 'playtest-pointer' && effect.value.phase === 'down') {
          if (effect.value.device !== 'touch') throw Error('Unexpected synthetic pointer');
          ticks.push(step);
        }
      }
    }
    return ticks;
  }, { archiveId, through });
  const counts = [firstTap, paused.step, resumed.step, secondTap].map(at => deliveries.filter(step => step <= at).length);
  report.touch = {counts, deliveries, through, firstTap, paused: paused.step, resumed: resumed.step, secondTap};
  assert.deepEqual(counts, [1, 1, 1, 2]);
  assert.equal(deliveries.length, 2);

  const input = path.join(out, 'pointer.json');
  const point = (phase, x) => ({steps:1, pointers:[{device:'mouse',id:0,phase,x,y:0.5}]});
  await writeFile(input, JSON.stringify({steps:[point('down',0.25),point('up',0.25),point('down',0.75),point('up',0.75)]}));
  const original = path.join(out, 'pointer.godotrecord');
  const recorded = await recordPlaytest(path.join(site, 'playtest/pointer-template.json'), {site, input, out:original});
  assert.equal(recorded.ok, true, JSON.stringify(recorded));
  const address = await open(original);
  const frame = async step => (await call('read_playtest_frame', {...address,step})).frame;
  const anchor = await frame(3);
  assert.deepEqual(anchor.storage, {slot:2});
  assert.deepEqual(anchor.pointers, point('down',0.75).pointers);
  assert.deepEqual(anchor.native.marker, {x:0.75,y:0.5});
  await control('step').fill('2');
  await press('view');
  await status('正在浏览第 2 步');
  const first = await pixels('left');
  await control('view-slider').fill('3');
  await status('正在浏览第 3 步');
  const second = await pixels('right');
  assert.notEqual(first, second);
  await control('view-slider').fill('2');
  await status('正在浏览第 2 步');
  assert.equal(await pixels('left-again'), first);
  // Resume in the input event's turn, before the held pointer has been redrawn.
  await control('view-slider').evaluate(slider => {
    slider.value = '3';
    slider.dispatchEvent(new Event('input'));
    document.querySelector('#playtest-resume').click();
  });
  await page.waitForFunction(() => !document.querySelector('#playtest-takeover').disabled
    && document.querySelector('#playtest-step').valueAsNumber === 4);
  const originalEnd = await call('read_playtest_frame', {...address,step:4});
  const shown = JSON.parse(await control('evidence').textContent());
  assert.equal(shown.frameId, originalEnd.frameId);
  assert.deepEqual(shown.storage, {slot:3});
  assert.deepEqual(shown.store, originalEnd.frame.store);
  // Resume closes the panel. Restore the same viewport before comparing canvas pixels.
  await panel();
  const initial = await call('seek_playtest_frame',{...address,step:2});
  const parked = await call('seek_playtest_frame',{...address,step:3});
  assert.equal(parked.parked.runId, initial.parked.runId);
  assert.equal(parked.verification.inPlace, true);
  assert.equal(parked.verification.restoredFrom, 3);
  assert.equal(await pixels('restored'), second);
  // The scripted archive has no browser press identity. Observe what the real
  // host hands off, before the controller independently rejects foreign holds.
  const handoff = async moveWhileScaled => {
    await press('close');
    const box = await canvas.boundingBox();
    await canvas.evaluate(() => {
      const post = MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage = function(message, ...args) {
        if (message?.type === 'playtest-input' && message.batch.handoff) {
          globalThis.handoff = {through:message.batch.through, held:message.batch.held.map(sample => sample.control)};
          MessagePort.prototype.postMessage = post;
        }
        return post.call(this, message, ...args);
      };
    });
    const x = box.x + box.width * 0.6, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.keyboard.down('Space');
    const transform = await canvas.evaluate(el => {
      const original = el.style.transform;
      el.style.transform = 'scale(0.8)';
      return original;
    });
    assert.ok((await canvas.boundingBox()).width < box.width);
    if (moveWhileScaled) await page.mouse.move(x + 8, y);
    await canvas.evaluate((el, original) => { el.style.transform = original; }, transform);
    assert.equal((await canvas.boundingBox()).width, box.width);
    // A pointer click on the editor would release our still-held mouse button.
    await control('takeover').evaluate(button => button.click());
    await status('分支已就绪');
    const evidence = await canvas.evaluate(() => globalThis.handoff);
    await page.mouse.up();
    await page.keyboard.up('Space');
    assert.ok(evidence.through >= (moveWhileScaled ? 3 : 2));
    // Unbound keys must never enter a pointer-only handoff.
    assert.deepEqual(evidence.held, moveWhileScaled ? [] : ['Primary']);
    return evidence;
  };
  report.scaledMove = await handoff(true);
  const box = await canvas.boundingBox();
  await page.mouse.click(box.x + box.width / 4, box.y + box.height / 2, {delay:75});
  await page.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().events.some(event =>
    event.kind === 'frame' && event.frame.store.count === 4));
  await panel();
  await press('finish');
  await status('录制结束');
  const branched = path.join(out,'pointer-branch.godotrecord');
  await download(branched);
  const {archive,close} = await readPlaytestArchive(branched);
  try {
    checkArchive(archive);
    const branch = archive.paths().find(item => item.parent === 'original');
    assert.equal(branch.cut,3);
    const frames = archive.frames(branch.id,4,Math.min(branch.through,131));
    const phases = frames.flatMap(frame => frame.effects.map(effect => effect.value?.phase).filter(Boolean));
    assert.deepEqual(phases.filter(phase => phase !== 'move'), ['cancel','down','up']);
    const sampled = frames.flatMap(frame => frame.inputEvidence?.samples ?? []).filter(s => s.device === 'mouse' && s.phase !== 'move');
    assert.deepEqual(sampled.map(s => s.phase), ['down','up']);
    assert.equal(sampled[0].pressId, sampled[1].pressId);
    assert.equal(sampled[0].downMs, sampled[1].downMs);
    assert.equal(frames.at(-1).storage.slot,4);
    assert.equal(frames.at(-1).store.count,4);
    assert.deepEqual(archive.frames('original',3,3)[0],anchor);
    assert.equal(archive.frames('original',4,4)[0].storage.slot,3);
    const reopened = await open(branched);
    const end = archive.frameTarget(branch.id, branch.through);
    const replay = await call('seek_playtest_frame', {...reopened, timeline:branch.id, frameId:end.frameId});
    assert.equal(replay.parked.frameId, end.frameId);
    assert.notEqual(archive.frameTarget(branch.id,4).frameId,originalEnd.frameId);
    assert.equal((await call('read_playtest_frame',{...reopened,step:4})).frameId,originalEnd.frameId);
    const resumed = JSON.parse(await control('evidence').textContent());
    assert.deepEqual(resumed.store, end.frame.store);
    assert.deepEqual(resumed.storage, {slot:4});
    report.branch = {cut:branch.cut, phases, slot:frames.at(-1).storage.slot, parked:parked.parked, pixels:[first,second]};
    report.unmoved = await handoff(false);
  } finally {close();}
});
