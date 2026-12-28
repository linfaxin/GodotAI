import { importNativeFixture } from './fixtures/native-store/project.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';
import { runStoreCase, waitForStarterPreview } from './playtest-acceptance.mjs';
import { assessViewBenchmark, measureView } from './playtest-view-budget.mjs';

const { values } = parseArgs({ options: { site:{type:'string'}, out:{type:'string'},
  native:{type:'boolean'}, benchmark:{type:'boolean'} } });
const renderer = values.native ? 'native' : 'react';
const site = path.resolve(values.site ?? defaultTestDirectory());
const out = path.resolve(values.out ?? '.artifacts/playtest-view-' + renderer);
const benchmark = !!values.benchmark;

await runStoreCase({site,out,name:'view-' + renderer}, async ({page,start,report,panel,press,status,canvas,pixels,control,download,checkArchive,call}) => {
  await start(values.native || benchmark ? '' : '?playtestCheckpointSeek=1');
  if (values.native) {
    await importNativeFixture(page, site);
  } else {
    const previous = await page.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
    await page.locator('#project-menu summary').click();
    await page.locator('#new-react-project').click();
    await page.waitForFunction(id => {
      const workbench = globalThis.__playgroundWorkbench.inspect();
      return workbench.projectId !== id && workbench.project.files['/src/App.tsx']?.includes('count');
    },previous);
    await waitForStarterPreview(page);
  }
  await panel();
  await press('record');
  await status('正在录制。');
  await canvas.focus();
  const frame = count => page.waitForFunction(({minimum,count}) => globalThis.__playgroundWorkbench.inspect().events.some(
    e => e.kind === 'frame' && e.frame.step >= minimum && e.frame.store.count === count), {minimum:count*(benchmark?512:24),count});
  await page.keyboard.press('Space',{delay:60});
  await frame(1);
  await page.keyboard.press('Space',{delay:60});
  await frame(2);
  await control('capture-history').locator('summary').click();
  await control('capture-history-step').fill('1');
  await panel();
  await press('finish-view');
  await status('已保存至第');
  const file = path.join(out,'reference.godotrecord');
  await download(file);
  const {archive,close} = await readPlaytestArchive(file, {stateOnly:true});
  let ids, second;
  try {
    const through = archive.paths()[0].through;
    const data = [];
    for (let first=1;first<=through;first+=128) data.push(...archive.frames('original',first,Math.min(first+127,through)));
    ids = [];
    for (let from=0;from<=through;from+=128)
      ids.push(...archive.frameList('original',{from,limit:128}).items.map(item => item.frameId ?? ''));
    assert.equal(ids.length,through+1);
    assert(ids.every(Boolean));
    second = data.find(f => f.store.count === 2).step;
    assert.equal(data[0].store.count,1);
    checkArchive(archive);
    report.through = through;
  } finally {close();}
  const wait = step => page.waitForFunction(step => {
    const s = document.querySelector('#playtest-view-position').dataset;
    return Number(s.step) === step && Number(s.target) === step && ['paused','ended'].includes(s.status);
  },step);
  await wait(1);
  assert.equal(await control('view-position').getAttribute('data-frame-id'), ids[1]);
  const workerStarts = [];
  page.on('worker', worker => workerStarts.push(worker.url()));
  const originalPreview = await page.locator('#preview iframe').elementHandle();
  const firstImage = await pixels('first');
  await press('view-next');
  await wait(2);
  await press('view-previous');
  await wait(1);
  await control('view-slider').fill(String(second));
  await wait(second);
  const secondImage = await pixels('second');
  assert.notEqual(firstImage,secondImage);
  await control('view-rate').selectOption('0');
  await press('view-play');
  await page.evaluate(async () => {
    for (let n = 0; n < 6; n++) await new Promise(requestAnimationFrame);
  });
  assert.equal(await control('view-position').getAttribute('data-status'), 'playing');
  assert.equal(await control('view-position').getAttribute('data-frame-id'), ids[second]);
  await control('view-rate').selectOption('5');
  await wait(report.through);
  assert.equal(await control('view-position').getAttribute('data-frame-id'), ids.at(-1));
  await press('view-stop');
  await wait(0);
  assert.equal(await control('view-position').getAttribute('data-frame-id'), ids[0]);
  assert(await control('resume').isEnabled());
  report.benchmark = benchmark;
  report.measurement = await page.evaluate(measureView,{ids,benchmark});
  const {random,errors} = report.measurement;
  assert.deepEqual(errors, []);
  assert.equal(random.samples.length, benchmark ? 1000 : 8);
  assert.equal(await originalPreview.evaluate(el => el === document.querySelector('#preview iframe')),true);
  await control('view-slider').fill('1');
  await wait(1);
  assert.equal(await pixels('first-again'),firstImage);
  await control('view-slider').fill(String(second));
  await wait(second);
  assert.equal(await pixels('second-again'),secondImage);
  report.pixels = {firstImage,secondImage};
  report.workerStarts = [...workerStarts];
  assert.deepEqual(workerStarts, []);
  if (benchmark) {
    report.budget = assessViewBenchmark(report.measurement);
    console.log(JSON.stringify({renderer, ...report.budget}));
    assert(report.budget.passed, 'One or more view benchmark budgets missed. See result.json');
  } else if (values.native) {
    await press('record');
    await status('正在录制。');
    await panel();
    await press('finish-view');
    await status('尚未录到可回看的帧');
    await control('step').fill('0');
    await press('view');
    await wait(0);
    assert.equal(await control('view-slider').getAttribute('max'), '0');
    assert(await control('view-play').isDisabled());
    assert(await control('resume').isDisabled());
  } else {
    // Replacing a parked checkpoint must also project the correct React tree in both directions.
    const { archiveId } = await call('get_playtest_archive');
    const restore = step => call('restore_playtest_checkpoint', { archiveId, timeline:'original', step });
    const first = await restore(1);
    assert.equal(first.parked.frameId, ids[1]);
    assert.equal(await pixels('parked-first'), firstImage);
    report.restores = [first];
    for (const [step, image] of [[second, secondImage], [1, firstImage]]) {
      const moved = await restore(step);
      assert.equal(moved.inPlace, true);
      assert.equal(moved.parked.runId, first.parked.runId);
      assert.equal(moved.parked.frameId, ids[step]);
      assert.equal(moved.restoredFrom, step);
      assert.equal(await pixels('parked-' + step), image);
      report.restores.push(moved);
    }
    assert.deepEqual(report.restores.map(r => r.storeHistoryLength), [2, 3, 2]);
  }
});
