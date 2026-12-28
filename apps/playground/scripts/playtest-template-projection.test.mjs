import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import React from 'react';
import { parseSceneText } from '@godot-js/project-tools/scene-text';
import { Text } from '@godot-js/react/game';
import fixture from '../../../scripts/jsb.react/tests/engine-native-fixture.cjs';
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
function load(name, overrides = {}) {
  const path = '../playtest-template' + (name.includes('/') ? '-' : '/') + name + '.ts';
  const source = readFileSync(new URL(path,import.meta.url),'utf8');
  const {outputText} = ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}});
  const exports = {};
  const modules = {godot,
    './PhysicsCheckpoint2D':{supportsPhysicsCheckpoint2D:()=>false}, ...overrides};
  new Function('exports','require',outputText)(exports,key=>modules[key]);
  return exports;
}
test('MovingPlatform checks both rider and platform, including cached floor velocity at a reversal',()=>{
  const {default:Level,initial,checkPose,validState} = load('platform/MovingPlatform');
  const instance = new Level();
  assert.equal(instance._physics_process,undefined);
  assert.equal(instance.playtest,undefined);
  assert(validState(initial));
  const state = {...initial,platform:{...initial.platform,vx:-120},
    rider:{...initial.rider,contact:{path:'Platform',nx:0,ny:-1,vx:120,vy:0}}};
  checkPose(state,structuredClone(state));
  instance.showPose(state);
  assert.equal(instance.shown,state);
  const wrong = structuredClone(state);
  wrong.rider.contact.vx = -120;
  assert.throws(()=>checkPose(state,wrong));
  assert.throws(()=>checkPose(state));
  assert.throws(()=>checkPose(state,{...state,extra:1}));
  assert.throws(()=>checkPose(state,{...state,platform:{...state.platform,vx:120}}));
  assert.throws(()=>checkPose(state,{...state,rider:{...state.rider,contact:null}}));
  wrong.rider.contact.path = 'AnotherPlatform';
  assert(!validState(wrong));
});

test('Store Jump projects body positions and checks native float precision and floor contact',()=>{
  const {default:Player,newRound,validState} = load('store/Player');
  const instance = new Player(), initial = newRound();
  assert(validState(initial));
  assert(!validState({...initial,score:-1}));
  assert.equal(instance.playtest,undefined);
  assert.equal(instance._physics_process,undefined);
  instance.body = {};
  const state = {...initial,score:6,player:{...initial.player,x:0.1}};
  const native = {player:{x:Math.fround(0.1),y:state.player.y},body:{...state.body,floorNormal:null}};
  instance.presentFrame(state,native);
  assert.equal(instance.position.x,native.player.x);
  assert.equal(instance.body.position.y,state.body.y);
  assert.throws(()=>instance.presentFrame(state,{...native,body:{...native.body,grounded:true}}));
  assert.throws(()=>instance.presentFrame(state,{...native,body:{...native.body,floorNormal:{x:0,y:-1}}}));
});

class Line2D {
  constructor(y) { this.position = { y }; }
}

for (const [directory, height] of [['playtest-template', 160], ['playtest-template-store', 184]]) {
  test(`${directory} places Player and a horizontal Goal in the same coordinate space`, () => {
    const scene = readFileSync(new URL(`../${directory}/main.tscn`, import.meta.url), 'utf8');
    const children = parseSceneText(scene, { worldValues: true })
      .filter(section => section.name === 'node' && section.attributes.parent === '.');
    const goal = children.find(node => node.attributes.name === 'Goal');
    assert.equal(children.find(node => node.attributes.name === 'Player')?.attributes.type, 'CharacterBody2D');
    assert.equal(goal?.attributes.type, 'Line2D');
    assert.deepEqual(goal.properties.position, { x: 0, y: height });
    assert.deepEqual(goal.properties.points, [{ x: 24, y: 0 }, { x: 616, y: 0 }]);
  });
}

test('Store Jump reads the height of a static horizontal Goal and releases an invalid level', async () => {
  const player = {
    drop(body, delta) { assert.equal(this, player); return { y: body.y + delta }; },
    movePlayer(pose) { assert.equal(this, player); return pose; },
  };
  for (const node of [null, { position: { y: 184 } }, new Line2D(NaN), new Line2D(160)]) {
    const mount = { add_child() {}, remove_child(child) { assert.equal(child, level); } };
    let freed = 0;
    const level = {
      get_node: path => ({ Player: player, Goal: node })[path],
      get_parent: () => mount,
      queue_free() { freed++; },
    };
    const api = { Line2D, NodePath: String, ResourceLoader: { load: () => ({ instantiate: () => level }) } };
    const { start } = load('store/start', {
      godot: api, './mount': load('jsx/mount', { godot: api }), './Player': load('store/Player'),
      './App': { createGame(actual, height, drop, checkpointEntries) {
        assert.equal(actual, player);
        assert.equal(height, 160);
        assert.equal(actual.movePlayer(3), 3);
        assert.throws(checkpointEntries, /require tick/);
        assert.throws(() => drop({}, 0), /requires tick/);
        return async ({ scene }) => {
          assert.equal(scene.motion.key, 'body');
          assert.equal(scene.contact.name, 'checkpoint-entered');
          assert.equal(scene.contact.inside({ zoneInside: true }), true);
          scene.contact.count = 2;
          scene.motion.run = (previous, sample) => sample();
          assert.equal(checkpointEntries(), 2);
          assert.deepEqual(drop({ y: 2 }, 1), { y: 3 });
          return async () => {};
        };
      } },
    });
    if (node?.position.y === 160) {
      const close = await start({ mount });
      assert.equal(freed, 0);
      await close();
    } else await assert.rejects(start({ mount }), /Goal.*Line2D.*position.y/);
    assert.equal(freed, 1);
  }
});

test('native jump releases invalid levels and passes the next Goal height to the game', async () => {
  let goal, mounted, releases = 0;
  const mount = {
    add_child(level) { mounted = level; releases = 0; },
    remove_child(level) { assert.equal(mounted, level); mounted = null; },
  };
  const player = {};
  const instantiate = () => ({
    get_node: path => String(path) === 'Player' ? player : null,
    get_node_or_null(path) {
      assert(path instanceof api.NodePath);
      assert.equal(String(path), 'Goal');
      return goal;
    },
    get_parent: () => mount,
    queue_free() { releases++; },
  });
  const api = { Line2D, NodePath: String, ResourceLoader: { load: () => ({ instantiate }) } };
  const { start } = load('start', {
    godot: api, './mount': load('jsx/mount', { godot: api }),
    './App': { createGame(actual, height) {
      assert.equal(actual, player);
      assert.equal(height, goal.position.y);
      return async () => async () => {};
    } },
  });
  for (const invalid of [null, { position: { y: 160 } }, new Line2D(NaN)]) {
    goal = invalid;
    await assert.rejects(start({ mount }), /Goal.*Line2D.*position.y/);
    assert.equal(mounted, null);
    assert.equal(releases, 1);
  }
  for (const height of [160, 184]) {
    goal = new Line2D(height);
    const close = await start({ mount });
    assert(mounted);
    await close();
    assert.equal(mounted, null);
    assert.equal(releases, 1);
  }
});

const nativeJump = '../playtest-template/App.tsx';
test('native jump requires strict crossing and keeps the target reached after landing', () => {
  const createGame = jumpGame(nativeJump);
  const player = { position: {}, is_on_floor: () => true, movePlayer() {} };
  for (const height of [160, 184]) {
    const game = createGame(player, height, () => 0);
    const state = structuredClone(game.bindStore);
    for (const [offset, expected] of [[1, false], [0, false], [-1, true], [1, true]]) {
      player.position.y = height + offset;
      game.tick({
        input: { edges: [], held: () => false }, read: () => state, delta: 1 / 60,
        timerDue: () => false, commitChange: (_, edit) => edit(state),
      });
      assert.equal(game.assertions.reachedTarget.test(state), expected);
    }
  }
});

const jumpApps = [['../playtest-template-store/App.tsx', 300], ['../../../examples/store-jump/game/src/App.tsx', 360]];
function jumpGame(path, withW = false) {
  const { newRound } = load('store/Player');
  let source = readFileSync(new URL(path, import.meta.url), 'utf8');
  if (withW) {
    const edited = source.replace("jump: ['Space',", "jump: ['KeyW', 'Space',");
    assert.notEqual(edited, source);
    source = edited;
  }
  const { outputText } = ts.transpileModule(source, { fileName: 'App.tsx', compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React,
  } });
  const exports = {};
  const modules = { react: React, './Player': { newRound }, '@godot-js/react/game': {
    Text,
    createGameStore: initial => ({ bindStore: initial, useStore: select => select(initial) }),
    renderGame: (render, options) => ({ render, ...options }),
  } };
  new Function('exports', 'require', outputText)(exports, key => modules[key]);
  return exports.createGame;
}

test('jump HUDs use the first jump binding and the supplied goal height', async () => {
  for (const path of [nativeJump, ...jumpApps.map(([path]) => path)]) {
    for (const [withW, height, hint, y] of [[false, 184, 'Space', 155], [true, 160, 'W', 131]]) {
      const { render, actions } = jumpGame(path, withW)({}, height);
      assert.deepEqual(actions.jump, withW ? ['KeyW', 'Space', 'Gamepad0.Button0'] : ['Space', 'Gamepad0.Button0']);
      const f = fixture(), root = f.setup();
      root.render(render());
      const labels = [...f.objects].filter(node => node instanceof f.Label).map(node => node.properties);
      const text = labels.map(label => label.text).join(' ').replace(/\s+/g, ' ');
      assert.match(text, new RegExp(`\\b${hint} · Jump\\b`));
      assert.match(text, /\bJumps 0 · Score 0\b/);
      assert.equal(labels.find(label => label.text === 'Jump target')?.position.y, y);
      root.shutdown();
      await f.flushDeletes();
    }
  }
});

test('both Store Jump games use the supplied goal height for reachedTarget', () => {
  const { newRound } = load('store/Player');
  const player = { movePlayer: pose => ({ ...pose, y: 175, grounded: false }), inZone: () => false };
  for (const [path] of jumpApps) {
    const createGame = jumpGame(path);
    for (const [height, expected] of [[184, true], [160, false]]) {
      const { tick, assertions } = createGame(player, height, undefined, () => 2);
      const draft = newRound();
      tick({
        input: { edges: [], held: () => false }, read: newRound, step: 1, delta: 1 / 60,
        timerDue: () => false, commitChange: (_, edit) => edit(draft),
      });
      assert.equal(draft.entered, 2);
      assert.equal(draft.reachedTarget, expected, `${path} Goal y=${height}`);
      assert.equal(assertions.reachedTarget.test(draft), expected);
    }
  }
});

test('Store Jump counts a complete tap once, cancels opposite inputs and ignores forced releases', () => {
  const {newRound} = load('store/Player');
  for (const [path, speed] of jumpApps) {
    let vx;
    const { tick } = jumpGame(path)({ movePlayer(pose, x) { vx = x; return pose; }, inZone: () => false }, 184, undefined, () => 0);
    function move(edges,held=[]) {
      vx = undefined;
      tick({input:{edges,held:key=>held.includes(key)},read:newRound,delta:1/60,step:1,timerDue:()=>false,
        commitChange:(_,edit)=>edit(newRound())});
      return vx;
    }
    const down = {action:'right',pressed:true}, up = {...down,pressed:false};
    assert.equal(move([down,up]),speed);
    assert.equal(move([]),0);
    assert.equal(move([down],['right']),speed);
    assert.equal(move([],['left','right']),0);
    assert.equal(move([up],['left']),-300);
    for(const cause of ['focus-lost','takeover'])assert.equal(move([down,{...up,cause}]),0);
  }
});

test('solver templates write only tracked poses in a fixed order and keep the full observation', async () => {
  for (const [folder, module, pair] of [
    ['platform', './MovingPlatform', { platform: { x: 1 }, rider: { x: 2 } }],
    ['rigid-body', './RigidPair', { left: { x: 1 }, right: { x: 2 } }],
  ]) {
    let samples = 0;
    // Native observations can expose extra fields and list the bodies in either order.
    const observation = pair.left ? pair : { rider: pair.rider, debug: { x: 3 }, platform: pair.platform };
    const level = { sample() { samples++; return observation; } };
    const { start } = load(folder + '/start', {
      './mount': { mountLevel: (_, run) => run(level) },
      './App': { createGame: () => ({ scene }) => scene },
      [module]: {},
    });
    const scene = await start({});
    assert.deepEqual(Object.keys(scene.afterSolve({ trackRight: true })), Object.keys(pair));
    assert.equal(samples, 1);
    assert.deepEqual(scene.afterSolve({ trackRight: false }), pair.left ? { left: pair.left } : pair);
    assert.equal(samples, 2);
    assert.deepEqual(scene.observe(), observation);
    assert.equal(samples, 3);
  }
});

test('Scroll accepts only the active pane and rejects clamped positions',()=>{
  const {default:Scroll,validState} = load('scroll/ScrollDemo');
  const instance = new Scroll();
  const state = {active:'second',revision:1,first:{x:0,y:8},second:{x:0,y:98}};
  assert(validState(state));
  assert(!validState({...state,revision:-1}));
  instance.readOffset = ()=>state.second;
  instance.check(state,{offset:state.second});
  assert.throws(()=>instance.check(state,{offset:state.first}));
  instance.readOffset = ()=>({...state.second,y:90});
  assert.throws(()=>instance.check(state,{offset:state.second}));
});

const pose = x=>({x,y:180,vx:5,vy:0,angle:0,spin:0,frozen:false});
test('RigidPair draws an unbound body from native but requires a margin beyond contact for restore',()=>{
  const {default:Rigid,validState} = load('rigid-body/RigidPair');
  const instance = new Rigid();
  const body = x=>({...pose(x),sleeping:false});
  const state = {phase:'moving',trackRight:false,left:body(210),right:body(256)};
  const pair = x=>({left:body(210),right:body(x)});
  instance.left = {}; instance.right = {}; instance.place = ()=>{};
  for (const x of [290,300,290]) {
    instance.present(state,pair(x));
    assert.equal(instance.shown.right.x,x);
  }
  assert.throws(()=>instance.present({...state,trackRight:true},pair(290)));
  assert.throws(()=>instance.present(state,{...pair(290),left:body(211)}));
  assert.equal(instance.rebuild(state,pair(250)),false);
  assert.notEqual(instance.rebuild(state,pair(250.01)),false);
  const asleep = { left:state.left, right:{ ...body(300),sleeping:true } };
  assert(validState(state));
  assert(!validState({...state,left:pose(210)}));
  assert.equal(instance.rebuild(state,{...asleep,right:pose(300)}),false);
  assert.equal(instance.rebuild(state,{...asleep,right:{...asleep.right,sleeping:1}}),false);
  assert.equal(instance.rebuild(state,asleep),true);
  instance.present(state,asleep);
  assert.equal(instance.shown.right.sleeping,true);
});

test('Moving JointRig and Jolt require phase-consistent observed poses and a real solver to restore',()=>{
  for (const [name,poseFor,pin] of [
    ['joints/JointRig',pose,{x:320,y:180}],
    ['jolt/JoltRig',x=>({x,y:1.3,z:0,basis:[1,0,0,0,1,0,0,0,1],spin:0,frozen:false}),{x:-1,y:1.3}],
  ]) {
    const instance = new (load(name).default)();
    assert.equal(instance.playtest,undefined);
    assert.equal(instance._physics_process,undefined);
    instance.views = [{},{},{}];
    instance.get_world_3d = ()=>({space:{}});
    const state = {phase:'moving'};
    const native = {left:poseFor(1),right:poseFor(2),block:poseFor(3),pin};
    instance.present(state,native);
    assert.throws(()=>instance.present(state,{...native,pin:null}));
    assert.throws(()=>instance.present(state,{...native,block:{...native.block,frozen:true}}));
    assert.equal(instance.rebuild(state,native),false);
    const frozen = {pin};
    for (const body of ['left','right','block']) frozen[body] = {...native[body],frozen:true};
    const latched = {phase:'latched'};
    instance.present(latched,frozen);
    if (name === 'joints/JointRig') {
      const placed = [];
      instance.place = (_,pose) => placed.push(pose);
      instance.pin = (x,y) => { instance.joint = {x,y}; };
      assert.equal(instance.rebuild(latched,frozen),true);
      assert.deepEqual(placed,[frozen.left,frozen.right]);
      assert.deepEqual(instance.joint,pin);
      instance.settled();
      assert.equal(instance.shown,undefined);
    } else {
      assert.equal(instance.rebuild(latched,frozen),false);
      assert.throws(()=>instance.present(latched,{...frozen,pin:{...pin,x:2}}));
      assert.throws(()=>instance.present(latched,{...frozen,left:{...frozen.left,basis:[1]}}));
    }
  }
});

test('both joint games process ordered edges once and inspect the solved right body',()=>{
  for (const [name,push,initialY] of [['joints',-175,180],['jolt',-3.5,1.3]]) {
    const source = readFileSync(new URL('../playtest-template-'+name+'/App.tsx',import.meta.url),'utf8');
    const {outputText} = ts.transpileModule(source,{fileName:'App.tsx',compilerOptions:{
      module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React,
    }});
    let state;
    const exports = {};
    const sdk = { createGameStore:initial=>{state=initial;return {};},renderGame:(_,options)=>options };
    new Function('exports','require',outputText)(exports,key=>key==='@godot-js/react/game'?sdk:undefined);
    const calls = [];
    const {tick,assertions} = exports.createGame({latch:()=>calls.push('latch'),push:y=>calls.push(y)});
    const run = (...keys)=>tick({
      input:{edges:keys.map(action=>({action,pressed:true}))},
      read:()=>state,commitChange:(_,edit)=>edit(state),
    });
    run('push');
    assert.equal(state.phase,'ready');
    run('latch','push','push');
    assert.equal(state.phase,'moving');
    assert.deepEqual(calls,name==='joints'?['latch',push]:[push]);
    assert.equal(assertions.connected.test(state,{pin:null}),false);
    assert.equal(assertions.connected.test(state,{pin:{}}),true);
    assert.equal(assertions.driven.test(state,{right:{y:initialY}}),false);
    assert.equal(assertions.driven.test(state,{right:{y:initialY+8}}),true);
  }
});

test('SavePointer validates the saved counter, normalized coordinates and matching marker before presenting',()=>{
  const level = load('pointer/SavePointer'), instance = new level.default();
  assert.equal(instance._physics_process,undefined);
  assert.equal(instance.playtest,undefined);
  const modules = {
    './SavePointer':level, './mount':{mountLevel:(_,run)=>run(instance)},
    '@godot-js/react/game':{createGameStore:initialize=>({bindStore:initialize}),renderGame:(_,options)=>({scene})=>({scene,options})},
  };
  for (const name of ['App.tsx','start.ts']) {
    const source = readFileSync(new URL('../playtest-template-pointer/'+name,import.meta.url),'utf8');
    const {outputText} = ts.transpileModule(source,{fileName:name,compilerOptions:{
      module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React,
    }});
    const exports = modules['./'+name.split('.')[0]] = {};
    new Function('exports','require',outputText)(exports,key=>modules[key]);
  }
  const {scene:restore,options} = modules['./start'].start({});
  assert.equal(restore.takeover,'in-place');
  assert.equal(options.pointers,true);
  assert.deepEqual(options.storage,{slot:0});
  const state = {count:3,x:0,y:1};
  const native = {marker:{x:0,y:1}};
  assert(restore.validate(state));
  for (const patch of [{count:-1},{count:0.1},{count:Infinity},{x:-0.1},{y:1.01}])
    assert.equal(restore.validate({...state,...patch}),false);
  restore.present(state,native);
  assert.deepEqual(restore.observe(),native);
  assert.equal(restore.rebuild(state,native),true);
  assert.equal(restore.rebuild(state,{marker:{x:1,y:0}}),false);
  assert.throws(()=>restore.present(state,{marker:{x:1,y:0}}));
  assert.throws(()=>restore.present(state));

  // Loading a save sets the displayed count before any pointer input.
  let slot = 8;
  const loaded = options.bindStore({slot});
  assert.deepEqual(loaded,{count:8,x:0.5,y:0.5});
  const writes = [];
  options.tick({
    pointerEvents:()=>[
      {phase:'move',x:0.2,y:0.8}, {phase:'up',x:0.5,y:0.2},
      {phase:'up',x:0.25,y:0.8}, {phase:'cancel',x:0,y:1},
    ],
    read:()=>loaded, readStorage:key=>{assert.equal(key,'slot');return slot;},
    writeStorage:(key,value)=>{assert.equal(key,'slot');writes.push(slot=value);},
    commitChange:(_,edit)=>edit(loaded),
  });
  assert.deepEqual(writes,[9,11]);
  assert.deepEqual(loaded,{count:11,x:0.25,y:0.8});
  assert.equal(options.assertions.saved.test(loaded),true);
});
