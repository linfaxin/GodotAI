import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createViewTimeline, lastDueStep, pagedDueStep, viewTimeMs } from '../src/workbench/playtest-view-timeline.ts';

const receipt = step => ({ step, frameId: 'id-' + step, timeMs: step * 20 });

function player(t, { first = 1, last = 10, draw = async ({ step }) => receipt(step), dueStep, changed } = {}) {
  let now = 0;
  const callbacks = new Set(), events = [], draws = [], starts = [];
  t.mock.method(performance, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', fn => {
    starts.push(events.at(-1)?.visible?.step);
    callbacks.add(fn);
    return fn;
  });
  t.mock.method(globalThis, 'clearInterval', fn => callbacks.delete(fn));
  const timeline = createViewTimeline({
    first, last, tickRate: 60,
    dueStep: dueStep ?? ((from, due) => lastDueStep(from, last, due, step => receipt(step).timeMs)),
    async draw(request) { draws.push(request.step); return draw(request); },
    changed(state) { events.push(state); changed?.(state); },
  });
  t.after(() => timeline.dispose());
  return { timeline, draws, starts, events, current: () => events.at(-1), tick: async at => {
    now = at;
    for (const fn of callbacks) void fn();
    await flush();
  } };
}

test('fixed and variable clocks use recorded time, preserving equal-time input frames and clipped origins', () => {
  for (const rate of [30, 60, 120]) {
    const time = step => viewTimeMs({ step }, rate);
    assert.equal(lastDueStep(1, 500, 500, time), rate / 2);
    assert.equal(viewTimeMs({ step: 110, simulationStep: 50 }, rate), time(50));
  }
  const times = [2, 5, 5, 5, 105, 106];
  const time = step => viewTimeMs({ step, simulationTimeMs: times[step - 1] }, 60);
  assert.equal(time(6) - time(2), 101);
  assert.equal(lastDueStep(2, 6, 5, time), 4);
  assert.equal(lastDueStep(2, 6, 104.9, time), 4);
  assert.equal(lastDueStep(2, 6, 105, time), 5);
});

test('a burst of simultaneous input frames spanning many pages advances to the final due frame', async () => {
  const reads = [], signal = new AbortController().signal;
  const next = pagedDueStep(2000, async (start, end) => {
    reads.push([start, end]);
    return Array.from({ length: end - start + 1 }, (_, i) => start + i <= 1020 ? 5 : 105);
  });
  assert.equal(await next(3, 5, signal), 1020);
  assert(reads.length < 16);
  assert(reads.every(([start, end]) => end - start < 16));
  assert.equal(await next(1020, 100, signal), 1020);
  assert.equal(await next(1020, 105, signal), 2000);
});

test('dragging finishes an admitted read and paint, publishes its receipt and keeps only the latest pending target', async t => {
  const read = Promise.withResolvers(), paint = Promise.withResolvers();
  const { timeline, draws, events, current } = player(t, {
    async draw({ step }) {
      if (step === 2) await read.promise;
      else await paint.promise;
      return receipt(step);
    },
  });
  const done = timeline.seek(2);
  await flush();
  for (const target of [3, 8, 6, 7]) timeline.seek(target);
  assert.deepEqual(draws, [2]);
  read.resolve();
  await flush();
  assert.deepEqual(draws, [2, 7]);
  assert.equal(current().visible.step, 2);
  assert.equal(current().target.step, 7);
  assert.equal(current().status, 'seeking');
  paint.resolve();
  await done;
  assert.deepEqual(events.filter(e => e.status === 'paused').map(e => e.visible.step), [7]);
});

test('synchronous drag, repeated steps and play wait for the final clamped frame, stop selects the exact retained root', async t => {
  const { timeline, draws, starts, current, tick } = player(t, { first: 4 });
  for (const step of [4, 7, 9]) timeline.seek(step);
  timeline.step(1);
  timeline.step(1);
  timeline.step(-1);
  timeline.play();
  await flush();
  assert.deepEqual(draws, [9, 10, 10, 9]);
  assert.deepEqual(starts, [9], 'the new frame must be visible before playback starts');
  assert.equal(current().status, 'playing');
  await tick(20);
  assert.equal(current().status, 'playing');
  await tick(21);
  assert.equal(current().status, 'ended');
  await timeline.stop();
  assert.deepEqual(draws, [9, 10, 10, 9, 10, 4]);
  assert.equal(current().status, 'paused');
});

test('rate changes restart at the visible frame and pause waits for an outstanding draw', async t => {
  const delayed = Promise.withResolvers();
  const { timeline, current, tick, draws } = player(t, {
    async draw({ step }) {
      if (step === 2) await delayed.promise;
      return receipt(step);
    },
  });
  await timeline.seek(1);
  timeline.play();
  await tick(14);
  timeline.setRate(2);
  await tick(17);
  assert.deepEqual(draws, [1]);
  await tick(24);
  assert.deepEqual(draws, [1, 2]);
  await tick(80);
  const paused = timeline.pause();
  assert.equal(current().status, 'pausing');
  timeline.setRate(0.25);
  delayed.resolve();
  await paused;
  await tick(240);
  assert.equal(current().status, 'paused');
  assert.equal(current().visible.step, 2);
  await timeline.step(1);
  assert.deepEqual(draws, [1, 2, 3]);
});

test('terminal draw is requested once, reports failure and cannot silently restart', async t => {
  const end = Promise.withResolvers();
  const { timeline, current, tick, draws, events } = player(t, {
    async draw({ step }) {
      if (step === 10) await end.promise;
      return receipt(step);
    },
  });
  await timeline.seek(1);
  timeline.play();
  await tick(180);
  await tick(300);
  assert.equal(current().status, 'playing');
  end.reject(Error('view timeout'));
  await flush();
  await tick(500);
  assert.deepEqual(draws, [1, 10]);
  assert.equal(current().visible.step, 1);
  assert.equal(current().status, 'failed');
  assert.equal(events.filter(e => e.status === 'ended').length, 0);
  await timeline.stop();
  assert.equal(current().status, 'paused');
});

test('late timing lookups and paints cannot advance a paused or disposed player', async t => {
  const lookup = Promise.withResolvers(), pending = Promise.withResolvers();
  const { timeline, current, tick, draws } = player(t, {
    dueStep: () => lookup.promise,
    draw: async ({step}) => step === 1 ? receipt(1) : pending.promise,
  });
  await timeline.seek(1);
  timeline.play();
  await tick(60);
  await timeline.pause();
  lookup.resolve(4);
  await flush();
  assert.deepEqual(draws, [1]);
  timeline.seek(5);
  await flush();
  const before = current();
  const stopped = timeline.dispose();
  pending.resolve(receipt(5));
  await stopped;
  assert.equal(current(), before);
});

test('a frame ID mismatch cannot confirm an address with the same step', async t => {
  const { timeline, current } = player(t);
  await timeline.seek(5, 'stale-id');
  assert.equal(current().status, 'failed');
  assert.equal(current().visible, undefined);
});

test('1game clock uses the visible anchor and keeps simultaneous and exact-end frames', async t => {
  const times = [0, 10, 10, 20];
  const { timeline, current, tick } = player(t, { first: 0, last: 3,
    draw: async ({ step }) => ({ step, timeMs: times[step] }),
    dueStep: (from, due) => lastDueStep(from, 3, due, step => times[step]),
  });
  await timeline.seek(0);
  timeline.play();
  await tick(8);
  timeline.setRate(2);
  for (const [at, step] of [[10, 0], [13, 2], [14, 2], [18, 3], [19, 3]]) {
    await tick(at);
    assert.equal(current().visible.step, step);
    assert.equal(current().playing, at < 19);
  }
  await timeline.step(-2.9);
  assert.equal((await timeline.settled()).step, 1);
  for (const delta of [NaN, Infinity, -0.5, 0]) assert.throws(() => timeline.step(delta));
  assert.throws(() => timeline.seek(-1, 'unknown'));
  timeline.play();
  timeline.setRate(0);
  await tick(1000);
  assert.equal(current().visible.step, 1);
  for (const rate of [-2, NaN, Infinity, 5]) {
    timeline.setRate(rate);
    assert.equal(current().rate, rate === 5 ? 5 : 1);
  }
});

test('pause during replay reset cancels autoplay and still settles at the start', async t => {
  const p = player(t, { changed: state => {
    if (state.target.step === 1 && state.status === 'seeking') p.timeline.pause();
  } });
  await p.timeline.seek(10);
  p.timeline.play();
  assert.equal((await p.timeline.settled()).step, 1);
  assert.equal(p.starts.length, 0);
});

test('compatible steps preserve intermediate positions and broken subscriptions cannot replay stale notifications', async t => {
  const { timeline, draws } = player(t);
  let calls = 0;
  assert.throws(() => timeline.subscribe(() => { calls++; throw Error('first'); }), /first/);
  const observed = [];
  const unsubscribe = timeline.subscribe(state => { observed.push(state.status); if (state.visible) throw Error('listener'); });
  await timeline.seek(1);
  timeline.step(1);
  timeline.step(1);
  timeline.step(-1);
  timeline.seek(7);
  await timeline.seek(8);
  assert.deepEqual(draws, [1, 2, 3, 2, 8]);
  assert.equal(calls, 1);
  assert.equal(observed.at(-1), 'paused');
  unsubscribe();
  await timeline.dispose();
  assert.throws(() => timeline.subscribe(() => {}));
});
