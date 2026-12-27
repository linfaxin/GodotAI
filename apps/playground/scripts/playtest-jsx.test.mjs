import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import React from 'react';
import ts from 'typescript';
import * as engine from '@godot-js/react/engine';
import * as playtest from '@godot-js/engine/playtest/game';
import { createRuntimeBinding } from '@godot-js/engine/runtime';
import { createPhysicalInputSource } from '../../../packages/engine/dist/browser/dedicated/worker-input-samples.js';
import { LIVE_STORE_CHANNEL, MAX_PENDING_INPUTS } from '../../../packages/engine/dist/playtest/live.js';
import * as store from '../../../packages/engine/dist/playtest/store.js';
import fixture from '../../../scripts/jsb.react/tests/engine-native-fixture.cjs';

const source = file => readFileSync(new URL('../playtest-template-jsx/' + file, import.meta.url), 'utf8');
const app = source('App.tsx');
const codes = { ArrowLeft: 1, ArrowRight: 2, KeyA: 65, KeyD: 68, KeyJ: 74, Space: 32 };

// Exercise the shipped TSX, React binding, controller and sampler. Only the Godot nodes are simulated.
function project(appSource = app) {
  const f = fixture(), g = f.godot, events = [], diagnostics = [];
  let driver, root, frame = 0, immediate = true;
  g.ColorRect = class ColorRect extends g.Node {
    constructor() { super(); this.properties.size = new g.Vector2(); }
  };
  g.InputEventKey = class {};
  g.Key = { KEY_LEFT: 1, KEY_RIGHT: 2, KEY_A: 65, KEY_D: 68, KEY_J: 74, KEY_SPACE: 32 };
  g.Node.ProcessMode = { PROCESS_MODE_ALWAYS: 3 };
  g.Node.prototype.add_to_group = () => {};
  f.tree.get_node_count_in_group = () => 1;
  g.ResourceLoader = { load: () => ({ instantiate: () => driver = new modules['./Driver'].default() }) };
  Object.assign(g.Engine, { time_scale: 1, physics_ticks_per_second: 60,
    get_physics_frames: () => frame, get_process_frames: () => frame, get_frames_drawn: () => frame });
  const modules = { react: React, godot: g, './Playtest': playtest, './store': store,
    '@godot-js/react/engine': { ...engine, createRoot: (_, options) => root = f.setup({ ...options, immediate }) } };
  for (const file of ['game.ts', 'Driver.ts', 'App.tsx', 'start.ts']) {
    const { outputText } = ts.transpileModule(file === 'App.tsx' ? appSource : source(file), { fileName: file,
      compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    new Function('exports', 'require', outputText)(modules['./' + file.split('.')[0]] = {}, key => modules[key]);
  }
  const host = createRuntimeBinding({ sessionId: 'jsx', role: 'engine',
    onDiagnostic: value => diagnostics.push(value), onPlaytest: value => events.push(value) });
  host.beginNativeEpoch('native');
  const post = () => { frame++; driver._godotai_playtest_settled(); };
  const tick = (count = 1) => {
    for (let i = 0; i < count; i++) { driver._physics_process(1 / 60); post(); root.flush(); }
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
  const score = () => node(g.Label).properties.text;
  async function start(early = false) {
    immediate = !early;
    const entry = host.openEntry();
    const pending = modules['./start'].start({ mount: f.container, entry: entry.capability, host: entry.host });
    if (early) entry.close();
    let done;
    // The host drains native retirements even when startup itself rejects.
    try { [done] = await Promise.all([pending, f.flushDeletes()]); } finally { entry.finishStartup(done); }
    driver._ready();
    post();
    const status = command('describe');
    assert.equal(status.controlled, true);
    assert.equal(status.step, 0);
    assert.equal(x(), 100);
    assert.equal(score(), 'Score 0');
    return { driver, done, entry };
  }
  async function close(entry) {
    entry?.close();
    for (let i = 0; i < 4; i++) { await host.drainClose(); await f.flushDeletes(); }
    assert.equal(f.container.children.length, 0);
    assert.equal(host.playtestStatus(), undefined);
    if (driver) assert.equal(f.calls.filter(([method, node]) => method === 'queue_free' && node === driver).length, 1);
  }
  return { start, close, command, live, post, tick, x, score, record, key, sampler, events, diagnostics };
}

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
    assert.equal(frame.store.score, score);
    assert.equal(frame.assertions.scored, score >= 2);
  }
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
    [app.replace("'KeyD'", "'KeyJJ'"), /actions.right.*KeyJJ/],
    [app.replace("'KeyD'", "'KeyA'"), /actions.right.*KeyA/],
    [app.replace("['Space']", '[]'), /actions.add/],
    [app.replace('x: 100', 'x: NaN'), /finite|number|Store/i],
    [app.replace(/onInput\(.*?assertions:/s, 'assertions:'), /onInput or tick/],
    [app.replace('s.score > 0', '0'), /assertions.scored/],
    [app.replace('function Game() {', 'function Game() { throw Error("render failed");'), /render failed/],
  ]) {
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

test('async callbacks, invalid observations and escaped writes cannot publish a failed frame', async () => {
  for (const code of [
    app.replace('onInput(', 'async onInput('),
    app.replace('tick(', 'async tick('),
    app.replace("'score', draft", "'score', async draft"),
    app.replace('s.score > 0', 's.score ? 1 : false'),
    app.replace('function Player()', 'let saved; function Player()')
      .replace('const n =', 'saved = commitChange; const n =')
      .replace('const dir =', "saved('late', d => { d.score++ }); const dir ="),
  ]) {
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
