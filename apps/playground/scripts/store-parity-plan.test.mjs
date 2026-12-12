import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import test from 'node:test';
import {assessViewBenchmark} from './playtest-view-budget.mjs';
import {requireFullResults,storeBrowserPlan,validateStorePayloads,validateStoreTarget} from '../../../scripts/test/store-parity-plan.mjs';

function site(lane, patches = []) {
  const full = lane === 'full' || lane === 'packed';
  const abi = full ? {gameProbe:1,inputScript:1} : lane === '2d-playtest' ? {playtest:1} : {};
  const manifest = {runtimeProfile:full?'full-engine-v1':'engine-2d-v1',engineTarget:full?'template_debug':'template_release',
    runtime:{executionBackend:'worker',defaultPresentationBackend:'direct',abi}};
  const release = {runtimeAbi:{...abi},build:{engineRecipe:{patches:patches.map(patchId=>({patchId}))}}};
  return [manifest,release];
}

const plan = (lane, suite = 'release', patches = []) =>
  storeBrowserPlan(lane,suite,validateStoreTarget(lane,suite,...site(lane,patches)));

test('Store functional checks run on both playable builds, with separate opt-out and installed consumer gates',()=>{
  for (const lane of ['full','2d-playtest']) {
    const cases = new Map(plan(lane).map(c=>[c.name,c]));
    for (const name of ['native','react','pointer','view-native','view-react','checkpoint-seek','history-enabled','history-disabled'])
      assert(cases.has(name),name);
    assert(cases.get('history-disabled').args.includes('--disable-capture-history'));
    assert(!cases.get('history-enabled').args.includes('--disable-capture-history'));
    assert.equal(cases.has('live-store'),lane==='full');
    assert.equal(cases.has('store-history'),lane==='full');
    assert.equal(cases.has('detailed-history'),lane==='full');
    if (lane==='full') assert.equal(cases.get('detailed-history').script,'browser-playtest-detailed-history-test.mjs');
    assert.equal(cases.has('2d-playtest'),lane==='2d-playtest');
    const benchmarks = plan(lane,'performance');
    assert.equal(benchmarks.length,2);
    assert(benchmarks.every(c=>c.args.includes('--benchmark')));
    assert.equal(benchmarks.filter(c=>c.args.includes('--native')).length,1);
  }
  assert.deepEqual(plan('packed'),[]);
  assert.deepEqual(plan('2d').map(c=>c.args),[['--expect-unavailable']]);
});

test('Store validation rejects an incompatible profile, ABI, presentation backend or execution mode',()=>{
  for (const [lane,other] of [['2d','2d-playtest'],['2d-playtest','2d'],['full','2d'],['packed','2d-playtest']])
    assert.throws(()=>validateStoreTarget(lane,'release',...site(other)));
  for (const patch of [{defaultPresentationBackend:'bitmap'},{executionBackend:'window'},{abi:{inputScript:1}},{abi:{gameProbe:1}}]) {
    const [manifest,release] = site('full');
    Object.assign(manifest.runtime,patch);
    assert.throws(()=>validateStoreTarget('full','release',manifest,release));
  }
  for (const lane of ['2d','2d-playtest']) {
    const [manifest,release] = site(lane);
    manifest.runtime.abi.gameProbe = release.runtimeAbi.gameProbe = 1;
    assert.throws(()=>validateStoreTarget(lane,'release',manifest,release));
  }
  const [manifest,release] = site('full');
  delete release.runtimeAbi.gameProbe;
  assert.throws(()=>validateStoreTarget('full','release',manifest,release));
  for (const lane of ['packed','2d']) assert.throws(()=>plan(lane,'physics'));
});

test('Joint replay and solver coverage use distinct executable plans bound to actual patch sets',()=>{
  const solver = 'godotjs-playtest-physics-2d-v1', jolt = 'godotjs-playtest-jolt-v1';
  for (const lane of ['full','2d-playtest']) {
    assert.deepEqual(plan(lane,'physics').at(-1).args,['--without-solver']);
    assert.equal(plan(lane,'physics',[solver]).at(-1).name,'joint-solver');
  }
  assert.throws(()=>plan('2d-playtest','physics',[solver,jolt]));
  assert.throws(()=>plan('full','physics',[jolt]));
  assert.deepEqual(plan('full','physics',[solver,jolt]).at(-1).args,['--jolt']);
  for (const cases of [plan('full'),plan('2d'),plan('2d-playtest'),plan('full','performance'),
    plan('full','physics'),plan('full','physics',[solver,jolt])]) {
    assert.equal(cases.length,new Set(cases.map(c=>c.name)).size);
    for (const c of cases) assert(existsSync(new URL(c.script,import.meta.url)),c.script);
  }
});

test('2D templates remain editable while preview assets are admitted only on explicitly enabled builds',()=>{
  const assets = Object.fromEntries(['native-template','template','pointer-template','store-template',
    'platform-template','rigid-body-template','scroll-template','joint-template'].map(name=>['playtest/'+name+'.json',{bytes:1}]));
  for (const name of ['main.js','playtest-archive.worker.js','playtest-sqlite.wasm']) assets[name] = {bytes:1};
  const profile = 'engine-2d-v1';
  const defaults = {profile,archive:false};
  const playable = {profile,archive:true};
  const preview = {...assets,'preview-playtest.html':{bytes:1},'preview-playtest.js':{bytes:2}};
  assert.equal(validateStorePayloads(defaults,assets,assets).length,8);
  assert.equal(validateStorePayloads(playable,preview,preview).length,8);
  assert.throws(()=>validateStorePayloads(defaults,preview,preview));
  assert.throws(()=>validateStorePayloads(playable,assets,assets));
  assert.throws(()=>validateStorePayloads(defaults,assets,{...assets,'playtest/jolt-template.json':{bytes:1}}));
  assert.throws(()=>validateStorePayloads(defaults,assets,{...assets,'playtest/native-template.json':{bytes:2}}));
});

test('Packed needs complete functional receipts from the same candidate',()=>{
  const release = {siteHash:'one'};
  const full = {status:'passed',lane:'full',suite:'release',release,target:{},plan:plan('full'),
    checks:plan('full').map(({name})=>({name,ok:true,exitCode:0}))};
  assert.doesNotThrow(()=>requireFullResults(full,release));
  assert.throws(()=>requireFullResults(full,{siteHash:'two'}));
  assert.throws(()=>requireFullResults({...full,suite:'physics'},release));
  assert.throws(()=>requireFullResults({...full,plan:full.plan.slice(1)},release));
  assert.throws(()=>requireFullResults({...full,checks:full.checks.slice(1)},release));
  assert.throws(()=>requireFullResults({...full,checks:[...full.checks,...full.checks]},release));
});

test('Warm seeks and both drag cadences have separate budgets and require all samples',()=>{
  const warm = {p95:50,samples:Array(1000).fill({})};
  const drags = [60,120].map(hz=>({hz,p95:100,samples:Array(20).fill({deliveredHz:hz})}));
  assert(assessViewBenchmark({random:warm,drags}).passed);
  assert(!assessViewBenchmark({random:{...warm,samples:[]},drags}).passed);
  assert(!assessViewBenchmark({random:warm,drags:drags.slice(0,1)}).passed);
  drags[0].samples[2] = {deliveredHz:50};
  drags[1].p95 = 101;
  const result = assessViewBenchmark({random:{...warm,p95:51},drags});
  assert(!result.passed && !result.warm.passed && result.releases.every(group=>!group.passed));
  assert.deepEqual(result.releases.map(group=>group.missedCadence),[1,0]);
});
