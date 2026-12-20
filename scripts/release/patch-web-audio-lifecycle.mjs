/** Pinned Godot 4.8 Web audio shutdown repair. */
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {audioLifecycleFunctions,workletLifecycleFunctions,anonymous} from './audio-lifecycle-v2.mjs';

export const AUDIO_LIFECYCLE_PATCH='godotjs-audio-lifecycle-v2';
const fail=label=>{throw Error('E_AUDIO_PATCH_UNSUPPORTED: '+label);};
// The complete library is pinned before editing. Only replace top-level
// methods of the two Emscripten objects, leaving other drivers intact.
function replace(code,kind,name,make){
 const object = kind==='audio'?'$GodotAudio: {':'$GodotAudioWorklet: {';
 const start = code.indexOf('\t\t'+name+': function (',code.indexOf(object));
 const end = code.indexOf('\n\t\t},',start)+4;
 if(start<0||end<4)fail(name);
 return code.slice(0,start+2)+make(code.slice(start+2,end))+code.slice(end);
}
const full=(fn,name)=>name+': '+anonymous(fn);
function prepend(body,text){const pattern=/\)\s*\{/;const match=pattern.exec(body);if(!match)fail('method header');const start=match.index+match[0].lastIndexOf('{');return body.slice(0,start+1)+'\n'+text+'\n'+body.slice(start+1);}
function apply(code){
  // In 4.8 the sample driver owns a per-context closure. Dispose its
  // pooled ports before it releases the context and detaches callbacks.
  code=code.replace('audioPositionWorkletNodes.splice(0, audioPositionWorkletNodes.length);',
   'audioPositionWorkletNodes.splice(0).forEach((node) => node.port.close());')
   .replace('ctx.audioWorklet.addModule(positionWorkletPath)', 'ctx.audioWorklet.addModule(positionWorkletPath).then(() => true, (error) => { if (ctx) GodotRuntime.error(error); return false; })')
   .replace('audioPositionWorkletPromise.then(attachWorklet)', 'audioPositionWorkletPromise.then((ready) => { if (ready) attachWorklet(); })');
 code=replace(code,'audio','init',body=>{
  const context=/GodotAudio\.ctx\s*=\s*ctx\s*;/;if(!context.test(body))fail('audio context assignment');
  body=body.replace(context,match=>match+`\nGodotAudio.lifecycle_patch_id = '${AUDIO_LIFECYCLE_PATCH}';\nGodotAudio.lifecycle_sequence = (GodotAudio.lifecycle_sequence || 0) + 1;\nconst lifecycle = {context: ctx, generation: GodotAudio.lifecycle_sequence, retiring: false, closed: false, closePromise: null};\nGodotAudio.lifecycle = lifecycle;`);
  body=body.replace(/ctx\.onstatechange\s*=\s*function\s*\(\)\s*\{/,match=>match+'\nif (!GodotAudio.lifecycle_active(lifecycle)) return;');
  body=body.replace(/GodotAudio\.interval\s*=\s*setInterval\(function\s*\(\)\s*\{/,match=>match+'\nif (!GodotAudio.lifecycle_active(lifecycle)) return;');
  body=body.replace(/GodotAudio\.ctx\.(baseLatency|outputLatency)/g,'ctx.$1');
  return body;
 });
 code=replace(code,'audio','create_input',body=>{
  body=prepend(body,'const lifecycle = GodotAudio.lifecycle;\nif (!GodotAudio.lifecycle_active(lifecycle)) return 1;');
  body=body.replace(/function\s+gotMediaInput\s*\(stream\)\s*\{/,match=>match+'\nif (!GodotAudio.lifecycle_active(lifecycle)) { for (const track of stream.getTracks()) track.stop(); return; }');
  return body.replace(/GodotAudio\.ctx\.createMediaStreamSource/g,'lifecycle.context.createMediaStreamSource');
 });
 for(const [kind,methods] of [['audio',audioLifecycleFunctions],['worklet',workletLifecycleFunctions]]){
  const helpers=[];
  for(const [name,fn] of Object.entries(methods)){
   if(name.startsWith('lifecycle_'))helpers.push(full(fn,name));
   else code=replace(code,kind,name,()=>full(fn,name));
  }
  const anchor=kind==='audio'?'$GodotAudio: {':'$GodotAudioWorklet: {';
  code=code.replace(anchor,anchor+'\n'+helpers.join(',\n')+',');
 }
 code=replace(code,'worklet','start_no_threads',body=>{
  body=prepend(body,'const session = GodotAudioWorklet.session; const pending = GodotAudioWorklet.promise;\nif (!pending || !GodotAudioWorklet.lifecycle_active(session)) return;');
  body=body.replace(/GodotAudioWorklet\.ring_buffer\s*=\s*new RingBuffer\(\)\s*;/,'const ring = new RingBuffer(); session.ring = ring; GodotAudioWorklet.ring_buffer = ring;');
  body=body.replace(/GodotAudioWorklet\.promise\.then\(function\s*\(\)\s*\{\s*const node\s*=\s*GodotAudioWorklet\.worklet\s*;/,'pending.then(function (node) {\nif (!node || !GodotAudioWorklet.lifecycle_active(session)) return;');
  body=body.replace(/if\s*\(!node\s*\|\|\s*!GodotAudio\.ctx\s*\|\|\s*GodotAudioWorklet\.closing\)\s*return\s*;/,'');
  body=body.replace(/GodotAudio\.ctx\.destination/g,'session.context.destination');
  body=body.replace(/if\s*\(!GodotAudioWorklet\.worklet\)/,'if (!GodotAudioWorklet.lifecycle_active(session))');
  body=body.replace(/GodotAudioWorklet\.ring_buffer\.(consumed|receive)/g,'ring.$1').replace(/GodotAudioWorklet\.worklet\.port/g,'node.port');
  const last=body.lastIndexOf('});');if(last<0)fail('start_no_threads continuation');body=body.slice(0,last)+'}, function () { /* create() reports active load errors. */ });'+body.slice(last+3);
  return body;
 });
 return code;
}
// Existing development templates have already gone through Emscripten.
// Only the source build can apply the lifecycle patch.
export function checkAudioGlue(code){
 if(!code.includes(AUDIO_LIFECYCLE_PATCH)||!code.includes('sample_driver'))fail('rebuild the Web template from patched Godot 4.8 sources');
 return {code,changed:false,patchId:AUDIO_LIFECYCLE_PATCH};
}
export function patchAudioLifecycle(code){
 const sha=createHash('sha256').update(code).digest('hex');
 if(sha==='1c64615d216285cada3917f85aabedc892315c117070adf6f4127231fbe0352c')return {code:apply(code),changed:true,patchId:AUDIO_LIFECYCLE_PATCH};
 if(sha==='05ac5e1019b26655569b8ecf365668878b47a714bd80ed795c43b5a0f4773269'||sha==='d2b0e5a2451606b36c115c92e75e3dc9d398880831ff26d068f4823be38165dd')return {code,changed:false,patchId:AUDIO_LIFECYCLE_PATCH};
 fail('expected Godot 4.8 Web audio library');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 const input=process.argv[2];if(!input)throw Error('Usage: node patch-web-audio-lifecycle.mjs <library_godot_audio.js> [output]');
 const before=await readFile(input,'utf8'),result=patchAudioLifecycle(before);await writeFile(process.argv[3]??input,result.code);
 console.log(JSON.stringify({patchId:result.patchId,changed:result.changed,beforeSha256:createHash('sha256').update(before).digest('hex'),afterSha256:createHash('sha256').update(result.code).digest('hex')}));
}
