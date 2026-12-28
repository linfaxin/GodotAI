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
