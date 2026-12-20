import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {patchAudioLifecycle,AUDIO_LIFECYCLE_PATCH} from '../../release/patch-web-audio-lifecycle.mjs';

const fixture=await readFile(new URL('../../test/fixtures/godot-4.8-audio.js',import.meta.url),'utf8');
const tick=async()=>{for(let i=0;i<5;i++)await Promise.resolve();};
function setup(){
 const stats={contexts:[],nodes:[],errors:[],nativeFinishes:0,stateCallbacks:0,intervalsCleared:0};
 const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};};
 class Node{
  constructor(){this.gain={value:1};this.playbackRate={value:1};this.listeners=new Map();this.stops=0;this.disconnects=0;this.starts=0;stats.nodes.push(this);}
  connect(){return this;}disconnect(){this.disconnects++;}start(){this.starts++;}stop(){this.stops++;}
  addEventListener(name,fn){this.listeners.set(name,fn);}removeEventListener(name){this.listeners.delete(name);}
 }
 class Context{
  constructor(){this.state='running';this.sampleRate=44100;this.currentTime=2;this.destination={channelCount:2};this.closeCalls=0;this.requests=new Map();this.audioWorklet={addModule:path=>{const next=deferred();this.requests.set(path,next);return next.promise;}};stats.contexts.push(this);}
  createBufferSource(){this.source=new Node();return this.source;}createGain(){return new Node();}createChannelSplitter(){return new Node();}createChannelMerger(){return new Node();}
  close(){this.closeCalls++;this.state='closed';this.onstatechange?.();return Promise.resolve();}
 }
 class Worklet extends Node{
  constructor(ctx){super();assert.equal(ctx.state,'running');this.context=ctx;this.port={closeCalls:0,postMessage(){},close(){this.closeCalls++;}};this.parameters=new Map(['id','scale'].map(name=>[name,{setValueAtTime(){}}]));}
 }
 const library={},scope={console,Float32Array,Int32Array,Promise,Map,Set,Array,parseInt,window:{AudioContext:Context},AudioWorkletNode:Worklet,
  setInterval:()=>17,clearInterval:()=>stats.intervalsCleared++,navigator:{},
  LibraryManager:{library},autoAddDeps(){},mergeInto:(target,values)=>Object.assign(target,values),
  GodotConfig:{locate_file:path=>path},GodotOS:{atexit(){}},
  GodotRuntime:{error:(...values)=>stats.errors.push(values),allocString:value=>value,free(){},heapSlice:()=>new Float32Array(8),heapSub:()=>new Float32Array(8)},HEAPF32:new Float32Array(8)};
 // Emscripten emits the inner $ object under this global. Rename the source
 // library wrapper so its lexical binding does not shadow that runtime global.
 const patched=patchAudioLifecycle(fixture).code.replace('const GodotAudioWorklet =','const GodotAudioWorkletLibrary =').replace('autoAddDeps(GodotAudioWorklet,','autoAddDeps(GodotAudioWorkletLibrary,').replace('mergeInto(LibraryManager.library, GodotAudioWorklet);','mergeInto(LibraryManager.library, GodotAudioWorkletLibrary);');
 runInNewContext(patched,scope);
 scope.GodotAudio=library.$GodotAudio;scope.GodotAudioWorklet=library.$GodotAudioWorklet;
 const audio=scope.GodotAudio,driver=scope.GodotAudioWorklet;
 const init=()=>{audio.init(44100,16,()=>stats.stateCallbacks++,()=>{});return stats.contexts.at(-1);};
 const ctx=init();
 const sample=()=>{
  const samples=audio.sample_driver;
  samples.createStream('source',{length:44100});
  samples.setBusCount(1);
  samples.setFinishedCallback(()=>stats.nativeFinishes++);
  const playback=samples.createPlayback('playback','source');
  playback.start(0);
  return playback;
 };
 return{scope,audio,driver,stats,ctx,init,sample};
}
const close=audio=>new Promise((resolve,reject)=>audio.close_async(resolve,reject));

test('pending module loads do not block close and cannot construct or start after retirement',async()=>{
 const s=setup();s.driver.create(2);s.driver.start(new Float32Array(4),new Float32Array(4),new Int32Array(4));s.driver.start_no_threads(0,8,()=>assert.fail('retired native callback'),0,8,()=>assert.fail('retired native callback'));
 s.sample();
 await close(s.audio);
 assert.equal(s.ctx.closeCalls,1);assert.equal(s.audio.sample_driver,null);assert.equal(s.driver.worklet,null);assert.equal(s.stats.nativeFinishes,0);
 for(const request of s.ctx.requests.values())request.resolve();await tick();
 assert.equal(s.stats.nodes.filter(node=>node.port).length,0);assert.equal(s.ctx.source.stops,1);assert.equal(s.stats.errors.length,0);
 await close(s.audio);assert.equal(s.ctx.closeCalls,1);
});

test('normal sample pause/resume and stream startup still work; shutdown retires all ports without native callbacks',async()=>{
 const s=setup();s.driver.create(2);s.driver.start(new Float32Array(4),new Float32Array(4),new Int32Array(4));const sample=s.sample();
 for(const request of s.ctx.requests.values())request.resolve();await tick();
 const source=s.ctx.source;
 assert.equal(source.starts,1);assert.ok(s.driver.get_node());
 sample.pause(true);assert.equal(source.playbackRate.value,0);
 sample.pause(false);assert.equal(source.playbackRate.value,1);assert.equal(source.starts,1);
 const stream=s.driver.worklet,streamMessage=stream.port.onmessage;
 const position=s.stats.nodes.find(node=>node.port&&node!==stream);
 const ended=source.onended,positionMessage=position.port.onmessage;
 await close(s.audio);await close(s.audio);
 assert.equal(s.ctx.closeCalls,1);assert.equal(source.stops,1);assert.equal(s.audio.sample_driver,null);
 assert.equal(position.port.closeCalls,1);assert.equal(stream.port.closeCalls,1);
 assert.doesNotThrow(()=>{ended({});positionMessage({data:[1,100]});streamMessage({data:'late'});});
 assert.equal(s.stats.nativeFinishes,0);assert.equal(s.stats.errors.length,0);
});

test('active sample completion keeps its callback and reusable position pool, then retirement closes the pool',async()=>{
 const s=setup();s.sample();s.ctx.requests.get('godot.audio.position.worklet.js').resolve();await tick();
 const worklet=s.stats.nodes.find(node=>node.port);s.ctx.source.onended({});
 assert.equal(s.stats.nativeFinishes,1);assert.equal(worklet.port.closeCalls,0);
 s.sample();await tick();
 assert.equal(s.stats.nodes.filter(node=>node.port).length,1);
 await close(s.audio);assert.equal(worklet.port.closeCalls,1);assert.equal(s.stats.nativeFinishes,1);
});

test('retired rejection is ignored, while active loading errors remain observable and close completes',async()=>{
 const retired=setup();retired.driver.create(2);const old=retired.driver.promise;await close(retired.audio);
 for(const request of retired.ctx.requests.values())request.reject(new Error('canceled download'));
 await old;await tick();assert.equal(retired.stats.errors.length,0);
 const active=setup();active.driver.create(2);active.driver.start();active.sample();
 const failed=assert.rejects(active.driver.promise,/HTTP 404/);
 for(const request of active.ctx.requests.values())request.reject(new Error('HTTP 404'));
 await failed;await tick();assert.equal(active.stats.errors.length,2);assert.ok(!active.stats.nodes.some(node=>node.port));await close(active.audio);assert.equal(active.ctx.closeCalls,1);
});

test('an old initialization cannot install nodes into a new context',async()=>{
 const s=setup();s.driver.create(2);const oldPromise=s.driver.promise;await close(s.audio);
 const current=s.init();s.driver.create(2);const newPromise=s.driver.promise;
 for(const request of s.ctx.requests.values())request.resolve();await oldPromise;await tick();assert.equal(s.driver.worklet,null);
 for(const request of current.requests.values())request.resolve();await newPromise;
 assert.equal(s.driver.worklet.context,current);await close(s.audio);assert.equal(current.closeCalls,1);assert.equal(s.ctx.closeCalls,1);
});

test('new init before the close microtask is not retired by the old driver',async()=>{
 const s=setup();s.driver.create(2);const oldPromise=s.driver.promise;
 const pending=close(s.audio),current=s.init();s.driver.create(2);const newPromise=s.driver.promise;
 for(const request of current.requests.values())request.resolve();await newPromise;
 const node=s.driver.worklet;assert.equal(node.context,current);
 await pending;assert.equal(s.driver.worklet,node);assert.equal(current.closeCalls,0);
 for(const request of s.ctx.requests.values())request.resolve();await oldPromise;await tick();
 assert.equal(s.driver.worklet,node);await close(s.audio);assert.equal(current.closeCalls,1);
});

test('source patch is repeatable and validates the complete owned sections instead of trusting a marker',()=>{
 const patched=patchAudioLifecycle(fixture);assert(patched.changed);assert.equal(patchAudioLifecycle(patched.code).changed,false);
 assert.throws(()=>patchAudioLifecycle('/* '+AUDIO_LIFECYCLE_PATCH+' */'),/E_AUDIO_PATCH_UNSUPPORTED/);
 assert.throws(()=>patchAudioLifecycle(fixture.replace('function pause(enable)', 'function pause()')),/E_AUDIO_PATCH_UNSUPPORTED/);
 assert.throws(()=>patchAudioLifecycle(patched.code.replace('session.retiring = true;','session.retiring = false;')),/E_AUDIO_PATCH_UNSUPPORTED/);
});
