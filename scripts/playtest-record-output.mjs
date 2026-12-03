import { link, lstat, mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { MAX_PLAYTEST_FILE_BYTES, PlaytestArchive } from '../packages/engine/dist/playtest/archive.js';

const pageSize = 4096;
const configure = `PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;
  PRAGMA page_size=${pageSize}; PRAGMA max_page_count=${MAX_PLAYTEST_FILE_BYTES / pageSize};`;

const adaptDatabase = db => ({
  exec(sql, ...bindings) { if (bindings.length) db.prepare(sql).run(...bindings); else db.exec(sql); },
  one(sql, ...bindings) { return db.prepare(sql).get(...bindings); },
  all(sql, ...bindings) { return db.prepare(sql).all(...bindings); },
});

export async function requireNewPlaytestOutput(output) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const filename = output + suffix;
    try {
      await lstat(filename);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    throw Object.assign(Error('Playtest output already exists: ' + filename), { code: 'EEXIST' });
  }
}

async function stageOutput(output, prepare, signal) {
  await requireNewPlaytestOutput(output);
  const directory = await mkdtemp(path.join(path.dirname(output), '.godotrecord-'));
  const temporary = path.join(directory, 'capture.sqlite');
  try {
    await prepare(temporary);
    signal?.throwIfAborted();
    if ((await stat(temporary)).size > MAX_PLAYTEST_FILE_BYTES) throw Error('Playtest archive exceeds its byte budget');
    await requireNewPlaytestOutput(output);
    signal?.throwIfAborted();
    // Publish only a closed, standalone SQLite file. Frame writes reopen at the final path
    // so its journal uses that same name even if this process is abruptly stopped.
    await link(temporary, output);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function publishPlaytestRecording(output, header, prepare, signal) {
  await stageOutput(output, async temporary => {
    const db = new DatabaseSync(temporary);
    try {
      db.exec(configure);
      const archive = PlaytestArchive.create(adaptDatabase(db), header);
      await prepare(archive);
      await archive.validatePortable({ assetsAlreadyVerified: true, check: () => signal?.throwIfAborted() });
    } finally {
      db.close();
    }
  }, signal);

  let db;
  try {
    db = new DatabaseSync(output);
    db.exec(configure);
    if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw Error('Could not enable the playtest recovery journal');
    db.exec('PRAGMA synchronous=FULL;');
    const archive = PlaytestArchive.open(adaptDatabase(db));
    return { archive, close() {
      try {
        if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0
          || db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete')
          throw Error('Playtest journal remains open. Use recover to export a standalone copy.');
      } finally {
        db.close();
      }
    } };
  } catch (error) {
    db?.close();
    throw Object.assign(error, { recoverableOutput: output });
  }
}

export async function recoverPlaytestRecording(source, destination) {
  const output = path.resolve(destination);
  const size = (await stat(source)).size;
  if (size < 512 || size > MAX_PLAYTEST_FILE_BYTES) throw Error('Playtest file exceeds budget or is empty');
  let result;
  await stageOutput(output, async temporary => {
    // The read transaction includes committed WAL frames and fixes a snapshot for validation and backup.
    const input = new DatabaseSync(source, { readOnly: true });
    try {
      input.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN;');
      const archive = PlaytestArchive.open(adaptDatabase(input));
      await archive.validatePortable();
      result = { schemaVersion: archive.schemaVersion, paths: archive.paths() };
      await backup(input, temporary);
    } finally {
      input.close();
    }

    const copy = new DatabaseSync(temporary);
    try {
      if (copy.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete')
        throw Error('Could not make the recovered playtest archive standalone');
      const archive = PlaytestArchive.open(adaptDatabase(copy));
      await archive.validatePortable({ assetsAlreadyVerified: true });
    } finally {
      copy.close();
    }
  });
  const original = result.paths.find(timeline => timeline.id === 'original');
  return { ok: true, out: output, ...result, reason: original.state === 'recording' ? 'unfinalized-recording' : original.state,
    committedThrough: original.through, firstMissing: original.state === 'complete' ? null : original.through + 1 };
}
