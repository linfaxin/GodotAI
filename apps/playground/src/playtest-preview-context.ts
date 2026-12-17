import {prepareWorkerRelease} from '@godot-js/engine/browser/release-adapter';
import {DEFAULT_DEADLINES,type BrowserArtifact} from '@godot-js/engine/browser/protocol';
import type {VerifiedRelease} from '@godot-js/engine/browser/verified-loader';
import {assertArtifactReceipt,canonicalIdentityJson} from '@godot-js/engine/identities';
import {samePlaytestRuntime,type PlaytestHeader,type PlaytestReleaseDocument,type PlaytestSiteDocument} from '@godot-js/engine/playtest/archive';
import {compatiblePlaytestCandidate,playtestJSON,validPlaytestContract,validPlaytestState,type PlaytestContract,type PlaytestObject} from '@godot-js/engine/playtest/game';
import {checkPlaytestWrite,PlaytestCommandRejected,type PlaytestSession,type PlaytestSessionEvent} from '@godot-js/engine/playtest/session';
import {assertArtifactTarget,assertCompiledRelease,assertSameRelease,type ReleaseContext} from './release-context.ts';

export interface PlaytestReleaseInputs {
 descriptorBytes:Uint8Array;
 siteManifestBytes:Uint8Array;
}
export interface PlaytestPreviewRelease extends VerifiedRelease {
 releaseContext:ReleaseContext;
 playtestReleaseInputs:PlaytestReleaseInputs;
}

// Older drivers report the current position in describe but omit it on fork and takeover.
// The caller has already matched describe against the selected parked frame.
export function confirmsPlaytestPosition(driver:PlaytestSessionEvent,receipt:PlaytestSessionEvent){
 if(receipt.positionId===undefined)return !driver.compareCommits&&!driver.inputHandoff;
 return receipt.positionId===(driver.positionId??0);
}

export async function readPlaytestBaseline(session:PlaytestSession,signal?:AbortSignal,capture=false,initialStorage?:PlaytestObject,
 intent?:{mode:'write'|'park';header?:Pick<PlaytestHeader,'contract'|'storeHistoryDurationMs'>;inputHandoff?:'script';trial?:true}
  |{mode:'candidate';contract:PlaytestContract}){
 // Capture discovery and write intent are independent. A parked replay can start in a preview run.
 const deadline=performance.now()+DEFAULT_DEADLINES.starting;
 // A slow first describe may already have reached the driver when the caller
 // retries. For an existing v2 recording, identify its version on every attempt.
 const expected=intent?.mode==='candidate'?intent.contract:intent?.header?.contract;
 let seed=initialStorage;
 while(performance.now()<deadline){
  signal?.throwIfAborted();
  try{
   const status=await session.send('describe',expected?.version===2?{contractVersion:2}:{});
   signal?.throwIfAborted();
   if(capture&&status.recording==='unsupported')throw Error('仅已绑定玩法 Store 的项目支持新录制');
   if(validPlaytestContract(status.contract)&&validPlaytestState(status.initial,status.contract)){
    if(status.step!==0)throw Error('录制和重跑需要新启动的运行');
    if(status.controlled===true&&(!capture||status.recording==='eligible')){
     let compareCommits=false;
     if(intent?.mode==='candidate'){
      if(!compatiblePlaytestCandidate(intent.contract,status.contract))throw Error('候选输入或断言契约不兼容');
     }else if(intent){
      if(intent.trial&&(!status.trial||!status.checkpointInPlace||status.mode!=='idle'))
       throw Error('此构建不支持隔离试玩');
      try{compareCommits=checkPlaytestWrite(status,intent.header,intent.inputHandoff);}
      catch(error){
       // Old builds can still park for inspection. A subsequent write needs a new, verified position.
       if(status.contract.version===2||intent.mode==='write'||!(error instanceof PlaytestCommandRejected)
        || !['store-commit-comparison-unavailable','store-history-duration-mismatch'].includes(error.message))throw error;
      }
     }
     if(seed!==undefined){
      await session.send('seed-storage',{storage:seed});
      signal?.throwIfAborted();
      seed=undefined;
      continue;
     }
     if(initialStorage!==undefined&&intent&&playtestJSON(status.initial.storage??null)!==playtestJSON(initialStorage))
      throw Error('初始 KV 与请求不一致');
     return {contract:status.contract,initial:status.initial,controlled:true,recording:status.recording,
      compareCommits,...(status.inputHandoff==='script'&&{inputHandoff:status.inputHandoff}),
      ...(status.takeoverValidation===true&&{takeoverValidation:true}),
      rollingCapture:status.rollingCapture===true,storeHistoryDurationMs:status.storeHistoryDurationMs};
    }
   }
  }catch(error){
   if(!(error instanceof Error)||!['baseline-unavailable','playtest-command-unavailable','Playtest command unconfirmed'].includes(error.message))throw error;
  }
  await new Promise(resolve=>setTimeout(resolve,50));
 }
 signal?.throwIfAborted();
 throw Error(capture?'等待玩法 Store 就绪超时。'
  :'此运行未声明受控试玩协议。请使用试玩模板和匹配的 Full/debug 预览。');
}

/** Reuse this origin's runtime assets under the independently verified archived identity. */
export async function verifyPlaytestPreviewContext(release:VerifiedRelease,manifest:unknown,signal:AbortSignal,artifact?:BrowserArtifact){
 const {releaseContext,playtestReleaseInputs:inputs,...runtime}=release as PlaytestPreviewRelease;
 if(!(inputs?.descriptorBytes instanceof Uint8Array)||!(inputs.siteManifestBytes instanceof Uint8Array)||!artifact)
  throw Error('E_PLAYTEST_RELEASE_INPUTS');
 const root=new URL('./',location.href);
 async function read(name:string){
  const response=await fetch(new URL(name,root),{cache:'no-cache',credentials:'same-origin',redirect:'error',signal});
  if(!response.ok)throw Error('E_PREVIEW_RELEASE_HTTP: '+name+' '+response.status);
  return response.json();
 }
 const [installedRelease,installedSite]=await Promise.all([read('engine-release.json'),read('manifest.json')]);
 const decode=new TextDecoder();
 const archivedRelease=JSON.parse(decode.decode(inputs.descriptorBytes)) as PlaytestReleaseDocument;
 const archivedSite=JSON.parse(decode.decode(inputs.siteManifestBytes)) as PlaytestSiteDocument;
 if(!samePlaytestRuntime(archivedRelease,archivedSite,installedRelease,installedSite))
  throw Error('归档需要匹配的预览运行时');
 const prepared=await prepareWorkerRelease({...inputs,previewBaseUrl:root.href,
  presentationBackend:'direct',allowedOrigins:[root.origin],cachePolicy:'revalidate',signal});
 if(canonicalIdentityJson(runtime)!==canonicalIdentityJson(prepared.release))throw Error('E_PREVIEW_RUNTIME_ASSET');
 const {engineProfile,releaseId,descriptorSha256,candidateId,engineId,extensionId}=prepared.facts;
 assertSameRelease({engineProfile,engineReleaseId:releaseId,descriptorHash:descriptorSha256,candidateId,releaseRoot:root.href,
  demoDescriptorHash:archivedSite.payloads['demo-release.json'].sha256,...(archivedSite.publicAssets===true?{publicAssets:true}:{})},releaseContext);
 assertCompiledRelease(releaseContext,manifest);
 assertArtifactTarget({engineId,extensionId},manifest);
 const compiled=manifest as {buildKey?:unknown;artifactId?:string;artifactReceipt?:unknown};
 if(compiled.buildKey!==artifact.buildKey||compiled.artifactId!==artifact.artifactId)throw Error('E_ARTIFACT_IDENTITY');
 if(artifact.artifactSet) {
  const set=artifact.artifactSet.manifest;
  assertArtifactTarget({engineId,extensionId},set.target);
  if(set.artifactSetId!==artifact.artifactId)throw Error('E_ARTIFACT_IDENTITY');
 }else await assertArtifactReceipt(compiled.artifactReceipt,{pack:artifact.pack,buildKey:artifact.buildKey,artifactId:artifact.artifactId});
}
