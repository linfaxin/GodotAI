import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PLAYTEST_SCHEMA_VERSION, PLAYTEST_BRANCH_RETENTION_VERSION, PLAYTEST_OPTIONAL_RETENTION_VERSION, PLAYTEST_ROLLING_VERSION,
  PLAYTEST_STORE_DELTA_VERSION, PlaytestArchive, playtestDigest } from '../dist/playtest/archive.js';
import { MAX_PLAYTEST_STEPS } from '../dist/playtest/game.js';
import { PlaytestCandidateComparison } from '../dist/playtest/session.js';

const hash = '1'.repeat(64);
const contract = { version: 1, stateVersion: 'fixture-v1', tickRate: 60, actions: ['right'],
  assertions: { reached: 'target' }, checkpointVersion: 1 };
const playing = step => ({ store: { count: step, tag: '静'.repeat(100), list: [null, { key: 'value' }] },
  native: {}, assertions: { reached: step >= 5 } });
const header = { buildKey: hash, artifactId: hash, releaseId: hash, descriptorHash: hash, candidateId: hash,
  recordingRun: { runId: 'fixture-run', workerId: 'fixture-worker', runConfigurationHash: hash },
  sourceRevision: 0, compiled: {}, packs: [hash], contract, initial: playing(0) };
const frame = (step, store = playing(step).store) => ({ ...playing(step), store, step, input: [], held: [], effects: [],
  clock: { physicsFrame: step, iteration: step, rendersBeforeStep: step }, checkpoint: { timers: [], pending: [], heldOrder: [] },
  extension: { step, owner: 'fixture' } });

function adapt(sqlite, beforeExec) {
  return {
    exec(sql, ...args) {
      beforeExec?.(sql, args);
      if (args.length) sqlite.prepare(sql).run(...args); else sqlite.exec(sql);
    },
    one(sql, ...args) { return sqlite.prepare(sql).get(...args); },
    all(sql, ...args) { return sqlite.prepare(sql).all(...args); },
  };
}

async function createPortableFixture(db, version, options = {}) {
  const encode = new TextEncoder();
  const asset = encode.encode('fixture');
  const assetHash = await playtestDigest(asset);
  const payload = { sha256: assetHash, bytes: asset.length };
  const release = encode.encode(JSON.stringify({ id: hash, engine: {
    javascript: { path: 'engine.js', ...payload }, wasm: { path: 'engine.wasm', ...payload },
  } }));
  const assetPaths = ['preview.html', 'demo-release.json', 'engine.js', 'engine.wasm'];
  const manifest = encode.encode(JSON.stringify({ engineReleaseId: hash,
    payloads: Object.fromEntries(assetPaths.map(path => [path, payload])) }));
  const descriptorHash = await playtestDigest(release), candidateId = await playtestDigest(manifest);
  const portable = { ...header, descriptorHash, candidateId, packs: [assetHash],
    compiled: { buildKey: hash, artifactId: hash, engineReleaseId: hash, packSha256: assetHash } };
  const archive = PlaytestArchive.create(db, { ...portable, ...options }, version);
  archive.setProject('{}');
  await archive.addAsset({ path: 'engine-release.json', sha256: descriptorHash, bytes: release });
  await archive.addAsset({ path: 'manifest.json', sha256: candidateId, bytes: manifest });
  for (const path of [...assetPaths, `packs/${assetHash}.pck`]) await archive.addAsset({ path, sha256: assetHash, bytes: asset });
  return archive;
}

test('archive modification time follows committed recording edits and survives sharing', async t => {
  const sqlite = new DatabaseSync(':memory:');
  const clipDb = new DatabaseSync(':memory:');
  let now = Date.UTC(2026, 11, 8);
  t.mock.method(Date, 'now', () => now);
  const iso = () => new Date(now).toISOString();
  try {
    let failCommit = false;
    const db = adapt(sqlite, sql => {
      if (failCommit && sql === 'COMMIT') throw Error('simulated commit failure');
    });
    const created = await createPortableFixture(db, PLAYTEST_SCHEMA_VERSION);
    assert.equal(created.updatedAt, iso());
    // Existing archives lack this optional table. Opening one does not add metadata.
    sqlite.exec('DROP TABLE archive_metadata');
    const archive = PlaytestArchive.open(db);
    assert.equal(archive.updatedAt, undefined);
    assert.equal(db.one("SELECT name FROM sqlite_schema WHERE name='archive_metadata'"), undefined);

    now += 1_000;
    archive.append('original', [frame(1), frame(2)]);
    const appendedAt = iso();
    assert.equal(archive.updatedAt, appendedAt);
    assert.equal(archive.committedUpdatedAt, appendedAt);
    now += 1_000;
    archive.append('original', [frame(1), frame(2)]);
    assert.throws(() => archive.append('original', [frame(3), { ...frame(4), store: { count: Number.NaN } }]));
    assert.equal(archive.paths()[0].through, 2);
    assert.equal(archive.updatedAt, appendedAt);
    failCommit = true;
    assert.throws(() => archive.append('original', [frame(3)]), /simulated commit failure/);
    failCommit = false;
    assert.equal(archive.paths()[0].through, 2);
    assert.equal(archive.updatedAt, appendedAt);
    assert.equal(archive.committedUpdatedAt, appendedAt);
    assert.equal(PlaytestArchive.open(db).committedUpdatedAt, appendedAt);

    archive.finish('original', 'complete');
    assert.equal(archive.updatedAt, iso());
    now += 1_000;
    const { frameId } = archive.frameTarget('original', 2);
    const note = archive.addFeedback('original', 2, 'first', frameId);
    const notedAt = iso();
    assert.equal(archive.updatedAt, notedAt);
    now += 1_000;
    archive.updateFeedback('original', 2, 'first', note.feedbackId, frameId);
    archive.setExportedPlayhead({ timeline: 'original', step: 2, frameId });
    archive.clearExportedPlayhead();
    assert.equal(archive.updatedAt, notedAt);
    archive.updateFeedback('original', 2, 'edited', note.feedbackId, frameId);
    assert.equal(archive.updatedAt, iso());

    now += 1_000;
    archive.createBranch('second', { timeline: 'original', step: 2 });
    assert.equal(archive.updatedAt, iso());
    now += 1_000;
    archive.checkoutBranch('second');
    assert.equal(archive.updatedAt, iso());
    const sourceTime = iso();
    now += 1_000;
    assert.equal((await archive.rangeExcerpt('second', 1, 2)).updatedAt, sourceTime);
    const output = adapt(clipDb);
    await archive.extractClip(output, 'second', 1, 2);
    assert.equal(PlaytestArchive.open(output).updatedAt, iso());
    assert.equal(PlaytestArchive.open(db).updatedAt, sourceTime);
  } finally {
    clipDb.close();
    sqlite.close();
  }
});

test('checkpoint history uses the recorded duration and keeps the last commit before it', () => {
  const frames = Array.from({ length: 12 }, (_, index) => {
    const step = index + 1;
    const changed = step !== 2 && step !== 3;
    return { ...frame(step, playing(changed ? step : 1).store), kind: 'tick', simulationStep: step, inputTimeMs: 0,
      deltaMs: 1000, simulationTimeMs: step * 1000, storeCommits: changed ? [{ reason: 'update-' + step, timestamp: step }] : [] };
  });
  const committed = [1, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  for (const [duration, expected] of [[10_000, committed], [30_000, [0, ...committed]], [undefined, [0, ...committed]], [0, [12]]]) {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = adapt(sqlite);
      const archive = PlaytestArchive.create(db, {
        ...header, contract: { ...contract, inputFrames: true, variableDelta: true },
        ...(duration !== undefined && { storeHistoryDurationMs: duration }),
      });
      archive.append('original', frames);
      const dump = JSON.parse(PlaytestArchive.open(db).checkpointStoreHistory('original', 12));
      assert.deepEqual(dump.frames.map(entry => [entry.state.count, entry.reason]), expected.map(step => [step, step ? 'update-' + step : 'init']));
      assert.equal(dump.tickedTimeMs, 12_000);
    } finally { sqlite.close(); }
  }
});

test('independent input frames keep the rolling archive on simulation time and reject clock jumps atomically', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const read = db.all;
    let frameReads = 0;
    db.all = (sql, ...args) => {
      if (sql.includes('FROM frames WHERE path=? AND step BETWEEN')) frameReads++;
      return read(sql, ...args);
    };
    const archive = await createPortableFixture(db, PLAYTEST_SCHEMA_VERSION, {
      contract: { ...contract, inputFrames: true, checkpointTakeover: true, checkpointRetention: true }, retentionSteps: 64,
    });
    const at = step => ({ ...frame(step), kind: step % 2 ? 'tick' : 'input-only',
      simulationStep: Math.ceil(step / 2), inputTimeMs: step * 5 });
    const range = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => at(first + index));
    archive.append('original', range(1, 64), true);
    archive.append('original', range(65, 128), true);
    assert.equal(frameReads, 2, 'A full window only reads the previous frame and the retained boundary');
    assert.equal(archive.frameTarget('original', 1).frame.simulationStep, 1);
    assert.equal(archive.recentCaptureStart('original', 1, 128, 60), 9);
    assert.deepEqual(archive.feedbackRange('original', 8, 1, 1), { first: 5, last: 10 });
    assert.deepEqual((await archive.rangeExcerpt('original', 7, 8)).frames.map(frame => [frame.kind, frame.simulationStep, frame.inputTimeMs]),
      [['tick', 4, 35], ['input-only', 4, 40]]);
    assert.throws(() => archive.append('original', [at(129), { ...at(130), inputTimeMs: 3 }], true), /clocks/);
    assert.equal(archive.paths()[0].through, 128);
    archive.append('original', range(129, 132), true);
    assert.equal(archive.paths()[0].retainedFrom, 5);
    assert.throws(() => archive.frameTarget('original', 4), /retained range/);
    assert.equal(archive.frameTarget('original', 5).frame.simulationStep, 3);
    await archive.validatePortable();
  } finally { sqlite.close(); }
});

test('a single rolling tick reuses the next retained frame as the checkpoint', async t => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const archive = await createPortableFixture(db, PLAYTEST_SCHEMA_VERSION, {
      contract: { ...contract, inputFrames: true, checkpointTakeover: true, checkpointRetention: true }, retentionSteps: 64,
    });
    const tick = step => ({ ...frame(step), kind: 'tick', simulationStep: step, inputTimeMs: step * 16 });
    archive.append('original', Array.from({ length: 64 }, (_, index) => tick(index + 1)), true);

    const read = t.mock.method(db, 'all');
    archive.append('original', [tick(65)], true);
    const frameReads = read.mock.calls.filter(({ arguments: [sql] }) => sql.includes('FROM frames WHERE path=? AND step BETWEEN'));
    assert.equal(frameReads.length, 3, 'Read the previous frame, the old root and the next root');
    assert.equal(archive.paths()[0].retainedFrom, 2);
    assert.deepEqual(archive.clipCheckpoint(), tick(2));
  } finally { sqlite.close(); }
});

test('named refs inherit the exact archived frame without advancing the simulation', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const archive = await createPortableFixture(adapt(sqlite), PLAYTEST_SCHEMA_VERSION);
    archive.append('original', [frame(1), frame(2), frame(3)]);
    archive.finish('original', 'complete');
    const source = archive.frameTarget('original', 2);
    assert.throws(() => archive.createBranch('invalid', { timeline: 'original', step: 3, frameId: source.frameId }));
    const branch = archive.createBranch('counter-test', { timeline: 'original', frameId: source.frameId });
    assert.deepEqual(branch.head, { timeline: 'counter-test', step: 2, frameId: source.frameId });
    assert.equal(archive.frameTarget('counter-test', 2).ownerPath, 'original');
    assert.equal(archive.paths().find(path => path.id === 'counter-test').state, 'complete');
    assert.equal(archive.createBranch('initial-test', { timeline: 'counter-test', step: 0 }).head.step, 0);
    assert.equal(archive.frameTarget('initial-test', 0).frameId, archive.frameTarget('original', 0).frameId);
    assert.equal(sqlite.prepare('SELECT count(*) AS count FROM frames').get().count, 3);
    assert.equal(archive.checkoutBranch('counter-test').activeTimeline, 'counter-test');
    await archive.validatePortable();
  } finally { sqlite.close(); }
});

test('persistent storage shares the Store delta chain across capture, pruning and feedback extraction', async () => {
  const databases = Array.from({ length: 4 }, () => new DatabaseSync(':memory:'));
  const [fullDb, deltaDb, rollingDb, clipDb] = databases.map(db => adapt(db));
  const storage = { level: '已完成'.repeat(480), slot: 0 };
  const options = { contract: { ...contract, storage: true, checkpointTakeover: true, checkpointRetention: true },
    initial: { ...header.initial, storage } };
  const recorded = step => ({ ...frame(step), storage: { ...storage, slot: step >= 64 ? 1 : 0 } });
  const chunk = (first, last) => Array.from({ length: last - first + 1 }, (_, index) => recorded(first + index));
  try {
    const legacy = await createPortableFixture(fullDb, 1, options);
    const combined = await createPortableFixture(deltaDb, undefined, options);
    const rolling = await createPortableFixture(rollingDb, PLAYTEST_ROLLING_VERSION, { ...options, retentionSteps: 64 });
    assert.equal(combined.schemaVersion, PLAYTEST_SCHEMA_VERSION);
    assert.equal(combined.header.frameStateEncoding, 'store-and-storage-v1');
    for (const archive of [legacy, combined, rolling]) {
      archive.append('original', chunk(1, 32), archive === rolling);
      archive.append('original', chunk(33, 64), archive === rolling);
      archive.append('original', chunk(65, 96), archive === rolling);
      archive.finish('original', 'complete');
    }
    const oldBytes = fullDb.one('SELECT SUM(length(CAST(json AS BLOB))) AS bytes FROM frames').bytes;
    const newBytes = deltaDb.one('SELECT SUM(length(CAST(json AS BLOB))+length(CAST(store_json AS BLOB))) AS bytes FROM frames').bytes;
    assert(newBytes < oldBytes / 5, `full ${oldBytes}, incremental ${newBytes}`);
    assert.deepEqual(PlaytestArchive.open(fullDb).frames('original', 63, 65), chunk(63, 65));
    assert.deepEqual(PlaytestArchive.open(deltaDb).frames('original', 63, 65), chunk(63, 65));
    const restored = PlaytestArchive.open(rollingDb);
    const retained = restored.replayStart;
    assert(retained > 0);
    assert.deepEqual(restored.clipCheckpoint(), recorded(retained));
    assert.deepEqual(restored.frames('original', retained, 96), chunk(retained, 96));
    const fork = restored.forkAndAppendFirst('repair', 'original', 95, { ...recorded(96), storage: { ...storage, slot: 2 } });
    assert.equal(fork.through, 96);
    assert.equal(restored.frames('repair', 96, 96)[0].storage.slot, 2);

    const { frameId } = combined.frameTarget('original', 80);
    const { feedbackId } = combined.addFeedback('original', 80, 'where the storage changed', frameId);
    await combined.extractClip(clipDb, 'original', 70, 80, {
      replayPrefix: true, feedbackTarget: { feedbackId, frameId, step: 80 }, referenceAssets: true,
    });
    const clip = PlaytestArchive.open(clipDb);
    await clip.validateRecording();
    assert.deepEqual(clip.assetEntries(), []);
    assert.deepEqual(clip.replayFrames('original', 63, 65), chunk(63, 65));
    assert.equal(clip.feedbackById('original', feedbackId).frameId, frameId);
    await assert.rejects(clip.validatePortable(), { code: 'missing_asset' });
    for (const { path } of combined.assetEntries()) await clip.addAsset(await combined.asset(path));
    await clip.validatePortable();
  } finally {
    for (const db of databases) db.close();
  }
});

test('an exported playhead refers to the retained frame on its selected timeline', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const archive = await createPortableFixture(db, 1);
    archive.append('original', [frame(1), frame(2)]);
    archive.finish('original', 'complete');
    archive.forkAndAppendFirst('fork', 'original', 1, frame(2, {...playing(2).store, count: 10}));
    const position = archive.frameTarget('fork', 2);
    const digest = await archive.timelineDigest('fork', 2);
    assert.equal(archive.exportedPlayhead(), undefined);
    archive.setExportedPlayhead(position);
    assert.deepEqual(PlaytestArchive.open(db).exportedPlayhead(), position);
    assert.equal(await archive.timelineDigest('fork', 2), digest);
    db.exec('UPDATE export_playhead SET timeline=? WHERE id=1', 'original');
    assert.equal(archive.exportedPlayhead(), undefined);
    db.exec('UPDATE export_playhead SET step=0 WHERE id=1');
    assert.throws(() => archive.exportedPlayhead(), {code: 'invalid_archive'});
    archive.clearExportedPlayhead();
    assert.equal(PlaytestArchive.open(db).exportedPlayhead(), undefined);
  } finally { sqlite.close(); }
});

test('clips use absolute steps beyond the full capture limit and bound the stored prefix separately', async () => {
  const first = MAX_PLAYTEST_STEPS - 1;
  const last = MAX_PLAYTEST_STEPS + 2;
  const clip = { timeline: 'original', first, last, owners: [{ path: 'original', first, last }] };
  for (const version of [3, PLAYTEST_SCHEMA_VERSION]) {
    const sqlite = new DatabaseSync(':memory:');
    try {
      const db = adapt(sqlite);
      assert.throws(() => PlaytestArchive.create(db, { ...header, clip: { ...clip, replayPrefix: true } }, version), /clip range/);
      const archive = await createPortableFixture(db, version, { clip });
      archive.append('original', [frame(first), frame(first + 1), frame(first + 2), frame(last)]);
      archive.finish('original', 'complete');
      const reopened = PlaytestArchive.open(db);
      await reopened.validatePortable();
      assert.equal(reopened.schemaVersion, version);
      assert.equal(reopened.clipCheckpoint().step, first);
      assert.equal(reopened.frameList('original').toStep, last);
      assert.equal(reopened.queryFrame('original', last, '/count').value, last);
      assert.deepEqual(reopened.replayFrames('original', first + 2, last), [frame(first + 2), frame(last)]);
    } finally { sqlite.close(); }
  }
});

test('enabling retention from a full recording preserves its encoding and protects frames on other timelines', async () => {
  for (const version of [1, 2]) {
    const sqlite = new DatabaseSync(':memory:');
    try {
      let fail = false;
      const db = adapt(sqlite, sql => {
        if (fail && sql.startsWith('INSERT INTO frames')) throw Error('simulated first-frame failure');
      });
      const archive = await createPortableFixture(db, version, {
        contract: { ...contract, checkpointTakeover: true, checkpointRetention: true },
      });
      const append = (timeline, first, last, window) =>
        archive.append(timeline, Array.from({ length: last - first + 1 }, (_, i) => frame(first + i)), window);
      const columns = db.all('PRAGMA table_info(frames)').map(column => column.name);
      append('original', 1, 64);
      append('original', 65, 100);
      const shared = archive.frameTarget('original', 60);
      const note = archive.addFeedback('original', 60, 'saved on original', shared.frameId);
      archive.finish('original', 'complete');

      fail = true;
      const start = () => archive.forkAndAppendFirst('fork', 'original', 70, frame(71), undefined, undefined, 64);
      assert.throws(start, /simulated first-frame failure/);
      assert.equal(archive.schemaVersion, version);
      assert.equal(db.one('PRAGMA user_version').user_version, version);
      assert.deepEqual(archive.paths().map(path => path.id), ['original']);
      fail = false;

      start();
      assert.equal(archive.schemaVersion, PLAYTEST_OPTIONAL_RETENTION_VERSION);
      assert.deepEqual(db.all('PRAGMA table_info(frames)').map(column => column.name), columns);
      append('fork', 72, 135, 64);
      append('fork', 136, 145, 64);
      assert.equal(archive.visibleStartFor('fork'), 82);
      assert.equal(archive.visibleStartFor('original'), 0);
      assert.equal(archive.frameTarget('original', 60).frameId, shared.frameId);
      assert.equal(archive.feedbackById('original', note.feedbackId).frameId, shared.frameId);
      assert.throws(() => archive.frameTarget('fork', 60), { code: 'frame_unavailable' });
      append('fork', 146, 155, 120);
      append('fork', 156, 175, 0);
      archive.finish('fork', 'complete', 0);

      const reopened = PlaytestArchive.open(db);
      await reopened.validatePortable();
      assert.equal(reopened.continuationWindow(), 0);
      assert.equal(reopened.visibleStartFor('fork'), 82);
      assert.equal(reopened.clipCheckpoint('fork').step, 82);
      assert.equal(reopened.frameTarget('fork', 175).frame.store.count, 175);
    } finally { sqlite.close(); }
  }
});

test('rolling capture bounds storage, rebases deltas atomically and preserves frames used by a branch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'godot-playtest-retention-'));
  const filename = join(dir, 'rolling.godotrecord');
  const sqlite = new DatabaseSync(filename);
  const output = new DatabaseSync(':memory:');
  try {
    let failPrune = false;
    const db = adapt(sqlite, sql => {
      if (failPrune && sql.startsWith("UPDATE paths SET cut=")) throw Error('simulated commit failure');
    });
    assert.throws(() => PlaytestArchive.create(db, { ...header, retentionSteps: 120 }, PLAYTEST_ROLLING_VERSION), /independently replayable/);
    const rolling = await createPortableFixture(db, PLAYTEST_ROLLING_VERSION, {
      contract: { ...contract, checkpointTakeover: true, checkpointRetention: true }, retentionSteps: 120,
    });
    const append = (first, last, keepRecent = true) => {
      for (let start = first; start <= last; start += 16)
        rolling.append('original', Array.from({ length: Math.min(16, last - start + 1) }, (_, i) => frame(start + i)), keepRecent);
    };
    append(1, 120);
    const discarded = rolling.frameTarget('original', 1).frameId;
    const kept = rolling.frameTarget('original', 2).frameId;
    rolling.setExportedPlayhead({ timeline: 'original', step: 1 });
    const expiredMarker = 'discarded-retention-marker';
    rolling.addObservation('original', 1, 'mark', { value: expiredMarker });
    rolling.addObservation('original', 2, 'mark', { value: 'kept' });
    assert((await readFile(filename)).includes(expiredMarker));
    assert.equal(db.one("SELECT store_kind FROM frames WHERE path='original' AND step=2").store_kind, 'delta');
    failPrune = true;
    assert.throws(() => append(121, 121), /simulated commit failure/);
    assert.equal(rolling.paths()[0].through, 120);
    assert.equal(rolling.replayStart, 0);
    assert.equal(rolling.frameTarget('original', undefined, discarded).step, 1);
    assert.equal(rolling.exportedPlayhead().frameId, discarded);

    failPrune = false;
    append(121, 121);
    append(121, 121); // Retrying a committed batch retains its frame identity.
    assert.equal(rolling.replayStart, 2);
    assert.equal(db.one("SELECT name FROM sqlite_schema WHERE name='export_playhead'"), undefined);
    assert.equal(rolling.frameTarget('original', undefined, kept).step, 2);
    assert.throws(() => rolling.frameTarget('original', undefined, discarded), { code: 'frame_unavailable' });
    assert.deepEqual(rolling.observations('original').map(note => note.step), [2]);
    assert(!(await readFile(filename)).includes(expiredMarker));
    assert.equal(db.one("SELECT store_kind FROM frames WHERE path='original' AND step=2").store_kind, 'full');

    append(122, 1000);
    const pages = db.one('PRAGMA page_count').page_count;
    append(1001, 4000);
    assert.equal(db.one('SELECT count(*) AS count FROM frames').count, 120);
    assert(db.one('PRAGMA page_count').page_count <= pages + 4, 'SQLite must reuse pages freed by pruning');

    const reopened = PlaytestArchive.open(db);
    await reopened.validatePortable();
    const first = 3881;
    assert.equal(reopened.frameList('original').fromStep, first);
    assert.deepEqual(reopened.clipCheckpoint(), frame(first));
    assert.deepEqual(reopened.frames('original', first, 4000), Array.from({ length: 120 }, (_, i) => frame(first + i)));
    const branch = 'protected';
    reopened.forkAndAppendFirst(branch, 'original', first + 2, frame(first + 3));
    reopened.setExportedPlayhead({ timeline: branch, step: first });
    append(4001, 4040);
    rolling.finish('original', 'complete', true);
    const updated = PlaytestArchive.open(db);
    assert.equal(updated.schemaVersion, PLAYTEST_BRANCH_RETENTION_VERSION);
    assert.equal(updated.visibleStart, 3921);
    assert.equal(updated.visibleStartFor(branch), first);
    assert.equal(updated.exportedPlayhead().step, first);
    assert.equal(updated.frameTarget(branch, first).ownerPath, 'original');
    assert.equal(updated.frameTarget(branch, first + 3).ownerPath, branch);
    assert.equal(db.one("SELECT count(*) AS count FROM frames WHERE path='original'").count, 123);
    await updated.validatePortable();
    await assert.rejects(updated.extractClip(adapt(output), branch, first, first + 3, { replayPrefix: true }), { code: 'prefix_unavailable' });
    await updated.extractClip(adapt(output), branch, first, first + 3);
    const clip = PlaytestArchive.open(adapt(output));
    assert.equal(clip.schemaVersion, PLAYTEST_SCHEMA_VERSION);
    assert.equal(clip.header.retentionSteps, undefined);
    assert.equal(clip.frameTarget('original', first).frameId, updated.frameTarget(branch, first).frameId);
    await clip.validatePortable();
  } finally { output.close(); sqlite.close(); await rm(dir, { recursive: true, force: true }); }
});

test('rolling sibling windows keep inherited frames and feedback until the last reference expires', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    let failUpgrade = false;
    const db = adapt(sqlite, sql => {
      if (failUpgrade && sql.startsWith('INSERT INTO path_retention')) throw Error('simulated upgrade failure');
    });
    const archive = await createPortableFixture(db, PLAYTEST_ROLLING_VERSION, {
      contract: { ...contract, checkpointTakeover: true, checkpointRetention: true }, retentionSteps: 64,
    });
    const append = (path, first, last) => archive.append(path, Array.from({ length: last - first + 1 }, (_, i) => frame(first + i)), true);
    append('original', 1, 64);
    archive.forkAndAppendFirst('active', 'original', 30, frame(31));
    append('active', 32, 64);
    archive.forkAndAppendFirst('child', 'active', 48, frame(49));
    const shared = archive.frameTarget('active', 48).frameId;
    const exclusive = archive.frameTarget('active', 50).frameId;
    const inherited = archive.frameTarget('active', 10).frameId;
    const feedback = archive.addFeedback('active', 10, 'child can still see this', inherited);

    failUpgrade = true;
    assert.throws(() => append('active', 65, 65), /simulated upgrade failure/);
    assert.equal(db.one('PRAGMA user_version').user_version, PLAYTEST_ROLLING_VERSION);
    assert.equal(db.one("SELECT name FROM sqlite_schema WHERE name='path_retention'"), undefined);
    assert.equal(archive.frameList('active').committedThrough, 64);
    failUpgrade = false;

    append('active', 65, 120);
    assert.equal(archive.schemaVersion, PLAYTEST_BRANCH_RETENTION_VERSION);
    assert.equal(archive.frameList('active').fromStep, 57);
    assert.equal(archive.frameList('original').fromStep, 0);
    assert.equal(archive.frameList('child').fromStep, 0);
    assert.equal(archive.clipCheckpoint('active').step, 57);
    assert.equal(archive.frameTarget('child', undefined, shared).step, 48);
    assert.throws(() => archive.frameTarget('active', undefined, shared), { code: 'frame_unavailable' });
    assert.throws(() => archive.feedbackById('active', feedback.feedbackId), { code: 'feedback_unavailable' });
    assert.equal(archive.feedbackById('child', feedback.feedbackId).frameId, inherited);
    assert.equal(db.one('SELECT step FROM frame_ids WHERE frame_id=?', exclusive), undefined);

    archive.forkAndAppendFirst('late', 'active', 60, frame(61));
    const inheritedSuffix = archive.frameTarget('active', 57).frameId;
    append('child', 50, 110);
    append('child', 111, 130);
    const reopened = PlaytestArchive.open(db);
    assert.equal(reopened.frameList('child').fromStep, 67);
    assert.equal(reopened.frameList('late').fromStep, 57);
    assert.equal(reopened.frameTarget('late', undefined, inheritedSuffix).step, 57);
    assert.equal(reopened.clipCheckpoint('late').step, 57);
    assert.equal(reopened.frameTarget('original', undefined, inherited).step, 10);
    assert.equal(db.one('SELECT step FROM frame_ids WHERE frame_id=?', shared), undefined);
    assert.equal(db.one("SELECT id FROM observations WHERE path='active' AND step=10"), undefined);
    await reopened.validatePortable();
  } finally { sqlite.close(); }
});

test('deleting a rolling leaf removes its unshared inherited frames and observations', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const archive = await createPortableFixture(db, undefined, {
      contract: { ...contract, checkpointTakeover: true, checkpointRetention: true },
    });
    archive.append('original', Array.from({ length: 64 }, (_, index) => frame(index + 1)));
    archive.addObservation('original', 5, 'mark', { label: 'shared history' });
    archive.forkAndAppendFirst('keep', 'original', 16, frame(17));
    archive.forkAndAppendFirst('remove', 'original', 32, frame(33));
    archive.finish('keep', 'complete');
    archive.finish('remove', 'complete');
    const removedFrame = archive.frameTarget('original', 32).frameId;
    archive.append('original', Array.from({ length: 36 }, (_, index) => frame(65 + index)), 64);
    archive.finish('original', 'complete');
    assert.equal(archive.schemaVersion, PLAYTEST_SCHEMA_VERSION);
    await archive.validatePortable();

    archive.deleteBranch(archive.planBranchDeletion('remove'));
    assert.equal(db.one('SELECT step FROM frame_ids WHERE frame_id=?', removedFrame), undefined);
    assert.equal(archive.frameTarget('keep', 16).step, 16);
    await PlaytestArchive.open(db).validatePortable();

    archive.deleteBranch(archive.planBranchDeletion('keep'));
    assert.equal(db.one("SELECT count(*) AS count FROM frames WHERE path='original'").count, 64);
    assert.equal(db.one('SELECT count(*) AS count FROM observations').count, 0);
    await PlaytestArchive.open(db).validatePortable();
  } finally { sqlite.close(); }
});

test('frame listing pages through visible owners without reading Store values', () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const archive = PlaytestArchive.create(db, header, 2);
    assert.deepEqual(archive.frameList('original').items, [{ step: 0, ownerPath: 'original', frameId: 'initial:fixture-run' }]);
    archive.append('original', Array.from({ length: 64 }, (_, index) => frame(index + 1)));
    archive.append('original', [frame(65), frame(66)]);
    const defaultPage = archive.frameList('original');
    assert.equal(defaultPage.items.length, 64);
    assert.equal(defaultPage.nextStep, 64);
    assert.equal(defaultPage.toStep, 66);
    archive.forkAndAppendFirst('branch', 'original', 4, frame(5));
    archive.forkAndAppendFirst('nested', 'branch', 3, frame(4));
    archive.append('nested', [frame(5)]);

    const first = archive.frameList('nested', { from: 2, limit: 2 });
    const lastId = archive.frameTarget('nested', 5).frameId;
    const second = archive.frameList('nested', { from: first.nextStep, to: first.toStep, toFrameId: lastId });
    assert.equal(first.nextStep, 4);
    assert.equal(second.nextStep, null);
    assert.deepEqual([...first.items, ...second.items], [2, 3, 4, 5].map(step => {
      const { ownerPath, frameId } = archive.frameTarget('nested', step);
      return { step, ownerPath, frameId };
    }));
    assert.deepEqual(second.items.map(row => row.ownerPath), ['nested', 'nested']);
    assert.throws(() => archive.frameList('nested', { toFrameId: archive.frameTarget('branch', 5).frameId }),
      { code: 'frame_unavailable' });
    assert.throws(() => archive.frameList('nested', { to: 4, toFrameId: lastId }), { code: 'frame_unavailable' });
    assert.throws(() => archive.frameList('nested', { limit: 129 }), /limit/);

    sqlite.exec("UPDATE frames SET store_json='broken' WHERE path='nested' AND step=5");
    assert.throws(() => archive.frameTarget('nested', 5), /nested:5/);
    assert.deepEqual(archive.frameList('nested', { from: 4 }).items, second.items);
    sqlite.exec("DELETE FROM frame_ids WHERE path='nested' AND step=5; DELETE FROM frames WHERE path='nested' AND step=5");
    assert.throws(() => archive.frameList('nested', { from: 4 }), { code: 'invalid_archive', message: /nested:5/ });
    sqlite.exec('DROP TABLE frame_ids');
    const legacy = PlaytestArchive.open(db);
    assert.deepEqual(legacy.frameList('original', { from: 1, to: 1 }).items, [{ ownerPath: 'original', step: 1 }]);
  } finally { sqlite.close(); }
});

test('an executable clip reanchors Store deltas and preserves absolute branch coordinates', async () => {
  const input = new DatabaseSync(':memory:');
  const output = new DatabaseSync(':memory:');
  const fromFirst = new DatabaseSync(':memory:');
  const recut = new DatabaseSync(':memory:');
  try {
    const source = await createPortableFixture(adapt(input), 2);
    source.append('original', Array.from({ length: 8 }, (_, index) => frame(index + 1)));
    source.forkAndAppendFirst('branch', 'original', 4, frame(5, { ...playing(5).store, branch: true }));
    source.append('branch', [frame(6, { ...playing(6).store, branch: true })]);
    source.addObservation('original', 1, 'feedback', { text: 'Before window' });
    source.addObservation('original', 2, 'feedback', { text: 'Inherited feedback' });
    source.addObservation('original', 5, 'feedback', { text: 'Off branch' });
    const branchId = source.frameTarget('branch', 5).frameId;
    const branchNote = source.addFeedback('branch', 5, 'Branch feedback', branchId, 'clip:branch');
    assert.equal(input.prepare("SELECT store_kind FROM frames WHERE path='original' AND step=2").get().store_kind, 'delta');
    const clip = await source.extractClip(adapt(output), 'branch', 2, 6);
    const opened = PlaytestArchive.open(adapt(output));
    await opened.validatePortable();
    assert.equal(opened.schemaVersion, PLAYTEST_SCHEMA_VERSION);
    assert.deepEqual(opened.header.clip, clip);
    assert.deepEqual(clip.owners, [{ path: 'original', first: 2, last: 4 }, { path: 'branch', first: 5, last: 6 }]);
    assert.equal(output.prepare('SELECT min(step) AS first FROM frames').get().first, 2);
    assert.equal(output.prepare('SELECT store_kind FROM frames WHERE step=2').get().store_kind, 'full');
    assert.deepEqual(opened.frames('original', 2, 6), source.frames('branch', 2, 6));
    assert.deepEqual(opened.clipCheckpoint(), source.frames('branch', 2, 2)[0]);
    assert.equal(opened.frameEvidence('original', 5).sourceOwnerPath, 'branch');
    assert.equal(opened.frameEvidence('original', undefined, branchId).step, 5);
    assert.deepEqual(opened.frameList('original', { fromFrameId: branchId, limit: 1 }).items,
      [{ step: 5, frameId: branchId, ownerPath: 'original', sourceOwnerPath: 'branch' }]);
    assert.deepEqual(opened.feedbackAt('original', 5, null).items, [{ ...branchNote, ownerPath: 'original' }]);
    assert.throws(() => opened.frameEvidence('original', undefined, source.frameEvidence('branch', 1).frameId),
      { code: 'frame_unavailable' });
    assert.equal(opened.feedbackAt('original', 2, null).items[0].text, 'Inherited feedback');
    const clipEdit = opened.updateFeedback('original', 5, 'Edited copy', branchNote.feedbackId, branchId);
    assert.deepEqual(clipEdit, { ...branchNote, ownerPath: 'original', text: 'Edited copy' });
    assert.deepEqual(source.feedbackAt('branch', 5, null).items, [branchNote]);
    assert.deepEqual((await opened.excerpt({ path: 'original', feedback: clipEdit, before: 0, after: 0 })).feedback, clipEdit);
    assert.throws(() => opened.queryFrame('original', 0, ''), /committed prefix/);
    assert.throws(() => opened.fork('another', 'original', 5), { code: 'clip_read_only' });
    await assert.rejects(opened.extractClip(adapt(recut), 'original', 4, 6, { replayPrefix: true }), { code: 'prefix_unavailable' });
    await source.extractClip(adapt(fromFirst), 'branch', 1, 6);
    await PlaytestArchive.open(adapt(fromFirst)).extractClip(adapt(recut), 'original', 4, 6, { replayPrefix: true });
    assert.deepEqual(PlaytestArchive.open(adapt(recut)).replayFrames('original', 1, 6), source.frames('branch', 1, 6));
    output.exec("UPDATE paths SET through=7 WHERE id='original'");
    assert.throws(() => PlaytestArchive.open(adapt(output)), /declared range/);
  } finally { input.close(); output.close(); fromFirst.close(); recut.close(); }
});

test('a shared clip validates its selected feedback and carries it across a recut that includes it', async () => {
  const input = new DatabaseSync(':memory:');
  const output = new DatabaseSync(':memory:');
  const included = new DatabaseSync(':memory:');
  const excluded = new DatabaseSync(':memory:');
  const capture = new DatabaseSync(':memory:');
  try {
    const source = await createPortableFixture(adapt(input), 2);
    source.append('original', Array.from({ length: 5 }, (_, index) => frame(index + 1)));
    const { frameId } = source.frameTarget('original', 4);
    const feedbackTarget = { step: 4, frameId, feedbackId: 'share:clip' };
    source.addFeedback('original', 4, 'Feedback to share', frameId, feedbackTarget.feedbackId);
    source.addFeedback('original', 4, 'Newer feedback', frameId, 'share:newer');
    await source.extractClip(adapt(output), 'original', 2, 5, { feedbackTarget });
    const shared = PlaytestArchive.open(adapt(output));
    assert.deepEqual(shared.header.clip.feedbackTarget, feedbackTarget);
    assert.equal(shared.feedbackById('original', feedbackTarget.feedbackId, feedbackTarget).text, 'Feedback to share');

    await shared.extractClip(adapt(included), 'original', 3, 4);
    assert.deepEqual(PlaytestArchive.open(adapt(included)).header.clip.feedbackTarget, feedbackTarget);
    await shared.extractClip(adapt(excluded), 'original', 2, 3);
    assert.equal(PlaytestArchive.open(adapt(excluded)).header.clip.feedbackTarget, undefined);

    await shared.extractClip(adapt(capture), 'original', 3, 4, { feedbackTarget: null });
    const openedCapture = PlaytestArchive.open(adapt(capture));
    assert.equal(openedCapture.header.clip.feedbackTarget, undefined);
    assert.equal(openedCapture.feedbackById('original', feedbackTarget.feedbackId, feedbackTarget).text, 'Feedback to share');

    output.exec("UPDATE header SET json=json_set(json,'$.clip.feedbackTarget.step',6)");
    assert.throws(() => PlaytestArchive.open(adapt(output)), { code: 'invalid_identity', message: /archive header/ });
    output.exec("UPDATE header SET json=json_set(json,'$.clip.feedbackTarget.step',4,'$.clip.feedbackTarget.feedbackId','share:missing')");
    assert.throws(() => PlaytestArchive.open(adapt(output)), { code: 'invalid_archive', message: /分享定位/ });
  } finally { input.close(); output.close(); included.close(); excluded.close(); capture.close(); }
});

test('a live clip freezes its committed frame and observation bounds while the source grows', async () => {
  const input = new DatabaseSync(':memory:');
  const output = new DatabaseSync(':memory:');
  try {
    const source = await createPortableFixture(adapt(input), 2);
    source.append('original', [frame(1), frame(2), frame(3)]);
    source.addObservation('original', 2, 'feedback', { text: 'Already committed' });
    const lastObservationId = source.observationHead();
    let appended = false;
    await source.extractClip(adapt(output), 'original', 2, 3, { lastObservationId, yieldPage() {
      if (appended) return;
      appended = true;
      source.append('original', [frame(4)]);
      source.addObservation('original', 2, 'feedback', { text: 'Written after the snapshot' });
    } });
    const shared = PlaytestArchive.open(adapt(output));
    assert.equal(source.paths()[0].through, 4);
    assert.equal(shared.paths()[0].through, 3);
    assert.equal(shared.frameTarget('original', 3).frameId, source.frameTarget('original', 3).frameId);
    assert.deepEqual(shared.feedbackAt('original', 2, null).items.map(note => note.text), ['Already committed']);
  } finally { input.close(); output.close(); }
});

test('a clip may retain and verify the input prefix without exposing it as the selected range', async () => {
  const input = new DatabaseSync(':memory:');
  const output = new DatabaseSync(':memory:');
  const recut = new DatabaseSync(':memory:');
  try {
    const source = await createPortableFixture(adapt(input), 1);
    source.append('original', Array.from({ length: 6 }, (_, index) => frame(index + 1)));
    source.addObservation('original', 2, 'feedback', { text: 'Outside selected range' });
    source.addObservation('original', 4, 'feedback', { text: 'Inside selected range' });
    input.exec("UPDATE frames SET json=json_remove(json,'$.checkpoint') WHERE step=4");
    await assert.rejects(source.extractClip(adapt(output), 'original', 4, 6), { code: 'checkpoint_unavailable' });
    await source.extractClip(adapt(output), 'original', 4, 6, { replayPrefix: true });
    const archive = PlaytestArchive.open(adapt(output));
    await archive.validatePortable();
    assert.equal(archive.header.clip.replayPrefix, true);
    assert.equal(archive.replayStart, 0);
    assert.equal(archive.clipCheckpoint(), undefined);
    assert.throws(() => archive.frames('original', 1, 3), /committed prefix/);
    assert.deepEqual(archive.frames('original', 4, 6), source.frames('original', 4, 6));
    assert.deepEqual(archive.frameList('original').items.map(row => row.step), [4, 5, 6]);
    assert.deepEqual(archive.replayFrames('original', 1, 6), source.frames('original', 1, 6));
    assert.deepEqual(archive.observations('original').map(entry => entry.step), [4]);
    const digest = await archive.timelineDigest('original', 6);
    output.exec("UPDATE frames SET json=json_set(json,'$.native.x',99) WHERE step=1");
    assert.notEqual(await archive.timelineDigest('original', 6), digest);

    await archive.extractClip(adapt(recut), 'original', 5, 6, { replayPrefix: true });
    const smaller = PlaytestArchive.open(adapt(recut));
    assert.throws(() => smaller.queryFrame('original', 4, ''), /committed prefix/);
    assert.deepEqual(smaller.replayFrames('original', 1, 6), archive.replayFrames('original', 1, 6));
  } finally { input.close(); output.close(); recut.close(); }
});

function writeExperimentalFrames(sqlite) {
  sqlite.exec(`
    DROP TABLE frame_ids;
    UPDATE observations SET json=json_remove(json,'$.frameId') WHERE kind='feedback';
    ALTER TABLE frames RENAME TO v1_frames;
    CREATE TABLE frames (path TEXT NOT NULL REFERENCES paths(id), step INTEGER NOT NULL, json TEXT NOT NULL,
      store_kind TEXT NOT NULL, store_json TEXT NOT NULL, PRIMARY KEY(path, step));
    CREATE INDEX frames_full_store ON frames(path, step) WHERE store_kind='full';
  `);
  const insert = sqlite.prepare('INSERT INTO frames VALUES (?,?,?,?,?)');
  let path, anchor, previous;
  for (const row of sqlite.prepare('SELECT path, step, json FROM v1_frames ORDER BY path, step').iterate()) {
    const { store, ...receipt } = JSON.parse(row.json);
    let kind = 'full', json = JSON.stringify(store);
    if (path === row.path && row.step - anchor < 32) {
      const keys = [...new Set([...Object.keys(previous), ...Object.keys(store)])].sort();
      const delta = JSON.stringify(keys.flatMap(key => !Object.hasOwn(store, key) ? [['delete', [key]]]
        : JSON.stringify(previous[key]) === JSON.stringify(store[key]) ? [] : [['set', [key], store[key]]]));
      if (Buffer.byteLength(delta) < Buffer.byteLength(json)) { kind = 'delta'; json = delta; }
    }
    if (kind === 'full') anchor = row.step;
    path = row.path;
    previous = store;
    insert.run(path, row.step, JSON.stringify(receipt), kind, json);
  }
  sqlite.exec('DROP TABLE v1_frames; PRAGMA user_version=2;');
}

for (const version of [1, 2]) test(`v${version} branch and batch writes roll back and can be retried after reopen`, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'godotrecord-first-'));
  const filename = join(directory, 'capture.godotrecord');
  try {
    let sqlite = new DatabaseSync(filename);
    try {
      const db = adapt(sqlite, (sql, [path, step]) => {
        if (path === 'failed' && sql.startsWith('INSERT INTO frames')) throw Error('Injected frame write failure');
        if (path === 'branch' && step === 5 && sql.startsWith('INSERT INTO frames')) throw Error('Injected batch write failure');
      });
      const archive = PlaytestArchive.create(db, header, version);
      assert.equal(archive.schemaVersion, version);
      archive.append('original', [frame(1), frame(2), frame(3)]);
      assert.throws(() => archive.forkAndAppendFirst('failed', 'original', 2, frame(3)), /Injected/);
      assert.equal(archive.paths().some(path => path.id === 'failed'), false);
      assert.deepEqual(archive.forkAndAppendFirst('branch', 'original', 2, frame(3)), { through: 3 });
      assert.throws(() => archive.append('branch', [frame(4), frame(5)]), /Injected/);
      assert.equal(archive.paths().find(path => path.id === 'branch').through, 3);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM frames WHERE path='branch'").get().count, 1);
    } finally { sqlite.close(); }

    sqlite = new DatabaseSync(filename);
    try {
      const reopened = PlaytestArchive.open(adapt(sqlite));
      assert.deepEqual(reopened.append('branch', [frame(3), frame(4)]), { through: 4 });
      assert.deepEqual(reopened.forkAndAppendFirst('branch', 'original', 2, frame(3)), { through: 4 });
      assert.deepEqual(reopened.append('branch', [frame(3)]), { through: 4 });
      reopened.finish('branch', 'complete');
      assert.throws(() => reopened.append('branch', [frame(4), frame(5)]), /closed/);
      assert.throws(() => reopened.append('branch', [frame(4, { count: 99 })]), /conflicts/);
      assert.throws(() => reopened.forkAndAppendFirst('branch', 'original', 2, frame(3, { count: 99 })), /conflicts/);
      assert.throws(() => reopened.forkAndAppendFirst('branch', 'original', 1, frame(2)), /conflicts/);
      reopened.fork('legacy-empty', 'original', 2);
      assert.throws(() => reopened.forkAndAppendFirst('legacy-empty', 'original', 2, frame(3)), /conflicts/);
      assert.deepEqual(reopened.frames('branch', 1, 4), [1, 2, 3, 4].map(step => frame(step)));
    } finally { sqlite.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('existing v2 full frames and branch-local deltas decode to the same frames and digest as v1', async () => {
  const first = new DatabaseSync(':memory:');
  const second = new DatabaseSync(':memory:');
  try {
    const v1 = PlaytestArchive.create(adapt(first), header, 1);
    assert.equal(v1.schemaVersion, 1);
    const experimental = PlaytestArchive.create(adapt(second), header, 1);
    const source = Array.from({ length: 64 }, (_, index) => frame(index + 1));
    source[33].store = JSON.parse('{"count":34,"tag":"' + '静'.repeat(100) + '","__proto__":{"safe":true},"list":[false]}');
    source[34].store = { ...source[34].store, tag: null };
    for (const archive of [v1, experimental]) {
      archive.append('original', source.slice(0, 32));
      archive.append('original', source.slice(30));
      archive.forkAndAppendFirst('parent', 'original', 35, frame(36, { ...playing(36).store, branch: 'parent' }));
      archive.forkAndAppendFirst('child', 'parent', 33, frame(34, { ...playing(34).store, branch: 'child' }));
      archive.append('child', [frame(35, { ...playing(35).store, branch: 'child' })]);
      archive.addObservation('child', 34, 'feedback', { text: 'nested' });
    }
    writeExperimentalFrames(second);
    assert.deepEqual(second.prepare("SELECT step FROM frames WHERE path='original' AND store_kind='full' ORDER BY step")
      .all().map(row => row.step), [1, 33, 35]);
    assert.deepEqual(second.prepare("SELECT store_kind FROM frames WHERE path='child' ORDER BY step")
      .all().map(row => row.store_kind), ['full', 'delta']);
    const reopened = PlaytestArchive.open(adapt(second));
    assert.equal(reopened.schemaVersion, 2);
    assert.deepEqual(reopened.frames('original', 28, 41), source.slice(27, 41));
    assert.deepEqual(reopened.frames('child', 32, 35), v1.frames('child', 32, 35));
    const { updatedAt: v2UpdatedAt, ...clip } = await reopened.rangeExcerpt('child', 32, 35);
    const { updatedAt: v1UpdatedAt, ...legacyClip } = await v1.rangeExcerpt('child', 32, 35);
    assert.equal(v2UpdatedAt, reopened.updatedAt);
    assert.equal(v1UpdatedAt, v1.updatedAt);
    assert.deepEqual(clip, legacyClip);
    assert.deepEqual(clip.range, { first: 32, last: 35, anchor: 32, tickRate: 60 });
    assert.deepEqual(clip.frames.map(entry => [entry.step, entry.ownerPath]), [[32, 'original'], [33, 'original'], [34, 'child'], [35, 'child']]);
    assert.deepEqual(clip.frames[3].store, reopened.frames('child', 35, 35)[0].store);
    assert.equal(clip.feedback, undefined);
    assert.equal(clip.baseline, undefined);
    assert.equal(clip.originalRunId, header.recordingRun.runId);
    await assert.rejects(reopened.rangeExcerpt('child', 32, 36), /committed prefix/);
    await assert.rejects(reopened.rangeExcerpt('child', 35, 34), /excerpt range/);
    assert.equal(reopened.frameEvidence('child', 34).frameId, undefined);
    const { frameId: _modernId, ...feedback } = v1.feedbackAt('child', 34, null).items[0];
    assert.deepEqual(reopened.feedbackAt('child', 34, null), { items: [feedback], next: null });
    const at = { timeline: 'child', step: 34 };
    const from = { timeline: 'original', step: 34 };
    const tasks = [
      { op: 'query', at, field: '/list/0' },
      { op: 'diff', from, to: at, field: '/branch' },
      { op: 'query', at, field: '/missing' },
    ];
    assert.deepEqual(reopened.storePlan(tasks), v1.storePlan(tasks));
    assert.deepEqual(reopened.storePlan(tasks).results, [
      { op: 'query', ok: true, ...at, field: '/list/0', found: true, value: null },
      { op: 'diff', ok: true, from, to: at, field: '/branch', changes: [{ path: '/branch', kind: 'added', after: 'child' }] },
      { op: 'query', ok: true, ...at, field: '/missing', found: false },
    ]);
    assert.equal(await reopened.timelineDigest('original', 64), await v1.timelineDigest('original', 64));
    assert.equal(await reopened.timelineDigest('child', 35), await v1.timelineDigest('child', 35));
    for (const archive of [reopened, v1]) {
      archive.append('original', [source[63], frame(65)]);
      archive.forkAndAppendFirst('new', 'original', 35, frame(36));
      archive.finish('new', 'complete');
    }
    assert.equal(second.prepare("SELECT store_kind FROM frames WHERE path='original' AND step=65").get().store_kind, 'full');
    assert.equal(reopened.frameEvidence('child', 34).frameId, undefined);
    assert.equal(typeof reopened.frameEvidence('original', 65).frameId, 'string');
    assert.equal(await reopened.timelineDigest('original', 65), await v1.timelineDigest('original', 65));
    assert.equal(await reopened.timelineDigest('new', 36), await v1.timelineDigest('new', 36));
  } finally { first.close(); second.close(); }
});

test('v2 writer chooses bounded deltas and preserves object paths, array values, and frame ownership', () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const archive = PlaytestArchive.create(adapt(sqlite), header, 2);
    const first = JSON.parse('{"map":{"__proto__":null,"a/b~c":3},"list":[1,null]}');
    first.text = '静'.repeat(200);
    const next = { ...first, map: JSON.parse('{"__proto__":{"ok":true},"新":null}'), list: [null, 2] };
    const frames = Array.from({ length: 9 }, (_, index) => frame(index + 1, index ? next : first));
    archive.append('original', frames.slice(0, 4));
    archive.append('original', frames.slice(3));
    assert.deepEqual(archive.frames('original', 1, 9), frames);
    const rows = sqlite.prepare("SELECT step,store_kind,store_json FROM frames WHERE path='original' ORDER BY step").all();
    assert.deepEqual(rows.filter(row => row.store_kind === 'full').map(row => row.step), [1, 9]);
    assert.deepEqual(JSON.parse(rows[1].store_json), [
      ['set', ['list'], [null, 2]],
      ['set', ['map', '__proto__'], { ok: true }],
      ['delete', ['map', 'a/b~c']],
      ['set', ['map', '新'], null],
    ]);
    assert.equal(rows[2].store_json, '[]');
    assert.equal({}.ok, undefined);
    const many = Object.fromEntries(Array.from({ length: 129 }, (_, index) => ['k' + index, index]));
    archive.append('original', [frame(10, { ...next, ...many }), frame(11, { n: 1 }), frame(12, { n: 2 })]);
    assert.deepEqual(sqlite.prepare("SELECT step FROM frames WHERE store_kind='full' ORDER BY step").all().map(row => row.step), [1, 9, 10, 11, 12]);
    archive.forkAndAppendFirst('branch', 'original', 3, frame(4, next));
    assert.equal(sqlite.prepare("SELECT store_kind FROM frames WHERE path='branch' AND step=4").get().store_kind, 'full');
    sqlite.exec("UPDATE frames SET json=json_remove(json,'$.checkpoint') WHERE path='original' AND step=8");
    assert.equal(archive.frames('original', 8, 8)[0].checkpoint, undefined);
  } finally { sqlite.close(); }
});

test('v2 validates decoded frames and detects corruption before a later full anchor during portable audit', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const archive = await createPortableFixture(db, 1);
    archive.append('original', Array.from({ length: 34 }, (_, index) => frame(index + 1)));
    writeExperimentalFrames(sqlite);
    const reopened = PlaytestArchive.open(db);
    await reopened.validatePortable();
    db.exec('UPDATE frames SET store_json=? WHERE path=? AND step=?', '[["set",["missing","child"],null]]', 'original', 2);
    assert.deepEqual(reopened.frames('original', 33, 34), [frame(33), frame(34)]);
    assert.throws(() => reopened.frames('original', 2, 2), /original:2/);
    await assert.rejects(reopened.validatePortable(), /original:2/);
    sqlite.exec('PRAGMA user_version=1');
    assert.throws(() => PlaytestArchive.open(db), /archive table frames/);
  } finally { sqlite.close(); }
});

test('v2 windows own their Store values and validate every row from the anchor', () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const archive = PlaytestArchive.create(db, header, 2);
    const store = { ...playing(0).store, text: '静'.repeat(6000) };
    const source = Array.from({ length: 9 }, (_, index) => frame(index + 1, store));
    archive.append('original', source);
    const [second, third] = archive.frames('original', 2, 3);
    second.store.list[1].key = 'edited';
    assert.equal(third.store.list[1].key, 'value');
    assert.equal(archive.frames('original', 2, 2)[0].store.list[1].key, 'value');

    const { json, store_json: delta } = db.one("SELECT json,store_json FROM frames WHERE path='original' AND step=3");
    const invalidReceipt = json.slice(0, -1) + ',"overflow":1e999}';
    db.exec("UPDATE frames SET json=? WHERE path='original' AND step=3", invalidReceipt);
    assert.throws(() => archive.frames('original', 4, 4), /original:3/);
    db.exec("UPDATE frames SET json=? WHERE path='original' AND step=3", json);

    let deep = null;
    for (let level = 0; level < 15; level++) deep = [deep];
    for (const invalid of [
      '[["set",["overflow"],1e999]]',
      JSON.stringify([['set', ['deep'], deep]]),
      JSON.stringify([['set', ['large'], 'a'.repeat(16_000)]]),
    ]) {
      db.exec("UPDATE frames SET store_json=? WHERE path='original' AND step=3", invalid);
      assert.throws(() => archive.frames('original', 4, 4), /original:3/);
      assert.deepEqual(archive.frames('original', 9, 9), [source[8]]);
    }
    db.exec("UPDATE frames SET store_json=? WHERE path='original' AND step=3", delta);
    const { store_json: full } = db.one("SELECT store_json FROM frames WHERE path='original' AND step=1");
    db.exec("UPDATE frames SET store_json=? WHERE path='original' AND step=1", ' '.repeat(33_000) + full);
    assert.throws(() => archive.frames('original', 4, 4), /original:1/);
    assert.deepEqual(archive.frames('original', 9, 9), [source[8]]);
  } finally { sqlite.close(); }
});

test('v1 frame reads validate the requested window and portable validation checks every path', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const archive = await createPortableFixture(db, 1);
    archive.append('original', [frame(1), frame(2), frame(3), frame(4), frame(5)]);
    archive.forkAndAppendFirst('independent', 'original', 1, frame(2, { count: 20 }));
    archive.append('independent', [frame(3, { count: 30 }), frame(4, { count: 40 })]);
    archive.forkAndAppendFirst('inherits-error', 'original', 3, frame(4));
    archive.forkAndAppendFirst('missing-own-frame', 'independent', 2, frame(3));
    archive.append('missing-own-frame', [frame(4)]);
    archive.addObservation('original', 1, 'feedback', { text: 'readable even without WASM' });
    db.exec("UPDATE frames SET json='{}' WHERE path='original' AND step=2");
    db.exec("DELETE FROM frames WHERE path='missing-own-frame' AND step=3");
    const opened = PlaytestArchive.open(db);
    assert.equal(opened.frameEvidence('independent', 1).observations[0].data.text, 'readable even without WASM');
    assert.equal(opened.frameEvidence('independent', 2).ownerPath, 'independent');
    assert.equal(opened.queryFrame('independent', 4, '/count').value, 40);
    assert.deepEqual(opened.diffFrames({ timeline: 'original', step: 0 }, { timeline: 'independent', step: 2 }, '/count').changes,
      [{ path: '/count', kind: 'changed', before: 0, after: 20 }]);
    assert.equal(opened.frameEvidence('original', 3).frame.store.count, 3);
    assert.equal(opened.frameEvidence('inherits-error', 4).ownerPath, 'inherits-error');
    assert.throws(() => opened.queryFrame('inherits-error', 2, ''), /original:2/);
    const plan = opened.storePlan([
      { op: 'query', at: { timeline: 'inherits-error', step: 2 }, field: '/count' },
      { op: 'query', at: { timeline: 'original', step: 0 }, field: '/bad~2' },
      { op: 'query', at: { timeline: 'independent', step: 2 }, field: '/count' },
      { op: 'query', at: { timeline: 'original', step: '3' } },
    ]).results;
    assert.equal(plan[0].error.code, 'read_failed');
    assert.match(plan[0].error.message, /original:2/);
    assert.equal(plan[1].error.code, 'invalid_task');
    assert.equal(plan[2].value, 20);
    assert.equal(plan[3].error.code, 'invalid_task');
    assert.throws(() => opened.storePlan([]), /1–32/);
    assert.throws(() => opened.storePlan(Array(33)), /1–32/);
    assert.throws(() => opened.frames('inherits-error', 1, 4), /original:2/);
    assert.throws(() => opened.frameEvidence('missing-own-frame', 3), /missing-own-frame:3/);
    assert.throws(() => opened.forkAndAppendFirst('unsafe', 'original', 2, frame(3)), /original:2/);
    await opened.validateExecution();
    await assert.rejects(opened.validatePortable(), /missing-own-frame:3/);
    db.exec("DELETE FROM assets WHERE path='engine.wasm'");
    await assert.rejects(opened.validateExecution(), { code: 'missing_asset' });
    assert.equal(opened.frames('independent', 4, 4)[0].store.count, 40);
  } finally { sqlite.close(); }
});

test('v1 frame evidence inherits and paginates observations and branch capture provenance is atomic', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite, (sql, [timeline, , kind]) => {
      if (timeline === 'failed-branch' && sql.startsWith('INSERT INTO observations') && kind === 'branch-origin')
        throw Error('Injected origin write failure');
    });
    const archive = PlaytestArchive.create(db, header);
    archive.append('original', [frame(1), frame(2), frame(3)]);
    const origin = { run: { ...header.recordingRun, runId: 'branch-run' }, captureId: 2 };
    assert.throws(() => archive.forkAndAppendFirst('failed-branch', 'original', 2, frame(3), origin), /Injected/);
    assert.equal(archive.paths().some(path => path.id === 'failed-branch'), false);
    archive.forkAndAppendFirst('branch', 'original', 2, frame(3), origin);
    archive.forkAndAppendFirst('branch', 'original', 2, frame(3), origin);
    assert.throws(() => archive.forkAndAppendFirst('branch', 'original', 2, frame(3), { ...origin, captureId: 3 }), /conflicts/);
    assert.deepEqual(archive.frameEvidence('branch', 3).observations.map(({ kind, data }) => ({ kind, data })),
      [{ kind: 'branch-origin', data: origin }]);
    archive.addObservation('original', 0, 'feedback', { text: 'initial' });
    const baseline = archive.frameEvidence('branch', 0);
    assert.equal(baseline.ownerPath, 'original');
    assert.equal(baseline.observations[0].data.text, 'initial');
    for (let i = 1; i <= 65; i++) archive.addObservation('original', 2, 'feedback', { text: String(i) });
    archive.addObservation('original', 3, 'feedback', { text: 'outside branch' });
    archive.addObservation('branch', 2, 'feedback', { text: 'branch overlay' });
    assert.deepEqual(archive.observations('branch').map(item => [item.step, item.kind]), [[3, 'branch-origin'], [2, 'feedback']]);
    const evidence = archive.frameEvidence('branch', 2);
    assert.equal(evidence.ownerPath, 'original');
    assert.equal(evidence.observations.length, 64);
    assert.deepEqual(evidence.observations.slice(0, 2).map(item => [item.ownerPath, item.data.text]), [['branch', 'branch overlay'], ['original', '65']]);
    assert.deepEqual(archive.observationsAt('branch', 2, evidence.nextObservationId).items.map(item => item.data.text), ['2', '1']);
    assert.deepEqual(archive.observationsAt('branch', 3, null).items.map(item => item.kind), ['branch-origin']);
  } finally { sqlite.close(); }
});

test('browser continuation chooses and commits a timeline with its first frame and can recover either receipt', () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    let failFrame = false;
    const archive = PlaytestArchive.create(adapt(sqlite, (sql, [path, step]) => {
      if (failFrame && path === 'original' && step === 5 && sql.startsWith('INSERT INTO frames'))
        throw Error('Injected first continuation frame failure');
    }), header, 2);
    archive.append('original', [1, 2, 3, 4, 5, 6].map(step => frame(step)));
    archive.finish('original', 'complete');
    archive.forkAndAppendFirst('keeper', 'original', 3, frame(4));
    archive.finish('keeper', 'complete');
    archive.addObservation('original', 4, 'feedback', { text: 'retained' });
    archive.addObservation('original', 5, 'feedback', { text: 'obsolete' });
    const head = path => archive.paths().find(item => item.id === path);
    const original = head('original');
    const origin = { run: header.recordingRun, captureId: 2 };
    const newFrame = step => frame(step, { count: 200 });
    const sharedStart = archive.continuationExpectation('original', 2);
    const shared = () => archive.continueAndAppendFirst(sharedStart, 'shared-fallback', newFrame(3), origin);
    assert.deepEqual(shared(), { path: 'shared-fallback', through: 3 });
    assert.deepEqual(shared(), { path: 'shared-fallback', through: 3 });
    assert.deepEqual(head('original'), original);
    assert.equal(archive.observations('shared-fallback').length, 1);
    const keeper = archive.continuationExpectation('keeper', 2);
    assert.deepEqual(archive.continueAndAppendFirst(keeper, 'inherited-fallback', newFrame(3), origin),
      { path: 'inherited-fallback', through: 3 });
    assert.deepEqual(head('keeper'), keeper.head);

    const replacementStart = archive.continuationExpectation('original', 4);
    const replace = (source = origin) => archive.continueAndAppendFirst(replacementStart, 'replacement', newFrame(5), source);
    const frames = archive.frames('original', 1, 6);
    const notes = archive.observations('original');
    failFrame = true;
    assert.throws(() => replace(), /Injected first continuation frame failure/);
    assert.deepEqual(archive.frames('original', 1, 6), frames);
    assert.deepEqual(archive.observations('original'), notes);
    assert.deepEqual(head('original'), original);
    failFrame = false;
    assert.deepEqual(replace(), { path: 'original', through: 5 });
    assert.deepEqual(replace(), { path: 'original', through: 5 });
    assert.throws(() => replace({ ...origin, captureId: 3 }), /conflicts with committed data/);
    assert.throws(() => archive.continueAndAppendFirst(replacementStart, 'stale', newFrame(5), origin), { code: 'E_PLAYTEST_HEAD_CHANGED' });
    assert.equal(head('original').state, 'recording');
    assert.equal(head('replacement'), undefined);
    assert.deepEqual(archive.frames('original', 1, 5), [...frames.slice(0, 4), newFrame(5)]);
    assert.deepEqual(archive.observations('original').map(note => [note.kind, note.step]), [['feedback', 4], ['head-replace', 4]]);
    archive.append('original', [newFrame(6)]);
    archive.finish('original', 'complete');
    const newHead = archive.continuationExpectation('original', 6);
    assert.deepEqual(archive.continueAndAppendFirst(newHead, 'head-continuation', newFrame(7), origin),
      { path: 'original', through: 7 });
    assert.equal(archive.observations('original').at(-1).kind, 'head-append');
  } finally { sqlite.close(); }
});

test('a prepared replacement rejects changed head frames and protects feedback in the suffix it replaces', () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const archive = PlaytestArchive.create(db, header);
    archive.append('original', [1, 2, 3, 4].map(step => frame(step)));
    archive.finish('original', 'complete');
    const origin = { run: header.recordingRun, captureId: 1 };
    const stale = archive.continuationExpectation('original', 2);
    const first = archive.continuationExpectation('original', 3);
    assert.deepEqual(archive.continueAndAppendFirst(first, 'rerecord', frame(4), origin), { path: 'original', through: 4 });
    archive.finish('original', 'complete');
    assert.deepEqual(archive.paths()[0], stale.head);
    assert.notEqual(archive.frameTarget('original', 4).frameId, stale.headFrameId);
    assert.throws(() => archive.continueAndAppendFirst(stale, 'stale', frame(3), origin), { code: 'E_PLAYTEST_HEAD_CHANGED' });

    const head = archive.frameTarget('original', 4);
    const note = archive.addFeedback('original', 4, 'before preparation', head.frameId);
    const prepared = archive.continuationExpectation('original', 2);
    archive.updateFeedback('original', 4, 'after preparation', note.feedbackId, head.frameId);
    assert.throws(() => archive.continueAndAppendFirst(prepared, 'feedback-changed', frame(3), origin), { code: 'E_PLAYTEST_HEAD_CHANGED' });
    assert.equal(archive.feedbackById('original', note.feedbackId).text, 'after preparation');
    assert.equal(archive.frameTarget('original', 4).frameId, head.frameId);

    const ready = archive.continuationExpectation('original', 2);
    archive.createBranch('keeps-suffix', { timeline: 'original', step: 4 });
    const added = archive.addFeedback('original', 4, 'added while preparing to continue', head.frameId);
    assert.deepEqual(archive.continueAndAppendFirst(ready, 'preserve', frame(3), origin), { path: 'preserve', through: 3 });
    assert.equal(archive.frameTarget('original', 4).frameId, head.frameId);
    assert.equal(archive.feedbackById('original', note.feedbackId).text, 'after preparation');
    assert.equal(archive.feedbackById('original', added.feedbackId).text, 'added while preparing to continue');
  } finally { sqlite.close(); }
});

for (const mode of ['fork', 'replace']) test(`${mode} first-frame recovery binds the whole request across reopen without changing retention`, () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    let archive = PlaytestArchive.create(db, { ...header, contract: { ...contract, checkpointTakeover: true, checkpointRetention: true } }, 1);
    archive.append('original', [1, 2, 3].map(step => frame(step)));
    archive.finish('original', 'complete');
    archive.addFeedback('original', 3, 'old suffix feedback text');
    const expected = archive.continuationExpectation('original', 1);
    const origin = { run: header.recordingRun, captureId: 1 };
    const fork = { mode: 'fork', id: 'request', parent: 'original', cut: 1, frame: frame(2), origin, frameId: expected.source.frameId, window: 0 };
    const replace = { mode: 'replace', expected, fallback: 'request', frame: frame(2), origin, window: 0 };
    const send = request => request.mode === 'fork'
      ? archive.forkAndAppendFirst(request.id, request.parent, request.cut, request.frame, request.origin, request.frameId, request.window)
      : archive.continueAndAppendFirst(request.expected, request.fallback, request.frame, request.origin, request.window);
    const request = mode === 'fork' ? fork : replace;
    const destination = mode === 'fork' ? fork.id : 'original';
    assert.equal(send(request).through, 2);
    const id = archive.frameTarget(destination, 2).frameId;
    archive = PlaytestArchive.open(db);
    const updatedAt = archive.updatedAt;
    assert.equal(send(request).through, 2);
    for (const changed of [{ ...request, window: 64 }, mode === 'fork' ? replace : fork,
      { ...request, frame: frame(2, { count: 99 }) }]) {
      assert.throws(() => send(changed), { code: 'E_PLAYTEST_WRITE_CONFLICT' });
    }
    assert.equal(archive.updatedAt, updatedAt);
    assert.equal(archive.schemaVersion, 1);
    assert.equal(archive.frameTarget(destination, 2).frameId, id);
    assert.match(expected.suffixFeedbackDigest, /^[0-9a-f]{32}$/);
    assert(!JSON.stringify(expected).includes('old suffix feedback text'));
    const notes = sqlite.prepare('SELECT kind,json FROM observations WHERE path=? ORDER BY id').all(destination);
    assert.deepEqual(notes.map(note => note.kind), [mode === 'fork' ? 'branch-origin' : 'head-replace']);
    assert.equal(JSON.parse(notes[0].json).firstFrameId, id);
    if (mode === 'replace') assert.equal(db.one("SELECT id FROM observations WHERE json LIKE '%old suffix feedback text%'"), undefined);
  } finally { sqlite.close(); }
});

test('a strict replacement requires frame IDs without changing legacy positional forks', () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const archive = PlaytestArchive.create(db, header, 1);
    archive.append('original', [frame(1), frame(2)]);
    archive.finish('original', 'complete');
    sqlite.exec('DROP TABLE frame_ids');
    const legacy = PlaytestArchive.open(db);
    assert.throws(() => legacy.continuationExpectation('original', 1), { code: 'unsupported' });
    assert.equal(legacy.forkAndAppendFirst('legacy-position', 'original', 1, frame(2)).through, 2);
    assert.equal(legacy.schemaVersion, 1);
  } finally { sqlite.close(); }
});

test('finish confirms the actual terminal state and never prunes a replayed or conflicting finish', () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const archive = PlaytestArchive.create(adapt(sqlite), { ...header, contract: { ...contract, checkpointTakeover: true, checkpointRetention: true } });
    archive.append('original', Array.from({ length: 64 }, (_, i) => frame(i + 1)));
    archive.append('original', Array.from({ length: 64 }, (_, i) => frame(i + 65)));
    const receipt = { path: 'original', state: 'interrupted', through: 128 };
    assert.deepEqual(archive.finish('original', 'interrupted'), receipt);
    assert.deepEqual(archive.finish('original', 'interrupted', 64), receipt);
    assert.throws(() => archive.finish('original', 'complete', 64), { code: 'E_PLAYTEST_WRITE_CONFLICT' });
    assert.equal(archive.visibleStartFor('original'), 0);
    assert.equal(archive.frameTarget('original', 1).frame.step, 1);
  } finally { sqlite.close(); }
});

test('frame identities match shared history and reject references to an identical rerecorded step', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const archive = PlaytestArchive.create(adapt(sqlite), header, 2);
    archive.append('original', [1, 2, 3, 4, 5].map(step => frame(step)));
    archive.finish('original', 'complete');
    archive.forkAndAppendFirst('sibling', 'original', 3, frame(4));
    archive.finish('sibling', 'complete');
    archive.addObservation('sibling', 3, 'feedback', { text: 'Shared frame, separate feedback' });
    archive.addObservation('original', 4, 'feedback', { text: 'Replaced' });
    const before = archive.frameEvidence('original', 4);
    const digest = await archive.timelineDigest('original', 4);
    const siblingId = archive.frameEvidence('sibling', 4).frameId;
    const sharedId = archive.frameEvidence('original', 3).frameId;
    const rootId = archive.frameEvidence('original', 0).frameId;
    const oldFeedback = archive.feedbackAt('original', 4, null).items[0];
    assert.equal(oldFeedback.frameId, before.frameId);
    assert.equal(archive.feedbackAt('sibling', 3, null).items[0].frameId, sharedId);
    assert.equal(archive.frameEvidence('sibling', undefined, rootId).step, 0);
    assert.equal(archive.frameEvidence('sibling', undefined, sharedId).ownerPath, 'original');
    assert.notEqual(siblingId, before.frameId);
    assert.throws(() => archive.frameEvidence('original', undefined, siblingId), { code: 'frame_unavailable' });
    assert.throws(() => archive.frameEvidence('original', 4, sharedId), { code: 'frame_unavailable' });

    const staleStart = archive.continuationExpectation('original', 4, before.frameId);
    const replacementStart = archive.continuationExpectation('original', 3);
    archive.continueAndAppendFirst(replacementStart, 'unused-fallback', before.frame, { run: header.recordingRun, captureId: 1 });
    const reopened = PlaytestArchive.open(adapt(sqlite));
    const current = reopened.frameEvidence('original', 4);
    assert.deepEqual(current.frame, before.frame);
    assert.equal(await reopened.timelineDigest('original', 4), digest);
    assert.notEqual(current.frameId, before.frameId);
    assert.equal(reopened.frameEvidence('sibling', 4).frameId, siblingId);
    assert.throws(() => reopened.queryFrame('original', 4, '/count', before.frameId), { code: 'frame_unavailable' });
    assert.throws(() => reopened.frames('original', 1, 2, { step: 4, frameId: before.frameId }), { code: 'frame_unavailable' });
    assert.throws(() => reopened.forkAndAppendFirst('invalid', 'original', 4, frame(5), undefined, before.frameId),
      { code: 'frame_unavailable' });
    reopened.finish('original', 'complete');
    assert.throws(() => reopened.continueAndAppendFirst(staleStart, 'invalid', frame(5),
      { run: header.recordingRun, captureId: 2 }), { code: 'E_PLAYTEST_HEAD_CHANGED' });
    assert.deepEqual(reopened.paths().map(path => [path.id, path.through]), [['original', 4], ['sibling', 4]]);
    assert.deepEqual(reopened.frames('original', 4, 4, { step: 4, frameId: current.frameId }), [current.frame]);
    assert.throws(() => reopened.addObservation('original', 4, 'feedback', { text: 'Stale' }, before.frameId), { code: 'frame_unavailable' });
    await assert.rejects(reopened.excerpt({ path: 'original', feedback: oldFeedback, before: 0, after: 0 }), { code: 'frame_unavailable' });
    const plan = reopened.storePlan([
      { op: 'query', at: { timeline: 'original', step: 4 }, field: '/count' },
      { op: 'query', at: { timeline: 'original', step: 4, frameId: before.frameId }, field: '/count' },
      { op: 'query', at: { timeline: 'sibling', frameId: sharedId }, field: '/count' },
      { op: 'diff', from: { timeline: 'original', frameId: sharedId }, to: { timeline: 'original', frameId: current.frameId }, field: '/count' },
    ]).results;
    assert.equal(plan[0].value, 4);
    assert.equal(plan[1].error.code, 'frame_unavailable');
    assert.equal(plan[2].value, 3);
    assert.deepEqual(plan[3].changes, [{ path: '/count', kind: 'changed', before: 3, after: 4 }]);
  } finally { sqlite.close(); }
});

test('candidate evidence fits in both archives when the first changed Store value is large', () => {
  const sqlite = new DatabaseSync(':memory:');
  const saved = new DatabaseSync(':memory:');
  try {
    const archive = PlaytestArchive.create(adapt(sqlite), header);
    const candidateArchive = PlaytestArchive.create(adapt(saved), header);
    const original = frame(1, { text: 'a'.repeat(32_400) });
    const candidate = { ...frame(1, { text: 'b'.repeat(32_400) }), assertions: { reached: true } };
    archive.append('original', [original]);
    candidateArchive.append('original', [candidate]);

    const comparison = new PlaytestCandidateComparison('reached', 0, 'repair');
    comparison.compareInitial(header.initial, header.initial);
    comparison.expect([original]);
    comparison.receive(candidate);
    const report = comparison.report(1, 1);
    assert.equal(report.outcome, 'verified');
    assert.equal(report.firstDifference, 1);
    assert.deepEqual(report.firstDifferenceDetail, {
      path: '/store/text', beforeFound: true, afterFound: true, valuesOmitted: true,
    });
    archive.addObservation('original', 1, 'candidate-result', report);
    candidateArchive.addObservation('original', 0, 'saved-candidate', report);
    assert.deepEqual(candidateArchive.observations('original')[0].data, archive.observations('original')[0].data);
  } finally { sqlite.close(); saved.close(); }
});

test('branch checkout persists, repairs a missing reference and protects branch deletion', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const archive = await createPortableFixture(db, 1);
    archive.append('original', [frame(1), frame(2), frame(3)]);
    archive.finish('original', 'complete');
    archive.forkAndAppendFirst('alternate', 'original', 1, frame(2));
    archive.forkAndAppendFirst('sibling', 'original', 1, frame(2));
    archive.forkAndAppendFirst('descendant', 'sibling', 2, frame(3));
    const sibling = archive.frameTarget('sibling', 2);
    const active = archive.checkoutBranch('alternate');
    assert.equal(active.activeTimeline, 'alternate');
    assert.equal(PlaytestArchive.open(db).branchState().activeTimeline, 'alternate');
    assert.equal(archive.resolveTimeline(), 'alternate');
    assert.throws(() => archive.planBranchDeletion('alternate'), /inactive branch/);
    assert.deepEqual(archive.planBranchDeletion('sibling').children, [{ timeline: 'descendant', cut: 2 }]);

    const { json } = db.one("SELECT json FROM frames WHERE path='alternate' AND step=2");
    db.exec("UPDATE frames SET json='{}' WHERE path='alternate' AND step=2");
    assert.equal(archive.queryFrame(archive.resolveTimeline(), 1, '/count').value, 1);
    assert.throws(() => archive.frameTarget(archive.resolveTimeline(), 2), /Invalid playtest frame/);
    db.exec("UPDATE frames SET json=? WHERE path='alternate' AND step=2", json);

    db.exec("UPDATE archive_checkout SET timeline='missing'");
    assert.equal(archive.branchState().needsRepair, true);
    assert.throws(() => archive.resolveTimeline(), /Repair the active playtest branch/);
    assert.equal(archive.resolveTimeline('original'), 'original');
    assert.throws(() => archive.planBranchDeletion('alternate'), /inactive branch/);
    assert.equal(archive.checkoutBranch('original').needsRepair, false);

    const preview = archive.planBranchDeletion('alternate');
    archive.addFeedback('alternate', 2, 'One more observation');
    assert.throws(() => archive.deleteBranch(preview), /changed after planning/);
    assert.equal(archive.deleteBranch(archive.planBranchDeletion('alternate')).frames, 1);
    assert.equal(archive.branchState().branches.some(path => path.id === 'alternate'), false);
    assert.deepEqual(archive.frameTarget('sibling', 2), sibling);
    await archive.validatePortable();
  } finally { sqlite.close(); }
});

test('deleting a non-leaf moves the shared prefix once and keeps the surviving frames and commits addressable', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const archive = await createPortableFixture(db, PLAYTEST_SCHEMA_VERSION);
    archive.append('original', [frame(1), frame(2)]);
    archive.finish('original', 'complete');
    const heal = [{ kind: 'set', path: ['count'], value: 2 }];
    const second = { ...frame(2), storeCommits: [
      { reason: 'damage', timestamp: 100, state: { kind: 'full', json: '{"count":1}' } },
      { reason: 'heal', timestamp: 101, operations: heal },
    ] };
    const origin = { run: archive.header.recordingRun, captureId: 1 };
    archive.forkAndAppendFirst('removed', 'original', 1, second, origin);
    archive.append('removed', [frame(3), frame(4)]);
    archive.finish('removed', 'complete');
    const feedback = archive.addFeedback('removed', 2, 'Shared feedback');
    archive.forkAndAppendFirst('shorter', 'removed', 2, frame(3));
    archive.forkAndAppendFirst('longer', 'removed', 3, frame(4));
    archive.finish('shorter', 'complete');
    archive.finish('longer', 'complete');
    archive.checkoutBranch('longer');

    const target = archive.frameTarget('removed', 2);
    const history = archive.frameStoreHistory('shorter', 2);
    assert.deepEqual(history.commits.map(item => [item.reason, item.store.count]), [['damage', 1], ['heal', 2]]);
    assert.equal(archive.frameStoreHistory('original', 1).available, false);
    const plan = archive.planBranchDeletion('removed');
    assert.equal(plan.frames, 1);
    archive.deleteBranch(plan);
    const reopened = PlaytestArchive.open(db);
    assert.deepEqual(reopened.frameStoreHistory('shorter', undefined, target.frameId), history);
    const exported = reopened.storeHistoryDump('shorter', 1, 2);
    assert.equal(exported.coveredFrom, 2);
    assert.deepEqual(exported.dump.frames.map(entry => [entry.reason, entry.state.count]),
      [['checkpoint', 1], ['damage', 1], ['heal', 2]]);
    assert.deepEqual(exported.dump.frames.at(-1).operations, heal);
    assert.deepEqual(JSON.parse(reopened.checkpointStoreHistory('shorter', 2)).frames.at(-1).operations, heal);
    assert.equal(reopened.frameTarget('longer', 2).frameId, target.frameId);
    assert.equal(reopened.feedbackById('shorter', feedback.feedbackId).text, 'Shared feedback');
    assert.deepEqual(reopened.paths().map(path => [path.id, path.parent, path.cut]), [
      ['longer', 'original', 1], ['original', null, 0], ['shorter', 'longer', 2],
    ]);
    const reuseName = () => reopened.forkAndAppendFirst('removed', 'original', 2, frame(3), { ...origin, captureId: 2 });
    assert.deepEqual(reuseName(), { through: 3 });
    assert.deepEqual(reuseName(), { through: 3 });
    reopened.finish('removed', 'complete');
    await reopened.validatePortable();

    assert.throws(() => reopened.planBranchTruncation('longer', 1), /branches at step 2/);
    const truncation = reopened.planBranchTruncation('longer', 3);
    const removedFrame = reopened.frameTarget('longer', 4);
    assert.equal(reopened.truncateBranch(truncation).removed, 1);
    assert.throws(() => reopened.frameTarget('longer', undefined, removedFrame.frameId));
    assert.equal(reopened.frameTarget('shorter', 2).frameId, target.frameId);
    await reopened.validatePortable();
  } finally { sqlite.close(); }
});

test('reparenting rolling branches retains each independent window and its Store anchor', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    const db = adapt(sqlite);
    const archive = await createPortableFixture(db, PLAYTEST_SCHEMA_VERSION, {
      contract: { ...contract, checkpointTakeover: true, checkpointRetention: true }, retentionSteps: 64,
    });
    const append = (path, first, last, window = 0) => archive.append(path,
      Array.from({ length: last - first + 1 }, (_, index) => frame(first + index)), window);
    append('original', 1, 64);
    archive.forkAndAppendFirst('middle', 'original', 30, frame(31));
    append('middle', 32, 80);
    archive.forkAndAppendFirst('short', 'middle', 48, frame(49));
    archive.forkAndAppendFirst('long', 'middle', 70, frame(71));
    append('middle', 81, 120, 64);
    append('short', 50, 112, 64);
    append('long', 72, 132, 64);
    for (const path of ['original', 'middle', 'short', 'long']) archive.finish(path, 'complete');
    const original = archive.frameTarget('long', 69);
    const unshared = archive.frameTarget('middle', 60);
    await archive.validatePortable();
    archive.deleteBranch(archive.planBranchDeletion('middle'));
    const reopened = PlaytestArchive.open(db);
    assert.equal(reopened.clipCheckpoint('long').step, 69);
    assert.equal(reopened.clipCheckpoint('short').step, 49);
    assert.equal(reopened.frameTarget('long', 69).frameId, original.frameId);
    assert.equal(db.one('SELECT path FROM frame_ids WHERE frame_id=?', unshared.frameId), undefined);
    await reopened.validatePortable();
  } finally { sqlite.close(); }
});
