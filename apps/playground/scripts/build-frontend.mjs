import {build} from 'esbuild';
import {createRequire} from 'node:module';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {catalog} from '../src/catalog.ts';
import {demoProject,newEngineReactProject} from '../src/project-templates.ts';
import {exportProject} from '../src/project-model.ts';
import {profileCatalog} from './profile-resources.mjs';
import {buildPlaytestApprovals} from './build-playtest-approvals.mjs';
import {buildPreviewHost,assertPreviewHost,writePreviewHtml} from './build-preview-host.mjs';
const app=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const readProjectFiles=async(directory,mapping)=>Object.fromEntries(await Promise.all(
 Object.entries(mapping).map(async ([name,file])=>[name,await fs.readFile(path.join(app,directory,file),'utf8')]),
));
export async function buildFrontend(dist,mainSource,options={}){
 const runtimeProfile=options.runtimeProfile??'full-engine-v1';
 if(options.executionBackend!==undefined&&options.executionBackend!=='worker')throw Error('E_EXECUTION_BACKEND_RETIRED: build a Worker release');
 const previewHost=options.previewHost?await assertPreviewHost(dist,options.previewHost):await buildPreviewHost(dist,{executionModel:options.executionModel});
 await writePreviewHtml(dist,previewHost);
 if((runtimeProfile==='full-engine-v1'||options.playtest)&&options.executionModel!=='proxy-pthread')
  await writePreviewHtml(dist,await buildPreviewHost(dist,{playtest:true}),{playtest:true});
 // Refreshes must remove old entrypoints as well as stop generating them.
 for(const name of ['preview.legacy.html','preview.legacy.js','preview.legacy.js.map'])for(const suffix of ['', '.gz', '.br'])await fs.rm(path.join(dist,name+suffix),{force:true});
 await fs.rm(path.join(dist,'examples'),{recursive:true,force:true});await fs.mkdir(path.join(dist,'examples'),{recursive:true});
 const demos=await Promise.all(profileCatalog(catalog,runtimeProfile).map(async demo=>({...demo,runtime:'react',source:await fs.readFile(path.join(app,'src/demos',demo.file),'utf8')})));
 await fs.writeFile(path.join(dist,'catalog.json'),JSON.stringify(demos));
 for(const demo of demos)await fs.writeFile(path.join(dist,'examples',demo.id+'.project.json'),JSON.stringify(exportProject(demoProject(demo,runtimeProfile)),null,2)+'\n');
 const common={bundle:true,format:'iife',platform:'browser',target:'es2022',minify:true,sourcemap:true,define:{'process.env.NODE_ENV':'"production"'}};
 const playtestDirectory=path.resolve(app,'../../packages/engine/src/playtest');
 const playtestFiles=Object.fromEntries(await Promise.all([
  ['Playtest.ts','game.ts'],...['store.ts','store-history.ts','playtest-data.ts','archive-store-codec.ts','live.ts','input-lifecycle.ts','capture-frame-parts.ts'].map(name=>[name,name]),
 ].map(async ([output,source])=>['/src/'+output,await fs.readFile(path.join(playtestDirectory,source),'utf8')])));
 const counterFiles={...playtestFiles,...await readProjectFiles('playtest-starter',{
  '/src/Counter.ts':'Counter.ts','/src/mount-counter.ts':'mount-counter.ts','/counter.tscn':'counter.tscn',
 })};
 const reactStarter={...counterFiles,...await readProjectFiles('playtest-starter',{
  '/src/start.ts':'start-react.ts','/src/App.tsx':'App.tsx',
 })};
 await build({...common,define:{...common.define,GODOTAI_STORE_STARTER_FILES:JSON.stringify(reactStarter)},
  ...(mainSource?{stdin:{contents:mainSource,loader:'ts',resolveDir:path.join(app,'src')}}:{entryPoints:[path.join(app,'src/main.ts')]}),outfile:path.join(dist,'main.js'),loader:{'.ttf':'file'},assetNames:'assets/[name]-[hash]'});
 await fs.mkdir(path.join(dist,'playtest'),{recursive:true});
 const jsxProject=newEngineReactProject(runtimeProfile,{
  ...playtestFiles,...await readProjectFiles('playtest-template-jsx',{
   '/project.godot':'project.godot',
   '/src/App.tsx':'App.tsx','/src/start.ts':'start.ts','/src/game.ts':'game.ts',
   '/src/Driver.ts':'Driver.ts','/driver.tscn':'driver.tscn','/README.md':'README.md',
  }),
 });
 await fs.writeFile(path.join(dist,'playtest','jsx-template.json'),JSON.stringify(exportProject(jsxProject)));
 const levelEntry=await fs.readFile(path.join(app,'playtest-starter/start-level.ts'),'utf8');
 const nativeEntry=await fs.readFile(path.join(app,'playtest-starter/start-native.ts'),'utf8');
 await fs.writeFile(path.join(dist,'playtest','native-template.json'),JSON.stringify({
  schemaVersion:4,runtime:'engine',engineProfile:runtimeProfile,
  launch:{kind:'script',module:'res://src/start.ts',export:'start'},editor:{selected:'/src/Counter.ts',mode:'production'},
  files:{...counterFiles,'/src/start.ts':nativeEntry,'/package.json':JSON.stringify({private:true}),
   '/project.godot':'config_version=5\n\n[application]\nconfig/name="Godot Store playtest"\n\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
   '/README.md':'# Godot Store playtest\n\nStart recording and press Space to increment the counter. Edit src/Counter.ts for gameplay and src/start.ts for the native scene projection.\n'},
 }));
 const jointFiles={...playtestFiles,...await readProjectFiles('playtest-template-joints',{
  '/project.godot':'project.godot','/main.tscn':'main.tscn','/src/JointRig.ts':'JointRig.ts','/src/start.ts':'start.ts','/README.md':'README.md',
  '/src/PhysicsCheckpoint2D.ts':'PhysicsCheckpoint2D.ts',
 })};
 await fs.writeFile(path.join(dist,'playtest','joint-template.json'),JSON.stringify({
  schemaVersion:4,runtime:'engine',engineProfile:runtimeProfile,
  launch:{kind:'script',module:'res://src/start.ts',export:'start'},editor:{selected:'/src/JointRig.ts',mode:'production'},
  files:{...jointFiles,'/package.json':JSON.stringify({private:true})},
 }));
 if(runtimeProfile==='full-engine-v1'&&options.executionModel!=='proxy-pthread'){
  const joltFiles=await readProjectFiles('playtest-template-jolt',{
   '/project.godot':'project.godot','/main.tscn':'main.tscn','/src/JoltRig.ts':'JoltRig.ts','/src/start.ts':'start.ts','/README.md':'README.md',
  });
  await fs.writeFile(path.join(dist,'playtest','jolt-template.json'),JSON.stringify({
   schemaVersion:4,runtime:'engine',engineProfile:runtimeProfile,
   launch:{kind:'script',module:'res://src/start.ts',export:'start'},editor:{selected:'/src/JoltRig.ts',mode:'production'},
   files:{...playtestFiles,...joltFiles,'/package.json':JSON.stringify({private:true})},
  }));
 }else await fs.rm(path.join(dist,'playtest','jolt-template.json'),{force:true});
 const scrollSource=(await fs.readFile(path.join(playtestDirectory,'scroll.ts'),'utf8')).replace("'./game.js'","'./Playtest.js'");
 const scrollFiles=await readProjectFiles('playtest-template-scroll',{
  '/project.godot':'project.godot','/main.tscn':'main.tscn','/src/ScrollDemo.ts':'ScrollDemo.ts','/src/start.ts':'start.ts','/README.md':'README.md',
 });
 await fs.writeFile(path.join(dist,'playtest','scroll-template.json'),JSON.stringify({
  schemaVersion:4,runtime:'engine',engineProfile:runtimeProfile,
  launch:{kind:'script',module:'res://src/start.ts',export:'start'},editor:{selected:'/src/ScrollDemo.ts',mode:'production'},
  files:{...playtestFiles,...scrollFiles,'/src/scroll.ts':scrollSource,'/package.json':JSON.stringify({private:true})},
 }));
 const rigidBodySource=(await fs.readFile(path.join(playtestDirectory,'rigid-body.ts'),'utf8')).replace("'./game.js'","'./Playtest.js'");
 const rigidBodyFiles=await readProjectFiles('playtest-template-rigid-body',{
  '/project.godot':'project.godot','/main.tscn':'main.tscn','/src/RigidPair.ts':'RigidPair.ts','/src/start.ts':'start.ts','/README.md':'README.md',
 });
 await fs.writeFile(path.join(dist,'playtest','rigid-body-template.json'),JSON.stringify({
  schemaVersion:4,runtime:'engine',engineProfile:runtimeProfile,
  launch:{kind:'script',module:'res://src/start.ts',export:'start'},editor:{selected:'/src/RigidPair.ts',mode:'production'},
  files:{...playtestFiles,...rigidBodyFiles,'/src/rigid-body.ts':rigidBodySource,'/package.json':JSON.stringify({private:true})},
 }));
 const pointerFiles=await readProjectFiles('playtest-template-pointer',{
  '/project.godot':'project.godot','/main.tscn':'main.tscn','/src/SavePointer.ts':'SavePointer.ts','/src/start.ts':'start.ts',
 });
 await fs.writeFile(path.join(dist,'playtest','pointer-template.json'),JSON.stringify({
  schemaVersion:4,runtime:'engine',engineProfile:runtimeProfile,
  launch:{kind:'script',module:'res://src/start.ts',export:'start'},editor:{selected:'/src/SavePointer.ts',mode:'production'},
  files:{...playtestFiles,...pointerFiles,'/package.json':JSON.stringify({private:true})},
 }));
 await buildPlaytestApprovals(dist,options.engineTarget);
 const platformFiles=await readProjectFiles('playtest-template-platform',{
  '/project.godot':'project.godot','/main.tscn':'main.tscn','/src/MovingPlatform.ts':'MovingPlatform.ts','/src/start.ts':'start.ts','/README.md':'README.md',
 });
 await fs.writeFile(path.join(dist,'playtest','platform-template.json'),JSON.stringify({
  schemaVersion:4,runtime:'engine',engineProfile:runtimeProfile,
  launch:{kind:'script',module:'res://src/start.ts',export:'start'},editor:{selected:'/src/MovingPlatform.ts',mode:'production'},
  files:{...playtestFiles,...platformFiles,'/package.json':JSON.stringify({private:true})},
 }));
 for(const [directory,name] of [['playtest-template','template'],['playtest-template-store','store-template']]){
  const files=await readProjectFiles(directory,{
   '/project.godot':'project.godot','/main.tscn':'main.tscn','/src/Player.ts':'Player.ts','/README.md':'README.md',
  });
  Object.assign(files,playtestFiles);
  files['/src/start.ts']=levelEntry;
  files['/package.json']=JSON.stringify({private:true,dependencies:{react:'19.3.1','@godot-js/react':'0.1.0'}});
  await fs.writeFile(path.join(dist,'playtest',name+'.json'),JSON.stringify({schemaVersion:4,runtime:'engine',engineProfile:runtimeProfile,
   launch:{kind:'script',module:'res://src/start.ts',export:'start'},editor:{selected:'/src/Player.ts',mode:'production'},files}));
 }
 const sqlite=path.dirname(createRequire(path.join(app,'package.json')).resolve('@sqlite.org/sqlite-wasm'));
 await fs.copyFile(path.join(sqlite,'sqlite3.wasm'),path.join(dist,'playtest-sqlite.wasm'));
 await build({...common,format:'esm',entryPoints:[path.join(app,'src/playtest-archive.worker.ts')],outfile:path.join(dist,'playtest-archive.worker.js')});
 await build({...common,entryPoints:[path.join(app,'runtime.worker.ts')],outfile:path.join(dist,'runtime.worker.js')});
 await build({...common,entryPoints:[path.resolve(app,'../../packages/engine/src/browser/dedicated/worker-audio-worklet.ts')],outfile:path.join(dist,'runtime.audio.worklet.js')});
 await build({...common,entryPoints:{'compiler.worker':path.join(app,'src/compiler.worker.ts'),'monaco-editor-worker':path.join(app,'src/monaco-editor-worker.ts')},outdir:dist});
}
