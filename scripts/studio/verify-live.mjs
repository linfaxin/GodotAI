// Real game round trips. Run from the repository after building a matching Agent Kit.
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { StudioProject, creator } from './project.mjs';
import { copyProject } from './files.mjs';

const kit=path.resolve(process.argv[2]);
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'studio-check-'));
const project=path.join(dir,'game project');
copyProject(path.join(kit,'starter'),project);
fs.cpSync(path.resolve(import.meta.dirname,'../../examples/store-jump'),project,{recursive:true});
const ctx={home:path.join(dir,'state'),site:path.join(kit,'site'),project,projectId:randomUUID(),cli:'studio',kitId:'test'};
let studio=new StudioProject(ctx);
const user=q=>studio.call(creator,{opId:randomUUID(),...q});
const agent=(actor,q)=>studio.call({role:'agent',actor},{opId:randomUUID(),...q});
console.log(dir);
try {
  const state=studio.status();
  const originalBuild=await studio.player(state.versionId);
  const manifests=()=>fs.readdirSync(studio.builds).filter(name=>name.endsWith('.json'));
  assert.equal(manifests().length,1);
  const add=async text=>(await user({kind:'add',feedbackId:randomUUID(),revisionId:randomUUID(),text,sourceVersion:state.versionId})).applied;
  const items=[await add('向左跳跃时奖励翻倍'),await add('保留左跳奖励并将计分提示改成 Points')];
  for(const [i,actor] of ['first','second'].entries()){
    const {versionId,generation}=studio.status();
    const list=(await agent(actor,{kind:'list',open:true})).items;
    const members=list.map(({feedbackId,revisionId,head})=>({feedbackId,revisionId,head}));
    const {workspace,applied:{batchId,epoch}}=await agent(actor,{kind:'claim',versionId,generation,members});
    const app=path.join(workspace,'game/src/App.tsx');
    const original=fs.readFileSync(app,'utf8');
    const plan={items:members.map(({feedbackId,revisionId})=>({feedbackId,revisionId,mode:'manual',reason:'核对游戏内标签'}))};
    // The baseline suite covers jumps in place and to the right. Add a new behavior on the left.
    plan.items[0]={
      ...members[0],mode:i===0?'repair':'regression',assertion:'reachedTarget',targetStep:22,preserveThrough:12,
      steps:[{steps:1,input:[{action:'jump',pressed:true},{action:'left',pressed:true}]},
        {steps:21,input:[{action:'jump',pressed:false}]}],
      checks:[{at:'last',field:'/store/score',equals:12},{at:'last',field:'/store/jumps',equals:1}],
    };
    const reward='draft.score += reward * (direction < 0 ? 2 : 1)';
    if(i===0){
      fs.writeFileSync(app,original.replace('draft.score += reward',reward.replace('? 2','? 99')));
      const bad={kind:'verify',batchId,epoch,plan,opId:randomUUID()};
      await assert.rejects(agent(actor,bad),{code:'verification_failed'});
      const failure=await agent(actor,{kind:'operation',opId:bad.opId});
      assert.equal(failure.outcome,'rejected');
      assert.equal(failure.rejected.code,'verification_failed');
      assert.equal(failure.rejected.detail.number,items[0].number);
      assert.equal(failure.rejected.detail.failure,'candidate-checks-not-met');
      assert.deepEqual(failure.rejected.detail.mismatch,[0]);
      await assert.rejects(agent(actor,bad),{code:'verification_failed'});
      assert.equal(manifests().length,1);
      console.log('Rejected wrong score');
    } else assert(original.includes(reward));
    fs.writeFileSync(app,i?original.replace('Score ','Points '):original.replace('draft.score += reward',reward));
    const request={kind:'verify',batchId,epoch,plan,opId:randomUUID()};
    const pending=agent(actor,request);
    await assert.rejects(agent(actor,{...request,opId:randomUUID()}),{code:'busy'});
    const {applied:verified}=await pending;
    assert.deepEqual(verified.report.items[0].checks[0],
      {at:22,field:'/store/score',before:i?12:6,after:12,equals:12});
    assert.equal((await agent(actor,request)).applied.verificationId,verified.verificationId);
    assert.deepEqual(verified.report.regression,{cases:5,checks:104});
    assert.deepEqual(fs.readdirSync(path.join(ctx.home,'scratch')),[]);
    assert(!fs.readdirSync(path.join(ctx.home,'jobs'),{recursive:true}).some(f=>f.endsWith('.godotrecord')));
    assert.equal(manifests().length,i+2);
    assert(!verified.report.prepared);
    const pinned=studio.build(verified.targetVersion);
    assert.equal(pinned.launch.buildKey,verified.report.build.buildKey);
    assert.equal(studio.status().proposal,null);
    console.log('Verified',i,verified.report.regression);
    let proposal=(await agent(actor,{kind:'submit',batchId,epoch,verificationId:verified.verificationId})).applied;
    studio.close();
    studio=new StudioProject(ctx);
    assert.deepEqual((await studio.player(proposal.targetVersion)).launch,pinned.launch);
    const identity=()=>({proposalId:proposal.proposalId,targetVersion:proposal.targetVersion,generation,reviewSeq:proposal.reviewSeq});
    for(const member of members) proposal=(await user({kind:'rate',...identity(),feedbackId:member.feedbackId,
      rating:member.feedbackId===items[i].feedbackId?'yes':'more'})).applied;
    await user({kind:'adopt',...identity()});
    assert.equal(studio.status().generation,generation+1);
    assert.equal((await user({kind:'status',inspect:true})).dirty,false);
    studio.close();
    studio=new StudioProject(ctx);
    assert.deepEqual((await studio.player(studio.status().versionId)).launch,pinned.launch);
  }
  assert.deepEqual((await agent('second',{kind:'list',open:true})).items,[]);
  const {versionId,generation}=studio.status();
  const request={kind:'export',versionId,generation,opId:randomUUID(),destination:path.join(dir,'deliverable')};
  await user(request);
  assert.equal((await user(request)).replayed,true);
  await user({kind:'rollback',generation,targetVersion:state.versionId,targetGeneration:state.generation,impact:null});
  assert.equal(studio.status().versionId,state.versionId);
  assert.equal(studio.status().generation,generation+1);
  assert.doesNotMatch(fs.readFileSync(path.join(project,'game/src/App.tsx'),'utf8'),/direction < 0|Points /);
  assert.deepEqual((await studio.player(state.versionId)).launch,originalBuild.launch);
  console.log('Two rounds, partial review, export and rollback passed');
} finally {studio.close();}
