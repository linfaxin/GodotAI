import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {gzipSync,gunzipSync} from 'node:zlib';
import {prepareCompilerEnvironmentInput} from '@godot-js/project-tools/environment';
import {createTypeSnapshot} from './build-shell.mjs';
import {buildEngineVendor,assembleFullEngineRelease,validateProductionApiCapture,describeAsset,sha256,canonical,FULL_ENGINE_MODULE_EXPORTS,REQUIRED_BINDING_AUDIT_CHECKS,writeFullEngineOutputs} from './full-engine-release.mjs';
import {resolvedBrowserModules} from '../../../scripts/test/build-browser-engine.mjs';
import {engineApiCaptureFiles} from './capture-engine-api.mjs';
import {auditEngineBinding} from './engine-api-binding-audit.mjs';
import {FULL_WEB_MODULE_BASELINE} from './full-engine-profile.mjs';
import {getEngineProfile} from '../../../scripts/release/engine-profiles.mjs';
import {assertFullEngineIdentities} from '../../../scripts/release/release-identities.mjs';
import {assertWorkerBuildProof} from './worker-candidate.mjs';
import {WORKER_SDK_PACKAGES} from './worker-sdk-proof.mjs';
import {workerBuildReportFixture} from './fixtures/worker-build-report.mjs';
import {propertiesProofFixture} from './fixtures/runtime-properties-build-report.mjs';
import {assertInputScriptReleaseCaptures,OBSERVATION_EXPORTS,OBSERVATION_SOURCE_PATHS,RUNTIME_WRITE_EXPORTS} from '../../../scripts/release/web-release-utils.mjs';
import {createRequire} from 'node:module';
const {ENGINE_SDK_MODULES}=createRequire(new URL('../../../scripts/jsb.react/package.json',import.meta.url))('@godot-js/react/engine-modules');
const sdkDeclarations=()=>Object.fromEntries(Object.values(ENGINE_SDK_MODULES).map(entry=>[entry.declaration,'export {};\n']));

function fixture({compressed=false,runtimeProfile='full-engine-v1'}={}){
 const definition=getEngineProfile(runtimeProfile),classes=(runtimeProfile==='engine-2d-v1'?['Node',...definition.requiredClasses]:['Node']).map(nativeName=>({nativeName,publicName:nativeName,parent:'',methods:[],signals:[],properties:[],constants:[],enums:[]}));
 const wasm=Buffer.from([0,97,115,109,1,0,0,0]),javascript=Buffer.from('/* production fixture */'),audio=Buffer.from('/* audio */'),position=Buffer.from('/* position */');
 const engine={javascript:describeAsset('engine/godot.js',javascript),wasm:compressed?describeAsset('engine/godot.wasm.gz',gzipSync(wasm),{encoding:'gzip',decodedSha256:sha256(wasm),decodedBytes:wasm.length}):describeAsset('engine/godot.wasm',wasm),worklets:[describeAsset('engine/godot.audio.worklet.js',audio),describeAsset('engine/godot.audio.position.worklet.js',position)]};
 const ir={schemaVersion:1,apiVersion:'godotjs-engine-api/1',engineVersion:'4.8.stable.test',bindingVersion:'godotjs-test/1',namingVersion:'godotjs-public-names/1',bindingNaming:'snake',platform:'web',bindingPolicy:{},modules:[...definition.modules],classes,builtins:[],utilities:[],globalConstants:[],singletons:[]};
 const irBytes=Buffer.from(JSON.stringify(ir,null,2)+'\n');
 const capture={schemaVersion:1,kind:'godotjs-production-engine-api-capture',status:'captured',naming:'snake',entry:'godot-jsb.internal.get_engine_api',engineJsSha256:sha256(javascript),engineWasmSha256:sha256(wasm),worklets:{'godot.audio.worklet.js':sha256(audio),'godot.audio.position.worklet.js':sha256(position)},irSha256:sha256(irBytes)};
 capture.bindingAudit={status:'passed',checks:Object.fromEntries(REQUIRED_BINDING_AUDIT_CHECKS.map(name=>[name,true])),details:{bindingMatrix:{counts:{classes:classes.length,methods:0,properties:0,signals:0,virtualDeclarations:0,builtins:0,builtinMethods:0,builtinExtras:0,operators:0},missing:[]}}};
 capture.classInventory={classes:classes.length,bindable:classes.length,classFailures:[],nameMismatches:[]};
 const files={'/godot/index.d.ts':'declare module "godot" {export class Node {}}\n','/godot-jsb/index.d.ts':'declare module "godot-jsb" {}\n','/godot.annotations/index.d.ts':'declare module "godot.annotations" {}\n'};
 const base={runtimeProfile,engine,ir,irBytes,capture,declarations:{files,coverage:{classes:1},diagnostics:[]},strictTypechecks:{status:'passed',checks:{declarations:true,positiveConsumer:true,negativeConsumer:true}},namingVersion:'godotjs-public-names/1',codegenVersion:'godotjs-engine-declarations/1',sdkVersion:'0.1.0',vendor:'exports.engineReact={};\n',developmentVendor:'exports.engineReact={development:true};\n',typeSnapshot:JSON.stringify({...sdkDeclarations(),...files,'/engine-sdk/engine.d.ts':'export declare function createRoot():unknown;\n'}),build:{actualAPIHash:sha256(canonical(ir))},engineBytes:{'engine/godot.js':javascript,[engine.wasm.path]:compressed?gzipSync(wasm):wasm,'engine/godot.audio.worklet.js':audio,'engine/godot.audio.position.worklet.js':position}};
 const camelIr={...ir,bindingNaming:'camel'},camelBytes=Buffer.from(JSON.stringify(camelIr,null,2)+'\n');
 const camelFiles={...files,'/godot/index.d.ts':files['/godot/index.d.ts']+'// camel API\n'};
 const camel={ir:camelIr,irBytes:camelBytes,capture:{...capture,naming:'camel',irSha256:sha256(camelBytes)},declarations:{files:camelFiles,coverage:{classes:1},diagnostics:[]},strictTypechecks:base.strictTypechecks,namingVersion:base.namingVersion,codegenVersion:base.codegenVersion,actualAPIHash:sha256(canonical(camelIr)),typeSnapshot:JSON.stringify({...sdkDeclarations(),...camelFiles,'/engine-sdk/engine.d.ts':'export declare function createRoot():unknown;\n'})};
 return {...base,namingProfiles:{camel}};
}

test('full engine release seals executable, native API, generated types and runtime modules under one identity',()=>{
 const input=fixture(),result=assembleFullEngineRelease(input),{manifest,outputs}=result;
 assert.equal(manifest.schemaVersion,2);assert.equal(manifest.runtimeProfile,'full-engine-v1');
 assert.equal(manifest.api.ir.path,manifest.api.namingProfiles.snake.ir.path);
 assert.equal(manifest.api.typeSnapshot.path,'types.json');assert.equal(manifest.api.namingProfiles.camel.typeSnapshot.path,'types.camel.json');
 assert.notEqual(manifest.api.actualAPIHash,manifest.api.namingProfiles.camel.actualAPIHash);
 for(const naming of ['snake','camel']){const evidence=JSON.parse(outputs.get(manifest.api.namingProfiles[naming].strictTypechecks.path));assert.equal(evidence.status,'passed');assert.equal(evidence.actualAPIHash,manifest.api.namingProfiles[naming].actualAPIHash);}
 assert.equal(manifest.verifiedRelease.releaseId,manifest.id);
 assert.deepEqual(manifest.verifiedRelease.worklets,input.engine.worklets.map(item=>({url:item.path,sha256:item.sha256,name:item.path.split('/').at(-1)})));
 const {id,verifiedRelease,...content}=manifest;const {releaseId,...verified}=verifiedRelease;
 assert.equal(id,sha256(canonical({...content,verifiedRelease:verified})));
 assert.deepEqual(JSON.parse(outputs.get('engine-release.json')),manifest);
 for(const [name,asset]of Object.entries(manifest.payloads)){
  const bytes=outputs.get(name)??input.engineBytes[name];assert.ok(bytes,name);
  assert.equal(sha256(bytes),asset.sha256,name);assert.equal(bytes.length,asset.bytes,name);
 }
 assert.equal(manifest.sdk.moduleExports['@godot-js/react'],'engineReact');
 assert.notEqual(manifest.sdk.vendors.production.sha256,manifest.sdk.vendors.development.sha256);
 for(const [specifier,key]of Object.entries(FULL_ENGINE_MODULE_EXPORTS)){
  const asset=manifest.sdk.runtimeModules[specifier];
  assert.equal(outputs.get(asset.path).toString(),`module.exports=require('res://.playground/vendor.js').${key};\n`);
 }
 for(const specifier of ['@godot-js/react/legacy','@godot-js/react/godot','@godot-js/react/native-interfaces','@godot-js/react/ui','@godot-js/react/testing']){assert.equal(manifest.sdk.runtimeModules[specifier],undefined);assert.equal(manifest.sdk.moduleContract[specifier],undefined);}
 assert.equal(manifest.sdk.moduleExports['@godot-js/react/engine-components'],'engineComponents');
 assert.equal(manifest.sdk.runtimeModules.godot,undefined,'Native modules remain engine resolved');
 assert.equal(manifest.sdk.runtimeModules['godot-jsb'],undefined);
 assert.equal(assembleFullEngineRelease(input).manifest.id,id,'Same inputs reproduce identity');
 assert.notEqual(assembleFullEngineRelease({...input,vendor:'changed vendor'}).manifest.id,id);
 assert.doesNotThrow(()=>assertFullEngineIdentities(manifest));
});

test('released game declarations and shims resolve in both SDK modes without a native engine',async()=>{
 const input=fixture(),specifier='@godot-js/react/game';
 input.vendor=await buildEngineVendor();
 input.developmentVendor=await buildEngineVendor({mode:'development'});
 for(const profile of [input,input.namingProfiles.camel])profile.typeSnapshot=await createTypeSnapshot({engineFiles:profile.declarations.files});
 const {outputs}=assembleFullEngineRelease(input);
 function load(bytes,require){
  const module={exports:{}};
  new Function('module','exports','require',new TextDecoder().decode(bytes))(module,module.exports,require);
  return module.exports;
 }
 for(const mode of ['development','production']){
  const {input:sdk}=await prepareCompilerEnvironmentInput({
   descriptorBytes:outputs.get('engine-release.json'),naming:'snake',selection:{kind:'sdk',mode},
   readRawAsset:async({path})=>outputs.get(path),
  });
  assert.equal(sdk.moduleDeclarations[specifier],'/engine-sdk/game.d.ts');
  const declaration=sdk.declarations[sdk.moduleDeclarations[specifier]];
  assert.match(declaration,/function renderGame/);
  assert.doesNotMatch(declaration,/@godot-js\/engine|internal\/game-runtime/);
  const imports=[];
  const vendor=load(sdk.vendor,name=>{imports.push(name);throw Error('Unexpected external '+name);});
  const game=load(sdk.runtimeModules[specifier],name=>{assert.equal(name,'res://.playground/vendor.js');return vendor;});
  assert.equal(game,vendor.game);
  assert.deepEqual(Object.keys(game).sort(),['Rect','Text','createGameStore','renderGame']);
  const {bindStore}=game.createGameStore({score:0});
  assert.equal(typeof game.renderGame(()=>null,{bindStore,stateVersion:'1',actions:{jump:['Space']},assertions:{goal:{kind:'target',test:s=>s.score>0}},onInput(){}}),'function');
  assert.deepEqual(imports,[]);
 }
});

test('SDK type-only changes update extension identity while preserving engine-only identity',()=>{
 const input=fixture(),before=assembleFullEngineRelease(input).manifest;
 const update=snapshot=>JSON.stringify({...JSON.parse(snapshot),'/engine-sdk/engine.d.ts':'export declare function createRoot():unknown;\nexport interface AddedSdkType {value:number}\n'});
 const changed={...input,typeSnapshot:update(input.typeSnapshot),namingProfiles:{camel:{...input.namingProfiles.camel,typeSnapshot:update(input.namingProfiles.camel.typeSnapshot)}}};
 const after=assembleFullEngineRelease(changed).manifest;
 assert.equal(after.engineId,before.engineId);assert.notEqual(after.extensionId,before.extensionId);assert.notEqual(after.sdk.typesHash,before.sdk.typesHash);
 assert.doesNotThrow(()=>assertFullEngineIdentities(after));
});

test('Input Script production release requires both browser captures for the exact engine bytes',async t=>{
 const input={...fixture({compressed:true}),inputScript:true};
 assert.throws(()=>assembleFullEngineRelease(input),/E_INPUT_SCRIPT_RUNTIME_CAPTURE.*snake/);
 Object.assign(input.capture,{browser:'Chromium fixture',inputScript:{abi:1}});
 assert.throws(()=>assembleFullEngineRelease(input),/E_INPUT_SCRIPT_RUNTIME_CAPTURE.*camel/);
 const camel=input.namingProfiles.camel.capture;
 Object.assign(camel,{browser:'Chromium fixture',inputScript:{abi:1},engineWasmSha256:input.engine.wasm.sha256});
 assert.throws(()=>assembleFullEngineRelease(input),/E_FULL_ENGINE_IDENTITY/);
 camel.engineWasmSha256=input.engine.wasm.decodedSha256;
 const {manifest,outputs}=assembleFullEngineRelease(input);
 const root=await mkdtemp(join(tmpdir(),'input-script-capture-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 await writeFullEngineOutputs(root,outputs);
 await assertInputScriptReleaseCaptures(root,manifest);
 await assert.rejects(assertInputScriptReleaseCaptures(root,manifest,{...manifest.engine,javascript:{sha256:sha256('stale bytes')}}),
  /E_INPUT_SCRIPT_RUNTIME_CAPTURE.*exact snake/);
 const capturePath=manifest.api.namingProfiles.camel.capture.path;
 await writeFile(join(root,capturePath),outputs.get(capturePath).toString().replace('Chromium fixture','Chromium changed'));
 await assert.rejects(assertInputScriptReleaseCaptures(root,manifest),/E_INPUT_SCRIPT_RUNTIME_CAPTURE.*capture bytes/);
});

test('Worker release retains composed native ABI receipts for later verification',()=>{
 const input=fixture(),report=workerBuildReportFixture();
 const bridgeSources=Object.fromEntries(OBSERVATION_SOURCE_PATHS.map(name=>[name,sha256(name)]));
 Object.assign(report.source.inputs,bridgeSources);
 report.source.snapshotHash=sha256(canonical(report.source.inputs));
 Object.assign(report,{sourceCertified:true,runtimeProfile:'full-engine-v1',engineTarget:'template_debug'});
 Object.assign(report.runtimeAbi,{observation:1,runtimeWrite:1});
 report.runtimeObservation={abi:1,sources:bridgeSources,exports:OBSERVATION_EXPORTS,wasmSha256:input.engine.wasm.sha256};
 report.runtimeWrite={...report.runtimeObservation,exports:RUNTIME_WRITE_EXPORTS};
 const original=structuredClone(report);
 const sourceInputs=Object.fromEntries(WORKER_SDK_PACKAGES.flatMap(name=>[[name+'/package.json',sha256('synthetic manifest')],[name+'/tsconfig.json',sha256('synthetic config')]]));
 const entrypoints=Object.fromEntries(WORKER_SDK_PACKAGES.map(name=>[name,[name+'/dist/index.js']])),outputs=Object.fromEntries(Object.values(entrypoints).flat().map(name=>[name,{sha256:sha256('synthetic SDK output'),bytes:20}]));
 const sdkBuild={schemaVersion:1,kind:'worker-sdk-source-build-proof',packages:WORKER_SDK_PACKAGES,entrypoints,sourceInputs,sourceSnapshotHash:sha256(canonical(sourceInputs)),outputs,outputSnapshotHash:sha256(canonical(outputs))};
 input.engine.execution=report.execution;input.runtimeAbi=report.runtimeAbi;input.engineBuildReport=report;
 input.build={...input.build,sourceCertified:true,sdkBuild,engineSource:report.source,godotSource:report.godotSource,recipeSha256:report.recipeSha256};
 const {manifest}=assembleFullEngineRelease(input);
 for(const field of ['workerPatch','lifecycleAbi','lifecyclePatch','artifactSetAbi','artifactSetPatch','observerAbi','nativeObserverPatch','hostResourceAbi','hostResourcePatch','shutdownQueueAbi','shutdownQueuePatch','runtimeObservation','runtimeWrite'])assert.deepEqual(manifest.build[field],report[field],field);
 assert.equal(manifest.build.resolvedBuildOptions.target,'template_debug');
 assert.doesNotThrow(()=>assertWorkerBuildProof({...manifest.build,kind:report.kind,status:report.status,
  runtimeProfile:manifest.runtimeProfile,engineTarget:report.engineTarget,runtimeAbi:manifest.runtimeAbi,
  execution:manifest.execution,source:manifest.build.engineSource,recipe:manifest.build.engineRecipe},input.engine));
 const development=assembleFullEngineRelease({...input,build:{...input.build,sourceCertified:false}}).manifest;
 assert.equal(development.runtimeAbi.runtimeWrite,undefined);
 assert.equal(development.build.runtimeWrite,undefined);
 assert.deepEqual(report,original,'assembling a release must not rewrite its original native report');
 for(const [field,mutate]of [
  ['workerPatch',proof=>{proof.files[Object.keys(proof.files)[0]]=sha256('wrong worker source');}],
  ['lifecyclePatch',proof=>{proof.files['scene/main/scene_tree.h'].sha256=sha256('wrong lifecycle source');}],
  ['artifactSetPatch',proof=>{proof.sha256=sha256('wrong mount source');}],
  ['hostResourcePatch',proof=>{proof.files[Object.keys(proof.files)[0]].sha256=sha256('wrong resource source');}],
  ['shutdownQueuePatch',proof=>{proof.files['main/main.cpp'].sha256=sha256('wrong shutdown source');}],
  ['runtimeWrite',proof=>{proof.wasmSha256=sha256('wrong write binary');}],
 ]){
  const changed=structuredClone(report);mutate(changed[field]);
  assert.throws(()=>assembleFullEngineRelease({...input,engineBuildReport:changed}),/E_WORKER_BUILD_PROOF|E_EXECUTION_CONTRACT|E_RUNTIME_WRITE_BUILD_PROOF/,field);
 }
});
test('properties capability and its complete source proof survive the Playground release closure',()=>{
 const input=fixture(),report=propertiesProofFixture(input.engine.wasm.sha256);
 const sourceInputs=Object.fromEntries(WORKER_SDK_PACKAGES.flatMap(name=>[[name+'/package.json',sha256('synthetic manifest')],[name+'/tsconfig.json',sha256('synthetic config')]]));
 const entrypoints=Object.fromEntries(WORKER_SDK_PACKAGES.map(name=>[name,[name+'/dist/index.js']]));
 const outputs=Object.fromEntries(Object.values(entrypoints).flat().map(name=>[name,{sha256:sha256('synthetic SDK output'),bytes:20}]));
 const sdkBuild={schemaVersion:1,kind:'worker-sdk-source-build-proof',packages:WORKER_SDK_PACKAGES,entrypoints,sourceInputs,sourceSnapshotHash:sha256(canonical(sourceInputs)),outputs,outputSnapshotHash:sha256(canonical(outputs))};
 Object.assign(input,{runtimeAbi:report.runtimeAbi,engineBuildReport:report});input.engine.execution=report.execution;
 Object.assign(input.build,{sourceCertified:true,sdkBuild,engineSource:report.source,godotSource:report.godotSource,recipeSha256:report.recipeSha256});
 const {manifest}=assembleFullEngineRelease(input);
 assert.equal(manifest.runtimeAbi.runtimeProperties,1);
 assert.equal(manifest.runtimeAbi.runtimeWrite,undefined,'properties do not require old write-1');
 assert.deepEqual(manifest.build.runtimeProperties,report.runtimeProperties);
 assert.doesNotThrow(()=>assertWorkerBuildProof({...manifest.build,kind:report.kind,status:report.status,
  runtimeProfile:manifest.runtimeProfile,engineTarget:report.engineTarget,runtimeAbi:manifest.runtimeAbi,
  execution:manifest.execution,source:manifest.build.engineSource,recipe:manifest.build.engineRecipe},input.engine));
 const development=assembleFullEngineRelease({...input,build:{...input.build,sourceCertified:false,runtimeProperties:report.runtimeProperties}}).manifest;
 assert.equal(development.runtimeAbi.runtimeProperties,undefined);
 assert.equal(development.build.runtimeProperties,undefined);
 const broken=structuredClone(report);delete broken.runtimeProperties;
 assert.throws(()=>assembleFullEngineRelease({...input,engineBuildReport:broken}),/E_RUNTIME_PROPERTIES_BUILD_PROOF/);
});

test('actual browser host bytes change engine identity without changing the optional React extension',()=>{
 const input=fixture(),host=Buffer.from('/* actual bundled host fixture */');
 input.engine.host=describeAsset('preview.js',host);input.engineBytes['preview.js']=host;
 const before=assembleFullEngineRelease(input).manifest;
 assert.deepEqual(before.payloads['preview.js'],input.engine.host);assert.doesNotThrow(()=>assertFullEngineIdentities(before));
 const nextHost=Buffer.from('/* changed host bundle */'),after=assembleFullEngineRelease({...input,engine:{...input.engine,host:describeAsset('preview.js',nextHost)}}).manifest;
 assert.notEqual(after.engineId,before.engineId);assert.equal(after.extensionId,before.extensionId);
 const corrupt=structuredClone(before);corrupt.engine.host.sha256=sha256('unbound host');assert.throws(()=>assertFullEngineIdentities(corrupt),/Declared engine or extension/);
 const worker=fixture();worker.engine.execution={schemaVersion:1,executionModel:'proxy-pthread',wasmThreads:true,proxyToPthread:true,requiresCrossOriginIsolation:true,hostProtocolVersion:1,workerBootstrap:'embedded',workerAssets:[{...worker.engine.javascript,role:'pthread-runtime'}]};
 assert.throws(()=>assembleFullEngineRelease(worker),/requires the actual browser host/);
});

test('production capture refuses IR from another engine, changed worklets, and inspector templates',()=>{
 const input=fixture();
 for(const field of ['engineJsSha256','engineWasmSha256'])assert.throws(()=>validateProductionApiCapture(input.ir,{...input.capture,[field]:sha256('different')},input.engine),/E_FULL_ENGINE_IDENTITY/);
 assert.throws(()=>validateProductionApiCapture(input.ir,{...input.capture,worklets:{}},input.engine),/E_FULL_ENGINE_IDENTITY/);
 assert.throws(()=>validateProductionApiCapture(input.ir,input.capture,{...input.engine,worklets:[]}),/E_FULL_ENGINE_IDENTITY/);
 assert.throws(()=>validateProductionApiCapture({...input.ir,modules:['GodotJS','text_server_fb','godotai_api_probe']},input.capture,input.engine),/E_FULL_ENGINE_MODULES/);
 assert.throws(()=>validateProductionApiCapture({...input.ir,modules:input.ir.modules.filter(name=>name!=='noise')},input.capture,input.engine),/E_FULL_ENGINE_MODULES.*noise/);
 assert.throws(()=>validateProductionApiCapture({...input.ir,classes:[{nativeName:'P0EngineApiProbe'}]},input.capture,input.engine),/E_FULL_ENGINE_INSPECTOR/);
 assert.throws(()=>validateProductionApiCapture(input.ir,{...input.capture,entry:'P0EngineApiProbe.describe_json'},input.engine),/E_FULL_ENGINE_CAPTURE/);
});

test('capture IR, declaration snapshot and full renderer declaration identities cannot drift',()=>{
 const input=fixture();
 assert.throws(()=>assembleFullEngineRelease({...input,irBytes:Buffer.from('{}')}),/E_FULL_ENGINE_IDENTITY/);
 assert.throws(()=>assembleFullEngineRelease({...input,ir:{...input.ir,engineVersion:'4.8.stable.different_build'}}),/E_FULL_ENGINE_IDENTITY/);
 assert.throws(()=>assembleFullEngineRelease({...input,typeSnapshot:'{}'}),/E_FULL_ENGINE_DECLARATIONS/);
 assert.throws(()=>assembleFullEngineRelease({...input,declarations:{...input.declarations,diagnostics:[{severity:'error',message:'not represented'}]}}),/E_FULL_ENGINE_DECLARATIONS/);
 const changed={...input.declarations,files:{...input.declarations.files,'/godot/index.d.ts':'incorrect native declaration'}};
 assert.throws(()=>assembleFullEngineRelease({...input,declarations:changed}),/E_FULL_ENGINE_DECLARATIONS/);
});

test('gzip release binds both served WASM and decoded production capture bytes',()=>{
 const input=fixture({compressed:true}),{manifest}=assembleFullEngineRelease(input),asset=manifest.verifiedRelease.engineWasm;
 assert.equal(asset.encoding,'gzip');assert.equal(asset.url,'engine/godot.wasm.gz');
 assert.equal(sha256(gunzipSync(input.engineBytes[asset.url])),asset.decodedSha256);
 assert.notEqual(asset.sha256,asset.decodedSha256);
});

test('build report resolves actual enabled modules and rejects an inspector-enabled header',()=>{
 const header='#define MODULE_GODOTJS_ENABLED\n#define MODULE_NOISE_ENABLED\n#define MODULE_TEXT_SERVER_FB_ENABLED\n';
 assert.deepEqual(resolvedBrowserModules(header),['GodotJS','noise','text_server_fb']);
 assert.throws(()=>resolvedBrowserModules(header+'#define MODULE_GODOTAI_API_PROBE_ENABLED\n'),/E_BROWSER_MODULES/);
 assert.throws(()=>resolvedBrowserModules('#define MODULE_GODOTJS_ENABLED\n'),/E_BROWSER_MODULES/);
});

test('production naming profiles require independent captures from the same WASM and matching declaration snapshots',()=>{
 const input=fixture();
 assert.throws(()=>assembleFullEngineRelease({...input,namingProfiles:undefined}),/E_FULL_ENGINE_NAMING/);
 const wrongCapture={...input.namingProfiles.camel,capture:{...input.namingProfiles.camel.capture,engineWasmSha256:sha256('other engine')}};
 assert.throws(()=>assembleFullEngineRelease({...input,namingProfiles:{camel:wrongCapture}}),/E_FULL_ENGINE_IDENTITY/);
 const wrongNaming={...input.namingProfiles.camel,capture:{...input.namingProfiles.camel.capture,naming:'snake'}};
 assert.throws(()=>assembleFullEngineRelease({...input,namingProfiles:{camel:wrongNaming}}),/E_FULL_ENGINE_NAMING/);
 const wrongTypes={...input.namingProfiles.camel,typeSnapshot:input.typeSnapshot};
 assert.throws(()=>assembleFullEngineRelease({...input,namingProfiles:{camel:wrongTypes}}),/E_FULL_ENGINE_DECLARATIONS/);
 const wrongSdk={...input.namingProfiles.camel,typeSnapshot:JSON.stringify({...JSON.parse(input.namingProfiles.camel.typeSnapshot),'/engine-sdk/engine.d.ts':'different SDK declarations'})};
 assert.throws(()=>assembleFullEngineRelease({...input,namingProfiles:{camel:wrongSdk}}),/E_FULL_ENGINE_IDENTITY/);
 assert.throws(()=>assembleFullEngineRelease({...input,strictTypechecks:{status:'failed'}}),/E_FULL_ENGINE_TYPECHECK/);
 for(const naming of ['snake','camel']){
  const config=new TextDecoder().decode(engineApiCaptureFiles(naming).get('res://project.godot'));
  assert.match(config,new RegExp('camel_case_bindings_enabled='+String(naming==='camel')));
 }
 assert.throws(()=>engineApiCaptureFiles('other'),/E_ENGINE_API_NAMING/);
 const info={...input.declarations,diagnostics:[{code:'I_ENGINE_OPAQUE_TYPE',nativeName:'Opaque',message:'Opaque native metadata'}]};
 assert.doesNotThrow(()=>assembleFullEngineRelease({...input,declarations:info}));
 const error={...input.declarations,diagnostics:[{code:'E_ENGINE_DECLARATION',message:'Invalid declaration'}]};
 assert.throws(()=>assembleFullEngineRelease({...input,declarations:error}),/E_FULL_ENGINE_DECLARATIONS/);
});

test('capture requires every actual binding audit check, empty failure lists and a complete class inventory',()=>{
 const input=fixture(),{capture,ir,engine}=input,audit=capture.bindingAudit,matrix=audit.details.bindingMatrix,inventory=capture.classInventory;
 const actualChecks=[...auditEngineBinding.toString().matchAll(/\bcheck\('([^']+)'/g)].map(match=>match[1]);actualChecks.push('bindingMatrix');
 assert.deepEqual([...REQUIRED_BINDING_AUDIT_CHECKS].sort(),actualChecks.sort(),'Capture audit and release schema cover the same native checks');
 const changes=[
  {bindingAudit:undefined},{bindingAudit:{...audit,status:'failed'}},{bindingAudit:{...audit,checks:{}}},
  {bindingAudit:{...audit,checks:{...audit.checks,indexed:false}}},
  {bindingAudit:{...audit,checks:{...audit.checks,keyed:undefined}}},
  {bindingAudit:{...audit,checks:{...audit.checks,bindingMatrix:'true'}}},
  {bindingAudit:{...audit,details:{}}},
  {bindingAudit:{...audit,details:{bindingMatrix:{counts:matrix.counts}}}},
  {bindingAudit:{...audit,details:{bindingMatrix:{...matrix,missing:[{kind:'operator',public:'ADD'}]}}}},
  {bindingAudit:{...audit,details:{bindingMatrix:{...matrix,counts:{...matrix.counts,classes:0}}}}},
  {bindingAudit:{...audit,details:{bindingMatrix:{...matrix,counts:{...matrix.counts,methods:1}}}}},
  {bindingAudit:{...audit,details:{bindingMatrix:{...matrix,counts:{classes:1}}}}},
  {classInventory:undefined},{classInventory:{...inventory,classes:0}},{classInventory:{...inventory,bindable:0}},
  {classInventory:{...inventory,bindable:1.5}},{classInventory:{classes:1,bindable:1}},
  {classInventory:{...inventory,classFailures:[{original:'Node'}]}},
  {classInventory:{...inventory,nameMismatches:[{original:'Node',alias:'Other'}]}},
 ];
 for(const change of changes)assert.throws(()=>validateProductionApiCapture(ir,{...capture,...change},engine),/E_FULL_ENGINE_AUDIT/);
 const camel={...input.namingProfiles.camel,capture:{...input.namingProfiles.camel.capture,bindingAudit:undefined}};
 assert.throws(()=>assembleFullEngineRelease({...input,namingProfiles:{camel}}),/E_FULL_ENGINE_AUDIT/);
});

test('binding audit matrix counts are checked against actual IR binding kinds and flags',()=>{
 const input=fixture(),ir={...input.ir,classes:[
  {nativeName:'Node',publicName:'Node',methods:[{flags:0},{flags:8},{flags:0,binding:'accessor'}],properties:[{binding:'property'},{binding:'methods'}],signals:[{}]},
  {nativeName:'Other',publicName:'Other',methods:[{flags:32},{flags:8,binding:'accessor'}],properties:[{binding:'metadata'}],signals:[{},{}]},
 ],builtins:[
  {bindingKind:'constructor',methods:[{},{}],bindingExtras:{builtinType:'BUILTIN_TYPE',toBuffer:'to_array_buffer',fromBuffer:'from_array_buffer'},bindingOperators:[{publicName:'ADD'},{publicName:'MULTIPLY'}]},
  {bindingKind:'utility',methods:[{}],bindingExtras:{builtinType:'BUILTIN_TYPE'}},
  {bindingKind:'unbound',methods:[{}],bindingOperators:[{publicName:'IGNORE'}]},
 ]};
 const counts={classes:2,methods:2,properties:1,signals:3,virtualDeclarations:1,builtins:2,builtinMethods:3,builtinExtras:2,operators:2};
 const capture={...input.capture,bindingAudit:{...input.capture.bindingAudit,details:{bindingMatrix:{counts,missing:[]}}},classInventory:{classes:2,bindable:2,classFailures:[],nameMismatches:[]}};
 assert.doesNotThrow(()=>validateProductionApiCapture(ir,capture,input.engine));
 for(const field of Object.keys(counts)){
  const changed={...capture,bindingAudit:{...capture.bindingAudit,details:{bindingMatrix:{counts:{...counts,[field]:counts[field]+1},missing:[]}}}};
  assert.throws(()=>validateProductionApiCapture(ir,changed,input.engine),new RegExp('E_FULL_ENGINE_AUDIT:.*'+field));
 }
});


test('native 2D profile seals its own identity and rejects 3D API/module leakage',()=>{
 const input=fixture({runtimeProfile:'engine-2d-v1'}),{manifest}=assembleFullEngineRelease(input);
 assert.equal(manifest.runtimeProfile,'engine-2d-v1');assert.equal(manifest.profile,'engine-2d-v1');assert.equal(manifest.verifiedRelease.profile,'engine-2d-v1');
 assert.equal(manifest.runtimeFamily,'native');assert.equal(manifest.capabilities.audio,true);
 assert.equal(manifest.modules.includes('gltf'),false);
 assert.throws(()=>validateProductionApiCapture({...input.ir,modules:[...input.ir.modules,'gltf']},input.capture,input.engine,'engine-2d-v1'),/E_FULL_ENGINE_MODULES/);
 assert.throws(()=>validateProductionApiCapture({...input.ir,classes:[...input.ir.classes,{nativeName:'Node3D'}]},input.capture,input.engine,'engine-2d-v1'),/E_FULL_ENGINE_MODULES/);
 assert.throws(()=>assembleFullEngineRelease({...input,runtimeProfile:'game-2d-v1'}),/E_ENGINE_PROFILE/);
 assert.throws(()=>assembleFullEngineRelease({...input,runtimeProfile:'full-engine-v1'}),/E_FULL_ENGINE_MODULES/);
});
