import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {canonical,digest} from './site-evidence.mjs';
import {collectManifestPayloads} from './profile-resources.mjs';
import {describeWorkerCandidate,runConfigurationHash} from './worker-candidate.mjs';
import {sealSiteAcceptance} from './seal-site-acceptance.mjs';
import {describeWorkerSdkSources,describeWorkerSdkEntrypoints,WORKER_SDK_PACKAGES} from './worker-sdk-proof.mjs';
import {workerBuildReportFixture} from './fixtures/worker-build-report.mjs';

test('schema-3 sealing cannot mix legacy reports, presenter identities, old SDK sources or override-browser evidence',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'worker-site-seal-')),site=path.join(root,'site'),reports=path.join(root,'reports'),repo=fileURLToPath(new URL('../../../',import.meta.url));
 t.after(()=>rm(root,{recursive:true,force:true}));await mkdir(site);await mkdir(reports);
 for(const [name,entry]of [['main.js.map','apps/playground/src/main.ts'],['compiler.worker.js.map','apps/playground/src/compiler.worker.ts'],['preview.js.map','apps/playground/preview.ts'],['runtime.worker.js.map','apps/playground/runtime.worker.ts'],['runtime.audio.worklet.js.map','packages/engine/src/browser/dedicated/worker-audio-worklet.ts']])await writeFile(path.join(site,name),JSON.stringify({sources:['../../../'+entry],sourcesContent:[await readFile(path.join(repo,entry),'utf8')]}));
 const runtimeMap=JSON.parse(await readFile(path.join(site,'runtime.worker.js.map'),'utf8'));runtimeMap.sources.push('../../../packages/engine/src/runtime-host.ts');runtimeMap.sourcesContent.push(await readFile(path.join(repo,'packages/engine/src/runtime-host.ts'),'utf8'));await writeFile(path.join(site,'runtime.worker.js.map'),JSON.stringify(runtimeMap));
 for(const name of ['preview.js','runtime.worker.js','runtime.audio.worklet.js'])await writeFile(path.join(site,name),'synthetic '+name);
 const native=workerBuildReportFixture();
 const sourceInputs=await describeWorkerSdkSources(repo),entrypoints=await describeWorkerSdkEntrypoints(repo),outputs=Object.fromEntries(Object.values(entrypoints).flat().map(name=>[name,{sha256:digest('synthetic'),bytes:9}])),sdkBuild={schemaVersion:1,kind:'worker-sdk-source-build-proof',packages:WORKER_SDK_PACKAGES,entrypoints,sourceInputs,sourceSnapshotHash:digest(canonical(sourceInputs)),outputs,outputSnapshotHash:digest(canonical(outputs))};
 const release={schemaVersion:2,runtimeProfile:'full-engine-v1',runtimeAbi:native.runtimeAbi,execution:native.execution,verifiedRelease:{},engine:{worklets:[{path:'engine/game.audio.worklet.js',sha256:digest('synthetic audio')},{path:'engine/game.audio.position.worklet.js',sha256:digest('synthetic position')}]},payloads:{},build:{sourceCertified:true,sdkBuild,workerPatch:native.workerPatch,engineSource:native.source,engineRecipe:native.recipe,recipeSha256:native.recipeSha256,godotSource:native.godotSource,...Object.fromEntries(['lifecycleAbi','lifecyclePatch','artifactSetAbi','artifactSetPatch','observerAbi','nativeObserverPatch','hostResourceAbi','hostResourcePatch','shutdownQueueAbi','shutdownQueuePatch'].map(field=>[field,native[field]]))}};
 release.id=digest(canonical(release));release.verifiedRelease.releaseId=release.id;await writeFile(path.join(site,'engine-release.json'),JSON.stringify(release));
 const resource=Buffer.from('synthetic resources'),asset={path:'resource.bin',bytes:resource.length,sha256:digest(resource)};await writeFile(path.join(site,asset.path),resource);
 await writeFile(path.join(site,'resource-build.json'),JSON.stringify({runtimeProfile:release.runtimeProfile,engineReleaseId:release.id,exporter:{path:'/synthetic/editor',version:'4.6.1.stable.test',sha256:digest('editor')},generatedManifest:asset,output:asset,demoPack:asset}));
 await writeFile(path.join(site,'manifest.json'),JSON.stringify({schemaVersion:3,runtimeProfile:release.runtimeProfile,engineReleaseId:release.id,runtime:await describeWorkerCandidate(site,release),payloads:await collectManifestPayloads(site)}));
 for(const field of ['lifecyclePatch','artifactSetPatch','hostResourcePatch','shutdownQueuePatch']){
  const changed=structuredClone(release);delete changed.build[field];await writeFile(path.join(site,'engine-release.json'),JSON.stringify(changed));
  await assert.rejects(sealSiteAcceptance(site,reports,{begin:true}),/E_EXECUTION_CONTRACT/,field);
 }
 await writeFile(path.join(site,'engine-release.json'),JSON.stringify(release));
 await sealSiteAcceptance(site,reports,{begin:true});const context=JSON.parse(await readFile(path.join(reports,'site-start.json'),'utf8'));
 assert(context.acceptanceBatchId);assert(!Object.hasOwn(context,'runId'));
 for(const plan of context.reportPlan){
  const configuration={executionBackend:'worker',presentationBackend:plan.presentationBackend,runtimeProtocolVersion:2,hostAbiVersion:1,audioAbiVersion:1,presentationAbiVersion:1,budgets:{cleanupTimeoutMs:1000}},hash=runConfigurationHash(configuration),lifecycleLoops=plan.browser==='chromium'?50:2;
  const report={...Object.fromEntries(['schemaVersion','profile','releaseId','descriptorHash','candidateId','siteHash','acceptanceBatchId'].map(key=>[key,context[key]])),status:'passed',testMode:'real-engine',browser:{name:plan.browser,version:'synthetic-test',settingsTier:'default'},runConfiguration:configuration,runConfigurationHash:hash,lifecycleLoops,checks:Array.from({length:14},(_,index)=>'synthetic-'+index),errors:[],warnings:[],sessions:Array.from({length:plan.suite==='runtime'?15+lifecycleLoops:1},(_,index)=>({runId:plan.name+'-run-'+index,documentId:plan.name+'-document-'+index,workerId:plan.name+'-worker-'+index,runConfigurationHash:hash,runConfiguration:configuration,runtime:index===1?'react':'godot',executionBackend:'worker',presentationBackend:plan.presentationBackend,workerState:'native-exited',workerErrors:[],glErrors:[],exit:{reason:'clean-exit',engineOutcome:{kind:'native-exit',code:0},hostCleanup:{status:'complete'}},audio:{driver:'AudioWorklet',kind:'worklet',closed:true,contextsCreated:1,contextsClosed:1,liveNodes:0,latePackets:0,transferredChunksOwned:0,outputPeak:0.2,outputChecks:4}}))};
  if(plan.suite==='editor'||plan.suite==='delivery')report.executionScope=plan.suite==='editor'?'compiler-worker':'http-delivery';
  if(plan.suite==='runtime'){
   report.sessions[13].audio={...report.sessions[13].audio,driver:'Dummy',kind:'dummy',contextsCreated:0,contextsClosed:0,outputChecks:0,outputPeak:0};
   report.frames=report.sessions.map(session=>({documentId:session.documentId,runId:session.runId,workerId:session.workerId,runConfigurationHash:session.runConfigurationHash,runtime:session.runtime,url:'http://preview.test/preview.html?editorOrigin=http%3A%2F%2Feditor.test'}));
   const downloaded=[...release.engine.worklets,{path:'runtime.audio.worklet.js',sha256:digest('synthetic runtime.audio.worklet.js')}];
   const bodyFor=asset=>Buffer.from(asset.path.includes('position')?'synthetic position':asset.path.startsWith('engine/')?'synthetic audio':'synthetic runtime.audio.worklet.js');
   report.workletResponses=report.sessions.flatMap((_,sessionIndex)=>downloaded.map((asset,assetIndex)=>({sequence:sessionIndex*downloaded.length+assetIndex+1,url:'http://preview.test/'+asset.path,status:200,etag:'"'+asset.sha256+'"',requestIfNoneMatch:null,captureKind:'response-body',sha256:asset.sha256,bytes:bodyFor(asset).length,bodyBase64:bodyFor(asset).toString('base64')})));report.workletNetworkRequests=report.workletResponses.length;
   report.runnerLogs=report.sessions.map(session=>({documentId:session.documentId,phase:'stopped',lines:[]}));
  }
  await writeFile(path.join(reports,plan.name+'.json'),JSON.stringify(report));
 }
 assert.equal((await sealSiteAcceptance(site,reports)).status,'passed');await sealSiteAcceptance(site,reports,{verify:true});
 const filename=path.join(reports,context.reportPlan[0].name+'.json'),original=await readFile(filename),positive=JSON.parse(original);
 for(const [change,pattern]of [[value=>{value.schemaVersion=2;value.runId=context.acceptanceBatchId;},/E_SITE_WORKER_EVIDENCE/],[value=>{value.browser.settingsTier='environment-override';},/E_SITE_EVIDENCE_BROWSER_SETTINGS/],[value=>{value.runConfiguration.presentationBackend='bitmap';},/E_SITE_EVIDENCE_MATRIX/],[value=>{value.sessions.at(-1).audio.transferredChunksOwned=1;},/E_SITE_WORKER_EVIDENCE/],[value=>{value.sessions.at(-1).exit.engineOutcome={kind:'terminate-issued'};},/E_SITE_WORKER_EVIDENCE/],[value=>{value.workletResponses[0].sha256=digest('changed response');},/E_SITE_WORKER_EVIDENCE/],[value=>{value.runnerLogs[0].lines=[{level:'warn',text:'WARNING: native playback warning'}];},/E_SITE_WORKER_EVIDENCE/]]){
  const value=structuredClone(positive);change(value);await writeFile(filename,JSON.stringify(value));await assert.rejects(sealSiteAcceptance(site,reports),pattern);await writeFile(filename,original);
 }
 const cached=structuredClone(positive),seeds=new Map();
 for(const response of cached.workletResponses){
  const seed=seeds.get(response.url);
  if(!seed){seeds.set(response.url,response);continue;}
  response.status=304;response.captureKind='cache-revalidation';response.requestIfNoneMatch=response.etag;response.revalidatedFrom=seed.sequence;delete response.bodyBase64;
 }
 await writeFile(filename,JSON.stringify(cached));assert.equal((await sealSiteAcceptance(site,reports)).status,'passed');
 for(const mutate of [value=>{value.workletResponses[3].revalidatedFrom=4;},value=>{value.workletResponses[3].etag='"unknown"';},value=>{value.workletResponses[0].bodyBase64=Buffer.from('wrong bytes').toString('base64');},value=>{value.workletResponses[3].status=302;}]){
  const value=structuredClone(cached);mutate(value);await writeFile(filename,JSON.stringify(value));await assert.rejects(sealSiteAcceptance(site,reports),/E_SITE_WORKER_EVIDENCE/);
 }
 await writeFile(filename,original);
 const sourceMap=path.join(site,'runtime.worker.js.map'),map=JSON.parse(await readFile(sourceMap,'utf8'));map.sourcesContent[0]+='\n// stale source';await writeFile(sourceMap,JSON.stringify(map));await assert.rejects(sealSiteAcceptance(site,reports),/E_SITE_SOURCE_DRIFT/);
});

test('pthread sealing binds the pthread preview source rather than the Dedicated Worker entry',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'pthread-site-seal-')),site=path.join(root,'site'),reports=path.join(root,'reports'),repo=fileURLToPath(new URL('../../../',import.meta.url));
 t.after(()=>rm(root,{recursive:true,force:true}));await mkdir(site);await mkdir(reports);
 for(const [name,entry]of [['main.js.map','apps/playground/src/main.ts'],['compiler.worker.js.map','apps/playground/src/compiler.worker.ts'],['preview.js.map','apps/playground/preview-pthread.ts']])await writeFile(path.join(site,name),JSON.stringify({sources:['../../../'+entry],sourcesContent:[await readFile(path.join(repo,entry),'utf8')]}));
 const release={schemaVersion:2,runtimeProfile:'full-engine-v1',execution:{executionModel:'proxy-pthread'},verifiedRelease:{},payloads:{},build:{sourceCertified:true}};
 release.id=digest(canonical(release));release.verifiedRelease.releaseId=release.id;await writeFile(path.join(site,'engine-release.json'),JSON.stringify(release));
 const resource=Buffer.from('pthread resources'),asset={path:'resource.bin',bytes:resource.length,sha256:digest(resource)};await writeFile(path.join(site,asset.path),resource);
 await writeFile(path.join(site,'resource-build.json'),JSON.stringify({runtimeProfile:release.runtimeProfile,engineReleaseId:release.id,exporter:{path:'/synthetic/editor',version:'4.6.1.stable.test',sha256:digest('editor')},generatedManifest:asset,output:asset,demoPack:asset}));
 assert.equal((await sealSiteAcceptance(site,reports,{begin:true})).status,'prepared');
 const entry='apps/playground/preview.ts';await writeFile(path.join(site,'preview.js.map'),JSON.stringify({sources:['../../../'+entry],sourcesContent:[await readFile(path.join(repo,entry),'utf8')]}));
 await assert.rejects(sealSiteAcceptance(site,reports,{begin:true}),/E_SITE_ENTRY: apps\/playground\/preview-pthread\.ts/);
});
