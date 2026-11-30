import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PlaytestArchive, playtestExcerptJSON, samePlaytestRuntime } from '../dist/playtest/archive.js';
import { ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController } from '../dist/playtest/game.js';
import { PlaytestRecording } from '../dist/playtest/recording.js';
import { PlaytestSession } from '../dist/playtest/session.js';

const contract = { version: 1, stateVersion: 'fixture-v1', tickRate: 60, actions: ['right', 'left'],
  assertions: { reached: 'target' }, seed: 19, randomAlgorithm: 'xorshift32-v1' };
const state = step => ({ store: { step }, native: { player: { x: step } }, assertions: { reached: step >= 5 } });
const clock = step => ({ physicsFrame: step, iteration: step, rendersBeforeStep: step });
const frame = (step, input = [], held = []) => ({ step, input, held, clock: clock(step), effects: [], ...state(step) });
const hash = '1'.repeat(64);
const header = { buildKey: hash, artifactId: hash, releaseId: hash, descriptorHash: hash, candidateId: hash,
  recordingRun: { runId: 'fixture-run', workerId: 'fixture-worker', runConfigurationHash: hash },
  sourceRevision: 0, compiled: {}, packs: [hash], contract, initial: state(0) };

test('SQLite preserves committed contiguous frames, nested branch references and recovery state', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    exec(sql, ...args) { if (args.length) sqlite.prepare(sql).run(...args); else sqlite.exec(sql); },
    one(sql, ...args) { return sqlite.prepare(sql).get(...args); },
    all(sql, ...args) { return sqlite.prepare(sql).all(...args); },
  };
  try {
    const archive = PlaytestArchive.create(db, header);
    assert.deepEqual(archive.append('original', [frame(1), frame(2), frame(3)]), { through: 3 });
    assert.deepEqual(archive.append('original', [frame(2), frame(3)]), { through: 3 });
    assert.throws(() => archive.append('original', [frame(2, [{ action: 'right', pressed: true }])]), /conflicts/);
    assert.throws(() => archive.append('original', [frame(5)]), /gap/);
    archive.fork('branch', 'original', 2);
    archive.append('branch', [frame(3, [{ action: 'left', pressed: true }], ['left'])]);
    archive.fork('nested', 'branch', 1);
    archive.append('nested', [frame(2, [{ action: 'right', pressed: true }], ['right'])]);
    archive.finish('original', 'complete');
    archive.addObservation('original', 2, 'feedback', { text: 'Second step' });
    const reopened = PlaytestArchive.open(db);
    assert.deepEqual(reopened.frames('original', 1, 3), [frame(1), frame(2), frame(3)]);
    assert.deepEqual(reopened.frames('branch', 1, 3).at(-1).held, ['left']);
    assert.deepEqual(reopened.frames('nested', 1, 2).at(-1).held, ['right']);
    assert.equal(reopened.observations('original')[0].data.text, 'Second step');
    assert.equal(reopened.observations('original', 0, 2).length, 1);
    assert.deepEqual(reopened.observations('original', 0, 1), []);
    assert.equal(reopened.paths().find(path => path.id === 'branch').state, 'recording');
    assert.throws(() => reopened.frames('branch', 2, 4), /committed prefix/);
  } finally { sqlite.close(); }
});

test('replay excerpt keeps the committed branch prefix, exact feedback and raw step numbers', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    exec(sql, ...args) { if (args.length) sqlite.prepare(sql).run(...args); else sqlite.exec(sql); },
    one(sql, ...args) { return sqlite.prepare(sql).get(...args); },
    all(sql, ...args) { return sqlite.prepare(sql).all(...args); },
  };
  try {
    const archive = PlaytestArchive.create(db, header);
    archive.append('original', [frame(1), frame(2), frame(3), frame(4)]);
    archive.addObservation('original', 3, 'feedback', { text: 'After the child cut' });
    archive.fork('parent', 'original', 3);
    archive.addObservation('parent', 2, 'feedback', { text: 'Parent note on an inherited frame' });
    archive.fork('child', 'parent', 2);
    archive.append('child', [frame(3, [{ action: 'left', pressed: true }], ['left'])]);
    for (let index = 1; index <= 64; index++) archive.addObservation('child', 2, 'feedback', { text: 'Child ' + index });
    archive.addObservation('child', 2, 'feedback', { text: '中文 </script><b>literal</b>' });
    const firstPage = archive.feedbackAt('child', 2, null);
    const lastPage = archive.feedbackAt('child', 2, firstPage.next);
    assert.equal(firstPage.items.length, 64);
    assert.equal(firstPage.items[0].text, '中文 </script><b>literal</b>');
    assert.equal(lastPage.next, null);
    assert.equal(lastPage.items.at(-1).ownerPath, 'parent');
    const feedback = firstPage.items[0];
    const selection = { path: 'child', feedback, before: 5, after: 2 };
    const result = await archive.excerpt(selection);
    assert.equal(result.feedback.text, feedback.text);
    assert.equal(result.timeline.state, 'recording');
    assert.deepEqual(result.range, { first: 0, last: 3, anchor: 2, tickRate: 60 });
    assert.deepEqual(result.baseline, state(0));
    assert.deepEqual(result.frames.map(entry => [entry.step, entry.ownerPath]), [[1, 'original'], [2, 'original'], [3, 'child']]);
    assert.deepEqual(result.frames.at(-1).held, ['left']);
    assert.equal(result.originalRunId, header.recordingRun.runId);
    assert(!playtestExcerptJSON(result).includes('</script>'));
    assert.deepEqual(JSON.parse(playtestExcerptJSON(result)), JSON.parse(JSON.stringify(result)));
    assert.equal(archive.feedbackAt('child', 3, null).items.length, 0);
    await assert.rejects(archive.excerpt({ ...selection, feedback: { ownerPath: 'original', id: 1 } }), /分叉点之后/);
    await assert.rejects(archive.excerpt(selection, async () => { throw Error('cancelled'); }), /cancelled/);
    assert.equal(archive.observations('child', 0, 2).length, 64);
  } finally { sqlite.close(); }
});

test('replay excerpt rejects escaped data that exceeds its byte budget', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    exec(sql, ...args) { if (args.length) sqlite.prepare(sql).run(...args); else sqlite.exec(sql); },
    one(sql, ...args) { return sqlite.prepare(sql).get(...args); },
    all(sql, ...args) { return sqlite.prepare(sql).all(...args); },
  };
  try {
    const archive = PlaytestArchive.create(db, header);
    archive.append('original', Array.from({ length: 60 }, (_, index) => ({
      ...frame(index + 1), store: { text: '<'.repeat(28_000) },
    })));
    archive.addObservation('original', 1, 'feedback', { text: 'Feedback' });
    await assert.rejects(archive.excerpt({ path: 'original', feedback: { ownerPath: 'original', id: 1 },
      before: 0, after: 59 }), /8 MiB/);
  } finally { sqlite.close(); }
});

test('playtest compatibility compares the whole runtime closure across releases', () => {
  const asset = { sha256: hash, bytes: 1 };
  const installedRelease = { id: hash, engine: {
    javascript: { path: 'game.js', ...asset }, wasm: { path: 'game.wasm', ...asset },
  } };
  const installed = { engineReleaseId: hash, runtime: { entry: 'runtime.worker.js', audioWorklet: 'audio.js',
    assets: { 'runtime.worker.js': asset, 'audio.js': asset } },
  payloads: Object.fromEntries(['preview.html', 'preview-config.json', 'demo-release.json',
    'runtime.worker.js', 'audio.js', 'game.js', 'game.wasm', 'editor.css'].map(path => [path, { ...asset }])) };
  const archived = structuredClone(installed);
  const archivedRelease = { ...structuredClone(installedRelease), id: '2'.repeat(64) };
  archived.engineReleaseId = archivedRelease.id;
  const changed = { ...asset, sha256: '3'.repeat(64) };
  archived.payloads['editor.css'] = changed;
  archived.payloads['preview-config.json'] = changed;
  assert(samePlaytestRuntime(archivedRelease, archived, installedRelease, installed));
  archived.runtime.assets['runtime.worker.js'] = archived.payloads['runtime.worker.js'] = changed;
  assert(!samePlaytestRuntime(archivedRelease, archived, installedRelease, installed));
  archived.runtime.assets['runtime.worker.js'] = archived.payloads['runtime.worker.js'] = asset;
  archived.payloads['game.wasm'] = changed;
  archivedRelease.engine.wasm = { path: 'game.wasm', ...changed };
  assert(!samePlaytestRuntime(archivedRelease, archived, installedRelease, installed));
  archived.payloads['game.wasm'] = asset;
  archivedRelease.engine.wasm = { path: 'game.wasm', ...asset };
  archived.payloads['demo-release.json'] = changed;
  assert(!samePlaytestRuntime(archivedRelease, archived, installedRelease, installed));
});

test('an editable project snapshot can use the project document budget', () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = {
      exec(sql, ...args) { if (args.length) sqlite.prepare(sql).run(...args); else sqlite.exec(sql); },
      one(sql, ...args) { return sqlite.prepare(sql).get(...args); },
      all(sql, ...args) { return sqlite.prepare(sql).all(...args); },
    };
    const archive = PlaytestArchive.create(db, header);
    const asset = Array(1024 * 1024).fill(200);
    const files = Object.fromEntries(Array.from({ length: 5 }, (_, index) => ['/assets/piece-' + index + '.bin', asset]));
    const project = JSON.stringify({ files });
    archive.setProject(project);
    assert.equal(PlaytestArchive.open(db).project(), project);
  } finally { sqlite.close(); }
});

function project() {
  let step = 0, paused = false;
  const events = [];
  const store = new ControlledPlaytestStore(contract.stateVersion, { step }, contract.seed);
  const controller = new PlaytestController({
    contract, store, pause(value) { paused = value; }, observe: () => state(step),
    advance(value) { step = value; store.commit({ step }); },
    publish(message) { events.push(message); return true; },
  });
  controller.ready();
  controller.postStep(clock(0));
  return {
    controller, store, events, paused: () => paused,
    command(command, fields = {}) { controller.command({ channel: PLAYTEST_CHANNEL, command, ...fields }); },
    tick() { if (!paused) controller.advance(1 / 60); controller.postStep(clock(step)); },
  };
}

test('step zero stays paused until recording receives a new press', () => {
  const owner = project();
  owner.command('record');
  owner.tick();
  assert(owner.paused());
  owner.controller.input('right', false);
  owner.tick();
  assert(owner.paused());
  owner.controller.input('right', true);
  owner.tick();
  assert(!owner.paused());
  owner.tick();
  assert.equal(owner.events.at(-1).frame.step, 1);
});

test('settled native snapshots stay current during live play and after recording ends', () => {
  const live = project();
  const recording = project();
  recording.command('record');
  for (const owner of [live, recording]) {
    owner.controller.input('right', true);
    owner.tick();
    owner.tick();
    assert.deepEqual(owner.store.native, state(1).native);
  }
  assert(!live.events.some(event => event.kind === 'frame'));
  assert.deepEqual(recording.events.at(-1).frame.native, recording.store.native);
  recording.command('end-recording');
  recording.tick();
  assert.deepEqual(recording.store.native, state(2).native);
  assert.equal(recording.events.filter(event => event.kind === 'frame').length, 1);
});

test('controller parks at a prefix end, releases historical input on takeover and stops on divergence', () => {
  const owner = project();
  owner.command('prepare', { contract, initial: state(0), steps: 2 });
  const source = [frame(1, [{ action: 'right', pressed: true }], ['right']), frame(2, [], ['right'])];
  owner.command('source', { frames: source });
  owner.command('seek', { step: 2 });
  assert.equal(owner.controller.budget(), 2);
  owner.tick();
  owner.tick();
  assert(owner.paused());
  assert.equal(owner.events.at(-1).sourceEnd, true);
  owner.command('resume');
  assert.equal(owner.events.at(-1).reason, 'source-ended');
  owner.command('takeover');
  owner.controller.input('right', false);
  owner.tick();
  assert(owner.paused());
  owner.controller.input('left', true);
  owner.tick();
  assert(!owner.paused());
  owner.tick();
  assert.deepEqual(owner.events.at(-1).frame.input, [
    { action: 'right', pressed: false, cause: 'takeover' }, { action: 'left', pressed: true },
  ]);
  const divergent = project();
  divergent.command('prepare', { contract, initial: state(0), steps: 2 });
  divergent.command('source', { frames: [frame(1), { ...frame(2), store: { step: 99 } }] });
  divergent.command('seek', { step: 2 });
  divergent.tick();
  divergent.tick();
  assert(divergent.paused());
  assert.equal(divergent.events.at(-1).verifiedThrough, 1);
});

test('slow durable writer drains only the already accepted consecutive prefix', async () => {
  let unblock;
  const wait = new Promise(resolve => { unblock = resolve; });
  const committed = [];
  const writer = new PlaytestRecording({
    async append(_path, batch) { if (!committed.length) await wait; committed.push(...batch); return { through: batch.at(-1).step }; },
    async finish() {},
  }, 'original');
  for (let step = 1; step <= 120; step++) writer.frame(frame(step));
  unblock();
  const result = await writer.result;
  assert.equal(result.reason, 'queue-capacity');
  assert.equal(result.firstMissing, 97);
  assert.deepEqual(committed.map(frame => frame.step), Array.from({ length: 96 }, (_, index) => index + 1));
});

test('windowed replay seeks without loading the suffix and continues past the previous byte capacity', async () => {
  let step = 0, paused = false;
  const listeners = new Set();
  const reads = [];
  const runId = 'windowed-replay';
  const padding = 'x'.repeat(29_500);
  const observed = step => ({ ...state(step), store: { step, padding } });
  const source = step => ({ ...frame(step), ...observed(step) });
  const store = new ControlledPlaytestStore(contract.stateVersion, { step, padding }, contract.seed);
  const controller = new PlaytestController({
    contract, store, pause(value) { paused = value; }, observe: () => observed(step),
    advance(value) { step = value; store.commit({ step, padding }); },
    publish(data) { for (const listener of listeners) listener({ type: 'project', runId, data }); return true; },
  });
  controller.ready();
  controller.postStep(clock(0));
  const session = new PlaytestSession({
    command: data => controller.command(data),
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  }, runId);
  const parked = [];
  session.subscribe(event => { if (event.kind === 'parked') parked.push(event); });
  const end = 1000;
  try {
    await session.prepare({ contract, initial: observed(0) }, end, 1, async (first, last) => {
      reads.push([first, last]);
      return Array.from({ length: last - first + 1 }, (_, index) => source(first + index));
    });
    controller.advance(1 / 60);
    controller.postStep(clock(step));
    assert.equal(parked[0].step, 1);
    assert.equal(parked[0].sourceEnd, false);
    assert.deepEqual(reads, [[1, 1]]);
    await session.send('resume');
    for (let loop = 0; loop < end + 40 && !parked[1]; loop++) {
      if (paused) await new Promise(resolve => setImmediate(resolve));
      else { controller.advance(1 / 60); controller.postStep(clock(step)); }
    }
    assert.equal(parked[1]?.step, end);
    assert.equal(parked[1]?.sourceEnd, true);
    assert(reads.every(([first, last]) => last - first < 32));
  } finally { session.close(); }
});

test('controlled store enforces one commit, separates native events and replays recorded external results', () => {
  const store = new ControlledPlaytestStore('fixture-v2', { count: 0 }, 19);
  store.begin(1);
  store.schedule('reward', 2);
  store.enqueue('offline', 42);
  store.commit({ count: 1 });
  assert.throws(() => store.commit({ count: 2 }), /one commit/);
  store.finish();
  store.enqueue('arrived', 'entity', 'native');
  store.begin(2, [{ kind: 'external', name: 'offline', value: 7 }]);
  assert.equal(store.timerDue('reward'), true);
  assert.deepEqual(store.external('arrived'), ['entity']);
  assert.deepEqual(store.external('offline'), [7]);
  const random = store.random('reward');
  store.commit({ count: 2 });
  assert.deepEqual(store.finish(), [
    { kind: 'timer', name: 'reward', value: 2 },
    { kind: 'native', name: 'arrived', value: 'entity' },
    { kind: 'external', name: 'offline', value: 7 },
    { kind: 'random', name: 'reward', value: random },
  ]);
  assert(Object.isFrozen(store.value));
  assert.throws(() => store.commit({ count: 3 }), /one commit/);
});

test('terminal write failure reports an interrupted finalization with the committed prefix', async () => {
  const recording = new PlaytestRecording({
    async append() { return { through: 1 }; },
    async finish() { throw Error('quota exceeded'); },
  }, 'original');
  recording.frame(frame(1));
  const result = await recording.end();
  assert.equal(result.reason, 'finalize-failed');
  assert.equal(result.committedThrough, 1);
  assert.match(result.error, /quota exceeded/);
});
