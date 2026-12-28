import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { digest, canonical } from './site-evidence.mjs';
import { archiveHashes, checkDevice, checkExecution, checkPlayerResult, checkBrowserReport,
  collectStoreReceipts, extraEvidenceFiles, storeSources, expectedCheckNames, playerEvidence, suiteEvidence, aggregateStoreResults } from '../../../scripts/test/store-parity-evidence.mjs';
import { takeoverDurations } from './playtest-takeover-timing.mjs';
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
    assert.deepEqual(cases.get('player-pointer').args, ['--pointer', '--review']);
    assert(cases.get('history-disabled').args.includes('--disable-capture-history'));
    assert(cases.get('history-disabled').args.includes('--stop-capture'));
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
  const assets = Object.fromEntries(['counter-template','jsx-template','template','pointer-template','store-template',
    'platform-template','rigid-body-template','scroll-template','joint-template'].map(name=>['playtest/'+name+'.json',{bytes:1}]));
  for (const name of ['main.js','playtest-archive.worker.js','playtest-sqlite.wasm']) assets[name] = {bytes:1};
  const profile = 'engine-2d-v1';
  const defaults = {profile,archive:false};
  const playable = {profile,archive:true};
  const preview = {...assets,'preview-playtest.html':{bytes:1},'preview-playtest.js':{bytes:2}};
  assert.equal(validateStorePayloads(defaults,assets,assets).length,9);
  assert.equal(validateStorePayloads(playable,preview,preview).length,9);
  assert.throws(()=>validateStorePayloads(defaults,assets,{...assets,'playtest/native-template.json':{bytes:1}}));
  const full = {...assets,'playtest/jolt-template.json':{bytes:1}};
  assert.equal(validateStorePayloads({profile:'full-engine-v1',archive:false},full,full).length,10);
  assert.throws(()=>validateStorePayloads(defaults,preview,preview));
  assert.throws(()=>validateStorePayloads(playable,assets,assets));
  assert.throws(()=>validateStorePayloads(defaults,assets,{...assets,'playtest/jolt-template.json':{bytes:1}}));
  for (const name of ['counter-template','jsx-template'])
    assert.throws(()=>validateStorePayloads(defaults,assets,{...assets,['playtest/'+name+'.json']:{bytes:2}}));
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
  for (const invalid of [{skipped:true},{executed:false},{signal:'SIGINT'}]) {
    const copy = structuredClone(full);
    Object.assign(copy.checks[0],invalid);
    assert.throws(()=>requireFullResults(copy,release));
  }
});


function measurement() {
  let now = 0, seq = 0;
  function sample(hz) {
    const count = hz / 2;
    const timestamps = Array.from({length:count+1},(_,i) => now + 500*i/count);
    const start = now + (hz ? 500 : 0);
    const ms = hz ? 100 : 50;
    now = start + ms;
    return { sequence:++seq, serial:seq, geometryEpoch:0, step:1, frameId:'f', visibility:'visible',
      start, release:start, presented:now, ms, ...(hz && {timestamps,deliveredHz:hz}) };
  }
  return { runId:'run', errors:[], published:1040, viewport:{width:100,height:100,dpr:1},
    random:{ p95:50, samples:Array.from({length:1000},() => sample(0)) },
    drags:[60,120].map(hz=>({hz,p95:100,samples:Array.from({length:20},()=>sample(hz))})) };
}

test('Warm seeks and drag budgets are recomputed from every raw presentation and arrival',()=>{
  const raw = measurement();
  const result = assessViewBenchmark(raw);
  assert(result.passed);
  assert.equal(result.warm.p95Ms,50);
  for (const change of [
    r => r.random.samples.pop(), r => r.random.p95=49, r => r.drags[0].p95=99,
    r => r.drags.pop(), r => r.drags.push(r.drags[1]), r => r.drags[1].samples[0].deliveredHz=121,
    r => r.random.samples[1].serial--, r => r.random.samples[10].sequence--,
    r => r.random.samples[9].visibility='hidden', r => r.random.samples[30].ms=NaN,
    r => r.random.samples[39].presented++, r => r.drags[0].samples[1].timestamps.pop(),
    r => r.drags[0].samples[1].timestamps[3]=Infinity,
    r => r.drags[0].samples[1].timestamps[4]=r.drags[0].samples[1].timestamps[3],
    r => r.drags[1].samples[0].timestamps[0]++, r => delete r.viewport, r => r.errors.push('stale'),
    r => r.drags[0].samples[1].frameId='', r => r.drags[0].samples[1].geometryEpoch=-1,
  ]) {
    const copy=structuredClone(raw);
    change(copy);
    assert.equal(assessViewBenchmark(copy).passed,false,String(change));
  }
  const ts=raw.drags[1].samples[0].timestamps;
  for (let i=6;i<31;i++) ts[i]=ts[5]+200+(i-6)*.1;
  const stalled=assessViewBenchmark(raw);
  assert(!stalled.passed);
  assert.equal(stalled.releases[1].maxGapMs,200);
  assert.equal(stalled.releases[1].missedCadence,1);
});

function liveReport(candidateId, acceptanceBatchId) {
  const sessions = ['counter','counter-miss','jump','pointer','native','native-2','react','react-2'].map(runId=>({
    runId,workerState:'native-exited',exit:{runId,reason:'clean-exit',engineOutcome:{kind:'native-exit',code:0}},
  }));
  return {test:'playtest-live',status:'passed',candidateId,acceptanceBatchId,sessions,cases:{
    counter:{runtime:'counter',runId:'counter',checkpoints:{target:1,exitReason:'clean-exit'},
      miss:{runtime:'counter',runId:'counter-miss',checkpoints:{exitReason:'clean-exit'}}},
    jump:{runtime:'jump',runId:'jump',checkpoints:{exitReason:'clean-exit'}},
    pointer:{runtime:'pointer',runId:'pointer',checkpoints:{exitReason:'clean-exit',
      retry:{status:'advanced',through:1},operations:[0,1,2].map(count=>({
        values:{count},receipt:{status:count?'advanced':'paused',through:count},
        ...(count && {manual:{frameId:'f'+count,store:{count},slot:count}}),
      }))}},
    native:{runtime:'native',runId:'native',checkpoints:{exitReason:'clean-exit',replacement:{runId:'native-2',exitReason:'clean-exit'}}},
    react:{runtime:'react',runId:'react',checkpoints:{exitReason:'clean-exit',replacement:{runId:'react-2',exitReason:'clean-exit'}}},
  }};
}

test('Live release evidence requires all five scenarios with the default counter target',()=>{
  const result = {release:{candidateId:'a'},batchId:'batch'};
  const report = liveReport('a','batch');
  const {counter,native,react} = report.cases;
  const check = value => checkBrowserReport('live-store',value,result);
  check(report);
  assert.throws(()=>check({...report,test:'playtest-live-counter'}));
  for (const cases of [undefined,{native,react},{counter},{...report.cases,jump:null},{...report.cases,pointer:null}])
    assert.throws(()=>check({...report,cases}));
  counter.checkpoints.target = 0;
  assert.throws(()=>check(report));
});

test('Live pointer results must match manual frames and the first retry must be idempotent',()=>{
  const result = {release:{candidateId:'a'},batchId:'batch'};
  for (const change of [c=>c.retry.through++, c=>c.operations[1].manual.slot++,
    c=>c.operations[2].manual.store.count--, c=>delete c.operations[2].manual.frameId]) {
    const report = liveReport('a','batch');
    change(report.cases.pointer.checkpoints);
    assert.throws(()=>checkBrowserReport('live-store',report,result));
  }
});

test('Live release evidence requires clean exits for all previews and both restarts',()=>{
  const result = {release:{candidateId:'a'},batchId:'batch'};
  const report = liveReport('a','batch');
  const check = () => checkBrowserReport('live-store',report,result);
  const {native,react} = report.cases;
  const previews = Object.values(report.cases).map(proof=>proof.checkpoints);
  for (const run of [...previews,native.checkpoints.replacement,react.checkpoints.replacement]) {
    run.exitReason = 'crashed';
    assert.throws(check);
    run.exitReason = 'clean-exit';
  }
  delete native.checkpoints.replacement;
  assert.throws(check);
});

test('Live counter miss requires its own clean Worker exit',()=>{
  const result = {release:{candidateId:'a'},batchId:'batch'};
  const report = liveReport('a','batch');
  const check = () => checkBrowserReport('live-store',report,result);
  const {counter} = report.cases;
  const session = report.sessions.find(item=>item.runId===counter.miss.runId);
  check();
  session.exit.reason = 'forced-worker-termination';
  assert.throws(check);
  report.sessions = report.sessions.filter(item=>item!==session);
  assert.throws(check);
  counter.miss.runId = counter.runId;
  assert.throws(check);
  delete counter.miss;
  assert.throws(check);
});

test('Live summaries must match eight distinct Worker exits by run ID',()=>{
  const result = {release:{candidateId:'a'},batchId:'batch'};
  const report = liveReport('a','batch');
  const check = () => checkBrowserReport('live-store',report,result);
  const restart = report.cases.react.checkpoints.replacement;
  const session = report.sessions.pop();
  assert.throws(check);
  report.sessions.unshift(session);
  check();
  restart.runId = report.cases.react.runId;
  assert.throws(check);
  restart.runId = session.runId;
  session.exit.reason = 'forced-worker-termination';
  assert.throws(check);
  session.exit.reason = 'clean-exit';
  session.exit.engineOutcome = {kind:'terminate-issued'};
  assert.throws(check);
});

test('Aggregator recomputes benchmark details and rejects cross-candidate receipts',()=>{
  const raw = measurement();
  const release={candidateId:'a'};
  const result={release,suite:'performance'};
  const report={release,status:'passed',name:'view-native',benchmark:true,errors:[],measurement:raw,budget:assessViewBenchmark(raw)};
  checkBrowserReport('view-native',report,result);
  assert.throws(()=>checkBrowserReport('view-react',report,result));
  assert.throws(()=>checkBrowserReport('view-native',report,{...result,release:{candidateId:'b'}}));
  report.budget.warm.p95Ms=20;
  assert.throws(()=>checkBrowserReport('view-native',report,result));
});

test('Only the mismatched archive requires failure and must identify the actual reason',()=>{
  const normal={name:'native',ok:true,expectedExit:0,exitCode:0,signal:null,executed:true,skipped:false};
  checkExecution(normal);
  const rejected={...normal,name:'reject-mismatched-archive',expectedExit:1,exitCode:1,observedCode:'corrupt_asset'};
  checkExecution(rejected);
  for(const invalid of [{name:'native'}, {executed:false},{skipped:true},{signal:'SIGTERM'},{ok:false},
    {exitCode:0},{expectedExit:0},{observedCode:'stale_asset'}])
    assert.throws(()=>checkExecution({...rejected,...invalid}));
});

test('Cross-device handoff needs both machine and inventory evidence and preserves derivation',()=>{
  const a='a'.repeat(64), b='b'.repeat(64), c='c'.repeat(64);
  const device={inventoryHash:a,hostHash:b};
  checkDevice(device,{inventoryHash:b,hostHash:c});
  for(const invalid of [{inventoryHash:a,hostHash:c},{inventoryHash:b,hostHash:b},{hostHash:c}])
    assert.throws(()=>checkDevice(device,invalid));
  const release={siteHash:c};
  const report={status:'passed',executed:true,skipped:false,operation:'player-capture',release,sourceSha256:a,derivedSha256:b,
    feedback:{feedbackId:'x',frameId:'f',step:2},through:2,reopened:true,offlineExport:true};
  checkPlayerResult(report,release,a,b);
  for(const invalid of [{sourceSha256:c},{derivedSha256:a},{status:'failed'},{through:1},{reopened:false},
    {offlineExport:false},{operation:'copied'},{release:{siteHash:a}},{skipped:true}])
    assert.throws(()=>checkPlayerResult({...report,...invalid},release,a,b));
  const build={engineSource:{commit:a,snapshotHash:b},godotSource:{commit:c},sdkBuild:{sourceSnapshotHash:a,outputSnapshotHash:b}};
  assert.notDeepEqual(storeSources(build,{test:'one'}),storeSources(build,{test:'two'}));
  assert.throws(()=>storeSources({...build,engineSource:{commit:'unknown',snapshotHash:a}},{}));
});

test('Ordinary and solver releases require distinct recovery paths, including failed restore evidence',()=>{
  const result={suite:'physics',release:{releaseId:'r'}};
  const base={releaseId:'r',solver:null,errors:[],checks:[{name:'native'}],recovery:{latched:1,moving:8,through:30,replayedFrom:1}};
  checkBrowserReport('joint-replay',base,result);
  assert.throws(()=>checkBrowserReport('joint-solver',base,result));
  const solver={...base,solver:'godotjs-playtest-physics-2d-v1',
    recovery:{latched:1,moving:8,through:30,restoredFrom:8,verifiedThrough:30,refusedAt:9,branchFirst:9}};
  checkBrowserReport('joint-solver',solver,result);
  for (const key of ['refusedAt','branchFirst','verifiedThrough','restoredFrom']) {
    assert.throws(()=>checkBrowserReport('joint-solver',{...solver,recovery:{...solver.recovery,[key]:undefined}},result));
  }
  const jolt={...solver,solver:'godotjs-playtest-jolt-v1'};
  assert.throws(()=>checkBrowserReport('jolt-solver',jolt,result));
  checkBrowserReport('jolt-solver',{...jolt,recovery:{...jolt.recovery,layoutRejected:true}},result);
});

test('Extended validation covers the remaining independent browser and CLI suites',()=>{
  for (const lane of ['full','2d-playtest']) {
    const suite=plan(lane,'extended');
    assert.equal(suite.length,9);
    assert.deepEqual(suite.filter(entry=>entry.script==='browser-playtest-cli-hit-test.mjs').map(item=>item.name),
      [lane==='full'?'cli-hit':'cli-hit-unavailable']);
    for (const item of suite) assert(existsSync(new URL(item.script,import.meta.url)));
  }
  const unavailable={hits:[],sourceUnchanged:true,rejected:{backend:'web',reason:'unsupported',exitCode:1}};
  const optIn={lane:'2d-playtest',release:{profile:'engine-2d-v1'}};
  checkBrowserReport('cli-hit-unavailable',unavailable,optIn);
  assert.throws(()=>checkBrowserReport('cli-hit-unavailable',unavailable,{...optIn,lane:'full'}));
  assert.throws(()=>checkBrowserReport('cli-hit',unavailable,{lane:'full',release:{profile:'full-engine-v1'}}));
  assert.throws(()=>plan('2d','extended'));
  assert.throws(()=>checkBrowserReport('archive-version',{checkedCorruptManifest:true,historicalRequests:8,
    releaseId:'r',historicalCandidateId:'same',parked:{frameId:'f'}},{release:{candidateId:'same'}}));
});

const firstWrite = {cut:3, step:4, through:4, runId:'run', captureId:2, branch:'b', requests:1, count:2,
  released:10, ready:21, input:40, effective:47, firstWrite:49, committed:53};

test('takeover timing binds the first effective input to a matching durable branch write',()=>{
  assert.deepEqual(takeoverDurations(firstWrite),{releaseToReadyMs:11,inputToEffectMs:7,effectToReceiptMs:6});
  for (const bad of [{captureId:0},{step:5},{through:5},{committed:48},{effective:39},{ready:42},{input:null},{requests:2},{count:1}])
    assert.throws(()=>takeoverDurations({...firstWrite,...bad}));
});

// Exercise the disk handoff independently of the renderer. Every file below is a test fixture.
test('Aggregate consumes ten suites and independent player reports, rejecting changed artifacts',async t=>{
  const root = await mkdtemp(path.join(os.tmpdir(),'store-aggregate-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const put = async (file,data) => {
    const filename=path.join(root,file);
    await mkdir(path.dirname(filename),{recursive:true});
    const bytes=typeof data==='string'?data:JSON.stringify(data);
    await writeFile(filename,bytes);
    return digest(bytes);
  };
  const report=(release,name)=>{
    if (name.startsWith('view-')) return { name, release, status:'passed', errors:[], benchmark:false };
    if (name==='player-pointer') return {release,reopened:true,feedback:{frameId:'f'},interactions:[{device:'touch'}]};
    if (name==='pointer'||name==='reject-uncontrolled') return {release,status:'passed',errors:[],capture:'unsupported'};
    if (name==='store-jump') return {checks:[1],errors:[]};
    if (name==='joint-replay') return {checks:[1],errors:[],solver:null,releaseId:release.releaseId,
      recovery:{latched:1,moving:3,through:8,replayedFrom:1}};
    if (name==='moving-platform') return {turn:{step:6,platformVx:2},workbench:{branchJump:4,restoredFrom:3},
      takeover:{matchesPrefixReplay:true,rebuildRefusalRecovered:true,sourceHeldReleased:true,branchFrom:6,inheritedVx:2}};
    if (name==='rigid-pair') return {branch:'b',branchStart:5,armed:1,separated:2,collision:4,detached:6,attached:9,
      sleepObserved:true,restoredFrom:2,replayedThrough:4};
    if (name==='replay-control') return {resumed:{parked:{step:3}},cancellation:'cancelled',scrub:{finalScrub:{}}};
    if (name==='replay-rate') {
      const replay={verification:{outcome:'verified'}};
      return {slow:{ms:100,replay},fast:{ms:20,replay},changed:{finalRate:{rate:2},replay}};
    }
    if (name==='continue') return {hostContinuation:{receiptRecoveredAfterAbort:true},portableFeedbackLink:{isolatedBrowserContext:true}};
    if (name==='cli-branch') return {sourceUnchanged:true,failedBranchUnpublished:true,step:{acceptedWriters:1}};
    if (name==='archive-snapshot') return {snapshot:{schema:'godotai.playtest.archive-export/1',recordingRunId:'a',paths:[]},
      reopened:{recordingRunId:'a',paths:[]}};
    if (name==='long-running') return {cli:{coldVerified:true,continuedThrough:3},seededThrough:2};
    if (name==='cli-extract') return {boundaryVerified:true,boundaryFrameId:'f'};
    if (name==='cli-hit-unavailable') return {hits:[],sourceUnchanged:true,rejected:{backend:'web',reason:'unsupported',exitCode:1}};
    if (name==='cli-hit') return {sourceUnchanged:true,hits:[{backend:'web',before:{frameId:'f',target:{path:'/Front'}},
      after:{target:{path:'/Back'}},miss:{target:null}}]};
    if (name==='archive-version') return {checkedCorruptManifest:true,historicalRequests:8,releaseId:'old',
      historicalCandidateId:'old',parked:{frameId:'f'}};
    if (name==='scroll') return {branchStart:1,readonlyIgnoredWheel:true};
    if (name==='render-evidence') return {candidate:{outcome:'verified'}};
    if (name==='detailed-history') return {ok:true,checkpoint:{matched:true}};
    if (name==='2d-playtest') return {independent:{source:release,outcome:'verified'},adoption:{adopted:true,canRollback:true},
      rollback:{artifactId:'id'},projectHistory:{crossSession:{version:'r1'}}};
    if (name.startsWith('history-')) return {rolling:name==='history-enabled',hostFinish:{recoveredFinishReceipt:true},
      playerShare:{resumedKeyboardInput:true}};
    throw Error(name);
  };
  const renderers=['native','react'];
  const releases={};
  async function invocation(prefix,run,name) {
    const rejected=name==='reject-mismatched-archive';
    const log=name+'.log';
    const logSha256=await put(prefix+'/'+log,rejected?{code:'corrupt_asset'}:'ok');
    return {name,log,logSha256,ok:true,executed:true,skipped:false,exitCode:rejected?1:0,expectedExit:rejected?1:0,
      signal:null,batchId:run.batchId,candidateId:run.release.candidateId,...(rejected&&{observedCode:'corrupt_asset'})};
  }
  for (const lane of ['full','2d','2d-playtest','packed']) {
    const playable=lane==='full'||lane==='2d-playtest';
    for (const suite of playable?['release','physics','performance','extended']:['release']) {
      const prefix=lane+'/'+suite, dir=path.join(root,prefix);
      const [manifest,engine]=site(lane);
      const testSources={file:digest('suite')};
      Object.assign(engine.build,{engineSource:{commit:digest('m'),snapshotHash:digest('sources')},
        godotSource:{commit:digest('g')},sdkBuild:{sourceSnapshotHash:digest('sdk'),outputSnapshotHash:digest('dist')}});
      engine.id=digest(lane==='packed'?'full':lane);
      const candidateId=await put(prefix+'/site-preflight/manifest.json',manifest);
      const descriptorHash=await put(prefix+'/site-preflight/engine-release.json',engine);
      const payloads={candidateId,descriptorHash};
      const release={profile:manifest.runtimeProfile,releaseId:engine.id,candidateId,descriptorHash,siteHash:digest(canonical(payloads))};
      const run={schemaVersion:2,lane,suite,status:'passed',batchId:prefix,release,source:storeSources(engine.build,testSources),
        machine:{hostHash:digest('author'),inventoryHash:digest('a')},target:validateStoreTarget(lane,suite,manifest,engine),plan:plan(lane,suite)};
      await put(prefix+'/site-preflight/site-start.json',{...release,payloads,testSources,acceptanceBatchId:prefix});
      run.checks=await Promise.all(expectedCheckNames(lane,run.plan).map(name=>invocation(prefix,run,name)));
      for (const {name} of run.plan) {
        const target=prefix+'/'+name+'/';
        for (const file of extraEvidenceFiles(name)) await put(target+file,'sample');
        if (renderers.includes(name)||['store-history','checkpoint-seek'].includes(name)) {
          await put(target+(name==='checkpoint-seek'?'source':name)+'.godotrecord',prefix+'/'+name);
          if (renderers.includes(name)) {
            await put(target+name+'-branched.godotrecord','branch');
            await put(target+'independent.godotrecord','independent');
            await put(target+'takeover.json',{renderer:name,strategy:'parked-checkpoint',sample:firstWrite,
              durations:takeoverDurations(firstWrite),originalBytes:(prefix+'/'+name).length,branchedBytes:6});
          }
        } else if (name==='live-store') {
          await put(target+'result.json',liveReport(candidateId,prefix));
        } else {
          const result=report(release,name);
          if (name.startsWith('view-')) {
            await put(target+'reference.godotrecord','archive');
            if (suite==='performance') {
              result.benchmark=true;
              result.measurement=measurement();
              result.budget=assessViewBenchmark(result.measurement);
            }
          }
          await put(target+(name==='detailed-history'?'verification':'result')+'.json',result);
        }
      }
      if(lane==='2d') await put(prefix+'/2d-demos.json',{status:'passed',candidateId});
      if(lane==='packed') {
        run.archives=archiveHashes(releases.full);
        run.fullBatchId=releases.full.batchId;
        run.package={name:'@godot-js/playtest',version:'1.0.0',tarball:'kit.tgz',sha256:await put(prefix+'/kit.tgz','kit')};
        for (const name of renderers) await put(prefix+'/project-tests/'+name+'.godotrecord','project');
        await put(prefix+'/consumer-package-lock.json',{packages:{'node_modules/@godot-js/playtest':{
          version:run.package.version,integrity:'sha512-'+createHash('sha512').update('kit').digest('base64')}}});
        await put(prefix+'/reject-mismatched-archive.json',{code:'corrupt_asset'});
        await put(prefix+'/project-tests/result.json',{ok:true,tests:renderers.map(name=>({name,ok:true,capture:{ok:true},
          replay:{ok:true,source:release,original:{externalOrigins:[]}},checks:[{field:'/store/count',actual:0,ok:true},
            {field:'/store/count',actual:1,ok:true},{field:'/assertions/counted',actual:true,ok:true}]}))});
        for (const name of ['counter','jump','pointer']) await put(prefix+'/examples/'+name+'.godotrecord','example');
        await put(prefix+'/examples/miss.json',{steps:[{steps:2,until:{path:'/count',equals:99}}]});
        const example=(end,field,values)=>({
          capture:{ok:true,releaseId:release.releaseId,committedThrough:end},
          replay:{ok:true,through:end,source:release,original:{externalOrigins:[]}},
          queries:values.map(([step,value,frameId])=>({ok:true,found:true,timeline:'original',step,field,value,frameId})),
        });
        const counter=example(6,'/count',[[4,2],[6,2,'f6']]);
        counter.capture.committedThrough=2;
        counter.step={ok:true,committedThrough:4,committedFrameId:'f4',committedRevision:'r1'};
        counter.miss={ok:false,reason:'state-condition-not-met',committedThrough:6,committedFrameId:'f6',committedRevision:'r2'};
        const examples={counter,jump:example(5,'/jumpHeld',[[4,true],[5,false]]),
          pointer:example(4,'/count',[[3,0],[4,1]])};
        counter.queries[1].frameId='f4';
        await put(prefix+'/examples/result.json',examples);
        await assert.rejects(suiteEvidence(dir,run),/Failed wait query/);
        counter.queries[1].frameId='f6';
        await put(prefix+'/examples/result.json',examples);
      }
      run.artifacts=await suiteEvidence(dir,run);
      await put(prefix+'/result.json',run);
      if(suite==='release') releases[lane]=run;
    }
    if(playable){
      const source=releases[lane], prefix=lane+'/player';
      const player={schemaVersion:2,lane:'player',status:'passed',batchId:source.batchId,source:source.source,
        release:source.release,machine:{hostHash:digest('other'),inventoryHash:digest('b')},archives:archiveHashes(source)};
      player.checks=await Promise.all(renderers.map(name=>invocation(prefix,player,name)));
      for (const name of renderers){
        const output=prefix+'/'+name+'/';
        await put(output+'result.json',{status:'passed',executed:true,skipped:false,release:source.release,
          sourceSha256:player.archives[name],derivedSha256:await put(output+'player-feedback.godotrecord','copy'+name),
          feedback:{feedbackId:'f',frameId:'frame',step:1},through:1,operation:'player-capture',reopened:true,offlineExport:true});
      }
      player.artifacts=await playerEvidence(path.join(root,prefix),player,source);
      await put(prefix+'/result.json',player);
    }
  }
  const cli=fileURLToPath(new URL('../../../scripts/test/store-parity.mjs',import.meta.url));
  const receipts=await collectStoreReceipts(root);
  assert.equal(Object.keys(receipts.suites).length,10);
  assert.equal(Object.keys(receipts.players).length,2);
  // Synthetic bytes can match all fixture digests. They must never release a real build.
  assert.throws(()=>execFileSync(process.execPath,[cli,'aggregate','--results',root,'--out',path.join(root,'summary')],
    {stdio:'pipe'}),/Playtest file exceeds budget or is empty/);
  const failed = JSON.parse(await readFile(path.join(root,'summary/result.json'),'utf8'));
  assert.equal(failed.status,'failed');
  assert.match(failed.error,/Playtest file exceeds budget or is empty/);
  await put('full/release/native/native.godotrecord','xxxxxxxxxxxxxxxxxxx');
  await assert.rejects(aggregateStoreResults(root),/Changed suite artifacts/);
  await put('full/release/native/native.godotrecord','full/release/native');
  await put('full/player/native/result.json',{status:'failed'});
  await assert.rejects(aggregateStoreResults(root),/failed/);
});
