import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bundlePlaytestReplay } from '../../../scripts/playtest-archive.mjs';
import { publishPlaytestCopy } from '../../../scripts/playtest-record-output.mjs';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { PlaytestArchive, playtestDigest, PLAYTEST_ASSET_BYTES } from '../dist/playtest/archive.js';
import { decodePlaytestStore, encodePlaytestStore } from '../dist/playtest/archive-store-codec.js';
import { ControlledPlaytestStore, readPlaytestStoreCommits } from '../dist/playtest/game.js';
import { createPortableFixture, frame, header } from './fixtures/portable-record.mjs';

test('raw and deflate assets check size, codec, content hash and decoded budget', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const archive = PlaytestArchive.create(adaptPlaytestDatabase(db), header);
  for (const [path, encoding, data] of [['tiny', 'raw', Buffer.from('a')], ['noise', 'raw', randomBytes(4096)],
    ['game.wasm', 'zlib', Buffer.alloc(65536, 13)]]) {
    const bytes = new Uint8Array(data);
    const sha256 = await playtestDigest(bytes);
    const save = archive.addAsset({ path, bytes, sha256 });
    bytes.fill(0);
    await save;
    const entry = archive.assetEntries().find(row => row.path === path);
    assert.equal(entry.encoding, encoding);
    assert.equal(entry.byteLength, data.length);
    assert.equal(entry.storedBytes < entry.byteLength, encoding === 'zlib');
    assert.deepEqual(Buffer.from((await archive.asset(path)).bytes), data);
  }
  for (const change of ["encoding='unknown'", 'raw_size=512', 'raw_size=65537', 'raw_size=' + (PLAYTEST_ASSET_BYTES + 1),
    "sha256='" + '0'.repeat(64) + "'", 'bytes=zeroblob(length(bytes))', 'bytes=substr(bytes,1,length(bytes)-2)']) {
    db.exec('SAVEPOINT damage; UPDATE assets SET ' + change + " WHERE path='game.wasm'");
    await assert.rejects(archive.asset('game.wasm'), { code: 'corrupt_asset' });
    db.exec('ROLLBACK TO damage; RELEASE damage');
  }
});

test('asset listing and reading enforce the same storage rules', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const archive = await createPortableFixture(adaptPlaytestDatabase(db), 7);
  for (const change of ["encoding='unknown'", "encoding='shared'", "encoding='zlib'", 'raw_size=0', 'raw_size=99', "bytes='fixture'"]) {
    db.exec("SAVEPOINT damage; UPDATE assets SET " + change + " WHERE path='engine.wasm'");
    assert.throws(() => archive.assetEntries(), { code: 'corrupt_asset' });
    await assert.rejects(archive.asset('engine.wasm'), { code: 'corrupt_asset' });
    db.exec('ROLLBACK TO damage; RELEASE damage');
  }
});

test('copying assets with a bound addAsset callback keeps the copy standalone', async t => {
  const source = new DatabaseSync(':memory:'), destination = new DatabaseSync(':memory:');
  t.after(() => { source.close(); destination.close(); });
  const archive = await createPortableFixture(adaptPlaytestDatabase(source), 7);
  const copy = PlaytestArchive.create({ ...adaptPlaytestDatabase(destination), engineCache: undefined }, archive.header, 7);
  await archive.validatePortable({ onAsset: copy.addAsset.bind(copy) });
  assert.equal(copy.sharedEngine, false);
  await copy.validateExecution();
});

test('conversion reads each shared asset once and leaves non-engine data embedded', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const cache = new Map();
  let reads = 0;
  const archive = await createPortableFixture({ ...adaptPlaytestDatabase(db), engineCache: {
    async put(hash, bytes) { cache.set(hash, bytes); },
    async get(hash) { reads++; return cache.get(hash); },
  } }, 7);
  const bytes = new Uint8Array(500);
  await archive.addAsset({ path: 'captures/test.bin', bytes, sha256: await playtestDigest(bytes) });
  await archive.repackEngine('shared');
  const shared = archive.assetEntries().filter(entry => entry.encoding === 'shared');
  assert.equal(shared.length, 6);
  assert.ok(shared.every(entry => !entry.path.startsWith('packs/') && !entry.path.startsWith('captures/')));
  await archive.repackEngine('portable');
  assert.equal(reads, shared.length);
  cache.clear();
  await archive.validatePortable();
  assert.deepEqual(await archive.asset('captures/test.bin').then(asset => asset.bytes), bytes);
});

test('execution budgets count decoded assets and forbid sharing game packs', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const archive = await createPortableFixture(adaptPlaytestDatabase(db), 7);
  const options = { assetsAlreadyVerified: true };
  const count = archive.assetEntries().length;
  const insert = db.prepare("INSERT INTO assets VALUES (?, ?, 1, 'raw', x'00')");
  db.exec('SAVEPOINT budget');
  for (let i = count; i < 2048; i++) insert.run('test/' + i, header.buildKey);
  await archive.validateExecution(options);
  insert.run('test/overflow', header.buildKey);
  await assert.rejects(archive.validateExecution(options), { code: 'invalid_archive' });
  db.exec('ROLLBACK TO budget');
  // The compressed length fits easily. Reject the total before reading any payload.
  for (let i = 0; i < 3; i++) db.prepare("INSERT INTO assets VALUES (?, ?, ?, 'zlib', x'00')")
    .run('large/' + i, header.buildKey, PLAYTEST_ASSET_BYTES);
  await assert.rejects(archive.validateExecution(options), { code: 'invalid_archive' });
  db.exec("ROLLBACK TO budget; UPDATE assets SET encoding='shared', bytes=x'' WHERE path LIKE 'packs/%'");
  await assert.rejects(archive.validateExecution(options), { code: 'invalid_archive' });
});

test('player and replay bundles check the decoded budget and build receipts before publication', async t => {
  const root = mkdtempSync(join(tmpdir(), 'playtest-bundle-'));
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const archive = await createPortableFixture({ ...adaptPlaytestDatabase(db), engineCache: undefined }, 7);
  archive.append('original', [frame(1)]);
  archive.finish('original', 'complete');
  archive.addFeedback('original', 1, 'note');
  const out = join(root, 'bundle');
  const options = { out, previewBase: 'http://localhost/' };
  db.exec('SAVEPOINT budget');
  for (let i = 0; i < 3; i++) db.prepare("INSERT INTO assets VALUES (?, ?, ?, 'zlib', x'00')")
    .run('large/' + i, header.buildKey, PLAYTEST_ASSET_BYTES);
  for (const includeRuntime of [false, true]) {
    await assert.rejects(bundlePlaytestReplay(archive, { ...options, playerCapture: true, includeRuntime }), { code: 'invalid_archive' });
    assert.equal(existsSync(out), false);
  }
  db.exec("ROLLBACK TO budget; DELETE FROM assets WHERE path='engine.js'");
  const bytes = Buffer.from('other build');
  await archive.addAsset({ path: 'engine.js', bytes, sha256: await playtestDigest(bytes) });
  await assert.rejects(bundlePlaytestReplay(archive, { ...options, step: 1, includeRuntime: true }), { code: 'corrupt_asset' });
  assert.equal(existsSync(out), false);
  db.exec("ROLLBACK TO budget; DELETE FROM assets WHERE path LIKE 'packs/%'");
  const path = 'packs/' + archive.header.packs[0] + '.pck';
  await archive.addAsset({ path, bytes, sha256: await playtestDigest(bytes) });
  for (const selection of [{ playerCapture: true }, { step: 1 }]) {
    await assert.rejects(bundlePlaytestReplay(archive, { ...options, ...selection }), { code: 'corrupt_asset' });
    assert.equal(existsSync(out), false);
  }
  // An external preview supplies the runtime. The local engine cache is optional.
  db.exec("ROLLBACK TO budget; UPDATE assets SET encoding='shared', bytes=x'' WHERE path NOT LIKE 'packs/%'");
  const { player } = await bundlePlaytestReplay(archive, { ...options, step: 1 });
  assert.equal(await playtestDigest(readFileSync(join(player, path))), archive.header.packs[0]);
  assert.equal(existsSync(join(out, 'preview')), false);
});

test('CLI shared round trip preserves branches and frames, fails closed on cache loss and leaves sources untouched', async t => {
  const root = mkdtempSync(join(tmpdir(), 'playtest-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
  const cache = join(root, 'cache');
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args],
    { env: { ...process.env, GODOTAI_ENGINE_CACHE: cache }, stdio: 'pipe', encoding: 'utf8' }));
  const [source, ref, restored] = ['source', 'shared', 'restored'].map(name => join(root, name + '.godotrecord'));
  const db = new DatabaseSync(source);
  const archive = await createPortableFixture(adaptPlaytestDatabase(db), 7, {}, randomBytes(32768).toString('hex'));
  archive.append('original', [frame(1), frame(2)]);
  archive.finish('original', 'complete');
  archive.forkAndAppendFirst('fork', 'original', 1, frame(2, { count: 900 }));
  archive.finish('fork', 'complete');
  archive.addObservation('fork', 2, 'feedback', { text: 'note' });
  const digest = await archive.timelineDigest('fork', 2);
  db.close();
  const original = readFileSync(source);
  const report = cli('repack', source, '--mode', 'shared', '--out', ref);
  assert.equal(report.standalone, false);
  assert.ok(report.bytes < original.length);
  assert.deepEqual(readFileSync(source), original);
  const { assets, revision } = cli('inspect', ref);
  assert.equal(report.revision, revision);
  for (const asset of assets) assert.equal(asset.encoding === 'shared', !asset.path.startsWith('packs/'));
  const engine = assets.find(item => item.path === 'engine.wasm');
  const file = join(cache, engine.sha256);
  const bytes = readFileSync(file);
  const restore = () => cli('repack', ref, '--mode', 'portable', '--out', restored);
  const recovered = join(root, 'recovered.godotrecord');
  const recover = () => cli('recover', ref, '--out', recovered);
  writeFileSync(file, Buffer.alloc(bytes.length));
  assert.throws(restore, /corrupt_asset/);
  assert.throws(recover, /corrupt_asset/);
  unlinkSync(file);
  assert.throws(restore, /missing_asset/);
  assert.throws(recover, /missing_asset/);
  assert.equal(existsSync(recovered), false);
  assert.equal(existsSync(restored), false);
  assert.equal(cli('frame', 'query', ref, '--timeline', 'fork', '--step', '2', '--field', '/count').value, 900);
  writeFileSync(file, bytes);
  // Interrupt the private copy after it starts hydrating assets, then retry with no room to grow.
  const before = readFileSync(ref);
  for (const failure of ['cancel', 'full']) {
    await assert.rejects(publishPlaytestCopy(ref, restored, async (_archive, db) => {
      const storage = adaptPlaytestDatabase(db);
      storage.engineCache = { get: async hash => readFileSync(join(cache, hash)) };
      if (failure === 'full') {
        const { page_count } = db.prepare('PRAGMA page_count').get();
        db.exec('PRAGMA max_page_count=' + page_count);
      }
      const copy = PlaytestArchive.open(storage);
      await copy.repackEngine('portable', { check() {
        if (failure === 'cancel' && db.prepare('SELECT changes() AS n').get().n) throw Error('cancelled');
      } });
    }), failure === 'cancel' ? /cancelled/ : { errcode: 13 });
    assert.equal(existsSync(restored), false);
    assert.deepEqual(readFileSync(ref), before);
  }
  assert.equal(restore().standalone, true);
  assert.throws(restore, /EEXIST/);
  const live = new DatabaseSync(ref);
  try {
    live.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    const recording = PlaytestArchive.open(adaptPlaytestDatabase(live));
    recording.addObservation('fork', 2, 'feedback', { text: 'committed in WAL' });
    assert.ok(readFileSync(ref + '-wal').length);
    assert.equal(recover().standalone, true);
    assert.throws(recover, /EEXIST/);
    assert.equal(recording.sharedEngine, true);
    assert.equal(cli('inspect', recovered).revision, recording.revision);
  } finally { live.close(); }
  rmSync(cache, { recursive: true });
  const result = new DatabaseSync(recovered, { readOnly: true });
  try {
    const isolated = adaptPlaytestDatabase(result);
    delete isolated.engineCache;
    const copy = PlaytestArchive.open(isolated);
    assert.equal(copy.sharedEngine, false);
    await copy.validatePortable();
    assert.equal(copy.observations('fork', 0, 2).at(-1).data.text, 'committed in WAL');
    assert.equal(await copy.timelineDigest('fork', 2), digest);
  } finally { result.close(); }
  const reopened = new DatabaseSync(restored, { readOnly: true });
  t.after(() => reopened.close());
  const copy = PlaytestArchive.open(adaptPlaytestDatabase(reopened));
  await copy.validatePortable();
  assert.equal(copy.sharedEngine, false);
  assert.equal(copy.revision, revision);
  assert.equal(await copy.timelineDigest('fork', 2), digest);
  assert.equal(copy.observations('fork', 0, 2)[0].data.text, 'note');
});

test('sparse arrays preserve nested edits, structural changes, anchors and ownership across branch and clip', async t => {
  const db = new DatabaseSync(':memory:'), dest = new DatabaseSync(':memory:');
  t.after(() => { db.close(); dest.close(); });
  const archive = await createPortableFixture(adaptPlaytestDatabase(db), 7);
  const list = Array.from({ length: 256 }, (_, i) => ({ x: i, flags: [false, true] }));
  const items = Array.from({ length: 32 }, (_, i) => {
    list[(i * 17) % 256].flags[1] = false;
    if (i === 5) list.push({ x: 12, flags: [] });
    if (i === 13) list.reverse();
    return frame(i + 1, { list: structuredClone(list), count: i });
  });
  archive.append('original', items);
  archive.finish('original', 'complete');
  assert.deepEqual(archive.frames('original', 1, 32), items);
  const rows = db.prepare('SELECT step,store_json,store_kind FROM frames ORDER BY step').all();
  assert.deepEqual(JSON.parse(rows[1].store_json)[1], ['set', ['list', '17', 'flags', '1'], false]);
  assert.equal(rows[5].store_kind, 'full');
  assert.equal(rows[13].store_kind, 'full');
  assert.ok(rows.reduce((sum, row) => sum + row.store_json.length, 0) < JSON.stringify(items).length / 3);
  archive.forkAndAppendFirst('fork', 'original', 2, items[2]);
  archive.finish('fork', 'complete');
  await archive.extractClip(adaptPlaytestDatabase(dest), 'fork', 0, 3);
  const clip = PlaytestArchive.open(adaptPlaytestDatabase(dest));
  assert.deepEqual(clip.frames('original', 1, 3), items.slice(0, 3));
  await clip.validatePortable();
});

test('dense commits preserve settled states and operations independently of array encoding', () => {
  const store = new ControlledPlaytestStore('v2', { a: Array(200).fill(0) }, undefined, { recordOperations: true });
  store.bindController(() => true, 'dense', false, 2);
  store.begin(1);
  store.update(draft => { draft.a[2] = 4; });
  store.update(draft => { draft.a[10] = 5; });
  store.finish();
  const [first, last] = store.storeHistory.dump().frames.slice(-2);
  const commits = store.frameStoreCommits(store.value);
  assert.deepEqual(readPlaytestStoreCommits({ ...frame(1, store.value), storeCommits: commits }).map(item => item.store),
    [first.state, last.state]);
  const old = store.value;
  store.begin(2);
  store.update(draft => { draft.a[19] = 99; });
  store.finish();
  const edits = store.frameStoreCommits(store.value)[0].operations;
  assert.ok(edits.length);
  const encoded = encodePlaytestStore(store.value, old);
  assert.deepEqual(JSON.parse(encoded.json), [['set', ['a', '19'], 99]]);
  assert.deepEqual(decodePlaytestStore(encoded.kind, encoded.json, JSON.stringify(old)), store.value);
});

test('array deltas use lexical paths, bounded replacements and independent joint state', () => {
  const before = { store: { a: Array(200).fill(0), pad: '界'.repeat(500) }, storage: { n: 0 } };
  const next = structuredClone(before);
  next.store.a[2] = 7;
  next.store.a[10] = 5;
  next.storage.n = 1;
  const sparse = encodePlaytestStore(next, before);
  assert.equal(sparse.kind, 'delta');
  assert.deepEqual(JSON.parse(sparse.json).map(op => op[1]), [
    ['storage', 'n'], ['store', 'a', '10'], ['store', 'a', '2'],
  ]);
  assert.deepEqual(decodePlaytestStore(sparse.kind, sparse.json, JSON.stringify(before)), next);
  assert.equal(encodePlaytestStore(structuredClone(before), before).json, '[]');
  for (const size of [129, 200]) {
    next.store.a = Array(size).fill(1);
    const encoded = encodePlaytestStore(next, before);
    assert.equal(encoded.kind, 'delta');
    assert.deepEqual(JSON.parse(encoded.json)[1], ['set', ['store', 'a'], next.store.a]);
    assert.deepEqual(decodePlaytestStore(encoded.kind, encoded.json, JSON.stringify(before)), next);
  }
  assert.equal(before.store.a[2], 0);
});

test('array codec rejects non-index keys, out-of-bounds writes, holes and overlapping edits', () => {
  for (const operations of [
    ...['length', '01', '-1', '2', '1e2', '__proto__', '4294967295'].map(key => [['set', ['a', key], 2]]),
    [['delete', ['a', '1']]], [['set', ['a', '0'], {}], ['set', ['a', '0', 'x'], 2]],
    [['set', ['a', '0'], 2], ['set', ['a', '0'], 2]], [['set', ['a', '2', 'x'], 2]],
  ]) assert.throws(() => decodePlaytestStore('delta', JSON.stringify(operations), '{"a":[0,1]}'));
});
