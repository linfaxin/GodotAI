import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { PlaytestArchive } from '../dist/playtest/archive.js';
import { adaptPlaytestDatabase } from '../../../scripts/playtest-sqlite.mjs';
import { createDeletionFixture as fixture } from './fixtures/branch-deletion.mjs';

const snapshot = archive => ['original', 'long', 'short', 'grand'].map(path => {
  const from = Math.max(1, archive.visibleStartFor(path));
  const through = archive.paths().find(p => p.id === path).through;
  const pages = [];
  let cursor = null;
  do {
    const page = archive.observationsAt(path, 8, cursor);
    pages.push(page.items.map(({ id, step, kind, data }) => ({ id, step, kind, data })));
    cursor = page.next;
  } while (cursor !== null);
  const frames = archive.frames(path, from, through).map(f => [archive.frameTarget(path, f.step).frameId, f]);
  return { path, from, through, pages, frames };
});

for (const version of [7, 8]) {
  for (const cut of [9, 14, 17]) test('reparent v' + version + ' at ' + cut + ' preserves complete retained streams', async t => {
    const sqlite = new DatabaseSync(':memory:', { enableForeignKeyConstraints: cut !== 14 });
    t.after(() => sqlite.close());
    const db = adaptPlaytestDatabase(sqlite);
    const archive = fixture(db, version, cut);
    const before = snapshot(archive);
    assert.deepEqual(before.at(-1).pages.map(page => page.length), [64, 2]);
    archive.deleteBranch(archive.planBranchDeletion('middle', true));
    const copy = PlaytestArchive.open(db);
    assert.equal(copy.resolveTimeline(), 'short');
    assert.equal(copy.paths().find(path => path.id === 'long').cut, Math.min(cut, 14));
    assert.deepEqual(snapshot(copy), before);
    await copy.auditFrames();
  });

  for (const kind of ['feedback', 'diagnostic']) test('refuse v' + version + ' when reparenting widens ' + kind + ' visibility', async t => {
    const sqlite = new DatabaseSync(':memory:');
    t.after(() => sqlite.close());
    const db = adaptPlaytestDatabase(sqlite);
    const archive = fixture(db, version, 17, kind);
    const contents = () => ['paths', 'frames', 'observations', 'path_retention', 'frame_ids', 'archive_metadata', 'archive_checkout']
      .map(table => db.all('SELECT * FROM ' + table + ' ORDER BY rowid'));
    const before = contents();
    assert.throws(() => archive.deleteBranch(archive.planBranchDeletion('middle', true)), { code: 'not_ready' });
    assert.deepEqual(contents(), before);
    await PlaytestArchive.open(db).auditFrames();
  });
}

test('changing checkout invalidates the deletion preview without changing the target', t => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const archive = fixture(adaptPlaytestDatabase(sqlite), 8, 9);
  const preview = archive.planBranchDeletion('middle', true);
  archive.checkoutBranch('grand');
  assert.throws(() => archive.deleteBranch(preview), { code: 'not_ready' });
  assert.equal(archive.resolveTimeline(), 'grand');
  assert(archive.paths().some(p => p.id === 'middle'));
});

for (const mode of ['success', 'feedback', 'invalid-frame'])
  test('CLI audits the closed deletion copy before publishing: ' + mode, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'playtest-delete-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const source = join(directory, 'source.godotrecord'), out = join(directory, 'out.godotrecord');
    const sqlite = new DatabaseSync(source);
    let before;
    try {
      const archive = fixture(adaptPlaytestDatabase(sqlite), 8, 9, mode);
      before = snapshot(archive);
      // This unreferenced-by-middle frame passes the structural open and is caught by the independent full audit.
      if (mode === 'invalid-frame') sqlite.exec("UPDATE frames SET json='{}' WHERE path='original' AND step=60");
    } finally { sqlite.close(); }
    const bytes = await readFile(source);
    const command = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [command, 'branches', source, 'delete', '--timeline', 'middle', '--out', out],
      { encoding: 'utf8', timeout: 30_000 });
    assert.deepEqual(await readFile(source), bytes);
    if (mode !== 'success') {
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, mode === 'feedback' ? /observation visibility/ : /Invalid playtest frame/);
      assert.deepEqual(await readdir(directory), ['source.godotrecord']);
      return;
    }
    assert.equal(result.status, 0, result.stderr);
    const copy = new DatabaseSync(out, { readOnly: true });
    try {
      const archive = PlaytestArchive.open(adaptPlaytestDatabase(copy));
      assert.deepEqual(snapshot(archive), before);
      await archive.auditFrames();
    } finally { copy.close(); }
  });
