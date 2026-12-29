import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID as id } from 'node:crypto';
import { StudioProject, creator } from './project.mjs';
import { copyProject, manifest } from './files.mjs';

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
