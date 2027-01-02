// Check an unpacked Kit. All mutations target a disposable copy.
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import os from 'node:os';

const kit = path.resolve(process.argv[2]);
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-preflight-'));
const cli = path.join(kit, 'tools/node_modules/.bin/godotai-studio');
const project = path.join(base, 'sample');
const state = path.join(base, 'state');
const site = path.join(base, 'site');
const args = ['start', '--project', project, '--site', site, '--state', state, '--json'];
let service;
async function launch(...extra) {
  service = spawn(cli, [...args, ...extra], { stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = createInterface({ input: service.stdout });
  const [line] = await Promise.race([
    once(lines, 'line'),
    once(service, 'exit').then(([code, signal]) => { throw Error('Studio exited before startup: ' + (signal ?? code)); }),
  ]);
  lines.close();
  return JSON.parse(line);
}
function rejected(pattern, extra = []) {
  const result = spawnSync(cli, [...args, ...extra], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, pattern);
}
const listener = net.createServer();
try {
  fs.cpSync(path.join(kit, 'starter'), project, { recursive: true });
  fs.cpSync(path.join(kit, 'site'), site, { recursive: true });
  rejected(/invalid_option/, ['--resume','--demo']);
  rejected(/invalid_option/, ['--resume','--new-project']);
  rejected(/incomplete/, ['--resume']);
  assert(!fs.existsSync(state));
  const asset = path.join(site, 'preview.js');
  fs.renameSync(asset, asset + '.bak');
  rejected(/invalid_asset/);
  fs.renameSync(asset + '.bak', asset);
  const descriptor = path.join(site, 'engine-release.json');
  const data = fs.readFileSync(descriptor);
  const release = JSON.parse(data);
  release.engine.version = '4.7.stable';
  fs.writeFileSync(descriptor, JSON.stringify(release));
  rejected(/Expected Godot 4\.8/);
  fs.writeFileSync(descriptor, data);
  assert(!fs.existsSync(state));
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  rejected(/EADDRINUSE/, ['--port', String(listener.address().port)]);
  const info = await launch('--new-project');
  rejected(/busy/);
  rejected(/busy/, ['--new-project']);
  rejected(/busy/, ['--resume']);
  assert.equal(fs.statSync(info.accessFile).mode & 0o077, 0);
  assert.equal((await fetch(info.origin + '/instance')).status, 403);
  const closed = once(service, 'exit');
  service.kill('SIGTERM');
  await closed;
  const home = path.dirname(info.accessFile);
  const database = path.join(home, 'project.sqlite');
  const endpoint = path.join(home, 'endpoint.json');
  const initial = path.join(home, 'initial.json');
  const db = fs.readFileSync(database);
  const original = fs.readFileSync(endpoint);
  // Moving a project leaves its history at the original path.
  fs.renameSync(project, project + '.old');
  fs.cpSync(path.join(kit, 'starter'), project, { recursive: true });
  fs.appendFileSync(path.join(project, 'game/src/start.ts'), '\n// different game\n');
  rejected(/history_exists/, ['--new-project']);
  fs.renameSync(project, project + '.new');
  fs.renameSync(project + '.old', project);
  args.push('--resume');
  const wrongRoot = path.join(base, 'other');
  rejected(/incomplete/, ['--state', wrongRoot]);
  assert(!fs.existsSync(wrongRoot));
  for (const name of ['initial.json', 'endpoint.json']) {
    const file = path.join(home, name);
    fs.renameSync(file, file + '.backup');
    rejected(/incomplete/);
    assert(!fs.existsSync(file));
    fs.renameSync(file + '.backup', file);
  }
  fs.writeFileSync(endpoint, JSON.stringify({ ...JSON.parse(original), project: base }));
  rejected(/wrong_project/);
  fs.writeFileSync(endpoint, original);
  fs.renameSync(database, database + '.backup');
  rejected(/incomplete/);
  assert(!fs.existsSync(database));
  fs.writeFileSync(database, '');
  rejected(/incomplete/);
  assert.equal(fs.statSync(database).size, 0);
  fs.renameSync(database + '.backup', database);
  fs.writeFileSync(endpoint, JSON.stringify({ ...JSON.parse(original), historyId: crypto.randomUUID() }));
  rejected(/unknown_history/);
  fs.writeFileSync(endpoint, original);
  const prior = fs.readFileSync(initial);
  fs.writeFileSync(initial, JSON.stringify({ ...JSON.parse(prior), kitId: 'wrong' }));
  rejected(/kit_mismatch/);
  fs.writeFileSync(initial, prior);
  const blocker = net.createServer();
  blocker.listen(Number(new URL(info.origin).port), '127.0.0.1');
  await once(blocker, 'listening');
  try { rejected(/EADDRINUSE/); } finally { blocker.close(); }
  assert.deepEqual(fs.readFileSync(database), db);
  assert.deepEqual(fs.readFileSync(endpoint), original);
  fs.unlinkSync(path.join(home, 'lock.sqlite'));
  assert.deepEqual(await launch(), info);
  rejected(/busy/);
  console.log('Fresh start, path reuse, duplicate, missing history, wrong identity, port conflict and lock recreation passed');
} finally {
  listener.close();
  if (service && service.exitCode === null && !service.signalCode) {
    const closed = once(service, 'exit');
    service.kill('SIGTERM');
    await closed;
  }
  fs.rmSync(base, { recursive: true, force: true });
}
