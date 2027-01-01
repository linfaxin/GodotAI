import fs from 'node:fs';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
export function check(ok, code, message = code) {
  if (!ok) throw Object.assign(new Error(message), { code });
}
export const inside = (dir, file) => file === dir || file.startsWith(dir + path.sep);
export function directory(name) {
  fs.mkdirSync(name, { recursive: true, mode: 0o700 });
  return name;
}
function sync(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
export function atomic(file, data) {
  const tmp = path.join(directory(path.dirname(file)), '.' + randomUUID());
  fs.writeFileSync(tmp, Buffer.isBuffer(data) ? data : JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true });
  fs.renameSync(tmp, file);
  sync(path.dirname(file));
}
const roots = ['AGENTS.md', 'game', 'tests'];
const forbidden = /^(?:\.env(?:\..*)?|\.git|\.npmrc|\.ssh|node_modules|credentials(?:\.json)?|id_rsa|.*\.(?:pem|key|pck|godotrecord(?:-.*)?))$/i;
function walk(root, copy) {
  check(fs.lstatSync(root).isDirectory(), 'invalid_root');
  const files = Object.create(null);
  let total = 0, count = 0;
  function visit(rel) {
    const file = path.join(root, rel), to = copy && path.join(copy, rel);
    const st = fs.lstatSync(file);
    check(!forbidden.test(path.basename(file)) && ++count <= 10000, 'unsafe_path', rel);
    if (st.isDirectory()) {
      if (to) fs.mkdirSync(to, { mode: 0o700 });
      for (const child of fs.readdirSync(file).sort()) visit(path.join(rel, child));
      if (to) sync(to);
    } else {
      check(st.isFile() && st.nlink === 1 && (total += st.size) <= 128 * 1024 ** 2, 'unsafe_file', rel);
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const now = fs.fstatSync(fd);
        check(now.dev === st.dev && now.ino === st.ino && now.size === st.size, 'changed_source');
        const bytes = fs.readFileSync(fd);
        files[rel] = hash(bytes);
        if (to) fs.writeFileSync(to, bytes, { flag: 'wx', mode: 0o600, flush: true });
      } finally { fs.closeSync(fd); }
    }
  }
  for (const name of roots) visit(name);
  check(files['game/src/start.ts'] && files['tests/jump.json'] && files['AGENTS.md'], 'missing_project_files');
  if (copy) sync(copy);
  return { files, digest: hash(JSON.stringify(files)) };
}

export function manifest(root) {
  const result = walk(root);
  const tests = json(path.join(root, 'tests/jump.json')).tests;
  check(Array.isArray(tests) && tests.length && tests.length <= 100 && tests.some(t => t.name === 'jump'), 'missing_tests');
  for (const test of tests) {
    check(test.project === '../game' && test.entry === 'src/start.ts' && /^[\w-]{1,50}$/.test(test.name), 'invalid_test');
    for (const ref of [test.input, test.storage]) {
      if (ref === undefined) continue;
      check(typeof ref === 'string' && !path.isAbsolute(ref) && ref.endsWith('.json'), 'invalid_reference');
      const file = path.resolve(root, 'tests', ref);
      check(inside(path.join(root, 'tests'), file) && result.files[path.relative(root, file)], 'outside_tests');
    }
  }
  return result;
}
export function copyProject(source, to, expected) {
  const before = manifest(source).digest;
  check(!expected || before === expected, 'changed_source');
  fs.mkdirSync(to, { mode: 0o700 });
  try {
    const copied = walk(source, to);
    check([copied.digest, manifest(source).digest, manifest(to).digest].every(d => d === before), 'changed_source');
    sync(path.dirname(to));
    return copied;
  } catch (error) {
    fs.rmSync(to, { recursive:true, force:true });
    throw error;
  }
}
export const difference = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => a[k] !== b[k]);

// POSIX rename may replace an empty directory. Require Linux RENAME_NOREPLACE even after a preflight.
let publisher = path.join(import.meta.dirname, 'publish');
function publish(stage, dest) {
  // The Agent Kit ships the executable. Source and standalone Playtest build it only on export.
  if (!fs.existsSync(publisher) && fs.existsSync(new URL('./publish.c', import.meta.url))) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-publisher-'));
    process.once('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
    const { buildPublisher } = createRequire(import.meta.url)('../build-studio-publisher.cjs');
    buildPublisher(path.join(tmp, 'publish'));
    publisher = path.join(tmp, 'publish');
  }
  try {
    execFileSync(publisher, [stage, dest], { env: {}, stdio: 'pipe' });
  } catch (error) {
    check(error.status !== 17, 'exists', '目标目录已存在，未覆盖');
    check(false, 'publish_failed', '无法安全发布到目标目录，请检查配套 Kit、权限和文件系统。' +
      (error.stderr?.toString().trim() || error.code || ''));
  }
}
const exists = name => !!fs.lstatSync(name, { throwIfNoEntry: false });
export function deliver({ home, project, source, identity, request, onPhase = () => {} }) {
  const { opId, destination, versionId, generation } = request;
  check(typeof opId === 'string' && opId && typeof destination === 'string' && path.isAbsolute(destination), 'invalid_export');
  const dest = path.resolve(destination), parent = path.dirname(dest);
  check(fs.realpathSync(parent) === parent && !inside(project, dest) && !inside(home, dest), 'invalid_destination');
  const receipt = path.join(home, 'exports', hash(opId));
  const key = hash(JSON.stringify([destination, versionId, generation]));
  let job = exists(receipt) ? json(receipt) : null;
  if (job) {
    check(job.key === key, 'key_conflict');
  } else {
    check(!exists(dest), 'exists');
    const nonce = randomUUID();
    job = { key, nonce, identity: { ...identity, versionId, generation, nonce } };
    atomic(receipt, job);
    onPhase('intent');
  }
  const stage = path.join(parent, '.studio-' + job.nonce);
  if (!job.ready) {
    check(!exists(stage) && !exists(dest), 'incomplete');
    fs.mkdirSync(stage, { mode: 0o700 });
    copyProject(source, path.join(stage, 'project'), identity.sourceDigest);
    atomic(path.join(stage, 'studio.json'), job.identity);
    sync(parent);
    job.ready = true;
    atomic(receipt, job);
    onPhase('ready');
  }
  function match(dir) {
    const info = path.join(dir, 'studio.json');
    check(fs.lstatSync(dir).isDirectory() && JSON.stringify(fs.readdirSync(dir).sort()) === '["project","studio.json"]'
      && JSON.stringify(fs.readdirSync(path.join(dir,'project')).sort()) === JSON.stringify(roots)
      && fs.lstatSync(info).isFile() && JSON.stringify(json(info)) === JSON.stringify(job.identity)
      && manifest(path.join(dir, 'project')).digest === job.identity.sourceDigest, 'export_changed');
  }
  const replayed=!exists(stage);
  if (!replayed) {
    check(!exists(dest), 'exists');
    match(stage);
    publish(stage, dest);
    onPhase('published');
  }
  check(exists(dest), 'export_missing');
  sync(parent);
  match(dest);
  return { path: dest, replayed };
}
