import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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

  private addControl(id: string, parent?: Control) {
    const node = new Control();
    const size = this.get_viewport_rect().size;
    node.position = parent ? new Vector2(0, 0) : new Vector2(size.x / 8, size.y / 8);
    node.size = new Vector2(size.x / 4, size.y / 4);
    node.gui_input.connect(Callable.create((event: InputEvent) => {
      if (this.dispatching && event instanceof InputEventMouseButton && !event.pressed) {
        this.uiHit = id;
        if (id === 'counter.plus') this.hits.plus++;
        else this.hits.overlay++;
      }
    }));
    (parent ?? this).add_child(node);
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
  const plus = 'counter.plus';
  const cases = [
    { name: 'hit', actual: plus },
    { name: 'covered', actual: 'overlay', setup: "this.addControl('overlay');" },
    { name: 'hidden', setup: 'this.control.hide();' },
    { name: 'pass', actual: plus, setup: "this.addControl('overlay').mouse_filter = Control.MouseFilter.MOUSE_FILTER_IGNORE;" },
    { name: 'no-effect', actual: plus },
    { name: 'twice', actual: plus, repeat: true },
    { name: 'stale', actual: plus, repeat: true },
    // A child with PASS receives the release first. Its parent reports the expected ID last.
    { name: 'double', actual: plus, repeat: true,
      setup: "this.addControl('overlay', this.control).mouse_filter = Control.MouseFilter.MOUSE_FILTER_PASS;" },
    { name: 'unreported' },
    { name: 'empty', actual: null, setup: 'this.control.mouse_filter = Control.MouseFilter.MOUSE_FILTER_IGNORE;' },
  ];
  const tests = [];
  for (const { name, setup = '', repeat } of cases) {
    let source = template.replace('// OVERLAY', setup);
    if (name === 'no-effect') source = source.replace('saved + (event.x >= 0.5 ? 1 : 2)', 'saved');
    if (name === 'unreported') source = source.replace('uiHit: this.uiHit, ', '');
    if (name === 'stale') source = source.replace('this.uiHit = null;', '')
      .replace('this.dispatch(event);', 'if (this.hits.plus) continue;\n        this.dispatch(event);');
    project.files[file] = source;
    await writeFile(path.join(scratch, name + '.json'), JSON.stringify(project));
    const checks = repeat ? [2, 3].flatMap(at => [
      { at, field: '/native/hits/plus', equals: at - 1 },
      { at, field: '/native/hits/overlay', equals: 0 },
      { at, field: '/store/count', equals: (at - 1) * 2 },
    ]) : ['hit', 'no-effect'].includes(name) ? [{ at: 'last', field: '/store/count', equals: 2 }] : undefined;
    tests.push({ name, project: name + '.json', steps: [{ steps: 1 }, { click: plus }, ...(repeat ? [{ click: plus }] : [])], checks });
  }
  const suite = path.join(scratch, 'suite.mjs');
  await writeFile(suite, 'export default ' + JSON.stringify({ version: 1, tests }) + ';\n');
  const artifacts = path.join(scratch, 'records');
  const command = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
  const child = spawn(process.execPath, [command, 'test', suite, '--site', site, '--out', artifacts],
    { stdio: ['ignore', 'ignore', 'inherit'] });
  const status = await new Promise((resolve, reject) => child.once('error', reject).once('exit', resolve));
  assert.equal(status, 1);
  const report = JSON.parse(await readFile(path.join(artifacts, 'result.json'), 'utf8'));
  const results = [];
  assert.equal(report.tests.length, cases.length);
  for (const [index, { name, actual, repeat }] of cases.entries()) {
    const test = report.tests[index];
    const reason = name === 'hidden' ? 'ui-target-unavailable' : actual === plus ? 'complete' : 'ui-hit-mismatch';
    const step = name === 'hidden' ? 1 : repeat ? 3 : 2;
    assert.equal(test.name, name);
    assert.equal(test.ok, ['hit', 'pass', 'twice'].includes(name), JSON.stringify(test));
    assert.equal(test.capture?.reason, reason, JSON.stringify(test));
    assert.equal(test.capture.committedThrough, step);
    assert.equal(test.replay?.ok, true, JSON.stringify(test.replay));
    const { archive, close } = await readPlaytestArchive(test.archive, { stateOnly: true });
    try {
      assert.equal(test.checks.length, tests[index].checks?.length ?? 0);
      for (const at of repeat ? [2, 3] : [step]) {
        const { frameId, frame } = archive.frameTarget('original', at);
        const { items } = archive.observationsAt('original', at, null, frameId);
        const annotations = items.filter(item => item.kind === 'test-ui-click');
        assert.equal(annotations.length, 1);
        const { data } = annotations[0];
        assert.equal(data.beforeFrameId, archive.frameTarget('original', name === 'hidden' ? at : at - 1).frameId);
        assert.equal(data.position === null, name === 'hidden');
        assert.equal(data.hitSource, 'project');
        assert.equal(Object.hasOwn(data, 'actual'), actual !== undefined);
        assert.equal(data.actual, actual);
        assert.equal(data.passed, reason === 'complete');
        const clicks = name === 'stale' ? 1 : at - 1;
        const { hits } = frame.native;
        assert.deepEqual(hits, { plus: actual === plus || name === 'unreported' ? clicks : 0,
          overlay: name === 'double' || name === 'covered' ? clicks : 0 });
        const checks = test.checks.filter(check => check.step === at);
        const expected = repeat ? [hits.plus, hits.overlay, 2 * clicks] : name === 'no-effect' ? [0] : name === 'hit' ? [2] : [];
        assert.deepEqual(checks.map(check => check.actual), expected);
        for (const check of checks) {
          const rule = tests[index].checks.find(rule => rule.field === check.field && (rule.at === 'last' || rule.at === at));
          assert.equal(check.frameId, frameId);
          assert.equal(check.ok, check.actual === rule.equals);
          if (!check.ok) assert.equal(check.feedback?.status, 'attached');
        }
        if (!data.passed || checks.some(check => !check.ok))
          assert.equal(archive.feedbackAt('original', at, null, frameId).items[0]?.frameId, frameId);
        if (at === step) results.push({ name, reason, step, frameId, ...data, hits, checks: test.checks, ok: test.ok,
          independentlyVerified: true, ...(name === 'stale' && { archive: 'stale.godotrecord' }) });
      }
    } finally { close(); }
    if (name === 'stale') await copyFile(test.archive, path.join(out, 'stale.godotrecord'));
  }
  await writeFile(path.join(out, 'result.json'), JSON.stringify({ results }, null, 2) + '\n');
} finally { await rm(scratch, { recursive: true, force: true }); }
