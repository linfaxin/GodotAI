// Continue a disposable browser-live.mjs run. Use only its temporary Store Jump directory.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { opened } from './engine.mjs';
import { createInterface } from 'node:readline';

const kit = path.resolve(process.argv[2]);
const root = path.resolve(process.argv[3]);
assert(path.basename(root).startsWith('studio-live-'));
const cli = path.join(kit, 'tools/node_modules/.bin/godotai-studio');
const opts = ['--project', path.join(root, 'Store Jump'), '--state', path.join(root, 'godotai-studio'), '--agent','demo','--json'];
const agent = (...args) => {
  const child = spawnSync(cli, [...opts, ...args], { encoding: 'utf8', timeout: 300000 });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
};
const server = spawn(cli, ['start', ...opts], { stdio: ['ignore', 'pipe', 'inherit'] });
const lines = createInterface({ input: server.stdout });
try {
  const [line]=await Promise.race([once(lines,'line'), once(server,'exit').then(() => {throw Error('startup failed');})]);
  const {origin,accessFile}=JSON.parse(line);
  const {token}=JSON.parse(fs.readFileSync(accessFile));
  const headers={'Origin':origin,'Sec-Fetch-Site':'same-origin','X-Studio-Session':token};
  const { items, versionId } = agent('feedback', 'list', '--open');
  const move = items.find(i => i.text === '地面向右快一点，空中不变');
  const keep = items.find(i => i.text === '第一跳高度别变');
  const { frame } = agent('feedback', 'show', String(move.number), '--evidence');
  const selected={feedbackId:move.feedbackId,revisionId:move.revisionId};
  const post=(endpoint,q,h=headers)=>fetch(origin+endpoint,{method:'POST',headers:h,body:JSON.stringify(q)});
  assert.equal((await post('/replay',selected,{...headers,'X-Studio-Session':'invalid'})).status,401);
  assert.equal((await post('/replay',{digest:move.evidence.digest})).status,400);
  const reply=await post('/replay',selected);
  assert.equal(createHash('sha256').update(new Uint8Array(await reply.arrayBuffer())).digest('hex'),move.evidence.digest);
  const manifest=path.join(path.dirname(accessFile),'builds',versionId+'.json');
  const saved=fs.statSync(manifest).mtimeMs;
  const player=await (await post('/call',{kind:'player',versionId})).json();
  assert(player.base.startsWith(origin+'/player/'));
  assert.equal(fs.statSync(manifest).mtimeMs,saved);
  assert.deepEqual(agent('feedback','replay',String(move.number)),{ok:true,through:move.evidence.through});
  assert(frame.store.player.grounded && frame.store.player.x > 64);
  const expected = 64 + (frame.store.player.x - 64) * 6 / 5;
  // The Store uses subpixel coordinates. Use the actual original frames, including
  // its peak height, instead of rounding to the rendered pixel coordinates.
  const targetStep = keep.anchor.step + 20;
  const { clip } = agent('feedback','show',String(keep.number),'--clip','--step',String(targetStep));
  const { apex, landing } = await opened(clip.file, archive => {
    const heights = Array.from({ length:targetStep }, (_,i) => ({
      at:i+1, field:'/store/player/y', equals:archive.frameTarget('original',i+1).frame.store.player.y,
    }));
    return { apex:heights.reduce((a,b) => a.equals<=b.equals ? a : b), landing:heights.at(-1) };
  });
  assert(apex.equals<landing.equals);
  const { workspace } = agent('claim',String(move.number),String(keep.number));
  const file = path.join(workspace, 'game/src/App.tsx');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('direction * 300',
    'direction > 0 && previous.player.grounded && !jump ? 360 : direction * 300'));
  const plan = path.join(root, 'comparison-' + randomUUID() + '.json');
  fs.writeFileSync(plan, JSON.stringify({items: [move,keep].map(({number},i) => ({
    number, targetStep, assertion:'reachedTarget', mode:i ? 'regression' : 'repair',
    checks:i ? [{ at:'last',field:'/store/jumps',equals:1 },{ at:'last',field:'/store/score',equals:6 },
      landing] :
      [{ at:move.anchor.step,field:'/store/player/x',equals:expected },apex,{ at:0,field:'/store/player/x',equals:64 }],
  }))}));
  const invalid=JSON.parse(fs.readFileSync(plan));
  invalid.items[0].assertion='checkpoint';
  fs.writeFileSync(plan+'.invalid.json',JSON.stringify(invalid));
  assert.throws(()=>agent('verify','--plan',plan+'.invalid.json'),/invalid_assertion/);
  const { applied: { report } } = agent('verify','--plan',plan);
  assert.equal(report.items.length, 2);
  const repair=report.items.find(i=>i.mode==='repair');
  assert.deepEqual(repair.checks[0],{at:move.anchor.step,field:'/store/player/x',before:frame.store.player.x,after:expected,equals:expected});
  assert.equal(repair.checks[1].before,apex.equals);
  assert.deepEqual(repair.checks[2],{at:0,field:'/store/player/x',before:64,after:64,equals:64});
  assert(report.items.find(i=>i.mode==='regression').checks.every(c=>c.before===c.after));
  assert(report.items.every(i => i.clipDigest && i.evidence && i.verification === 'verified'));
  for (const item of [move,keep]) {
    const proof=report.items.find(i=>i.feedbackId===item.feedbackId);
    assert.equal(proof.revisionId,item.revisionId);
    assert.deepEqual(proof.feedback,{feedbackId:item.noteId,step:item.anchor.step,frameId:item.evidence.anchor.frameId,
      textSha256:createHash('sha256').update(item.text).digest('hex')});
  }
  const { applied } = agent('submit');
  assert.equal(applied.members.length, 2);
  const remaining=agent('feedback','list','--open').items.length;
  assert.equal(remaining,items.length-2);
  assert.equal(agent('status').versionId, versionId);
  console.log('Original input clips verified on one candidate', { step:move.anchor.step, before:frame.store.player.x,
    expected, targetStep, apex, remaining });
} finally {
  lines.close();
  server.kill('SIGTERM');
}
