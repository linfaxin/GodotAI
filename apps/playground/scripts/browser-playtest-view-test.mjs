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

await runStoreCase({site,out,name:'view-' + renderer}, async ({page,start,report,panel,press,status,canvas,pixels,control,download,checkArchive}) => {
  await start();
  if (values.native) {
    await panel();
    await press('native-template');
    await status('模板已打开');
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
  await panel();
  await press('finish');
  await status('录制结束');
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
  await control('step').fill('1');
  await press('view');
  await wait(1);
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
  await control('view-rate').selectOption('4');
  await press('view-play');
  await wait(report.through);
  await press('view-stop');
  await wait(0);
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
  report.workerStarts = workerStarts;
  assert.deepEqual(workerStarts, []);
  if (benchmark) {
    report.budget = assessViewBenchmark(report.measurement);
    console.log(JSON.stringify({renderer, ...report.budget}));
    assert(report.budget.passed, 'One or more view benchmark budgets missed. See result.json');
  }
});
