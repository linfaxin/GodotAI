import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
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
  if (channel) counter.publish = value => {
    const event = value as PlaytestObject;
    // Deliberate capture-only presentation bug. Store and replay still agree.
    if (event.kind === 'ack' && event.command === 'capture-step' && counter.reader.getSnapshot().count === 2)
      front.visible = true;
    return channel.emit(event);
  };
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
const props = [{ path: '/root/PlaygroundEngineBootstrap/Front', property: 'visible' }];
const joint = { taskId: 'joint', op: 'hit-render', at, point: { x: 0.02, y: 0.02 }, render: { tree: { depth: 4 }, props } };
await writeFile(plan, JSON.stringify([
  { taskId: 'saved', op: 'query', at, field },
  { taskId: 'live', op: 'hit', at, field, point: { x: 0.02, y: 0.02 } },
  { ...joint, field: '' },
]));
const planned = run('frame', 'plan', recording, '--plan-file', plan, '--compat');
assert.equal(planned.status, 0, planned.error?.message ?? planned.stderr);
const mixed = JSON.parse(planned.stdout);
const [saved, live, front] = mixed.results;
assert.equal(saved.frameId, first.frameId);
assert.equal(saved.value, 0);
assert.equal(live.frameId, first.frameId);
assert.equal(live.step, 1);
assert.equal(live.timeline, 'original');
if (rejected) {
  assert.deepEqual(mixed.failures, ['live', 'joint']);
  assert.match(live.error.message, /viewport hit support: unsupported/);
  assert.match(front.error.message, /unsupported/);
} else {
  assert.equal(mixed.ok, true, JSON.stringify(mixed));
  assert(live.runId);
  assert.match(live.hit.target.path, /\/Front$/);
  assert.equal(live.runtimeStore.field, field);
  assert.equal(live.runtimeStore.found, true);
  assert.equal(live.runtimeStore.value, saved.value);
  assert(Number.isSafeInteger(live.runtimeStore.storeRevision));
  assert.equal(front.hit.target.path, props[0].path);
  assert.equal(front.render.run.runId, front.runId);
  assert.equal(front.render.step, live.step);
  assert.equal(front.render.tree.truncated, false);
  assert.equal(front.render.properties[0].value, true);
  assert.deepEqual(front.runtimeStore.value, { count: 0 });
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
const checks = [];
let edges;
if (!rejected) {
  const copy = path.join(output, 'checked.godotrecord'), propsFile = path.join(output, 'props.json');
  await writeFile(plan, JSON.stringify([
    { ...joint, taskId: 'third', point: { x: 1 / 3, y: 1 / 3 } },
    { ...joint, taskId: 'inside', point: { x: 0.999999, y: 0 } },
    { ...joint, taskId: 'rounded', point: { x: 0.9999999999999999, y: 0 } },
    { taskId: 'offline', op: 'query', at, field },
  ]));
  const edgeRun = run('frame', 'plan', recording, '--plan-file', plan);
  assert.equal(edgeRun.status, 0, edgeRun.stderr);
  edges = JSON.parse(edgeRun.stdout);
  assert.deepEqual(edges.failures, ['rounded'], edgeRun.stdout);
  const [third, inside, rounded, offline] = edges.results;
  assert.equal(third.hit.point.x, Math.fround(Math.fround(1 / 3) * third.hit.viewport.x));
  assert.equal(inside.hit.target, null);
  assert.match(rounded.error.message, /not_ready|root viewport position/);
  assert.equal(offline.value, 0);
  await copyFile(recording, copy);
  await writeFile(propsFile, JSON.stringify(props));
  const step = async (steps, through, expected, { args = [], exitCode = expected === 'match' ? 0 : 1 } = {}) => {
    await writeFile(input, JSON.stringify({ steps }));
    const response = run('step', copy, '--input', input, '--check-render', '--render-props', propsFile, ...args);
    assert.equal(response.status, exitCode, response.error?.message ?? response.stderr);
    const receipt = JSON.parse(response.stdout);
    assert.equal(receipt.committedThrough, through);
    assert.equal(receipt.renderCheck.step, through);
    assert.equal(receipt.renderCheck.status, expected, response.stdout);
    assert(receipt.renderCheck.replayRunId && receipt.renderCheck.replayRunId !== receipt.run.runId);
    const head = check('frame', 'list', copy, '--from', String(through), '--to', String(through)).items[0];
    assert.equal(receipt.committedFrameId, head.frameId);
    assert.equal(receipt.committedRevision, JSON.parse(run('inspect', copy).stdout).revision);
    checks.push(receipt);
    return receipt;
  };
  await step([{ steps: 4 }], 5, 'match', { args: ['--frame-id', first.frameId] });
  const branched = path.join(output, 'long-branch.godotrecord');
  await writeFile(input, JSON.stringify({ steps: [{ steps: 51 }] }));
  check('branch', recording, '--step', '1', '--name', 'probe', '--input', input, '--out', branched);
  await writeFile(input, JSON.stringify({ steps: [{ steps: 4 }] }));
  const branchDraw = check('step', branched, '--timeline', 'probe', '--expect-head', '52', '--input', input,
    '--check-render', '--render-props', propsFile);
  assert.equal(branchDraw.renderCheck.step, 56);
  assert.equal(branchDraw.renderCheck.status, 'match');
  assert.notEqual(branchDraw.renderCheck.replayRunId, branchDraw.run.runId);
  checks.push(branchDraw);
  const replaced = await step([{ steps: 2 }], 3, 'match', { args: ['--frame-id', first.frameId] });
  assert.equal(replaced.frameId, first.frameId);
  assert.notEqual(replaced.committedFrameId, first.frameId);
  const increment = [{ action: 'increment', pressed: true }, { action: 'increment', pressed: false }];
  const appended = await step([{ steps: 1, input: increment }], 4, 'match');
  assert.equal(appended.frameId, undefined);
  assert.notEqual(appended.committedRevision, replaced.committedRevision);

  await writeFile(plan, JSON.stringify([{ ...joint, at: { frameId: appended.committedFrameId }, field }]));
  const [back] = check('frame', 'plan', copy, '--plan-file', plan, '--revision', appended.committedRevision).results;
  assert.match(back.hit.target.path, /\/Back$/);
  assert.equal(back.render.properties[0].value, false);
  assert.equal(back.runtimeStore.value, 1);

  const mismatch = await step([{ steps: 1, input: increment }], 5, 'mismatch');
  assert.equal(mismatch.ok, true);
  assert.deepEqual(mismatch.renderCheck.differences, [{ kind: 'property', path: props[0].path + ':visible' }]);
  await writeFile(propsFile, JSON.stringify([{ path: '/root/Missing', property: 'visible' }]));
  const miss = await step([{ steps: 1 }], 6, 'unavailable');
  assert.equal(miss.ok, true);
  assert.equal(miss.renderCheck.reason, 'property-coverage');
  assert.equal(check('frame', 'query', copy, '--step', '6', '--field', field).value, 2);
  await writeFile(input, JSON.stringify({ steps: [{ steps: 1 }] }));
  const trial = check('step', copy, '--dry-run', '--from', '0', '--input', input, '--check-render');
  assert.equal(trial.renderCheck.status, 'match');
  assert.equal(trial.committedThrough, 1);
  assert.equal(trial.committedRevision, JSON.parse(run('inspect', copy, '--dry-run').stdout).revision);
  assert.equal(miss.committedRevision, JSON.parse(run('inspect', copy).stdout).revision);
  checks.push(trial);
  await writeFile(input, JSON.stringify({ steps: [{ steps: 1, until: { path: field, equals: 9 } }, { steps: 8 }] }));
  const stopped = run('step', copy, '--dry-run', '--input', input, '--check-render');
  assert.equal(stopped.status, 1);
  const partial = JSON.parse(stopped.stdout);
  assert.equal(partial.reason, 'state-condition-not-met');
  assert.equal(partial.committedThrough, 2);
  assert.equal(partial.renderCheck.status, 'unavailable');
}
assert.equal(await digest(recording), original);
await writeFile(path.join(output, 'result.json'), JSON.stringify({ hits, mixed, edges, checks, rejected, sourceUnchanged:true }, null, 2) + '\n');
