import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import * as game from '@godot-js/engine/playtest/game';
import * as rigid from '@godot-js/engine/playtest/rigid-body';
import * as scroll from '@godot-js/engine/playtest/scroll';

// Exercise the shipped template callbacks. Browser tests cover the real Godot solver and draw fences.
class Node {
  queue_redraw() {}
}
class Vector {
  constructor(x,y,z) { this.x = Math.fround(x); this.y = Math.fround(y); this.z = z; }
}
const godot = {
  Node2D:Node, Node3D:Node, Control:Node, CharacterBody2D:Node, Label:Node,
  Vector2:Vector, Vector3:Vector, Basis:Node, Transform3D:Node,
  PhysicsServer2D:{BodyState:{},BodyMode:{}}, PhysicsServer3D:{BodyState:{},has_method:()=>false},
  PhysicsTestMotionParameters2D:Node, PhysicsTestMotionResult2D:Node, PhysicsShapeQueryParameters2D:Node,
};
function template(name) {
  const source = readFileSync(new URL('../playtest-template-' + name + '.ts',import.meta.url),'utf8');
  const {outputText} = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
  const exports = {};
  const modules = {godot,'./Playtest':game,'./rigid-body':rigid,'./scroll':scroll,
    './PhysicsCheckpoint2D':{supportsPhysicsCheckpoint2D:()=>false}};
  new Function('exports','require',outputText)(exports,key=>modules[key]);
  const instance = new exports.default();
  const {contract,restore,store} = instance.playtest.game;
  assert.equal(contract.checkpointInPlace === true,name === 'pointer/SavePointer');
  return {instance,restore,initial:store.value};
}

test('MovingPlatform checks both rider and platform, including cached floor velocity at a reversal',()=>{
  const {instance,restore,initial} = template('platform/MovingPlatform');
  const state = {...initial,platform:{...initial.platform,vx:-120},
    rider:{...initial.rider,contact:{path:'Platform',nx:0,ny:-1,vx:120,vy:0}}};
  restore.present(state,structuredClone(state));
  assert.equal(instance.shown,state);
  const wrong = structuredClone(state);
  wrong.rider.contact.vx = -120;
  assert.throws(()=>restore.present(state,wrong));
  assert.throws(()=>restore.present(state));
});

test('Store Jump checks native float precision, floor contact and reward visibility',()=>{
  const {instance,restore,initial} = template('store/Player');
  instance.body = {};
  const state = {...initial,player:{...initial.player,x:0.1}};
  const native = {player:{x:Math.fround(0.1),y:state.player.y},body:{...state.body,floorNormal:null},rewardExists:false};
  restore.present(state,native);
  assert.equal(instance.position.x,native.player.x);
  assert.throws(()=>restore.present(state,{...native,rewardExists:true}));
  assert.throws(()=>restore.present(state,{...native,body:{...native.body,grounded:true}}));
  assert.throws(()=>restore.present(state,{...native,body:{...native.body,floorNormal:{x:0,y:-1}}}));
});

test('Scroll accepts only the active pane and rejects clamped positions',()=>{
  const {instance,restore} = template('scroll/ScrollDemo');
  const state = {active:'second',revision:1,first:{x:0,y:8},second:{x:0,y:98}};
  instance.label = {};
  instance.scroll = {present:()=>{}};
  instance.readOffset = ()=>state.second;
  restore.present(state,{offset:state.second});
  assert.equal(instance.label.text,'Pane B');
  assert.throws(()=>restore.present(state,{offset:state.first}));
  instance.readOffset = ()=>({...state.second,y:90});
  assert.throws(()=>restore.present(state,{offset:state.second}));
});

const pose = x=>({x,y:180,vx:5,vy:0,angle:0,spin:0,frozen:false});
test('RigidPair draws an unbound body from native but requires a margin beyond contact for restore',()=>{
  const {instance,restore} = template('rigid-body/RigidPair');
  const state = {phase:'moving',trackRight:false,left:pose(210),right:pose(256)};
  const pair = x=>({left:pose(210),right:pose(x)});
  instance.left = {}; instance.right = {}; instance.place = ()=>{};
  for (const x of [290,300,290]) {
    restore.present(state,pair(x));
    assert.equal(instance.shown.right.x,x);
  }
  assert.throws(()=>restore.present({...state,trackRight:true},pair(290)));
  assert.throws(()=>restore.present(state,{...pair(290),left:pose(211)}));
  assert.equal(restore.rebuild(state,pair(250)),false);
  assert.notEqual(restore.rebuild(state,pair(250.01)),false);
  const tracked = { ...state, left:{...state.left,sleeping:false}, right:{...state.right,sleeping:false} };
  const asleep = { left:tracked.left, right:{ ...pair(300).right,sleeping:true } };
  assert(restore.validate(tracked));
  assert(!restore.validate({...tracked,left:state.left}));
  assert.equal(restore.rebuild(tracked,pair(300)),false);
  assert.equal(restore.rebuild(tracked,{...asleep,right:{...asleep.right,sleeping:1}}),false);
  assert.notEqual(restore.rebuild(tracked,asleep),false);
  restore.present(tracked,asleep);
  assert.equal(instance.shown.right.sleeping,true);
});

test('Moving JointRig and Jolt require phase-consistent observed poses and a real solver to restore',()=>{
  for (const [name,poseFor,pin] of [
    ['joints/JointRig',pose,{x:320,y:180}],
    ['jolt/JoltRig',x=>({x,y:1.3,z:0,basis:[1,0,0,0,1,0,0,0,1],spin:0,frozen:false}),{x:-1,y:1.3}],
  ]) {
    const {instance,restore} = template(name);
    instance.views = [{},{},{}];
    instance.get_world_3d = ()=>({space:{}});
    const state = {phase:'moving'};
    const native = {left:poseFor(1),right:poseFor(2),block:poseFor(3),pin};
    restore.present(state,native);
    assert.throws(()=>restore.present(state,{...native,pin:null}));
    assert.throws(()=>restore.present(state,{...native,block:{...native.block,frozen:true}}));
    assert.equal(restore.rebuild(state,native),false);
  }
});

test('SavePointer validates the saved counter, normalized coordinates and matching marker before presenting',()=>{
  const {instance,restore} = template('pointer/SavePointer');
  instance.label = {};
  const state = {count:3,x:0,y:1};
  const native = {marker:{x:0,y:1}};
  assert(restore.validate(state));
  for (const patch of [{count:-1},{count:0.1},{count:Infinity},{x:-0.1},{y:1.01}])
    assert.equal(restore.validate({...state,...patch}),false);
  restore.present(state,native);
  assert.equal(instance.shown,state);
  assert.equal(restore.rebuild(state,native),true);
  assert.equal(restore.rebuild(state,{marker:{x:1,y:0}}),false);
  assert.throws(()=>restore.present(state,{marker:{x:1,y:0}}));
});
