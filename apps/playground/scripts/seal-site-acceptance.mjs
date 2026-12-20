import {readFile,writeFile,mkdir,stat,readdir} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {canonical,digest,sitePayloads,siteCandidateId} from './site-evidence.mjs';
import {isResourceToolVersion} from '../../../scripts/release/godot-version.mjs';
import {isEngineProfile} from '../../../scripts/release/engine-profiles.mjs';
import {assertInputScriptReleaseCaptures} from '../../../scripts/release/web-release-utils.mjs';
import {assessStoppedAudio} from './feature-audio-evidence.mjs';
import {assertRuntimeEvidence,assertWorkerSessionEvidence} from './runtime-evidence.mjs';
import {assertWorkerBuildProof,assertWorkerCandidate,workerAcceptancePlan,runConfigurationHash} from './worker-candidate.mjs';
import {assertWorkerSdkSources} from './worker-sdk-proof.mjs';

const repo=fileURLToPath(new URL('../../../',import.meta.url));
const sourceRoots=new Set(['apps','scripts','packages','impl','configs']);
const json=async file=>JSON.parse(await readFile(file,'utf8'));
export const REQUIRED_SITE_REPORTS=Object.freeze(['runtime','editor','bridge','projects','demo-regressions','react-demos','workbench','delivery']);
export const REQUIRED_2D_SITE_REPORTS=Object.freeze(['features','features.firefox','features.webkit','runtime.firefox','runtime.webkit']);
export const REQUIRED_2D_FEATURE_CHECKS=Object.freeze(['physicsRay','physicsCollision','navigation','tilemapRendered','textMetrics','textRendered','cjkGlyphCoverage','audioStarted','audioStopped','audioRestarted','nativeButtonInput','nativeCleanup']);
/** Resolve repository-owned source-map entries without allowing interior traversal.
 * Leading ../ segments are emitted by esbuild relative to its output location;
 * once a repository root is reached, the remaining path must be canonical. */
export function repositorySourcePath(source){
 if(typeof source!=='string'||!source||source.includes('\\')||source.startsWith('/')||/^[A-Za-z][A-Za-z0-9+.-]*:/.test(source)||/[\x00-\x1f]/.test(source))throw Error('E_SITE_SOURCE_PATH: '+source);
 const relative=source.replace(/^(?:\.\.\/|\.\/)+/,'');
 const parts=relative.split('/');
 if(parts.some(part=>!part||part==='.'||part==='..'))throw Error('E_SITE_SOURCE_PATH: '+source);
 const local=parts.length>1&&sourceRoots.has(parts[0])?relative:'apps/playground/'+relative;
 if(existsSync(path.join(repo,local)))return local;
 // A map written outside the repository may include the original checkout name.
 // Resolve an existing repository suffix, then verify its embedded bytes below.
 for(let index=1;index<parts.length-1;index++){
  if(!sourceRoots.has(parts[index]))continue;
  const candidate=parts.slice(index).join('/');
  if(existsSync(path.join(repo,candidate)))return candidate;
 }
 return local;
}
export async function sealSiteAcceptance(directory,reports,{verify=false,begin=false}={}){
 directory=path.resolve(directory);reports=path.resolve(reports);
 if(reports===directory||reports.startsWith(directory+path.sep))throw Error('E_SITE_EVIDENCE_OUTPUT: reports must remain outside the immutable site');
 const release=await json(path.join(directory,'engine-release.json'));
 const worker=Boolean(release.runtimeAbi);
 const previewEntry=(release.execution??release.engine?.execution)?.executionModel==='proxy-pthread'?'apps/playground/preview-pthread.ts':'apps/playground/preview.ts';
 const manifest=worker?await json(path.join(directory,'manifest.json')):undefined;
 if(release.schemaVersion!==2||!isEngineProfile(release.runtimeProfile))throw Error('E_SITE_PROFILE');
 if(release.build?.sourceCertified!==true)throw Error('E_SITE_UNCERTIFIED_SOURCE');
 const payloads=await sitePayloads(directory);
 if(worker){
  const engine={wasm:release.engine.wasm,javascript:payloads[release.engine.javascript?.path]};
  assertWorkerBuildProof({...release.build,kind:'godot-js-browser-engine-build',status:'built',runtimeProfile:release.runtimeProfile,engineTarget:manifest.engineTarget,runtimeAbi:release.runtimeAbi,execution:release.execution,source:release.build.engineSource,recipe:release.build.engineRecipe},engine);
  if(release.runtimeAbi.inputScript===1)await assertInputScriptReleaseCaptures(directory,release,engine);
  await assertWorkerSdkSources(repo,release.build.sdkBuild);
 }
 const resources=await json(path.join(directory,'resource-build.json'));
 if(resources.runtimeProfile!==release.runtimeProfile||resources.engineReleaseId!==release.id)throw Error('E_SITE_RESOURCE_IDENTITY');
 const identity=structuredClone(release);delete identity.id;delete identity.verifiedRelease.releaseId;
 if(digest(canonical(identity))!==release.id)throw Error('E_SITE_RELEASE_ID');
 const sources={};
 const testSources={};
 if(worker){
  const testRoot=path.join(repo,'apps/playground/scripts');
  for(const entry of await readdir(testRoot,{withFileTypes:true}))if(entry.isFile()&&/\.(?:mjs|py|sh)$/.test(entry.name))testSources['apps/playground/scripts/'+entry.name]=digest(await readFile(path.join(testRoot,entry.name)));
  async function fixtures(prefix){for(const entry of await readdir(path.join(testRoot,prefix),{withFileTypes:true})){const relative=prefix+'/'+entry.name;if(entry.isDirectory())await fixtures(relative);else if(entry.isFile())testSources['apps/playground/scripts/'+relative]=digest(await readFile(path.join(testRoot,relative)));else throw Error('E_SITE_TEST_SOURCE_SYMLINK: '+relative);}}
  await fixtures('fixtures');
 }
 for(const [mapName,entry]of [['main.js.map','apps/playground/src/main.ts'],['compiler.worker.js.map','apps/playground/src/compiler.worker.ts'],['preview.js.map',previewEntry]]){
  const map=await json(path.join(directory,mapName)),expected=await readFile(path.join(repo,entry),'utf8');
  const suffix=entry.includes('/src/')?'src/'+path.basename(entry):path.basename(entry);
  // Embedded source identity remains valid when the immutable site is moved
  // from a CI staging directory into an artifact or another serving directory.
  const index=map.sources.findIndex((source,index)=>source.replaceAll('\\','/').endsWith('/'+suffix)&&map.sourcesContent?.[index]===expected);
  if(index<0)throw Error('E_SITE_ENTRY: '+entry);
  sources[entry]=digest(map.sourcesContent[index]);
 }
 if(worker){
  assertWorkerCandidate(manifest,release,payloads);
  // Check every repository-owned source in all executable runtime bundles,
  // including their SDK imports, rather than accepting only an entry wrapper.
  for(const [mapName,required]of [['preview.js.map',previewEntry],['runtime.worker.js.map','apps/playground/runtime.worker.ts'],['runtime.audio.worklet.js.map','packages/engine/src/browser/dedicated/worker-audio-worklet.ts']]){
   const map=await json(path.join(directory,mapName));let found=false,checked=0;
   if(!Array.isArray(map.sources)||!Array.isArray(map.sourcesContent)||map.sources.length!==map.sourcesContent.length)throw Error('E_SITE_SOURCE_MAP: '+mapName);
   for(let index=0;index<map.sources.length;index++){
    const source=map.sources[index].replaceAll('\\','/');
    if(source.includes('node_modules/'))continue;
    const entry=repositorySourcePath(source);
    if(typeof map.sourcesContent[index]!=='string')throw Error('E_SITE_SOURCE_PATH: '+source);
    let expected;try{expected=await readFile(path.join(repo,entry),'utf8');}catch{throw Error('E_SITE_SOURCE_MISSING: '+entry);}
    if(expected!==map.sourcesContent[index])throw Error('E_SITE_SOURCE_DRIFT: '+entry);
    sources[entry]=digest(expected);checked++;if(entry===required)found=true;
   }
   if(!found||!checked)throw Error('E_SITE_ENTRY: '+required);
  }
 }
 for(const name of ['generatedManifest','output','demoPack']){
  const item=resources[name];
  if(!item||typeof item.path!=='string'||item.path.startsWith('/')||item.path.split('/').some(part=>part==='..'||part==='.'||!part)||item.path.includes('\\')||payloads[item.path]?.sha256!==item.sha256||(item.bytes!==undefined&&payloads[item.path]?.bytes!==item.bytes))throw Error('E_SITE_RESOURCE_PAYLOAD: '+name);
 }
 for(const name of ['exporter',...(resources.importer?['importer']:[]),...(resources.conversionImporter?['conversionImporter']:[])]){
  const tool=resources[name];if(!tool||typeof tool.path!=='string'||!isResourceToolVersion(tool.version,release.engine?.version)||typeof tool.sha256!=='string'||!/^[a-f0-9]{64}$/.test(tool.sha256))throw Error('E_SITE_RESOURCE_TOOL: '+name);
 }

 for(const [name,asset]of Object.entries(release.payloads))if(payloads[name]?.sha256!==asset.sha256||payloads[name]?.bytes!==asset.bytes)throw Error('E_SITE_PAYLOAD: '+name);
 const siteHash=digest(canonical(payloads));
 const descriptorHash=digest(await readFile(path.join(directory,'engine-release.json'))),candidateId=await siteCandidateId(directory,descriptorHash);
 const base={schemaVersion:worker?3:2,application:'default-playground',profile:release.runtimeProfile,releaseId:release.id,descriptorHash,candidateId,sources,siteHash,payloads,...(worker?{testSources,runtimeAbi:release.runtimeAbi,reportPlan:workerAcceptancePlan(release.runtimeProfile)}:{})};
 const start=path.join(reports,'site-start.json');
 const batchKey=worker?'acceptanceBatchId':'runId';
 if(begin){const candidate={...base,[batchKey]:randomUUID()};await mkdir(reports,{recursive:true});await writeFile(start,JSON.stringify(candidate,null,2)+'\n');return {status:'prepared',profile:candidate.profile,releaseId:candidate.releaseId,candidateId:candidate.candidateId,siteHash:candidate.siteHash,[batchKey]:candidate[batchKey],context:start,files:Object.keys(payloads).length,...(worker?{reportPlan:base.reportPlan}:{})};}
 const prepared=await json(start),candidate={...base,[batchKey]:prepared[batchKey]};
 if(typeof candidate[batchKey]!=='string'||!candidate[batchKey]||canonical(prepared)!==canonical(candidate))throw Error('E_SITE_TEST_INPUT_DRIFT: '+[...new Set([...Object.keys(prepared),...Object.keys(candidate)])].filter(key=>canonical(prepared[key])!==canonical(candidate[key])).join(', '));
 const started=(await stat(start)).mtimeMs;
 const evidence={};
 const required=worker?base.reportPlan:[...REQUIRED_SITE_REPORTS,...(release.runtimeProfile==='engine-2d-v1'?REQUIRED_2D_SITE_REPORTS:[])].map(name=>({name,suite:name,browser:name.includes('.')?name.split('.')[1]:'chromium'}));
 for(const plan of required){
  const {name}=plan,suite=plan.suite;
  if((await stat(path.join(reports,name+'.json'))).mtimeMs<started)throw Error('E_SITE_STALE_EVIDENCE: '+name);
  const bytes=await readFile(path.join(reports,name+'.json')),result=JSON.parse(bytes);
  if(result.status!=='passed')throw Error('E_SITE_ACCEPTANCE: '+name);
  for(const key of ['profile','releaseId','descriptorHash','candidateId','siteHash',batchKey])if(result[key]!==candidate[key])throw Error('E_SITE_EVIDENCE_IDENTITY: '+name+' '+key);
  if(result.testMode!=='real-engine'||!['chromium','firefox','webkit'].includes(result.browser?.name)||typeof result.browser?.version!=='string'||!result.browser.version)throw Error('E_SITE_EVIDENCE_MODE: '+name);
  if(worker){
   if(result.browser.name!==plan.browser||result.runConfiguration?.presentationBackend!==plan.presentationBackend)throw Error('E_SITE_EVIDENCE_MATRIX: '+name);
   if(result.browser.settingsTier!=='default')throw Error('E_SITE_EVIDENCE_BROWSER_SETTINGS: '+name);
   if(!['delivery','editor'].includes(suite))assertWorkerSessionEvidence(result);
   else if(result.schemaVersion!==3||Object.hasOwn(result,'runId')||result.runConfigurationHash!==runConfigurationHash(result.runConfiguration)||result.executionScope!==(suite==='editor'?'compiler-worker':'http-delivery'))throw Error('E_SITE_WORKER_EVIDENCE: non-engine suite schema/scope');
  }
  if(suite==='features'||suite.startsWith('features.')){
   const expectedBrowser=worker?plan.browser:suite==='features'?'chromium':suite.slice('features.'.length),sessions=expectedBrowser==='chromium'?2:1;
   if(result.browser.name!==expectedBrowser)throw Error('E_SITE_EVIDENCE_BROWSER: '+name);
   if(result.suite!=='2d-features'||result.engine?.javascript!==release.engine?.javascript?.sha256||result.engine?.wasm!==(release.engine?.wasm?.decodedSha256??release.engine?.wasm?.sha256))throw Error('E_SITE_FEATURE_ENGINE');
   if(!Array.isArray(result.cases)||result.cases.length<2*sessions||!result.cases.every(item=>['snake','camel'].includes(item.naming)&&item.status==='passed'&&item.result?.status==='passed')||!['snake','camel'].every(naming=>new Set(result.cases.filter(item=>item.naming===naming).map(item=>item.session)).size>=sessions))throw Error('E_SITE_FEATURE_CASES');
   if(result.font?.cjkRequired!==true)throw Error('E_SITE_FEATURE_TEXT: CJK coverage is mandatory');
   const featureWorkers=new Set();
   if(worker){
    if(!Array.isArray(result.warnings)||result.warnings.length)throw Error('E_SITE_FEATURE_WARNINGS');
    const harness=result.harness,proof=release.build.sdkBuild;
    if(harness?.kind!=='synthetic-editor-official-preview'||harness.sdkSourceSnapshotHash!==proof.sourceSnapshotHash||harness.sdkOutputSnapshotHash!==proof.outputSnapshotHash||!Array.isArray(harness.sourceAssets)||!harness.sourceAssets.length||!harness.sourceAssets.some(asset=>asset.path==='packages/engine/dist/browser/dedicated/worker-runner.js')||harness.sourceAssets.some(asset=>asset.sha256!==proof.outputs[asset.path]?.sha256||asset.bytes!==proof.outputs[asset.path]?.bytes))throw Error('E_SITE_FEATURE_HARNESS_IDENTITY');
    if(result.sessions.length!==result.cases.length)throw Error('E_SITE_FEATURE_WORKER_SESSION');
   }
   for(const item of result.cases){
    if(worker){
     const observed=result.sessions.find(session=>session.workerId===item.session?.workerId);
     if(!observed||featureWorkers.has(observed.workerId)||!/^[a-f0-9]{64}$/.test(item.packSha256)||canonical(observed)!==canonical(item.session)||observed.buildKey!==item.packSha256||observed.runtime!=='godot'||observed.workerState!=='native-exited'||observed.exit?.reason!=='clean-exit'||observed.exit?.engineOutcome?.kind!=='native-exit'||observed.exit?.engineOutcome?.code!==0||observed.exit?.hostCleanup?.status!=='complete'||observed.audio?.closed!==true||observed.audio?.contextsCreated!==1||observed.audio?.contextsClosed!==1||observed.audio?.liveNodes!==0||observed.audio?.latePackets!==0||observed.audio?.transferredChunksOwned!==0)throw Error('E_SITE_FEATURE_WORKER_SESSION');
     featureWorkers.add(observed.workerId);
     if(!Array.isArray(item.warnings)||item.warnings.length)throw Error('E_SITE_FEATURE_WARNINGS');
    }
    if(!REQUIRED_2D_FEATURE_CHECKS.every(check=>item.result.checks?.[check]===true))throw Error('E_SITE_FEATURE_CHECKS');
    if(item.exitCode!==0||!['errors','consoleErrors','nativeErrors','lifecycleWarnings'].every(key=>Array.isArray(item[key])&&item[key].length===0))throw Error('E_SITE_FEATURE_RUNTIME');
    const text=item.result.observations?.text;
    if(text?.cjkCovered!==true||text.text!=='中文'||!Number.isInteger(text.renderedPixels)||text.renderedPixels<=5)throw Error('E_SITE_FEATURE_TEXT');
    if(!Array.isArray(item.audio)||!item.audio.length||!item.audio.every(record=>record.closed===true&&record.state==='closed'&&record.closeCalls===1&&Array.isArray(record.worklets)&&record.worklets.length>=(worker?1:2)&&Array.isArray(record.meters)))throw Error('E_SITE_FEATURE_AUDIO');
    const meters=item.audio.flatMap(record=>record.meters);
    if(!meters.some(meter=>Number.isFinite(meter.initialPeak)&&meter.initialPeak>0.001)||!meters.some(meter=>Number.isFinite(meter.restartedPeak)&&meter.restartedPeak>0.001)||!meters.some(meter=>Number.isInteger(meter.quietSamples)&&meter.quietSamples>0)||!meters.every(meter=>Number.isFinite(meter.stoppedPeak)&&meter.stoppedPeak>=0&&meter.stoppedPeak<0.001))throw Error('E_SITE_FEATURE_AUDIO');
    if(!meters.every(meter=>{const observed=assessStoppedAudio(meter.stoppedSamples);return observed.status==='passed'&&['drainMs','quietMs','quietSamples','stoppedPeak'].every(key=>observed[key]===meter[key]);}))throw Error('E_SITE_FEATURE_AUDIO: stopped sample evidence');
   }
  }
  if(!worker&&((suite==='runtime'&&result.browser.name!=='chromium')||(suite.startsWith('runtime.')&&result.browser.name!==suite.slice('runtime.'.length))))throw Error('E_SITE_EVIDENCE_BROWSER: '+name);
  if(suite==='runtime'||suite.startsWith('runtime.'))assertRuntimeEvidence(result,release,manifest?.runtime);
  evidence[name]={sha256:digest(bytes),bytes:bytes.length};
 }
 const receipt={...candidate,status:'passed',evidence};
 const filename=path.join(reports,'site-acceptance.json');
 if(verify){if(canonical(await json(filename))!==canonical(receipt))throw Error('E_SITE_ACCEPTANCE_DRIFT');}
 else{await mkdir(reports,{recursive:true});await writeFile(filename,JSON.stringify(receipt,null,2)+'\n');}
 return {status:'passed',releaseId:release.id,siteHash:receipt.siteHash,files:Object.keys(payloads).length,receipt:filename};
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 const [directory,reports,...flags]=process.argv.slice(2);
 if(!directory||!reports)throw Error('Usage: seal-site-acceptance.mjs <site> <reports> [--begin|--verify]');
 console.log(JSON.stringify(await sealSiteAcceptance(directory,reports,{verify:flags.includes('--verify'),begin:flags.includes('--begin')}),null,2));
}
