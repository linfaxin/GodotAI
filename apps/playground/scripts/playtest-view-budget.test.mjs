import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { assessViewBenchmark, measureView } from './playtest-view-budget.mjs';

// Execute the function serialized by page.evaluate. Test only the recorder, not browser speed.
async function simulate(stall) {
  let now = 0, observe, dragging = false, events = 0;
  const ids = ['0','1','2','3','4'];
  const state = { runId:'test', step:'0', geometryEpoch:'0', renderSerial:'0', status:'paused' };
  const slider = {
    value:'0',
    dispatchEvent(e) {
      if (e.type === 'pointerdown') { dragging = true; events = 0; }
      if (e.type === 'pointerup') dragging = false;
      if (e.type !== 'input') return;
      if (dragging) events++;
      Object.assign(state, {step:this.value, target:this.value, frameId:ids[this.value],
        renderSerial:String(+state.renderSerial + 1)});
      observe();
    },
  };
  const page = {
    document:{visibilityState:'visible', addEventListener() {}, removeEventListener() {},
      querySelector:s => s.endsWith('slider') ? slider : {dataset:state}},
    innerWidth:1366, innerHeight:768, devicePixelRatio:1,
    Event, PointerEvent:Event, performance:{now:() => now},
    MutationObserver:class { constructor(fn) { observe = fn; } observe() {} disconnect() {} },
    setTimeout(fn, delay) {
      if (delay === 10_000) return 1;
      now += delay;
      if (dragging && events === 5) now += stall;
      fn();
      return 1;
    },
    clearTimeout() {},
  };
  return runInNewContext('(' + measureView.toString() + ')', page)({ids,benchmark:true});
}

test('serialized page recorder reveals a mid-drag stall even if endpoint rate and release latency recover', async () => {
  const smooth = await simulate(0);
  const stalled = await simulate(200);
  assert(assessViewBenchmark(smooth).passed);
  const budget = assessViewBenchmark(stalled);
  assert.equal(budget.passed, false);
  for (const [index, group] of budget.releases.entries()) {
    const a = smooth.drags[index].samples[0], b = stalled.drags[index].samples[0];
    assert.equal(a.ms, b.ms);
    assert.equal(a.deliveredHz, b.deliveredHz);
    assert.equal(group.missedCadence, 20);
    assert(group.maxGapMs > 200);
  }
});
