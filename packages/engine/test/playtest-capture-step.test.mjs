import test from 'node:test';
import assert from 'node:assert/strict';
import { ControlledPlaytestStore, MAX_PLAYTEST_STEPS, PLAYTEST_CHANNEL, PlaytestController } from '../dist/playtest/game.js';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';
import { LIVE_STORE_CHANNEL } from '../dist/playtest/live.js';

const contract = { version: 1, stateVersion: 'test', tickRate: 60, actions: ['increment'], assertions: { reached: 'target' } };

test('rolling capture started at step zero keeps publishing past the full capture limit', () => {
  let last = 0;
  let ended;
  const controller = new PlaytestController({
    contract: { ...contract, checkpointVersion: 1, checkpointTakeover: true, checkpointRetention: true },
    store: new ControlledPlaytestStore('test', { count: 0 }),
    staged: {}, pause() {}, observe: () => ({ native: {}, assertions: { reached: false } }), advance() {},
    restore: { validate: () => true, rebuild() {}, present() {} },
    publish(event) {
      if (event.kind === 'frame') last = event.frame.step;
      if (event.kind === 'capture-ended') ended = event.reason;
      return true;
    },
  });
  controller.ready();
  controller.postStep({ physicsFrame: 0, iteration: 0, rendersBeforeStep: 0 });
  controller.command({ channel: PLAYTEST_CHANNEL, command: 'record', request: 1, rolling: true });
  controller.input('increment', true);
  controller.postStep({ physicsFrame: 0, iteration: 0, rendersBeforeStep: 0 });
  const target = MAX_PLAYTEST_STEPS + 2;
  for (let step = 1; step <= target; step++) {
    controller.advance(1 / 60);
    controller.postStep({ physicsFrame: step, iteration: step, rendersBeforeStep: step - 1 });
  }
  assert.equal(last, target);
  assert.equal(ended, undefined);
});

test('a checkpoint takeover crosses the full capture limit only in rolling mode', () => {
  const capable = { ...contract, checkpointVersion: 1, checkpointTakeover: true, checkpointRetention: true };
  for (const rolling of [false, true]) {
    const store = new ControlledPlaytestStore('test', { count: 0 });
    const events = [];
    const controller = new PlaytestController({
      contract: capable, store, pause() {},
      observe: state => ({ native: {}, assertions: { reached: state.count >= 2 } }),
      advance: () => store.update(draft => { draft.count++; }),
      restore: { validate: () => true, rebuild() {}, present() {} },
      publish: event => { events.push(event); return true; },
    });
    const clock = { physicsFrame: 1, iteration: 1, rendersBeforeStep: 0 };
    const command = (name, request, fields = {}) => controller.command({ channel: PLAYTEST_CHANNEL, command: name, request, ...fields });
    controller.ready();
    controller.postStep(clock);
    command('describe', 1);
    assert.equal(events.at(-1).rollingCapture, true);

    const step = MAX_PLAYTEST_STEPS - 1;
    const frame = { step, store: { count: 1 }, native: {}, assertions: { reached: false }, input: [], held: [], effects: [], clock,
      checkpoint: { timers: [], pending: [], heldOrder: [] } };
    command('restore-checkpoint', 2, { frame, steps: step });
    assert.equal(events.at(-1).kind, 'ack');
    command('takeover', 3, { manual: true, rolling });
    assert.equal(events.at(-1).kind, 'ack');
    command('capture-step', 4, { advance: { steps: 2 } });
    if (!rolling) {
      assert.equal(events.at(-1).reason, 'invalid-capture-step');
      command('capture-step', 5, { advance: { steps: 1 } });
    }
    const frames = rolling ? 2 : 1;
    for (let i = 0; i < frames; i++) { controller.advance(1 / 60); controller.postStep(clock); }
    assert.deepEqual(events.filter(event => event.kind === 'frame').map(event => event.frame.step),
      rolling ? [MAX_PLAYTEST_STEPS, MAX_PLAYTEST_STEPS + 1] : [MAX_PLAYTEST_STEPS]);
    assert.equal(events.at(-1).step, step + frames);
    assert.equal(store.value.count, 1 + frames);
  }
});

test('manual capture pauses at the first matching settled step and records logical edges', () => {
  const store = new ControlledPlaytestStore('test', { count: 0, values: { '/~': [null] } });
  const events = [];
  let paused;
  const controller = new PlaytestController({
    contract, store, staged: {}, pause: value => { paused = value; },
    observe: state => ({ native: {}, assertions: { reached: state.count >= 2 } }),
    advance: (_step, _input, held) => store.update(draft => { if (held.has('increment')) draft.count++; }),
    publish: event => { events.push(event); return true; },
  });
  const clock = { physicsFrame: 0, iteration: 0, rendersBeforeStep: 0 };
  const tick = () => { controller.advance(1 / 60); controller.postStep(clock); };
  const command = (name, request, fields = {}) => controller.command({ channel: PLAYTEST_CHANNEL, command: name, request, ...fields });
  controller.ready({ pause: false });
  controller.postStep(clock);
  command('record', 1, { manual: true });
  assert.equal(events.at(-1).manual, true);
  tick();
  assert.equal(store.step, 0);
  command('capture-step', 2, { advance: { steps: 5, input: [{ action: 'increment', pressed: true }], until: { path: '/count', equals: 2 } } });
  assert.equal(controller.budget(), 1);
  assert.equal(paused, false);
  command('capture-step', 3, { advance: { steps: 1 } });
  assert.equal(events.at(-1).reason, 'capture-step-unavailable');
  tick();
  controller.input('increment', false);
  controller.releaseInput();
  tick();
  assert.deepEqual(events.filter(event => event.kind === 'frame').map(({ frame }) => [frame.step, frame.store.count, frame.input]),
    [[1, 1, [{ action: 'increment', pressed: true }]], [2, 2, []]]);
  assert.deepEqual(events.at(-1), { channel: PLAYTEST_CHANNEL, kind: 'ack', command: 'capture-step', request: 2, step: 2 });
  assert.equal(paused, true);
  assert.equal(controller.budget(), 0);
  tick();
  assert.equal(store.step, 2);
  command('capture-step', 4, { advance: { steps: 1, input: [{ action: 'increment', pressed: false }],
    until: { path: '/values/~1~0/0', equals: null } } });
  tick();
  assert.deepEqual(events.at(-2).frame.held, []);
  assert.equal(events.at(-1).step, 3);
  // The host skips pure zero-step requests. The lower-level capture always delivers its first frame.
  command('capture-step', 5, { advance: { steps: 2, until: { path: '/missing', equals: null } } });
  tick();
  tick();
  assert.equal(events.at(-1).step, 4);
  assert.equal(events.at(-1).kind, 'ack');
  assert.equal(store.step, 4);
});

test('Live and manual batches settle on the first matching or missing frame, including the last allowed tick', () => {
  const press = [{action:'increment',pressed:true}];
  for (const live of [false,true]) for (const [path,equals,input,steps,status,not] of [
    ['/created',1,press,1,'matched'],
    ['/removed',true,press,1,'path_missing'],
    ['/absent',null,press,1,'path_missing'],
    ['/count',0,press,120,'condition_not_met'],
    ['/removed',false,[],2,'path_missing'],
    ['/time',2,[],2,'matched'],
    ['/time',120,[],120,'matched'],
    ['/count',0,press,1,'matched',true],
    ['/count',1,press,120,'condition_not_met',true],
    ['/removed',true,[],2,'path_missing',true],
  ]) {
    const store = new ControlledPlaytestStore('test', {count:0,time:0,removed:true});
    const events = [];
    const controller = new PlaytestController({
      contract, store, staged:{}, pause() {},
      observe: () => ({native:{},assertions:{reached:false}}),
      advance: (step,edges) => store.update(draft => {
        draft.time = step;
        if (edges.length) {
          draft.created = 1;
          draft.count += edges.length;
        }
        if (edges.length || step === 2) delete draft.removed;
      }),
      publish: event => { events.push(event); return true; },
    });
    const clock = step => ({physicsFrame:step,iteration:step,rendersBeforeStep:step});
    controller.ready({pause:false});
    controller.postStep(clock(0));
    const advance = {steps:120,input,until:{path,equals,...(not && {not})}};
    if (live) {
      controller.command({channel:LIVE_STORE_CHANNEL,request:1,command:{kind:'pause',owner:1,operationId:1}});
      controller.command({channel:LIVE_STORE_CHANNEL,request:2,command:{kind:'step',owner:1,operationId:2,...advance}});
    } else {
      controller.command({channel:PLAYTEST_CHANNEL,command:'record',request:1,manual:true});
      controller.command({channel:PLAYTEST_CHANNEL,command:'capture-step',request:2,advance});
    }
    for (let i=1;i<=steps;i++) {
      assert.equal(controller.budget(),1);
      controller.advance(1/60);
      controller.postStep(clock(i));
    }
    assert.equal(controller.budget(),0);
    assert.equal(store.value.time,steps);
    assert.equal(store.value.count,input.length);
    if (live) {
      controller.command({channel:LIVE_STORE_CHANNEL,request:3,command:{kind:'operation',owner:1,operationId:2}});
      assert.equal(events.at(-1).result.result.status,status);
      assert.equal(events.at(-1).result.result.through,steps);
    } else {
      assert.equal(events.at(-1).step,steps);
      assert.equal(events.filter(e => e.kind==='frame').length,steps);
    }
  }
});

test('manual input-only validation runs before queuing the first edge', () => {
  const store = new ControlledPlaytestStore('test', { count: 0 }, undefined, { scopedStorage:true });
  const events = [];
  const controller = new PlaytestController({
    contract:{...contract,inputFrames:true,pointers:true,storage:true,scopedStorage:true},
    store, staged:{}, pause() {}, advance() {},
    observe: () => ({native:{},assertions:{reached:false}}),
    publish: event => {events.push(event);return true;},
  });
  controller.ready();
  controller.postStep({physicsFrame:0,iteration:0,rendersBeforeStep:0});
  controller.command({ channel:PLAYTEST_CHANNEL,command:'record',request:1,manual:true });
  const send = advance => {
    controller.command({channel:PLAYTEST_CHANNEL,command:'capture-step',request:events.length+1,
      advance:{steps:1,inputOnly:true,inputTimeMs:0,...advance}});
    return events.at(-1);
  };
  const input = [{action:'increment',pressed:true}];
  const pointers = [{device:'mouse',id:0,phase:'down',x:0,y:1}];
  for (const invalid of [{input},{pointers},{input,pointers}])
    assert.equal(send({...invalid,until:{path:'/count',equals:0}}).reason,'input-frame-unavailable');
  for (const invalid of [{events:input},{input:Array(1)},{pointers:Array(1)},{storage:Array(1)},
    {until:{field:'/count',equals:0}},{until:{path:'/count',equals:0,not:false}},{until:{path:'/count',equals:0,not:'true'}}])
    assert.equal(send(invalid).reason,'invalid-capture-step');
  assert.equal(events.some(e => e.kind==='frame'),false);
  assert.equal(store.hasPendingEffects,false);
  assert.equal(send({storage:[{op:'set',scope:'save',key:'slot',value:{events:1}}]}).step,1);
  assert.deepEqual(events.at(-2).frame.input,[]);
  assert.deepEqual(events.at(-2).frame.pointers,[]);
  assert.deepEqual(store.storageSnapshot().save.slot,{events:1});
});

test('the worker admits capture-step only for a current manual capture owner', () => {
  const identity = {};
  const output = [];
  const worker = createWorkerPlaytest('capture', { status: () => ({ identity, ready: true }), startupComplete: () => true,
    post: event => { output.push(event); return true; } });
  const packet = (command, request, fields) => ({ channel: PLAYTEST_CHANNEL, command, request, ...fields });
  assert.equal(worker.command(packet('capture-step', 1), () => true), false);
  worker.command(packet('record', 2, { manual: true }), () => true);
  worker.event({ ...packet('record', 2, { manual: true }), kind: 'ack' }, '', identity);
  assert.equal(worker.acceptsInput(output.at(-1).captureId), false);
  assert.equal(worker.command(packet('capture-step', 3), owner => owner === identity), true);
});

test('manual takeover preserves the parked prefix and releases inherited input on the first scripted step', () => {
  const store = new ControlledPlaytestStore('test', { count: 0 });
  const events = [];
  let paused;
  const controller = new PlaytestController({
    contract, store, staged: {}, pause: value => { paused = value; },
    observe: state => ({ native: {}, assertions: { reached: state.count >= 2 } }),
    advance: (_step, _input, held) => store.update(draft => { if (held.has('increment')) draft.count++; }),
    publish: event => { events.push(event); return true; },
  });
  const clock = { physicsFrame: 1, iteration: 1, rendersBeforeStep: 0 };
  const tick = () => { controller.advance(1 / 60); controller.postStep(clock); };
  const command = (name, request, fields = {}) => controller.command({ channel: PLAYTEST_CHANNEL, command: name, request, ...fields });
  controller.ready();
  controller.postStep(clock);
  const { initial } = events[0];
  const input = [{ action: 'increment', pressed: true }];
  const held = ['increment'];
  command('prepare', 1, { contract, initial, steps: 1 });
  command('source', 2, { frames: [{
    step: 1, store: { count: 1 }, native: {}, assertions: { reached: false }, input, held, effects: [], clock,
  }] });
  command('seek', 3, { step: 1 });
  tick();
  assert.equal(events.at(-1).kind, 'parked');
  assert.equal(paused, true);

  command('takeover', 4, { manual: true });
  assert.equal(events.at(-1).manual, true);
  assert.equal(events.at(-1).step, 1);
  controller.input('increment', true);
  tick();
  assert.equal(store.step, 1);
  command('capture-step', 5, { advance: { steps: 1 } });
  assert.equal(events.at(-1).kind, 'started-branch');
  tick();
  assert.equal(paused, true);
  const first = events.find(event => event.kind === 'frame').frame;
  assert.deepEqual(first.input, [{ action: 'increment', pressed: false, cause: 'takeover' }]);
  assert.equal(first.store.count, 1);
  command('capture-step', 6, { advance: { steps: 1, input } });
  tick();
  assert.equal(store.value.count, 2);
  assert.deepEqual(events.filter(event => event.kind === 'started-branch').map(event => event.step), [1]);
  command('end-recording', 7);
  assert.equal(events.at(-1).step, 3);
});
