import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultTestDirectory } from './browser-harness.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const output = path.resolve(option('--out', '.artifacts/playtest-cli-hit'));
const godot = option('--godot');
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 120_000 });
const check = (...args) => {
  const result = run(...args);
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.ok, true, result.stdout);
  return receipt;
};
const digest = async filename => createHash('sha256').update(await readFile(filename)).digest('hex');
await mkdir(output, { recursive: true });

const project = JSON.parse(await readFile(path.join(site, 'playtest/native-template.json'), 'utf8'));
project.files['/src/start.ts'] = `import { Button, Control, Vector2, type Node } from 'godot';
import { mountCounter } from './mount-counter';
import type { PlaytestEntry, PlaytestObject } from './Playtest';

export function start({ mount, entry }: { mount: Node; entry?: PlaytestEntry }) {
  const counter = mountCounter(mount);
  const add = (name: string, filter: Control.MouseFilter) => {
    const button = new Button();
    button.set_name(name);
    button.size = new Vector2(32, 32);
    button.mouse_filter = filter;
    mount.add_child(button);
    return button;
  };
  add('Back', Control.MouseFilter.MOUSE_FILTER_STOP);
  const front = add('Front', Control.MouseFilter.MOUSE_FILTER_STOP);
  add('PassThrough', Control.MouseFilter.MOUSE_FILTER_IGNORE);
  const paint = () => { front.visible = counter.reader.getSnapshot().count === 0; };
  const unsubscribe = counter.reader.subscribe(paint);
  counter.present = paint;
  paint();

  const channel = entry?.bindPlaytest?.(value => { counter.playtest.command(value); });
  if (channel) counter.publish = value => channel.emit(value as PlaytestObject);
  counter.playtest.ready({ pause: false });
  channel?.ready();
  return unsubscribe;
}
`;
const projectFile = path.join(output, 'project.json');
const input = path.join(output, 'steps.json');
const recording = path.join(output, 'hits.godotrecord');
await writeFile(projectFile, JSON.stringify(project));
await writeFile(input, JSON.stringify({ steps: [
  { steps: 1 }, { steps: 1, input: [{ action: 'increment', pressed: true }] },
] }));
check('record', projectFile, '--site', site, '--input', input, '--out', recording);
const original = await digest(recording);
const [first] = check('frame', 'list', recording, '--from', '1', '--to', '1').items;
assert.equal(run('frame', 'hit', recording, '--point', '0.5,1').status, 1);

const backends = godot ? [[], ['--godot', godot]] : [[]];
let rejected;
if (process.argv.includes('--expect-unavailable')) {
  const manifest = JSON.parse(await readFile(path.join(site, 'manifest.json'), 'utf8'));
  assert.equal(manifest.runtimeProfile, 'engine-2d-v1');
  assert.equal(manifest.runtime.abi.playtest, 1);
  assert.equal(manifest.runtime.abi.gameProbe, undefined);
  const attempt = run('frame', 'hit', recording, '--frame-id', first.frameId, '--point', '0.02,0.02');
  assert.equal(attempt.status, 1, attempt.error?.message ?? attempt.stdout);
  const reason = JSON.parse(attempt.stderr);
  assert.equal(reason.ok, false);
  assert.equal(reason.code, 'E_PLAYTEST');
  assert.match(reason.error, /viewport hit support: unsupported(?:\n|$)/);
  rejected = { backend: 'web', reason: 'unsupported', exitCode: attempt.status };
  backends.shift();
}
const plan = path.join(output, 'plan.json');
const at = { frameId: first.frameId }, field = '/count';
await writeFile(plan, JSON.stringify([
  { taskId: 'saved', op: 'query', at, field },
  { taskId: 'live', op: 'hit', at, field, point: { x: 0.02, y: 0.02 } },
]));
const planned = run('frame', 'plan', recording, '--plan-file', plan, '--compat');
assert.equal(planned.status, 0, planned.error?.message ?? planned.stderr);
const mixed = JSON.parse(planned.stdout);
const [saved, live] = mixed.results;
assert.equal(saved.frameId, first.frameId);
assert.equal(saved.value, 0);
assert.equal(live.frameId, first.frameId);
assert.equal(live.step, 1);
assert.equal(live.timeline, 'original');
if (rejected) {
  assert.deepEqual(mixed.failures, ['live']);
  assert.match(live.error.message, /viewport hit support: unsupported/);
} else {
  assert.equal(mixed.ok, true, JSON.stringify(mixed));
  assert(live.runId);
  assert.match(live.hit.target.path, /\/Front$/);
  assert.equal(live.runtimeStore.field, field);
  assert.equal(live.runtimeStore.found, true);
  assert.equal(live.runtimeStore.value, saved.value);
  assert(Number.isSafeInteger(live.runtimeStore.storeRevision));
}
const hits = [];
for (const backend of backends) {
  const before = check('frame', 'hit', recording, '--frame-id', first.frameId, '--point', '0.02,0.02', ...backend);
  assert.equal(before.frameId, first.frameId);
  assert.equal(before.step, 1);
  assert.match(before.target.path, /\/Front$/);
  assert.equal(before.target.type, 'Button');
  const after = check('frame', 'hit', recording, '--point', '0.02,0.02', ...backend);
  assert.equal(after.step, 2);
  assert.match(after.target.path, /\/Back$/);
  const miss = check('frame', 'hit', recording, '--point', '0.9,0.9', ...backend);
  assert.equal(miss.target, null);
  hits.push({ backend:backend.length ? 'native' : 'web', before, after, miss });
  console.log(JSON.stringify({ before, after, miss }));
}
assert.equal(await digest(recording), original);
await writeFile(path.join(output, 'result.json'), JSON.stringify({ hits, mixed, rejected, sourceUnchanged:true }, null, 2) + '\n');
