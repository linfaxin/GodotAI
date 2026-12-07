import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';

const { values } = parseArgs({ options: { site: { type: 'string' }, out: { type: 'string' } } });
const site = path.resolve(values.site ?? defaultTestDirectory());
const out = path.resolve(values.out ?? '.artifacts/playtest-ui');
await mkdir(out, { recursive: true });
const scratch = await mkdtemp(path.join(tmpdir(), 'playtest-ui-'));
try {
  const project = JSON.parse(await readFile(path.join(site, 'playtest/pointer-template.json')));
  const file = '/src/SavePointer.ts';
  const control = `
  private control!: Control;
  private uiHit: string | null = null;
  private dispatching = false;

  private addControl(id: string) {
    const node = new Control();
    node.position = new Vector2(56, 58);
    node.size = new Vector2(96, 72);
    node.gui_input.connect(Callable.create((event: InputEvent) => {
      if (this.dispatching && event instanceof InputEventMouseButton && !event.pressed) this.uiHit = id;
    }));
    this.add_child(node);
    return node;
  }

  private uiTargets(): PlaytestObject {
    if (!this.control?.is_visible_in_tree()) return {};
    const rect = this.control.get_global_rect();
    const size = this.get_viewport_rect().size;
    return { 'counter.plus': { x: (rect.position.x + rect.size.x / 2) / size.x,
      y: (rect.position.y + rect.size.y / 2) / size.y } };
  }

  private dispatch(event: PlaytestPointer) {
    if (event.phase !== 'down' && event.phase !== 'up') return;
    const size = this.get_viewport_rect().size;
    const input = new InputEventMouseButton();
    input.button_index = MouseButton.MOUSE_BUTTON_LEFT;
    input.pressed = event.phase === 'down';
    input.position = new Vector2(event.x * size.x, event.y * size.y);
    input.global_position = input.position;
    this.dispatching = true;
    try { this.get_viewport()!.push_input(input, true); }
    finally { this.dispatching = false; }
  }
  `;
  const template = project.files[file].replace('import { Color', 'import { Callable, Control, MouseButton, Color')
    .replace('  private present(', control + '  private present(')
    .replace('native: { marker:', 'native: { uiTargets: this.uiTargets(), uiHit: this.uiHit, marker:')
    .replace('let state = this.store.read();', 'this.uiHit = null;\n      let state = this.store.read();')
    .replace("if (event.phase === 'cancel') continue;", "if (event.phase === 'cancel') continue;\n        this.dispatch(event);")
    .replace('this.present(center);', "this.present(center);\n    this.control = this.addControl('counter.plus');\n    // OVERLAY")
    .replace('_input(event: InputEvent) {', '_input(event: InputEvent) {\n    if (this.dispatching) return;');
  for (const [name, overlay] of [['hit', ''], ['covered', "this.addControl('overlay');"], ['hidden', 'this.control.hide();']]) {
    project.files[file] = template.replace('// OVERLAY', overlay);
    await writeFile(path.join(scratch, name + '.json'), JSON.stringify(project));
  }
  const suite = path.join(scratch, 'suite.mjs');
  await writeFile(suite, `const click = { click: 'counter.plus' };
export default {
  version: 1,
  tests: ['hit', 'covered', 'hidden'].map(name => ({
    name, project: name + '.json', steps: [{ steps: 1 }, click],
    ...(name === 'hit' && { checks: [{ at: 'last', field: '/count', equals: 2 }] }),
  })),
};
`);
  const artifacts = path.join(scratch, 'records');
  const command = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
  const child = spawn(process.execPath, [command, 'test', suite, '--site', site, '--out', artifacts],
    { stdio: ['ignore', 'ignore', 'inherit'] });
  const status = await new Promise((resolve, reject) => child.once('error', reject).once('exit', resolve));
  assert.equal(status, 1);
  const report = JSON.parse(await readFile(path.join(artifacts, 'result.json'), 'utf8'));
  const results = [];
  for (const [index, [reason, step, actual]] of [['complete', 2, 'counter.plus'], ['ui-hit-mismatch', 2, 'overlay'],
    ['ui-target-unavailable', 1, null]].entries()) {
    const test = report.tests[index];
    assert.equal(test.capture?.reason, reason, JSON.stringify(test));
    assert.equal(test.replay?.ok, true, JSON.stringify(test.replay));
    const { archive, close } = await readPlaytestArchive(test.archive, { stateOnly: true });
    try {
      const frame = archive.frameTarget('original', step);
      const { items } = archive.observationsAt('original', step, null, frame.frameId);
      const annotation = items.find(item => item.kind === 'test-ui-click');
      assert.equal(annotation?.data.actual, actual, JSON.stringify(annotation));
      assert.equal(annotation.data.passed, index === 0);
      if (index !== 0) assert.equal(archive.feedbackAt('original', step, null, frame.frameId).items[0]?.frameId, frame.frameId);
      results.push({ name: test.name, reason, step, frameId: frame.frameId, ...annotation.data, independentlyVerified: true });
    } finally { close(); }
  }
  await writeFile(path.join(out, 'result.json'), JSON.stringify({ results }, null, 2) + '\n');
} finally { await rm(scratch, { recursive: true, force: true }); }
