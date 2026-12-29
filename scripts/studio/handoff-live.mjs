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
  for (const text of ['目标改为 Goal','分数改为 Points']) {
    const q={kind:'add',opId:randomUUID(),sourceVersion:state.versionId,feedbackId:randomUUID(),revisionId:randomUUID(),text};
    await call(q);
    assert.equal((await call(q)).replayed,true);
  }
  for(const [i,name] of ['first','second'].entries()) {
    assert.throws(()=>agent(name,'status'),/unauthorized/);
    await call({kind:'authorize',targetActor:name,allowed:true});
    const {generation,versionId,snapshot,items}=agent(name,'feedback','list','--open');
    assert.equal(items.length,2-i);
    const claim=['claim','--snapshot',snapshot,'--base',versionId,'--generation',String(generation),
      '--items',items.map(m=>m.number+'@'+m.rev).join(','),'--op','claim-1'];
    const {workspace,applied:{batchId,epoch}}=agent(name,...claim);
    assert.equal(agent(name,...claim).workspace,workspace);
    const file=path.join(workspace,'game/src/App.tsx');
    const previous=fs.readFileSync(file,'utf8');
    if (i===1) assert(previous.includes('text="Goal"'));
    fs.writeFileSync(file,i===0?previous.replace('Jump target','Goal'):previous.replace('Score ','Points '));
    const plan=path.join(root,'plan.json');
    fs.writeFileSync(plan,JSON.stringify({items:items.map(({revisionId,feedbackId})=>({
      revisionId,feedbackId,mode:'manual',reason:'请核对文字和位置'}))}));
    const batch=['--batch',batchId,'--epoch',String(epoch)];
    const job=agent(name,'verify',...batch,'--op','verify-1','--plan',plan);
    const {verificationId,report}=job.applied;
    assert.equal(report.ok,true);
    assert.equal(agent(name,'operation','show','verify-1').applied.verificationId,verificationId);
    const candidate=agent(name,'candidate','submit',...batch,'--op','offer-1','--verification',verificationId).applied;
    const {proposalId,targetVersion}=candidate;
    const decision={proposalId,targetVersion,generation};
    let reviewSeq=candidate.reviewSeq;
    for(const [idx,m] of items.entries()) {
      const vote=await call({kind:'rate',...decision,reviewSeq,feedbackId:m.feedbackId,rating:idx===0?'yes':'more'});
      reviewSeq=vote.applied.reviewSeq;
    }
    assert.equal((await post({kind:'adopt',...decision,reviewSeq:0,opId:randomUUID()})).ok,false);
    await call({kind:'adopt',...decision,reviewSeq});
    await call({kind:'authorize',targetActor:name,allowed:false});
    assert.throws(()=>agent(name,'status'),/unauthorized/);
    const old=credentials.token;
    await stop();
    await start();
    assert.equal((await post({kind:'status'},old)).status,401);
    console.log(name,'adopted',targetVersion,'and restarted');
  }
  const {generation,versionId}=await call({kind:'status'});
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
