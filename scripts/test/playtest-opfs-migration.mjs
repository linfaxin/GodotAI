// Migrate one immutable v6 input on both engines. Read each output on both
// engines after a cold restart, including the frame ID translation table.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { PlaytestArchive, isPlaytestFrameId } from '../../packages/engine/dist/playtest/archive.js';
import { contract, createPortableFixture, frame, playing } from '../../packages/engine/test/fixtures/portable-record.mjs';
import { adaptPlaytestDatabase } from '../playtest-sqlite.mjs';
import { withOpfsStore } from './playtest-opfs-harness.mjs';

const script = fileURLToPath(new URL('../playtest-archive.mjs', import.meta.url));
const cli = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' }));
const at = (step, count = step) => ({ ...frame(step, playing(count).store), storeCommits: [{ reason: 'advance', timestamp: step }] });
async function createSource(file, encoding) {
  const sql = new DatabaseSync(file);
  try {
    const db = adaptPlaytestDatabase(sql);
    const source = await createPortableFixture(db, encoding === 'full' ? 1 : 2, {
      contract: { ...contract, checkpointTakeover: true, checkpointRetention: true },
    });
    source.append('original', [at(1), at(2), at(3), at(4)]);
    source.finish('original', 'complete');
    source.forkAndAppendFirst('fork', 'original', 2, at(3, 13), undefined, undefined, 64);
    source.append('fork', [at(4, 14)], 64);
    source.finish('fork', 'complete');
    assert.equal(source.schemaVersion, 6);
    if (encoding === 'delta') assert(db.one("SELECT 1 FROM frames WHERE store_kind='delta'"));
    else assert.equal(db.all('PRAGMA table_info(frames)').length, 3);
    // One unknown physical frame is inherited by two timelines. The other
    // shares its step number, but not its owner, with an existing known ID.
    db.exec("DELETE FROM frame_ids WHERE step=1 OR (path='fork' AND step=3)");
    db.exec('DROP TABLE archive_revision');
    const evidence = await source.migrationEvidence();
    const known = source.frameTarget('original', 2).frameId;
    assert(isPlaytestFrameId(known));
    assert.deepEqual(evidence.timelines.map(t => t.missingIds).sort(), [1, 2]);
    return { evidence, known };
  } finally { sql.close(); }
}

async function readMigrated(file, { evidence, known }) {
  const sql = new DatabaseSync(file, { readOnly: true });
  try {
    const copy = PlaytestArchive.open(adaptPlaytestDatabase(sql));
    assert.equal(copy.schemaVersion, 9);
    await copy.validatePortable();
    assert.deepEqual(await copy.migrationEvidence(), evidence);
    const ids = [];
    for (const step of [1, 2, 3, 4]) {
      const target = copy.frameTarget('fork', step);
      assert(isPlaytestFrameId(target.frameId));
      ids.push(target.frameId);
      if (step === 1 || step === 3)
        assert.deepEqual(target.legacySource, { digest: evidence.digest, path: step === 1 ? 'original' : 'fork', step });
      else assert.equal(target.legacySource, undefined);
    }
    assert.equal(new Set(ids).size, 4);
    assert.equal(ids[0], copy.frameTarget('original', 1).frameId);
    assert.equal(ids[1], known);
    assert.notEqual(ids[2], copy.frameTarget('original', 3).frameId);
    const history = cli('frame', 'history-page', file, '--timeline', 'fork');
    assert.deepEqual(history.commits.map(c => c.frameId), ids);
    assert.deepEqual(history.commits.map(c => c.store.count), [1, 2, 13, 14]);
    return ids;
  } finally { sql.close(); }
}

await withOpfsStore(async ({ directory, files, launch, version }) => {
  const first = await launch();
  const cases = [];
  for (const encoding of ['full', 'delta']) {
    const name = encoding + '.godotrecord', source = join(directory, name);
    const expected = await createSource(source, encoding);
    const original = await readFile(source);
    files.set('/' + name, ['application/octet-stream', original]);
    const output = join(directory, 'cli-' + name);
    const migration = cli('migrate', source, '--out', output);
    assert.deepEqual(migration, { sourceVersion: 6, schemaVersion: 9, ...expected.evidence });
    assert.deepEqual(await readFile(source), original);
    files.set('/cli-' + name, ['application/octet-stream', await readFile(output)]);
    const result = await first.evaluate(async name => {
      const source = await openRecord(name);
      const { migration, file } = await store.migrateSnapshot(source.id);
      const browser = await store.open(file);
      const cli = await openRecord('cli-' + name);
      return { sourceId: source.id, migration, bytes: Array.from(new Uint8Array(await file.arrayBuffer())),
        browserId: browser.id, cliId: cli.id };
    }, name);
    assert.deepEqual(result.migration, migration);
    const snapshot = join(directory, 'browser-' + name);
    await writeFile(snapshot, Buffer.from(result.bytes));
    const browserIds = await readMigrated(snapshot, expected);
    const cliIds = await readMigrated(output, expected);
    assert.notEqual(browserIds[0], cliIds[0]);
    assert.notEqual(browserIds[2], cliIds[2]);
    cases.push({ sourceId: result.sourceId, expected, outputs: [[result.browserId, browserIds], [result.cliId, cliIds]] });
  }
  const second = await launch();
  for (const { sourceId, expected, outputs } of cases) {
    const source = await second.evaluate(async id => {
      const { schemaVersion } = await store.reopen(id);
      return { schemaVersion, unassigned: !(await store.frameTarget(id, { timeline: 'fork', step: 1 })).frameId,
        known: (await store.frameTarget(id, { timeline: 'fork', step: 2 })).frameId };
    }, sourceId);
    assert.deepEqual(source, { schemaVersion: 6, unassigned: true, known: expected.known });
    for (const [id, ids] of outputs) {
      const reopened = await second.evaluate(async ({ id, ids }) => {
        const { schemaVersion } = await store.reopen(id);
        const targets = [];
        for (const frameId of ids) {
          const target = await store.frameTarget(id, { timeline: 'fork', frameId });
          targets.push([target.step, target.frame.store.count, target.legacySource ?? null]);
        }
        return { schemaVersion, targets };
      }, { id, ids });
      const { digest } = expected.evidence;
      assert.deepEqual(reopened, { schemaVersion: 9, targets: [
        [1, 1, { digest, path: 'original', step: 1 }], [2, 2, null], [3, 13, { digest, path: 'fork', step: 3 }], [4, 14, null],
      ] });
    }
  }
  console.log(JSON.stringify({ chromium: version(), encodings: ['full', 'delta'], copies: 4, status: 'passed' }));
});
