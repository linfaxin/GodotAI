import {PLAYTEST_CHANNEL} from '../../playtest/game.js';
import type {RuntimePlaytestStatus} from '../../runtime-host.js';

type Packet=Record<string,unknown>;
type CaptureCommand='record'|'takeover';
type DrawCommand='view-frame'|'restore-checkpoint'|'present-parked';
type Operation={command:CaptureCommand|DrawCommand;request:number;owner:object|undefined};
const captureCommand=(value:unknown):value is CaptureCommand=>value==='record'||value==='takeover';
const captureSessionCommand=(value:unknown)=>value==='capture-state'||value==='pause-capture'||value==='resume-capture'||value==='capture-input-frame'||value==='capture-storage';
const drawCommand=(value:unknown):value is DrawCommand=>value==='view-frame'||value==='restore-checkpoint'||value==='present-parked';

export function createWorkerPlaytest(purpose:'capture'|'verify'|undefined,options:{
  status():RuntimePlaytestStatus|undefined;
  startupComplete():boolean;
  post(data:Packet,serialized?:string):boolean;
}) {
  let capture:Operation|undefined,draw:(Operation&{step:number})|undefined;
  let activeCapture:{id:number;owner:object;manual:boolean}|undefined;
  let inputGeneration=purpose?0:undefined;
  let renderSerial=0,iteration=0;
  let presentationUnconfirmed=false;
  let painted:{value:Packet;after:number;step:number}|undefined;
  function matches(pending:Operation|undefined,value:Packet,owner:object|undefined) {
    return !!pending&&value.request===pending.request&&value.command===pending.command&&owner===pending.owner;
  }
  function reject(command:unknown,request:unknown,reason:string) {
    options.post({channel:PLAYTEST_CHANNEL,kind:'rejected',command,request,reason});
  }
  function isCurrent(owner:object|undefined) { return options.status()?.identity===owner; }
  return {
    command(value:Packet,deliver:(owner:object|undefined)=>boolean) {
      if(value.channel!==PLAYTEST_CHANNEL)return deliver(undefined);
      const command=value.command,request=value.request;
      if(typeof request!=='number'||!Number.isSafeInteger(request)||request<1)return false;
      const status=options.status(),owner=status?.identity;
      if(command==='describe'&&purpose==='capture'&&!status&&options.startupComplete())
        return options.post({channel:PLAYTEST_CHANNEL,kind:'ack',command,request,recording:'unsupported'});
      if((draw||capture)&&(drawCommand(command)||captureCommand(command)||command==='resume'||command==='prepare'||command==='seek')){
        reject(command,request,'playtest-operation-pending');return false;
      }
      if(presentationUnconfirmed&&(command==='resume'||command==='takeover')){
        reject(command,request,'presentation-unconfirmed');return false;
      }
      if(command==='capture-step'&&(!activeCapture?.manual||activeCapture.owner!==owner)){
        reject(command,request,'playtest-manual-capture-unavailable');return false;
      }
      if(captureSessionCommand(command)&&(!activeCapture||activeCapture.owner!==owner||activeCapture.manual||value.captureId!==activeCapture.id)){
        reject(command,request,'capture-not-active');return false;
      }
      if(captureCommand(command)){
        if(!status?.ready||(command==='record'&&purpose!=='capture')||purpose==='verify'){
          reject(command,request,'playtest-recording-unavailable');return false;
        }
        if(activeCapture){reject(command,request,'playtest-capture-active');return false;}
        capture={command,request,owner};
      }
      if(drawCommand(command)){
        const step=command==='view-frame'||command==='present-parked'?value.step:
          value.frame&&typeof value.frame==='object'&&'step' in value.frame?value.frame.step:undefined;
        if(typeof step!=='number'||!Number.isSafeInteger(step)||step<0){reject(command,request,'invalid-presentation-target');return false;}
        draw={command,request,owner,step};
        presentationUnconfirmed=true;
      }
      if(deliver(owner))return true;
      if(capture?.request===request)capture=undefined;
      if(draw?.request===request){draw=undefined;painted=undefined;}
      reject(command,request,'playtest-command-unavailable');
      return false;
    },
    event(value:Packet,serialized:string,owner?:object) {
      if(value.channel!==PLAYTEST_CHANNEL)return owner===undefined&&options.post(value,serialized);
      if(!isCurrent(owner))return false;
      const response=value.kind==='ack'||value.kind==='rejected';
      if(response&&captureCommand(value.command)){
        if(!owner||!matches(capture,value,owner))return false;
        capture=undefined;
        if(value.kind==='rejected')return options.post(value,serialized);
        const generation=(inputGeneration??0)+1;
        if(!options.post({...value,captureId:generation}))return false;
        activeCapture={id:generation,owner,manual:value.manual===true};inputGeneration=generation;
        return true;
      }
      if(response&&drawCommand(value.command)){
        const operation=draw;
        if(!operation||!matches(operation,value,owner)||painted)return false;
        if(value.kind==='rejected'){draw=undefined;return options.post(value,serialized);}
        if(value.afterDraw!==true||value.step!==operation.step){
          draw=undefined;reject(value.command,value.request,'presentation-unconfirmed');return false;
        }
        painted={value,after:renderSerial,step:operation.step};
        return true;
      }
      if(value.kind==='capture-ended'&&activeCapture?.owner===owner&&activeCapture){
        const ended=options.post({...value,captureId:activeCapture.id});
        activeCapture=undefined;
        return ended;
      }
      if(value.kind==='capture-state-changed'||value.kind==='ack'&&captureSessionCommand(value.command))
        return !!activeCapture&&activeCapture.owner===owner&&options.post({...value,captureId:activeCapture.id});
      if(response&&value.command==='end-recording'&&value.kind==='ack')activeCapture=undefined;
      if(value.kind==='ack'&&value.command==='describe'){
        const status=options.status();
        return options.post({...value,recording:status?(status.ready?'eligible':'pending'):'unsupported'});
      }
      const frame=value.frame;
      if(frame&&typeof frame==='object'&&!Array.isArray(frame)&&'clock' in frame&&frame.clock&&typeof frame.clock==='object'){
        return options.post({...value,...(activeCapture===undefined?{}:{captureId:activeCapture.id}),
          frame:{...frame,clock:{...frame.clock,iteration,rendersBeforeStep:renderSerial,source:'worker'}}});
      }
      return options.post(value,serialized);
    },
    beginIteration(value:number) { iteration=value; },
    rendered(serial:number,atIteration:number,geometryEpoch:number) {
      if(!Number.isSafeInteger(serial)||serial<=renderSerial)return;
      renderSerial=serial;
      if(!draw||!painted||serial<=painted.after||!isCurrent(draw.owner))return;
      if(!options.post({...painted.value,step:painted.step,iteration:atIteration,renderSerial:serial,geometryEpoch}))return;
      draw=undefined;painted=undefined;presentationUnconfirmed=false;
    },
    acceptsInput(generation:unknown) {
      if(draw||capture||activeCapture&&(activeCapture.manual||!isCurrent(activeCapture.owner)))return false;
      return inputGeneration===undefined||inputGeneration!==0&&generation===inputGeneration;
    },
    acceptsScriptedInput() { return !draw&&!capture&&!activeCapture&&inputGeneration!==0; },
    withdraw(owner:object) {
      if(capture?.owner===owner){reject(capture.command,capture.request,'playtest-binding-closed');capture=undefined;}
      if(draw?.owner===owner){reject(draw.command,draw.request,'playtest-binding-closed');draw=undefined;painted=undefined;}
      if(activeCapture?.owner===owner){
        options.post({channel:PLAYTEST_CHANNEL,kind:'capture-ended',captureId:activeCapture.id,reason:'playtest-binding-closed'});
        activeCapture=undefined;
      }
    },
  };
}
