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
const launch = () => spawn(cli, args, { stdio: ['ignore', 'pipe', 'inherit'] });
function rejected(pattern, extra = []) {
  const result = spawnSync(cli, [...args, ...extra], { encoding: 'utf8', timeout: 30000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, pattern);
}
const listener = net.createServer();
let service;
try {
  fs.cpSync(path.join(kit, 'starter'), project, { recursive: true });
  fs.cpSync(path.join(kit, 'site'), site, { recursive: true });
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
  service = launch();
  const lines = createInterface({ input: service.stdout });
  const [line] = await Promise.race([once(lines, 'line'), once(service, 'exit').then(() => {throw Error('startup failed');})]);
  lines.close();
  const info = JSON.parse(line);
  rejected(/busy/);
  assert.equal(fs.statSync(info.accessFile).mode & 0o077, 0);
  assert.equal((await fetch(info.origin + '/instance')).status, 403);
  console.log('Rejected missing asset, wrong version, occupied port, duplicate service and foreign request');
} finally {
  listener.close();
  if (service && service.exitCode === null) {
    const closed = once(service, 'exit');
    service.kill('SIGTERM');
    await closed;
  }
  fs.rmSync(base, { recursive: true, force: true });
}
