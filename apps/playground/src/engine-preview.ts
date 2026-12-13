import {PreviewRunner} from '@godot-js/engine/browser/runner';
import {WorkerPreviewRunner,supportsWorkerInteraction,supportsWorkerObservation,supportsWorkerRuntimeWrite,supportsInputScript,type WorkerRunnerEvent} from '@godot-js/engine/browser/dedicated/worker-runner';
import type {RunnerEvent} from '@godot-js/engine/browser/protocol';
import type {VerifiedRelease} from '@godot-js/engine/browser/verified-loader';
import {prepareWorkerRelease} from '@godot-js/engine/browser/release-adapter';
import type {ReleaseFacts} from '@godot-js/engine/release-assets';
import {prepareArchivedPlaytest,prepareBrowserArtifact} from '@godot-js/project-tools/browser';
import {samePlaytestRuntime,type PlaytestHeader,type PlaytestReleaseDocument,type PlaytestSiteDocument} from '@godot-js/engine/playtest/archive';
import {loadEngineRelease,loadReleaseContext,loadReleaseInputs,type ReleaseContext} from './engine-assets';
import {assertCompiledRelease,assertArtifactTarget,assertCurrentWorkerRelease} from './release-context';
import {assertArtifactReceipt} from '@godot-js/engine/identities';
import {resolveArchivedPlaytestPreview} from './playtest-archive-preview';
import {assertArtifactSet,type ArtifactSet} from '@godot-js/engine/artifact-set';
import type {DebugPreviewConfiguration} from './debug-api';
import type {PlaytestReleaseInputs} from './playtest-preview-context';

type PreviewSize={width:number;height:number};

/** A fresh cross-origin preview consumes the editor's pinned release tuple. */
export async function createEnginePreview(container:HTMLElement, listener:(event:RunnerEvent)=>void,options:{allowLegacyArtifacts?:boolean;onWorkerEvent?:(event:WorkerRunnerEvent)=>void}={}) {
 const manifest=await loadEngineRelease(),context=Object.freeze({...await loadReleaseContext()});
 let configured:string|undefined;
 let archivePreviewBase:unknown;
 let captureHistoryEnabled=true;
 let checkpointSeekEnabled:boolean|undefined;
 const config=await fetch('./preview-config.json',{cache:'no-cache'});
 if(config.ok){const value=await config.json();configured=value.previewOrigin;archivePreviewBase=value.playtestArchivePreviewBase;captureHistoryEnabled=value.playtestCaptureHistory!==false;if(typeof value.playtestCheckpointSeek==='boolean')checkpointSeekEnabled=value.playtestCheckpointSeek;}
 const search=new URL(location.href).searchParams;
 const override=search.get('previewOrigin');
 if(override)configured=override;
 captureHistoryEnabled &&= search.get('playtestCaptureHistory')!=='0';
 if(search.has('playtestCheckpointSeek'))checkpointSeekEnabled=search.get('playtestCheckpointSeek')==='1';
 if(!configured&&['localhost','127.0.0.1','[::1]'].includes(location.hostname)){
  const local=new URL(context.releaseRoot);local.hostname=location.hostname==='localhost'?'127.0.0.1':'localhost';configured=local.href;
 }
 if(!configured)throw Error('请在 preview-config.json 配置独立的预览站点 previewOrigin');
 const previewRoot=new URL(configured.replace(/\/$/,'')+'/');
 if(previewRoot.pathname==='/')previewRoot.pathname=new URL(context.releaseRoot).pathname;
 const requested=new URL(location.href).searchParams;
 if(requested.has('executionBackend')&&requested.get('executionBackend')!=='worker')throw Error('E_EXECUTION_BACKEND_RETIRED: this playground runs in Worker only');
 const presentationBackend=requested.get('presentationBackend')??'direct';
 if(!['direct','bitmap'].includes(presentationBackend))throw Error('E_PRESENTATION_BACKEND');
 const preview=new URL('preview.html',previewRoot);
 if(preview.origin===location.origin)throw Error('预览站点须使用独立域名或端口');
 let release:VerifiedRelease&{releaseContext:ReleaseContext};
 const allowLegacyArtifacts=options.allowLegacyArtifacts===true&&manifest.artifactReceiptVersion!==2;
 const execution=manifest.execution??manifest.engine.execution;
 const pthread=execution?.executionModel==='proxy-pthread';
 let target:ReleaseFacts|undefined;
 let configuration:DebugPreviewConfiguration|undefined;
 let runner:PreviewRunner|WorkerPreviewRunner;
 let archivedRunner:WorkerPreviewRunner|undefined;
 const benchmark=requested.get('benchmarkTimings')==='1';
 const createWorkerRunner=(release:VerifiedRelease&{releaseContext:ReleaseContext;playtestReleaseInputs?:PlaytestReleaseInputs},
  previewUrl=preview.href, mount=container)=>new WorkerPreviewRunner({
  container:mount,previewUrl,release,deadlines:{initializing:120_000,starting:60_000,downloading:120_000},
  configuration:{presentationBackend:presentationBackend as 'direct'|'bitmap',...(benchmark?{budgets:{benchmarkTimingSamples:512}}:{})},
 });
 if(!pthread){
  const inputs=await loadReleaseInputs();
  if(!inputs.siteManifestBytes)throw Error('E_WORKER_CANDIDATE_ABI');
  const prepared=await prepareWorkerRelease({...inputs,siteManifestBytes:inputs.siteManifestBytes,previewBaseUrl:previewRoot.href,
   presentationBackend:presentationBackend as 'direct'|'bitmap',allowedOrigins:[preview.origin],cachePolicy:context.publicAssets?'public-immutable':'revalidate'});
  assertCurrentWorkerRelease(prepared.facts);
  if(prepared.facts.descriptorSha256!==context.descriptorHash||prepared.facts.candidateId!==context.candidateId)throw Error('E_PREVIEW_RELEASE_CONTEXT');
  target=prepared.facts;release={...prepared.release,releaseContext:context};
  configuration={executionBackend:'worker',presentationBackend:presentationBackend as 'direct'|'bitmap'};
  runner=createWorkerRunner(release);
  if(options.onWorkerEvent)runner.subscribe(options.onWorkerEvent);
 }else{
  if(manifest.runtimeAbi)throw Error('E_WORKER_CANDIDATE_ABI');
  const resolve=(asset:import('./engine-assets').ReleaseAsset)=>({...asset,url:new URL(asset.path,previewRoot).href});
  release={releaseId:manifest.id,profile:manifest.runtimeProfile,releaseContext:context,
   engineJs:resolve(manifest.engine.javascript),engineWasm:resolve(manifest.engine.wasm),
   worklets:(manifest.engine.worklets??[]).map(asset=>({...resolve(asset),name:asset.path.split('/').at(-1)!.replace(/\.gz$/,'')})),
   execution,artifactReceiptVersion:manifest.artifactReceiptVersion,
   workerAssets:(manifest.engine.workerAssets??execution?.workerAssets??[]).map(asset=>({...resolve(asset),name:asset.path.split('/').at(-1)!.replace(/\.gz$/,''),role:asset.role})),
   allowedOrigins:[preview.origin],cachePolicy:context.publicAssets?'public-immutable':'revalidate'};
  runner=new PreviewRunner({container,previewUrl:preview.href,release,deadlines:{initializing:120_000,starting:60_000,downloading:120_000},allowLegacyArtifacts});
 }
 runner.subscribe(listener);
 let operationSequence=0,verificationEpoch=0,disposed=false;
 let verification: {stop():Promise<void>}|undefined;
 async function stopArchive(playback=archivedRunner){
  if(!playback)return;
  await playback.dispose();
  if(archivedRunner===playback)archivedRunner=undefined;
 }
 function assertLaunch(operation:number,signal?:AbortSignal,isolated=false){
  if(signal?.aborted||disposed||operation!==(isolated?verificationEpoch:operationSequence))throw new DOMException('Superseded','AbortError');
 }
 function previewSize():PreviewSize{
  const frame=container.querySelector('iframe');
  if(frame?.clientWidth&&frame.clientHeight)return {width:frame.clientWidth,height:frame.clientHeight};
  // Share the frame's CSS so the browser applies the same border rounding.
  const probe=container.ownerDocument.createElement('div');
  probe.className='preview-size-probe';
  probe.style.visibility='hidden';
  container.append(probe);
  const {clientWidth,clientHeight}=probe;
  probe.remove();
  return {width:Math.max(1,clientWidth),height:Math.max(1,clientHeight)};
 }
 async function startVerification(
  verified:VerifiedRelease&{releaseContext:ReleaseContext;playtestReleaseInputs?:PlaytestReleaseInputs},
  previewUrl:string,artifact:Parameters<WorkerPreviewRunner['run']>[0],signal:AbortSignal,operation:number,
  viewport=previewSize()){
  assertLaunch(operation,signal,true);
  if(verification)throw Error('E_PLAYTEST_VERIFICATION_BUSY');
  const document=container.ownerDocument;
  const surface=document.createElement('aside');
  surface.className='playtest-verification-preview';
  surface.setAttribute('aria-hidden','true');
  Object.assign(surface.style,{width:viewport.width+'px',height:viewport.height+'px'});
  surface.inert=true;
  document.body.append(surface);
  let transport:WorkerPreviewRunner;
  try{transport=createWorkerRunner(verified,previewUrl,surface);}
  catch(error){surface.remove();throw error;}
  let stopping:Promise<void>|undefined;
  const stop=()=>stopping??=(async()=>{
   try{await transport.dispose();}
   finally{surface.remove();if(verification?.stop===stop)verification=undefined;}
  })();
  verification={stop};
  const abort=()=>{void stop().catch(()=>{});};
  signal.addEventListener('abort',abort,{once:true});
  try{
   const run=await transport.run(artifact,{signal,playtestPurpose:'verify'});
   assertLaunch(operation,signal,true);
   return {run,transport,stop};
  }catch(error){await stop();throw error;}
  finally{signal.removeEventListener('abort',abort);}
 }
 const supportsPlaytest=supportsWorkerInteraction(release,configuration?.presentationBackend,globalThis.navigator?.userAgent??'');
 const supportsObservation=supportsWorkerObservation(release);
 const supportsRuntimeWrite=configuration!==undefined&&supportsWorkerRuntimeWrite(release,configuration.presentationBackend);
 const supportsRuntimeProperties=configuration?.presentationBackend==='direct'&&release.runtimeAbi?.runtimeProperties===1;
 const supportsScriptDiagnostics=release.runtimeAbi?.scriptDiagnostics===1&&configuration?.presentationBackend==='direct';
 const supportsInputExample=release.runtimeAbi?.gameProbe===1&&supportsInputScript(release,configuration?.presentationBackend,globalThis.navigator?.userAgent??'');
 const supportsArchivePlaytest=supportsInputExample||release.runtimeAbi?.playtest===1&&configuration?.presentationBackend==='direct';
 return {manifest,context,runner,configuration,supportsPlaytest,supportsObservation,supportsRuntimeWrite,supportsRuntimeProperties,supportsInputExample,supportsArchivePlaytest,supportsScriptDiagnostics,captureHistoryEnabled,checkpointSeekEnabled,previewSize,
 get state(){return archivedRunner?.state??runner.state;},
 async run(pack:Uint8Array|undefined,revision:number,details:unknown,artifactSet?:ArtifactSet,registerDebug?:(generation:string|number)=>()=>void,signal?:AbortSignal,playtestPurpose?:'capture'|'verify'){
  if(disposed)throw Error('E_RUNNER_DISPOSED');
  if(signal?.aborted)throw new DOMException('Superseded','AbortError');
  const compiled=structuredClone(details) as {buildKey?:unknown;generation?:unknown;packSha256?:unknown;artifactId?:string;artifactReceipt?:{buildKey?:unknown;packSha256?:unknown}};
  assertCompiledRelease(context,compiled);assertArtifactTarget(manifest,compiled);
  const operation=++operationSequence;
  if(registerDebug&&compiled.generation!==undefined)throw Error('E_ARTIFACT_GENERATION');
  const generation=compiled.generation??crypto.randomUUID();
  if(!(typeof generation==='string'&&generation.length>0&&generation.length<=256)&&!(typeof generation==='number'&&Number.isSafeInteger(generation)&&generation>=0))throw Error('E_ARTIFACT_GENERATION');
  if(target){
   const releaseAssociation=registerDebug?.(generation);
   try{
    const output=artifactSet?{variant:'pack-set' as const,artifactSet,manifest:compiled}:{variant:'single-pack' as const,pack:pack!,manifest:compiled};
    const artifact=await prepareBrowserArtifact({output,target,revision,generation});
    assertLaunch(operation,signal);
    if(archivedRunner){
     await stopArchive();
     assertLaunch(operation,signal);
    }
    // The runner validates asynchronously before creating its first session event.
    return await runner.run(artifact,{signal,playtestPurpose});
   }finally{releaseAssociation?.();}
  }
  if(artifactSet){
   const captured=await assertArtifactSet(artifactSet);
   if(release.execution?.artifactSetAbi!==1)throw Error('E_ARTIFACT_SET_ABI');
   if(captured.manifest.target.engineReleaseId!==release.releaseId||captured.manifest.target.engineProfile!==release.profile)throw Error('E_ARTIFACT_RELEASE_MISMATCH');
   assertArtifactTarget(manifest,captured.manifest.target);
   if(compiled.artifactId!==captured.manifest.artifactSetId)throw Error('E_ARTIFACT_IDENTITY');
   if(typeof compiled.buildKey!=='string'||!/^[a-f0-9]{64}$/i.test(compiled.buildKey))throw Error('E_ARTIFACT_BUILD_KEY');
   if(signal?.aborted||disposed||operation!==operationSequence)throw new DOMException('Superseded','AbortError');
   return runner.run({variant:'pack-set',revision,buildKey:compiled.buildKey,generation,artifactId:captured.manifest.artifactSetId,artifactSet:captured,manifest:{...compiled,generation}});
  }
  if(!(pack instanceof Uint8Array))throw Error('E_ARTIFACT_PACK');
  const snapshot=pack.slice();
  const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',snapshot.buffer));
  if(signal?.aborted||disposed||operation!==operationSequence)throw new DOMException('Superseded','AbortError');
  const packSha256=Array.from(bytes,n=>n.toString(16).padStart(2,'0')).join('');
  if(compiled.packSha256!==undefined&&compiled.packSha256!==packSha256)throw Error('E_ARTIFACT_PACK_HASH');
  if(compiled.artifactReceipt!==undefined){
   if(!compiled.artifactReceipt||compiled.artifactReceipt.packSha256!==packSha256)throw Error('E_ARTIFACT_PACK_HASH');
   if(compiled.artifactReceipt.buildKey!==compiled.buildKey)throw Error('E_ARTIFACT_BUILD_KEY');
  }
  const buildKey=typeof compiled.buildKey==='string'&&/^[a-f0-9]{64}$/i.test(compiled.buildKey)?compiled.buildKey:packSha256;
  const receipt=await assertArtifactReceipt(compiled.artifactReceipt,{pack:snapshot,buildKey,artifactId:compiled.artifactId,allowLegacy:allowLegacyArtifacts});
  if(signal?.aborted||disposed||operation!==operationSequence)throw new DOMException('Superseded','AbortError');
  return runner.run({revision,buildKey,generation,packSha256,artifactId:receipt?.artifactId,pack:snapshot,manifest:{...compiled,generation}});
 },
 async runVerification(pack:Uint8Array|undefined,revision:number,details:unknown,artifactSet:ArtifactSet|undefined,signal:AbortSignal,viewport:PreviewSize){
  const operation=verificationEpoch;
  assertLaunch(operation,signal,true);
  if(!target||!supportsArchivePlaytest)throw Error('E_PLAYTEST_VERIFICATION_UNAVAILABLE');
  const compiled=structuredClone(details);
  if(!compiled||typeof compiled!=='object'||Array.isArray(compiled))throw Error('E_PLAYTEST_VERIFICATION_MANIFEST');
  assertCompiledRelease(context,compiled);assertArtifactTarget(manifest,compiled);
  const compilation=compiled as Record<string,unknown>;
  const output=artifactSet?{variant:'pack-set' as const,artifactSet,manifest:compilation}:{variant:'single-pack' as const,pack:pack!,manifest:compilation};
  const artifact=await prepareBrowserArtifact({output,target,revision,generation:crypto.randomUUID()});
  return startVerification(release,preview.href,artifact,signal,operation,viewport);
 },
 async runArchive(header:PlaytestHeader,inputs:PlaytestReleaseInputs,
  loadPack:(sha256:string)=>Promise<Uint8Array>,signal:AbortSignal,beforeLaunch:()=>Promise<void>,isolated=false,
  viewport?:PreviewSize,captureInitial=false){
  if(disposed)throw Error('E_RUNNER_DISPOSED');
  signal.throwIfAborted();
  if(!supportsArchivePlaytest)throw Error('试玩归档需要支持受控步进的 Direct 预览');
  const operation=isolated?verificationEpoch:++operationSequence;
  const {siteManifestBytes}=await loadReleaseInputs();
  const decode=new TextDecoder();
  const archivedRelease=JSON.parse(decode.decode(inputs.descriptorBytes)) as PlaytestReleaseDocument;
  const archivedSite=JSON.parse(decode.decode(inputs.siteManifestBytes)) as PlaytestSiteDocument;
  const sameRuntime=!!siteManifestBytes&&samePlaytestRuntime(archivedRelease,archivedSite,manifest,JSON.parse(decode.decode(siteManifestBytes)));
  const archivedRoot=sameRuntime?previewRoot:await resolveArchivedPlaytestPreview(archivePreviewBase,header,inputs,signal);
  assertLaunch(operation,signal,isolated);
  const prepared=await prepareWorkerRelease({...inputs,previewBaseUrl:archivedRoot.href,
   presentationBackend:'direct',allowedOrigins:[archivedRoot.origin],cachePolicy:'revalidate',signal});
  const facts=prepared.facts;
  const releaseContext:ReleaseContext={engineProfile:facts.engineProfile,engineReleaseId:facts.releaseId,
   descriptorHash:facts.descriptorSha256,candidateId:facts.candidateId,releaseRoot:archivedRoot.href,
   demoDescriptorHash:archivedSite.payloads['demo-release.json'].sha256,...(archivedSite.publicAssets===true?{publicAssets:true}:{})};
  const artifact=await prepareArchivedPlaytest(header,facts,loadPack);
  const verifiedManifest=artifact.manifest as Record<string,unknown>;
  const compiled={...verifiedManifest,releaseContext:{...(verifiedManifest.releaseContext as ReleaseContext),releaseRoot:archivedRoot.href}};
  assertCompiledRelease(releaseContext,compiled);
  assertLaunch(operation,signal,isolated);
  await beforeLaunch();
  assertLaunch(operation,signal,isolated);
  const playbackRelease={...prepared.release,releaseContext,...(sameRuntime&&{playtestReleaseInputs:inputs})};
  const playbackUrl=new URL(sameRuntime?'preview-playtest.html':'preview.html',archivedRoot).href;
  if(isolated)
   return startVerification(playbackRelease,playbackUrl,{...artifact,manifest:compiled},signal,operation,viewport);
  await Promise.all([runner.stop(),stopArchive()]);
  assertLaunch(operation,signal);
  // An exact versioned deployment already carries the archive's release identity.
  // The installed runtime needs the archive adapter when only the runtime bytes match.
  const playback=createWorkerRunner(playbackRelease,playbackUrl);
  archivedRunner=playback;
  playback.subscribe(event=>{
   listener(event);
   if(event.type==='exit'&&archivedRunner===playback)archivedRunner=undefined;
  });
  const stop=()=>stopArchive(playback);
  const abort=()=>{void stop();};
  signal.addEventListener('abort',abort,{once:true});
  try{
   const run=await playback.run({...artifact,manifest:compiled},{signal,...(captureInitial&&{playtestPurpose:'capture' as const})});
   assertLaunch(operation,signal);
   return {run,transport:playback,stop};
  }catch(error){await stop();throw error;}
  finally{signal.removeEventListener('abort',abort);}
 },
 stopRun:(runId:string)=>runner instanceof WorkerPreviewRunner?runner.stopRun(runId):undefined,
 interaction:runner instanceof WorkerPreviewRunner ? runner : undefined,
 observation:runner instanceof WorkerPreviewRunner ? runner : undefined,
 scriptDiagnostics:runner instanceof WorkerPreviewRunner ? runner : undefined,
 runtimeWrite:runner instanceof WorkerPreviewRunner ? runner : undefined,
 runtimeProperties:runner instanceof WorkerPreviewRunner ? runner : undefined,
 runtimeCall:runner instanceof WorkerPreviewRunner ? runner : undefined,
 liveStore:runner instanceof WorkerPreviewRunner ? runner : undefined,
 inputScript:runner instanceof WorkerPreviewRunner ? runner : undefined,
 async stop(){++operationSequence;++verificationEpoch;const [exit]=await Promise.all([runner.stop(),stopArchive(),verification?.stop()]);return exit;},
 async dispose(){disposed=true;++operationSequence;++verificationEpoch;await Promise.all([runner.dispose(),stopArchive(),verification?.stop()]);}};
}
