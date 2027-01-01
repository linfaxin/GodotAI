import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID as id } from 'node:crypto';
import { StudioProject, creator } from './project.mjs';
import { DatabaseSync } from 'node:sqlite';
import { PlaytestArchive } from '../../packages/engine/dist/playtest/archive.js';
import { createPortableFixture, header, frame } from '../../packages/engine/test/fixtures/portable-record.mjs';
import { adaptPlaytestDatabase } from '../playtest-sqlite.mjs';
import { copyProject, manifest, atomic, hash } from './files.mjs';

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'studio-project-'));
  const project=path.join(root,'project'), home=path.join(root,'state');
  fs.mkdirSync(path.join(project,'game/src'),{recursive:true});
  fs.mkdirSync(path.join(project,'tests'));
  const save=(name,value)=>fs.writeFileSync(path.join(project,name),JSON.stringify(value));
  save('game/src/start.ts','game');
  save('AGENTS.md','guide');
  save('tests/play.json',{steps:[{steps:1}]});
  const jump={name:'jump',project:'../game',entry:'src/start.ts',input:'play.json',
    checks:[{at:1,field:'/store/jumps',equals:1}]};
  const suite=(...tests)=>save('tests/jump.json',{version:1,tests});
  suite(jump);
  const ctx={project,home,projectId:'test',kitId:'kit'};
  const studio=new StudioProject(ctx);
  t.after(()=>{studio.close();fs.rmSync(root,{recursive:true,force:true});});
  const request=(kind,args={})=>studio.call(creator,{kind,opId:id(),...args});
  return {studio,request,save,suite,jump,project,home};
}

test('imports cannot drop a test, move a check, or change the referenced input',async t=>{
  const {request,save,suite,jump,home}=fixture(t);
  suite({...jump,name:'second'});
  await assert.rejects(request('import',{generation:1}),{code:'missing_tests'});
  for(const change of [
    ()=>suite({...jump,checks:[]}),
    ()=>suite({...jump,checks:[{...jump.checks[0],at:2}]}),
    ()=>{suite(jump);save('tests/play.json',{steps:[{steps:2}]});}
  ]){
    change();
    const opId=id();
    await assert.rejects(request('import',{generation:1,opId}),{code:'protected_test'});
    assert.equal((await request('operation',{opId})).rejected.code,'protected_test');
  }
  assert.equal(fs.readdirSync(path.join(home,'versions')).length,1);
});

test('polls never read assets, external changes are relative to last imported source', async t=>{
  const {request,save,studio,project}=fixture(t);
  const service={actor:'service',role:'service'};
  const register=async(importing)=>{
    const {versionId,generation}=studio.status();
    const targetVersion=id(), target=studio.source(targetVersion);
    copyProject(project,target);
    if (!importing) fs.writeFileSync(path.join(target,'game/src/start.ts'),'candidate');
    const record={targetVersion,generation,sourceDigest:manifest(target).digest,report:{ok:true}};
    const write=(who,kind,args)=>studio.ledger.call(who,{kind,opId:id(),...args}).applied;
    const agent={actor:'first',role:'agent'};
    let p;
    if(importing) p=write(service,'import',record);
    else {
      const item=write(creator,'add',{feedbackId:id(),revisionId:id(),text:'faster',sourceVersion:versionId});
      const {epoch,batchId}=write(agent,'claim',{generation,versionId,members:[item]});
      const verify={epoch,batchId,verificationId:id()};
      write(service,'verify',{...record,...verify,targetActor:agent.actor});
      p=write(agent,'submit',verify);
    }
    await request('adopt',{generation,targetVersion,proposalId:p.proposalId,reviewSeq:0});
  };
  await register(false);
  assert.equal((await request('status',{inspect:true})).dirty,false);
  save('AGENTS.md','edited');
  assert.deepEqual((await request('status',{inspect:true})).externalChanges,['AGENTS.md']);
  await register(true);
  assert.equal((await request('status',{inspect:true})).dirty,false);
  const read=t.mock.method(fs,'readFileSync');
  await studio.call(creator,{kind:'status'});
  assert.equal(read.mock.callCount(),0);
});

test('comparison failures identify the member and only disclose protected difference locations',async()=>{
  const {comparisonFailure}=await import('./engine.mjs');
  const location={path:'/store/clearedThisJump',beforeFound:false,afterFound:true};
  const comparison={failure:'preserved-prefix-changed',preserveThrough:0,firstDifference:0,
    firstDifferenceDetail:{...location,before:null,after:false}};
  assert.deepEqual(comparisonFailure(2,comparison),{number:2,failure:comparison.failure,
    preserveThrough:0,firstDifference:0,firstDifferenceDetail:location});
  // The first difference can be intentional when a different condition failed.
  comparison.failure='candidate-target-not-met';
  assert.deepEqual(comparisonFailure(1,comparison),{number:1,failure:comparison.failure});
});

test('non-target failures disclose only the first step and up to five assertion names',async()=>{
  const {comparisonFailure}=await import('./engine.mjs');
  const failure='non-target-assertion-changed';
  const firstAssertionMismatch={step:0,names:['a','b','c','d','e','f'],values:{a:{expected:true,actual:false}}};
  assert.deepEqual(comparisonFailure(3,{failure,firstAssertionMismatch}),{number:3,failure,
    firstAssertionMismatch:{step:0,names:['a','b','c','d','e']}});
  assert.deepEqual(comparisonFailure(3,{failure}),{number:3,failure});
  const prefix={failure:'preserved-prefix-changed',preserveThrough:1,firstDifference:1};
  assert.deepEqual(comparisonFailure(3,{...prefix,firstAssertionMismatch}),{number:3,...prefix});
});

test('invalid plans are rejected before any game starts, including later members',async t=>{
  const {verifyProject}=await import('./engine.mjs');
  const {project,home}=fixture(t);
  const members=['a','b'].map(feedbackId=>({feedbackId,revisionId:'rev',sourceVersion:'v1'}));
  const check=(task,code,testChangeSummary)=>assert.rejects(verifyProject({
    source:project,base:project,baseVersion:'v1',scratchRoot:home,dir:home,members,
    checkLease:()=>assert.fail('must reject before launching an engine'),
    plan:{testChangeSummary,items:[{...members[0],mode:'manual',reason:'check motion'},{...members[1],...task}]},
  }),{code});
  for(const invalid of [null,42,'   ','a'.repeat(241)])
    await check({mode:'manual',reason:'check lighting'},'invalid_plan',invalid);
  await check({mode:'manual',reason:'  '},'missing_manual_reason');
  const compare={mode:'regression',assertion:'won',targetStep:5,checks:[{at:'last',field:'/store/x',equals:1}]};
  await check(compare,'rerecord_required');
  await check({...compare,preserveThrough:6},'invalid_comparison');
  await check({...compare,steps:[{steps:2,input:[]}]},'invalid_target_step');
  members[1].evidence={anchor:{step:6},through:7};
  await check(compare,'invalid_target_step');
  await check({...compare,targetStep:8},'invalid_target_step');
  await check({...compare,checks:[{at:1,field:'/store/x',equals:1}]},'invalid_regression_check');
});

test('assetless evidence survives a lost reply, same-frame batch retries and a missing build',async t=>{
  const {studio,home,request}=fixture(t);
  const {versionId,projectId}=studio.status();
  const {sourceDigest}=studio.version(versionId);
  const origin={versionId,projectId,recordingId:id(),captureId:1,runId:header.recordingRun.runId};
  const service={actor:'service',role:'service'};
  const {applied:{captureEpoch}}=studio.ledger.call(service,{kind:'capture',opId:id(),mode:'live',through:0,...origin});
  const {recordingRun,contract,initial,...identity}=header;
  const launch={...identity,version:1,compiled:{releaseContext:{}}};
  const manifestFile=path.join(home,'builds',versionId+'.json');
  const build={launch,sourceDigest,kitId:'kit',projectDigest:hash('{}')};
  atomic(manifestFile,build);
  const file=path.join(home,'trace');
  const db=new DatabaseSync(file);
  const archive=PlaytestArchive.create(adaptPlaytestDatabase(db),header,7);
  archive.setProject('{}');
  archive.addObservation('original',0,'studio-recording',origin);
  archive.append('original',[frame(1),frame(2)]);
  archive.finish('original','complete');
  const anchor={...origin,buildKey:header.buildKey,artifactId:header.artifactId,releaseId:header.releaseId,timeline:'original'};
  const at=step=>({...anchor,step,frameId:archive.frameTarget('original',step).frameId});
  const add=anchor=>request('add',{feedbackId:id(),revisionId:id(),sourceVersion:versionId,noteId:id(),text:'保持手感',anchor}).then(r=>r.applied);
  const one=await add(at(1)),secondFrame=at(2);
  db.close();
  const digest=hash(fs.readFileSync(file));
  const upload=(change={})=>studio.upload(file,[{...one,captureEpoch,...change}],digest);
  await assert.rejects(upload({anchor:{...one.anchor,frameId:'other'}}),{code:'wrong_frame'});
  await assert.rejects(upload({anchor:{...one.anchor,projectId:'other'}}),{code:'wrong_note'});
  atomic(manifestFile,{...build,projectDigest:hash('other')});
  await assert.rejects(upload(),{code:'wrong_build'});
  atomic(manifestFile,build);
  const audit=t.mock.method(PlaytestArchive.prototype,'validateRecording');
  assert.deepEqual(await upload(),{saved:[one.noteId]});
  assert.deepEqual(await upload(),{saved:[one.noteId]});
  assert.equal(audit.mock.callCount(),2);
  const notes=[];
  for(let i=0;i<72;i++) notes.push(await add(secondFrame));
  const saved=notes.map(note=>note.noteId);
  assert.deepEqual(await request('reuse',{notes}),{saved});
  const beforeRetry=await request('list');
  assert.deepEqual(beforeRetry.items.map(({evidence})=>[evidence.noteId,evidence.anchor.frameId,evidence.digest]),
    [one,...notes].map(note=>[note.noteId,note.anchor.frameId,digest]));
  assert.deepEqual(await request('reuse',{notes}),{saved});
  assert.deepEqual(await request('list'),beforeRetry);
  assert.deepEqual(fs.readdirSync(path.join(home,'archives')),[digest+'.godotrecord']);
  const [two]=notes;
  const target={feedbackId:two.feedbackId,revisionId:two.revisionId};
  const read=t.mock.method(fs,'readFileSync');
  assert.equal(hash(await studio.replayFile(target)),digest);
  assert.equal(read.mock.calls.filter(c=>c.arguments[0]===studio.evidencePath(digest)).length,1);
  read.mock.restore();
  await assert.rejects(studio.replayFile({feedbackId:two.feedbackId,revisionId:one.revisionId}),{code:'not_found'});
  await assert.rejects(studio.call({actor:'external',role:'agent'},{kind:'reuse',notes:[two]}),{code:'forbidden'});
  fs.unlinkSync(manifestFile);
  await assert.rejects(studio.player(versionId),{code:'missing_build'});
  assert.equal((await request('inspect',target)).frameId,two.anchor.frameId);
  assert.equal(audit.mock.callCount(),2,'receipt reads must not rescan the recording');
  fs.appendFileSync(studio.evidencePath(digest),'changed');
  await assert.rejects(request('inspect',target),{code:'missing_evidence'});
  await assert.rejects(studio.replayFile(target),{code:'missing_evidence'});
});

test('fixed build publication checks both assets and never substitutes an unregistered version', async t=>{
  const {storeBuild}=await import('./engine.mjs');
  const {studio}=fixture(t);
  const pack=Buffer.from('pack'), digest=hash(pack);
  const project=JSON.stringify({files:{'res://src/start.ts':'source'}});
  const fixed={...header,packs:[digest],compiled:{variant:'single-pack',generation:'old',releaseContext:{releaseRoot:'temporary'}}};
  const save=()=>storeBuild(studio.builds,fixed,project,pack);
  assert.throws(()=>storeBuild(studio.builds,fixed,project,Buffer.from('changed')),{code:'wrong_build'});
  const prepared=save();
  assert.deepEqual(prepared.launch.compiled,{variant:'single-pack',releaseContext:{}});
  assert.deepEqual(save(),prepared);
  const {versionId}=studio.status();
  const pinned=studio.build(versionId,prepared);
  assert.deepEqual(studio.build(versionId,{...prepared,projectDigest:hash('other')}),pinned);
  atomic(path.join(studio.builds,'orphan.json'),pinned);
  await assert.rejects(studio.player('orphan'),{code:'version_not_found'});
  fs.writeFileSync(path.join(studio.builds,digest),'changed');
  assert.throws(save,{code:'corrupt_build'});
});

test('reading a contract skips the full audit while build extraction still requires it',async t=>{
  const {contractOf,opened}=await import('./engine.mjs');
  const {home}=fixture(t);
  const file=path.join(home,'jump.godotrecord');
  const db=new DatabaseSync(file);
  const archive=await createPortableFixture(adaptPlaytestDatabase(db),7);
  archive.append('original',[frame(1)]);
  archive.finish('original','complete');
  db.close();
  const audit=t.mock.method(PlaytestArchive.prototype,'validatePortable');
  assert.deepEqual(await contractOf(file),archive.header.contract);
  assert.equal(audit.mock.callCount(),0);
  await opened(file,a=>a.project());
  assert.equal(audit.mock.callCount(),1);
});

test('candidate comparison verifies the staged clip once and must match its timeline',async t=>{
  const {derive,opened}=await import('./engine.mjs');
  const {home}=fixture(t);
  const file=path.join(home,'source'), output=path.join(home,'clip.godotrecord');
  const db=new DatabaseSync(file);
  const archive=await createPortableFixture(adaptPlaytestDatabase(db),7);
  archive.append('original',[frame(1),frame(2)]);
  archive.finish('original','complete');
  const assets=[];
  await archive.validatePortable({onAsset:({path:name,sha256,bytes})=>{
    const file=path.join(home,sha256);
    fs.writeFileSync(file,bytes);
    assets.push({file,path:name,sha256});
  }});
  const anchor={timeline:'original',step:1,frameId:archive.frameTarget('original',1).frameId};
  const {contract,initial,recordingRun,...identity}=archive.header;
  const launch={...identity,version:1,compiled:{...identity.compiled,releaseContext:{}}};
  const build={launch,projectDigest:hash(archive.project())};
  db.close();
  const item={noteId:id(),text:'检查第一步',evidence:{anchor,through:2}};
  const run=compare=>derive(file,item,output,2,undefined,build,assets,compare);
  await assert.rejects(run(async()=>({ok:true,sourceTimelineSha256:hash('different')})),{code:'mismatched_feedback'});
  assert(!fs.existsSync(output));
  const compare=t.mock.fn(temporary=>opened(temporary,async clip=>({
    ok:true,through:2,original:{},sourceTimelineSha256:await clip.timelineDigest('original',2),
  })));
  const result=await run(compare);
  assert.equal(compare.mock.callCount(),1);
  assert.equal(result.proof.sourceTimelineSha256,result.timelineSha256);
  assert.equal(await opened(output,clip=>clip.timelineDigest('original',2)),result.timelineSha256);
});
