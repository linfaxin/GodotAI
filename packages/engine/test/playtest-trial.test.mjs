import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createInputHost} from '../dist/browser/dedicated/worker-dom-host.js';
import {createWorkerPlaytest} from '../dist/browser/dedicated/worker-playtest.js';
import {ControlledPlaytestStore, PlaytestController, PLAYTEST_CHANNEL} from '../dist/playtest/game.js';
import {PlaytestSession} from '../dist/playtest/session.js';

const clock = n => ({iteration:n,physicsFrame:n,rendersBeforeStep:n});
const pointer = phase => ({device:'mouse',id:0,x:.75,y:.5,phase});
const checkpoint = {
  step:3, clock:clock(3), store:{count:2}, native:{}, assertions:{saved:true},
  input:[], held:[], effects:[], pointers:[pointer('down')], storage:{slot:2},
  checkpoint:{timers:[],pending:[],heldOrder:[]},
};

// Use the real Worker command gate, Session and controller. Simulate the
// compositor and input callback in the built-in pointer template.
function setup(t, {purpose, keyboard=false, version=keyboard?'counter-v1':'pointer-save-v1', trial=true, external=false}={}) {
  const owner={}, runId='preview', events=[], pointers=[], keys=[];
  let listener, serial=0, paused, iteration=0;
  const worker=createWorkerPlaytest(purpose,{
    status:()=>({identity:owner,ready:true}), startupComplete:()=>true,
    post(data){events.push(data);listener({type:'project',runId,data});return true;},
  });
  const session=new PlaytestSession({
    subscribe(fn){listener=fn;return ()=>{};},
    command(packet){return worker.command(packet,(_,p)=>controller.command(p));},
  },runId);
  t.after(()=>session.close());
  const draw=()=>worker.rendered(++serial,iteration,1);
  const store=new ControlledPlaytestStore(version,{count:0},undefined,external
    ? {storageBinding:{snapshot:()=>({slot:0}),replace(){assert.fail('unexpected write');}}}
    : keyboard ? undefined : {storage:{slot:0}});
  const controller=new PlaytestController({
    trial, store, inputMap:keyboard ? {keys:{Space:'increment'}} : {keys:{Space:'inspect'},canvasPointers:true}, staged:{},
    contract:{version:1,tickRate:60,stateVersion:version,...(!keyboard&&{storage:true,pointers:true}),
      checkpointVersion:1,checkpointInPlace:true,checkpointTakeover:true,historyRequirement:'diagnostic',
      actions:[keyboard?'increment':'inspect'],assertions:{saved:'target'}},
    pause(value){paused=value;},
    publish(data){
      if(data.afterDraw)queueMicrotask(draw);
      return worker.event(data,'',owner);
    },
    advance(step,input,held){
      keys.push([...held]);
      if(keyboard){
        if(input.some(edge=>edge.pressed))store.commit({count:store.read().count+1});
        return;
      }
      for(const p of store.pointerEvents()){
        pointers.push(p.phase);
        if(p.phase==='up'){
          const count=store.readStorage('slot')+1;
          store.writeStorage('slot',count);
          store.commit({count});
        }
      }
    },
    observe:state=>({native:{},assertions:{saved:state.count>0}}),
    restore:{validate:()=>true,rebuild(){},present(){}},
  });
  controller.ready();
  const tick=()=>{
    if(!paused)controller.advance(1/60);
    controller.postStep(clock(++iteration));
    draw();
  };
  return {controller,worker,session,events,store,tick,pointers,keys,
    restore:()=>session.restore(checkpoint,3,async()=>[]),
    enter:step=>session.send('trial',{step}),
    describe:()=>session.send('describe')};
}

for(const step of [0,3]) test('memory trial waits for input, preserves keys and emits no capture at step '+step,async t=>{
  const h=setup(t);
  assert.equal((await h.describe()).trialReady,undefined);
  await assert.rejects(h.enter(0),/trial-unavailable/);
  h.tick();
  if(step)await h.restore();
  const info=await h.describe();
  assert.equal(info.trial,true);
  assert.equal(info.trialReady,true);
  const ack=await h.enter(step);
  assert.equal(ack.step,step);
  assert.equal(h.worker.acceptsScriptedInput(),false);
  h.tick(); h.tick();
  assert.equal(h.store.step,step);
  assert.equal(h.controller.pointer(pointer('down')),true);
  h.controller.input('inspect',true);
  h.tick();h.tick();
  h.controller.releaseInput('native-focus');
  h.controller.releaseInput('native-focus');
  assert.equal(h.controller.pointer(pointer('up')),false);
  h.tick();
  assert.deepEqual(h.keys.at(-1),['inspect']);
  assert.equal(h.store.storageSnapshot().slot,step?2:0);
  h.controller.input('inspect',false);
  h.controller.pointer(pointer('down'));
  h.controller.pointer(pointer('up'));
  h.tick();
  assert.deepEqual(h.keys.at(-1),[]);
  assert.deepEqual(h.pointers,[...(step?['cancel']:[]),'down','cancel','down','up']);
  assert.equal(h.store.value.count,step?3:1);
  assert.equal(h.store.storageSnapshot().slot,h.store.value.count);
  assert(!h.events.some(e=>'captureId' in e || e.kind==='frame'||e.kind==='started-branch'));
});

for(const step of [0,3]) test('keyboard trial returns to the original Counter at step '+step,async t=>{
  const open=async()=>{
    const h=setup(t,{keyboard:true});
    h.tick();
    if(step){
      const {pointers,storage,...state}=checkpoint;
      await h.session.restore({...state,store:{count:3}},step,async()=>[]);
    }
    assert.equal(h.store.read().count,step);
    assert.equal(h.store.storageSnapshot(),undefined);
    return h;
  };
  const h=await open();
  assert.equal((await h.describe()).trialReady,true);
  await h.enter(step);
  h.controller.input('increment',true);
  h.tick(); h.tick();
  assert.equal(h.store.read().count,step+1);
  assert(!h.events.some(e=>'captureId' in e || e.kind==='frame'||e.kind==='started-branch'));
  h.session.close();
  await open();
});

test('trials reject other templates, bound saves, capture and verification runs',async t=>{
  for(const options of [{version:'other'},{version:'counter-v1'},{keyboard:true,trial:false},{external:true},{trial:false},{purpose:'capture'},{purpose:'verify'}]){
    const h=setup(t,options);
    h.tick();
    assert.equal((await h.describe()).trialReady,undefined);
    await assert.rejects(h.enter(0),/trial-unavailable/);
    assert.equal((await h.describe()).mode,'idle');
  }
});

test('trial requires the same installed source and settled state',async t=>{
  const h=setup(t);
  h.tick();
  await assert.rejects(h.enter(3),/replay-source-unavailable/);
  await h.restore();
  await assert.rejects(h.enter(0),/replay-source-unavailable/);
  await assert.rejects(h.enter(2),/trial-unavailable/);
  h.store.enqueue('unexpected',1);
  await assert.rejects(h.enter(3),/takeover-state-changed/);
  assert.equal((await h.describe()).mode,'parked');
});

test('only the requested owner and step can confirm a pending trial',()=>{
  const owner={},messages=[];
  const worker=createWorkerPlaytest(undefined,{
    status:()=>({identity:owner,ready:true}),startupComplete:()=>true,
    post(data){messages.push(data);return true;},
  });
  const event=(fields,target=owner)=>worker.event({channel:PLAYTEST_CHANNEL,...fields},'',target);
  const command={channel:PLAYTEST_CHANNEL,command:'trial',request:1,step:0};
  const reply={...command,kind:'ack',trial:true};
  event({kind:'ready',trial:true});
  worker.rendered(1,1,1);
  assert(worker.command(command,()=>true));
  assert.equal(worker.acceptsInput(undefined),false);
  assert.equal(event(reply,{}),false);
  assert.equal(event({...reply,request:2}),false);
  assert.equal(event({...reply,step:3}),false);
  assert.equal(messages.at(-1).reason,'trial-unconfirmed');
  assert.equal(event(reply),false);
  assert(worker.command({...command,request:2},()=>true));
  worker.withdraw(owner);
  assert.equal(event({...reply,request:2}),false);
  assert.equal(messages.at(-1).reason,'playtest-binding-closed');
});

test('trial-only forced mouse release preserves DOM focus and waits for a real return from background',async t=>{
  const win=Object.assign(new EventTarget(),{navigator:{},screen:{width:400,height:200}});
  const doc=Object.assign(new EventTarget(),{defaultView:win,visibilityState:'visible',hidden:false,hasFocus:()=>!doc.hidden});
  const canvas=Object.assign(new EventTarget(),{ownerDocument:doc,style:{},tabIndex:0,
    focus(){doc.activeElement=canvas;},blur(){assert.fail('unexpected host blur');},
    getBoundingClientRect:()=>({left:0,top:0,width:400,height:200})});
  const packets=[];
  const host=createInputHost({canvas,geometry:{width:400,height:200,dpr:1,epoch:1},
    sendInput:p=>packets.push([p.target,p.event,p.fields.button]),sendState(){}});
  t.after(()=>host.dispose());
  const event=(name,fields)=>canvas.dispatchEvent(Object.assign(new Event(name),fields));
  const press=()=>{
    event('pointerdown',{pointerId:1,pointerType:'mouse'});
    event('mousedown',{button:0,buttons:1});
  };
  host.setTrial(true);
  press();
  event('keydown',{code:'Space'});
  event('mousedown',{button:2,buttons:3});
  packets.length=0;
  event('pointercancel',{pointerId:1,pointerType:'mouse'});
  assert.deepEqual(packets.slice(0,4),[['canvas','blur',undefined],['canvas','focus',undefined],
    ['window','mouseup',0],['window','mouseup',2]]);
  assert(!packets.some(([,type])=>type==='keyup'));
  press();
  packets.length=0;
  doc.hidden=true;doc.visibilityState='hidden';doc.dispatchEvent(new Event('visibilitychange'));
  assert.deepEqual(packets.map(p=>p[1]),['keyup','blur','mouseup','pointerup']);
  doc.hidden=false;doc.visibilityState='visible';doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(packets.at(-1)[1],'focus');
  host.setTrial(false);
  press();
  packets.length=0;
  host.editorFocus(false);
  assert.deepEqual(packets.map(p=>p[1]),['mouseup','pointerup']);
});

test('returning to an interactive game restores keyboard focus only from the empty document body',async t=>{
  const win=Object.assign(new EventTarget(),{navigator:{},screen:{width:400,height:200}});
  const doc=Object.assign(new EventTarget(),{defaultView:win,body:{},visibilityState:'visible',hasFocus:()=>true});
  const canvas=Object.assign(new EventTarget(),{ownerDocument:doc,style:{},focus(){doc.activeElement=canvas;},
    getBoundingClientRect:()=>({left:0,top:0,width:400,height:200})});
  const host=createInputHost({canvas,geometry:{width:400,height:200,dpr:1,epoch:1},
    sendInput(){},sendState(){}});
  t.after(()=>host.dispose());
  const editor={};
  doc.activeElement=editor;
  win.dispatchEvent(new Event('focus'));
  assert.equal(doc.activeElement,editor);
  doc.activeElement=doc.body;
  win.dispatchEvent(new Event('focus'));
  assert.equal(doc.activeElement,canvas);
});
