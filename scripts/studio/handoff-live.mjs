// Clean Kit integration with two separate CLI identities, a local creator and no code checkout in the game.
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { manifest } from './files.mjs';

const kit=path.resolve(process.argv[2]);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'handoff-'));
const cli=path.join(kit,'studio');
const original=path.join(root,'Test Project');
fs.cpSync(path.join(kit,'starter'),original,{recursive:true});
const opts=['--project',original,'--state',path.join(root,'state'),'--json'];
const agent=(actor,...args)=>{
  const child=spawnSync(cli,[...opts,'--agent',actor,...args],{encoding:'utf8',timeout:300000});
  if (child.error) throw child.error;
  if (child.status!==0) throw Error(child.stderr||'CLI failed');
  return JSON.parse(child.stdout);
};
let server, credentials, origin, historyId;
async function stop() {
  if(server?.exitCode===null && !server.signalCode){
    const done=once(server,'exit');
    server.kill('SIGTERM');
    await done;
  }
}
async function start() {
  server=spawn(cli,['start',...(origin?['--resume']:[]),...opts],{stdio:['ignore','pipe','inherit']});
  const lines=createInterface({input:server.stdout});
  const [line]=await Promise.race([once(lines,'line'),once(server,'exit').then(()=>{throw Error('startup failed');})]);
  const info=JSON.parse(line);
  if (origin) {
    assert.equal(info.origin,origin);
    assert.equal(info.historyId,historyId);
  }
  historyId=info.historyId;
  origin=info.origin;
  credentials=JSON.parse(fs.readFileSync(info.accessFile));
  lines.close();
}
async function post(q,token=credentials.token,from=origin) {
  return fetch(origin+'/call',{method:'POST',headers:{'Connection':'close','Origin':from,'Sec-Fetch-Site':'same-origin','X-Studio-Session':token},
    body:JSON.stringify(q)});
}
async function call(q) {
  const response=await post({opId:randomUUID(),...q});
  const result=await response.json();
  assert(response.ok,JSON.stringify(result));
  return result;
}
// A change of direction before payout distinguishes takeoff from settlement.
function turn(from,to,score) {
  return {name:from+'-to-'+to,project:'../game',entry:'src/start.ts',
    steps:[
      {steps:1,input:[{action:'jump',pressed:true},{action:from,pressed:true}]},
      {steps:4,input:[{action:'jump',pressed:false}]},
      {steps:17,input:[{action:from,pressed:false},{action:to,pressed:true}]},
    ],
    checks:[{at:13,field:'/store/score',equals:score},{at:'last',field:'/store/score',equals:score}]};
}

function rejectedVerification(name,plan) {
  const op=randomUUID();
  let failure;
  assert.throws(()=>agent(name,'verify','--plan',plan,'--op',op),error=>{
    try { failure=JSON.parse(error.message.trim().split('\n').at(-1)); }
    catch { throw error; }
    return failure?.code==='verification_failed';
  });
  assert.deepEqual(failure.detail,agent(name,'operation','show',op).rejected.detail);
  return failure.detail;
}

console.log(root);
try {
  await start();
  const state=await call({kind:'status'});
  const originalDigest=manifest(original).digest;
  assert.equal((await post({kind:'adopt'},'wrong')).status,401);
  assert.equal((await post({kind:'status'},credentials.token,'http://127.0.0.1:9999')).status,403);
  for (const text of ['目标改为 Goal','左跳首奖翻倍，起跳后转向不改变奖励','核对计分文案']) {
    const q={kind:'add',opId:randomUUID(),sourceVersion:state.versionId,feedbackId:randomUUID(),revisionId:randomUUID(),text};
    await call(q);
    assert.equal((await call(q)).replayed,true);
  }
  const reviewNote='请将 Score 改为 Points';
  let followUp;
  for(const [i,name] of ['first','second'].entries()) {
    assert.throws(()=>agent(name,'status'),/unauthorized/);
    await call({kind:'authorize',targetActor:name,allowed:true});
    assert.equal(agent(name,'status').historyId,historyId);
    const {generation,items}=agent(name,'feedback','list','--open');
    assert.deepEqual(items.map(item=>item.number),i===0?[1,2,3]:[3,4]);
    if (i===0) followUp=items[2];
    if (i===1) {
      assert.equal(items[0].revisionId,followUp.revisionId);
      assert.equal(items[1].text,'保持文字大小');
      assert.equal(items[0].text,'核对计分文案');
      assert.equal(items[0].lastReview.note,reviewNote);
    }
    const claim=['claim',...items.map(m=>String(m.number)),'--op','claim-1'];
    const {workspace}=agent(name,...claim);
    assert.equal(agent(name,...claim).workspace,workspace);
    if (i===0) await call({kind:'add',sourceVersion:state.versionId,feedbackId:randomUUID(),revisionId:randomUUID(),text:'保持文字大小'});
    const file=path.join(workspace,'game/src/App.tsx');
    const guide=path.join(workspace,'AGENTS.md');
    const previous=fs.readFileSync(file,'utf8');
    if (i===1) assert(previous.includes('text="Goal"'));
    const plan=path.join(root,'plan.json');
    const tasks=items.map(({number})=>({number,mode:'manual',reason:'请核对文字和位置'}));
    const left=turn('left','right',12);
    if (i===0) tasks[1]={number:items[1].number,mode:'repair',assertion:'reachedTarget',targetStep:22,
      steps:left.steps,checks:left.checks};
    fs.writeFileSync(plan,JSON.stringify({items:tasks}));
    agent(name,'renew');
    const tests=path.join(workspace,'tests/jump.json');
    const suite=JSON.parse(fs.readFileSync(tests));
    const jump=suite.tests.find(t=>t.name==='jump');
    const extra={at:1,field:'/store/jumpHeld',equals:true};
    if (i===0) {
      const correct=previous.replace('Jump target','Goal')
        .replace('const vx =', "if (firstJump && direction < 0) schedule('bonus', step + 12);\n      const vx =")
        .replace('draft.score += reward;', "draft.score += reward * (timerDue('bonus') ? 2 : 1);");
      const checks=jump.checks;
      jump.checks=checks.filter(c=>c.field!=='/store/jumps');
      fs.writeFileSync(tests,JSON.stringify(suite));
      assert.throws(()=>agent(name,'verify','--plan',plan),/protected_test/);
      jump.checks=[...checks,extra];
      // An until step is itself an assertion. Such cases need no separate checks array.
      suite.tests.push({name:'wait-for-jump',project:jump.project,entry:jump.entry,
        steps:[{steps:1,input:[{action:'jump',pressed:true}]},{steps:2,until:{path:'/jumps',equals:1}}]});
      suite.tests.push(left,turn('right','left',6));
      fs.writeFileSync(tests,JSON.stringify(suite));
      fs.writeFileSync(guide,fs.readFileSync(guide,'utf8')
        .replace('第 1 步起跳，第 13 步应得 6 分。','第 1 步首跳向左得 12 分，向右或原地得 6 分。奖分在第 13 步到账，空中转向不影响得分。'));

      // Only step 1 differs. The target frame alone would miss this regression.
      fs.writeFileSync(file,correct.replace('test: s => s.entered > 0',
        'test: s => s.jumps === 1 && s.jumpHeld ? s.entered === 0 : s.entered > 0'));
      const detail=rejectedVerification(name,plan);
      assert.equal(detail.number,items[1].number);
      assert.equal(detail.failure,'non-target-assertion-changed');
      assert.deepEqual(detail.firstAssertionMismatch,{step:1,names:['checkpoint']});
      fs.writeFileSync(file,correct);
    } else {
      assert(jump.checks.some(c=>c.field===extra.field && c.at===extra.at && c.equals===true));
      // The new actor only gets copy edits. The adopted tests must still protect scoring.
      const correct=previous.replace('Score ','Points ');
      fs.writeFileSync(guide,fs.readFileSync(guide,'utf8').replace('Jumps 与 Score','Jumps 与 Points'));
      fs.writeFileSync(file,correct.replace("timerDue('bonus')",'direction < 0'));
      const failures=rejectedVerification(name,plan).tests;
      assert.deepEqual(failures.map(t=>t.name),['left-to-right','right-to-left']);
      for (const t of failures) {
        const score=t.name==='left-to-right'?6:12;
        assert.deepEqual(t.checks.map(c=>[c.step,c.actual]),[[13,score],[22,score]]);
      }
      fs.writeFileSync(file,correct);
    }
    assert.throws(()=>agent(name,'submit'),/verification_required/);
    const job=agent(name,'verify','--op','verify-1','--plan',plan);
    const {verificationId,report}=job.applied;
    assert.equal(report.ok,true);
    if (i===0) assert.equal(report.items[1].checks[0].after,12);
    assert.equal(agent(name,'operation','show','verify-1').applied.verificationId,verificationId);
    const candidate=agent(name,'submit').applied;
    const {proposalId,targetVersion}=candidate;
    const decision={proposalId,targetVersion,generation};
    let reviewSeq=candidate.reviewSeq;
    for(const m of items) {
      const more=i===0 && m.number===3;
      const vote=await call({kind:'rate',...decision,reviewSeq,feedbackId:m.feedbackId,rating:more?'more':'yes',note:more?reviewNote:''});
      reviewSeq=vote.applied.reviewSeq;
    }
    assert.equal((await post({kind:'adopt',...decision,reviewSeq:0,opId:randomUUID()})).ok,false);
    await call({kind:'adopt',...decision,reviewSeq});
    assert.equal((await call({kind:'status',inspect:true})).dirty,false);
    await call({kind:'authorize',targetActor:name,allowed:false});
    assert.throws(()=>agent(name,'status'),/unauthorized/);
    const old=credentials.token;
    await stop();
    await start();
    assert.equal((await post({kind:'status'},old)).status,401);
    console.log(name,'adopted',targetVersion,'and restarted');
  }
  const {generation,versionId}=await call({kind:'status'});
  const {revisions,reviews}=await call({kind:'history',feedbackId:followUp.feedbackId});
  assert.equal(revisions.length,1);
  assert.deepEqual(reviews.map(r=>[r.revisionId,r.rating,r.decision]),['more','yes'].map(r=>[followUp.revisionId,r,'adopt']));
  const destination=path.join(root,'delivery');
  await call({kind:'export',generation,versionId,destination});
  const game=path.join(destination,'project');
  const app=fs.readFileSync(path.join(game,'game/src/App.tsx'),'utf8');
  assert(app.includes('text="Goal"') && app.includes('Points '));
  const guide=fs.readFileSync(path.join(game,'AGENTS.md'),'utf8');
  assert(guide.includes('Jumps 与 Points') && guide.includes('向左得 12 分'), '导出的 AGENTS.md 未同步计分文案或首跳奖励');
  const run=spawnSync(path.join(kit,'tools/node_modules/.bin/godotai-playtest'),
    ['test','tests/jump.json','--site',path.join(kit,'site'),'--out',path.join(root,'result')],
    {cwd:game,encoding:'utf8',timeout:300000});
  assert.equal(run.status,0,run.stderr);
  assert.equal(JSON.parse(run.stdout).ok,true);
  await call({kind:'rollback',generation,targetVersion:state.versionId,targetGeneration:state.generation,impact:null});
  const restored=await call({kind:'status'});
  assert.equal(restored.generation,generation+1);
  assert.equal(restored.versionId,state.versionId);
  const rollback=path.join(root,'rollback');
  await call({kind:'export',generation:restored.generation,versionId:restored.versionId,destination:rollback});
  assert.equal(manifest(path.join(rollback,'project')).digest,originalDigest);
  console.log('Two CLI identities, three service boots, new directory rebuild and rollback passed');
} finally { await stop(); }
