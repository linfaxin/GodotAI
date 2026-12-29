// Continue a disposable browser-live.mjs run. Use only its temporary Store Jump directory.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
const opts = ['--project', path.join(root, 'Store Jump'), '--state', path.join(root, 'state'), '--json'];
const agent = (...args) => {
  const child = spawnSync(cli, [...opts, ...args], { encoding: 'utf8', timeout: 300000 });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
};
const server = spawn(cli, ['start', ...opts], { stdio: ['ignore', 'pipe', 'inherit'] });
const lines = createInterface({ input: server.stdout });
try {
  await Promise.race([once(lines,'line'), once(server,'exit').then(() => {throw Error('startup failed');})]);
  const { items, versionId, generation, snapshot } = agent('feedback', 'list', '--open');
  const move = items.find(i => i.text === '地面向右快一点');
  const keep = items.find(i => i.text === '第一跳高度别变');
  const { frame } = agent('feedback', 'show', String(move.number), '--evidence');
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
  const { workspace, applied: { batchId, epoch } } = agent('claim', '--base', versionId, '--snapshot', snapshot,
    '--generation', String(generation), '--items', [move,keep].map(i => i.number+'@'+i.rev).join(','), '--op', randomUUID());
  const file = path.join(workspace, 'game/src/App.tsx');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('direction * 300',
    'direction > 0 && previous.player.grounded && !jump ? 360 : direction * 300'));
  const plan = path.join(root, 'comparison-' + randomUUID() + '.json');
  fs.writeFileSync(plan, JSON.stringify({items: [move,keep].map(({feedbackId,revisionId},i) => ({
    feedbackId, revisionId, targetStep, assertion:'reachedTarget', mode:i ? 'regression' : 'repair',
    checks:i ? [{ at:'last',field:'/store/jumps',equals:1 },{ at:'last',field:'/store/score',equals:6 },
      landing] :
      [{ at:move.anchor.step,field:'/store/player/x',equals:expected },apex],
  }))}));
  const batch = ['--batch', batchId, '--epoch', String(epoch)];
  const { applied: { verificationId, report } } = agent('verify', ...batch, '--plan', plan, '--op', randomUUID());
  assert.equal(report.items.length, 2);
  assert(report.items.every(i => i.clipDigest && i.evidence && i.verification === 'verified'));
  const { applied } = agent('candidate','submit',...batch,'--verification',verificationId,'--op',randomUUID());
  assert.equal(applied.members.length, 2);
  assert.equal(agent('feedback','list','--open').items.length, 4);
  assert.equal(agent('status').versionId, versionId);
  console.log('Original input clips verified on one candidate', { step:move.anchor.step, before:frame.store.player.x,
    expected, targetStep, apex, remaining:4 });
} finally {
  lines.close();
  server.kill('SIGTERM');
}
