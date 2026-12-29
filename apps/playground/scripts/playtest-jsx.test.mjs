import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import ts from 'typescript';
import { styledScore } from './playtest-acceptance.mjs';
import { EngineSession } from '@godot-js/react/engine';
import * as game from '@godot-js/react/game';
import * as playtest from '@godot-js/engine/playtest/game';
import { createRuntimeBinding } from '@godot-js/engine/runtime';
import { createPhysicalInputSource } from '../../../packages/engine/dist/browser/dedicated/worker-input-samples.js';
import { LIVE_STORE_CHANNEL, MAX_PENDING_INPUTS } from '../../../packages/engine/dist/playtest/live.js';
import fixture from '../../../scripts/jsb.react/tests/engine-native-fixture.cjs';

const source = file => readFileSync(new URL('../playtest-template-jsx/' + file, import.meta.url), 'utf8');
const app = source('App.tsx');
const inputRule = /\bonInput\s*\(\s*\{[^}]*\}\s*\)\s*\{/;
const tickRule = /\btick\s*\(\s*\{[^}]*\}\s*\)\s*\{/;
const counter = source('../playtest-starter/App.tsx');
const fontColor = 'theme_override_colors/font_color';
const fontSize = 'theme_override_font_sizes/font_size';
const codes = { ArrowLeft: 1, ArrowRight: 2, KeyA: 65, KeyD: 68, KeyJ: 74, Space: 32,
  KeyW: 87, KeyS: 83, ArrowUp: 4194320, Enter: 4194309 };

// Exercise the shipped TSX, React binding, controller and sampler. Only the Godot nodes are simulated.
function project(appSource = app, scene, controlled = true) {
  const f = fixture(), g = f.godot, events = [], diagnostics = [];
  let driver, frame = 0;
  g.Color = class Color {
    constructor(hex) {
      this.r = parseInt(hex.slice(1, 3), 16) / 255;
      this.g = parseInt(hex.slice(3, 5), 16) / 255;
      this.b = parseInt(hex.slice(5, 7), 16) / 255;
      this.a = 1;
    }
  };
  g.Label = class Label extends g.Label {
    constructor() {
      super();
      this.properties[fontColor] = null;
      this.properties[fontSize] = null;
    }
  };
  g.ColorRect = class ColorRect extends g.Node {
    constructor() {
      super();
      this.properties.size = new g.Vector2();
      this.properties.color = new g.Color('#ffffff');
    }
  };
  g.InputEvent = { DEVICE_ID_EMULATION: -1 };
  for (const type of ['InputEventKey', 'InputEventMouseButton', 'InputEventMouseMotion', 'InputEventScreenTouch', 'InputEventScreenDrag'])
    g[type] = class {};
  g.Key = { KEY_LEFT: 1, KEY_RIGHT: 2, KEY_A: 65, KEY_D: 68, KEY_J: 74, KEY_SPACE: 32,
    KEY_W: 87, KEY_S: 83, KEY_UP: 4194320, KEY_ENTER: 4194309 };
  g.Node.ProcessMode = { PROCESS_MODE_ALWAYS: 3 };
  g.Node.prototype.add_to_group = group => assert.equal(group, playtest.PLAYTEST_GROUP);
  f.tree.get_node_count_in_group = group => {
    assert.equal(group, playtest.PLAYTEST_GROUP);
    return 1;
  };
  g.ResourceLoader = { load: () => ({ instantiate: () => driver = new modules['./Driver'].default() }) };
  Object.assign(g.Engine, { time_scale: 1, physics_ticks_per_second: 60,
    get_physics_frames: () => frame, get_process_frames: () => frame, get_frames_drawn: () => frame });
  const modules = { './level': scene, react: React, godot: g, '@godot-js/react/game': game };
  for (const file of ['Driver.ts', 'App.tsx', 'start.ts']) {
    const { outputText } = ts.transpileModule(file === 'App.tsx' ? appSource : source(file), { fileName: file,
      compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    new Function('exports', 'require', outputText)(modules['./' + file.split('.')[0]] = {}, key => modules[key]);
  }
  const host = createRuntimeBinding({ sessionId: 'jsx', role: 'engine',
    onDiagnostic: value => diagnostics.push(value), onPlaytest: controlled ? value => events.push(value) : undefined });
  host.beginNativeEpoch('native');
  const post = () => { frame++; if (controlled) driver._godotai_playtest_settled(); };
  const tick = (count = 1, solve) => {
    for (let i = 0; i < count; i++) { driver._physics_process(1 / 60); solve?.(); post(); EngineSession.for(g).pump(); }
  };
  const command = (command, extra = {}) => {
    driver.playtest.command({ channel: playtest.PLAYTEST_CHANNEL, request: events.length + 1, command, ...extra });
    return events.at(-1);
  };
  let operationId = 0;
  function live(kind, extra = {}) {
    const result = command({ kind, owner: 1, operationId: ++operationId, ...extra }, { channel: LIVE_STORE_CHANNEL });
    assert.equal(result.result.ok, true);
  }
  const sampler = createPhysicalInputSource(batch => {
    assert(driver.playtest.command({ channel: playtest.PLAYTEST_CHANNEL + '/physical', batch }));
  }, () => 100, 'jsx-keyboard');
  function key(code, pressed, repeat = false) {
    if (!sampler.event(pressed ? 'keydown' : 'keyup', { code, repeat }, true))
      driver._input(Object.assign(new g.InputEventKey(), { physical_keycode: BigInt(codes[code]), pressed, echo: repeat }));
  }
  function record() {
    sampler.begin(1);
    const ack = command('record');
    assert.equal(ack.kind, 'ack');
    sampler.activate(1, 1, ack.inputMap);
    post();
  }
  const node = type => f.container.children.find(child => child instanceof type);
  const x = () => node(g.ColorRect).properties.position.x;
  const scoreLabel = () => f.container.children.find(child =>
    child instanceof g.Label && /^Score \d+$/.test(child.properties.text));
  const score = () => (scoreLabel() ?? node(g.Label)).properties.text;
  async function drain() {
    for (let i = 0; i < 4; i++) {
      await host.drainClose();
      await f.flushDeletes();
      EngineSession.for(g).pump();
    }
  }
  async function start(early = false) {
    const entry = host.openEntry();
    const pending = modules['./start'].start({ godot: g, mount: f.container, entry: entry.capability, host: entry.host, scene });
    if (early) entry.close();
    let done;
    // The host drains native retirements even when startup itself rejects.
    try { [done] = await Promise.all([pending, drain()]); }
    catch (error) { entry.close(); throw error; }
    finally { entry.finishStartup(done); }
    driver._ready();
    if (!controlled) return { driver, done, entry };
    post();
    const status = command('describe');
    assert.equal(status.controlled, true);
    assert.equal(status.step, 0);
    if (status.contract.stateVersion === 'counter-v1') {
      assert.equal(score(), 'Hello React + Godot\nSpace · 0');
    } else {
      assert.equal(x(), 100);
      assert.equal(score(), 'Score 0');
    }
    return { driver, done, entry };
  }
  async function close(entry) {
    entry?.close();
    await drain();
    assert.equal(f.container.children.length, 0);
    assert.equal(host.playtestStatus(), undefined);
    assert.equal(host.closeProgress().status, 'complete');
    if (driver) assert.equal(f.calls.filter(([method, node]) => method === 'queue_free' && node === driver).length, 1);
  }
  return { godot: g, node, scoreLabel, start, close, command, live, post, tick, x, score, record, key, sampler, events, diagnostics };
}

test('ordinary previews play native scenes without a post-solve callback', async () => {
  for (const warmup of [undefined, () => true]) {
    let shown;
    const p = project(app, { warmup, observe: () => ({}), settled: state => { shown = state.score; } }, false);
    const { entry } = await p.start();
    if (warmup) p.tick();
    p.key('Space', true); p.key('Space', false); p.tick();
    assert.equal(p.score(), 'Score 1');
    assert.equal(shown, 1);
    await p.close(entry);
  }
  const p = project(app, { observe: () => ({}), afterSolve() { return {}; } }, false);
  await assert.rejects(p.start(), /requires a runtime with a post-solve hook/);
  await p.close();
});

test('changing the counter binding updates the hint and the key that increments it', async () => {
  const p = project(counter.replace("'Space'", "'KeyJ'"), undefined, false);
  const { entry } = await p.start();
  p.key('Space', true); p.key('Space', false); p.tick();
  assert.equal(p.score(), 'Hello React + Godot\nJ · 0');
  p.key('KeyJ', true); p.key('KeyJ', false); p.tick();
  assert.equal(p.score(), 'Hello React + Godot\nJ · 1');
  await p.close(entry);
});

test('the default Counter merges sampled keyboard and gamepad presses and retains history', async () => {
  const p = project(counter);
  const { entry } = await p.start();
  const status = p.command('describe');
  assert.equal(status.trial, true);
  assert.equal(status.checkpointInPlace, true);
  assert.equal(status.contract.checkpointTakeover, true);
  assert.equal(status.contract.checkpointRetention, true);
  assert.equal(status.contract.historyRequirement, 'diagnostic');
  assert.deepEqual(status.initial.assertions, { counted: false, validCount: true });
  p.record();
  const pad = pressed => p.sampler.gamepads([{ index: 0, id: 'pad', connected: true, buttons: [{ pressed }] }]);
  p.key('Space', true); p.post(); p.tick();
  p.key('Space', true, true); pad(true); p.tick(3);
  p.key('Space', false); p.tick(); pad(false); p.tick();
  assert.equal(p.score(), 'Hello React + Godot\nSpace · 1');
  pad(true); p.tick(); pad(false); p.tick();
  assert.equal(p.score(), 'Hello React + Godot\nSpace · 2');
  const { frame } = p.events.findLast(event => event.kind === 'frame');
  assert.deepEqual(frame.store, { count: 2 });
  assert.deepEqual(frame.assertions, { counted: true, validCount: true });
  assert.equal(p.command('describe').storeHistoryLength, 3);
  await p.close(entry);
});

test('viewing requires a complete valid Store checkpoint and is opt-in', async () => {
  for (const code of [counter, app]) {
    const p = project(code);
    const { entry } = await p.start();
    if (code === app) {
      const status = p.command('describe');
      assert.equal(status.trial, undefined);
      assert.equal(status.contract.checkpointVersion, undefined);
    }
    for (const store of [{}, { count: -1 }, { count: 0.5 }, { count: '2' }, { count: 2, extra: 0 }]) {
      assert.equal(p.command('view-frame', { step: 2, store }).reason, 'view-unavailable');
    }
    await p.close(entry);
  }
});

test('a Promise cannot authorize a checkpoint at runtime', async () => {
  const p = project(counter.replace('validateStoreCheckpoint: s =>', 'validateStoreCheckpoint: async s =>'));
  const { entry } = await p.start();
  assert.equal(p.command('view-frame', { step: 1, store: { count: 4 } }).reason, 'view-failed');
  assert.equal(p.score(), 'Hello React + Godot\nSpace · 0');
  await p.close(entry);
});

test('JSX starts at zero, merges keys in either release order and isolates restarts', async () => {
  const p = project();
  for (const [first, last] of [['ArrowRight', 'KeyD'], ['KeyD', 'ArrowRight']]) {
    const { entry, done } = await p.start();
    p.key('ArrowRight', true); p.tick();
    p.key('KeyD', true); p.tick();
    p.key(first, false); p.tick();
    assert.equal(p.x(), 115);
    p.key('KeyA', true); p.tick();
    p.key(last, false); p.tick();
    assert.equal(p.x(), 110);
    p.key('Space', true); p.key('Space', true, true); p.key('Space', true); p.tick();
    assert.equal(p.score(), 'Score 1');
    const closed = done();
    assert.equal(done(), closed);
    await p.close(entry);
    await closed;
  }
});

test('styling a multiline score preserves other labels and ignores unrelated README examples', () => {
  const hint = '<Text x={10} y={60} text="Help" />';
  const score = '<Text\n  x={24} y={24}\n  text={`Score ${score}`}\n/>';
  const example = score.replace('/>', '  fontSize={20}\n/>');
  const readme = ['```tsx', hint, '```', '```tsx', example, '```'].join('\n');
  assert.equal(styledScore(hint + score, readme), hint + example);
});

test('the README score example styles the native label and keeps its text bound to the Store', async () => {
  const p = project(styledScore(app, source('README.md')));
  const { entry } = await p.start();
  const label = p.scoreLabel();
  assert.equal(label.properties[fontSize], 20);
  assert.deepEqual(label.properties[fontColor], new p.godot.Color('#ffcc55'));
  p.record();
  p.key('Space', true); p.post(); p.tick();
  assert.equal(p.score(), 'Score 1');
  assert.equal(p.scoreLabel(), label);
  assert.equal(label.properties[fontSize], 20);
  await p.close(entry);
});

test('styles can change or drop independently on the same nodes and reset on restart', async () => {
  const p = project(app
    .replace('text={`Score ${score}`}', '$& color={[undefined, "#FfCc55", undefined, "#123456"][score]} fontSize={[undefined, 20, 24][score]}')
    .replace('<Rect ', '<Rect color={score === 1 ? "#38bdf8" : undefined} '));
  const { Color, ColorRect } = p.godot;
  const { entry } = await p.start();
  const label = p.scoreLabel(), rect = p.node(ColorRect);
  function check(color, size, fill = '#ffffff') {
    assert.equal(p.scoreLabel(), label);
    assert.equal(p.node(ColorRect), rect);
    assert.deepEqual(label.properties[fontColor], color ? new Color(color) : null);
    assert.equal(label.properties[fontSize], size);
    assert.deepEqual(rect.properties.color, new Color(fill));
  }
  function add() {
    p.key('Space', true); p.key('Space', false); p.tick();
  }
  check(null, null);
  add(); check('#ffcc55', 20, '#38bdf8');
  add(); check(null, 24);
  add(); check('#123456', null);
  add(); check(null, null);
  await p.close(entry);
  const next = await p.start();
  assert.notEqual(p.scoreLabel(), label);
  assert.equal(p.scoreLabel().properties[fontColor], null);
  assert.equal(p.scoreLabel().properties[fontSize], null);
  assert.deepEqual(p.node(ColorRect).properties.color, new Color('#ffffff'));
  await p.close(next.entry);
});

test('invalid game styles identify the component and property and release the failed root', async () => {
  for (const [component, property, values, error] of [
    ['Text', 'color', ['null', '"#fff"', '"#aa22zz"', '123'], /Text\.color expects #RRGGBB/],
    ['Rect', 'color', ['"#ffff00ff"', '" #ffffff"', '"ffcc55"'], /Rect\.color expects #RRGGBB/],
    ['Text', 'fontSize', ['null', '0', '-1', '1.5', 'NaN', 'Infinity', '2147483648'], /Text\.fontSize.*1\.\.2147483647/],
  ]) {
    for (const value of values) {
      const p = project(app.replace(`<${component}`, `<${component} ${property}={${value}}`));
      await assert.rejects(p.start(), error);
      await p.close();
    }
  }
});

test('editing only App.tsx changes speed, key bindings and target in the recorded frames', async () => {
  const p = project(app.replace('300 * delta', '360 * delta').replace("['Space']", "['Space', 'KeyJ']").replace('score > 0', 'score >= 2'));
  const { entry } = await p.start();
  p.record();
  p.key('ArrowRight', true); p.post(); p.tick(12);
  assert.equal(p.x(), 172);
  p.key('ArrowRight', false); p.tick(12);
  assert.equal(p.x(), 172);
  for (const [code, pressed, score] of [['Space', true, 1], ['KeyJ', true, 1], ['Space', false, 1], ['KeyJ', false, 1], ['KeyJ', true, 2]]) {
    p.key(code, pressed); p.tick();
    const { frame } = p.events.findLast(event => event.kind === 'frame');
    assert.equal(p.score(), 'Score ' + score);
    assert.equal(frame.store.score, score);
    assert.equal(frame.assertions.scored, score >= 2);
  }
  await p.close(entry);
});

test('a batch of two short taps reaches exactly one callback in each supported configuration', async () => {
  const inputOnly = app.replace(/  tick\(.*?  assertions:/s, '  assertions:');
  const tickOnly = inputOnly.replace('onInput(', 'tick(');
  const input = [true, false, true, false].map(pressed => ({ action: 'add', pressed }));
  for (const code of [app, inputOnly, tickOnly]) {
    const p = project(code);
    const { entry } = await p.start();
    assert.equal(p.command('record', { manual: true }).kind, 'ack');
    const result = p.command('capture-step', { advance: { steps: 1, inputOnly: true, inputTimeMs: 0, input } });
    if (code === tickOnly) {
      assert.equal(result.reason, 'input-frame-unavailable');
      p.command('capture-step', { advance: { steps: 1, input } });
    } else {
      p.command('capture-step', { advance: { steps: 1 } });
    }
    p.tick();
    const frames = p.events.filter(event => event.kind === 'frame').map(event => event.frame);
    assert.deepEqual(frames.map(frame => frame.simulationStep ?? frame.step), code === tickOnly ? [1] : [0, 1]);
    assert.deepEqual(frames[0].input, input);
    assert.equal(frames[0].store.score, 2);
    assert.equal(frames.at(-1).store.score, 2);
    assert.equal(p.score(), 'Score 2');
    await p.close(entry);
  }
});

test('tick sees the staged result of onInput and the held state without receiving the same edges', async () => {
  const p = project(app.replace(tickRule, 'tick({ input, delta, commitChange, read }) {')
    .replace('const dir =', `if ('edges' in input) throw Error('duplicate edges')
    if (input.held('add')) commitChange('show', d => { d.x += read().score })
    const dir =`));
  const { entry } = await p.start();
  p.key('Space', true); p.tick(2);
  assert.equal(p.score(), 'Score 1');
  assert.equal(p.x(), 102);
  await p.close(entry);
});

test('25 recorded frames retain two taps and advance exactly 24 simulation steps', async () => {
  const p = project();
  const { entry } = await p.start();
  assert.equal(p.command('record', { manual: true }).manual, true);
  const input = [true, false, true, false].map(pressed => ({ action: 'add', pressed }));
  p.command('capture-step', { advance: { steps: 1, inputOnly: true, inputTimeMs: 0, input } });
  for (const pressed of [true, false]) {
    p.command('capture-step', { advance: { steps: 12, input: [{ action: 'right', pressed }] } });
    p.tick(12);
  }
  const frames = p.events.filter(event => event.kind === 'frame').map(event => event.frame);
  assert.equal(frames.length, 25);
  assert.deepEqual(frames[0].input, input);
  for (const [step, frame] of frames.entries()) {
    assert.equal(frame.simulationStep, step);
    assert.deepEqual(frame.store, { x: 100 + 5 * Math.min(12, step), score: 2 });
  }
  assert.equal(p.score(), 'Score 2');
  await p.close(entry);
});

test('ordinary and automatic recording stops release sampled holds and admit new keys', async () => {
  for (const automatic of [false, true]) {
    const p = project();
    const { entry, driver } = await p.start();
    p.record();
    if (automatic) driver.playtest.captureLimit = 1;
    p.key('ArrowRight', true); p.post(); p.tick();
    assert.equal(p.x(), 105);
    if (automatic) {
      p.tick();
      assert(p.events.some(e => e.kind === 'capture-ended' && e.reason === 'step-capacity'));
    } else assert.equal(p.command('end-recording').kind, 'ack');
    p.sampler.retire();
    p.key('ArrowRight', false); p.tick(2);
    assert.equal(p.x(), 105);
    p.key('KeyD', true); p.tick();
    p.key('KeyD', false); p.tick();
    assert.equal(p.x(), 110);
    await p.close(entry);
  }
});

test('native keys follow Live admission across pause, pending settle, single stepping and script handoff', async () => {
  for (const mode of ['paused', 'release', 'pending', 'stepping', 'script']) {
    const p = project();
    const { entry, driver } = await p.start();
    if (mode === 'pending') {
      p.key('Space', true); p.key('Space', false); driver._physics_process(1 / 60);
    }
    if (mode === 'release' || mode === 'script') { p.key('ArrowRight', true); p.tick(); }
    p.live('pause');
    if (mode === 'stepping') p.live('step', { steps: 2 });
    if (mode === 'script') p.live('step', { steps: 1, inputOnly: true, input: [{ action: 'right', pressed: false }] });
    else if (mode === 'release') { p.key('KeyD', true); p.key('ArrowRight', false); }
    else p.key('ArrowRight', true);
    if (mode === 'pending') p.post();
    if (mode === 'stepping') p.tick(2);
    p.live('resume');
    if (mode !== 'release') p.key('KeyD', true);
    p.tick();
    p.key('ArrowRight', false); p.tick();
    assert.equal(p.x(), mode === 'release' ? 105 : mode === 'script' ? 115 : 110, mode);
    await p.close(entry);
  }
});

test('recording preserves sampled aliases across pause and releases on focus loss', async () => {
  const p = project();
  const { entry, driver } = await p.start();
  p.record();
  p.key('ArrowRight', true); p.post(); p.tick();
  assert.equal(p.command('pause-capture').kind, 'ack');
  p.key('KeyD', true); p.key('ArrowRight', false);
  assert.equal(p.command('resume-capture').kind, 'ack');
  p.tick();
  assert.equal(p.x(), 110);
  p.sampler.blurKeyboard();
  driver.releaseKeys('native-focus');
  p.tick();
  assert.equal(p.x(), 110);
  p.key('ArrowRight', true); p.tick();
  assert.equal(p.x(), 115);
  await p.close(entry);
});

test('ending for a seek never releases a pending press or resumes a parked scene', async () => {
  const p = project();
  const { entry, driver } = await p.start();
  p.record();
  p.key('ArrowRight', true); p.post();
  assert.equal(p.command('end-recording', { forSeek: true }).reason, 'capture-input-pending');
  p.tick();
  assert.equal(p.x(), 105);
  assert.equal(p.command('end-recording', { forSeek: true }).captureSeek, true);
  assert.equal(driver.get_tree().paused, true);
  assert.equal(driver.playtest.nativeKeyState('right'), 'ignore');
  await p.close(entry);
});

test('an interrupted capture does not leave physical movement stuck', async () => {
  const p = project();
  const { entry } = await p.start();
  p.record();
  p.key('ArrowRight', true); p.post(); p.tick();
  for (let i = 0; i <= MAX_PENDING_INPUTS; i++) p.key('Space', i % 2 === 0);
  assert(p.events.some(e => e.kind === 'capture-ended' && e.reason === 'input-capacity'));
  p.sampler.retire();
  p.tick();
  assert.equal(p.x(), 105);
  await p.close(entry);
});

test('invalid configuration and first render fail without leaking the root or driver', async () => {
  for (const [code, error] of [
    [counter.replace("'Space'", "'Gamepad0.Button0'"), /GAME_KEY \/actions\/increment\/1 .*Gamepad0.*\/actions\/increment\/0/],
    [counter.replace('validateStoreCheckpoint: s =>', 'validateStoreCheckpoint: 1, invalid: s =>'), /validateStoreCheckpoint/],
    [app.replace("'KeyD'", "'KeyJJ'"), /GAME_KEY \/actions\/right\/1 .*KeyJJ/],
    [app.replace("'KeyD'", "'KeyA'"), /GAME_KEY \/actions\/right\/1 .*KeyA.*\/actions\/left\/1/],
    [app.replace("['Space']", '[]'), /GAME_KEY \/actions\/add /],
    [counter.replace('  bindStore,', '  bindStore, pointers: true,'), /Pointer input requires tick/],
    [app.replace('x: 100', 'x: NaN'), /finite|number|Store/i],
    [app.replace(/onInput\(.*?assertions:/s, 'assertions:'), /onInput or tick/],
    [app.replace('s.score > 0', '0'), /assertions.scored/],
    [app.replace('function Game() {', 'function Game() { throw Error("render failed");'), /render failed/],
  ]) {
    assert.notEqual(code, app);
    assert.notEqual(code, counter);
    const p = project(code);
    await assert.rejects(p.start(), error);
    await p.close();
  }
  const p = project();
  await assert.rejects(p.start(true), /closed|cancelled/i);
  await p.close();
  const { entry } = await p.start();
  await p.close(entry);
});

test('a saved slot initializes the HUD, assertions and original history without a tick', async () => {
  let shown;
  const p = project(app.replace('{ x: 100, score: 0 }', 'save => ({ x: 100, score: Number(save.slot) })')
    .replace('  bindStore,', '  bindStore, storage: { slot: 0 },'), {
    apply: state => { shown = state.score; }, observe: () => ({ shown }),
  });
  const { entry } = await p.start();
  assert.equal(p.command('seed-storage', { storage: { slot: 8 } }).kind, 'ack');
  EngineSession.for(p.godot).pump();
  const { step, initial, storeHistoryLength } = p.command('describe');
  assert.equal(step, 0);
  assert.equal(storeHistoryLength, 1);
  assert.equal(initial.store.score, 8);
  assert.equal(initial.native.shown, 8);
  assert.equal(initial.assertions.scored, true);
  assert.equal(p.score(), 'Score 8');
  assert.equal(p.command('record', { compareCommits: true }).kind, 'ack');
  await p.close(entry);
});

test('pointer-only input ignores emulated duplicates and saves real mouse and touch releases once', async () => {
  const p = project(app.replace('  bindStore,', '  bindStore, pointers: true, storage: { slot: 7 },')
    .replace(/  actions: .*\n/, '  actions: {},\n')
    .replace(/  onInput\(.*?  assertions:/s, `  tick({ pointerEvents, readStorage, writeStorage, commitChange }) {
      for (const e of pointerEvents()) {
        if (e.phase !== 'up') continue;
        writeStorage('slot', readStorage('slot') + 1);
        commitChange('tap', d => { d.x = e.x * 100; d.score = readStorage('slot'); });
      }
    },
    assertions:`));
  const { entry, driver } = await p.start();
  driver.get_viewport = () => ({ get_visible_rect: () => ({ size: { x: 100, y: 200 } }) });
  assert.deepEqual(p.command('describe').contract.actions, []);
  const send = (type, pressed, x, canceled = false, device = 0) => driver._input(Object.assign(new p.godot[type](),
    { device, pressed, index: 1, position: { x, y: 42 }, button_index: 1, canceled }));
  send('InputEventScreenTouch', true, 24);
  send('InputEventScreenTouch', false, 60, true);
  send('InputEventMouseButton', true, 0);
  send('InputEventMouseButton', false, 25);
  send('InputEventScreenTouch', true, 18);
  send('InputEventMouseButton', true, 18, false, -1n);
  send('InputEventScreenTouch', false, 156);
  send('InputEventMouseButton', false, 156, false, -1n);
  p.tick();
  assert.equal(p.score(), 'Score 9');
  assert.equal(p.x(), 100);
  await p.close(entry);
});

test('a click reaches tick once, with or without simultaneous key edges', async () => {
  const p = project(app.replace('  bindStore,', '  bindStore, pointers: true,')
    .replace(inputRule, `onInput(scope) {
      if ('pointerEvents' in scope) throw Error('Pointer events belong to tick');
      const { input, commitChange } = scope;`)
    .replace(tickRule, `tick({ input, delta, commitChange, pointerEvents }) {
      for (const e of pointerEvents()) if (e.phase === 'up') commitChange('click', d => { d.score += 10; });`));
  const { entry, driver } = await p.start();
  driver.get_viewport = () => ({ get_visible_rect: () => ({ size: { x: 100, y: 100 } }) });
  assert.equal(p.command('describe').contract.inputFrames, undefined);
  const click = () => {
    for (const pressed of [true, false])
      driver._input(Object.assign(new p.godot.InputEventMouseButton(), { pressed, position: { x: 42, y: 42 }, button_index: 1 }));
  };
  click(); p.tick();
  assert.equal(p.score(), 'Score 10');
  click(); p.key('Space', true); p.key('Space', false); p.tick();
  assert.equal(p.score(), 'Score 21');
  await p.close(entry);
});

function touchMovement() {
  const snippet = [...source('README.md').matchAll(/```tsx\n([\s\S]*?)\n```/g)].find(m => m[1].includes('activePointers'));
  assert(snippet);
  const code = app.replace(/^  tick\(.*\n    const dir = .+$/m, snippet[1]);
  assert.notEqual(code, app);
  return code;
}

test('held movement reads final contacts without consuming pointer events during capture or replay', async () => {
  // Inspect the tick argument without depending on how the README names or uses its locals.
  const code = touchMovement().replace(tickRule, "$& require('./level').check(arguments[0]);");
  const reads = [];
  const scene = {
    observe: () => ({}),
    check({ activePointers, pointerEvents }) {
      const first = activePointers();
      const events = pointerEvents();
      if (first.length) first[0].x = -1;
      const points = activePointers();
      assert.deepEqual(pointerEvents(), events);
      reads.push({ points, phases: events.map(e => e.phase) });
    },
  };
  const p = project(code, scene);
  const { entry } = await p.start();
  const { contract, initial } = p.events.find(e => e.kind === 'ready' && e.contract);
  assert.equal(p.command('record', { manual: true }).kind, 'ack');
  const a = { device: 'touch', id: 0, x: 0.5, y: 0.4 };
  const b = { device: 'touch', id: 7, x: 0.75, y: 0.35 };
  const left = { ...a, x: 0.25, y: 0.6 };
  const mouse = { device: 'mouse', id: 0, x: 0.75, y: 0.4 };
  for (const step of [
    { input: [{ action: 'right', pressed: true }], pointers: [{ ...a, phase: 'down' }, { ...b, phase: 'down' }] },
    { input: [{ action: 'right', pressed: false }], pointers: [{ ...b, phase: 'up' }] },
    {},
    { pointers: [{ ...left, phase: 'move' }] },
    { pointers: [{ ...mouse, phase: 'down' }] },
    { pointers: [{ ...left, phase: 'cancel' }] },
    { pointers: [{ ...mouse, phase: 'up' }] },
    { input: [{ action: 'add', pressed: true }, { action: 'add', pressed: false }],
      pointers: [{ ...a, x: 0.75, phase: 'down' }, { ...left, phase: 'move' }, { ...left, phase: 'up' }] },
  ]) {
    p.command('capture-step', { advance: { steps: 1, ...step } });
    p.tick();
  }
  assert.deepEqual(p.diagnostics, []);
  const frames = p.events.filter(e => e.kind === 'frame').map(e => e.frame);
  assert.deepEqual(frames.map(f => f.store.x), [105, 110, 115, 110, 110, 115, 115, 115]);
  assert.deepEqual(frames.map(f => f.pointers.length), [2, 1, 1, 1, 2, 1, 0, 0]);
  assert.equal(playtest.playtestSimulationStep(frames[7]), playtest.playtestSimulationStep(frames[6]) + 1);
  assert.equal(frames[7].store.score, 1);
  const sorted = points => [...points].sort((a, b) => a.device.localeCompare(b.device) || a.id - b.id);
  const expected = frames.map(f => sorted(f.pointers.map(({ device, id, x, y }) => ({ device, id, x, y }))));
  assert.deepEqual(reads.map(r => sorted(r.points)), expected);
  assert.deepEqual(reads[7].phases, ['down', 'move', 'up']);
  await p.close(entry);

  reads.length = 0;
  const replay = project(code, scene);
  const { entry: second } = await replay.start();
  assert.equal(replay.command('prepare', { contract, initial, steps: frames.length }).kind, 'ack');
  assert.equal(replay.command('source', { frames }).kind, 'ack');
  assert.equal(replay.command('seek', { step: frames.length }).kind, 'ack');
  replay.tick(frames.length);
  assert.equal(replay.events.at(-1).kind, 'parked');
  assert.deepEqual(replay.diagnostics, []);
  assert.deepEqual(reads.map(r => sorted(r.points)), expected);
  assert.equal(replay.x(), 115);
  assert.equal(replay.score(), 'Score 1');
  await replay.close(second);
});

test('only script handoff keeps a restored contact moving without a new press', async () => {
  const code = touchMovement().replace('  assertions:', `  validateStoreCheckpoint: s =>
    Object.keys(s).length === 2 && typeof s.x === 'number' && Number.isFinite(s.x) && s.x >= 0 && s.x <= 900 &&
    typeof s.score === 'number' && Number.isSafeInteger(s.score) && s.score >= 0,
  assertions:`);
  const p = project(code);
  const { entry } = await p.start();
  const touch = { device: 'touch', id: 0, x: 0.75, y: 0.4 };
  p.command('record', { manual: true });
  p.command('capture-step', { advance: { steps: 1, pointers: [{ ...touch, phase: 'down' }] } });
  p.tick();
  const { frame } = p.events.find(e => e.kind === 'frame');
  assert.equal(frame.store.x, 105);
  await p.close(entry);

  for (const script of [true, false]) {
    const branch = project(code);
    const { entry: next } = await branch.start();
    branch.command('restore-checkpoint', { frame, steps: 1 });
    EngineSession.for(branch.godot).pump();
    await new Promise(resolve => setImmediate(resolve));
    const restored = branch.events.at(-1);
    assert.equal(restored.command, 'restore-checkpoint');
    assert.equal(restored.kind, 'ack');
    const ack = branch.command('takeover', { manual: true, step: 1, ...(script && { inputHandoff: 'script' }) });
    assert.equal(ack.kind, 'ack');
    for (const fromStep of [1, 2]) {
      branch.command('capture-step', {
        fromStep, ...(script && { takeoverRequest: ack.request }),
        advance: { steps: 1, ...(script && fromStep === 2 && { pointers: [{ ...touch, phase: 'up' }] }) },
      });
      branch.tick();
    }
    assert.deepEqual(branch.diagnostics, []);
    const frames = branch.events.filter(e => e.kind === 'frame').map(e => e.frame);
    assert.deepEqual(frames.map(f => [f.store.x, f.pointers.length]), script ? [[110, 1], [110, 0]] : [[105, 0], [105, 0]]);
    await branch.close(next);
  }
});

test('scene restoration requires matching validation, projection and takeover support', async () => {
  const conflict = project(app, {contact: {listen() {}, inside() {}}, observe: () => ({})});
  await assert.rejects(conflict.start(), /GAME_CONFIG \/scene\/contact .*listen.*inside/);
  await conflict.close();
  const validate = () => true;
  for (const scene of [{validate}, {present() {}}, {rebuild() {}},
    {validate, present() {}, takeover: 'in-place'}]) {
    const p = project(app, {...scene, observe: () => ({})});
    await assert.rejects(p.start(), /GAME_CONFIG \/scene .*validate.*present.*rebuild/);
    await p.close();
  }
});

function fallingBody(tick) {
  return app.replace('x: 100, score: 0', 'x: 100, score: 0, body: { y: 0 }')
    .replace("stateVersion: 'runner-v1',", "stateVersion: 'runner-v1', seed: 27931,")
    .replace(tickRule, `tick(scope) {
      const { input, delta, commitChange, read, step } = scope;
      const level = require('./level');
      ${tick}
    `);
}

test('only a settled native sample reaches the Store, assertions and HUD', async () => {
  let y = 0, samples = 0;
  const p = project(fallingBody('').replace('s.score > 0', 's.body.y > 0')
    .replace('const score = useStore(s => s.score)', 'const score = useStore(s => s.body.y)'), {
    observe: () => ({ y }), validate: () => true, present() {},
    afterSolve() {
      samples++;
      return { body: { y } };
    },
  });
  const { entry } = await p.start();
  p.record();
  p.key('Space', true); p.post();
  p.tick(1, () => {
    assert.equal(samples, 0);
    assert.equal(p.score(), 'Score 0');
    y = 42;
  });
  assert.equal(samples, 1);
  const { frame } = p.events.find(e => e.kind === 'frame');
  assert.equal(frame.store.body.y, 42);
  assert.equal(frame.native.y, 42);
  assert.equal(frame.assertions.scored, true);
  assert.equal(p.score(), 'Score 42');
  await p.close(entry);
});

test('asynchronous scene writeback discards the entire pending step', async () => {
  const p = project(fallingBody(''), {
    observe: () => ({}), validate: () => true, present() {},
    async afterSolve() { return { body: { y: 42 } }; },
  });
  const { entry } = await p.start();
  p.record();
  p.key('Space', true); p.post(); p.tick();
  assert.equal(p.score(), 'Score 0');
  assert(!p.events.some(event => event.kind === 'frame'));
  assert(p.events.some(event => event.kind === 'capture-ended' && event.through === 0));
  assert.match(p.diagnostics.at(-1).message, /Scene writeback/);
  await p.close(entry);
});

test('native ticking requires one contact source, and rejects motion or contacts without tick', async () => {
  const inputOnly = app.replace(/  tick\(.*?  assertions:/s, '  assertions:');
  for (const [code, options, reason] of [
    [app, { contact: { name: 'hit' } }, /one contact source/],
    [app, { contact: { name: 'hit', listen() {}, inside: () => false } }, /one contact source/],
    [inputOnly, { contact: { name: 'hit', listen() {} } }, /require tick/],
    [inputOnly, { motion: { key: 'body' } }, /require tick/],
  ]) {
    const p = project(code, { ...options, observe: () => ({}) });
    await assert.rejects(p.start(), reason);
    await p.close();
  }
});

test('native methods are absent in every rule configuration', async () => {
  const guard = `for (const name of ['external', 'enqueueNative', 'writeback'])
    if (name in ctx) throw Error(name + ' leaked');`;
  assert.match(app, inputRule);
  assert.match(app, tickRule);
  const both = app.replace(inputRule, `onInput(ctx) {
    ${guard} const { input, commitChange } = ctx;`)
    .replace(tickRule, `tick(ctx) {
    ${guard} const { input, delta, commitChange } = ctx;`);
  const onlyInput = both.replace(/\btick\(ctx\).*?assertions:/s, 'assertions:');
  assert.doesNotMatch(onlyInput, /tick\(ctx\)/);
  const onlyTick = onlyInput.replace('onInput(ctx)', 'tick(ctx)');
  for (const code of [both, onlyInput, onlyTick]) {
    const p = project(code);
    const { entry } = await p.start();
    p.key('Space', true); p.tick();
    assert.equal(p.score(), 'Score 1');
    assert.deepEqual(p.diagnostics, []);
    await p.close(entry);
  }
});

test('contacts survive an input-only frame and count real signals once with or without a keyup', async () => {
  for (const release of [false, true]) {
    let notify;
    const contact = { name: 'hit', listen(fn) { notify = fn; } };
    const p = project(fallingBody(`
      const count = level.contact.count;
      if (count !== level.contact.count) throw Error('destructive read');
      commitChange('reward', d => { d.score += count; });
    `), { contact, observe: () => ({}) });
    const { entry } = await p.start();
    assert.equal(p.command('record', { manual: true }).kind, 'ack');
    const capture = advance => p.command('capture-step', { advance: { steps: 1, ...advance } });
    capture({ input: [{ action: 'left', pressed: true }] });
    p.tick();
    notify(); notify();
    capture({ inputOnly: true, inputTimeMs: 0, input: [{ action: 'right', pressed: true }] });
    assert.equal(contact.count, undefined);
    capture({ input: release ? [{ action: 'left', pressed: false }] : [] });
    p.tick();
    capture({}); p.tick();
    const frames = p.events.filter(e => e.kind === 'frame').map(e => e.frame);
    assert.deepEqual(frames.map(f => [f.store.score, f.effects.length]), [[0, 0], [0, 0], [2, 2], [2, 0]]);
    assert.equal(contact.count, undefined);
    await p.close(entry);
    notify();
  }
});

test('motion writes synchronously and each rising edge delivers on the next physics step, including replay', async () => {
  const code = fallingBody(`
    const body = read().body;
    level.saved = level.motion.run;
    level.motion.run(body, () => ({ y: body.y + 1 }));
    if (read().body.y !== step) throw Error('late sample');
    if (step === 1) scope.schedule('reward', step + 1);
    const reward = scope.timerDue('reward') ? 1 + scope.random('reward') % 7 : 0;
    const hits = level.contact.count;
    commitChange('reward', d => { d.score += reward; d.x += hits; });
  `);
  const scene = () => ({ motion: { key: 'body' }, observe: () => ({}),
    contact: { name: 'landed', inside: s => [1, 2, 4].includes(s.body.y) } });
  const level = scene();
  const p = project(code, level);
  const { entry } = await p.start();
  const { contract, initial } = p.events.find(e => e.kind === 'ready' && e.contract);
  p.record();
  p.key('ArrowLeft', true); p.key('ArrowLeft', false); p.post(); p.tick(5);
  const frames = p.events.filter(e => e.kind === 'frame').map(e => e.frame);
  assert.deepEqual(frames.map(f => [f.store.x, f.store.score, f.store.body.y]), [
    [100, 0, 1], [101, 6, 2], [101, 6, 3], [101, 6, 4], [102, 6, 5],
  ]);
  assert.deepEqual(frames[1].storeCommits.map(c => c.reason), ['native-writeback', 'reward']);
  assert.equal(level.motion.run, undefined);
  assert.throws(() => level.saved({}, () => ({})), /tick has ended/);
  await p.close(entry);

  const replay = project(code, scene());
  const { entry: second } = await replay.start();
  assert.equal(replay.command('prepare', { contract, initial, steps: frames.length }).kind, 'ack');
  assert.equal(replay.command('source', { frames }).kind, 'ack');
  assert.equal(replay.command('seek', { step: frames.length }).kind, 'ack');
  replay.tick(frames.length);
  assert.equal(replay.events.at(-1).kind, 'parked');
  assert.equal(replay.x(), 102);
  assert.deepEqual(replay.diagnostics, []);
  await replay.close(second);
});

test('stale, reentrant and asynchronous motion aborts and clears the tick binding', async () => {
  const replace = "commitChange('replace', d => { d.body = { y: 3 }; });";
  for (const [before, during, calls, message] of [
    [replace, '', 0, 'Stale target'],
    ['', replace, 1, 'Stale target'],
    ['', 'level.motion.run(stale, sample);', 1, 'Reentrant sampling'],
    ['', 'return Promise.resolve({ y: 1 });', 1, 'Sample must be synchronous'],
    ['', 'return [];', 1, 'Invalid native sample'],
    ['', 'throw Error("drop failed");', 1, 'drop failed'],
  ]) {
    const level = { calls: 0, motion: { key: 'body' }, observe: () => ({}) };
    const p = project(fallingBody(`
      const stale = read().body;
      ${before}
      function sample() { level.calls++; ${during} return { y: 10 }; }
      level.motion.run(stale, sample);
    `), level);
    const { entry } = await p.start();
    p.record();
    p.key('Space', true); p.post(); p.tick();
    assert.equal(level.calls, calls);
    assert.equal(level.motion.run, undefined);
    assert.equal(p.score(), 'Score 0');
    assert.equal(p.diagnostics.at(-1).message, 'tick: Motion body: ' + message);
    assert(!p.events.some(event => event.kind === 'frame'));
    assert(p.events.some(event => event.kind === 'capture-ended' && event.through === 0));
    await p.close(entry);
  }
});

test('catching a failed drop cannot publish a frame with stale motion', async () => {
  const level = { motion: { key: 'body' }, y: 0, observe: () => ({ y: level.y }) };
  const p = project(fallingBody(`
    try {
      level.motion.run(read().body, () => {
        level.y++;
        throw Error('sampling failed after moving');
      });
    } catch {
      commitChange('fallback', draft => { draft.score++; });
    }
  `), level);
  const { entry } = await p.start();
  p.record();
  p.key('Space', true); p.post(); p.tick();
  assert.equal(level.y, 1);
  assert.equal(p.score(), 'Score 0');
  assert.equal(p.diagnostics.at(-1)?.message, 'tick: Motion body: sampling failed after moving');
  assert(!p.events.some(event => event.kind === 'frame'));
  assert(p.events.some(event => event.kind === 'capture-ended' && event.through === 0));
  await p.close(entry);
});

test('a bad second solver sample aborts the whole frame and reports the field', async () => {
  for (const bad of [{ right: { y: NaN } }, { unknown: { y: 2 } }, { right: null }]) {
    const p = project(fallingBody('').replace('body: { y: 0 }', 'body: { y: 0 }, right: { y: 0 }'), {
      observe: () => ({}), afterSolve: () => ({ body: { y: 7 }, ...bad }),
    });
    const { entry } = await p.start();
    p.record();
    p.key('Space', true); p.post(); p.tick();
    assert.equal(p.score(), 'Score 0');
    assert(!p.events.some(event => event.kind === 'frame'));
    assert(p.events.some(event => event.kind === 'capture-ended' && event.through === 0));
    assert.match(p.diagnostics.at(-1).message, /Scene writeback (right|unknown)/);
    await p.close(entry);
  }
});

test('async callbacks, invalid observations and escaped writes cannot publish a failed frame', async () => {
  for (const code of [
    app.replace('onInput(', 'async onInput('),
    app.replace('tick(', 'async tick('),
    app.replace("'score', d", "'score', async d"),
    app.replace('s.score > 0', 's.score ? 1 : false'),
    app.replace('function Game()', 'let saved; function Game()')
      .replace('const n =', 'saved = commitChange; const n =')
      .replace('const dir =', "saved('late', d => { d.score++ }); const dir ="),
  ]) {
    assert.notEqual(code, app);
    const p = project(code);
    const { entry } = await p.start();
    p.record();
    p.key('Space', true); p.post(); p.tick();
    assert.equal(p.score(), 'Score 0');
    assert.match(p.diagnostics.at(-1).message, /onInput|tick|assertions.scored/);
    assert(!p.events.some(event => event.kind === 'frame'));
    assert(p.events.some(event => event.kind === 'capture-ended'));
    await p.close(entry);
  }
});

for (const key of ['ArrowUp', 'KeyW', 'KeyS', 'Enter']) {
  for (const recorded of [false, true]) {
    test(`${recorded ? 'Capture' : 'Driver'} merges ${key} and Space until both keys are released`, async () => {
      const edited = app.replace("['Space']", JSON.stringify(['Space', key]));
      assert.notEqual(edited, app);
      const p = project(edited, undefined, recorded);
      const { entry } = await p.start();
      if (recorded) p.record();
      for (const [code, pressed, score] of [
        ['Space', true, 1], [key, true, 1], ['Space', false, 1], [key, false, 1], [key, true, 2],
      ]) {
        p.key(code, pressed);
        if (recorded) p.post();
        p.tick();
        assert.equal(p.score(), 'Score ' + score);
      }
      if (recorded) {
        const samples = p.events.filter(e => e.kind === 'frame').flatMap(e => e.frame.inputEvidence?.samples ?? []);
        assert.deepEqual(samples.filter(s => s.control === key).map(s => s.phase), ['down', 'up', 'down']);
      }
      assert.deepEqual(p.diagnostics, []);
      await p.close(entry);
    });
  }
}

function editTick(body, methods) {
  const edited = app.replace(tickRule,
    `tick({ input, delta, commitChange, ${methods} }) {\n${body}\n`);
  assert.notEqual(edited, app);
  return edited;
}

test('only physics steps deliver timers during capture and replay', async () => {
  const code = editTick(`
    if (step === 1) schedule('bonus', 2);
    if (timerDue('bonus')) commitChange('pay', d => { d.score += 100 });
  `, 'step, schedule, timerDue').replace(inputRule, `onInput(ctx) {
    if ('schedule' in ctx || 'timerDue' in ctx) throw Error('timer exposed in onInput');
    const { input, commitChange } = ctx;
  `);
  assert.match(code, /onInput\(ctx\)/);
  const p = project(code);
  const { entry } = await p.start();
  const { contract, initial } = p.events.find(e => e.kind === 'ready' && e.contract);
  assert.equal(p.command('record', { manual: true }).kind, 'ack');
  for (const pressed of [true, false]) {
    const input = [{ action: 'add', pressed }];
    p.command('capture-step', { advance: { steps: 1, inputOnly: true, inputTimeMs: 0, input } });
    p.command('capture-step', { advance: { steps: 1 } });
    p.tick();
  }
  const frames = p.events.filter(e => e.kind === 'frame').map(e => e.frame);
  assert.deepEqual(frames.map(f => [f.kind, f.simulationStep, f.store.score, f.effects]), [
    ['input-only', 0, 1, []],
    ['tick', 1, 1, []],
    ['input-only', 1, 1, []],
    ['tick', 2, 101, [{ kind: 'timer', name: 'bonus', value: 2 }]],
  ]);
  await p.close(entry);

  const replay = project(code);
  const { entry: second } = await replay.start();
  assert.equal(replay.command('prepare', { contract, initial, steps: 4 }).kind, 'ack');
  assert.equal(replay.command('source', { frames }).kind, 'ack');
  assert.equal(replay.command('seek', { step: 4 }).kind, 'ack');
  replay.tick(4);
  assert.equal(replay.events.at(-1).kind, 'parked');
  assert.equal(replay.events.at(-1).step, 4);
  assert.equal(replay.score(), 'Score 101');
  assert.deepEqual(replay.diagnostics, []);
  await replay.close(second);
});

test('a read saved from onInput expires before tick in the same step', async () => {
  const p = project(app.replace('function Game()', 'let late; function Game()')
    .replace(inputRule, 'onInput({ input, commitChange, read }) { late = read;')
    .replace('const dir =', 'late(); const dir ='));
  const { entry } = await p.start();
  p.record();
  p.key('Space', true); p.post(); p.tick();
  assert.match(p.diagnostics.at(-1).message, /onInput has ended/);
  assert.equal(p.score(), 'Score 0');
  assert(!p.events.some(e => e.kind === 'frame'));
  await p.close(entry);
});

for (const method of ['schedule', 'timerDue']) {
  test(method + ' expires when tick ends', async () => {
    const p = project('let late;\n' + editTick(`if (late) late('bonus', 6); late = ${method};`, method));
    const { entry } = await p.start();
    p.record();
    p.key('Space', true); p.post(); p.tick(2);
    assert.match(p.diagnostics.at(-1).message, /tick has ended/);
    assert.deepEqual(p.events.filter(e => e.kind === 'frame').map(e => e.frame.step), [1]);
    await p.close(entry);
  });
}

test('an expired activePointers cannot read a later tick or publish its staged score', async () => {
  const code = editTick('if (late) late(); late = activePointers;', 'activePointers')
    .replace('  bindStore,', '  bindStore, pointers: true,');
  const p = project('let late;\n' + code);
  const { entry } = await p.start();
  p.command('record', { manual: true });
  for (let i = 0; i < 2; i++) {
    p.command('capture-step', { advance: { steps: 1, input: [{ action: 'add', pressed: true }, { action: 'add', pressed: false }] } });
    p.tick();
  }
  assert.match(p.diagnostics.at(-1).message, /tick has ended/);
  assert.deepEqual(p.events.filter(e => e.kind === 'frame').map(e => e.frame.step), [1]);
  assert.equal(p.score(), 'Score 1');
  await p.close(entry);
});

for (const [method, call, reason] of [
  ['readStorage', "readStorage('slot')", /readStorage requires storage/],
  ['writeStorage', "writeStorage('slot', 1)", /writeStorage requires storage/],
  ['random', "random('roll')", /random requires a configured seed/],
  ['activePointers', 'activePointers()', /activePointers requires pointers: true/],
  ['pointerEvents', 'pointerEvents()', /pointerEvents requires pointers: true/],
]) {
  test(method + ' diagnoses missing configuration without publishing staged input', async () => {
    const p = project(editTick(call + ';', method));
    const { entry } = await p.start();
    p.record();
    p.key('Space', true); p.post(); p.tick();
    assert.match(p.diagnostics.at(-1).message, reason);
    assert.equal(p.score(), 'Score 0');
    assert(!p.events.some(e => e.kind === 'frame'));
    assert(p.events.some(e => e.kind === 'capture-ended'));
    await p.close(entry);
  });
}

test('startup rejects empty assertions and empty actions without pointers', async () => {
  for (const [code, reason] of [
    [app.replace(/actions: .*/, 'actions: {},'), /GAME_COUNT \/actions /],
    [app.replace(/assertions: \{.*?\n  \},/s, 'assertions: {},'), /GAME_COUNT \/assertions /],
  ]) {
    assert.notEqual(code, app);
    const p = project(code);
    await assert.rejects(p.start(), reason);
    await p.close();
  }
});

test('empty storage and a pointer step without events are valid when enabled', async () => {
  const code = editTick(`
    if (pointerEvents().length || readStorage('slot') !== undefined) throw Error('unexpected initial value');
    writeStorage('slot', 7);
    commitChange('load', d => { d.score = readStorage('slot'); });
  `, 'pointerEvents, readStorage, writeStorage').replace('  bindStore,', '  bindStore, pointers: true, storage: {},');
  const p = project(code);
  const { entry } = await p.start();
  p.record();
  p.key('ArrowRight', true); p.post(); p.tick();
  assert.deepEqual(p.diagnostics, []);
  assert.equal(p.score(), 'Score 7');
  await p.close(entry);
});
