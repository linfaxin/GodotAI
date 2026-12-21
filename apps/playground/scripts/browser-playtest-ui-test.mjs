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
  private hits = { plus: 0, overlay: 0 };
  private dispatching = false;

  private addControl(id: string) {
    const node = new Control();
    const size = this.get_viewport_rect().size;
    node.position = new Vector2(size.x / 8, size.y / 8);
    node.size = new Vector2(size.x / 4, size.y / 4);
    node.gui_input.connect(Callable.create((event: InputEvent) => {
      if (this.dispatching && event instanceof InputEventMouseButton && !event.pressed) {
        this.uiHit = id;
        if (id === 'counter.plus') this.hits.plus++;
        else this.hits.overlay++;
      }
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
    .replace('native: { marker:', 'native: { uiTargets: this.uiTargets(), uiHit: this.uiHit, hits: { ...this.hits }, marker:')
    .replace('let state = this.store.read();', 'this.uiHit = null;\n      let state = this.store.read();')
    .replace("if (event.phase === 'cancel') continue;", "if (event.phase === 'cancel') continue;\n        this.dispatch(event);")
    .replace('this.present(center);', "this.present(center);\n    this.control = this.addControl('counter.plus');\n    // OVERLAY")
    .replace('_input(event: InputEvent) {', '_input(event: InputEvent) {\n    if (this.dispatching) return;');
  for (const [name, overlay] of [['hit', ''], ['covered', "this.addControl('overlay');"], ['hidden', 'this.control.hide();'],
    ['pass', "this.addControl('overlay').mouse_filter = Control.MouseFilter.MOUSE_FILTER_IGNORE;"], ['no-effect', '']]) {
    project.files[file] = template.replace('// OVERLAY', overlay);
    if (name === 'no-effect') {
      project.files[file] = project.files[file].replace('saved + (event.x >= 0.5 ? 1 : 2)', 'saved');
      assert.notEqual(project.files[file], template.replace('// OVERLAY', overlay));
    }
    await writeFile(path.join(scratch, name + '.json'), JSON.stringify(project));
  }
  const suite = path.join(scratch, 'suite.mjs');
  await writeFile(suite, `const click = { click: 'counter.plus' };
export default {
  version: 1,
  tests: ['hit', 'covered', 'hidden', 'pass', 'no-effect'].map(name => ({
    name, project: name + '.json', steps: [{ steps: 1 }, click],
    ...(['hit', 'no-effect'].includes(name) && { checks: [{ at: 'last', field: '/store/count', equals: 2 }] }),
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
    ['ui-target-unavailable', 1, null], ['complete', 2, 'counter.plus'], ['complete', 2, 'counter.plus']].entries()) {
    const test = report.tests[index];
    const noEffect = test.name === 'no-effect';
    assert.equal(test.ok, reason === 'complete' && !noEffect, JSON.stringify(test));
    assert.equal(test.capture?.reason, reason, JSON.stringify(test));
    assert.equal(test.capture.committedThrough, step);
    assert.equal(test.replay?.ok, true, JSON.stringify(test.replay));
    const { archive, close } = await readPlaytestArchive(test.archive, { stateOnly: true });
    try {
      const frame = archive.frameTarget('original', step);
      const { items } = archive.observationsAt('original', step, null, frame.frameId);
      const annotation = items.find(item => item.kind === 'test-ui-click');
      assert.equal(annotation?.data.actual, actual, JSON.stringify(annotation));
      assert.equal(annotation.data.passed, reason === 'complete');
      if (test.name === 'hit' || noEffect) {
        const [check] = test.checks;
        assert.equal(check.frameId, frame.frameId);
        assert.equal(check.actual, noEffect ? 0 : 2);
        assert.equal(check.ok, !noEffect);
        if (noEffect) assert.equal(check.feedback?.status, 'attached');
      }
      if (!test.ok) assert.equal(archive.feedbackAt('original', step, null, frame.frameId).items[0]?.frameId, frame.frameId);
      // Last-hit identity alone cannot detect delivery to both overlapping controls.
      const { hits } = frame.frame.native;
      assert.deepEqual(hits, { plus: Number(actual === 'counter.plus'), overlay: Number(actual === 'overlay') });
      results.push({ name: test.name, reason, step, frameId: frame.frameId, ...annotation.data, hits, checks: test.checks, ok: test.ok, independentlyVerified: true });
    } finally { close(); }
  }
  await writeFile(path.join(out, 'result.json'), JSON.stringify({ results }, null, 2) + '\n');
} finally { await rm(scratch, { recursive: true, force: true }); }
