import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { approvedPlaytestBuild, approvedPlaytestContract, playtestApprovalsPath } from '../src/playtest-approval.ts';
import { buildPlaytestApprovals } from './build-playtest-approvals.mjs';

const site = { candidateId:'c', descriptorHash:'d', releaseId:'r' };
const approved = { buildKey:'b', artifactId:'a', variant:'pack-set', template:'counter' };
const build = { ...site, buildKey:'b', artifactId:'a', artifactSet:{} };

test('the host must approve the exact release, actual build, artifact and pack variant', () => {
  assert.deepEqual(approvedPlaytestBuild([approved], site, build), { ...site, ...approved });
  for (const key of Object.keys(build)) {
    assert.equal(approvedPlaytestBuild([approved], site, { ...build, [key]:undefined }), undefined, key);
  }
  for (const list of [undefined, null, {}, [], [{ ...approved, template:'other' }]])
    assert.equal(approvedPlaytestBuild(list, site, { ...build, continuation: approved }), undefined);
});

test('admitted templates must also have compatible input, storage and checkpoint support', () => {
  const keyboard = { stateVersion:'counter-v1', checkpointTakeover:true, checkpointInPlace:true };
  const pointer = { ...keyboard, stateVersion:'pointer-save-v1', pointers:true, storage:true };
  assert(approvedPlaytestContract('pointer', pointer));
  assert(approvedPlaytestContract('counter', keyboard));
  for (const extra of [{ storage:true }, { pointers:true }, { checkpointInPlace:false }, { checkpointTakeover:false }, pointer])
    assert(!approvedPlaytestContract('counter', { ...keyboard, ...extra }));
  for (const extra of [{ storage:false }, { pointers:false }, { checkpointTakeover:false }, keyboard])
    assert(!approvedPlaytestContract('pointer', { ...pointer, ...extra }));
});

test('shell refresh removes approvals when a site no longer targets full debug', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'playtest-site-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  await mkdir(join(dir, 'playtest'));
  const file = join(dir, playtestApprovalsPath);
  for (const target of ['template_release', 'template_debug']) {
    await writeFile(file, JSON.stringify([approved]));
    await writeFile(join(dir, 'engine-release.json'), JSON.stringify({runtimeProfile:'other', execution:{executionModel:'window'}}));
    await buildPlaytestApprovals(dir, target);
    await assert.rejects(access(file), {code:'ENOENT'});
  }
});
