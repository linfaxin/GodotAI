import test from 'node:test';
import assert from 'node:assert/strict';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildFrontend} from './build-frontend.mjs';
import {styledScore} from './playtest-acceptance.mjs';
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {newEngineReactProject,defaultProject,demoProject} from '../src/project-templates.ts';
import {legacyDefaultProject} from './fixtures/legacy-project.mjs';
import {parseProject,exportProject,projectCompileRequest} from '../src/project-model.ts';
import {createProjectStorage} from '../src/project-storage.ts';
import {projectRuntimeDependencies} from '../src/project-runtime-dependencies.ts';
import {compileEngineProject} from '../src/engine-project.ts';
import {importProjectAssets} from '../src/project-asset-import.ts';
import {BINARY_RESOURCE_TARGET_ABI,createBrowserResourceConverters,encodeRgbaPng} from '@godot-js/project-tools/resource-converters';
import {database} from './project-storage-fixture.mjs';
import {createTypeSnapshot} from './build-shell.mjs';
import {buildEngineVendor,FULL_ENGINE_MODULE_EXPORTS,runtimeModuleSource} from './full-engine-release.mjs';
import {ENGINE_SDK_MODULES} from '@godot-js/react/engine-modules';
import {createSourceSnapshot,createBuildPlan} from '@godot-js/project-tools/build-plan';
import {createCompilerEnvironment,compileProject,ProjectLanguageService} from '@godot-js/project-tools/compiler';
import {generateEngineDeclarations} from '@godot-js/engine/api';
import {engineApiFixture} from '../../../packages/engine/test/fixtures/engine-api-fixture.mjs';

const readPacked=(artifact,path)=>{
 const file=artifact.index[path];assert(file,path);
 return new TextDecoder().decode(artifact.pack.subarray(file.offset,file.offset+file.size));
};

test('new React projects export ordinary Schema4 script startup while old component templates retain their contract',()=>{
 for(const profile of ['full-engine-v1','engine-2d-v1']){
  const project=newEngineReactProject(profile),document=exportProject(project),request=projectCompileRequest(project);
  assert.equal(document.schemaVersion,4);assert.equal(document.runtime,'engine');assert.equal(document.engineProfile,profile);
  assert.deepEqual(request,{runtime:'engine',launch:{kind:'script',module:'res://src/start.ts',export:'start'}});
  assert.equal(project.entry,'/src/start.ts');assert.equal(project.selected,'/src/App.tsx');assert.equal(project.mainScene,undefined);
  assert.equal(document.entry,undefined);assert.equal(document.mainScene,undefined);assert.equal(document.editor.selected,'/src/App.tsx');
  assert.match(project.files[project.entry],/createRoot\(ctx.mount, \{\s*entry: ctx.entry,\s*runtimeHost: ctx.host/);
  assert.match(project.files[project.entry],/ctx.host\?\.reportDiagnostic/);
  assert.match(project.files[project.entry],/entry\?: EngineEntryCapability/);
  assert.match(project.files[project.entry],/return \(\) => root.shutdown\(\)/);
  assert.equal(projectRuntimeDependencies(project.files).react,true);assert.equal(projectRuntimeDependencies(project.files).demo,false);
  assert.deepEqual(projectCompileRequest(parseProject(JSON.parse(JSON.stringify(document)))),request);
  const again=newEngineReactProject(profile);project.files['/src/App.tsx']='edited';assert.notEqual(again.files['/src/App.tsx'],'edited');
 }
 const legacy=legacyDefaultProject('react');assert.equal(legacy.engineDocument,undefined);assert.equal(legacy.runtime,'react');
 assert.equal(exportProject(legacy).schemaVersion,3);assert.equal(legacy.entry,'/src/App.tsx');
 assert.equal(exportProject(defaultProject('react')).schemaVersion,4);
 const demo=demoProject({id:'old-demo',file:'Demo.tsx',source:'export default function Demo(){return null}',name:'Demo',hint:'kept',controls:[{key:'speed',value:2}]});
 assert.equal(projectCompileRequest(demo).runtime,'engine');assert.equal(demo.selected,'/src/Demo.tsx');
 assert.match(demo.files[demo.entry],/createElement\(Component, \{ controls \}\)/);
 demo.controls.speed=3;
 const exported=exportProject(demo);
 assert.equal(exported.editor.demoApiVersion,1);assert.equal(exported.editor.controls.speed,3);
 assert.match(exported.files[demo.entry],/"speed": 2/);
 assert.equal(exported.files['/.playground/demo-controls.ts'],undefined);
 const path='/.playground/demo-controls.ts',source='export const controls = {speed: 7};\n';
 const imported=parseProject({...exported,files:{...exported.files,[path]:source}});
 assert.equal(exportProject(imported).files[path],source);
 assert.equal(parseProject(exported).demoApiVersion,1);
});

test('React template saves both authored files, reloads explicit startup and restores the original versioned snapshot',async()=>{
 const template=newEngineReactProject('engine-2d-v1'),original=exportProject(template,'original');
 const db=database({projects:[],versions:{}}),storage=createProjectStorage(Promise.resolve(db));
 storage.stage('react',template);assert.deepEqual((await storage.save('react')).conflicts,[]);
 const first=structuredClone(db.records.get('current')),stored=new Map(first.projects).get('react');
 assert.equal(first.versions.react,1);assert.equal(stored.kind,'godotjs-editor-schema4');assert.equal(stored.project.runtime,'engine');
 assert.equal(stored.project.launch.module,'res://src/start.ts');assert.deepEqual(stored.originalDocument,original);
 const loaded=await storage.load();assert.deepEqual(loaded.migrated,[]);assert.equal(loaded.invalid.size,0);
 const edited=new Map(loaded.snapshot.projects).get('react');
 edited.files['/src/App.tsx']=edited.files['/src/App.tsx'].replace('Hello React + Godot','Saved React greeting');
 edited.files['/src/start.ts']+='\nexport const savedEntryRevision = 2;\n';edited.selected='/src/start.ts';
 storage.stage('react',edited);await storage.save('react');const second=structuredClone(db.records.get('current'));
 const fresh=createProjectStorage(Promise.resolve(db)),reloaded=new Map((await fresh.load()).snapshot.projects).get('react');
 assert.equal(reloaded.selected,'/src/start.ts');assert.match(reloaded.files['/src/App.tsx'],/Saved React greeting/);
 assert.match(reloaded.files['/src/start.ts'],/savedEntryRevision = 2/);assert.deepEqual(exportProject(reloaded,'original'),original);
 assert.deepEqual(projectCompileRequest(reloaded),projectCompileRequest(template));
 const restored=await fresh.restore(first);assert.deepEqual(restored.conflicts,[]);assert.equal(restored.snapshot.versions.react,3);
 const recovered=new Map((await fresh.load()).snapshot.projects).get('react');
 assert.equal(recovered.selected,'/src/App.tsx');assert.deepEqual(recovered.files,template.files);
 assert.deepEqual(projectCompileRequest(recovered),projectCompileRequest(template));assert.deepEqual(exportProject(recovered,'original'),original);
 assert.deepEqual(db.records.get('recovery'),second);
});

const typings=new URL('../../../tests/project/typings/',import.meta.url);
const nativeFiles=(await readdir(typings).catch(error=>{if(error.code==='ENOENT')return [];throw error;})).filter(name=>/^godot\d+\.gen\.d\.ts$/.test(name)).sort();
async function rendererEnvironment(actual=false){
 let engineFiles;
 if(actual){
  // Native integration uses the exact declarations generated by the engine.
  assert(nativeFiles.length>0);
  engineFiles={
   '/godot/index.d.ts':(await Promise.all(nativeFiles.map(name=>readFile(new URL(name,typings),'utf8')))).join('\n'),
   '/godot-jsb/index.d.ts':await readFile(new URL('godot.minimal.d.ts',typings),'utf8'),
   '/godot.annotations/index.d.ts':await readFile(new URL('jsb.runtime.gen.d.ts',typings),'utf8'),
  };
 }else{
  // Clean-checkout contracts generate their own declarations through the
  // production code generator; they do not depend on ignored native outputs.
  const ir=engineApiFixture(),node=ir.classes.find(item=>item.nativeName==='Node');
  ir.classes.push({...structuredClone(node),nativeName:'Label',publicName:'Label',parent:'Node',methods:[],signals:[],enums:[],constants:[],
   properties:[{nativeName:'text',publicName:'text',type:4,class_name:'',hint:0,hint_string:'',usage:6,binding:'property',getter:'get_text',setter:'set_text'}]});
  const generated=generateEngineDeclarations(ir);assert.deepEqual(generated.diagnostics,[]);engineFiles=generated.files;
 }
  const declarations=JSON.parse(await createTypeSnapshot({engineFiles}));
  const moduleDeclarations={godot:'/godot/index.d.ts','godot-jsb':'/godot-jsb/index.d.ts','godot.annotations':'/godot.annotations/index.d.ts',
   ...Object.fromEntries(Object.entries(ENGINE_SDK_MODULES).map(([name,value])=>[name,value.declaration]))};
  const runtimeModules=Object.fromEntries(Object.entries(FULL_ENGINE_MODULE_EXPORTS).map(([name,key])=>[name,new TextEncoder().encode(runtimeModuleSource(key))]));
  return createCompilerEnvironment({target:{engineProfile:'engine-2d-v1',naming:'snake'},declarations,moduleDeclarations,runtimeModules,vendor:await buildEngineVendor()});
}

async function checkReactTemplate(actual){
 const project=newEngineReactProject('engine-2d-v1'),source=structuredClone(project.files),request=projectCompileRequest(project),environment=await rendererEnvironment(actual);
 const plan=await createBuildPlan(await createSourceSnapshot(project.files),request.launch);
 const checked=await compileProject({plan,environment,pack:{maxBytes:64*1024*1024,maxFiles:10000}});assert.deepEqual(checked.diagnostics,[]);assert.equal(checked.plan.compatibility,undefined);
 const browser=await compileEngineProject({...request,files:project.files,compilerEnvironment:environment});
 assert.equal(browser.buildKey,checked.buildKey);assert.equal(browser.artifactId,checked.artifactId);assert.deepEqual(browser.pack,checked.pack);
 assert.match(readPacked(checked,'res://.playground/engine-bootstrap.ts'),/Script entry must export a start function/);
 assert.doesNotMatch(readPacked(checked,'res://.playground/engine-bootstrap.ts'),/EngineReact\.createRoot/);
 assert.match(readPacked(checked,'res://.godot/GodotJS/src/start.js'),/exports.start = start/);
 assert.match(readPacked(checked,'res://.godot/GodotJS/src/start.js'),/node_modules\/@godot-js\/react\/engine\/index.js/);
 assert.match(readPacked(checked,'res://.godot/GodotJS/src/App.js'),/Hello React \+ Godot/);
 for(const [path,text]of Object.entries(source))if(path!=='/project.godot')assert.equal(readPacked(checked,'res:/'+path),text);
 assert.match(readPacked(checked,'res://project.godot'),/run\/main_scene="res:\/\/\.playground\/engine-bootstrap.tscn"/);
 assert.deepEqual(project.files,source);assert(checked.receipt.packSha256);assert(checked.index['res://.playground/vendor.js']);
 const badFiles={...source,'/src/App.tsx':source['/src/App.tsx'].replace('text: "Hello React + Godot"','text: 42')};
 const invalid=await createBuildPlan(await createSourceSnapshot(badFiles),request.launch);
 await assert.rejects(compileProject({plan:invalid,environment}),error=>error.diagnostics?.some(item=>item.category==='error'&&item.file==='/src/App.tsx'&&/number/.test(item.message)));
}
test('React Schema4 template passes the shared checked compiler with production renderer modules and generated fixture types',{timeout:45000},()=>checkReactTemplate(false));
test('React Schema4 template also compiles against actual generated native declarations',{timeout:45000,skip:nativeFiles.length?false:'Native declarations require a matching engine build'},()=>checkReactTemplate(true));

test('Full Direct ships ten App.tsx projects and removes stale controller templates on refresh', {timeout:60000}, async t => {
 const dist=await mkdtemp(join(tmpdir(),'godot-playtest-'));
 t.after(()=>rm(dist,{recursive:true,force:true}));
 const folder=join(dist,'playtest');
 await mkdir(folder);
 for(const suffix of ['', '.gz', '.br'])await writeFile(join(folder,'native-template.json'+suffix),'stale');
 await buildFrontend(dist,undefined,{runtimeProfile:'full-engine-v1',executionModel:'window'});
 const entries=await readdir(folder);
 assert(!entries.some(file=>file.startsWith('native-template.')));
 const names=entries.filter(file=>file.endsWith('template.json'));
 assert.equal(names.length,10);
 assert(names.includes('jolt-template.json'));
 const sceneSource=await readFile(new URL('../../../scripts/jsb.react/src/internal/scene.ts',import.meta.url),'utf8');
 const bound=new Set(['template.json','store-template.json','platform-template.json','rigid-body-template.json']);
 for(const name of names){
  const game=parseProject(JSON.parse(await readFile(join(folder,name),'utf8')));
  assert.equal(game.selected,'/src/App.tsx');
  assert.equal(game.entry,'/src/start.ts');
  assert.equal(game.files['/src/scene.ts'],bound.has(name)?sceneSource:undefined);
  assert.match(game.files['/src/App.tsx'],/from '@godot-js\/react\/game'/);
  assert.deepEqual(parseProject(exportProject(game)).files,game.files);
  assert.equal(game.files['/src/Playtest.ts'],undefined);
  assert.equal(game.files['/src/store.ts'],undefined);
  assert.deepEqual(Object.keys(game.files).filter(file=>game.files[file].includes('_physics_process(')),['/src/Driver.ts']);
 }
});

test('JSX playtest ships a standalone React project opening App.tsx', {timeout:90000}, async t => {
 const dist=await mkdtemp(join(tmpdir(),'godot-jsx-'));
 t.after(()=>rm(dist,{recursive:true,force:true}));
 await buildFrontend(dist,undefined,{runtimeProfile:'engine-2d-v1'});
 const document=JSON.parse(await readFile(join(dist,'playtest/jsx-template.json'),'utf8'));
 const project=parseProject(document),files=project.files,app=files['/src/App.tsx'];
 assert.equal(project.selected,'/src/App.tsx');
 assert.equal(project.entry,'/src/start.ts');
 assert.equal(app,await readFile(new URL('../playtest-template-jsx/App.tsx',import.meta.url),'utf8'));
 assert.match(files['/driver.tscn'],/res:\/\/src\/Driver.ts/);
 assert.match(files['/project.godot'],/^window\/stretch\/mode="canvas_items"$/m);
 assert(files['/README.md'] && files['/src/Driver.ts'] && files['/src/start.ts']);
 assert.match(app,/from '@godot-js\/react\/game'/);
 assert.deepEqual(parseProject(exportProject(project)).files,files);
 const counter=parseProject(JSON.parse(await readFile(join(dist,'playtest/counter-template.json'),'utf8')));
 const counterApp=counter.files['/src/App.tsx'];
 assert.equal(counter.selected,'/src/App.tsx');
 for(const name of ['/driver.tscn','/src/Driver.ts','/src/start.ts'])assert.equal(counter.files[name],files[name]);
 assert.equal(counterApp,await readFile(new URL('../playtest-starter/App.tsx',import.meta.url),'utf8'));
 assert.match(counterApp,/from '@godot-js\/react\/game'/);
 assert.doesNotMatch(counterApp,/from 'godot'|react\/engine|PlaytestController/);
 assert.deepEqual(parseProject(exportProject(counter)).files,counter.files);
 const levels = {template:'Player','store-template':'Player','platform-template':'MovingPlatform',
  'joint-template':'JointRig','scroll-template':'ScrollDemo','pointer-template':'SavePointer','rigid-body-template':'RigidPair'};
 for(const [name,level] of Object.entries(levels)){
  const game=parseProject(JSON.parse(await readFile(join(dist,'playtest/'+name+'.json'),'utf8')));
  assert.equal(game.selected,'/src/App.tsx');
  if(name!=='pointer-template')assert.match(game.files['/project.godot'],/^window\/stretch\/mode="canvas_items"$/m);
  assert(game.files['/main.tscn'] && game.files['/src/'+level+'.ts']);
  for (const path of ['/src/Driver.ts','/driver.tscn'])assert.equal(game.files[path],files[path]);
  assert.match(game.files['/src/App.tsx'],/from '@godot-js\/react\/game'/);
  assert.deepEqual(parseProject(exportProject(game)).files,game.files);
 }
 for(const name of ['native','jolt'])
  await assert.rejects(readFile(join(dist,'playtest/'+name+'-template.json')),{code:'ENOENT'});
 const request=projectCompileRequest(project);
 await t.test('game SDK types accept all three callback combinations and identify errors in App.tsx',async t=>{
  // App and its re-export use only the SDK. Test them even on a checkout without native Driver types.
  const environment=await rendererEnvironment(),languageService=new ProjectLanguageService();
  t.after(()=>languageService.dispose());
  async function compile(source){
   const snapshot=await createSourceSnapshot({'/src/start.ts':files['/src/start.ts'],'/src/App.tsx':source});
   const plan=await createBuildPlan(snapshot,request.launch);
   return compileProject({plan,environment,languageService});
  }
  const onlyInput=app.replace(/\btick\s*\(.*?assertions:/s,'assertions:');
  const onlyTick=onlyInput.replace(/\bonInput\s*\(/, 'tick(');
  assert.doesNotMatch(onlyInput,/\btick\s*\(/);
  assert.doesNotMatch(onlyTick,/\bonInput\s*\(/);
  await compile(app);
  const styled = styledScore(app, files['/README.md']).replace('<Rect ', '<Rect color="#38bdf8" ');
  await compile(styled);
  await reject(styled.replace('fontSize={20}', 'fontSize="20"'), /number/);
  await reject(styled.replace('color="#38bdf8"', 'color={123}'), /string/);
  await compile(counterApp);
  await compile(counterApp.replace('count: number', 'count: number, active: boolean')
   .replace('count: 0', 'count: 0, active: false')
   .replace('draft.count += presses', 'draft.count += presses; draft.active = !draft.active'));
  await reject(counterApp.replace('validateStoreCheckpoint: s', 'validateStoreCheckpoint: async s'),/Promise/);
  await compile(app.replace('300 * delta','360 * delta').replace("['Space']","['Space', 'KeyJ']").replace('score > 0','score >= 2'));
  await compile(onlyInput);
  await compile(onlyTick);
  await reject(app + `
    declare const scene: NonNullable<Parameters<typeof start>[0]['scene']>;
    const { connect, writeback, contact, motion, afterSolve } = scene;
  `,/connect/,/writeback/,/contact/,/motion/,/afterSolve/);
  const inputArgs=/\bonInput\s*\(\s*\{/;
  const tickArgs=/\btick\s*\(\s*\{/;
  function addFields(source,signature,fields){
   assert.match(source,signature);
   return source.replace(signature,'$& '+fields+', ');
  }
  for(const [source,signature] of [[app,inputArgs],[app,tickArgs],[onlyInput,inputArgs],[onlyTick,tickArgs]]){
   await reject(addFields(source,signature,'external, enqueueNative, writeback'),/external/,/enqueueNative/,/writeback/);
  }
  const tickHeader=/tick\s*\(\s*\{([^}]+)\}\s*\)\s*\{/;
  for (const source of [app, onlyTick]) {
   const timers=source.replace(tickHeader,
    "tick({ step, schedule, timerDue, $1}) { if (!timerDue('bonus')) schedule('bonus', step + 12);");
   assert.match(timers,/schedule\('bonus'/);
   await compile(timers);
  }
  for (const source of [app, onlyInput]) {
   await reject(addFields(source,inputArgs,'schedule, timerDue'),/schedule/,/timerDue/);
  }
  const keys=app.replace("['Space']", "['Space', 'ArrowUp', 'KeyW', 'KeyS', 'Enter']");
  assert.notEqual(keys,app);
  await compile(keys);
  await reject(keys.replace('KeyW','KeyWW'), /KeyWW/);
  const withPointers=source=>source.replace('  bindStore,', '  bindStore, pointers: true,');
  const pointerMethods='pointerEvents, activePointers';
  for (const source of [app,onlyTick]) await compile(addFields(withPointers(source),tickArgs,pointerMethods));
  await reject(withPointers(onlyInput),/tick/);
  await reject(addFields(withPointers(app),inputArgs,pointerMethods),/pointerEvents/,/activePointers/);
  const snippets=[...files['/README.md'].matchAll(/```tsx\n([\s\S]*?)\n```/g)].filter(m=>m[1].includes('activePointers'));
  assert.equal(snippets.length,1);
  const movement=/^  tick\(.*\n    const dir = .+$/gm;
  assert.equal(app.match(movement)?.length,1);
  const touch=app.replace('300 * delta','360 * delta').replace(movement,snippets[0][1]);
  assert.match(touch,/dir \* 360 \* delta/);
  await compile(touch);
  await reject(withPointers(app).replace(tickHeader,
    'tick({ activePointers, $1}) { activePointers()[0].x = 1; activePointers().pop(); activePointers()[0].phase;'),
    /read-only/,/pop/,/phase/);
  await compile(app.replace('score: number }','score: number, done: boolean, items: number[] }')
   .replace('score: 0 }','score: 0, done: false, items: [] }')
   .replace('d.score += n','d.score += n; d.done = true; d.items.push(n)'));
  async function reject(source,...patterns){
   await assert.rejects(compile(source),error=>{
    const messages=error.diagnostics.filter(d=>d.category==='error'&&d.file==='/src/App.tsx').map(d=>d.message).join('\n');
    for(const pattern of patterns)assert.match(messages,pattern);
    return true;
   });
  }
  await reject(app.replace('KeyD','KeyJJ'),/KeyJJ/);
  await reject(app.replace("['Space']",'[]'),/\[\]/);
  await reject(app.replace("held('right')","held('rigth')"),/rigth/);
  await reject(onlyInput.replace(/  onInput\(.*?  assertions:/s,'  assertions:'),/onInput.*missing/,/tick.*missing/);
  await reject(app.replace('const dir =','input.edges; const dir ='),/edges/);
  await reject(app.replace('tick(', 'async tick('),/Promise/);
  await reject(app.replace("'move', d =>","'move', async d =>"),/Promise/);
  await reject(app.replace('import { createGameStore','import { defineGame, createGameStore')
   .replace('s => s.x','s => s.x = 3').replace('d.score += n','d.points += n'),/defineGame/,/read-only/,/points/);
 });
 const heroPath='/assets/hero.png';
 const section=files['/README.md'].split(/^## /m).find(s=>s.includes('ResourceLoader.load('));
 assert(section,'Missing texture example in the JSX README');
 const edits=[...section.matchAll(/```tsx\r?\n([\s\S]*?)\r?\n```/g)].map(m=>m[1]);
 assert.equal(edits.length,4);
 const [imports,game,sprite,start]=edits;
 assert.equal(game.match(/ResourceLoader\.load\(\s*['"]([^'"]+)['"]/)?.[1],'res:/'+heroPath,
  'The README must load the imported hero texture');
 await t.test('the four README edits compile and pack the hero texture after project reimport', {
  skip:nativeFiles.length?false:'Native declarations require a matching engine build',
 },async()=>{
  const copy=parseProject(exportProject(project));
  let code=app;
  for(const [before,after] of [
   ['type State',imports+'\n\ntype State'],
   ['function Game() {',game],
   ['<Rect x={x} y={160} width={24} height={24} />',sprite],
   ['export const start = renderGame(Game, {',start],
  ]){
   assert.equal(code.split(before).length,2,'Expected one edit point: '+before);
   code=code.replace(before,()=>after);
  }
  copy.files['/src/App.tsx']=code;
  const png=encodeRgbaPng({width:32,height:32,rgba:new Uint8Array(32*32*4).fill(255)});
  importProjectAssets(copy,[[heroPath,[...png]]]);
  const restored=parseProject(JSON.parse(JSON.stringify(exportProject(copy))));
  const artifact=await compileEngineProject({
   ...projectCompileRequest(restored),files:restored.files,compilerEnvironment:await rendererEnvironment(true),
   resourceConverters:createBrowserResourceConverters(),
   resourceTarget:{resourceAbi:BINARY_RESOURCE_TARGET_ABI,features:{engine:'fixture'}},
  });
  assert.match(readPacked(artifact,'res:/'+heroPath+'.import'),/\.ctex/);
  assert.equal(files['/src/App.tsx'],app);
  assert(!files[heroPath]);
 });
 await t.test('native Driver declarations and matching core and Playground packs load the game SDK', {
  skip:nativeFiles.length?false:'Native declarations require a matching engine build',
 },async()=>{
  const environment=await rendererEnvironment(true);
  const plan=await createBuildPlan(await createSourceSnapshot(files),request.launch);
  const checked=await compileProject({plan,environment,pack:{maxBytes:64*1024*1024,maxFiles:10000}});
  const browser=await compileEngineProject({...request,files,compilerEnvironment:environment});
  assert.equal(browser.buildKey,checked.buildKey);
  assert.equal(browser.artifactId,checked.artifactId);
  assert.deepEqual(browser.pack,checked.pack);
  assert(checked.index['res://driver.tscn']);
  assert(checked.index['res://.godot/GodotJS/src/Driver.js']);

  // Evaluate the exact PCK import chain without any global Godot or Node modules.
  const modules=new Map();
  function load(path){
   if(modules.has(path))return modules.get(path).exports;
   const module={exports:{}};
   modules.set(path,module);
   new Function('module','exports','require',readPacked(checked,path))(module,module.exports,load);
   return module.exports;
  }
  assert.equal(typeof load('res://.godot/GodotJS/src/start.js').start,'function');
  const game=modules.get('res://.godot/GodotJS/node_modules/@godot-js/react/game/index.js');
  assert(game);
  assert.equal(game.exports,modules.get('res://.playground/vendor.js').exports.game);
 });
});

test('native templates and the handoff overlay compile with their private scene types', {
 timeout:90000,skip:nativeFiles.length?false:'Native declarations require a matching engine build',
},async t=>{
 const dist=await mkdtemp(join(tmpdir(),'godot-scenes-'));
 t.after(()=>rm(dist,{recursive:true,force:true}));
 await buildFrontend(dist,undefined,{runtimeProfile:'engine-2d-v1'});
 const environment=await rendererEnvironment(true),languageService=new ProjectLanguageService();
 t.after(()=>languageService.dispose());
 for(const name of ['template','store-template','platform-template','rigid-body-template']){
  const project=parseProject(JSON.parse(await readFile(join(dist,'playtest',name+'.json'),'utf8')));
  const {launch}=projectCompileRequest(project);
  const variants=[project.files];
  if(name==='store-template')variants.push({...project.files,
   '/src/App.tsx':await readFile(new URL('../../../examples/store-jump/game/src/App.tsx',import.meta.url),'utf8')});
  for(const files of variants){
   const plan=await createBuildPlan(await createSourceSnapshot(files),launch);
   const result=await compileProject({plan,environment,languageService,pack:{maxBytes:64*1024*1024,maxFiles:10000}});
   assert.deepEqual(result.diagnostics,[]);
   assert.equal(readPacked(result,'res://src/scene.ts'),files['/src/scene.ts']);
  }
 }
});
