import test from 'node:test';
import assert from 'node:assert/strict';
import {ENGINE_PROFILES,getEngineProfile,engineBuildArgs,validateEngineProfile,engineExecution,validateEngineExecution} from '../../../scripts/release/engine-profiles.mjs';

test('official profiles reject unknown identities and keep native 2D distinct from legacy',()=>{
 assert.throws(()=>getEngineProfile('game-2d-v1'),/E_ENGINE_PROFILE/);
 assert.throws(()=>getEngineProfile('__proto__'),/E_ENGINE_PROFILE/);
 const two=getEngineProfile('engine-2d-v1');
 assert.equal(two.runtimeFamily,'native');assert.equal(two.audio,true);
 assert.deepEqual(two.demoIds,['shader','lights','match3','dungeon']);
 assert.equal(getEngineProfile().id,'full-engine-v1');
});
test('local and CI args use explicit size optimization, target and optional LTO',()=>{
 const args=engineBuildArgs({profile:'engine-2d-v1',target:'template_release',lto:'thin',jobs:3});
 for(const flag of ['disable_3d=yes','disable_physics_3d=yes','disable_navigation_3d=yes','disable_xr=yes','modules_enabled_by_default=yes','target=template_release','lto=thin','linkflags=-Wl,--thinlto-jobs=3','optimize=size','-j3'])assert.ok(args.includes(flag),flag);
 assert.equal(engineBuildArgs({lto:'none',jobs:4}).some(flag=>flag.startsWith('linkflags=')),false);
 assert.ok(engineBuildArgs({profile:'engine-2d-v1',moduleMode:'explicit'}).includes('module_basis_universal_enabled=yes'));
 assert.throws(()=>engineBuildArgs({target:'editor'}),/E_BROWSER_TARGET/);
 assert.throws(()=>engineBuildArgs({jobs:0}),/E_BROWSER_JOBS/);
});
test('actual modules, features and classes must prove the requested profile',()=>{
 const two=ENGINE_PROFILES['engine-2d-v1'];
 const evidence={modules:[...two.modules],features:{...two.features},classes:[...two.requiredClasses,'Vector3','Transform3D']};
 assert.equal(validateEngineProfile(two.id,evidence),two);
 assert.throws(()=>validateEngineProfile(two.id,{...evidence,modules:evidence.modules.filter(name=>name!=='regex')}),/E_ENGINE_MODULES/);
 assert.throws(()=>validateEngineProfile(two.id,{...evidence,modules:[...evidence.modules,'gltf']}),/E_ENGINE_MODULES/);
 assert.throws(()=>validateEngineProfile(two.id,{...evidence,modules:[...evidence.modules,'untracked_module']}),/E_ENGINE_MODULES/);
 assert.doesNotThrow(()=>validateEngineProfile(two.id,{...evidence,modules:[...evidence.modules,'objectdb_profiler']}));
 assert.throws(()=>validateEngineProfile(two.id,{...evidence,classes:[...evidence.classes,'Node3D']}),/E_ENGINE_CLASSES/);
 assert.throws(()=>validateEngineProfile(two.id,{...evidence,features:{...evidence.features,disable_3d:false}}),/E_ENGINE_FEATURES/);
});

test('general 2D builds remove unsupported Web networking and snapshot tools without removing gameplay capabilities',()=>{
 const two=getEngineProfile('engine-2d-v1'),full=getEngineProfile('full-engine-v1');
 for(const name of ['gdscript','text_server_fb','freetype','msdfgen','godot_physics_2d','navigation_2d','ogg','vorbis','mp3','interactive_music','noise','websocket','webrtc','multiplayer','mbedtls','webp','basis_universal','regex'])assert.ok(two.requiredModules.includes(name),name);
 for(const name of ['disable_advanced_gui','disable_physics_2d','disable_navigation_2d'])assert.equal(two.features[name],false,name);
 for(const moduleMode of ['baseline','explicit']){
  const args=engineBuildArgs({profile:two.id,moduleMode});
  for(const name of ['enet','upnp','objectdb_profiler','text_server_adv']){
   assert.ok(args.includes(`module_${name}_enabled=no`),name);
   assert.equal(args.includes(`module_${name}_enabled=yes`),false,name);
   assert.equal(two.modules.includes(name),false,name);
   // Existing archived releases remain consumable; fresh builds must prove
   // these modules are absent from the generated enabled-module header.
   assert.doesNotThrow(()=>validateEngineProfile(two.id,{modules:[...two.modules,name]}));
   assert.throws(()=>validateEngineProfile(two.id,{modules:[...two.modules,name],forBuild:true}),/E_ENGINE_MODULES/);
  }
 }
 assert.doesNotThrow(()=>validateEngineProfile(two.id,{modules:[...two.modules],forBuild:true}));
 assert.equal(full.modules.includes('enet'),true);assert.equal(full.modules.includes('upnp'),true);
 assert.deepEqual(full.disabledModules,[]);
 assert.ok(full.requiredModules.includes('text_server_adv'));
 assert.equal(engineBuildArgs().some(arg=>/^module_(enet|upnp|objectdb_profiler)_enabled=no$/.test(arg)),false);
});

test('worker execution preserves the full capability profile and requires resolved upstream proxy support',()=>{
 const window=engineBuildArgs(),worker=engineBuildArgs({executionModel:'proxy-pthread'});
 for(const flag of ['threads=yes','proxy_to_pthread=yes','dlink_enabled=no','disable_3d=no','disable_physics_3d=no','disable_navigation_3d=no','disable_xr=no'])assert.ok(worker.includes(flag),flag);
 assert.ok(window.includes('threads=no'));assert.equal(window.some(arg=>arg.startsWith('proxy_to_pthread=')),false);
 assert.deepEqual(worker.filter(arg=>!arg.startsWith('threads=')&&!arg.startsWith('proxy_to_pthread=')),window.filter(arg=>!arg.startsWith('threads=')&&!arg.startsWith('proxy_to_pthread=')));
 assert.equal(engineExecution('proxy-pthread').requiresCrossOriginIsolation,true);
 assert.doesNotThrow(()=>validateEngineExecution('proxy-pthread',{resolvedBuildOptions:{threads:true,proxy_to_pthread:true,dlink_enabled:false}}));
 assert.throws(()=>validateEngineExecution('proxy-pthread',{resolvedBuildOptions:{threads:true,proxy_to_pthread:false,dlink_enabled:false}}),/Resolved proxy_to_pthread/);
 assert.throws(()=>validateEngineExecution('proxy-pthread',{resolvedBuildOptions:{threads:false,proxy_to_pthread:false,dlink_enabled:false}}),/Resolved threads/);
 assert.throws(()=>engineBuildArgs({executionModel:'dedicated-worker'}),/E_BROWSER_EXECUTION/);
});

test('Godot 4.8 profiles require tilemap and visual_shader with RegEx in core',()=>{
 for(const profile of Object.values(ENGINE_PROFILES)){
  const godotVersion='4.8.stable.custom_build';
  const modules=[...profile.modules.filter(name=>name!=='regex'),'tilemap','visual_shader'];
  assert.equal(validateEngineProfile(profile.id,{godotVersion,modules,forBuild:true}),profile);
  for(const name of ['tilemap','visual_shader']){
   assert.throws(()=>validateEngineProfile(profile.id,{godotVersion,modules:modules.filter(m=>m!==name)}),/E_ENGINE_MODULES/);
  }
  assert.throws(()=>validateEngineProfile(profile.id,{godotVersion:'4.6.1.stable',modules}),/E_ENGINE_MODULES/);
  assert.throws(()=>validateEngineProfile(profile.id,{godotVersion,modules:profile.modules}),/E_ENGINE_MODULES/);
  const args=engineBuildArgs({godotVersion,profile:profile.id,moduleMode:'explicit'});
  assert.ok(args.includes('module_tilemap_enabled=yes'));
  assert.ok(args.includes('module_visual_shader_enabled=yes'));
  assert.ok(!args.includes('module_regex_enabled=yes'));
 }
});
