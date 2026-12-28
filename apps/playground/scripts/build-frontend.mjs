import {build} from 'esbuild';
import {createRequire} from 'node:module';
import {promises as fs} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {catalog} from '../src/catalog.ts';
import {demoProject,newEngineReactProject,newReactStoreProject} from '../src/project-templates.ts';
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
 const gameFiles=await readProjectFiles('playtest-template-jsx',{
  '/src/start.ts':'start.ts','/src/Driver.ts':'Driver.ts','/driver.tscn':'driver.tscn',
 });
 const reactStarter={...gameFiles,...await readProjectFiles('playtest-starter',{'/src/App.tsx':'App.tsx'})};
 await build({...common,define:{...common.define,GODOTAI_STORE_STARTER_FILES:JSON.stringify(reactStarter)},
  ...(mainSource?{stdin:{contents:mainSource,loader:'ts',resolveDir:path.join(app,'src')}}:{entryPoints:[path.join(app,'src/main.ts')]}),outfile:path.join(dist,'main.js'),loader:{'.ttf':'file'},assetNames:'assets/[name]-[hash]'});
 await fs.mkdir(path.join(dist,'playtest'),{recursive:true});
 const counterProject=newReactStoreProject(runtimeProfile,reactStarter);
 await fs.writeFile(path.join(dist,'playtest','counter-template.json'),JSON.stringify(exportProject(counterProject)));
 const jsxProject=newEngineReactProject(runtimeProfile,{...gameFiles,...await readProjectFiles('playtest-template-jsx',{
  '/project.godot':'project.godot','/src/App.tsx':'App.tsx','/README.md':'README.md',
 })});
 await fs.writeFile(path.join(dist,'playtest','jsx-template.json'),JSON.stringify(exportProject(jsxProject)));
 const mount=await readProjectFiles('playtest-template-jsx',{'/src/mount.ts':'mount.ts'});
 async function level(name,directory,script,extra={}){
  const files=await readProjectFiles('playtest-template'+directory,{
   '/project.godot':'project.godot','/main.tscn':'main.tscn','/README.md':'README.md',
   '/src/start.ts':'start.ts','/src/App.tsx':'App.tsx',['/src/'+script+'.ts']:script+'.ts',...extra,
  });
  const project=newEngineReactProject(runtimeProfile,{...gameFiles,...mount,...files});
  await fs.writeFile(path.join(dist,'playtest',name+'.json'),JSON.stringify(exportProject(project)));
 }
 const scene={'/src/scene.ts':'../../../scripts/jsb.react/src/internal/scene.ts'};
 await level('template','','Player',scene);
 await level('store-template','-store','Player',scene);
 await level('platform-template','-platform','MovingPlatform',scene);
 await level('pointer-template','-pointer','SavePointer');
 await level('scroll-template','-scroll','ScrollDemo');
 await level('rigid-body-template','-rigid-body','RigidPair',scene);
 await level('joint-template','-joints','JointRig',{'/src/PhysicsCheckpoint2D.ts':'PhysicsCheckpoint2D.ts'});
 if(runtimeProfile==='full-engine-v1'&&options.executionModel!=='proxy-pthread')
  await level('jolt-template','-jolt','JoltRig');
 else await fs.rm(path.join(dist,'playtest','jolt-template.json'),{force:true});
 for(const suffix of ['', '.gz', '.br'])
  await fs.rm(path.join(dist,'playtest','native-template.json'+suffix),{force:true});
 await buildPlaytestApprovals(dist,options.engineTarget);
 const sqlite=path.dirname(createRequire(path.join(app,'package.json')).resolve('@sqlite.org/sqlite-wasm'));
 await fs.copyFile(path.join(sqlite,'sqlite3.wasm'),path.join(dist,'playtest-sqlite.wasm'));
 await build({...common,format:'esm',entryPoints:[path.join(app,'src/playtest-archive.worker.ts')],outfile:path.join(dist,'playtest-archive.worker.js')});
 await build({...common,entryPoints:[path.join(app,'runtime.worker.ts')],outfile:path.join(dist,'runtime.worker.js')});
 await build({...common,entryPoints:[path.resolve(app,'../../packages/engine/src/browser/dedicated/worker-audio-worklet.ts')],outfile:path.join(dist,'runtime.audio.worklet.js')});
 await build({...common,entryPoints:{'compiler.worker':path.join(app,'src/compiler.worker.ts'),'monaco-editor-worker':path.join(app,'src/monaco-editor-worker.ts')},outdir:dist});
}
