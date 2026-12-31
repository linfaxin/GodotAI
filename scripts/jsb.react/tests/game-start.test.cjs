const test = require('node:test');
const assert = require('node:assert/strict');
const { createGameStore, renderGame } = require('@godot-js/react/game');
const fixture = require('./engine-native-fixture.cjs');

function game() {
  const f = fixture();
  const ctx = { godot: f.godot, mount: f.container };
  const { bindStore } = createGameStore({ x: 0 });
  const start = renderGame(() => null, {
    bindStore, stateVersion: 'runner', actions: { left: ['ArrowLeft'] },
    tick() {},
    assertions: { moved: { kind: 'target', test: s => s.x !== 0 } },
  });
  f.godot.Key = { KEY_LEFT: 37n };
  return { f, ctx, start };
}

test('a failed driver startup releases the mount and retires any attached driver', async () => {
  const { f, ctx, start } = game();
  for (const scene of [null, { instantiate: () => null }]) {
    f.godot.ResourceLoader = { load: () => scene };
    await assert.rejects(start(ctx), /Unable to instantiate res:\/\/driver.tscn/);
  }

  const driver = new f.Node();
  f.godot.ResourceLoader = { load: () => ({ instantiate: () => driver }) };
  const attach = f.container.add_child.bind(f.container);
  f.container.add_child = child => {
    assert.equal(child, driver);
    assert.equal(child.group, '__godotai_playtest_v1');
    assert.equal(child.keys.get(37), 'left');
    assert.equal(typeof child.playtest.command, 'function');
    attach(child);
    throw Error('failed while attaching');
  };
  await assert.rejects(start(ctx), /failed while attaching/);
  assert.equal(driver.get_parent(), null);
  assert.equal(f.calls.filter(([method, node]) => node === driver && method === 'queue_free').length, 1);
  await f.flushDeletes();
  assert.equal(driver.alive, false);
});

test('an error detaching the driver still retires it exactly once', async () => {
  const { f, ctx, start } = game();
  const driver = new f.Node();
  f.godot.ResourceLoader = { load: () => ({ instantiate: () => driver }) };
  const done = await start(ctx);
  const detach = f.container.remove_child.bind(f.container);
  f.container.remove_child = child => { detach(child); throw Error('failed while detaching'); };
  const pending = done();
  assert.equal(done(), pending);
  await assert.rejects(pending, /failed while detaching/);
  await f.flushDeletes();
  assert.equal(driver.alive, false);
  assert.equal(f.calls.filter(([method, node]) => node === driver && method === 'queue_free').length, 1);
});

test('a native scene requiring writeback rejects a missing post-solve method before mounting the driver', async () => {
  const { f, ctx, start } = game();
  const driver = new f.Node();
  f.godot.ResourceLoader = { load: () => ({ instantiate: () => driver }) };
  await assert.rejects(start({ ...ctx, scene: { afterSolve() { return {}; }, validate: () => true, observe: () => ({}), present() {} } }), /post-solve driver/);
  assert.equal(driver.get_parent(), null);
  assert.equal(f.calls.filter(([method, node]) => node === driver && method === 'queue_free').length, 1);
  await f.flushDeletes();
  assert.equal(driver.alive, false);
});

test('invalid author options fail before initialization, React registration or Driver creation', async () => {
  const f = fixture();
  const ctx = { godot: f.godot, mount: f.container };
  const calls = [];
  const { bindStore } = createGameStore(() => { calls.push('init'); return { score: 0 }; });
  const rule = { kind: 'target', test: () => true };
  const options = { bindStore, stateVersion: 'runner', actions: { jump: ['Space'] }, tick() {}, assertions: { scored: rule } };
  f.godot.Key = { KEY_SPACE: 32n, KEY_ENTER: 32 };
  f.godot.ResourceLoader = { load() { calls.push('driver'); return null; } };
  const session = require('@godot-js/react/engine').EngineSession.for(f.godot);
  const register = session.register.bind(session);
  session.register = root => { calls.push('root'); register(root); };
  const invalid = { toString() { calls.push('coerced'); return 'jump'; } };
  const many = value => Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['a' + i, value]));
  const cases = [
    [null, /^GAME_CONFIG "" /],
    [[], /^GAME_CONFIG "" /],
    [{ actions: [['Space']] }, /^GAME_CONFIG \/actions /],
    [{ assertions: [rule] }, /^GAME_CONFIG \/assertions /],
    [{ storage: null }, /^GAME_STORAGE \/storage /],
    [{ storage: [] }, /^GAME_STORAGE \/storage /],
    [{ storage: { private: '分'.repeat(2800) } }, /^GAME_STORAGE \/storage /],
    [{ pointers: 'false', actions: {} }, /^GAME_CONFIG \/pointers /],
    [{ pointers: false }, /^GAME_CONFIG \/pointers /],
    [{ seed: 0 }, /^GAME_SEED \/seed /],
    [{ seed: 4294967296 }, /^GAME_SEED \/seed /],
    [{ actions: many(['Space']) }, /^GAME_COUNT \/actions /],
    [{ assertions: many(rule) }, /^GAME_COUNT \/assertions /],
    ...[undefined, null, 42, invalid, 'x'.repeat(81)].map(stateVersion => [{ stateVersion }, /^GAME_ID \/stateVersion /]),
    [{ actions: { '跳/跃~\n': ['Space'] } }, /^GAME_ID \/actions\/跳~1跃~0\\n /],
    [{ assertions: { 得分: rule } }, /^GAME_ID \/assertions\/得分 /],
    [{ assertions: { scored: null } }, /^GAME_ASSERTION \/assertions\/scored /],
    [{ assertions: { scored: [] } }, /^GAME_ASSERTION \/assertions\/scored /],
    [{ assertions: { scored: { ...rule, kind: ['target'] } } }, /^GAME_ASSERTION \/assertions\/scored\/kind /],
    [{ assertions: { scored: { ...rule, test: null } } }, /^GAME_ASSERTION \/assertions\/scored\/test /],
    [{ actions: { jump: [invalid] } }, /^GAME_KEY \/actions\/jump\/0 /],
    [{ actions: { jump: ['Space'], fire: ['Space'] } }, /^GAME_KEY \/actions\/fire\/0 .*\/actions\/jump\/0/],
    [{ actions: { jump: ['Space', 'Enter'] } }, /^GAME_KEY \/actions\/jump\/1 .*\/actions\/jump\/0/],
    [{ actions: { jump: ['KeyA'] } }, /^GAME_KEY \/actions\/jump\/0 .*KeyA/],
  ];
  for (const [change, expected] of cases) {
    const config = !change || Array.isArray(change) ? change : { ...options, ...change };
    await assert.rejects(renderGame(() => null, config)(ctx), error => {
      assert.match(error.message, expected);
      assert.doesNotMatch(error.message, /[\r\n]|分{12}/);
      return true;
    });
    assert.deepEqual(calls, []);
    assert.equal(f.container.children.length, 0);
  }
  // The same mount accepts a corrected project. Neither input mode needs a keyboard.
  Object.defineProperty(f.godot, 'Key', { get() { throw Error('unexpected keyboard access'); } });
  f.godot.ResourceLoader = { load: () => ({ instantiate() { calls.push('driver'); return new f.Node(); } }) };
  for (const input of [{ actions: { fire: ['Gamepad0.Button0'] } }, { actions: {}, pointers: true }]) {
    const close = await renderGame(() => null, { ...options, ...input, storage: {}, seed: 4294967295 })(ctx);
    assert.deepEqual(calls.splice(0), ['init', 'root', 'driver']);
    await close();
    await f.flushDeletes();
    assert.equal(f.container.children.length, 0);
  }
});

test('digit bindings give native and recorded play the same actions', async () => {
  const f = fixture();
  const { bindStore } = createGameStore({ selected: 0 });
  const driver = new f.Node();
  f.godot.ResourceLoader = { load: () => ({ instantiate: () => driver }) };
  f.godot.Key = {};
  const actions = {};
  for (let n = 0; n < 10; n++) {
    f.godot.Key['KEY_' + n] = BigInt(48 + n);
    actions['select' + n] = ['Digit' + n];
  }
  const start = renderGame(() => null, {
    bindStore, stateVersion: 'digits', actions, tick() {},
    assertions: { won: { kind: 'target', test: () => false } },
  });
  const dispose = await start({ godot: f.godot, mount: f.container });
  for (let n = 0; n < 10; n++) {
    assert.equal(driver.keys.get(48 + n), 'select' + n);
    assert.equal(driver.playtest.game.inputMap.keys['Digit' + n], 'select' + n);
  }
  await dispose();
});

test('all letter keys share the 32 binding budget with gamepads', async () => {
  const f = fixture();
  const { bindStore } = createGameStore({ selected: 0 });
  const driver = new f.Node();
  f.godot.ResourceLoader = { load: () => ({ instantiate: () => driver }) };
  const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
  f.godot.Key = Object.fromEntries(letters.map(c => ['KEY_' + c, BigInt(c.charCodeAt(0))]));
  const keys = letters.map(c => 'Key' + c);
  const start = renderGame(() => null, {
    bindStore, stateVersion: 'letters', actions: { select: keys }, tick() {},
    assertions: { won: { kind: 'target', test: () => false } },
  });
  for (let n = 0; n < 6; n++) {
    f.godot.Key['KEY_' + n] = BigInt(48 + n);
    keys.push('Digit' + n);
  }
  const ctx = { godot: f.godot, mount: f.container };
  const dispose = await start(ctx);
  for (const c of letters) {
    assert.equal(driver.keys.get(c.charCodeAt(0)), 'select');
    assert.equal(driver.playtest.game.inputMap.keys['Key' + c], 'select');
  }
  await dispose();
  keys.push('Gamepad0.Button0');
  await assert.rejects(start(ctx), /GAME_COUNT.*32/);
});
