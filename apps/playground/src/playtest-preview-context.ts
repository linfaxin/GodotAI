import {prepareWorkerRelease} from '@godot-js/engine/browser/release-adapter';
import type {BrowserArtifact} from '@godot-js/engine/browser/protocol';
import type {VerifiedRelease} from '@godot-js/engine/browser/verified-loader';
import {assertArtifactReceipt,canonicalIdentityJson} from '@godot-js/engine/identities';
import {samePlaytestRuntime,type PlaytestReleaseDocument,type PlaytestSiteDocument} from '@godot-js/engine/playtest/archive';
import {assertArtifactTarget,assertCompiledRelease,assertSameRelease,type ReleaseContext} from './release-context';

export interface PlaytestReleaseInputs {
 descriptorBytes:Uint8Array;
 siteManifestBytes:Uint8Array;
}
export interface PlaytestPreviewRelease extends VerifiedRelease {
 releaseContext:ReleaseContext;
 playtestReleaseInputs:PlaytestReleaseInputs;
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
