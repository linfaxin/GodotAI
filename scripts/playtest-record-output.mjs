import { link, lstat, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { MAX_PLAYTEST_FILE_BYTES, PlaytestArchive } from '../packages/engine/dist/playtest/archive.js';
import { assertNoPlaytestSwap } from './playtest-dry-run.mjs';
import { adaptPlaytestDatabase, openExistingPlaytestDatabase } from './playtest-sqlite.mjs';

const pageSize = 4096;
const configure = `PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;
  PRAGMA page_size=${pageSize}; PRAGMA max_page_count=${MAX_PLAYTEST_FILE_BYTES / pageSize};`;

export async function requireNewPlaytestOutput(output) {
  assertNoPlaytestSwap(output);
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
    if (await prepare(temporary) === false) return;
    signal?.throwIfAborted();
    if ((await stat(temporary)).size > MAX_PLAYTEST_FILE_BYTES) throw Error('Playtest archive exceeds its byte budget');
    await requireNewPlaytestOutput(output);
    signal?.throwIfAborted();
    // Publish the completed file without overwriting another process's output.
    await link(temporary, output);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function publishPlaytestArtifact(output, bytes) {
  await stageOutput(output, temporary => writeFile(temporary, bytes, { flag: 'wx' }));
}

export async function publishPlaytestClip(output, prepare, verify) {
  let clip, verification, updatedAt, schemaVersion;
  await stageOutput(output, async temporary => {
    const db = new DatabaseSync(temporary);
    try {
      db.exec(configure);
      const database = adaptPlaytestDatabase(db);
      clip = await prepare(database);
      const archive = PlaytestArchive.open(database);
      schemaVersion = archive.schemaVersion;
      await archive.validatePortable({ assetsAlreadyVerified: true });
      updatedAt = archive.updatedAt;
    } finally { db.close(); }
    verification = await verify(temporary);
    if (!verification.ok) {
      const reason = verification.original?.reason ?? verification.original?.event?.reason;
      throw Object.assign(Error('Playtest clip did not verify through step ' + clip.last + (reason ? ' (' + reason + ')' : '')), {
        code: 'E_PLAYTEST_CLIP_VERIFICATION', diagnostics: verification,
      });
    }
  });
  return { ok: true, out: output, schemaVersion, clip,
    verifiedThrough: verification.through, ...(verification.original.restoredFrom !== undefined && { restoredFrom: verification.original.restoredFrom }),
    ...(verification.execution && { execution: verification.execution }),
    ...(updatedAt !== undefined && { updatedAt }),
    timelineSha256: verification.sourceTimelineSha256 };
}

export async function publishPlaytestArchive(output, save, signal) {
  await stageOutput(output, async temporary => {
    const db = new DatabaseSync(temporary);
    try {
      db.exec(configure);
      return await save(adaptPlaytestDatabase(db));
    } finally { db.close(); }
  }, signal);
}

export async function publishPlaytestRecording(output, header, prepare, signal) {
  await publishPlaytestArchive(output, async database => {
    const archive = PlaytestArchive.create(database, header);
    await prepare(archive);
    await archive.validatePortable({ assetsAlreadyVerified: true, check: () => signal?.throwIfAborted() });
  }, signal);

  // Reopen at the final path so the recovery journal uses that name.
  let db;
  try {
    db = new DatabaseSync(output);
    db.exec(configure);
    if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw Error('Could not enable the playtest recovery journal');
    db.exec('PRAGMA synchronous=FULL;');
    const archive = PlaytestArchive.open(adaptPlaytestDatabase(db));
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

export async function materializePlaytest(archive, destination, executionOnly, signal) {
  const directory = path.resolve(destination);
  await mkdir(directory);
  let assets = 0;
  try {
    const extraction = {
      check: () => signal?.throwIfAborted(),
      async onAsset(asset) {
        const target = path.join(directory, asset.path);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, asset.bytes, { flag: 'wx' });
        assets++;
      },
    };
    if (!executionOnly || archive.header.contract.version === 2) await archive.validatePortable(extraction);
    else await archive.validateExecution(extraction);
    if (!executionOnly) await writeFile(path.join(directory, 'project.json'), archive.project(), { flag: 'wx' });
    await writeFile(path.join(directory, 'playtest-source.json'), JSON.stringify(archive.header, null, 2), { flag: 'wx' });
    return { directory, assets };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function withPlaytestArchiveCopy(source, temporary, update, signal) {
  const size = (await stat(source)).size;
  if (size < 512 || size > MAX_PLAYTEST_FILE_BYTES) throw Error('Playtest file exceeds budget or is empty');
  // Pin the committed snapshot and close the source before using the copy.
  const input = new DatabaseSync(source, { readOnly: true });
  try {
    input.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1;');
    await backup(input, temporary, { progress: () => signal?.throwIfAborted() });
  } finally {
    input.close();
  }

  const copy = new DatabaseSync(temporary);
  try {
    signal?.throwIfAborted();
    copy.exec(configure);
    if (copy.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete')
      throw Error('Could not make the playtest archive copy standalone');
    return await update(PlaytestArchive.open(adaptPlaytestDatabase(copy)), copy);
  } finally {
    copy.close();
  }
}

/** Publish the closed copy unless the update explicitly returns false (no new frames). */
export async function publishPlaytestCopy(source, destination, update, signal, verifyClosedCopy) {
  let result;
  await stageOutput(path.resolve(destination), async temporary => {
    result = await withPlaytestArchiveCopy(source, temporary, update, signal);
    if (result === false) return false;
    if (verifyClosedCopy) await verifyClosedCopy(temporary);
  }, signal);
  return result;
}

export async function writePlaytestArchive(filename, update) {
  const db = openExistingPlaytestDatabase(filename);
  try {
    db.exec(configure + ' PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
    const actualPageSize = db.prepare('PRAGMA page_size').get().page_size;
    db.exec('PRAGMA max_page_count=' + Math.floor(MAX_PLAYTEST_FILE_BYTES / actualPageSize));
    return await update(PlaytestArchive.open(adaptPlaytestDatabase(db)));
  } catch (error) {
    if ([5, 6].includes(error?.errcode & 0xff))
      throw Object.assign(Error('Playtest archive is busy', { cause: error }), { code: 'E_PLAYTEST_HEAD_BUSY' });
    throw error;
  } finally {
    db.close();
  }
}

export async function recoverPlaytestRecording(source, destination) {
  const output = path.resolve(destination);
  const result = await publishPlaytestCopy(source, output, async archive => {
    await archive.repackEngine('portable');
    return { schemaVersion: archive.schemaVersion, paths: archive.paths() };
  });
  const original = result.paths.find(timeline => timeline.id === 'original');
  return { ok: true, out: output, standalone: true, ...result, reason: original.state === 'recording' ? 'unfinalized-recording' : original.state,
    committedThrough: original.through, firstMissing: original.state === 'complete' ? null : original.through + 1 };
}
