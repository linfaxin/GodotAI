import assert from 'node:assert/strict';
import test from 'node:test';
import {createWorkerPlaytest} from '../dist/browser/dedicated/worker-playtest.js';
import {createRuntimeBinding} from '../dist/runtime-host.js';
import {ControlledPlaytestStore, PlaytestController, playtestCondition, playtestStepHasAction, validPlaytestStep} from '../dist/playtest/game.js';
import {LIVE_STORE_CHANNEL, readLiveStoreReply} from '../dist/playtest/live.js';

function fixture({initial = {count:0}, purpose, pointers, actions = ['count'], inputFrames = true, version = 1} = {}) {
  const store = new ControlledPlaytestStore('live-store', initial);
  const queue = [], replies = [], projectEvents = [];
  let now = 0, request = 0, physicsFrame = 0, paused = false;
  const worker = createWorkerPlaytest(purpose,{
    status: () => binding.playtestStatus(), startupComplete: () => true, now: () => now,
    post: value => { projectEvents.push(value); return true; },
    postLive: (request, owner, result) => { replies.push({request,owner,result}); return true; },
  });
  const binding = createRuntimeBinding({sessionId:'ordinary',role:'engine',
    schedule: task => queue.push(task),
    onPlaytest: (value,text,owner) => worker.event(value,text,owner),
    onPlaytestClosed: owner => worker.withdraw(owner),
  });
  binding.beginNativeEpoch('one');
  let channel, failResume = false;
  const delivered = [], heldActions = [], inputTimes = [];
  const count = (_step,input,held,inputTimeMs) => {
    heldActions.push([...held]);
    inputTimes.push(inputTimeMs);
    if (pointers) delivered.push({input, pointers:store.pointerEvents(), effects:store.external('hover')});
    store.update(state => { state.count += input.filter(edge => edge.pressed).length; });
  };
  const game = new PlaytestController({
    contract:{version,stateVersion:'live-store',tickRate:60,actions,assertions:{valid:'invariant'},
      ...(version === 2 && {archiveProtocol:9,storeHistoryMode:'dense',historyRequirement:'diagnostic'}),
      ...(inputFrames && {inputFrames:true}),...(pointers && {pointers:true})},
    store, staged:{}, pause:value=>{
      if (!value && failResume) { failResume = false; throw Error('Cannot resume'); }
      paused=value;
    }, observe:()=>({native:{},assertions:{valid:true}}),
    advance:(step,input,held,_delta,inputTimeMs)=>count(step,input,held,inputTimeMs),
    ...(inputFrames && {applyInput:count}), publish:value=>channel.emit(value),
  });
  const entry = binding.openEntry();
  function rebind(after) {
    channel?.dispose();
    channel = entry.capability.bindPlaytest(data => game.command(data));
    if (after) {
      channel.emit({channel:LIVE_STORE_CHANNEL,kind:'ready'});
      channel.ready();
    }
  }
  rebind(false);
  game.ready({pause:false});
  channel.ready();
  entry.ready();

  function command(command, {enqueue = false} = {}) {
    const id = ++request;
    const value = {channel:LIVE_STORE_CHANNEL,request:id,deadline: now + 1000,command};
    worker.command(value, (owner,packet,admit) => binding.receivePlaytestCommand(packet,owner,undefined,admit));
    if (enqueue) return id;
    pump();
    return resultOf(id,command);
  }
  function pump() { while (queue.length) queue.shift()(); }
  function resultOf(id,command) {
    const response = replies.find(item => item.request === id);
    return response && readLiveStoreReply(command,response.result,response.owner);
  }
  function clock() { return {physicsFrame:physicsFrame++,iteration:0,rendersBeforeStep:0}; }
  return {store,game,rebind,command,resultOf,pump,projectEvents,delivered,heldActions,inputTimes,
    failNextResume: () => { failResume = true; },
    qualify: () => game.postStep(clock()),
    tick: () => { if (!paused) game.advance(1/60); game.postStep(clock()); },
    expire: () => { now += 1000; },
    cancel: id => worker.command({channel:LIVE_STORE_CHANNEL,kind:'cancel',request:id},() => assert.fail('Expected control cancellation')),
    get paused(){return paused;},
  };
}

test('private live Store reads committed gameplay at startup, keep null and missing distinct, and bound snapshots', () => {
  const host = fixture({initial:{count:0, nil:null, unrelated:'z'.repeat(40_000)}});
  const read = path => host.command({kind:'read',path});
  const initial = read('/count').result;
  assert.deepEqual(initial, {kind:'snapshot',owner:1,path:'/count',found:true,value:0,step:0,simulationStep:0,
    storeRevision:0,inputTimeMs:0,history:{index:0,length:1,pruneEpoch:0},capabilities:{interpreted:true,pause:false,physics:false,inputOnly:false,pointers:false}});
  host.store.viewSnapshot({count:99,nil:null,unrelated:''});
  assert.equal(host.store.reader.getSnapshot().count,99);
  assert.deepEqual(read('/count').result,initial);
  assert.equal(read('/nil').result.value,null);
  assert.equal(read('/missing').result.found,false);
  assert.equal(read('').error.code,'too_large');
  assert.equal(read('/invalid~2path').error.code,'invalid_input');
  assert.equal(host.projectEvents.some(value=>value.channel===LIVE_STORE_CHANNEL),false);
});

test('normal input and physical stepping work without a recorded frame size dependency', () => {
  const host = fixture({initial:{count:0,unrelated:'z'.repeat(40_000)}});
  host.qualify();
  const owner = host.command({kind:'read',path:'/count'}).result.owner;
  const op = (kind,operationId,fields) => host.command({kind,owner,operationId,...fields});
  const inputOnly = {steps:1,inputOnly:true,input:[{action:'count',pressed:true}],until:{path:'/count',equals:1}};
  assert.equal(op('pause',1).result.status,'paused');
  const first = op('step',2,inputOnly).result;
  assert.deepEqual(first,{kind:'operation',owner,operationId:2,from:0,through:1,simulationStep:0,paused:true,status:'matched'});
  assert.deepEqual(op('operation',2).result,first);
  assert.deepEqual(op('step',2,inputOnly).result,first);
  assert.equal(op('step',2,{...inputOnly,until:{path:'/count',equals:9}}).error.code,'operation_conflict');
  assert.equal(op('step',3,{steps:3,until:inputOnly.until}).result.through,1);
  assert.equal(op('step',4,{steps:3,until:{path:'/missing',equals:null}}).result.status,'path_missing');
  assert.equal(host.store.storeHistory.getHistoryLength(),2);
  const physical = op('step',5,{steps:2,input:[{action:'count',pressed:true}],until:{path:'/count',equals:2}}).result;
  assert.equal(physical.status,'pending');
  assert.equal(host.game.budget(),1);
  host.tick();
  assert.equal(host.paused,true);
  assert.deepEqual(op('operation',5).result,{kind:'operation',owner,operationId:5,from:1,through:2,simulationStep:1,paused:true,status:'matched'});
  assert.equal(op('resume',6).result.status,'resumed');
  assert.equal(host.paused,false);
  assert.equal(host.command({kind:'read',path:'/count'}).result.value,2);
  const rootHistory = host.command({kind:'history',owner});
  assert.equal(rootHistory.error.code,'too_large');
  const page = host.command({kind:'history',owner,path:'/count',limit:2}).result;
  assert.deepEqual(page.entries.map(entry=>entry.value),[0,1]);
  assert.deepEqual(page.next,{pruneEpoch:0,index:2});
  const last = host.command({kind:'history',owner,path:'/count',cursor:page.next}).result;
  assert.deepEqual(last.entries.map(entry=>entry.value),[2]);
  assert.equal(host.command({kind:'history',owner,cursor:{pruneEpoch:99,index:0}}).error.code,'invalid_cursor');
});

test('a new conditional input is delivered once even if its predicate is already true or missing', () => {
  const host = fixture();
  host.qualify();
  const {owner} = host.command({kind:'read',path:'/count'}).result;
  const op = (kind,operationId,fields) => host.command({kind,owner,operationId,...fields}).result;
  assert.equal(op('pause',1).status,'paused');
  const tap = {steps:1,inputOnly:true,input:[{action:'count',pressed:true},{action:'count',pressed:false}]};
  const zero = {path:'/count',equals:0};
  assert.equal(op('step',2,{steps:3,until:zero}).through,0);
  const first = op('step',3,{...tap,until:zero});
  assert.deepEqual(first,{kind:'operation',owner,operationId:3,from:0,through:1,simulationStep:0,
    paused:true,status:'condition_not_met'});
  assert.deepEqual(op('step',3,{...tap,until:zero}),first);
  assert.deepEqual(op('operation',3),first);
  assert.equal(host.store.value.count,1);
  const missing = {path:'/missing',equals:null};
  assert.equal(op('step',4,{steps:3,until:missing}).through,1);
  const second = op('step',5,{...tap,until:missing});
  assert.equal(second.status,'path_missing');
  assert.equal(second.through,2);
  assert.equal(host.store.value.count,2);
  assert.deepEqual(host.heldActions,[[],[]]);
  const same = {path:'/count',equals:2};
  assert.equal(op('step',6,{steps:1,inputOnly:true,inputTimeMs:0,until:same}).through,3);
  assert.equal(op('step',7,{steps:1,inputTimeMs:80,until:same}).status,'pending');
  host.tick();
  assert.equal(op('operation',7).status,'matched');
  assert.deepEqual(host.inputTimes,[0,0,0,80]);
  assert.equal(op('step',8,{steps:3,input:tap.input,until:same}).status,'pending');
  for (let i=0;i<3;i++) host.tick();
  assert.equal(op('operation',8).status,'condition_not_met');
  assert.equal(host.store.value.count,3);
});

test('a negated Live wait stops after one increment, distinguishes retries and leaves the physics clock alone', () => {
  const host = fixture({actions:['increment']});
  host.qualify();
  const {owner} = host.command({kind:'read',path:'/count'}).result;
  const op = (kind,operationId,fields) => host.command({kind,owner,operationId,...fields});
  assert.equal(op('pause',1).result.status,'paused');
  const zero = {path:'/count',equals:0};
  const until = {...zero,not:true};
  const tap = {steps:1,inputOnly:true,input:[{action:'increment',pressed:true},{action:'increment',pressed:false}]};
  assert.equal(op('step',2,{...tap,until:{...zero,not:false}}).error.code,'invalid_input');
  assert.equal(host.store.value.count,0);
  const first = op('step',2,{...tap,until}).result;
  assert.deepEqual(first,{kind:'operation',owner,operationId:2,from:0,through:1,simulationStep:0,paused:true,status:'matched'});
  assert.deepEqual(op('step',2,{...tap,until}).result,first);
  assert.equal(op('step',2,{...tap,until:zero}).error.code,'operation_conflict');
  assert.deepEqual(op('operation',2).result,first);
  assert.deepEqual(op('step',3,{steps:3,until}).result,{...first,operationId:3,from:1});
  assert.equal(host.store.value.count,1);
  assert.deepEqual(host.heldActions,[[]]);
});

test('Live and manual steps use the same bounded Store predicate and preserve literal null', () => {
  const target = 'é'.repeat(2047);
  const store = {count:0, exact:target, large:target + 'x', nested:{'/~':[null]}, object:{a:1,b:[2]}};
  const host = fixture({initial:store});
  host.qualify();
  const {owner} = host.command({kind:'read',path:'/count'}).result;
  host.command({kind:'pause',owner,operationId:1});
  let operationId = 1;
  const step = args => host.command({kind:'step',owner,operationId:++operationId,steps:1,...args});
  for (const args of [{until:{field:'/exact',equals:target}}, {until:{path:'/exact',equals:store.large}},
    {until:{path:'/bad~',equals:1}}, {until:{path:'/exact',equals:target,not:false}},
    {until:{path:'/exact',equals:target,not:'true'}}, {input:Array(1)}, {events:[]}]) {
    assert.equal(validPlaytestStep({steps:1,...args}),false);
    assert.equal(step(args).error.code,'invalid_input');
  }
  let through = 0;
  for (const [path,equals,expected,not] of [['/exact',target,'matched'],['/nested/~1~0/0',null,'matched'],
    ['/object',{b:[2],a:1},'matched'],['/nested/~1~0/1',null,'missing'],['/large',target,'wait'],
    ['/exact',target,'wait',true],['/nested/~1~0/0',null,'wait',true],['/nested/~1~0/0',0,'matched',true],
    ['/object',{b:[2],a:1},'wait',true],['/nested/~1~0/1',null,'missing',true],['/large',target,'wait',true]]) {
    const until = {path,equals,...(not && {not})};
    assert.equal(validPlaytestStep({steps:1,until}),true);
    assert.equal(playtestCondition(store,until),expected);
    const result = step({until}).result;
    assert.equal(result.status,{matched:'matched',missing:'path_missing',wait:'pending'}[expected]);
    assert.equal(result.through,through);
    if (expected === 'wait') {
      host.tick();
      const settled = host.command({kind:'operation',owner,operationId}).result;
      assert.equal(settled.status,'condition_not_met');
      assert.equal(settled.through,++through);
    }
  }
  assert.equal(playtestStepHasAction({steps:1,input:[],pointers:[],storage:[],deltaMs:16}),false);
  for (const item of [{inputTimeMs:0},{inputOnly:true},{pointers:[{}]},{input:[{}]},{storage:[{}]}])
    assert.equal(playtestStepHasAction({steps:1,...item}),true);
});

test('a cached pause receipt describes its own operation, not the current preview', () => {
  const host = fixture();
  host.qualify();
  const read = () => host.command({kind:'read',path:'/count'}).result;
  const {owner} = read();
  const pause = {kind:'pause',owner,operationId:1};
  const first = host.command(pause).result;
  assert.equal(first.status,'paused');
  assert.equal(host.command({kind:'resume',owner,operationId:2}).result.status,'resumed');
  assert.deepEqual(host.command(pause).result,first);
  assert.equal(read().paused,undefined);
  assert.equal(host.paused,false);
});

test('a pause does not discard a physical press already queued before the scripted input', () => {
  const host = fixture();
  host.qualify();
  const read = () => host.command({kind:'read',path:'/count'}).result;
  const {owner} = read();
  host.game.input('count',true);
  host.game.input('count',false);
  assert.equal(host.command({kind:'pause',owner,operationId:1}).result.status,'paused');
  assert.equal(read().value,0);
  const result = host.command({kind:'step',owner,operationId:2,steps:1,inputOnly:true,
    input:[{action:'count',pressed:true},{action:'count',pressed:false}]}).result;
  assert.equal(result.status,'advanced');
  assert.equal(read().value,2);
});

test('an unmet condition advances exactly the requested number of physical steps', () => {
  const host = fixture();
  host.qualify();
  const {owner} = host.command({kind:'read',path:'/count'}).result;
  assert.equal(host.command({kind:'pause',owner,operationId:1}).result.status,'paused');
  const key = {owner,operationId:2};
  assert.equal(host.command({kind:'step',...key,steps:3,until:{path:'/count',equals:1}}).result.status,'pending');
  for (let i=0;i<3;i++) {
    assert.equal(host.game.budget(),1);
    host.tick();
  }
  assert.deepEqual(host.command({kind:'operation',...key}).result,{kind:'operation',...key,from:0,through:3,
    simulationStep:3,paused:true,status:'condition_not_met'});
});

test('live manual steps preserve the input clock until a single step explicitly advances it', t => {
  const host = fixture();
  let wallTime = 100;
  t.mock.method(Date, 'now', () => wallTime);
  host.qualify();
  const read = () => host.command({kind:'read',path:'/count'}).result;
  const {owner} = read();
  const op = (kind,operationId,fields) => host.command({kind,owner,operationId,...fields});
  host.game.input('count',true);
  host.tick();
  assert.equal(read().inputTimeMs,100);
  assert.equal(op('pause',1).result.status,'paused');
  wallTime = 900;
  const input = [{action:'count',pressed:false}];
  assert.equal(op('step',2,{steps:1,inputOnly:true,input}).result.status,'advanced');
  assert.equal(op('step',3,{steps:2}).result.status,'pending');
  host.tick();
  wallTime = 1400;
  host.tick();
  assert.deepEqual(host.inputTimes,[100,100,100,100]);
  assert.equal(op('step',4,{steps:2,inputTimeMs:850}).error.code,'invalid_input');
  assert.equal(op('step',4,{steps:1,inputTimeMs:99}).error.code,'invalid_input');
  assert.equal(op('step',4,{steps:1,inputOnly:true,inputTimeMs:850}).result.status,'advanced');
  assert.equal(op('step',5,{steps:1,inputTimeMs:875}).result.status,'pending');
  host.tick();
  assert.deepEqual(host.inputTimes.slice(-2),[850,875]);
  assert.equal(read().inputTimeMs,875);
  assert.equal(op('resume',6).result.status,'resumed');
  host.tick();
  assert.equal(read().inputTimeMs,wallTime);
});

test('paused live steps ignore new human input while still releasing a held pointer', () => {
  const host = fixture({pointers:true});
  host.qualify();
  const {owner} = host.command({kind:'read',path:'/count'}).result;
  const op = (kind,operationId,fields) => host.command({kind,owner,operationId,...fields}).result;
  const down = {phase:'down',device:'mouse',id:0,x:.5,y:.5};
  assert.equal(host.game.pointer(down),true);
  host.tick();
  assert.deepEqual(host.delivered.at(-1).pointers,[down]);
  assert.equal(op('pause',1).status,'paused');
  assert.equal(host.command({kind:'read',path:'/count'}).result.paused,true);
  host.game.input('count',true);
  assert.equal(host.game.pointer({...down,phase:'move'}),false);
  assert.equal(host.game.pointer({...down,device:'touch',id:1}),false);
  assert.equal(host.game.inputEffect('hover',42),false);
  const release = {...down,phase:'up'};
  assert.equal(host.game.pointer(release),true);
  const until = {path:'/count',equals:0};
  assert.equal(op('step',2,{steps:1,until}).through,1);
  assert.equal(host.delivered.length,1);
  assert.equal(op('step',3,{steps:1,inputOnly:true,until}).status,'matched');
  assert.deepEqual(host.delivered.at(-1),{input:[],pointers:[release],effects:[]});
  assert.equal(op('step',4,{steps:1}).status,'pending');
  assert.equal(host.command({kind:'read',path:'/count'}).result.paused,undefined);
  host.tick();
  assert.deepEqual(host.delivered.at(-1),{input:[],pointers:[],effects:[]});
  assert.equal(op('resume',5).status,'resumed');
  assert.equal(host.game.pointer(down),true);
});

test('live steps keep script-owned holds through physical input and resume', () => {
  const host = fixture();
  host.qualify();
  const {owner} = host.command({kind:'read',path:'/count'}).result;
  const op = (kind,operationId,fields) => host.command({kind,owner,operationId,...fields}).result;
  const input = [{action:'count',pressed:true}];

  host.game.input('count',true);
  host.tick();
  assert.deepEqual(host.heldActions.at(-1),['count']);
  assert.equal(op('pause',1).status,'paused');
  host.game.releaseInput();
  assert.equal(op('step',2,{steps:1,inputOnly:true}).status,'advanced');
  assert.deepEqual(host.heldActions.at(-1),[]);

  assert.equal(op('resume',3).status,'resumed');
  host.game.input('count',true);
  host.tick();
  assert.equal(op('pause',4).status,'paused');
  assert.equal(op('step',5,{steps:1,inputOnly:true,input}).status,'advanced');
  host.game.input('count',false);
  host.game.input('count',true);
  host.game.input('count',false);
  host.game.releaseInput();
  assert.equal(op('step',6,{steps:1}).status,'pending');
  host.tick();
  assert.deepEqual(host.heldActions.at(-1),['count']);
  assert.equal(op('operation',6).status,'advanced');
  const count = host.store.value.count;
  assert.equal(op('resume',7).status,'resumed');
  host.game.input('count',true);
  host.tick();
  assert.equal(host.store.value.count,count);
  host.game.input('count',false);
  host.tick();
  assert.deepEqual(host.heldActions.at(-1),['count']);
  assert.equal(op('pause',8).status,'paused');
  assert.equal(op('step',9,{steps:1,inputOnly:true,input:[{action:'count',pressed:false}]}).status,'advanced');
  assert.deepEqual(host.heldActions.at(-1),[]);
  assert.equal(op('resume',10).status,'resumed');
  host.game.input('count',true);
  host.tick();
  assert.equal(host.store.value.count,count+1);
});

test('a full live step executes its admitted script and defers a physical release', () => {
  const host = fixture({actions:['count','hold']});
  host.qualify();
  const {owner} = host.command({kind:'read',path:'/count'}).result;
  const op = (kind,operationId,fields) => host.command({kind,owner,operationId,...fields}).result;
  host.game.input('hold',true);
  host.tick();
  assert.equal(op('pause',1).status,'paused');

  const input = Array.from({length:48},(_,index) => ({action:'count',pressed:index%2===0}));
  assert.equal(op('step',2,{steps:1,input}).status,'pending');
  host.game.input('hold',false);
  host.tick();
  assert.equal(op('operation',2).status,'advanced');
  assert.equal(host.store.value.count,25);
  assert.deepEqual(host.heldActions.at(-1),['hold']);

  assert.equal(op('step',3,{steps:1,inputOnly:true}).status,'advanced');
  assert.deepEqual(host.heldActions.at(-1),[]);
  assert.equal(host.store.value.count,25);
});

test('live queued requests cannot execute after timeout, cancellation, or rebinding in the same run', () => {
  const host = fixture();
  host.qualify();
  const old = host.command({kind:'read',path:'/count'}).result.owner;
  const pause = {kind:'pause',owner:old,operationId:1};
  const timed = host.command(pause,{enqueue:true});
  host.expire();
  host.pump();
  assert.equal(host.resultOf(timed,pause).error.code,'timeout');
  const canceled = host.command(pause,{enqueue:true});
  host.cancel(canceled);
  host.pump();
  assert.equal(host.resultOf(canceled,pause),undefined);
  const stale = host.command(pause,{enqueue:true});
  host.rebind(true);
  host.pump();
  assert.equal(host.resultOf(stale,pause).error.code,'owner_changed');
  assert.equal(host.command(pause).error.code,'owner_changed');
  const current = host.command({kind:'read',path:'/count'}).result.owner;
  assert(current > old);
  assert.equal(host.paused,false);
  assert.equal(host.command({kind:'pause',owner:current,operationId:1}).result.paused,true);
});

test('archive capture purpose cannot issue ordinary control commands', () => {
  const host = fixture({purpose:'capture'});
  host.qualify();
  const owner = host.command({kind:'read',path:'/count'}).result.owner;
  assert.equal(host.command({kind:'pause',owner,operationId:1}).error.code,'unsupported');
  assert.equal(host.paused,false);
});

const touch = (id,phase,x=.75) => ({device:'touch',id,phase,x,y:.5});
const tap = [touch(1,'down'),touch(1,'up')];
function pausedPointers(options, beforePause) {
  const host = fixture({pointers:true,...options});
  host.qualify();
  const {owner,capabilities} = host.command({kind:'read'}).result;
  beforePause?.(host);
  assert.equal(host.command({kind:'pause',owner,operationId:1}).result.status,'paused');
  const step = (operationId,fields) => host.command({kind:'step',owner,operationId,steps:1,...fields});
  return {...host,owner,capabilities,step};
}

test('Live taps work on physics-only projects and settle once across retries', () => {
  const host = pausedPointers({inputFrames:false});
  assert.equal(host.capabilities.pointers,true);
  assert.equal(host.capabilities.inputOnly,false);
  const action = {pointers:tap,until:{path:'/count',equals:0}};
  assert.equal(host.step(2,{...action,inputOnly:true}).error.code,'not_ready');
  assert.equal(host.step(2,action).result.status,'pending');
  assert.equal(host.step(2,action).result.status,'pending');
  assert.equal(host.step(2,{pointers:tap}).error.code,'operation_conflict');
  host.tick();
  const receipt = host.step(2,action).result;
  assert.equal(receipt.status,'matched');
  assert.equal(receipt.through,1);
  assert.equal(receipt.simulationStep,1);
  assert.deepEqual(host.delivered.map(frame=>frame.pointers),[tap]);
  assert.deepEqual(host.store.activePointers(),[]);
  assert.equal(host.game.pointer(tap[1]),false);
  const wait = {steps:3,until:action.until};
  assert.equal(host.step(3,{...wait,pointers:[]}).result.through,1);
  assert.equal(host.step(3,wait).result.status,'matched');

  const unsupported = pausedPointers({pointers:false});
  assert.equal(unsupported.capabilities.pointers,false);
  assert.equal(unsupported.step(2,action).error.code,'unsupported');
  assert.equal(unsupported.step(2,{pointers:[],...wait}).result.status,'matched');
});

test('a cancelled Live tap cannot leak into the next step or discard a physical release', () => {
  for (const failure of ['rebind','resume']) {
    const host = pausedPointers({actions:['hold','count']},before => {
      before.game.input('hold',true);
      before.tick();
    });
    if (failure === 'resume') host.failNextResume();
    const action = {pointers:tap,input:[{action:'count',pressed:true}]};
    assert.equal(host.step(2,action).result.status,failure === 'resume' ? 'failed' : 'pending');
    host.game.input('hold',false);
    if (failure === 'rebind') host.rebind(true);
    const {owner} = host.command({kind:'read'}).result;
    assert.equal(host.store.hasPendingPointer,false);
    assert.equal(host.command({kind:'step',owner,operationId:3,steps:1}).result.status,'pending');
    host.tick();
    assert.deepEqual(host.delivered.at(-1),{input:[{action:'hold',pressed:false}],pointers:[],effects:[]});
  }
});

test('Live input frames deliver mixed gestures and keys in order, respecting the touch ID contract', () => {
  const input = [{action:'count',pressed:true},{action:'count',pressed:false}];
  for (const version of [1,2]) {
    const host = pausedPointers({version});
    const id = version === 2 ? -7 : 1;
    const pointers = [touch(id,'down'),touch(2,'down'),touch(2,'move',.2),touch(id,'cancel'),touch(2,'up',.2)];
    const action = {pointers,input,inputOnly:true,until:{path:'/count',equals:1}};
    const receipt = host.step(2,action).result;
    assert.equal(receipt.status,'matched');
    assert.equal(receipt.through,1);
    assert.equal(receipt.simulationStep,0);
    assert.deepEqual(host.step(2,action).result,receipt);
    assert.equal(host.step(2,{...action,pointers:tap}).error.code,'operation_conflict');
    assert.deepEqual(host.delivered,[{input,pointers,effects:[]}]);
    assert.deepEqual(host.store.activePointers(),[]);
    assert.equal(host.store.hasPendingPointer,false);
  }
});

test('Live gesture preflight rejects incomplete, malformed and oversized batches without queuing any input', () => {
  const host = pausedPointers();
  const input = [{action:'count',pressed:true}];
  const many = Array.from({length:9},(_,id)=>touch(id,'down'));
  for (const fields of [
    {pointers:[tap[0]]}, {pointers:[tap[1]]}, {pointers:[...tap,touch(2,'move')]},
    {pointers:[touch(-7,'down'),touch(-7,'up')]}, {pointers:[touch(1,'down',1.01),tap[1]]},
    {pointers:[{...tap[0],extra:true},tap[1]]}, {pointers:Array(2)}, {pointers:tap,steps:2},
    {pointers:[...many,...many.map(p=>touch(p.id,'up'))]}, {pointers:Array(13).fill(tap).flat()},
    {pointers:tap,input:[{action:'unsupported',pressed:true}]},
  ]) {
    assert.equal(host.step(2,{input,...fields}).error.code,'invalid_input');
    assert.equal(host.store.hasPendingPointer,false);
  }
  assert.equal(host.step(2,{inputOnly:true}).result.status,'advanced');
  assert.deepEqual(host.delivered,[{input:[],pointers:[],effects:[]}]);
  assert.equal(host.step(3,{pointers:Array(12).fill(tap).flat(),inputOnly:true}).result.status,'advanced');
  assert.equal(host.delivered.at(-1).pointers.length,24);

  const full = pausedPointers({},before => {
    for (let i=0;i<63;i++) assert(before.game.inputEffect('effect'+i,i));
  });
  assert.equal(full.step(2,{pointers:tap,input}).error.code,'invalid_input');
  assert.equal(full.store.hasPendingPointer,false);
  assert.equal(full.step(2,{}).result.status,'pending');
  full.tick();
  assert.deepEqual(full.delivered,[{input:[],pointers:[],effects:[]}]);
});

test('Live gesture injection never borrows physical presses or releases, including focus cancellation', () => {
  const mouse = {device:'mouse',id:0,phase:'down',x:.5,y:.5};
  for (const settled of [true,false]) {
    const host = pausedPointers({},before => {
      assert(before.game.pointer(mouse));
      if (settled) before.tick();
    });
    const click = {pointers:[mouse,{...mouse,phase:'up'}]};
    assert.equal(host.step(2,click).error.code,'busy');
    assert.equal(host.step(2,{pointers:tap}).error.code,'busy');
    if (settled) host.game.releaseInput('native-focus');
    else assert(host.game.pointer(click.pointers[1]));
    assert.equal(host.step(2,click).error.code,'busy');
    assert.equal(host.step(2,{inputOnly:true}).result.status,'advanced');
    assert.deepEqual(host.delivered.flatMap(frame=>frame.pointers),[mouse,{...mouse,phase:settled?'cancel':'up'}]);
    assert.equal(host.step(3,{...click,inputOnly:true}).result.status,'advanced');
    assert.deepEqual(host.delivered.at(-1).pointers,click.pointers);
    assert.deepEqual(host.store.activePointers(),[]);
  }
});
