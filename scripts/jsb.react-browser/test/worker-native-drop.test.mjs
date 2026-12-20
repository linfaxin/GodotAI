import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';
import {patchWorkerRuntimeFile} from '../../release/patch-web-worker-runtime.mjs';

const original=await readFile(new URL('../../test/fixtures/godot-4.8-input.js',import.meta.url),'utf8');
const source=patchWorkerRuntimeFile('platform/web/js/libs/library_godot_input.js',original).code;
const start=source.indexOf('const GodotInputDragDrop = {'),end=source.indexOf('mergeInto(LibraryManager.library, GodotInputDragDrop);',start);
const script=source.slice(start,end).replace('const GodotInputDragDrop =', 'const library =')+'\nlibrary.$GodotInputDragDrop';
const file=(name,options={})=>({isFile:true,file:resolve=>resolve({name,type:'text/plain',size:4,bytes:new ArrayBuffer(4),...options})});

function setup({copyError,unlinkError}={}){
 const files=new Set(),dirs=new Set(),log=[],errors=[];
 let active=true;
 const FS={
  mkdirTree:path=>dirs.add(path),
  analyzePath:path=>({exists:files.has(path)||dirs.has(path)}),
  unlink(path){if(unlinkError)throw unlinkError;files.delete(path);},
  rmdir:path=>dirs.delete(path),
 };
 const scope={Promise,Error,AggregateError,GodotRuntime:{error:error=>errors.push(error)},FS,
  GodotFS:{copy_to_fs(path){files.add(path);dirs.add(path.slice(0,path.lastIndexOf('/')));log.push('copy');if(copyError)throw copyError;}},
  FileReader:class{readAsArrayBuffer(value){
   const read=()=>{if(value.readError)this.onerror(value.readError);else{this.result=value.bytes;this.onload();}};
   if(value.onRead)value.onRead(read);else queueMicrotask(read);
  }},
 };
 // Mirror Emscripten's global binding, separate from the outer library object.
 const drop=runInNewContext(script,scope);
 scope.GodotInputDragDrop=drop;
 const run=(entries,callback=()=>{})=>{
  const completions=[];
  const event={preventDefault(){},dataTransfer:{items:entries.map(entry=>({getAsEntry:()=>entry}))},
   godotDropIsActive:()=>active,godotDropComplete:error=>{log.push('complete');completions.push(error);}};
  const pending=drop.handler(([root,...paths])=>{
   // DisplayServerWeb consumes the first path and deletes its tree after the callback.
   assert.ok(paths.every(path=>path.startsWith(root+'/')));
   log.push('callback');callback(paths);files.clear();dirs.clear();log.push('cleanup');
  })(event);
  return {pending,completions};
 };
 return {drop,run,files,dirs,log,errors,close:()=>{active=false;}};
}

test('credit follows native delivery and cleanup, including nested files',async()=>{
 const s=setup(),directory={name:'folder',isDirectory:true,createReader:()=>({readEntries:resolve=>resolve([file('a'),file('b')])})};
 const run=s.run([directory],paths=>{assert.equal(paths.length,1);assert.ok(paths[0].endsWith('/folder'));});
 await run.pending;
 assert.deepEqual(s.log,['copy','copy','callback','cleanup','complete']);
 assert.deepEqual(run.completions,[undefined]);
 assert.equal(s.files.size,0);
});

test('failed reads and size limits reject before copying and allow another drop',async()=>{
 const s=setup(),error=new Error('reader failed');
 const run=s.run([file('ok'),file('failed',{readError:error})]);await run.pending;
 assert.deepEqual(run.completions,[error]);
 const large=s.run([file('large',{size:s.drop.MAX_DROP_SIZE+1})]);await large.pending;
 assert.match(large.completions[0].message,/size limit/);
 assert.ok(!s.log.includes('copy'));
 const next=s.run([file('clean')]);await next.pending;assert.deepEqual(next.completions,[undefined]);
});

test('synchronous and asynchronous directory errors return credit',async()=>{
 const s=setup(),error=new Error('directory denied');
 for(const entry of [{isDirectory:true,createReader:()=>({readEntries:(_,reject)=>reject(error)})},
  {isFile:true,file(){throw error;}}]){
  const run=s.run([entry]);await run.pending;assert.deepEqual(run.completions,[error]);
 }
});

test('failed copy or callback removes partial files and reports cleanup errors',async()=>{
 const error=new Error('copy failed'),unlinkError=new Error('unlink denied');
 for(const options of [{copyError:error},{},{copyError:error,unlinkError}]){
  const s=setup(options),run=s.run([file('partial')],()=>{throw error;});await run.pending;
  if(options.unlinkError)assert.deepEqual(Array.from(run.completions[0].errors),[error,unlinkError]);
  else {assert.deepEqual(run.completions,[error]);assert.equal(s.files.size+s.dirs.size,0);}
 }
});

test('closing during a read prevents late writes and callbacks',async()=>{
 const s=setup();let finish;
 const reading=new Promise(resolve=>{finish=resolve;});
 let complete;
 const run=s.run([file('late',{onRead:fn=>{complete=fn;finish();}})]);
 await reading;assert.equal(run.completions.length,0);
 s.close();complete();await run.pending;
 assert.match(run.completions[0].message,/E_WORKER_DROP_RETIRED/);
 assert.deepEqual(s.log,['complete']);
});
