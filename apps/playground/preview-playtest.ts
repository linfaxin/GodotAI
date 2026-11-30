import {normalizedOrigin} from '@godot-js/engine/browser/protocol';
import {WORKER_PROTOCOL,isWorkerEnvelope} from '@godot-js/engine/browser/dedicated/worker-protocol';
import {startWorkerPreviewHost} from '@godot-js/engine/browser/dedicated/worker-host';
import {verifyPlaytestPreviewContext} from './src/playtest-preview-context';
import {suppressBrowserSave} from './src/browser-shortcuts';

suppressBrowserSave(window);
const configuredOrigin=new URL(location.href).searchParams.get('editorOrigin');
const editorOrigin=configuredOrigin?normalizedOrigin(configuredOrigin):undefined;
let connected=false;
let runtimeSnapshot:Readonly<Record<string,unknown>>|null=null;
Object.defineProperty(globalThis,'__playgroundRuntimeSession',{configurable:false,get:()=>runtimeSnapshot});
window.addEventListener('keydown',event=>{
 if(event.key==='Escape'&&event.isTrusted&&editorOrigin&&parent!==window)
  parent.postMessage({type:'godotjs-preview-escape',protocolVersion:WORKER_PROTOCOL},editorOrigin);
});
addEventListener('message',event=>{
 const message=event.data;
 if(!editorOrigin||connected||event.origin!==editorOrigin||event.source!==parent||!isWorkerEnvelope(message)||
  message.type!=='connect'||message.editorOrigin!==editorOrigin||event.ports.length!==1)return;
 connected=true;
 document.getElementById('connection-status')!.hidden=true;
 startWorkerPreviewHost(message,event.ports[0],{
  canvas:document.getElementById('canvas') as HTMLCanvasElement,
  verifyRelease:verifyPlaytestPreviewContext,
  onSnapshot(snapshot){
   runtimeSnapshot=snapshot;
   dispatchEvent(new CustomEvent('playground-runtime-session',{detail:snapshot}));
  },
 });
});
