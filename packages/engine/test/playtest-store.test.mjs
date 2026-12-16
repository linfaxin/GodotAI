import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController, readPlaytestStoreCommits } from '../dist/playtest/game.js';

test('settled Store history retains two writes in one step without publishing the intermediate state', () => {
  const store = new ControlledPlaytestStore('history-v1', { count: 0 }, undefined, { maxHistoryDuration: 40 });
  const history = store.storeHistory;
  const changes = [];
  store.reader.subscribe(() => changes.push(store.value.count));
  store.begin(1);
  store.commitChange('damage', draft => { draft.count--; });
  store.commitChange('heal', draft => { draft.count++; });
  assert.equal(history.getHistoryLength(), 1);
  store.finish();
  assert.deepEqual(changes, []);
  assert.deepEqual(history.dumpRange(1).frames.map(item => [item.reason, item.state.count]), [['damage', -1], ['heal', 0]]);
  assert.deepEqual(readPlaytestStoreCommits({ step: 1, store: store.value, storeCommits: store.frameStoreCommits(store.value) })
    .map(item => [item.reason, item.store.count]), [['damage', -1], ['heal', 0]]);

  history.travelToIndex(1);
  assert.deepEqual(changes, [-1]);
  const epoch = history.getPruneEpoch();
  store.begin(2);
  store.commitChange('recover', draft => { draft.count = 5; });
  store.finish();
  assert.equal(history.getPruneEpoch(), epoch + 1);
  assert.equal(history.getFrameInfoAt(2).reason, 'recover');
  const dump = history.dump();
  assert(dump.frames.every(frame => frame.operations === undefined));
  assert.throws(() => history.restoreFromDump({ ...dump, currentFrameIndex: -1 }), /Invalid Store history/);
  assert.equal(store.value.count, 5);

  const updated = new ControlledPlaytestStore('history-v2', { count: 0, lives: 3 });
  assert.equal(updated.storeHistory.mergeFrom(dump), true);
  assert.deepEqual(updated.value, { count: 5, lives: 3 });
  updated.storeHistory.onSeek(history.getFrameInfoAt(1).tickedTimeMs);
  assert.deepEqual(updated.value, { count: -1, lives: 3 });
  for (let step = 3; step <= 6; step++) {
    store.begin(step);
    store.commitChange('tick', draft => { draft.count++; });
    store.finish();
  }
  assert(history.getPruneEpoch() > epoch + 1);
  assert(history.getHistoryDuration() < 60);
});

test('history migration replays a recorded reset and preserves newly added nested defaults', () => {
  const original = new ControlledPlaytestStore('v1', { count: 0, profile: { stage: 0 } });
  const expected = [[1, 'increment', 1], [2, 'reset', 0]];
  for (const [step, reason, count] of expected) {
    original.begin(step);
    original.commitChange(reason, draft => { draft.count = count; draft.profile.stage = count; });
    original.finish();
  }
  const updated = new ControlledPlaytestStore('v2', { count: 10, profile: { stage: 10, active: true } });
  assert.equal(updated.storeHistory.mergeFrom(original.storeHistory), true);
  assert.deepEqual(updated.storeHistory.dump().frames.map(({ reason, state }) => [reason, state.count, state.profile]), [
    ['init', 10, { stage: 10, active: true }], ['increment', 1, { stage: 1, active: true }], ['reset', 0, { stage: 0, active: true }],
  ]);
});

test('Store operations distinguish an element update from replacement and reject reordered migration', () => {
  const initial = { players: [{ id: 'hero', hp: 2 }, { id: 'boss', hp: 4 }] };
  const original = new ControlledPlaytestStore('v1', initial, undefined, {recordOperations:true});
  original.begin(1);
  original.commitChange('damage', draft => { draft.players[0].hp = 1; });
  original.commitChange('recover', draft => { draft.players[0].hp = 2; });
  original.finish();
  const history = original.storeHistory.dump();
  assert.deepEqual(history.frames.slice(1).map(frame => frame.operations), [
    [{ kind: 'set', path: ['players', '0', 'hp'], value: 1 }],
    [{ kind: 'set', path: ['players', '0', 'hp'], value: 2 }],
  ]);
  const initialV2 = { players: initial.players.map(player => ({ ...player, mana: 7 })) };
  const updated = new ControlledPlaytestStore('v2', initialV2);
  assert.equal(updated.storeHistory.mergeFrom(history), true);
  updated.storeHistory.travelToIndex(1);
  assert.deepEqual(updated.value.players[0], { hp: 1, id: 'hero', mana: 7 });
  const reordered = new ControlledPlaytestStore('v2', { players: initialV2.players.toReversed() });
  const before = reordered.value;
  assert.equal(reordered.storeHistory.mergeFrom(history), false);
  assert.equal(reordered.value, before);

  original.begin(2);
  original.commitChange('replace', draft => { draft.players = [{ id: 'hero', hp: 1 }]; });
  original.finish();
  assert.deepEqual(original.storeHistory.getFrameInfoAt(3).operations, [
    { kind: 'set', path: ['players'], value: [{ hp: 1, id: 'hero' }] },
  ]);
  assert.equal(updated.storeHistory.mergeFrom(original.storeHistory, {requireOperations:true}), true);
  assert.deepEqual(updated.value.players, [{ hp: 1, id: 'hero' }]);
});

test('strict history migration preserves an explicit reset within a changed commit', () => {
  const original = new ControlledPlaytestStore('v1', {round:0, profile:{stats:{hp:10}}}, undefined, {recordOperations:true});
  original.begin(1);
  original.commitChange('restart', draft => {
    draft.round++;
    draft.profile.stats = {hp:10};
  });
  original.finish();

  const dump = original.storeHistory.dump();
  assert.deepEqual(dump.frames[1].operations, [
    {kind:'set', path:['profile','stats'], value:{hp:10}},
    {kind:'set', path:['round'], value:1},
  ]);
  const updated = new ControlledPlaytestStore('v2', {round:0, profile:{stats:{hp:20,mana:5}}});
  assert.equal(updated.storeHistory.mergeFrom(dump,{requireOperations:true}),true);
  assert.deepEqual(updated.value,{round:1, profile:{stats:{hp:10}}});
  assert.deepEqual(original.frameStoreCommits(original.value), [
    {reason:'restart', timestamp:dump.frames[1].timestamp},
  ]);
});

test('moved draft entries reconstruct every commit and cannot overwrite incompatible arrays', () => {
  const initial = { players: [{ id: 'hero', hp: 2 }, { id: 'boss', hp: 4 }], overlay: { visible: true, detail: true } };
  const original = new ControlledPlaytestStore('v1', initial, undefined, {recordOperations:true});
  original.begin(1);
  original.update(draft => {
    const moved = draft.players[0];
    draft.players.splice(0, 1);
    draft.players.push(moved);
    moved.hp = 3;
    delete draft.overlay.detail;
  });
  original.finish();
  const history = original.storeHistory.dump();
  assert.deepEqual(history.frames[1].operations, [
    { kind: 'delete', path: ['overlay', 'detail'] },
    { kind: 'array', path: ['players'], value: [{ id: 'boss', hp: 4 }, { id: 'hero', hp: 3 }] },
  ]);
  const restored = new ControlledPlaytestStore('v1', initial);
  restored.storeHistory.restoreFromDump(history);
  assert.deepEqual(restored.value, original.value);
  const updated = new ControlledPlaytestStore('v2', { ...initial, players: [{ ...initial.players[0], mana: 7 }, initial.players[1]] });
  assert.equal(updated.storeHistory.mergeFrom(history), false);
  const frame = original.frameStoreCommits(original.value, false, 70);
  assert.deepEqual(frame, [{ reason: 'update', timestamp: history.frames[1].timestamp }]);
  history.frames[1].operations[0].path = ['overlay', 'visible'];
  assert.throws(() => restored.storeHistory.restoreFromDump(history), /do not reconstruct/);
});

test('migration replays a child edit after its parent is created, preserving unrelated defaults', () => {
  const source = new ControlledPlaytestStore('v1', { round: 0 }, undefined, { recordOperations: true });
  source.begin(1);
  source.commitChangeCompat('spawn', draft => {
    draft.player = { hp: 10 };
    source.update(child => { child.player.hp--; });
  });
  source.finish();
  const updated = new ControlledPlaytestStore('v2', { round: 0, music: true });
  assert.equal(updated.storeHistory.mergeFrom(source.storeHistory, { requireOperations: true }), true);
  assert.deepEqual(updated.value, { round: 0, music: true, player: { hp: 9 } });
  updated.storeHistory.travelToIndex(0);
  assert.deepEqual(updated.value, { round: 0, music: true });
});

test('compatibility operations see prior batches during replay and migration', () => {
  const initial = { items: [], old: { n: 1 } };
  const source = new ControlledPlaytestStore('compat', initial, undefined, { recordOperations: true });
  source.begin(1);
  source.commitChangeCompat('nested', root => {
    root.parent = { score: 1, temporary: 2 };
    root.items.push({ id: 'one', hp: 2 });
    delete root.old;
    source.update(child => {
      child.parent.score++;
      delete child.parent.temporary;
      child.items[0].hp--;
      child.old = { n: 3 };
    });
  });
  source.finish();
  const dump = source.storeHistory.dump();
  assert.equal(dump.frames.length, 2);
  assert.ok(dump.frames[1].operations.length > 1);
  const copy = new ControlledPlaytestStore('compat', { old: { n: 1 }, items: [] });
  copy.storeHistory.restoreFromDump(dump);
  assert.deepEqual(copy.value, { items: [{ id: 'one', hp: 1 }], old: { n: 3 }, parent: { score: 2 } });
  assert.equal(copy.storeHistory.mergeFrom(dump, { requireOperations: true }), true);
  assert.deepEqual(copy.storeHistory.dump(), dump);
  const added = new ControlledPlaytestStore('added', { ...initial, music: true });
  assert.equal(added.storeHistory.mergeFrom(dump, { requireOperations: true }), true);
  assert.deepEqual(added.value, { ...copy.value, music: true });
  const changed = new ControlledPlaytestStore('different', { ...initial, items: [{ id: 'other' }] });
  const prior = changed.value;
  assert.equal(changed.storeHistory.mergeFrom(dump, { requireOperations: true }), false);
  assert.equal(changed.value, prior);
  delete dump.frames[1].operations;
  assert.equal(copy.storeHistory.mergeFrom(dump, { requireOperations: true }), false);
});

test('each array edit must preserve density even when the final state is dense', () => {
  const store = new ControlledPlaytestStore('dense', {});
  const dump = store.storeHistory.dump();
  const set = (path, value) => ({ kind: 'set', path, value });
  const whole = set([], { a: [1, 2] });
  const fill = set(['a', '0'], 1), next = set(['a', '1'], 2);
  const install = operations => store.storeHistory.restoreFromDump({
    ...dump, currentFrameIndex: 1,
    frames: [...dump.frames, { ...dump.frames[0], reason: 'edit', state: whole.value, operations }],
  });
  for (const invalid of [
    [set(['a'], []), next, fill],
    [set(['a'], [0, 2]), { kind: 'delete', path: ['a', '0'] }, fill],
    [whole, next], [next, whole], [set(['a'], [0, 2])],
  ]) {
    assert.throws(() => install(invalid));
    assert.deepEqual(store.value, {});
  }
  install([set(['a'], []), fill, next]);
  assert.deepEqual(store.value, whole.value);
  install([whole]);
  assert.deepEqual(store.value, whole.value);
});

test('legacy array commits merge by default and strict migration requires operation evidence', () => {
  const original = new ControlledPlaytestStore('v1', {rooms:['intro']});
  original.begin(1);
  original.update(draft => { draft.rooms.push('boss'); });
  original.finish();
  const updated = new ControlledPlaytestStore('v2', {rooms:['intro-v2'], additionalDefault:true});
  const dump = original.storeHistory.dump();
  assert.equal(updated.storeHistory.mergeFrom(dump, {requireOperations:true}), false);
  assert.deepEqual(updated.value.rooms,['intro-v2']);
  assert.equal(updated.storeHistory.mergeFrom(dump), true);
  assert.deepEqual(updated.value,{rooms:['intro','boss'], additionalDefault:true});
});

test('history migration preserves writes already present in the first retained state', () => {
  const original = new ControlledPlaytestStore('v1', { score: 0 });
  original.begin(1);
  original.update(draft => { draft.score = 5; });
  original.finish();
  for (let step = 2; step <= 602; step++) {
    original.begin(step);
    original.finish(true);
  }
  const dump = original.storeHistory.dump();
  assert.equal(dump.frames[0].state.score, 5);
  const updated = new ControlledPlaytestStore('v2', { score: 1, lives: 3 });
  assert(updated.storeHistory.mergeFrom(dump));
  assert.deepEqual(updated.value, { score: 5, lives: 3 });
});

test('a host storage binding commits with its Store and receives an absolute checkpoint replacement', () => {
  let saved = { slot: 3 };
  let failWrite = false;
  const store = new ControlledPlaytestStore('host-kv-v1', { count: 0 }, undefined, { storageBinding: {
    snapshot: () => ({ ...saved }),
    replace(next, expected) {
      assert.deepEqual(saved, expected);
      assert(Object.isFrozen(next));
      if (failWrite) throw Error('Host storage unavailable');
      saved = { ...next };
    },
  } });
  store.seedStorage({ slot: 7 });
  store.begin(1);
  store.commitChange('collect', draft => { draft.count++; });
  store.writeStorage('slot', 8);
  failWrite = true;
  assert.throws(() => store.finish(), /Host storage unavailable/);
  store.abort();
  assert.deepEqual(saved, { slot: 7 });
  assert.deepEqual(store.value, { count: 0 });
  assert.equal(store.storeHistory.getHistoryLength(), 1);
  failWrite = false;
  store.restoreCheckpoint(5, { count: 2 }, { timers: [], pending: [], heldOrder: [] }, {}, { slot: 9 });
  assert.deepEqual(saved, { slot: 9 });
  assert.deepEqual(store.value, { count: 2 });
});

test('input frames replay independent of physics, including scoped host mutations and held input', () => {
  const create = () => {
    const store = new ControlledPlaytestStore('input-store-v1', { value: 0 }, undefined, { scopedStorage: true });
    const events = [], simulated = [];
    const game = new PlaytestController({ store, staged: {}, contract: { version: 1, stateVersion: store.stateVersion,
      tickRate: 60, inputFrames: true, storage: true, scopedStorage: true, checkpointVersion: 1,
      actions: ['add'], assertions: { reached: 'target' } },
    pause() {}, publish(event) { events.push(event); return true; }, observe: state => ({ native: {}, assertions: { reached: state.value > 0 } }),
    applyInput(step, input, held, inputTimeMs) {
      assert([20, 40].includes(inputTimeMs));
      assert.equal(held.has('add'), input[0]?.pressed ?? held.has('add'));
      if (input[0]?.pressed) {
        store.schedule('due', step + 1);
        store.commitChange('accepted', draft => { draft.value = store.storageScope('chapter').get('score'); });
      }
    },
    advance(step, _input, held, _delta, inputTimeMs) {
      simulated.push(step);
      assert.equal(inputTimeMs, 20);
      assert(held.has('add'));
      assert(store.timerDue('due'));
      store.commitChange('integrated', draft => { draft.value++; });
    }, restore: { validate: () => true, present() {} } });
    const send = (command, values = {}) => game.command({ channel: PLAYTEST_CHANNEL, command, request: events.length + 1, ...values });
    game.ready();
    game.postStep({ physicsFrame: 10, iteration: 10, rendersBeforeStep: 10 });
    return { game, store, events, simulated, send };
  };
  const source = create();
  source.send('record', { manual: true });
  source.send('capture-step', { advance: { steps: 1, inputOnly: true, inputTimeMs: 20, input: [{ action: 'add', pressed: true }], storage: [
    { scope: 'chapter', key: 'score', op: 'set', value: 4 }, { scope: 'other', key: 'score', op: 'set', value: null },
  ] } });
  assert.deepEqual(source.simulated, []);
  source.send('capture-step', { advance: { steps: 1, inputOnly: true, inputTimeMs: 19 } });
  assert.equal(source.events.at(-1).reason, 'invalid-input-time');
  source.send('capture-step', { advance: { steps: 1 } });
  source.game.advance(1 / 60);
  source.game.postStep({ physicsFrame: 11, iteration: 11, rendersBeforeStep: 11 });
  source.send('capture-step', { advance: { steps: 1, inputOnly: true, inputTimeMs: 40, input: [{ action: 'add', pressed: false }],
    storage: [{ op: 'replace-all', value: { other: { score: null } } }] } });
  const [initial] = source.events;
  const frames = source.events.filter(event => event.kind === 'frame').map(event => event.frame);
  assert.deepEqual(frames.map(frame => [frame.step, frame.simulationStep, frame.clock.physicsFrame, frame.kind]), [
    [1, 0, 10, 'input-only'], [2, 1, 11, 'tick'], [3, 1, 11, 'input-only'],
  ]);
  assert.deepEqual(frames[0].checkpoint.timers, [['due', 1]]);
  assert.deepEqual(frames.map(frame => frame.inputTimeMs), [20, 20, 40]);
  assert.deepEqual(frames[2].storage, { other: { score: null } });
  source.send('read-storage', { scope: 'other', key: 'score' });
  assert.equal(source.events.at(-1).found, true);
  assert.equal(source.events.at(-1).value, null);

  const replay = create();
  replay.send('prepare', { contract: initial.contract, initial: initial.initial, steps: 3 });
  replay.send('source', { frames });
  replay.send('seek', { step: 1 });
  assert(replay.events.some(event => event.kind === 'parked' && event.step === 1));
  assert.deepEqual(replay.simulated, []);
  replay.send('resume');
  replay.game.advance(1 / 60);
  replay.game.postStep({ physicsFrame: 111, iteration: 111, rendersBeforeStep: 111 });
  assert.equal(replay.events.at(-1).kind, 'parked');
  assert.equal(replay.events.at(-1).step, 3);
  assert.deepEqual(replay.simulated, [1]);
  assert.deepEqual(replay.store.value, { value: 5 });
  assert.deepEqual(replay.store.storageSnapshot(), frames[2].storage);

  const restored = create();
  restored.send('restore-checkpoint', { frame: frames[0], steps: 3 });
  assert.equal(restored.store.step, 0);
  assert.equal(restored.store.storageScope('chapter').get('score'), 4);
});

test('live storage writes settle after an in-flight solve without consuming game inputs', () => {
  // Use a scoped fixture whose gameplay input handler would produce a Store commit.
  const store = new ControlledPlaytestStore('live-store-v1', { count: 0 }, undefined, { scopedStorage: true });
  const times = [], events = [];
  let scale = 1;
  const contract = { version: 1, stateVersion: store.stateVersion, tickRate: 60, actions: ['count'],
    assertions: { recorded: 'target' }, storage: true, scopedStorage: true, inputFrames: true, variableDelta: true };
  const create = (store, publish, steps) => new PlaytestController({ store, contract, staged: {},
    pause() {}, setPhysicsTimeScale(value) { scale = value; },
    advance(step, edges, _held, delta) { steps.push([step, delta, edges.map(edge => edge.pressed)]); },
    applyInput() { throw Error('Storage writes must not send gameplay input'); },
    publish(event) { publish(event); return true; },
    observe: () => ({ native: {}, assertions: { recorded: true } }),
  });
  const controller = create(store, event => events.push(event), times);
  const send = (command, values = {}) => controller.command({ channel: PLAYTEST_CHANNEL, command, request: events.length + 1, ...values });
  controller.ready();
  controller.postStep(clock(0));
  send('record');
  controller.input('count', true);
  controller.postStep(clock(0));
  controller.advance(1 / 60);
  controller.input('count', false);
  send('capture-storage', { changes: [{ op: 'set', scope: 'save', key: 'slot', value: 7 }] });
  assert.equal(store.storageScope('save').get('slot'), undefined);
  controller.postStep(clock(1));
  assert.equal(events.at(-1).command, 'capture-storage');
  assert.equal(events.at(-1).capturePaused, false);
  assert.equal(events.at(-1).step, 2);
  const write = events.find(event => event.frame?.storageOnly).frame;
  assert.equal(write.deltaMs, 0);
  assert.equal(write.simulationTimeMs, 1000 / 60);
  assert.deepEqual(write.input, []);
  assert.deepEqual(write.held, ['count']);
  send('capture-storage', { changes: ['a', 'b'].map(key => ({ op: 'set', scope: 'save', key, value: 'A'.repeat(5000) })) });
  assert.equal(events.at(-1).kind, 'rejected');
  assert.equal(events.at(-1).reason, 'storage-write-failed');
  assert.deepEqual(store.storageScope('save').keys(), ['slot']);
  controller.advance(1 / 60);
  controller.postStep(clock(2));
  assert.deepEqual(times, [[1, 1 / 60, [true]], [2, 1 / 60, [false]]]);
  assert.equal(store.storageScope('save').get('slot'), 7);
  const frames = events.filter(event => event.kind === 'frame').map(event => event.frame);
  const replay = create(new ControlledPlaytestStore('live-store-v1', { count: 0 }, undefined, { scopedStorage: true }),
    event => events.push(event), []);
  replay.ready();
  replay.postStep(clock(0));
  const replayCommand = (command, values) => replay.command({ channel: PLAYTEST_CHANNEL, command, request: events.length + 1, ...values });
  replayCommand('prepare', { contract, initial: events.find(event => event.kind === 'ready').initial, steps: frames.length });
  replayCommand('source', { frames });
  replayCommand('seek', { step: frames.length });
  replay.advance(scale / 60);
  replay.postStep(clock(1), 60, 1, scale);
  replay.advance(scale / 60);
  replay.postStep(clock(2), 60, 1, scale);
  assert.equal(events.at(-1).kind, 'parked');
  assert.equal(events.at(-1).step, 3);
});

test('preparing a full commit reuses its immutable snapshot', () => {
  const store = new ControlledPlaytestStore('commit-v1', { count: 0 });
  store.begin(1);
  store.commit({ count: 1 });
  const snapshot = store.read();
  assert(Object.isFrozen(snapshot));
  assert.equal(store.prepare(), snapshot);
  store.finish();
  assert.equal(store.reader.getSnapshot(), snapshot);
});

test('scoped writes share one immutable snapshot and publish only the final changed branches', () => {
  const initial = { players: { hero: { hp: 3 }, ally: { hp: 4 } }, order: ['hero', 'ally'] };
  const results = [];
  const store = new ControlledPlaytestStore('scope-v1', initial);
  const before = store.reader.getSnapshot();
  let leakedDraft;
  store.reader.subscribe(() => { throw Error('observer error'); });
  store.reader.subscribe(() => results.push(store.reader.getSnapshot()));
  store.begin(1);
  const leakedScope = store.scope(['players', 'hero']);
  leakedScope.update(hero => { leakedDraft = hero; hero.hp--; });
  assert.equal(store.read().players.hero.hp, 2);
  store.update(draft => {
    assert.equal(draft.players.hero.hp, 2);
    draft.players.hero.hp++;
    draft.order.push('guest');
    draft.order.pop();
  });
  store.finish();
  assert.equal(store.reader.getSnapshot(), before);
  assert.throws(() => { leakedDraft.hp = 99; }, /revoked/);
  assert.throws(() => leakedScope.update(hero => { hero.hp = 99; }), /expired/);
  assert.deepEqual(results, []);
  store.begin(2);
  store.scope(['players', 'hero']).update(hero => { hero.hp--; });
  store.finish();
  const after = store.reader.getSnapshot();
  assert.equal(after.players.hero.hp, 2);
  assert.equal(after.players.ally, before.players.ally);
  assert.equal(after.order, before.order);
  assert(Object.isFrozen(after.players.hero));
  assert.deepEqual(results, [after]);
  assert.deepEqual(initial.players.hero, { hp: 3 });
});

test('reusable and nested scopes follow entity IDs across steps and publish only their selected snapshot', () => {
  const store = new ControlledPlaytestStore('scope-v1', {
    players: [{ id: 'hero', stats: { hp: 3 } }, { id: 'ally', stats: { hp: 5 } }],
    phase: 'ready',
  });
  const hero = store.createScope(state => state.players.find(player => player.id === 'hero'));
  const health = hero.createScope(player => player.stats);
  const updates = [];
  const detach = health.reader.subscribe(() => updates.push(health.reader.getSnapshot()?.hp));

  const initial = health.reader.getSnapshot();
  store.begin(1);
  store.update(state => { state.players[1].stats.hp--; });
  store.finish();
  assert.equal(health.reader.getSnapshot(), initial);
  assert.deepEqual(updates, []);

  store.begin(2);
  store.update(state => { state.players.reverse(); });
  health.update(stats => { stats.hp += 3; });
  health.update(stats => { stats.hp--; });
  assert.equal(health.read().hp, 5);
  assert.equal(health.reader.getSnapshot().hp, 3);
  assert.deepEqual(updates, []);
  store.finish();
  assert.deepEqual(store.value.players.map(player => [player.id, player.stats.hp]), [['ally', 4], ['hero', 5]]);
  assert.deepEqual(updates, [5]);

  store.begin(3);
  store.update(state => { state.players.pop(); });
  store.finish();
  assert.equal(hero.read(), undefined);
  assert.equal(health.reader.getSnapshot(), undefined);
  assert.deepEqual(updates, [5, undefined]);
  store.begin(4);
  store.update(state => { state.phase = 'changed'; });
  assert.throws(() => health.update(stats => { stats.hp++; }), /scope is unavailable/);
  assert.throws(() => store.finish(), /scope is unavailable/);
  store.abort();
  assert.equal(store.value.phase, 'ready');
  assert.deepEqual(store.value.players, [{ id: 'ally', stats: { hp: 4 } }]);

  detach();
  store.begin(4);
  store.update(state => { state.players.unshift({ id: 'hero', stats: { hp: 1 } }); });
  health.update(stats => { stats.hp++; });
  store.finish();
  assert.equal(health.reader.getSnapshot().hp, 2);
  assert.deepEqual(updates, [5, undefined]);
  assert.throws(() => health.update(stats => { stats.hp++; }), /writable step/);
});

test('scope resolution rejects copies, stale targets and other trees', () => {
  const store = new ControlledPlaytestStore('scope-v1', { player: { hp: 3 }, ally: { hp: 4 } });
  const other = new ControlledPlaytestStore('scope-v1', { player: { hp: 3 } });
  const original = store.value.player;
  const player = store.createScope(state => state.player);
  assert.throws(() => store.createScope(state => ({ ...state.player })), /current snapshot/);
  assert.throws(() => store.createScope(() => other.value.player), /current snapshot/);
  assert.throws(() => player.createScope(() => store.value.ally), /current snapshot/);

  const captured = store.createScope(() => original);
  store.begin(1);
  store.update(state => { state.player.hp = 2; });
  assert.throws(() => captured.update(state => { state.hp = 1; }), /current snapshot/);
  assert.throws(() => store.finish(), /current snapshot/);
  store.abort();
  assert.equal(player.read(), original);
  assert(Object.isFrozen(player.read()));
  store.begin(1);
  store.update(state => { state.player = 0; });
  assert.throws(() => player.read(), /current snapshot/);
  store.abort();
});

test('a scope reader follows archive presentation independently of gameplay state', () => {
  const store = new ControlledPlaytestStore('scope-v1', { player: { hp: 3 }, ally: { hp: 4 } });
  const scope = store.createScope(state => state.player);
  const published = [];
  scope.reader.subscribe(() => published.push(scope.reader.getSnapshot().hp));
  const finishProjection = store.beginProjection();
  store.viewSnapshot({ player: { hp: 7 }, ally: { hp: 4 } });
  store.viewSnapshot({ player: { hp: 7 }, ally: { hp: 8 } });
  assert.equal(scope.read().hp, 3);
  assert.equal(scope.reader.getSnapshot().hp, 7);
  assert.deepEqual(published, [7]);
  assert.throws(() => scope.update(player => { player.hp++; }), /writable step/);
  finishProjection();
  store.restoreCheckpoint(1, { player: { hp: 7 }, ally: { hp: 8 } }, { timers: [], pending: [], heldOrder: [] });
  assert.equal(scope.read().hp, 7);
  assert.deepEqual(published, [7]);
});

test('writeback confirms only committed fields and preserves disjoint writes on one target', async () => {
  const store = new ControlledPlaytestStore('writeback-v1', {
    body: { pose: { x: 0 }, dx: 0, grounded: false }, counter: 0,
  });
  const body = store.createScope(state => state.body);
  const patch = { pose: { x: 4 } };
  assert.throws(() => body.writeback(patch), /writable step/);

  store.begin(1);
  const original = body.read();
  const first = body.writeback(patch, { expectedTarget: original });
  patch.pose.x = 99;
  const overwritten = body.writeback({ dx: 5 });
  const latest = body.writeback({ dx: 6, grounded: true });
  const stale = body.writeback({ dx: 99 }, { expectedTarget: original });
  store.update(draft => { draft.counter++; });
  assert.equal(body.reader.getSnapshot(), original);
  assert.deepEqual(await stale.settled, { status: 'superseded' });
  const notified = [];
  body.reader.subscribe(() => notified.push([first.status, body.reader.getSnapshot().dx, store.step]));
  store.prepare();
  assert.equal(first.status, 'pending');
  assert.equal(latest.status, 'pending');
  store.finish();
  assert.deepEqual(notified, [['pending', 6, 1]]);
  assert.deepEqual(await first.settled, { status: 'confirmed' });
  assert.deepEqual(await overwritten.settled, { status: 'superseded' });
  assert.deepEqual(await latest.settled, { status: 'confirmed' });
  assert.deepEqual(body.read(), { pose: { x: 4 }, dx: 6, grounded: true });
});

test('writeback refuses missing targets and detects selector rebinding and replacements', async () => {
  const store = new ControlledPlaytestStore('writeback-v1', {
    selected: 'a', objects: { a: { x: 0, tag: 'original' }, b: { x: 0, tag: 'original' } },
  });
  const objects = store.createScope(state => state.objects);
  const selected = store.createScope(state => state.objects[state.selected]);
  const a = objects.createScope(objects => objects.a);

  store.begin(1);
  const before = selected.writeback({ x: 5 });
  store.update(draft => { draft.selected = 'b'; draft.objects.b.x = 5; });
  const replaced = a.writeback({ x: 9 });
  objects.update(draft => { draft.a = { x: 9, tag: 'replacement' }; });
  store.finish();
  assert.deepEqual(await before.settled, { status: 'superseded' });
  assert.deepEqual(await replaced.settled, { status: 'superseded' });

  store.begin(2);
  store.update(draft => { delete draft.objects.b; });
  const missing = selected.writeback({ x: 7 });
  store.finish();
  assert.deepEqual(await missing.settled, { status: 'superseded' });
  assert.equal(selected.read(), undefined);
  assert.equal(a.read().x, 9);
});

test('writeback checks the selector against the published snapshot after reconciliation', async () => {
  const store = new ControlledPlaytestStore('writeback-v1', {
    a: { x: 0, y: 3 }, b: { x: 0, y: 3 },
  });
  const initial = store.value.a;
  const scope = store.createScope(state => state.a === initial ? state.b : state.a);
  store.begin(1);
  store.update(state => { state.a.x = 1; });
  const receipt = scope.writeback({ y: 3 });
  store.update(state => { state.a.x = 0; });
  assert.equal(scope.read(), store.read().a);
  store.finish();
  assert.equal(scope.reader.getSnapshot(), store.value.b);
  assert.deepEqual(await receipt.settled, { status: 'superseded' });
});

test('a caught write failure poisons the transaction and async work cannot write a later snapshot', async () => {
  const store = new ControlledPlaytestStore('scope-v1', { nested: { n: 0 }, sequence: [1, 2, 3] });
  const before = store.reader.getSnapshot();
  store.begin(1);
  store.update(value => { value.nested.n++; });
  assert.throws(() => store.update(value => { delete value.sequence[1]; }), /dense/);
  assert.throws(() => store.finish(), /dense/);
  store.abort();
  assert.equal(store.reader.getSnapshot(), before);

  store.begin(1);
  assert.throws(() => store.update(async draft => {
    draft.nested.n++;
    await Promise.resolve();
    draft.nested.n++;
  }), /synchronous/);
  store.abort();
  store.begin(1);
  store.update(value => { [value.sequence[0], value.sequence[2]] = [value.sequence[2], value.sequence[0]]; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.reader.getSnapshot(), before);
  store.finish();
  assert.deepEqual(store.reader.getSnapshot(), { nested: { n: 0 }, sequence: [3, 2, 1] });
});

test('Store canonicalizes own data and rejects accessor side effects and cyclic drafts', () => {
  let accessed = 0;
  assert.throws(() => new ControlledPlaytestStore('scope-v1', { get invalid() { accessed++; return 1; } }), /data properties/);
  assert.equal(accessed, 0);
  const store = new ControlledPlaytestStore('scope-v1', { z: { x: 1 }, a: 2 });
  assert.deepEqual(Object.keys(store.reader.getSnapshot()), ['a', 'z']);
  store.begin(1);
  assert.throws(() => store.update(value => { value.z = value; }), /Invalid Store data/);
  store.abort();
  assert.equal(store.step, 0);
});

const clock = frame => ({ physicsFrame: frame, iteration: frame, rendersBeforeStep: 0 });

function fixture({ failObserve = false, failUpdate = false, asynchronous = false, rebuild, maxHistoryDuration } = {}) {
  const events = [];
  const store = new ControlledPlaytestStore('stage-v1', { count: 0 }, 19, { maxHistoryDuration });
  const scope = store.createScope(state => state);
  const writebacks = [];
  let shown = 0, paused = false, finishPresentation, deferredEffect;
  const received = [];
  const contract = {
    version: 1, stateVersion: store.stateVersion, tickRate: 60, checkpointVersion: 1,
    seed: store.seed, randomAlgorithm: 'xorshift32-v1', actions: ['count'], assertions: { counted: 'target' },
    ...(rebuild && { checkpointTakeover: true }),
  };
  const controller = new PlaytestController({
    contract, store,
    staged: { apply: state => {
      shown = state.count;
      if (shown === 1 && store.step === 0) store.enqueue('native-added', 7, 'native');
    } },
    observe: state => {
      if (failObserve && shown > 0) throw Error('broken sample');
      return { native: { shown }, assertions: { counted: state.count > 0 } };
    },
    advance: (step, input) => {
      received.push({ step, values: store.external('native-added') });
      if (step === 1) store.schedule('first-timer', 2);
      if (store.timerDue('first-timer')) store.random('timer-random');
      writebacks.push(scope.writeback({ count: store.read().count + input.filter(edge => edge.pressed).length }));
      if (failUpdate) {
        try { store.scope([]).update(() => { throw Error('late write'); }); } catch { /* Test poisoned transaction. */ }
      }
    },
    pause: value => { paused = value; },
    publish: value => { events.push(value); return true; },
    restore: { validate: state => Number.isSafeInteger(state.count), ...(rebuild && { rebuild }), present: state => {
      shown = state.count;
      store.enqueue('native-added', 7, 'native');
      deferredEffect = store.bindEffect('native');
      if (asynchronous) return new Promise(resolve => { finishPresentation = resolve; });
    } },
  });
  const send = (command, data = {}) => controller.command({ channel: PLAYTEST_CHANNEL, command, ...data });
  controller.ready({ pause: false });
  return {
    events, store, contract, controller, send, received, writebacks,
    paused: () => paused,
    finishPresentation: () => finishPresentation(),
    lateEffect: () => deferredEffect('native-added', 7),
    record() {
      controller.postStep(clock(0));
      send('record');
      controller.input('count', true);
      controller.postStep(clock(0));
    },
  };
}

test('pausing an in-flight capture confirms its frame and preserves the next input and Store effects', () => {
  const owner = fixture();
  owner.record();
  owner.controller.advance(1 / 60);
  owner.send('capture-state');
  assert.deepEqual(owner.events.at(-1), { channel: PLAYTEST_CHANNEL, kind: 'ack', command: 'capture-state',
    request: null, step: 0, captureStatus: 'recording', pendingEventCount: 1 });
  owner.controller.input('count', false);
  owner.controller.input('count', true);
  owner.controller.input('count', false);
  assert(owner.controller.inputEffect('intent', 12));
  assert(owner.store.enqueue('future-result', 34));
  owner.send('pause-capture', { request: 1 });
  assert.equal(owner.paused(), false);
  assert(!owner.events.some(event => event.request === 1));
  owner.send('capture-state');
  assert.equal(owner.events.at(-1).captureStatus, 'pausing');
  assert.equal(owner.events.at(-1).pendingEventCount, 6);
  owner.controller.postStep(clock(1));
  const [frameEvent, pause] = owner.events.slice(-2);
  assert.equal(frameEvent.frame.step, 1);
  assert.deepEqual(pause, { channel: PLAYTEST_CHANNEL, kind: 'ack', command: 'pause-capture', request: 1, step: 1, capturePaused: true });
  assert(owner.paused());
  owner.send('capture-state');
  assert.equal(owner.events.at(-1).captureStatus, 'paused');
  assert.equal(owner.events.at(-1).pendingEventCount, 6);
  owner.controller.advance(1 / 60);
  owner.controller.postStep(clock(2));
  assert.equal(owner.store.step, 1);
  owner.send('pause-capture', { request: 2 });
  assert.equal(owner.events.at(-1).step, 1);
  owner.send('end-recording', { forSeek: true });
  assert.equal(owner.events.at(-1).reason, 'capture-input-pending');
  owner.send('resume-capture', { request: 3 });
  assert.deepEqual(owner.events.at(-1), { channel: PLAYTEST_CHANNEL, kind: 'ack', command: 'resume-capture', request: 3, step: 1, capturePaused: false });
  assert.equal(owner.paused(), false);
  owner.controller.advance(1 / 60);
  owner.controller.postStep(clock(3));
  const resumed = owner.events.at(-1).frame;
  assert.equal(resumed.step, 2);
  assert.deepEqual(resumed.input, [false, true, false].map(pressed => ({ action: 'count', pressed })));
  assert.deepEqual(resumed.held, []);
  assert.deepEqual(resumed.effects.filter(effect => effect.kind === 'external'), [
    { kind: 'external', name: 'future-result', value: 34 }, { kind: 'external', name: 'intent', value: 12 },
  ]);
  owner.controller.advance(1 / 60);
  owner.controller.postStep(clock(4));
  assert.deepEqual(owner.events.at(-1).frame.input, []);
  assert.deepEqual(owner.events.at(-1).frame.effects, []);
  assert.equal(owner.store.value.count, 2);
  owner.send('capture-state');
  assert.equal(owner.events.at(-1).captureStatus, 'recording');
  assert.equal(owner.events.at(-1).step, 3);
  assert.equal(owner.events.at(-1).pendingEventCount, 0);
});

test('a fresh checkpoint restores the Store history at the saved frame', () => {
  const original = fixture();
  original.record();
  original.controller.advance(1 / 60);
  original.controller.postStep(clock(1));
  const frame = original.events.at(-1).frame;
  const history = original.store.storeHistory.dump();

  const restored = fixture({ rebuild: () => true });
  restored.controller.postStep(clock(0));
  restored.send('restore-checkpoint', { frame, steps: frame.step, history: JSON.stringify(history) });
  assert.equal(restored.events.at(-1).kind, 'ack');
  assert.deepEqual(restored.store.value, frame.store);
  assert.deepEqual(restored.store.storeHistory.dump(), history);

  const shortHistory = fixture({ rebuild: () => true, maxHistoryDuration: 0 });
  shortHistory.controller.postStep(clock(0));
  shortHistory.send('restore-checkpoint', { frame, steps: frame.step, history: JSON.stringify(history) });
  assert.equal(shortHistory.events.at(-1).kind, 'ack');
  const { operations: _relativeToEvictedHistory, ...shortAnchor } = history.frames.at(-1);
  assert.deepEqual(shortHistory.store.storeHistory.dump().frames, [shortAnchor]);
  assert.equal(shortHistory.store.storeHistory.getTickedTimeMs(), history.tickedTimeMs);
});

test('ordinary replay parks a deeply nested Store frame without encoding diagnostic commits again', t => {
  const tree = Array.from({ length: 14 }).reduce(value => ({ nested: value }), 0);
  const contract = { version: 1, stateVersion: 'deep-store', tickRate: 60, actions: ['count'], assertions: { ok: 'invariant' } };
  const initial = { store: { count: 0, tree }, native: {}, assertions: { ok: true } };
  const create = () => {
    const store = new ControlledPlaytestStore(contract.stateVersion, initial.store);
    const events = [];
    const game = new PlaytestController({ contract, store, staged: {}, pause() {},
      observe: () => ({ native: {}, assertions: { ok: true } }),
      publish(event) { events.push(event); return true; },
      advance() { store.update(draft => { draft.count++; }); },
    });
    game.ready();
    game.postStep(clock(0));
    return { store, events, send: (command, data) => game.command({ channel: PLAYTEST_CHANNEL, command, request: 1, ...data }),
      tick() { game.advance(1 / 60); game.postStep(clock(1)); } };
  };

  const recording = create();
  recording.send('record', { manual: true });
  recording.send('capture-step', { advance: { steps: 1 } });
  recording.tick();
  const { frame } = recording.events.find(event => event.kind === 'frame');
  assert.equal(frame.storeCommits.length, 1);

  const replay = create();
  const encode = t.mock.method(replay.store, 'frameStoreCommits');
  replay.send('prepare', { contract, initial, steps: 1 });
  replay.send('source', { frames: [{ ...frame, storeCommits: [{ ...frame.storeCommits[0], reason: 'recorded update' }] }] });
  replay.send('seek', { step: 1 });
  replay.tick();
  assert.equal(replay.events.at(-1).kind, 'parked');
  assert.deepEqual(replay.events.at(-1).frame.store, frame.store);
  assert.equal(encode.mock.callCount(), 0);

  const candidate = create();
  candidate.send('prepare', { contract, initial, steps: 1, mode: 'candidate' });
  candidate.send('source', { frames: [frame] });
  candidate.send('seek', { step: 1 });
  candidate.tick();
  assert.equal(candidate.events.find(event => event.kind === 'frame')?.frame.storeCommits.length, 1);
});

test('a frame still records when its intermediate Store history exceeds archive limits', () => {
  const deepValue = Array.from({ length: 15 }).reduce(value => ({ nested: value }), 1);
  for (const [updates, textSize, deep] of [[65, 0, false], [3, 12_000, false], [2, 0, true]]) {
    const store = new ControlledPlaytestStore('history-budget', { count: 0, text: '' });
    const events = [];
    const game = new PlaytestController({
      contract: { version: 1, tickRate: 60, stateVersion: store.stateVersion, actions: ['advance'], assertions: { valid: 'invariant' } },
      store, staged: {}, pause() {},
      observe: () => ({ native: {}, assertions: { valid: true } }),
      publish(event) { events.push(event); return true; },
      advance() {
        for (let index = 0; index < updates; index++)
          store.update(draft => {
            draft.count++;
            draft.text = String.fromCharCode(65 + index % 26).repeat(textSize);
            if (deep && index === 0) draft.extra = deepValue;
            else if (deep) delete draft.extra;
          });
      },
    });
    game.ready();
    game.postStep(clock(0));
    game.command({ channel: PLAYTEST_CHANNEL, command: 'record', manual: true, request: 1 });
    game.command({ channel: PLAYTEST_CHANNEL, command: 'capture-step', advance: { steps: 1 }, request: 2 });
    game.advance(1 / 60);
    game.postStep(clock(1));
    const frame = events.find(event => event.kind === 'frame')?.frame;
    assert.equal(frame?.step, 1);
    assert.deepEqual(frame.store, store.value);
    assert.equal(frame.store.count, updates);
    assert(!Object.hasOwn(frame, 'storeCommits'));
    assert.equal(events.at(-1).step, 1);
    assert.equal(store.storeHistory.getCurrentStateDetail().count, updates);
  }
});

test('a qualified step publishes after native observation and records no-change timer and native effects', () => {
  const owner = fixture();
  const observed = [];
  owner.store.reader.subscribe(() => observed.push(owner.store.value.count));
  owner.record();
  owner.controller.advance(1 / 60);
  assert.equal(owner.writebacks[0].status, 'pending');
  assert.equal(owner.store.value.count, 0);
  assert.deepEqual(observed, []);
  owner.controller.postStep(clock(1));
  assert.equal(owner.writebacks[0].status, 'confirmed');
  const first = owner.events.at(-1).frame;
  assert.deepEqual(first.store, { count: 1 });
  assert.deepEqual(first.checkpoint.pending, [{ kind: 'native', name: 'native-added', value: 7 }]);
  assert.throws(() => { first.checkpoint.pending[0].name = 'changed'; }, TypeError);
  assert.deepEqual(observed, [1]);
  owner.controller.advance(1 / 60);
  owner.controller.postStep(clock(2));
  const second = owner.events.at(-1).frame;
  assert.equal(second.step, 2);
  assert.equal(first.store, second.store);
  assert.deepEqual(observed, [1]);
  assert.deepEqual(second.effects.map(effect => effect.name), ['first-timer', 'native-added', 'timer-random']);
});

test('failed reduction, observation and clock abort the prepared step and keep the published prefix', async () => {
  for (const fault of ['update', 'observe', 'clock']) {
    const owner = fixture({ failObserve: fault === 'observe', failUpdate: fault === 'update' });
    const before = owner.store.value;
    const observed = [];
    owner.store.reader.subscribe(() => observed.push(owner.store.reader.getSnapshot()));
    const checkpoint = owner.store.captureCheckpoint(new Set());
    owner.record();
    owner.controller.advance(1 / 60);
    owner.controller.postStep(clock(1), fault === 'clock' ? 30 : 60);
    const result = await owner.writebacks[0].settled;
    assert.equal(result.status, 'failed', fault);
    assert.match(result.error.message, {
      update: /late write/, observe: /broken sample/, clock: /unqualified-clock/,
    }[fault]);
    assert.equal(owner.store.value, before, fault);
    assert.equal(owner.store.step, 0, fault);
    assert.deepEqual(observed, [], fault);
    assert.deepEqual(owner.store.captureCheckpoint(new Set()), checkpoint, fault);
    assert(owner.paused(), fault);
    assert.deepEqual(owner.events.at(-1), {
      channel: PLAYTEST_CHANNEL, kind: 'capture-ended', through: 0,
      reason: fault === 'update' ? 'controlled-step-invalid'
        : fault === 'observe' ? 'controlled-observation-invalid' : 'unqualified-clock',
    });
  }
});

test('ordinary staged previews remain playable without a native post-step hook', () => {
  const owner = fixture();
  owner.send('record');
  assert.equal(owner.events.at(-1).reason, 'unqualified-clock');
  owner.controller.input('count', true);
  owner.controller.advance(1 / 60);
  assert.equal(owner.store.value.count, 1);
  assert(!owner.paused());
  assert(!owner.events.some(event => event.kind === 'frame'));
});

test('asynchronous read-only projections cannot add live effects or admit takeover before restore', async () => {
  const original = fixture();
  original.record();
  original.controller.advance(1 / 60);
  original.controller.postStep(clock(1));
  const frame = original.events.at(-1).frame;
  const viewer = fixture({ asynchronous: true });
  viewer.controller.postStep(clock(0));
  viewer.send('view-frame', { step: 1, store: frame.store, request: 1 });
  assert.equal(viewer.store.value.count, 0);
  assert.equal(viewer.store.reader.getSnapshot().count, 1);
  viewer.send('takeover', { request: 2 });
  assert.equal(viewer.events.at(-1).reason, 'presentation-pending');
  viewer.finishPresentation();
  await Promise.resolve();
  assert.equal(viewer.events.at(-1).request, 1);
  assert.equal(viewer.events.at(-1).afterDraw, true);
  assert.equal(viewer.lateEffect(), false);
  assert.deepEqual(viewer.store.captureCheckpoint(new Set()).pending, []);

  const restored = fixture({ asynchronous: true });
  const observed = [];
  restored.store.reader.subscribe(() => observed.push(restored.store.reader.getSnapshot()));
  restored.controller.postStep(clock(0));
  restored.send('restore-checkpoint', { frame, steps: 2, request: 3 });
  assert.equal(restored.store.step, 0);
  assert.equal(restored.store.value.count, 0);
  restored.finishPresentation();
  await Promise.resolve();
  assert.equal(restored.events.at(-1).request, 3);
  assert.equal(restored.events.at(-1).afterDraw, true);
  assert.equal(restored.store.step, 1);
  assert.deepEqual(observed, [{ count: 1 }]);
  assert.equal(restored.lateEffect(), false);
  assert.deepEqual(restored.store.captureCheckpoint(new Set()).pending, frame.checkpoint.pending);
  restored.send('takeover');
  restored.controller.input('count', true);
  restored.controller.postStep(clock(1));
  restored.controller.advance(1 / 60);
  restored.controller.postStep(clock(2));
  assert.deepEqual(restored.received, [{ step: 2, values: [7] }]);
});

test('controlled save changes publish with the gameplay step and restore into a private session', () => {
  const source = new ControlledPlaytestStore('save-v1', { count: 0 }, undefined, { storage: { slot: { level: 2 } } });
  source.begin(1);
  source.writeStorage('slot', { level: 3 });
  source.abort();
  assert.deepEqual(source.readStorage('slot'), { level: 2 });

  source.begin(1);
  source.writeStorage('slot', { level: 4 });
  source.update(draft => { draft.count++; });
  let observed;
  source.reader.subscribe(() => { observed = source.readStorage('slot'); });
  source.finish();
  assert.deepEqual(observed, { level: 4 });

  const fork = new ControlledPlaytestStore('save-v1', { count: 0 }, undefined, { storage: {} });
  fork.restoreCheckpoint(1, source.value, source.captureCheckpoint(new Set()), undefined, source.storageSnapshot());
  fork.begin(2);
  fork.writeStorage('slot', undefined);
  fork.finish(true);
  assert.equal(fork.readStorage('slot'), undefined);
  assert.deepEqual(source.readStorage('slot'), { level: 4 });
  assert.throws(() => source.writeStorage('slot', 7), /writable step/);
});

test('pointer drag order is replayable and restoration releases stale held input before takeover', () => {
  const source = new ControlledPlaytestStore('pointer-v1', { count: 0 });
  source.enablePointers();
  const press = { device: 'touch', id: 1, phase: 'down', x: 0, y: 1 };
  const move = { ...press, phase: 'move', x: 0.5 };
  assert.equal(source.queuePointers([move]), false);
  assert.equal(source.queuePointers([press, move]), true);
  source.begin(1);
  assert.deepEqual(source.pointerEvents(), [press, move]);
  const effects = source.finish(true);
  assert.deepEqual(source.activePointers(), [{ ...press, x: 0.5 }]);

  const replay = new ControlledPlaytestStore('pointer-v1', { count: 0 });
  replay.enablePointers();
  replay.begin(1, effects);
  replay.finish(true);
  assert.deepEqual(replay.activePointers(), source.activePointers());

  const branch = new ControlledPlaytestStore('pointer-v1', { count: 0 });
  branch.enablePointers();
  branch.restoreCheckpoint(1, source.value, source.captureCheckpoint(new Set()), undefined, undefined, source.activePointers());
  branch.releasePointers(true);
  assert.equal(branch.hasPendingPointerPress, false);
  assert.equal(branch.queuePointers([press]), true);
  branch.begin(2);
  assert.deepEqual(branch.pointerEvents(), [{ ...move, phase: 'cancel' }, press]);
  branch.finish(true);
  assert.deepEqual(branch.activePointers(), [press]);
  assert.deepEqual(source.activePointers(), [{ ...press, x: 0.5 }]);
});

test('compatibility batches are breadth first across scopes with one history entry per root', () => {
  const store = new ControlledPlaytestStore('compat', { inner: { n: 0 } }, undefined, { recordOperations: true });
  const seen = [];
  store.reader.subscribe(() => seen.push(store.value.inner.n));
  store.begin(1);
  const scope = store.scope(['inner']);
  store.commitChangeCompat('outer', d => {
    d.inner.n = 1;
    store.commitChangeCompat('second', a => {
      a.inner.n = a.inner.n * 10 + 2;
      scope.update(b => { b.n = b.n * 10 + 4; });
    });
    store.commitChange('third', c => { c.inner.n = c.inner.n * 10 + 3; });
  });
  store.commitChangeCompat('noop', d => { d.inner.n = 1234; });
  store.commitChangeCompat('roundtrip', d => {
    d.inner.n = 1;
    store.update(a => { a.inner.n = 1234; });
  });
  assert.deepEqual(seen, []);
  store.finish();
  assert.deepEqual(seen, [1234]);
  assert.deepEqual(store.storeHistory.dump().frames.map(f => f.reason), ['init', 'outer', 'roundtrip']);
});

test('caught compatibility failure preserves only completed batches, and marks the whole frame unavailable', () => {
  const store = new ControlledPlaytestStore('compat', { n: 0, score: 1 });
  store.begin(1);
  assert.throws(() => store.commitChangeCompat('outer', d => { d.n++; throw Error('outer'); }), /outer/);
  assert.equal(store.read().n, 0);
  assert.throws(() => store.commitChangeCompat('outer', d => {
    d.n = 1;
    store.update(a => { a.n++; });
    store.update(() => { throw Error('inner'); });
  }), /inner/);
  assert.equal(store.read().n, 1);
  store.commitChangeCompat('recover', d => { d.score += 10; });
  assert.equal(store.frameStoreCommits(store.read(), true), undefined);
  store.finish();
  assert.deepEqual(store.value, { n: 1, score: 11 });
  assert.deepEqual(store.storeHistory.dump().frames.map(f => f.reason), ['init', 'recover']);
  assert.equal(store.frameStoreCommits(store.value), undefined);
  store.begin(2);
  store.commitChangeCompat('next', d => { d.score += d.n; });
  store.finish();
  assert.equal(store.value.score, 12);
  store.begin(3);
  const recurse = d => { d.n++; store.commitChangeCompat('recursive', recurse); };
  assert.throws(() => store.commitChangeCompat('outer', recurse), /limit/);
  store.abort();
  assert.equal(store.value.n, 1);
});
