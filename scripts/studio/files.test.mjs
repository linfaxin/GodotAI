import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { directory, manifest, deliver, copyProject, atomic, json } from './files.mjs';

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'studio-export-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const project=path.join(root,'source');
  const home=directory(path.join(root,'state'));
  const source=path.join(home,'frozen');
  const destination=path.join(root,'new game');
  directory(path.join(project,'game/src'));
  directory(path.join(project,'tests'));
  fs.writeFileSync(path.join(project,'AGENTS.md'),'Play');
  fs.writeFileSync(path.join(project,'game/src/start.ts'),'export function start() {}');
  atomic(path.join(project,'tests/jump.json'),{version:1,tests:[{name:'jump',project:'../game',entry:'src/start.ts'}]});
  const {digest}=copyProject(project,source);
  const request={destination,versionId:'next',generation:2,opId:randomUUID()};
  return {project,home,source,identity:{projectId:'game',historyId:'h',sourceDigest:digest},request};
}

test('reject unsafe paths, links and out-of-tree inputs before dispatching a child',t=>{
  const {project,request}=fixture(t);
  const file=path.join(project,'tests/jump.json');
  for (const patch of [{input:'../../private.json'},{storage:'/tmp/foreign.json'},{project:'../other'},{input:'run.mjs'}]){
    const data=json(file);
    data.tests[0]={name:'jump',entry:'src/start.ts',project:'../game',...patch};
    atomic(file,data);
    assert.throws(()=>manifest(project));
  }
  fs.symlinkSync(request.destination,path.join(project,'game/link'));
  assert.throws(()=>manifest(project),{code:'unsafe_file'});
});

for (const phase of ['intent','ready','published']) {
  test('recover after '+phase+' without overwriting or publishing twice',t=>{
    const args=fixture(t);
    const dest=args.request.destination;
    const before=manifest(args.project);
    assert.throws(()=>deliver({...args,onPhase:p=>{if(p===phase)throw Error('stop');}}),/stop/);
    assert.equal(deliver(args).path,dest);
    assert.equal(deliver(args).replayed,true);
    assert.deepEqual(manifest(path.join(dest,'project')),before);
    assert.deepEqual(manifest(args.project),before);
    assert.throws(()=>deliver({...args,request:{...args.request,destination:dest+'-2'}}),{code:'key_conflict'});
  });
}

for (const mutation of ['changed','added','moved','empty','symlink']) {
  test('export refuses '+mutation+' destination',t=>{
    const args=fixture(t),dest=args.request.destination;
    if (mutation==='empty') fs.mkdirSync(dest);
    else if (mutation==='symlink') fs.symlinkSync(args.project,dest);
    else {
      assert.throws(()=>deliver({...args,onPhase:p=>{if(p==='published')throw Error('stop');}}),/stop/);
      if (mutation==='changed') fs.writeFileSync(path.join(dest,'project/AGENTS.md'),'user');
      else if (mutation==='added') fs.writeFileSync(path.join(dest,'project/extra.txt'),'user');
      else fs.renameSync(dest,dest+'-moved');
    }
    assert.throws(()=>deliver(args));
    if (mutation==='changed') assert.equal(fs.readFileSync(path.join(dest,'project/AGENTS.md'),'utf8'),'user');
    if (mutation==='moved') assert(!fs.existsSync(dest));
    if (mutation==='empty') assert.deepEqual(fs.readdirSync(dest),[]);
    if (mutation==='symlink') assert(fs.lstatSync(dest).isSymbolicLink());
  });
}

test('atomic publish refuses a directory created after staging', t => {
  const args=fixture(t);
  assert.throws(()=>deliver({...args,onPhase(phase) {
    if(phase==='ready') fs.mkdirSync(args.request.destination);
  }}), {code:'exists'});
  assert.deepEqual(fs.readdirSync(args.request.destination), []);
});
