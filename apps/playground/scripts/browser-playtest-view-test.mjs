import assert from 'node:assert/strict';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';
import { runStoreCase, waitForStarterPreview } from './playtest-acceptance.mjs';
import { assessViewBenchmark } from './playtest-view-budget.mjs';

const { values } = parseArgs({ options: { site:{type:'string'}, out:{type:'string'},
  native:{type:'boolean'}, benchmark:{type:'boolean'} } });
const renderer = values.native ? 'native' : 'react';
const site = path.resolve(values.site ?? defaultTestDirectory());
const out = path.resolve(values.out ?? '.artifacts/playtest-view-' + renderer);
const benchmark = !!values.benchmark;

// Measure to the visible, matching acknowledgement in the page's own clock. IPC and screenshots
// are kept outside the samples. Intermediate paints can trail the thumb while a drag is active.
async function measure({ ids, benchmark }) {
  const slider = document.querySelector('#playtest-view-slider');
  const output = document.querySelector('#playtest-view-position');
  const state = output.dataset;
  const runId = state.runId;
  const last = ids.length - 1;
  const errors = [];
  let serial = Number(state.renderSerial), published = 0, pending, target = Number(state.step);
  const observer = new MutationObserver(() => {
    const step = Number(state.step), next = Number(state.renderSerial);
    if (state.status === 'failed') return pending?.reject(Error(output.textContent));
    if (next === serial) return;
    if (state.runId !== runId || !Number.isSafeInteger(next) || next <= serial
      || !Number.isSafeInteger(Number(state.geometryEpoch)) || Number(state.geometryEpoch) < 0 || state.frameId !== ids[step])
      errors.push({reason:'invalid-receipt', ...state});
    serial = next;
    published++;
    if (Number(state.target) !== target) errors.push({reason:'stale-target', target, ...state});
    if (state.status === 'paused' || state.status === 'ended') {
      if (step !== target) errors.push({reason:'stale-publication', target, ...state});
      else pending?.resolve(performance.now());
    }
  });
  observer.observe(output, {attributes:true});
  function input(step) {
    target = step;
    slider.value = String(step);
    slider.dispatchEvent(new Event('input', {bubbles:true}));
  }
  async function settle(step, drag = false) {
    let timeout;
    const ack = new Promise((resolve,reject) => {
      pending = {resolve,reject};
      timeout = setTimeout(() => reject(Error('Presentation timed out at ' + step + ': ' + JSON.stringify({...state}))), 10_000);
    });
    try {
      const start = performance.now();
      input(step);
      const release = performance.now();
      if (drag) slider.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
      const end = await ack;
      return {step,ms:end - (drag ? release : start),serial,frameId:state.frameId,geometryEpoch:Number(state.geometryEpoch)};
    } finally {clearTimeout(timeout); pending = undefined;}
  }

  let seed = 48371;
  function randomStep() {
    seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
    return (target + 1 + Math.floor(seed / 4294967296 * last)) % (last + 1);
  }
  function summarize(samples) {
    const sorted = samples.map(s => s.ms).sort((a,b) => a-b);
    return {p50:sorted[Math.ceil(sorted.length * 0.50)-1],p95:sorted[Math.ceil(sorted.length * 0.95)-1],
      max:sorted.at(-1),samples};
  }
  try {
    for (let i=0; i<4; i++) await settle(randomStep());
    const random = [], drags = [];
    for (let i=0; i<(benchmark ? 1000 : 8); i++) random.push(await settle(randomStep()));
    for (const hz of [60,120]) {
      const series = [];
      for (let trial=0;trial<(benchmark ? 20 : 2);trial++) {
        slider.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
        const count = Math.round(hz * 0.5), start = performance.now();
        for (let i=0;i<count;i++) {
          const fraction = i/count;
          input(Math.round(last * (trial % 2 ? 1-fraction : fraction)));
          await new Promise(resolve => setTimeout(resolve, Math.max(0,start + (i+1)*1000/hz - performance.now())));
        }
        const deliveredHz = count*1000/(performance.now()-start);
        series.push({...await settle(trial % 2 ? 0 : last, true),deliveredHz});
      }
      drags.push({hz,...summarize(series)});
    }
    await new Promise(resolve => setTimeout(resolve,100));
    return {runId, published, errors, random:summarize(random), drags};
  } finally { observer.disconnect(); }
}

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
  report.measurement = await page.evaluate(measure,{ids,benchmark});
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
