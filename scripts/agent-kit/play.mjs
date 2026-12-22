import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstat, mkdtemp, readdir, readFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readPckIndex } from '@godot-js/engine/pck-index';
import { createStaticServer } from '@godot-js/playtest/apps/playground/scripts/serve.mjs';
import { validateSite } from './site.mjs';

const cli = path.join(import.meta.dirname, 'node_modules/.bin/godotai-playtest');
const site = path.resolve(import.meta.dirname, '../site');
const manifest = 'tests/jump.json';
const json = async filename => JSON.parse(await readFile(filename, 'utf8'));

async function checkGame(filename) {
  const stat = await lstat(filename);
  if ((!stat.isDirectory() && !stat.isFile()) || /^\.env(?:\.|$)|^\.npmrc$|\.godotrecord(?:$|[-.])|\.pck$/i.test(path.basename(filename)))
    throw Error('请将 ' + filename + ' 移出游戏目录');
  if (stat.isDirectory()) {
    for (const name of await readdir(filename)) await checkGame(path.join(filename, name));
  }
}

async function checkProject(quick) {
  if (!(await lstat('game')).isDirectory()) throw Error('请在包含 game/ 的工程目录运行，不支持符号链接');
  await checkGame('game');
  if (quick) return;
  if (!(await lstat('tests')).isDirectory() || !(await lstat(manifest)).isFile())
    throw Error('完整测试需要 tests/jump.json，不支持符号链接');
  const { tests } = await json(manifest);
  if (!Array.isArray(tests) || !tests.some(test => test?.name === 'jump')
    || tests.some(test => test?.project !== '../game' || test.entry !== 'src/start.ts'))
    throw Error('tests/jump.json 必须包含 jump，所有用例请指定 ../game 和 src/start.ts');
}

const stop = new AbortController();
for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => stop.abort());

async function playtest(...args) {
  stop.signal.throwIfAborted();
  // A package manager's .bin entry can be a shell wrapper. Stop its whole group.
  const child = spawn(cli, args, { detached: true, stdio: ['ignore', args[0] === 'record' ? 'inherit' : 'ignore', 'inherit'] });
  const terminate = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGTERM');
  };
  stop.signal.addEventListener('abort', terminate);
  try {
    const [code, signal] = await once(child, 'close');
    stop.signal.throwIfAborted();
    if (signal) throw Error('godotai-playtest ' + args[0] + ' 收到 ' + signal);
    return code;
  } finally {
    stop.signal.removeEventListener('abort', terminate);
  }
}

async function runTests(out) {
  const code = await playtest('test', manifest, '--site', site, '--out', out);
  const { tests } = await json(path.join(out, 'result.json'));
  let failed = false;
  const artifacts = new Set();
  for (const { name, capture, replay, checks, archive, error } of tests) {
    if (error || !capture?.ok || !replay?.ok) {
      console.error(name + ' 运行失败', error ?? (capture?.ok ? replay : capture));
      throw Error('本轮测试未正常完成，停止试玩');
    }
    if (!capture.committedThrough) throw Error(name + ' 无有效录制帧');
    if (!capture.artifactId) throw Error(name + ' 缺少构建标识');
    artifacts.add(capture.artifactId);
    if (!(await lstat(archive)).isFile()) throw Error('缺少本轮录制 ' + archive);
    for (const check of checks) {
      if (check.ok) continue;
      console.error(name + ' 第 ' + check.step + ' 步 ' + check.field + ' 实际值 ' + JSON.stringify(check.actual));
      if (!check.frameId) throw Error('断言对应的录制帧不存在');
      failed = true;
    }
  }
  // Each case rebuilds the project, but the player uses only the jump recording.
  if (artifacts.size > 1) throw Error('测试期间工程发生变化，用例来自不同构建。请保存后重新运行。');
  if (!tests.some(test => test.name === 'jump') || code !== Number(failed))
    throw Error('本轮测试未正常完成，停止试玩');
  if (failed) console.error('断言失败，仍可从开局试玩。失败步骤请查看测试报告，退出码为 1。');
  else console.log('测试通过');
  return code;
}

async function checkPlayer(directory) {
  const { version, packs } = await json(path.join(directory, 'launch.json'));
  if (version !== 1 || !Array.isArray(packs) || packs.length !== 1 || !/^[a-f0-9]{64}$/.test(packs[0]))
    throw Error('需要完整归档生成的单 PCK 玩家包');
  const pack = await readFile(path.join(directory, 'packs', packs[0] + '.pck'));
  const { engineVersion } = readPckIndex(pack, { verifyContent: true });
  if (engineVersion.join('.') !== '4.8.0') throw Error('PCK 目标版本应为 4.8.0，实际为 ' + engineVersion.join('.'));
}

const servers = [];
const allowedOrigins = new Set();
async function listen(directory) {
  const server = createStaticServer(directory, { allowedOrigins, isolation: false });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

async function main() {
  const { values: { quick } } = parseArgs({ options: { quick: { type: 'boolean' } } });
  await checkProject(quick);
  await validateSite(site);
  const temp = await realpath(tmpdir());
  if (temp === process.cwd() || temp.startsWith(process.cwd() + path.sep)) throw Error('请将 TMPDIR 设置在工程之外');
  const run = await mkdtemp(path.join(temp, 'godotai-play-'));
  console.log('本轮结果 ' + run);
  const out = path.join(run, 'test'), web = path.join(run, 'web');
  const archive = path.join(quick ? run : out, 'jump.godotrecord');
  let status = 0;
  if (quick) {
    console.log('快速试玩，仅录制 5 步。跳过重演和断言，交付前请去掉 --quick 运行完整测试。');
    const input = path.join(import.meta.dirname, 'node_modules/@godot-js/playtest/examples/jump.json');
    if (await playtest('record', 'game', '--entry', 'src/start.ts', '--site', site, '--input', input, '--out', archive))
      throw Error('快速录制失败，停止试玩');
  } else status = await runTests(out);
  // Reserve the preview port before bundling. Both servers deny all requests until ready.
  const preview = await listen(path.join(web, 'preview'));
  if (await playtest('bundle-player', archive,
    '--include-runtime', '--out', web, '--preview-base', preview + '/')) throw Error('玩家包生成失败');
  await checkPlayer(path.join(web, 'player'));
  const player = await listen(path.join(web, 'player'));
  stop.signal.throwIfAborted();
  allowedOrigins.add(preview);
  allowedOrigins.add(player);
  console.log('玩家页 ' + player + '/');
  console.log('用新隐身窗口打开，选择「关闭录制」并点击「开始试玩」。按 Ctrl+C 停止服务。');
  await once(stop.signal, 'abort');
  return status;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(stop.signal.aborted ? '试玩已中断' : error.message);
  process.exitCode = 1;
} finally {
  for (const server of servers) {
    server.close();
    server.closeAllConnections();
  }
}
