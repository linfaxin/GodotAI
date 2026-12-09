#!/usr/bin/env node
/** Apply the repository's complete native integration before a normal SCons build. */
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {patchNativeObserverFile,nativeObserverBuildProof,NATIVE_OBSERVER_PATHS} from '../release/patch-native-observer.mjs';
import {patchNativeLifecycleFile,nativeLifecycleBuildProof,NATIVE_LIFECYCLE_PATHS} from '../release/patch-native-lifecycle.mjs';
import {patchArtifactSetMount,artifactSetMountBuildProof} from '../release/patch-artifact-set-mount.mjs';
import {MANAGED_SHUTDOWN_PATHS,patchManagedShutdownQueue,managedShutdownBuildProof} from '../release/patch-managed-shutdown-queue.mjs';
import {RUNTIME_PROPERTIES_QUIT_PATHS,patchRuntimePropertiesQuitFile} from '../release/patch-runtime-properties-quit.mjs';
import {PLAYTEST_PHYSICS_2D_PATCH,PLAYTEST_PHYSICS_2D_PATHS,patchPlaytestPhysics2D} from '../release/patch-playtest-physics-2d.mjs';
import {PLAYTEST_JOLT_PATCH,PLAYTEST_JOLT_PATHS,patchPlaytestJolt} from '../release/patch-playtest-jolt.mjs';
import {PLAYTEST_NATIVE_WEB_MATH_PATCH,PLAYTEST_NATIVE_WEB_MATH_PATHS,PLAYTEST_NATIVE_WEB_MATH_INPUTS,patchPlaytestNativeWebMath} from '../release/patch-playtest-native-web-math.mjs';

const repository=fileURLToPath(new URL('../../',import.meta.url));
const sha=value=>createHash('sha256').update(value).digest('hex');
export async function prepareNativeEngine(root,{out,playtest=false,playtestWebMath=false}={}){
 root=resolve(root);
 const experimentalPhysics=playtest||playtestWebMath;
 const solverPatches=[
  {id:PLAYTEST_PHYSICS_2D_PATCH,paths:PLAYTEST_PHYSICS_2D_PATHS,patch:patchPlaytestPhysics2D,file:'scripts/release/patch-playtest-physics-2d.mjs'},
  {id:PLAYTEST_JOLT_PATCH,paths:PLAYTEST_JOLT_PATHS,patch:patchPlaytestJolt,file:'scripts/release/patch-playtest-jolt.mjs'},
 ];
 const mathPatch={id:PLAYTEST_NATIVE_WEB_MATH_PATCH,paths:PLAYTEST_NATIVE_WEB_MATH_PATHS,patch:patchPlaytestNativeWebMath,file:'scripts/release/patch-playtest-native-web-math.mjs'};
 const requiredPaths=new Set([...NATIVE_OBSERVER_PATHS,...NATIVE_LIFECYCLE_PATHS,...RUNTIME_PROPERTIES_QUIT_PATHS,
  ...(experimentalPhysics?solverPatches.flatMap(item=>item.paths):[]),...(playtestWebMath?mathPatch.paths:[])]);
 const paths=new Set([...requiredPaths,...solverPatches.flatMap(item=>item.paths),...mathPatch.paths]);
 const sources=await Promise.all([...paths].map(async path=>{
  try{return [path,await readFile(resolve(root,path),'utf8')];}
  catch(error){if(requiredPaths.has(path)||error.code!=='ENOENT')throw error;}
 }));
 const original=new Map(sources.filter(Boolean));
 const current=new Map(original),patches=[];
 const apply=async(path,patcher,implementationPath)=>{
  const before=current.get(path),result=patcher(path,before);
  current.set(path,result.code);
  patches.push({path,patchId:result.patchId,beforeSha256:sha(before),afterSha256:sha(result.code),changed:result.changed,
   implementation:{path:implementationPath,sha256:sha(await readFile(resolve(repository,implementationPath)))}});
 };
 for(const path of NATIVE_OBSERVER_PATHS)await apply(path,patchNativeObserverFile,'scripts/release/patch-native-observer.mjs');
 for(const path of NATIVE_LIFECYCLE_PATHS)await apply(path,patchNativeLifecycleFile,'scripts/release/patch-native-lifecycle.mjs');
 await apply('main/main.cpp',(_path,value)=>patchArtifactSetMount(value),'scripts/release/patch-artifact-set-mount.mjs');
 for(const path of MANAGED_SHUTDOWN_PATHS)await apply(path,patchManagedShutdownQueue,'scripts/release/patch-managed-shutdown-queue.mjs');
 for(const path of RUNTIME_PROPERTIES_QUIT_PATHS)await apply(path,patchRuntimePropertiesQuitFile,'scripts/release/patch-runtime-properties-quit.mjs');
 for(const patch of [...solverPatches,mathPatch])for(const path of patch.paths){
  const before=current.get(path);
  if(before===undefined)continue;
  const enabled=patch===mathPatch?playtestWebMath:experimentalPhysics;
  const code=patch.patch(path,before,enabled);
  if(enabled||code!==before)await apply(path,()=>({code,changed:code!==before,patchId:patch.id+(enabled?'':'-removal')}),patch.file);
 }
 const playtestWebMathPatch=playtestWebMath?{
  patchId:PLAYTEST_NATIVE_WEB_MATH_PATCH,
  inputs:Object.fromEntries(await Promise.all(PLAYTEST_NATIVE_WEB_MATH_INPUTS.map(async path=>[path,sha(await readFile(resolve(repository,path)))]))),
  files:Object.fromEntries(PLAYTEST_NATIVE_WEB_MATH_PATHS.map(path=>[path,sha(current.get(path))])),
 }:undefined;
 // Validate every input before mutating any source file. A concurrently edited
 // tree is never overwritten by a stale preparation pass.
 for(const path of original.keys())if(await readFile(resolve(root,path),'utf8')!==original.get(path))throw Error('E_NATIVE_SOURCE_CHANGED: '+path);
 for(const path of original.keys())if(current.get(path)!==original.get(path))await writeFile(resolve(root,path),current.get(path));
 const playtestPhysicsPatch=experimentalPhysics?Object.fromEntries(solverPatches.map(({id,paths})=>[id,
  Object.fromEntries(paths.map(path=>{
   const {afterSha256,implementation}=patches.findLast(item=>item.path===path);
   return [path,{sha256:afterSha256,implementation}];
  }))])):undefined;
 const report={schemaVersion:1,kind:'godotjs-native-integration',patches,...nativeObserverBuildProof(patches),...nativeLifecycleBuildProof(patches),...artifactSetMountBuildProof(patches),...managedShutdownBuildProof(patches),...(playtestPhysicsPatch&&{playtestPhysicsPatch}),...(playtestWebMathPatch&&{playtestWebMathPatch})};
 if(out){await mkdir(dirname(resolve(out)),{recursive:true});await writeFile(resolve(out),JSON.stringify(report,null,2)+'\n');}
 return report;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2),option=name=>{const at=args.indexOf(name);return at<0?undefined:args[at+1];};
 const root=option('--godot-source');if(!root)throw Error('Usage: node scripts/test/prepare-native-engine.mjs --godot-source DIR [--out REPORT] [--playtest] [--playtest-web-math]');
 const result=await prepareNativeEngine(root,{out:option('--out'),playtest:args.includes('--playtest'),playtestWebMath:args.includes('--playtest-web-math')});
 console.log(JSON.stringify({status:'prepared',observerAbi:result.observerAbi,nativeLifecycleAbi:result.nativeLifecycleAbi,artifactSetAbi:result.artifactSetAbi,files:[...new Set(result.patches.map(item=>item.path))]}));
}
