// Copied to the isolated npm consumer. Only built-ins, the installed CLI and the supplied site are available.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const [site, out] = process.argv.slice(2);
const kit = path.resolve('node_modules/@godot-js/playtest');
const cli = path.resolve('node_modules/.bin/godotai-playtest');
const read = file => readFile(path.join(kit, file), 'utf8');
const guide = await read('README.md');
const example = name => path.join(kit, 'examples', name + '.json');
function invoke(args, expected = 0) {
  const result = spawnSync(cli, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, JSON.stringify(args) + '\n' + result.stdout + result.stderr);
  return result.stdout;
}
const run = (...args) => JSON.parse(invoke(args));
const help = invoke(['help']);
for (const text of [guide, help]) {
  assert.doesNotMatch(text, /scripts\/playtest-archive\.mjs/);
  assert.match(text, /godotai-playtest (?:help|record)/);
}
await mkdir(out);
// Keep the existing parity examples and their expected end positions independent.
const start = path.join(out, 'start.godotrecord');
const created = run('create', path.join(site, 'playtest/counter-template.json'), '--site', site, '--out', start);
assert.equal(created.step, 0);
assert.equal(run('frame', 'query', start, '--step', '0', '--field', '/count').value, 0);
assert.equal(run('frame', 'screenshot', start, '--out', path.join(out, 'start.png')).frameId, created.frameId);
assert.equal(run('frame', 'hit', start, '--point', '0.02,0.02').frameId, created.frameId);
assert.equal(run('step', start, '--expect-head', '0', '--input', example('counter')).committedThrough, 2);
assert.equal(run('frame', 'query', start, '--step', '2', '--field', '/count').value, 1);
assert.equal(run('frame', 'query', start, '--frame-id', created.frameId, '--field', '/count').value, 0);

const reports = {};
for (const [name, template] of [['counter', 'counter-template'], ['jump', 'template'], ['pointer', 'pointer-template']]) {
  assert(guide.includes('playtest/' + template + '.json') && guide.includes('/' + name + '.json'));
  const archive = path.join(out, name + '.godotrecord');
  const capture = run('record', path.join(site, 'playtest', template + '.json'), '--site', site,
    '--input', example(name), '--out', archive);
  const query = (step, field) => run('frame', 'query', archive, '--step', String(step), '--field', field);
  const report = { capture };
  reports[name] = report;
  if (name === 'counter') {
    report.step = run('step', archive, '--expect-head', '2', '--input', example(name));
    const count = query(4, '/count');
    const miss = path.join(out, 'miss.json');
    await writeFile(miss, JSON.stringify({ steps: [{ steps: 2, until: { path: '/count', equals: 99 } }] }));
    report.miss = JSON.parse(invoke(['step', archive, '--expect-head', '4', '--input', miss], 1));
    assert(report.miss.committedFrameId, 'Missing frame ID on failed wait');
    report.queries = [count, run('frame', 'query', archive, '--frame-id', report.miss.committedFrameId, '--field', '/count')];
  } else if (name === 'jump') {
    report.queries = [query(4, '/jumpHeld'), query(5, '/jumpHeld')];
  } else {
    report.queries = [query(3, '/count'), query(4, '/count')];
  }
  report.replay = run('verify', archive);
}
await writeFile(path.join(out, 'result.json'), JSON.stringify(reports, null, 2) + '\n', { flag: 'wx' });
