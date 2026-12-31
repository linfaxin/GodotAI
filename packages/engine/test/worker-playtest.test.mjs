import assert from 'node:assert/strict';
import test from 'node:test';
import {createWorkerPlaytest} from '../dist/browser/dedicated/worker-playtest.js';
import {prepareWorkerRunConfiguration} from '../dist/browser/dedicated/worker-protocol.js';
import {PLAYTEST_CHANNEL} from '../dist/playtest/game.js';
import {createRuntimeBinding} from '../dist/runtime-host.js';

const packet=fields=>({channel:PLAYTEST_CHANNEL,...fields});
function playtest(purpose,now){
  const outgoing=[];
  let status, startupComplete=false;
  const runtime=createWorkerPlaytest(purpose,{
    now,status:()=>status,startupComplete:()=>startupComplete,post:value=>{outgoing.push(value);return true;},
  });
  return {runtime,outgoing,setStatus:value=>{status=value;},finishStartup:()=>{startupComplete=true;},
    command:(command,request,deliver=()=>true,fields={})=>runtime.command(packet({command,request,...fields}),deliver),
    event:(fields,owner)=>runtime.event(packet(fields),JSON.stringify(packet(fields)),owner)};
}

test('only a ready Store binding admits capture input across Worker ports',()=>{
  const harness=playtest('capture'),{runtime,outgoing}=harness;
  const owner={},stale={};
  assert.equal(runtime.acceptsInput(undefined),false);
  assert.equal(harness.command('record',1),false);
  assert.equal(outgoing.at(-1).reason,'playtest-recording-unavailable');
  harness.setStatus({identity:owner,ready:false});
  harness.event({kind:'ack',command:'describe',request:2,controlled:true},owner);
  assert.equal(outgoing.at(-1).recording,'pending');
  harness.setStatus({identity:owner,ready:true});
  assert(harness.command('record',3,value=>value===owner));
  assert.equal(harness.event({kind:'ack',command:'record',request:3},stale),false);
  assert.equal(runtime.acceptsInput(1),false);
  assert(harness.event({kind:'ack',command:'record',request:3},owner));
  assert.equal(outgoing.at(-1).captureId,1);
  assert.equal(runtime.acceptsInput(1),true);
  assert.equal(runtime.acceptsInput(undefined),false);
  harness.setStatus({identity:stale,ready:true});
  assert.equal(runtime.acceptsInput(1),false);
  harness.setStatus({identity:owner,ready:true});
  assert.equal(harness.command('record',4),false);
  assert.equal(runtime.acceptsInput(1),true);
  runtime.beginIteration(4);
  runtime.rendered(3,4,1);
  harness.event({kind:'frame',frame:{step:1,clock:{physicsFrame:6}}},owner);
  assert.equal(outgoing.at(-1).captureId,1);
  assert.deepEqual(outgoing.at(-1).frame.clock,{physicsFrame:6,iteration:4,rendersBeforeStep:3,source:'worker'});
  assert(harness.event({kind:'capture-ended',reason:'step-capacity'},owner));
  assert.equal(outgoing.at(-1).captureId,1);
});

test('pausing and resuming preserve the active input generation and reject stale controls',()=>{
  const harness=playtest('capture'),{runtime,outgoing}=harness;
  const owner={};
  harness.setStatus({identity:owner,ready:true});
  assert(harness.command('record',1));
  assert(harness.event({kind:'ack',command:'record',request:1},owner));
  const {captureId}=outgoing.at(-1);
  assert.equal(harness.command('pause-capture',2,()=>assert.fail('stale command delivered'),{captureId:captureId+1}),false);
  assert.equal(outgoing.at(-1).reason,'capture-not-active');
  assert(harness.command('pause-capture',3,value=>value===owner,{captureId}));
  assert(harness.event({kind:'ack',command:'pause-capture',request:3,capturePaused:true,step:5},owner));
  assert.equal(outgoing.at(-1).captureId,captureId);
  assert(runtime.acceptsInput(captureId));
  assert(harness.command('resume-capture',4,value=>value===owner,{captureId}));
  assert(harness.event({kind:'ack',command:'resume-capture',request:4,capturePaused:false,step:5},owner));
  assert.equal(outgoing.at(-1).captureId,captureId);
  assert(runtime.acceptsInput(captureId));
  assert.equal(runtime.acceptsScriptedInput(),false);
  assert.equal(harness.command('capture-state',5,()=>assert.fail('stale query delivered'),{captureId:captureId+1}),false);
  assert.equal(outgoing.at(-1).reason,'capture-not-active');
  assert(harness.command('capture-state',6,value=>value===owner,{captureId}));
  assert.equal(harness.event({kind:'ack',command:'capture-state',request:6,captureStatus:'recording',step:5},{}),false);
  assert(harness.event({kind:'ack',command:'capture-state',request:6,captureStatus:'recording',step:5},owner));
  assert.equal(outgoing.at(-1).captureId,captureId);
});

test('ending capture restores scripted input while late physical packets still need the capture identity',()=>{
  const harness=playtest('capture'),{runtime,outgoing}=harness;
  const owner={};
  harness.setStatus({identity:owner,ready:true});
  assert.equal(runtime.acceptsScriptedInput(),false);
  assert(harness.command('record',1));
  assert(harness.event({kind:'ack',command:'record',request:1},owner));
  const {captureId}=outgoing.at(-1);
  assert.equal(runtime.acceptsScriptedInput(),false);
  assert(harness.command('end-recording',2));
  assert(harness.event({kind:'ack',command:'end-recording',request:2},owner));
  harness.setStatus(undefined);
  runtime.withdraw(owner);
  harness.setStatus({identity:{},ready:true});
  assert(runtime.acceptsScriptedInput());
  assert(runtime.acceptsInput(captureId));
  assert.equal(runtime.acceptsInput(undefined),false);
});

test('an unsent capture acknowledgement leaves the input generation unchanged',()=>{
  const owner={},outgoing=[];
  let postAvailable=false;
  const runtime=createWorkerPlaytest('capture',{
    status:()=>({identity:owner,ready:true}),startupComplete:()=>true,
    post:value=>{if(!postAvailable)return false;outgoing.push(value);return true;},
  });
  const begin=request=>runtime.command(packet({command:'record',request}),()=>true);
  const acknowledge=request=>runtime.event(packet({kind:'ack',command:'record',request}),'',owner);
  assert(begin(1));
  assert.equal(acknowledge(1),false);
  assert.equal(runtime.acceptsInput(1),false);
  postAvailable=true;
  assert(begin(2));
  assert(acknowledge(2));
  assert.equal(outgoing[0].captureId,1);
  assert(runtime.acceptsInput(1));
});

test('recording discovery reports unsupported after startup without a Store binding',()=>{
  const harness=playtest('capture');
  assert(harness.command('describe',1,owner=>owner===undefined));
  assert.deepEqual(harness.outgoing,[]);
  harness.finishStartup();
  assert(harness.command('describe',2,()=>assert.fail('unexpected project command')));
  assert.deepEqual(harness.outgoing,[packet({kind:'ack',command:'describe',request:2,recording:'unsupported'})]);
  const owner={};
  harness.setStatus({identity:owner,ready:false});
  assert(harness.command('describe',3,value=>value===owner));
});

test('opt-in run purposes affect identity while the legacy default keeps its wire shape',async()=>{
  const ordinary=await prepareWorkerRunConfiguration(),capture=await prepareWorkerRunConfiguration({playtestPurpose:'capture'});
  const verify=await prepareWorkerRunConfiguration({playtestPurpose:'verify'});
  assert(!Object.hasOwn(ordinary.configuration,'playtestPurpose'));
  assert.notEqual(capture.hash,ordinary.hash);
  assert.notEqual(capture.hash,verify.hash);
  await assert.rejects(()=>prepareWorkerRunConfiguration({playtestPurpose:'unknown'}),/E_WORKER_CONFIGURATION_FIELDS/);
  const harness=playtest('verify'),owner={};
  harness.setStatus({identity:owner,ready:true});
  assert.equal(harness.runtime.acceptsInput(undefined),false);
  assert.equal(harness.command('takeover',1),false);
});

test('restore must be presented and drawn by the current root before takeover can arm',()=>{
  const harness=playtest(undefined),{runtime,outgoing}=harness;
  const owner={};
  harness.setStatus({identity:owner,ready:true});
  assert.equal(harness.command('record',1),false);
  runtime.rendered(80,19,1);
  assert(harness.command('restore-checkpoint',2,undefined,{frame:{step:7}}));
  assert.equal(harness.command('takeover',3),false);
  assert.equal(outgoing.at(-1).reason,'playtest-operation-pending');
  runtime.rendered(81,20,1);
  assert.equal(harness.event({kind:'ack',command:'restore-checkpoint',request:2,step:7,afterDraw:true}),false);
  assert(harness.event({kind:'ack',command:'restore-checkpoint',request:2,step:7,afterDraw:true},owner));
  runtime.rendered(81,20,1);
  assert.equal(harness.command('resume',4),false);
  runtime.rendered(82,21,2);
  assert.deepEqual(outgoing.at(-1),packet({kind:'ack',command:'restore-checkpoint',request:2,step:7,afterDraw:true,iteration:21,renderSerial:82,geometryEpoch:2}));
  assert(harness.command('takeover',5));
  assert.equal(runtime.acceptsInput(undefined),false);
  assert(harness.event({kind:'ack',command:'takeover',request:5,step:7},owner));
  assert.equal(runtime.acceptsInput(1),true);
});

test('legacy v1 read commands stay on the project channel and remain unable to write',()=>{
  const harness=playtest(undefined),{runtime,outgoing}=harness;
  harness.finishStartup();
  assert(harness.command('describe',1,owner=>owner===undefined));
  assert(harness.command('view-frame',2,owner=>owner===undefined,{step:0}));
  assert(harness.event({kind:'ack',command:'view-frame',request:2,step:0,afterDraw:true}));
  runtime.rendered(1,1,1);
  assert.equal(outgoing.at(-1).renderSerial,1);
  assert.equal(harness.command('takeover',3),false);
  assert.equal(outgoing.at(-1).reason,'playtest-recording-unavailable');
});

test('a wrong presentation step never releases takeover',()=>{
  const harness=playtest(undefined),{runtime,outgoing}=harness,owner={};
  harness.setStatus({identity:owner,ready:true});
  assert(harness.command('restore-checkpoint',1,undefined,{frame:{step:7}}));
  assert.equal(harness.event({kind:'ack',command:'restore-checkpoint',request:1,step:8,afterDraw:true},owner),false);
  runtime.rendered(1,1,1);
  assert.equal(harness.command('takeover',2),false);
  assert.equal(outgoing.at(-1).reason,'presentation-unconfirmed');
});

test('runtime playtest command and event ownership ends with its entry',async()=>{
  const outgoing=[],commands=[],closed=[];
  const binding=createRuntimeBinding({sessionId:'capture',role:'engine',
    onPlaytest:(value,_serialized,owner)=>outgoing.push({value,owner}),
    onPlaytestClosed:owner=>closed.push(owner)});
  binding.beginNativeEpoch('one');
  const entry=binding.openEntry();
  const participant={beginClose(){},tick(){},seal(){},close(){}};
  assert.throws(()=>entry.capability.bindReactPlaytest.call({...entry.capability},participant,()=>{}),/E_RUNTIME_ENTRY/);
  assert.throws(()=>entry.capability.bindReactPlaytest(participant,()=>{}),/E_RUNTIME_REACT_PLAYTEST/);
  entry.capability.attachCleanup(participant);
  const channel=entry.capability.bindReactPlaytest(participant,value=>{commands.push(value);});
  assert.equal('purpose' in channel,false);
  const current=binding.playtestStatus();
  assert.equal(current.ready,false);
  assert.equal(binding.receivePlaytestCommand({a:1},{},()=>{}),false);
  assert(binding.receiveProjectCommand({ordinary:'queued before binding'}));
  assert(binding.receivePlaytestCommand({a:1},current.identity));
  assert(channel.emit({a:2}));
  await Promise.resolve();
  assert.deepEqual(commands,[{a:1}]);
  assert.equal(outgoing[0].owner,current.identity);
  channel.ready();
  assert.equal(binding.playtestStatus().ready,true);
  entry.close();
  assert.equal(binding.playtestStatus(),undefined);
  assert.equal(channel.emit({a:3}),false);
  assert.deepEqual(closed,[current.identity]);
});

test('a Native Store shares Worker capture and restore ownership without a renderer participant',async()=>{
  const outgoing=[],commands=[];
  const capture=createWorkerPlaytest('capture',{
    status:()=>binding.playtestStatus(),startupComplete:()=>true,
    post:value=>{outgoing.push(value);return true;},
  });
  const binding=createRuntimeBinding({sessionId:'capture',role:'engine',
    onPlaytest:(value,serialized,owner)=>capture.event(value,serialized,owner),
    onPlaytestClosed:owner=>capture.withdraw(owner)});
  binding.beginNativeEpoch('one');
  const {capability}=binding.openEntry();
  const send=(command,request,fields={})=>{
    const value=packet({command,request,...fields});
    return capture.command(value,owner=>binding.receivePlaytestCommand(value,owner));
  };
  const channel=capability.bindPlaytest(value=>{
    commands.push(value.command);
    const {command,request}=value;
    const fields=command==='restore-checkpoint'?{step:value.frame.step,afterDraw:true}:{};
    channel.emit(packet({kind:'ack',command,request,...fields}));
  });
  assert.throws(()=>capability.bindPlaytest(()=>{}),/E_RUNTIME_PLAYTEST/);
  assert.equal(send('record',1),false);
  assert.equal(capture.acceptsInput(1),false);
  channel.ready();
  assert(send('restore-checkpoint',2,{frame:{step:8}}));
  await Promise.resolve();
  assert.equal(send('takeover',3),false);
  assert.equal(outgoing.at(-1).reason,'playtest-operation-pending');
  capture.rendered(1,1,1);
  assert.equal(outgoing.at(-1).step,8);
  assert.equal(outgoing.at(-1).renderSerial,1);
  assert(send('takeover',4));
  await Promise.resolve();
  assert.equal(outgoing.at(-1).captureId,1);
  assert(capture.acceptsInput(1));
  binding.endNativeEpoch('one');
  assert.deepEqual(outgoing.at(-1),packet({kind:'capture-ended',captureId:1,reason:'playtest-binding-closed'}));
  assert.equal(binding.playtestStatus(),undefined);
  assert.equal(send('record',5),false);
  assert(!channel.emit(packet({kind:'frame'})));
  assert.deepEqual(commands,['restore-checkpoint','takeover']);
});

test('startup drawing is scoped to a confirmed paused capture, with local expiry and V1/V2 receipts',()=>{
  let time=0;
  const h=playtest('capture',()=>time),owner={};
  h.setStatus({identity:owner,ready:true});
  const draw=()=>h.runtime.canDraw();
  const limit=(covered,fields={})=>h.command('capture-presentation',4,()=>assert.fail('forwarded to driver'),{captureId:1,covered,...fields});
  assert(h.command('record',1));
  assert(h.event({kind:'ack',command:'record',request:1},owner));
  assert(!limit(true));
  assert(draw());
  assert(h.event({kind:'ack',command:'pause-capture',capturePaused:true},owner));
  assert(!limit(true,{captureId:2}));
  assert(limit(true,{contractVersion:2}));
  assert.deepEqual(h.outgoing.at(-1),packet({kind:'ack',command:'capture-presentation',captureId:1,request:4,contractVersion:2}));
  assert(!draw());
  time=200;
  assert(draw());
  assert(!draw());
  time=5000;
  assert(draw()&&draw());
  assert(limit(true));
  assert(!('contractVersion' in h.outgoing.at(-1)));
  assert(!draw());
  assert(limit(false)&&draw());
  assert(limit(true)&&!draw());
  assert(h.command('resume-capture',5,()=>true,{captureId:1}));
  assert(draw());
  assert(h.event({kind:'ack',command:'resume-capture',capturePaused:false},owner));
  assert(!limit(true));
  assert(h.event({kind:'ack',command:'capture-state',captureStatus:'paused'},owner));
  assert(limit(true)&&!draw());
  h.runtime.withdraw(owner);
  assert(draw()&&!limit(true));
});

test('manual and ended recordings do not retain startup limits',()=>{
  for(const manual of [false,true]){
    const h=playtest('capture',()=>10),owner={};
    h.setStatus({identity:owner,ready:true});
    assert(h.command('record',1));
    assert(h.event({kind:'ack',command:'record',request:1,manual},owner));
    if(!manual)assert(h.event({kind:'ack',command:'pause-capture',capturePaused:true},owner));
    assert.equal(h.command('capture-presentation',2,()=>assert.fail(),{captureId:1,covered:true}),!manual);
    assert.equal(h.runtime.canDraw(),manual);
    assert(h.event({kind:'capture-ended',reason:'step-capacity'},owner));
    assert(h.runtime.canDraw());
  }
});
