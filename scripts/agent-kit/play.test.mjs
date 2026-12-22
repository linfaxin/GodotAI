import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { packProject } from '@godot-js/project-tools/pck';
import { PLAYTEST_SCHEMA_VERSION, playtestDigest } from '@godot-js/engine/playtest/archive';
import { createPortableFixture, frame, hash } from '../../packages/engine/test/fixtures/portable-record.mjs';
import { runProjectPlaytests } from '../playtest-project-tests.mjs';
import { adaptPlaytestDatabase } from '../playtest-sqlite.mjs';

// The test CLI substitutes capture and verification only. Use the real report
// writer, SQLite archive, PCK reader, bundle-player command and both HTTP servers.
if (process.argv[1] === import.meta.filename && ['test', 'record'].includes(process.argv[2])) {
  const scenario = process.env.SCENARIO;
  let archive, db;
  async function record(project, { out: file }) {
    assert.equal(project, path.resolve('game'));
    if (scenario === 'interrupt' && file.endsWith('/jump.godotrecord')) {
      // Like recordPlaytest, return an interrupted receipt instead of exiting on SIGTERM.
      const timeout = setTimeout(() => process.exit(2), 10000);
      const stopped = once(process, 'SIGTERM');
      console.error('recording ' + process.pid);
      const [signal] = await stopped;
      clearTimeout(timeout);
      return { ok: false, reason: 'signal-interrupted', signal, committedThrough: 0 };
    }
    if (scenario === 'report-error') throw Error('E_WORKER_START');
    const artifactId = file.endsWith('/speed.godotrecord') ? 'b'.repeat(64) : hash;
    const engineVersion = scenario === 'wrong-pck' ? [4, 6, 1] : [4, 8, 0];
    const { pack } = packProject(new Map([['main.tscn', Buffer.from('fixture')]]), { engineVersion });
    const sha = await playtestDigest(pack);
    db = new DatabaseSync(file);
    archive = await createPortableFixture(adaptPlaytestDatabase(db), PLAYTEST_SCHEMA_VERSION, {
      artifactId, initial: frame(0, { jumps: 0 }), packs: [sha],
      compiled: { buildKey: hash, artifactId, engineReleaseId: hash, packSha256: sha },
    });
    await archive.addAsset({ path: 'packs/' + sha + '.pck', sha256: sha, bytes: pack });
    for (let i = 1; i <= 5; i++)
      archive.append('original', [frame(i, { jumps: scenario === 'assertion' && i === 1 ? 0 : 1, jumpHeld: i < 5 })]);
    archive.finish('original', 'complete');
    return { ok: scenario !== 'capture', artifactId, committedThrough: scenario === 'empty' ? 0 : 5 };
  }
  if (process.argv[2] === 'record') {
    const [, , , game, , entry, , site, , input, , out] = process.argv;
    assert.equal(entry, 'src/start.ts');
    assert.equal(input, path.join(site, '../tools/node_modules/@godot-js/playtest/examples/jump.json'));
    await record(path.resolve(game), { out });
    db.close();
    process.exit(0);
  }
  const [, , , filename, , site, , out] = process.argv;
  assert.equal(filename, 'tests/jump.json');
  assert.equal(site, path.join(process.env.TMPDIR, 'kit/site'));
  if (scenario === 'missing-report') {
    console.error('E_CLI_FAILURE');
    process.exit(1);
  }
  const report = await runProjectPlaytests(filename, {
    out, record,
    async withSnapshot(file, use) {
      try { await use(file, archive); }
      finally { db.close(); }
    },
    execute: async (_op, file) => ({ ok: scenario !== 'replay' && !file.endsWith('/coin.godotrecord') }),
  });
  if (scenario === 'missing-archive') await rm(path.join(out, 'jump.godotrecord'));
  process.exit(report.ok ? 0 : 1);
}

async function launch(t, scenario, prepare = async () => {}) {
  const root = await mkdtemp(path.join(tmpdir(), '试玩 #'));
  const tools = path.join(root, 'kit/tools'), cwd = path.join(root, 'my game');
  const bin = path.join(tools, 'node_modules/.bin');
  await mkdir(bin, { recursive: true });
  await mkdir(path.join(tools, 'node_modules/@godot-js'), { recursive: true });
  await symlink(path.resolve(import.meta.dirname, '../../packages/engine'), path.join(tools, 'node_modules/@godot-js/engine'));
  await symlink(path.resolve(import.meta.dirname, '../..'), path.join(tools, 'node_modules/@godot-js/playtest'));
  await copyFile(path.join(import.meta.dirname, 'play.mjs'), path.join(tools, 'play.mjs'));
  await writeFile(path.join(tools, 'site.mjs'), 'export async function validateSite() {}');
  await writeFile(path.join(bin, 'godotai-playtest'), `#!/bin/sh
if [ "$1" = "test" ] || [ "$1" = "record" ]; then exec "${process.execPath}" "${import.meta.filename}" "$@"; fi
exec "${process.execPath}" "${path.resolve(import.meta.dirname, '../playtest-archive.mjs')}" "$@"
`, { mode: 0o755 });
  await mkdir(path.join(cwd, 'game/src'), { recursive: true });
  if (scenario !== 'quick') {
    await mkdir(path.join(cwd, 'tests'));
    await copyFile(path.join(import.meta.dirname, 'starter/tests/jump.json'), path.join(cwd, 'tests/jump.json'));
  }
  await prepare(cwd);
  const args = [path.join(tools, 'play.mjs')];
  if (scenario === 'quick') args.push('--quick');
  const child = spawn(process.execPath, args, {
    cwd, env: { ...process.env, TMPDIR: root, SCENARIO: scenario }, timeout: 90000,
  });
  const ready = Promise.withResolvers();
  const done = once(child, 'close').then(([code]) => { ready.resolve(); return code; });
  t.after(async () => {
    child.kill('SIGTERM');
    await done;
    await rm(root, { recursive: true, force: true });
  });
  let log = '';
  for (const output of [child.stdout, child.stderr]) output.setEncoding('utf8').on('data', data => {
    log += data;
    const match = log.match(scenario === 'interrupt' ? /recording (\d+)\n/ : /玩家页 (http:\/\/127\.0\.0\.1:\d+\/)\n/);
    if (match) ready.resolve(match[1]);
  });
  const address = await ready.promise;
  return { address, log, child, done };
}

for (const scenario of ['pass', 'assertion', 'quick']) test('local player — ' + scenario, async t => {
  const { address, child, log, done } = await launch(t, scenario);
  assert.ok(address, log);
  if (scenario === 'assertion') assert.match(log, /jump 第 1 步 \/store\/jumps 实际值 0/);
  const { previewBase, version } = await (await fetch(address + 'launch.json')).json();
  assert.equal(version, 1);
  assert.match(previewBase, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  assert.notEqual(address, previewBase);
  for (const [url, origin] of [[address, previewBase], [previewBase + 'preview.html', address]]) {
    const allowed = new URL(origin).origin;
    const response = await fetch(url, { headers: { Origin: allowed } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), allowed);
    assert.equal((await fetch(url, { headers: { Origin: 'https://foreign.example' } })).status, 403);
    assert.equal((await fetch(url, { headers: { Origin: 'null' } })).status, 403);
    assert.equal((await fetch(origin + 'jump.godotrecord')).status, 404);
  }
  child.kill('SIGINT');
  assert.equal(await done, scenario === 'assertion' ? 1 : 0);
  await assert.rejects(fetch(address));
  await assert.rejects(fetch(previewBase));
  const run = log.match(/本轮结果 (.+)\n/)[1];
  if (scenario === 'quick') {
    assert.match(log, /跳过重演和断言/);
    assert.doesNotMatch(log, /测试通过/);
    await assert.rejects(lstat(path.join(run, 'test/result.json')), { code: 'ENOENT' });
  } else assert.ok((await lstat(path.join(run, 'test/result.json'))).isFile());
});

for (const scenario of ['missing-report', 'report-error', 'missing-archive', 'capture', 'replay', 'empty', 'wrong-pck'])
  test('stops before playing — ' + scenario, async t => {
    const { address, log, done } = await launch(t, scenario);
    assert.equal(address, undefined, log);
    assert.equal(await done, 1, log);
    assert.match(log, {
      'missing-report': /E_CLI_FAILURE[\s\S]*result\.json/, 'report-error': /jump 运行失败 E_WORKER_START/,
      'missing-archive': /jump\.godotrecord/,
      'wrong-pck': /PCK.*4\.6\.1/, capture: /jump 运行失败/, replay: /jump 运行失败/, empty: /无有效录制帧/,
    }[scenario]);
    if (scenario === 'wrong-pck') {
      const run = log.match(/本轮结果 (.+)\n/)[1];
      const { previewBase } = JSON.parse(await readFile(path.join(run, 'web/player/launch.json')));
      await assert.rejects(fetch(previewBase));
    }
  });

test('quick play without tests still checks the game before recording', async t => {
  const { log, done } = await launch(t, 'quick', cwd => writeFile(path.join(cwd, 'game/.env'), ''));
  assert.equal(await done, 1, log);
  assert.match(log, /game\/\.env/);
  assert.doesNotMatch(log, /本轮结果/);
});

async function addCase(cwd, name) {
  const manifest = path.join(cwd, 'tests/jump.json');
  const data = JSON.parse(await readFile(manifest));
  data.tests.push({ ...data.tests[0], name });
  await writeFile(manifest, JSON.stringify(data));
}

test('interrupting capture stops the CLI before the next case', async t => {
  const { address: pid, child, done, log } = await launch(t, 'interrupt', cwd => addCase(cwd, 'after_stop'));
  assert.ok(pid, log);
  child.kill('SIGINT');
  assert.equal(await done, 1);
  assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' });
  const run = log.match(/本轮结果 (.+)\n/)[1];
  const report = JSON.parse(await readFile(path.join(run, 'test/result.json')));
  assert.equal(report.ok, false);
  assert.deepEqual(report.tests.map(test => test.name), ['jump']);
  assert.equal(report.tests[0].capture.reason, 'signal-interrupted');
});

for (const [scenario, name, expected] of [
  ['second replay failure', 'coin', /coin 运行失败/],
  ['mixed builds', 'speed', /不同构建.*重新运行/],
]) test('stops before preview on ' + scenario, async t => {
  const { address, done, log } = await launch(t, scenario, cwd => addCase(cwd, name));
  assert.equal(address, undefined, log);
  assert.equal(await done, 1, log);
  assert.match(log, expected);
  assert.doesNotMatch(log, /jump 运行失败/);
});

test('missing assertion frame stops playback', async t => {
  const { address, done, log } = await launch(t, 'pass', async cwd => {
    const manifest = path.join(cwd, 'tests/jump.json');
    const data = JSON.parse(await readFile(manifest));
    data.tests[0].checks[1].at = 6;
    await writeFile(manifest, JSON.stringify(data));
  });
  assert.equal(address, undefined, log);
  assert.equal(await done, 1, log);
  assert.match(log, /jump 第 6 步/);
  assert.match(log, /录制帧不存在/);
});

for (const name of ['.env', '.env.local', '.npmrc', 'a.godotrecord', 'a.pck', 'link', 'wrong-entry', 'wrong-project'])
  test('rejects ' + name + ' before recording', async t => {
    const { log, done } = await launch(t, 'pass', async cwd => {
      const file = path.join(cwd, 'game/src', name);
      if (name === 'link') return symlink(cwd, file);
      if (name.startsWith('wrong-')) {
        const manifest = path.join(cwd, 'tests/jump.json');
        const source = await readFile(manifest, 'utf8');
        return writeFile(manifest, name === 'wrong-entry'
          ? source.replace('src/start.ts', 'src/other.ts') : source.replace('../game', '../another'));
      }
      await writeFile(file, 'PRIVATE_TOKEN');
    });
    assert.equal(await done, 1, log);
    assert.ok(log.includes(name.startsWith('wrong-') ? 'src/start.ts' : 'game/src/' + name), log);
    assert.doesNotMatch(log, /PRIVATE_TOKEN|本轮结果/);
  });
