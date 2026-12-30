// Clean Kit integration with two separate CLI identities, a local creator and no code checkout in the game.
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const kit=path.resolve(process.argv[2]);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'handoff-'));
const cli=path.join(kit,'tools/node_modules/.bin/godotai-studio');
const original=path.join(root,'Test Project');
fs.cpSync(path.join(kit,'starter'),original,{recursive:true});
const opts=['--project',original,'--state',path.join(root,'state'),'--json'];
const agent=(actor,...args)=>{
  const child=spawnSync(cli,[...opts,'--agent',actor,...args],{encoding:'utf8',timeout:300000});
  if (child.status!==0) throw Error(child.stderr||'CLI failed');
  return JSON.parse(child.stdout);
};
let server, credentials, origin;
async function stop() {
  if(server?.exitCode===null && !server.signalCode){
    const done=once(server,'exit');
    server.kill('SIGTERM');
    await done;
  }
}
async function start() {
  server=spawn(cli,['start',...opts],{stdio:['ignore','pipe','inherit']});
  const lines=createInterface({input:server.stdout});
  const [line]=await Promise.race([once(lines,'line'),once(server,'exit').then(()=>{throw Error('startup failed');})]);
  const info=JSON.parse(line);
  if (origin) assert.equal(info.origin,origin);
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
console.log(root);
try {
  await start();
  const state=await call({kind:'status'});
  assert.equal((await post({kind:'adopt'},'wrong')).status,401);
  assert.equal((await post({kind:'status'},credentials.token,'http://127.0.0.1:9999')).status,403);
  for (const text of ['目标改为 Goal','保留跳跃计数','分数改为 Points']) {
    const q={kind:'add',opId:randomUUID(),sourceVersion:state.versionId,feedbackId:randomUUID(),revisionId:randomUUID(),text};
    await call(q);
    assert.equal((await call(q)).replayed,true);
  }
  let followUp
  for(const [i,name] of ['first','second'].entries()) {
    assert.throws(()=>agent(name,'status'),/unauthorized/);
    await call({kind:'authorize',targetActor:name,allowed:true});
    const {generation,items}=agent(name,'feedback','list','--open');
    assert.deepEqual(items.map(item=>item.number),i===0?[1,2,3]:[3,4]);
    if (i===0) followUp=items[2];
    if (i===1) {
      assert.equal(items[0].revisionId,followUp.revisionId);
      assert.equal(items[1].text,'保留得分规则');
      assert.equal(items[0].text,'分数改为 Points');
      assert.equal(items[0].lastReview.note,'请再往左移一些');
    }
    const claim=['claim',...items.map(m=>String(m.number)),'--op','claim-1'];
    const {workspace}=agent(name,...claim);
    assert.equal(agent(name,...claim).workspace,workspace);
    if (i===0) await call({kind:'add',sourceVersion:state.versionId,feedbackId:randomUUID(),revisionId:randomUUID(),text:'保留得分规则'});
    const file=path.join(workspace,'game/src/App.tsx');
    const previous=fs.readFileSync(file,'utf8');
    if (i===1) assert(previous.includes('text="Goal"'));
    fs.writeFileSync(file,i===0?previous.replace('Jump target','Goal'):previous.replace('Score ','Points '));
    const plan=path.join(root,'plan.json');
    fs.writeFileSync(plan,JSON.stringify({items:items.map(({number})=>({
      number,mode:'manual',reason:'请核对文字和位置'}))}));
    agent(name,'renew');
    const tests=path.join(workspace,'tests/jump.json');
    const suite=JSON.parse(fs.readFileSync(tests));
    const jump=suite.tests.find(t=>t.name==='jump');
    const extra={at:1,field:'/store/jumpHeld',equals:true};
    if (i===0) {
      const checks=jump.checks;
      jump.checks=checks.filter(c=>c.field!=='/store/jumps');
      fs.writeFileSync(tests,JSON.stringify(suite));
      assert.throws(()=>agent(name,'verify','--plan',plan),/protected_test/);
      jump.checks=[...checks,extra];
      // An until step is itself an assertion. Such cases need no separate checks array.
      suite.tests.push({name:'wait-for-jump',project:jump.project,entry:jump.entry,
        steps:[{steps:1,input:[{action:'jump',pressed:true}]},{steps:2,until:{path:'/jumps',equals:1}}]});
      fs.writeFileSync(tests,JSON.stringify(suite));
    } else {
      assert(jump.checks.some(c=>c.field===extra.field && c.at===extra.at && c.equals===true));
      const correct=fs.readFileSync(file,'utf8');
      fs.writeFileSync(file,correct.replace('draft.jumps++','draft.jumps+=99'));
      assert.throws(()=>agent(name,'verify','--plan',plan),/verification_failed/);
      fs.writeFileSync(file,correct);
    }
    assert.throws(()=>agent(name,'submit'),/verification_required/);
    const job=agent(name,'verify','--op','verify-1','--plan',plan);
    const {verificationId,report}=job.applied;
    assert.equal(report.ok,true);
    assert.equal(agent(name,'operation','show','verify-1').applied.verificationId,verificationId);
    const candidate=agent(name,'submit').applied;
    const {proposalId,targetVersion}=candidate;
    const decision={proposalId,targetVersion,generation};
    let reviewSeq=candidate.reviewSeq;
    for(const m of items) {
      const more=i===0 && m.number===3;
      const vote=await call({kind:'rate',...decision,reviewSeq,feedbackId:m.feedbackId,rating:more?'more':'yes',note:more?'请再往左移一些':''});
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
  const run=spawnSync(path.join(kit,'tools/node_modules/.bin/godotai-playtest'),
    ['test','tests/jump.json','--site',path.join(kit,'site'),'--out',path.join(root,'result')],
    {cwd:game,encoding:'utf8',timeout:300000});
  assert.equal(run.status,0,run.stderr);
  assert.equal(JSON.parse(run.stdout).ok,true);
  await call({kind:'rollback',generation,targetVersion:state.versionId,targetGeneration:state.generation,impact:null});
  assert.equal((await call({kind:'status'})).generation,generation+1);
  console.log('Two CLI identities, three service boots, new directory rebuild and rollback passed');
} finally { await stop(); }
