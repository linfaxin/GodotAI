import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PlaytestArchive, playtestExcerptJSON, samePlaytestRuntime } from '../dist/playtest/archive.js';
import { compatiblePlaytestCandidate, ControlledPlaytestStore, PLAYTEST_CHANNEL, PlaytestController,
  validPlaytestCheckpoint, validPlaytestContract, validPlaytestFrame } from '../dist/playtest/game.js';
import { PlaytestRecording } from '../dist/playtest/recording.js';
import { candidateChecks, PlaytestCandidateComparison, PlaytestSession } from '../dist/playtest/session.js';

const contract = { version: 1, stateVersion: 'fixture-v1', tickRate: 60, actions: ['right', 'left'],
  assertions: { reached: 'target' }, seed: 19, randomAlgorithm: 'xorshift32-v1' };
const state = step => ({ store: { step }, native: { player: { x: step } }, assertions: { reached: step >= 5 } });
const clock = step => ({ physicsFrame: step, iteration: step, rendersBeforeStep: step });
const frame = (step, input = [], held = []) => ({ step, input, held, clock: clock(step), effects: [], ...state(step) });
const hash = '1'.repeat(64);
const header = { buildKey: hash, artifactId: hash, releaseId: hash, descriptorHash: hash, candidateId: hash,
  recordingRun: { runId: 'fixture-run', workerId: 'fixture-worker', runConfigurationHash: hash },
  sourceRevision: 0, compiled: {}, packs: [hash], contract, initial: state(0) };

test('publishing a checkpoint retains its replay source after the seek request ends', async () => {
  for (const published of [false, true]) {
    const request = new AbortController();
    const commands = [], reads = [], progress = [];
    const runId = 'source-lifetime';
    let listener;
    const emit = data => listener?.({ type: 'project', runId, data: { channel: PLAYTEST_CHANNEL, ...data } });
    const session = new PlaytestSession({
      command(packet) {
        commands.push(packet.command);
        const step = packet.command === 'source' ? packet.frames.at(-1).step : 7;
        emit({ kind: 'ack', command: packet.command, request: packet.request, step, renderSerial: 1, geometryEpoch: 1 });
        return true;
      },
      subscribe(observe) { listener = observe; return () => { listener = undefined; }; },
    }, runId);
    emit({ kind: 'ready', contract: { ...contract, checkpointVersion: 1 }, initial: state(0) });
    const checkpoint = { ...frame(7), checkpoint: { timers: [], pending: [], heldOrder: [], rng: contract.seed } };
    try {
      await session.restore(checkpoint, 9, async (first, last) => {
        reads.push([first, last]);
        return Array.from({ length: last - first + 1 }, (_, index) => frame(first + index));
      }, { signal: request.signal, progress: (...position) => progress.push(position) });
      if (published) session.retainReplaySource();
      request.abort();
      emit({ kind: 'source-needed', step: 7, through: 8 });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(commands, published ? ['restore-checkpoint', 'source', 'source-ready'] : ['restore-checkpoint', 'source-failed']);
      assert.deepEqual(reads, published ? [[8, 8]] : []);
      assert.deepEqual(progress, published ? [] : [[7, 9]]);
    } finally { session.close(); }
    emit({ kind: 'source-needed', step: 8, through: 9 });
    assert.deepEqual(reads, published ? [[8, 8]] : []);
  }
});

test('a live starter without the native post-step hook accepts input and refuses recording', () => {
  const store = new ControlledPlaytestStore(contract.stateVersion, { step: 0 }, contract.seed);
  const messages = [];
  const controller = new PlaytestController({
    contract, store, pause() { assert.fail('Ordinary previews must remain unpaused'); },
    observe: () => ({ native: {}, assertions: { reached: false } }),
    advance: step => store.commit({ step }),
    publish: message => { messages.push(message); return true; },
  });
  controller.ready({ pause: false });
  controller.command({ channel: PLAYTEST_CHANNEL, command: 'record', request: 1 });
  assert.equal(messages.at(-1).reason, 'unqualified-clock');
  controller.input('right', true);
  controller.advance(1 / 60);
  assert.equal(store.value.step, 1);
});

test('candidate reports require a contiguous run and unchanged non-target assertions', () => {
  const comparison = new PlaytestCandidateComparison('reached', 1);
  comparison.compareInitial(state(0), state(0));
  const original = [1, 2, 3].map(step => ({ ...frame(step), assertions: { reached: false, invariant: true } }));
  comparison.expect(original);
  comparison.receive(original[0]);
  comparison.receive({ ...original[1], assertions: { reached: true, invariant: false } });
  comparison.receive({ ...original[2], assertions: { reached: true, invariant: true } });
  const result = comparison.report(3, 3);
  assert.equal(result.outcome, 'mismatch');
  assert.equal(result.firstDifference, 2);
  assert.equal(result.firstAssertionMismatch.step, 2);
  assert.equal(comparison.report(3, undefined).outcome, 'insufficient-evidence');
});

test('candidate comparison still accepts callers that only supply settled frames', () => {
  const comparison = new PlaytestCandidateComparison('reached', 0);
  const settled = { ...frame(1), assertions: { reached: true } };
  comparison.expect([settled]);
  comparison.receive(structuredClone(settled));
  const report = comparison.report(1, 1);
  assert.equal(report.through, 1);
  assert.equal(report.outcome, 'verified');
});

test('the preserved prefix includes step zero even if the first settled steps match', () => {
  const comparison = new PlaytestCandidateComparison('reached', 0);
  const original = { ...state(0), store: { 'scores/best~': [null] } };
  const candidate = { ...original, store: { 'scores/best~': [5] } };
  comparison.compareInitial(original, candidate);
  const settled = { ...frame(1), assertions: { reached: true } };
  comparison.expect([settled]);
  comparison.receive(structuredClone(settled));
  const report = comparison.report(1, 1);
  assert.equal(report.outcome, 'mismatch');
  assert.equal(report.failure, 'preserved-prefix-changed');
  assert.equal(report.firstDifference, 0);
  assert.deepEqual(report.firstDifferenceFields, ['store']);
  assert.deepEqual(report.firstDifferenceDetail, {
    path: '/store/scores~1best~0/0', beforeFound: true, afterFound: true, before: null, after: 5,
  });
});

const scoreChecks = [{ at: 1, field: '/store/score', equals: 2 }, { at: 1, field: '/store/x', equals: 100 }];

test('candidate checks are bounded, immutable and resolved against the original endpoint', () => {
  const last = { ...scoreChecks[0], at: 'last' };
  const raw = [last];
  const copy = candidateChecks('repair', raw);
  assert(Object.isFrozen(copy) && Object.isFrozen(copy[0]));
  last.equals = 9;
  raw.pop();
  assert.equal(copy[0].at, 'last');
  const resolved = candidateChecks('repair', copy, 1);
  assert.deepEqual(resolved, [scoreChecks[0]]);
  assert.equal(candidateChecks('repair', copy), copy);
  assert.equal(candidateChecks('repair', resolved, 1), resolved);
  assert.throws(() => candidateChecks('repair', resolved, 0), { path: '/checks/0/at' });
  const invalid = Object.freeze([Object.freeze({ ...last, field: '/assertions/scored' })]);
  assert.throws(() => candidateChecks('repair', invalid, 1), { path: '/checks/0/field' });
  assert.equal(candidateChecks('regression', undefined), undefined);
  assert.throws(() => candidateChecks('regression', copy), { path: '/checks' });
  const full = Array.from({ length: 100 }, (_, at) => ({ ...last, at }));
  assert.equal(candidateChecks('repair', full, 99).length, 100);
  for (const bad of [undefined, null, [], {}, [...full, last]])
    assert.throws(() => candidateChecks('repair', bad), { path: '/checks' });
  for (const [change, field] of [
    [{ other: 1 }, 'other'], [{ at: 2 }, 'at'], [{ at: -1 }, 'at'], [{ at: 0.1 }, 'at'],
    [{ equals: {} }, 'equals'], [{ equals: Infinity }, 'equals'], [{ equals: undefined }, 'equals'],
    ...['/store', '/assertions/reached', '/store/~2', '/store/' + 'x'.repeat(506)].map(field => [{ field }, 'field']),
  ]) assert.throws(() => candidateChecks('repair', [{ ...last, ...change }], 1), { path: '/checks/0/' + field });
  assert.throws(() => candidateChecks('repair', [last, scoreChecks[0]], 1), { path: '/checks/1/field' });
  assert.throws(() => candidateChecks('repair', [last, last]), { path: '/checks/1/field' });
  assert.throws(() => candidateChecks('repair', Array(1)), { path: '/checks/0' });
});

function compareScore(original, candidate, mode = 'repair', checks = mode === 'repair' ? scoreChecks : undefined) {
  const comparison = new PlaytestCandidateComparison('reached', 0, mode, checks);
  comparison.compareInitial(state(0), state(0));
  comparison.expect([original]);
  comparison.receive(candidate);
  return comparison.report(1, 1);
}

test('repair accepts a real score change even if the game target was already true and rejects a relaxed target alone', () => {
  const scored = (score, reached, x = 100) => ({ ...frame(1), store: { score, x }, assertions: { reached, safe: true } });
  for (const reached of [true, false]) {
    const source = scored(1, reached);
    const fixed = scored(2, true);
    const result = compareScore(source, fixed);
    assert.equal(result.outcome, 'verified');
    assert.deepEqual(result.assertionValues, { step: 1, original: reached, candidate: true });
    assert.deepEqual(result.checks, { original: { missing: [], mismatched: [0] }, candidate: { missing: [], mismatched: [] } });
    for (const [score, x, indices] of [[1, 100, [0]], [1, 110, [0, 1]], [2, 110, [1]]]) {
      const bad = compareScore(source, scored(score, true, x));
      assert.equal(bad.failure, 'candidate-checks-not-met');
      assert.deepEqual(bad.checks.candidate.mismatched, indices);
      assert.equal(bad.passed, false);
    }
    assert.equal(compareScore(source, scored(2, false)).failure, 'candidate-target-not-met');
    assert.equal(compareScore(source, { ...fixed, assertions: { reached: true, safe: false } }).failure, 'non-target-assertion-changed');
    assert.equal(compareScore(fixed, fixed).failure, 'original-checks-already-met');
    const regression = compareScore(source, fixed, 'regression');
    assert.equal(regression.passed, reached);
    assert.equal(regression.failure, reached ? null : 'original-target-not-met');
  }
});

test('repair compares escaped fields, storage and explicit null at archive steps without coercion', () => {
  const checks = [
    { at: 0, field: '/store/step', equals: 0 },
    { at: 1, field: '/native/a~1b~0/0', equals: null },
    { at: 1, field: '/store/score', equals: 3 },
    { at: 1, field: '/storage/slot', equals: 3 },
  ];
  const source = { ...frame(1), kind: 'input-only', simulationStep: 0,
    store: { score: 2 }, native: { 'a/b~': [null] }, storage: { slot: 2 } };
  const fixed = { ...source, store: { score: 3 }, storage: { slot: 3 }, assertions: { reached: true } };
  const compare = (a, b) => compareScore(a, b, 'repair', checks);
  assert.equal(compare(source, fixed).passed, true);
  assert.deepEqual(compare(source, { ...fixed, storage: source.storage }).checks.candidate.mismatched, [3]);
  assert.deepEqual(compare(source, { ...fixed, store: { score: '3' } }).checks.candidate.mismatched, [2]);
  const missing = compare({ ...source, native: {} }, { ...fixed, storage: {} });
  assert.equal(missing.outcome, 'insufficient-evidence');
  assert.equal(missing.failure, 'check-field-missing');
  assert.deepEqual(missing.checks.original.missing, [1]);
  assert.deepEqual(missing.checks.candidate.missing, [3]);
  for (const [a, b] of [[{ ...source, assertions: {} }, fixed], [source, { ...fixed, assertions: {} }]])
    assert.equal(compare(a, b).outcome, 'insufficient-evidence');
});

test('repair reports evidence gaps without treating unreached steps as absent fields or double counting', () => {
  for (const failure of ['initial-not-compared', 'duplicate-original-frame', 'missing-original-frame',
    'non-contiguous-candidate', 'target-not-parked', 'incomplete-candidate']) {
    const comparison = new PlaytestCandidateComparison('reached', 0, 'repair', [{ at: 2, field: '/store/step', equals: 3 }]);
    if (failure !== 'initial-not-compared') comparison.compareInitial(state(0), state(0));
    comparison.expect([frame(1)]);
    comparison.receive(frame(1));
    if (failure === 'duplicate-original-frame') comparison.expect([frame(1)]);
    if (failure !== 'missing-original-frame') comparison.expect([frame(2)]);
    if (failure !== 'incomplete-candidate') comparison.receive({ ...frame(failure === 'non-contiguous-candidate' ? 3 : 2),
      store: { step: 3 }, assertions: { reached: true } });
    const report = () => comparison.report(2, failure === 'target-not-parked' ? 1 : 2);
    const result = report();
    assert.equal(result.outcome, 'insufficient-evidence', failure);
    assert.equal(result.failure, failure);
    assert.deepEqual(result.checks.candidate.missing, []);
    assert.deepEqual(report(), result);
  }
});

test('a v2 parked candidate checks the terminal frame once and omits the large changed value', () => {
  let listener;
  const session = new PlaytestSession({
    subscribe(fn) { listener = fn; return () => {}; }, command() { return false; },
  }, 'run');
  const emit = data => listener({ type: 'project', runId: 'run', data: { channel: PLAYTEST_CHANNEL, ...data } });
  const comparison = new PlaytestCandidateComparison('reached', 0, 'repair', [{ at: 1, field: '/native/won', equals: true }]);
  session.subscribe(e => { if (e.kind === 'frame') comparison.receive(e.frame); });
  emit({ kind: 'ready', contract: { ...contract, version: 2, archiveProtocol: 9, storeHistoryMode: 'dense' } });
  comparison.compareInitial(state(0), state(0));
  comparison.expect([{ ...frame(1), native: { payload: '', won: false } }]);
  emit({ kind: 'parked', step: 1, candidateFrame: true, frame: {
    ...frame(1), native: { payload: 'x'.repeat(600 * 1024), won: true }, assertions: { reached: true },
  } });
  const result = comparison.report(1, 1);
  assert.equal(result.passed, true);
  assert.deepEqual(result.checks.original.mismatched, [0]);
  assert.equal(result.firstDifferenceDetail.valuesOmitted, true);
  assert.deepEqual(comparison.report(1, 1), result);
  session.close();
});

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
    const baselineOnly = await archive.rangeExcerpt('child', 0, 0);
    assert.deepEqual(baselineOnly.range, { first: 0, last: 0, anchor: 0, tickRate: 60 });
    assert.deepEqual(baselineOnly.baseline, state(0));
    assert.deepEqual(baselineOnly.frames, []);
    await assert.rejects(archive.excerpt({ ...selection, feedback: { ownerPath: 'original', id: 1 } }), /分叉点之后/);
    await assert.rejects(archive.excerpt(selection, async () => { throw Error('cancelled'); }), /cancelled/);
    assert.equal(archive.observations('child', 0, 2).length, 64);
  } finally { sqlite.close(); }
});

test('checkpoint archives enforce frame and replay excerpt byte budgets', async () => {
  const sqlite = new DatabaseSync(':memory:');
  const db = {
    exec(sql, ...args) { if (args.length) sqlite.prepare(sql).run(...args); else sqlite.exec(sql); },
    one(sql, ...args) { return sqlite.prepare(sql).get(...args); },
    all(sql, ...args) { return sqlite.prepare(sql).all(...args); },
  };
  try {
    const archive = PlaytestArchive.create(db, { ...header, contract: { ...contract, checkpointVersion: 1 } });
    const checkpoint = { rng: 19, timers: [], pending: [], heldOrder: [] };
    assert.throws(() => archive.append('original', [frame(1)]), /Invalid playtest batch checkpoint/);
    assert.throws(() => archive.append('original', [
      { ...frame(1), checkpoint, store: { text: '界'.repeat(12_000) } },
    ]), /Playtest frame exceeds budget/);
    archive.append('original', Array.from({ length: 60 }, (_, index) => ({
      ...frame(index + 1), checkpoint, store: { text: '<'.repeat(28_000) },
    })));
    archive.addObservation('original', 1, 'feedback', { text: 'Feedback' });
    await assert.rejects(archive.excerpt({ path: 'original', feedback: { ownerPath: 'original', id: 1 },
      before: 0, after: 59 }), /8 MiB/);
    await assert.rejects(archive.rangeExcerpt('original', 1, 60), /8 MiB/);
  } finally { sqlite.close(); }
});

test('a pointer surface can be the only input source', () => {
  const noKeys = { ...contract, actions: [] };
  assert(validPlaytestContract({ ...noKeys, pointers: true }));
  assert(!validPlaytestContract(noKeys));
});

test('playtest contracts accept rotation probes and reject unknown properties', () => {
  const withProbe = property => ({ ...contract, probes: [{ path: '/root/CountAnchor', property }] });
  assert(validPlaytestContract(withProbe('rotation')));
  assert(!validPlaytestContract(withProbe('rotation_degrees')));
});

test('unseeded and seeded playtests reopen with their own checkpoint contract', () => {
  const { seed, randomAlgorithm, ...base } = contract;
  const unseeded = { ...base, checkpointVersion: 1 };
  const seeded = { ...contract, checkpointVersion: 1 };
  assert(validPlaytestContract(unseeded));
  assert(!validPlaytestContract({ ...unseeded, seed }));
  assert(!validPlaytestContract({ ...unseeded, randomAlgorithm }));
  assert(!validPlaytestContract({ ...unseeded, seed: undefined, randomAlgorithm: undefined }));
  assert(compatiblePlaytestCandidate(unseeded, { ...unseeded, stateVersion: 'fixture-v2' }));
  assert(!compatiblePlaytestCandidate(unseeded, seeded));

  const store = new ControlledPlaytestStore(base.stateVersion, { step: 0 });
  store.begin(1);
  assert.throws(() => store.random('reward'), /requires a configured seed/);
  store.commit({ step: 1 });
  assert.deepEqual(store.finish(), []);
  const checkpoint = store.captureCheckpoint(new Set());
  const plain = { ...frame(1), checkpoint };
  const withRng = { ...plain, checkpoint: { ...checkpoint, rng: seed } };
  assert(!Object.hasOwn(checkpoint, 'rng'));
  assert(!validPlaytestFrame({ ...plain, effects: [{ kind: 'random', name: 'reward', value: seed }] }, unseeded, 1));

  const restored = new ControlledPlaytestStore(base.stateVersion, { step: 0 });
  restored.restoreCheckpoint(1, plain.store, checkpoint);
  assert.equal(restored.step, 1);
  assert.deepEqual(restored.captureCheckpoint(new Set()), checkpoint);

  for (const [archiveContract, accepted, rejected] of [[unseeded, plain, withRng], [seeded, withRng, plain]]) {
    const sqlite = new DatabaseSync(':memory:');
    const db = {
      exec(sql, ...args) { if (args.length) sqlite.prepare(sql).run(...args); else sqlite.exec(sql); },
      one(sql, ...args) { return sqlite.prepare(sql).get(...args); },
      all(sql, ...args) { return sqlite.prepare(sql).all(...args); },
    };
    try {
      const archive = PlaytestArchive.create(db, { ...header, contract: archiveContract }, 1);
      assert.throws(() => archive.append('original', [rejected]), /Invalid playtest batch checkpoint/);
      archive.append('original', [accepted]);
      const reopened = PlaytestArchive.open(db);
      assert.deepEqual(reopened.frames('original', 1, 1), [accepted]);
      sqlite.prepare('UPDATE frames SET json=? WHERE step=1').run(JSON.stringify(rejected));
      const [readable] = reopened.frames('original', 1, 1);
      assert.deepEqual(readable.store, accepted.store);
      assert(!validPlaytestCheckpoint(readable, reopened.header.contract));
    } finally { sqlite.close(); }
  }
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

function project(readyOptions) {
  let step = 0, paused = false;
  const events = [];
  const applied = [];
  const store = new ControlledPlaytestStore(contract.stateVersion, { step }, contract.seed);
  const controller = new PlaytestController({
    contract, store, pause(value) { paused = value; }, observe: () => state(step),
    advance(value, input, held) { step = value; applied.push({ input, held: [...held] }); store.commit({ step }); },
    publish(message) { events.push(message); return true; },
  });
  controller.ready(readyOptions);
  controller.postStep(clock(0));
  return {
    controller, store, events, applied, paused: () => paused,
    pauseProject() { paused = true; },
    command(command, fields = {}) { controller.command({ channel: PLAYTEST_CHANNEL, command, ...fields }); },
    tick() { if (!paused) controller.advance(1 / 60); controller.postStep(clock(step)); },
  };
}

test('step zero stays paused until recording receives a new press', () => {
  const owner = project({ pause: false });
  assert.equal(owner.paused(), false);
  owner.command('record');
  assert(owner.paused());
  const empty = project({ pause: false });
  empty.command('record');
  empty.command('end-recording');
  assert.equal(empty.paused(), false);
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

test('the first input in an ordinary preview does not clear a project pause', () => {
  const owner = project({ pause: false });
  owner.pauseProject();
  owner.controller.input('right', true);
  owner.tick();
  assert(owner.paused());
  assert.equal(owner.store.value.step, 0);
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

test('ending manual recording resumes live play and releases scripted actions', () => {
  const owner = project();
  owner.command('record', { manual: true });
  owner.command('capture-step', { request: 1, advance: { steps: 1, input: [{ action: 'right', pressed: true }] } });
  owner.tick();
  assert(owner.paused());
  assert.deepEqual(owner.events.find(event => event.kind === 'frame').frame.held, ['right']);
  owner.command('end-recording');
  assert.equal(owner.paused(), false);
  owner.tick();
  assert.deepEqual(owner.applied.at(-1), { input: [{ action: 'right', pressed: false }], held: [] });
  assert.equal(owner.events.filter(event => event.kind === 'frame').length, 1);
});

test('ending capture for a seek waits for queued input and Store effects before parking', () => {
  const owner = project();
  owner.command('describe');
  assert.equal(owner.events.at(-1).captureSeek, true);
  owner.command('record');
  owner.controller.input('right', true);
  assert.equal(owner.controller.inputEffect('host-input', 4), true);
  assert.equal(owner.store.enqueue('deferred-result', 5), true);
  owner.command('end-recording', { forSeek: true });
  assert.equal(owner.events.at(-1).reason, 'capture-input-pending');
  owner.tick();
  owner.tick();
  const recorded = owner.events.at(-1).frame;
  assert.deepEqual(recorded.input, [{ action: 'right', pressed: true }]);
  assert.deepEqual(recorded.effects, [
    { kind: 'external', name: 'deferred-result', value: 5 }, { kind: 'external', name: 'host-input', value: 4 },
  ]);
  owner.store.enqueue('new-result', 6);
  owner.command('end-recording', { forSeek: true });
  assert.equal(owner.events.at(-1).reason, 'capture-input-pending');
  owner.tick();
  assert.deepEqual(owner.events.at(-1).frame.effects, [{ kind: 'external', name: 'new-result', value: 6 }]);
  owner.command('end-recording', { forSeek: true });
  assert.deepEqual(owner.events.at(-1), { channel: PLAYTEST_CHANNEL, kind: 'ack', command: 'end-recording',
    request: null, step: 2, captureSeek: true });
  assert(owner.paused());
  owner.controller.input('left', true);
  owner.tick();
  assert.equal(owner.store.step, 2);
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

test('checkpoint restore keeps timers, pending events, RNG and held order across a fresh run', () => {
  const checkpointContract = { ...contract, checkpointVersion: 1 };
  function game(presentCorrectly = true) {
    let shown = 0, paused = false, advanced = 0;
    const events = [];
    const store = new ControlledPlaytestStore(contract.stateVersion, { step: 0 }, contract.seed);
    const controller = new PlaytestController({
      contract: checkpointContract, store,
      pause(value) { paused = value; },
      observe: () => ({ ...state(shown), store: { step: -1 }, input: [], held: ['forged'] }),
      restore: { validate: value => Number.isSafeInteger(value.step), present(value) { if (presentCorrectly) shown = value.step; } },
      advance(step) {
        advanced++;
        shown = step;
        if (step === 1) {
          store.random('initial');
          store.schedule('second-name', 2);
          store.schedule('first-name', 2);
          store.enqueue('contact', 4, 'native');
        } else store.random('next');
        store.commit(step === 1 ? { step } : { step, reward: store.external('host')[0] ?? 0 });
      },
      publish(message) { events.push(message); return true; },
    });
    controller.ready();
    controller.postStep(clock(0));
    return {
      controller, store, events, shown: () => shown, advanced: () => advanced,
      send(command, args = {}) { controller.command({ channel: PLAYTEST_CHANNEL, command, ...args }); },
      tick(beforeSettled) {
        if (!paused) controller.advance(1 / 60);
        beforeSettled?.();
        controller.postStep(clock(advanced));
      },
    };
  }
  const original = game();
  original.send('record');
  original.controller.input('right', true);
  original.controller.input('left', true);
  original.tick();
  original.tick(() => original.store.enqueue('host', 9));
  const first = original.events.at(-1).frame;
  assert(validPlaytestCheckpoint(first));
  assert.deepEqual(first.checkpoint.heldOrder, ['right', 'left']);
  assert.deepEqual(first.held, ['left', 'right']);
  assert.deepEqual(first.input.map(edge => edge.action), ['right', 'left']);
  assert.deepEqual(first.store, { step: 1 });
  original.tick();
  const second = original.events.at(-1).frame;
  assert.deepEqual(second.effects.map(effect => effect.name), ['second-name', 'first-name', 'contact', 'host', 'next']);
  assert.equal(second.store.reward, 9);

  const damaged = structuredClone(first);
  delete damaged.checkpoint.rng;
  const fallback = game();
  fallback.send('restore-checkpoint', { frame: damaged, steps: 2 });
  assert.equal(fallback.events.at(-1).reason, 'checkpoint-unavailable');
  fallback.send('prepare', { contract: checkpointContract, initial: original.events[0].initial, steps: 2 });
  fallback.send('source', { frames: [damaged] });
  fallback.send('seek', { step: 1 });
  fallback.tick();
  assert.equal(fallback.events.at(-1).kind, 'parked');
  assert.deepEqual(fallback.events.at(-1).frame.store, first.store);

  const restored = game();
  restored.send('restore-checkpoint', { frame: first, steps: 2 });
  assert.equal(restored.events.at(-1).afterDraw, true);
  assert.equal(restored.advanced(), 0);
  restored.send('takeover');
  restored.controller.input('left', true);
  restored.tick(); restored.tick();
  const branch = restored.events.at(-1).frame;
  assert.deepEqual(branch.effects, second.effects);
  assert.deepEqual(branch.input.filter(edge => edge.cause === 'takeover').map(edge => edge.action), ['right', 'left']);
  assert.equal(branch.checkpoint.rng, second.checkpoint.rng);
  const sought = game();
  sought.send('prepare', { contract: checkpointContract, initial: original.events[0].initial, steps: 2 });
  sought.send('source', { frames: [first] });
  sought.send('seek', { step: 1 });
  sought.tick();
  assert.equal(sought.events.at(-1).kind, 'parked');
  assert.deepEqual(sought.events.at(-1).frame.checkpoint, first.checkpoint);
  sought.send('takeover');
  sought.controller.input('left', true);
  sought.tick(); sought.tick();
  const soughtBranch = sought.events.at(-1).frame;
  assert.deepEqual(soughtBranch.effects, branch.effects);
  assert.deepEqual(soughtBranch.store, branch.store);

  // Looking at a previous frame must leave the paused capture and pending
  // native callbacks intact. Only the separate viewer below may project it.
  const pending = original.store.bindEffect('native');
  original.send('pause-capture');
  original.send('view-frame', { step: first.step, store: first.store, native: first.native });
  assert.equal(original.events.at(-1).reason, 'view-unavailable');
  assert.equal(original.shown(), second.step);
  assert.equal(pending('host', 123), true);
  original.send('resume-capture');
  original.tick();
  const resumed = original.events.at(-1).frame;
  assert.equal(resumed.step, second.step + 1);
  assert.equal(resumed.store.reward, 123);

  const viewer = game();
  viewer.send('view-frame', { step: 1, store: first.store });
  viewer.controller.input('right', true);
  viewer.tick(); viewer.tick();
  assert.equal(viewer.shown(), 1);
  assert.equal(viewer.store.step, 0);
  assert.equal(viewer.advanced(), 0);
  viewer.send('takeover');
  assert.equal(viewer.events.at(-1).reason, 'view-only');
  viewer.send('view-frame', { step: 0, store: { step: 0 } });
  assert.equal(viewer.events.at(-1).afterDraw, true);
  assert.equal(viewer.shown(), 0);

  const invalid = game();
  invalid.send('restore-checkpoint', { frame: { ...first, checkpoint: { ...first.checkpoint, rng: 0 } }, steps: 2 });
  assert.equal(invalid.events.at(-1).reason, 'checkpoint-unavailable');
  const mismatch = game(false);
  mismatch.send('restore-checkpoint', { frame: first, steps: 2 });
  assert.equal(mismatch.events.at(-1).reason, 'checkpoint-failed');
  mismatch.send('takeover');
  assert.equal(mismatch.events.at(-1).reason, 'takeover-unavailable');
});

test('only checkpoint restore can rebuild the simulation from immutable native observations', () => {
  const checkpointContract = { ...contract, checkpointVersion: 1 };
  const archived = { ...frame(1), checkpoint: { rng: contract.seed, timers: [], pending: [], heldOrder: [] } };
  function start(accept) {
    const calls = [], events = [];
    let native = state(0).native;
    const store = new ControlledPlaytestStore(contract.stateVersion, { step: 0 }, contract.seed);
    const controller = new PlaytestController({
      contract: checkpointContract, store, staged: {},
      pause() {}, advance() {},
      observe: () => ({ native, assertions: { reached: false } }),
      publish: event => { events.push(event); return true; },
      restore: {
        validate: () => true,
        present: (_, sample) => { calls.push(['present', sample]); },
        rebuild: (_, sample) => {
          assert(Object.isFrozen(sample) && Object.isFrozen(sample.player));
          assert.equal(store.enqueue('projection-contact', 1, 'native'), false);
          calls.push(['rebuild', sample]);
          if (!accept) return false;
          native = sample;
        },
      },
    });
    controller.ready();
    controller.postStep(clock(0));
    const send = (command, data) => controller.command({ channel: PLAYTEST_CHANNEL, command, ...data });
    return { send, events, calls, store };
  }
  const view = start(true);
  view.send('view-frame', { step: 1, store: archived.store, native: archived.native });
  assert.deepEqual(view.calls, [['present', archived.native]]);
  assert.equal(view.store.step, 0);
  assert.equal(view.events.at(-1).afterDraw, true);

  const accepted = start(true);
  accepted.send('restore-checkpoint', { frame: archived, steps: 2 });
  assert.deepEqual(accepted.calls, [['rebuild', archived.native], ['present', archived.native]]);
  assert.equal(accepted.events.at(-1).afterDraw, true);
  assert.equal(accepted.store.step, 1);
  assert.deepEqual(accepted.store.captureCheckpoint(new Set()), archived.checkpoint);

  const declined = start(false);
  declined.send('restore-checkpoint', { frame: archived, steps: 2 });
  assert.deepEqual(declined.calls, [['rebuild', archived.native]]);
  assert.equal(declined.events.at(-1).reason, 'checkpoint-unavailable');
  assert.equal(declined.store.step, 0);
  assert.deepEqual(declined.store.reader.getSnapshot(), { step: 0 });
});

test('a capture can confirm writes through a paused frame and keep appending to the open recording', async () => {
  let release;
  const allowed = new Promise(resolve => { release = resolve; });
  const committed = [], finishes = [];
  const recording = new PlaytestRecording({
    async append(_path, batch) {
      await allowed;
      committed.push(...batch.map(frame => frame.step));
      return { through: batch.at(-1).step };
    },
    async finish(path, reason) { finishes.push({ path, reason }); },
  }, 'original');
  try {
    recording.frame(frame(1));
    assert.equal(recording.receivedThrough, 1);
    assert.equal(recording.writtenThrough, 0);
    let confirmed = false;
    const paused = recording.waitForCommit(1).then(result => { confirmed = result; });
    await Promise.resolve();
    assert.equal(confirmed, false);
    release();
    await paused;
    assert.equal(confirmed, true);
    assert.equal(recording.writtenThrough, 1);
    assert.deepEqual(committed, [1]);
    assert.deepEqual(finishes, []);
    assert.equal(recording.stopping, false);
    recording.frame(frame(2));
    assert.equal(await recording.waitForCommit(2), true);
    assert.deepEqual(committed, [1, 2]);
  } finally {
    release();
    await recording.end();
  }
  assert.deepEqual(finishes, [{ path: 'original', reason: 'complete' }]);
});

test('slow durable writer drains only the already accepted consecutive prefix', async () => {
  let unblock;
  const wait = new Promise(resolve => { unblock = resolve; });
  const committed = [], batchSizes = [];
  const writer = new PlaytestRecording({
    async append(_path, batch) {
      if (!committed.length) await wait;
      batchSizes.push(batch.length);
      committed.push(...batch);
      return { through: batch.at(-1).step };
    },
    async finish() {},
  }, 'original');
  for (let step = 1; step <= 120; step++) writer.frame(frame(step));
  unblock();
  const result = await writer.result;
  assert.equal(result.reason, 'queue-capacity');
  assert.equal(result.firstMissing, 97);
  assert.deepEqual(batchSizes, [8, 64, 24]);
  assert.deepEqual(committed.map(frame => frame.step), Array.from({ length: 96 }, (_, index) => index + 1));
});

test('windowed replay seeks without loading the suffix and continues past the previous byte capacity', async () => {
  let step = 0, paused = false;
  const listeners = new Set();
  const reads = [];
  const runId = 'windowed-replay';
  const padding = 'x'.repeat(29_500);
  const observed = step => ({ ...state(step), store: { step, padding } });
  const source = step => ({ ...frame(step), ...observed(step), storeCommits: [{ reason: 'update', timestamp: 0 }] });
  const store = new ControlledPlaytestStore(contract.stateVersion, { step, padding }, contract.seed);
  const controller = new PlaytestController({
    contract, store, pause(value) { paused = value; }, observe: () => observed(step),
    advance(value) { step = value; store.commit({ step, padding }); },
    publish(data) { for (const listener of listeners) listener({ type: 'project', runId, data }); return true; },
  });
  controller.ready();
  controller.postStep(clock(0));
  const session = new PlaytestSession({
    command(data) {
      if (data.command === 'source') assert(data.frames.every(frame => !Object.hasOwn(frame, 'storeCommits')));
      return controller.command(data);
    },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  }, runId);
  const parked = [], progress = [];
  session.subscribe(event => {
    if (event.kind === 'parked') parked.push(event);
    if (event.kind === 'replay-progress') progress.push(event.verifiedThrough);
  });
  const end = 1000;
  let releaseRefill;
  const refill = new Promise(resolve => { releaseRefill = resolve; });
  try {
    await session.prepare({ contract, initial: observed(0) }, end, 1, async (first, last) => {
      reads.push([first, last]);
      if (first === 2) await refill;
      return Array.from({ length: last - first + 1 }, (_, index) => source(first + index));
    });
    controller.advance(1 / 60);
    controller.postStep(clock(step));
    assert.equal(parked[0].step, 1);
    assert.equal(parked[0].sourceEnd, false);
    assert.deepEqual(reads, [[1, 1]]);
    await session.send('resume');
    assert.equal((await session.send('describe')).mode, 'buffering');
    await session.send('pause-replay');
    assert.equal(parked.length, 1);
    releaseRefill();
    for (let loop = 0; loop < 40 && !parked[1]; loop++) {
      if (paused) await new Promise(resolve => setImmediate(resolve));
      else { controller.advance(1 / 60); controller.postStep(clock(step)); }
    }
    assert.equal(parked[1]?.step, 2);
    assert.equal(parked[1]?.reason, 'paused');
    assert.equal(paused, true);
    assert.deepEqual(progress, []);
    await session.send('resume');
    for (let loop = 0; loop < end + 40 && !parked[2]; loop++) {
      if (paused) await new Promise(resolve => setImmediate(resolve));
      else { controller.advance(1 / 60); controller.postStep(clock(step)); }
    }
    assert.equal(parked[2]?.step, end);
    assert.equal(parked[2]?.sourceEnd, true);
    assert.deepEqual(progress, Array.from({ length: end / 8 - 1 }, (_, index) => (index + 1) * 8));
    assert(reads.every(([first, last]) => last - first < 32));
  } finally { releaseRefill(); session.close(); }
});

test('replay rate schedules native ticks while keeping every simulated delta fixed', t => {
  let now = 0, paused = false;
  t.mock.method(Date, 'now', () => now);
  const messages = [], deltas = [];
  const store = new ControlledPlaytestStore(contract.stateVersion, { step: 0 }, contract.seed);
  const controller = new PlaytestController({
    contract, store, pause(value) { paused = value; },
    observe: value => ({ native: { player: { x: value.step } }, assertions: { reached: value.step >= 5 } }),
    advance(step, _input, _held, delta) { deltas.push(delta); store.commit({ step }); },
    publish(data) { messages.push(data); return true; },
  });
  const send = (command, fields) => controller.command({ channel: PLAYTEST_CHANNEL, command, ...fields });
  let physics = 0;
  const tick = () => {
    if (!paused) controller.advance(1 / 60);
    controller.postStep(clock(++physics));
  };
  controller.ready();
  controller.postStep(clock(0));
  send('prepare', { contract, initial: state(0), steps: 4 });
  send('source', { frames: [1, 2, 3, 4].map(step => frame(step)) });
  send('seek', { step: 1 });
  tick();
  send('set-replay-rate', { rate: 0 });
  assert.equal(messages.at(-1).reason, 'invalid-replay-rate');
  send('set-replay-rate', { rate: 0.5 });
  assert.equal(messages.at(-1).playbackRate, 0.5);
  send('resume');

  assert.equal(controller.budget(), 1);
  assert.equal(paused, true);
  controller.advance(1 / 60); // A process-always driver may still receive the reserved tick.
  controller.postStep(clock(++physics));
  assert.equal(store.value.step, 1);
  assert.equal(paused, false);
  now = 34;
  assert.equal(controller.budget(), 1);
  tick();
  assert.equal(store.value.step, 2);

  send('set-replay-rate', { rate: 2 });
  now += 17;
  assert.equal(controller.budget(), 2);
  tick();
  tick();
  assert.equal(messages.at(-1).kind, 'parked');
  assert.equal(messages.at(-1).step, 4);
  assert.deepEqual(deltas, Array(4).fill(1 / 60));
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

test('native contact counts exclude host results across input frames, checkpoint restore and replay', () => {
  const name = 'checkpoint-entered';
  const initial = { entered: 0 };
  for (const count of [0, 1, 2]) {
    const store = new ControlledPlaytestStore('jump', initial);
    store.begin(1);
    for (let i = 0; i < count; i++) store.enqueue(name, 1, 'native');
    store.enqueue(name, 1, 'external');
    store.finish(true);
    const checkpoint = store.captureCheckpoint(new Set());
    const replay = new ControlledPlaytestStore('jump', initial);
    replay.restoreCheckpoint(1, initial, checkpoint);
    let effects;
    for (const current of [store, replay]) {
      for (const storageOnly of [false, true]) {
        current.begin(1, undefined, [], true, storageOnly);
        assert.deepEqual(current.external(name, 'native'), []);
        current.finish(true);
        assert.deepEqual(current.captureCheckpoint(new Set()).pending, checkpoint.pending);
      }
      current.begin(2, effects);
      assert.equal(current.external(name, 'native').length, count);
      assert.deepEqual(current.external(name, 'external'), [1]);
      assert.equal(current.external(name).length, count + 1);
      effects = current.finish(true);
      assert.deepEqual(effects, checkpoint.pending);
      current.begin(3);
      assert.deepEqual(current.external(name), []);
      current.finish(true);
    }
  }
});
