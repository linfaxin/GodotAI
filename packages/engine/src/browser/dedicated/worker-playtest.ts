import {CaptureEventReceiver} from '../../playtest/capture-frame-parts.js';
import {validPlaytestInputMap} from '../../playtest/input-lifecycle.js';
import {PLAYTEST_CHANNEL} from '../../playtest/game.js';
import {LIVE_STORE_CHANNEL, MAX_LIVE_STORE_TIMEOUT_MS, liveStoreError, liveStoreSequence, readLiveStoreCommand,
  type LiveStoreErrorCode} from '../../playtest/live.js';
import type {RuntimePlaytestStatus} from '../../runtime-host.js';
import type {ParkedDrawProof} from './worker-parked-probe.js';

type Packet=Record<string,unknown>;
type CaptureCommand='record'|'takeover';
type DrawCommand='view-frame'|'restore-checkpoint'|'present-parked'|'rollback-checkpoint';
type Operation={command:CaptureCommand|DrawCommand;request:number;owner:object|undefined};
type ActiveCapture={
  id:number;owner:object;manual:boolean;physical:boolean;
  paused?:boolean;drawLimit?:{until:number;next:number};
};
type ParkedProbe={
  step:number;owner:object;after?:number;proof?:ParkedDrawProof;
  capture?:ActiveCapture;
  batch?:{request:number;remaining:number;lastFrameSerial?:number};
};
const captureCommand=(value:unknown):value is CaptureCommand=>value==='record'||value==='takeover';
const captureSessionCommand=(value:unknown)=>value==='confirm-capture'||value==='capture-state'||value==='pause-capture'||value==='resume-capture'||value==='capture-input-frame'||value==='capture-storage';
const drawCommand=(value:unknown):value is DrawCommand=>value==='view-frame'||value==='restore-checkpoint'||value==='present-parked'||value==='rollback-checkpoint';

export function createWorkerPlaytest(purpose:'capture'|'verify'|undefined,options:{
  status():RuntimePlaytestStatus|undefined;
  startupComplete():boolean;
  post(data:Packet,serialized?:string):boolean;
  postLive?(request:number, owner:number, result:unknown):boolean;
  now?():number;
}) {
  const fragments=new CaptureEventReceiver();
  let capture:Operation|undefined,draw:(Operation&{step:number;positionId?:number})|undefined;
  let prepared:{owner:object;id:number}|undefined;
  let activeCapture:ActiveCapture|undefined;
  let trialScene:{owner:object;step:number;after:number}|undefined;
  let trial:{owner:object;step:number;request:number;active:boolean}|undefined;
  let inputGeneration=purpose?0:undefined;
  let renderSerial=0,iteration=0;
  let presentationUnconfirmed=false;
  let painted:{value:Packet;after:number;step:number}|undefined;
  let parkedProbe:ParkedProbe|undefined;
  function matches(pending:Operation|undefined,value:Packet,owner:object|undefined) {
    return !!pending&&value.request===pending.request&&value.command===pending.command&&owner===pending.owner;
  }
  function reject(command:unknown,request:unknown,reason:string) {
    options.post({channel:PLAYTEST_CHANNEL,kind:'rejected',command,request,reason});
  }
  function isCurrent(owner:object|undefined) { return options.status()?.identity===owner; }
  function trialReady(owner:object, step:unknown) {
    return inputGeneration===undefined && !trial && !draw && !capture && !activeCapture && !prepared &&
      !presentationUnconfirmed && trialScene?.owner===owner && trialScene.step===step && renderSerial>trialScene.after;
  }
  let liveBinding: {owner:object; generation:number}|undefined;
  let liveGeneration=0, liveRequest=0;
  const livePending = new Map<number, {owner:object; generation:number; deadline:number}>();
  const now = options.now ?? Date.now;
  function failLive(request:number, generation:number, code:LiveStoreErrorCode) {
    livePending.delete(request);
    options.postLive?.(request, generation, liveStoreError(code));
    return false;
  }
  type Deliver = (owner:object|undefined, packet?:Packet, admit?:()=>boolean)=>boolean;
  function deliverLive(value:Packet, deliver:Deliver) {
    const {request,deadline} = value;
    if (!liveStoreSequence(request) || !options.postLive) return false;
    if (value.kind === 'cancel') { livePending.delete(request); return false; }
    if (request <= liveRequest) return false;
    liveRequest = request;
    const command = readLiveStoreCommand(value.command);
    const time = now();
    if (!command || typeof deadline !== 'number' || !Number.isFinite(deadline) ||
      deadline > time + MAX_LIVE_STORE_TIMEOUT_MS + 1000) return failLive(request, 0, 'invalid_input');
    if (deadline <= time) return failLive(request, 0, 'timeout');
    if ((purpose !== undefined || trial) && command.kind !== 'read' && command.kind !== 'history') return failLive(request, 0, 'unsupported');
    for (const [id, pending] of livePending)
      if (time >= pending.deadline) failLive(id, pending.generation, 'timeout');
    const status = options.status(), current = liveBinding;
    if (!current || status?.identity !== current.owner)
      return failLive(request, 0, options.startupComplete() && (status?.ready || !status) ? 'unsupported' : 'not_ready');
    if (!status.ready) return failLive(request, current.generation, 'not_ready');
    if (command.owner !== undefined && command.owner !== current.generation)
      return failLive(request, current.generation, 'owner_changed');
    if (livePending.size >= 8) return failLive(request, current.generation, 'busy');
    livePending.set(request, {...current, deadline});
    const admit = () => livePending.has(request) &&
      (now() >= deadline ? failLive(request, current.generation, 'timeout') :
        liveBinding !== current || !isCurrent(current.owner) ? failLive(request, current.generation, 'owner_changed') : true);
    if (deliver(current.owner, {channel: LIVE_STORE_CHANNEL, request,
      command: {...command, owner:current.generation}}, admit)) return true;
    return failLive(request, current.generation, 'busy');
  }
  function readyToDraw(probe:ParkedProbe) {
    return parkedProbe===probe && probe.after===renderSerial && isCurrent(probe.owner)
      && (!probe.capture || probe.capture===activeCapture);
  }
  function forwardFrame(packet:Packet) {
    const sent=options.post(packet);
    const probe=parkedProbe;
    if(probe?.batch && probe.capture===activeCapture && packet.kind==='frame'){
      // Count only accepted frame envelopes. A multi-part frame has just one.
      if(!sent || --probe.batch.remaining<0)parkedProbe=undefined;
      else if(!probe.batch.remaining)probe.batch.lastFrameSerial=renderSerial;
    }
    return sent;
  }
  return {
    // Limit only the old, paused capture during a second instance's startup.
    // Keep occasional draws so native draw credit settles without a large jump.
    canDraw() {
      const limit=activeCapture?.drawLimit;
      if(!activeCapture||!limit)return true;
      const time=now();
      if(time>=limit.until||!isCurrent(activeCapture.owner)){
        activeCapture.drawLimit=undefined;
        return true;
      }
      if(time<limit.next)return false;
      limit.next=time+200;
      return true;
    },
    // A probe observes the next verified park or manual step and has one draw.
    armParkedProbe(step:number) {
      const status=options.status();
      if(!status?.ready||parkedProbe)return;
      const probe:ParkedProbe={step,owner:status.identity,capture:activeCapture?.manual?activeCapture:undefined};
      parkedProbe=probe;
      return {
        ready:()=>readyToDraw(probe),
        proof:()=>parkedProbe===probe&&isCurrent(probe.owner)?probe.proof:undefined,
        cancel:()=>{if(parkedProbe===probe)parkedProbe=undefined;},
      };
    },
    command(value:Packet, deliver:Deliver) {
      if (value.channel === LIVE_STORE_CHANNEL) return deliverLive(value, deliver);
      if(value.channel===PLAYTEST_CHANNEL+'/physical')return false;
      if(value.channel!==PLAYTEST_CHANNEL)return deliver(undefined);
      const command=value.command,request=value.request;
      if(typeof request!=='number'||!Number.isSafeInteger(request)||request<1)return false;
      const status=options.status(),owner=status?.identity;
      if (trial && command !== 'describe') { reject(command,request,'trial-active'); return false; }
      if (command === 'trial') {
        // A fresh ordinary preview is the only run without an input generation.
        // An installed replacement is not visible until its draw and commit.
        if (!status?.ready || !owner || typeof value.step !== 'number' || !trialReady(owner,value.step)) {
          reject(command,request,'trial-unavailable'); return false;
        }
        trial={owner,step:value.step,request,active:false};
      }
      if(command==='describe'&&purpose==='capture'&&!status&&options.startupComplete())
        return options.post({channel:PLAYTEST_CHANNEL,kind:'ack',command,request,recording:'unsupported'});
      if(command==='verify-parked-fork'&&(draw||capture||activeCapture||presentationUnconfirmed||prepared||!status?.ready||purpose==='verify')){
        reject(command,request,'fork-unavailable');return false;
      }
      if((draw||capture)&&(drawCommand(command)||captureCommand(command)||command==='resume'||command==='prepare'||command==='seek')){
        reject(command,request,'playtest-operation-pending');return false;
      }
      if(command==='commit-checkpoint'&&(!prepared||prepared.owner!==owner||prepared.id!==value.positionId||presentationUnconfirmed)){
        reject(command,request,'presentation-unconfirmed');return false;
      }
      if((presentationUnconfirmed||prepared)&&(command==='resume'||command==='takeover')){
        reject(command,request,'presentation-unconfirmed');return false;
      }
      if(command==='capture-step'&&(!activeCapture?.manual||activeCapture.owner!==owner)){
        reject(command,request,'playtest-manual-capture-unavailable');return false;
      }
      if((captureSessionCommand(command)||command==='end-recording'&&value.captureId!==undefined)
        &&(!activeCapture||activeCapture.owner!==owner||activeCapture.manual||value.captureId!==activeCapture.id)){
        reject(command,request,'capture-not-active');return false;
      }
      if(command==='capture-presentation'){
        const {captureId,covered,contractVersion}=value;
        if(purpose!=='capture'||!owner||!activeCapture||activeCapture.owner!==owner||
           activeCapture.manual||activeCapture.id!==captureId||typeof covered!=='boolean'||(covered&&!activeCapture.paused)){
          reject(command,request,'capture-presentation-unavailable');return false;
        }
        // Do not forward this hint to game code. A failed reply must never leave a limit set.
        activeCapture.drawLimit=undefined;
        const sent=options.post({channel:PLAYTEST_CHANNEL,kind:'ack',command,request,captureId,
          ...(contractVersion===2&&{contractVersion})});
        if(sent&&covered){
          const time=now();
          activeCapture.drawLimit={until:time+5000,next:time+200};
        }
        return sent;
      }
      if(activeCapture&&(command==='resume-capture'||command==='end-recording'))activeCapture.drawLimit=undefined;
      if(captureCommand(command)){
        if(!status?.ready||(command==='record'&&purpose!=='capture')||purpose==='verify'){
          reject(command,request,'playtest-recording-unavailable');return false;
        }
        if(activeCapture){reject(command,request,'playtest-capture-active');return false;}
        capture={command,request,owner};
      }
      if(drawCommand(command)){
        const step=command!=='restore-checkpoint'?value.step:
          value.frame&&typeof value.frame==='object'&&'step' in value.frame?value.frame.step:undefined;
        if(typeof step!=='number'||!Number.isSafeInteger(step)||step<0){reject(command,request,'invalid-presentation-target');return false;}
        const positionId=value.positionId;
        if(positionId!==undefined&&(typeof positionId!=='number'||!Number.isSafeInteger(positionId)||positionId<1)){
          reject(command,request,'invalid-presentation-target');return false;
        }
        if(activeCapture||prepared&&command!=='rollback-checkpoint'){
          reject(command,request,'playtest-operation-pending');return false;
        }
        draw={command,request,owner,step,positionId};
        presentationUnconfirmed=true;
      }
      // Input-only commands can synchronously emit both the frame and the ack.
      if(command==='end-recording' && parkedProbe?.capture===activeCapture && parkedProbe?.batch && !parkedProbe.proof)
        parkedProbe=undefined;
      if(command==='capture-step' && parkedProbe?.capture && parkedProbe.capture===activeCapture && !parkedProbe.proof){
        const advance=value.advance as Packet|undefined;
        if(parkedProbe.batch || advance?.until!==undefined || typeof advance?.steps!=='number')parkedProbe=undefined;
        else parkedProbe.batch={request,remaining:advance.steps};
      }
      if(deliver(owner,value))return true;
      if(command==='capture-step' && parkedProbe?.batch?.request===request)parkedProbe=undefined;
      if(command==='trial')trial=undefined;
      if(capture?.request===request)capture=undefined;
      if(draw?.request===request){draw=undefined;painted=undefined;}
      reject(command,request,'playtest-command-unavailable');
      return false;
    },
    event(value:Packet,serialized:string,owner?:object) {
      if (value.channel === LIVE_STORE_CHANNEL) {
        if (!owner || !isCurrent(owner) || !options.postLive) return false;
        if (value.kind === 'ready') {
          if (liveBinding?.owner !== owner) liveBinding = {owner,generation:++liveGeneration};
          return true;
        }
        const {request} = value;
        if (value.kind !== 'reply' || !liveStoreSequence(request)) return false;
        const pending = livePending.get(request);
        if (!pending || pending.owner !== owner || pending.generation !== liveBinding?.generation) return false;
        if (now() >= pending.deadline) return failLive(request, pending.generation, 'timeout');
        livePending.delete(request);
        return options.postLive(request,pending.generation,value.result);
      }
      if(value.channel!==PLAYTEST_CHANNEL)return owner===undefined&&options.post(value,serialized);
      if(!isCurrent(owner))return false;
      if(owner && value.kind==='ready' && value.trial===true)
        trialScene={owner,step:0,after:renderSerial};
      if(trialScene && trialScene.owner===owner && value.kind==='parked' && typeof value.step==='number')
        trialScene={owner,step:value.step,after:renderSerial};
      // Keep fragments within the project message budget until they reach the runner.
      if(value.kind==='capture-fragment')return !!owner&&fragments.accept(owner,value)&&options.post(value,serialized);
      if(value.transferId!==undefined&&(!owner||!fragments.takeParts(owner,value.transferId,value.transferChecksum)
        ||value.transferField!=='frame'&&value.transferField!=='initial'||value.transferField in value))return false;
      if(value.kind==='parked'&&parkedProbe&&!parkedProbe.capture&&parkedProbe.owner===owner&&parkedProbe.step===value.step)
        parkedProbe.after??=renderSerial;
      const response=value.kind==='ack'||value.kind==='rejected';
      if(response && value.command==='capture-step' && parkedProbe?.batch && parkedProbe.owner===owner
        && parkedProbe.capture===activeCapture && parkedProbe.batch.request===value.request && parkedProbe.after===undefined){
        // A premature ack and one arriving after the first draw are both terminal.
        if(value.kind!=='ack'||value.step!==parkedProbe.step||parkedProbe.batch.lastFrameSerial!==renderSerial)
          parkedProbe=undefined;
        else parkedProbe.after=renderSerial;
      }
      if(response && value.command==='trial'){
        if(!trial || trial.active || trial.owner!==owner || trial.request!==value.request)return false;
        if(value.kind==='rejected'){trial=undefined;return options.post(value,serialized);}
        if(value.step!==trial.step || value.trial!==true || value.captureId!==undefined){
          trial=undefined;reject('trial',value.request,'trial-unconfirmed');return false;
        }
        if(!options.post(value,serialized))return false;
        trial.active=true;
        return true;
      }
      if(response&&captureCommand(value.command)){
        if(!owner||!matches(capture,value,owner))return false;
        capture=undefined;
        if(value.kind==='rejected')return options.post(value,serialized);
        const generation=(inputGeneration??0)+1;
        if(!options.post({...value,captureId:generation}))return false;
        activeCapture={id:generation,owner,manual:value.manual===true,physical:validPlaytestInputMap(value.inputMap)};inputGeneration=generation;
        return true;
      }
      if(response&&drawCommand(value.command)){
        const operation=draw;
        if(!operation||!matches(operation,value,owner)||painted)return false;
        if(value.kind==='rejected'){draw=undefined;return options.post(value,serialized);}
        if(value.afterDraw!==true||value.step!==operation.step||value.positionId!==operation.positionId){
          draw=undefined;
          reject(value.command,value.request,'presentation-unconfirmed');
          return false;
        }
        painted={value,after:renderSerial,step:operation.step};
        if(trialScene && trialScene.owner===owner)
          trialScene={owner,step:operation.step,after:renderSerial};
        if(operation.command==='restore-checkpoint'&&parkedProbe&&!parkedProbe.capture&&parkedProbe.owner===owner&&parkedProbe.step===operation.step)
          parkedProbe.after??=renderSerial;
        return true;
      }
      if(value.kind==='capture-ended'&&activeCapture?.owner===owner&&activeCapture){
        const ended=options.post({...value,captureId:activeCapture.id});
        activeCapture=undefined;
        return ended;
      }
      if(value.kind==='capture-state-changed'||value.kind==='ack'&&captureSessionCommand(value.command)){
        if(!activeCapture||activeCapture.owner!==owner)return false;
        if(value.kind==='ack'&&(value.command==='pause-capture'||value.command==='resume-capture'||value.command==='capture-state')){
          activeCapture.paused=value.capturePaused===true||value.captureStatus==='paused';
          if(!activeCapture.paused)activeCapture.drawLimit=undefined;
        }
        return options.post({...value,captureId:activeCapture.id});
      }
      if(response&&value.command==='end-recording'&&value.kind==='ack'&&activeCapture){
        const captureId=activeCapture.id;
        activeCapture=undefined;
        return options.post({...value,captureId});
      }
      if(response&&value.command==='commit-checkpoint'&&value.kind==='ack'){
        if(!prepared||prepared.id!==value.positionId||prepared.owner!==owner)return false;
        prepared=undefined;
      }
      if(value.kind==='ack'&&value.command==='describe'){
        const status=options.status();
        const {trialReady:_ignored,...description}=value;
        return options.post({...description,recording:status?(status.ready?'eligible':'pending'):'unsupported',
          ...(value.trial===true && status?.ready && owner && trialReady(owner,value.step) && {trialReady:true}),
          ...(value.checkpointInPlace===true&&purpose!=='verify'&&{checkpointDrawCommit:true})});
      }
      const frame=value.frame;
      const clock={iteration,rendersBeforeStep:renderSerial,source:'worker'};
      const captureFields=activeCapture===undefined?{}:{captureId:activeCapture.id};
      if(value.transferId!==undefined&&value.transferField==='frame')
        return forwardFrame({...value,...captureFields,transferClock:clock});
      if(frame&&typeof frame==='object'&&!Array.isArray(frame)&&'clock' in frame&&frame.clock&&typeof frame.clock==='object'){
        return forwardFrame({...value,...captureFields,frame:{...frame,clock:{...frame.clock,...clock}}});
      }
      return options.post(value,serialized);
    },
    beginIteration(value:number) { iteration=value; },
    rendered(serial:number,atIteration:number,geometryEpoch:number) {
      if(!Number.isSafeInteger(serial)||serial<=renderSerial)return;
      if(parkedProbe&&readyToDraw(parkedProbe))
        parkedProbe.proof={step:parkedProbe.step,iteration:atIteration,renderSerial:serial,geometryEpoch};
      renderSerial=serial;
      if(!draw||!painted||serial<=painted.after||!isCurrent(draw.owner))return;
      if(!options.post({...painted.value,step:painted.step,iteration:atIteration,renderSerial:serial,geometryEpoch}))return;
      if(draw.command==='restore-checkpoint'&&draw.owner&&draw.positionId)prepared={owner:draw.owner,id:draw.positionId};
      if(draw.command==='rollback-checkpoint')prepared=undefined;
      draw=undefined;painted=undefined;presentationUnconfirmed=false;
    },
    physicalInput(generation:unknown,batch:unknown,deliver:Deliver) {
      const current=activeCapture;
      if(!current?.physical || current.manual || generation!==current.id || !batch ||
        (batch as Packet).captureId!==generation)return false;
      const admit=()=>activeCapture===current && !capture && !draw && isCurrent(current.owner);
      return admit() && deliver(current.owner,{channel:PLAYTEST_CHANNEL+'/physical',batch},admit);
    },
    acceptsInput(generation:unknown) {
      if(trial && (!trial.active || !isCurrent(trial.owner)))return false;
      if(draw||capture||activeCapture&&(activeCapture.manual||!isCurrent(activeCapture.owner)))return false;
      return inputGeneration===undefined||inputGeneration!==0&&generation===inputGeneration;
    },
    acceptsScriptedInput() { return !trial&&!draw&&!capture&&!activeCapture&&inputGeneration!==0; },
    withdraw(owner:object) {
      fragments.withdraw(owner);
      if(trialScene?.owner===owner)trialScene=undefined;
      if(trial?.owner===owner){
        if(trial.active)options.post({channel:PLAYTEST_CHANNEL,kind:'trial-ended',request:trial.request});
        else reject('trial',trial.request,'playtest-binding-closed');
        trial=undefined;
      }
      if(prepared?.owner===owner)prepared=undefined;
      if (liveBinding?.owner === owner) liveBinding = undefined;
      if (parkedProbe?.owner === owner) parkedProbe = undefined;
      for (const [request, pending] of livePending)
        if (pending.owner === owner) failLive(request, pending.generation, 'owner_changed');
      if(capture?.owner===owner){reject(capture.command,capture.request,'playtest-binding-closed');capture=undefined;}
      if(draw?.owner===owner){reject(draw.command,draw.request,'playtest-binding-closed');draw=undefined;painted=undefined;}
      if(activeCapture?.owner===owner){
        options.post({channel:PLAYTEST_CHANNEL,kind:'capture-ended',captureId:activeCapture.id,reason:'playtest-binding-closed'});
        activeCapture=undefined;
      }
    },
  };
}
