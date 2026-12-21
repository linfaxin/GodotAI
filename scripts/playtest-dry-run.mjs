import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_PLAYTEST_FILE_BYTES, PlaytestArchive } from '../packages/engine/dist/playtest/archive.js';
import { adaptPlaytestDatabase, openExistingPlaytestDatabase } from './playtest-sqlite.mjs';

const tables = [
  ['header', 'id'], ['initial_project', 'id'], ['assets', 'path'], ['paths', 'id'],
  ['frames', 'path, step'], ['observations', 'id'],
];
const optionalTables = [
  ['frame_ids', 'path, step'], ['path_retention', 'path'],
  ['archive_checkout', 'id'], ['export_playhead', 'id'],
];
const baseTable = 'playtest_dry_run_base';
const digestPattern = /^[a-f0-9]{64}$/;

export const playtestSwapPath = filename => filename + '.swp';

export function canonicalPlaytestPath(filename) {
  const absolute = path.resolve(filename);
  try { return realpathSync(absolute); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(realpathSync(path.dirname(absolute)), path.basename(absolute));
  }
}

function entry(filename) {
  try { return lstatSync(filename); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

const trialError = (code, message) => Object.assign(Error(message), { code });
const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino;

export async function resolvePlaytestWriteTarget(filename, dryRun) {
  const resolved = await realpath(filename);
  const directSwap = resolved.endsWith('.swp');
  const main = directSwap ? canonicalPlaytestPath(resolved.slice(0, -4)) : resolved;
  if (directSwap && playtestSwapPath(main) !== resolved)
    throw trialError('E_PLAYTEST_SWAP_INVALID', 'Dry-run archive is not next to the canonical main archive: ' + resolved);
  return { main, trialRequested: dryRun || directSwap, directSwap };
}

export function hasPlaytestSwap(filename) {
  return entry(playtestSwapPath(filename)) !== undefined;
}

export function assertNoPlaytestSwap(filename) {
  if (hasPlaytestSwap(filename))
    throw trialError('E_PLAYTEST_SWAP_EXISTS', 'A dry-run archive blocks writes to ' + filename + '. Continue with --dry-run.');
}

function readDatabase(filename, read) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; BEGIN;');
    return read(db);
  } catch (error) {
    if ([5, 6].includes(error.errcode & 0xff))
      throw trialError('E_PLAYTEST_HEAD_BUSY', 'Playtest archive is busy: ' + filename);
    throw error;
  } finally { db.close(); }
}

function checkArchiveBudget(db) {
  const pageCount = db.prepare('PRAGMA page_count').get().page_count;
  const pageSize = db.prepare('PRAGMA page_size').get().page_size;
  if (pageCount * pageSize > MAX_PLAYTEST_FILE_BYTES) throw Error('Playtest archive exceeds its byte budget');
}

/** Hash logical rows rather than SQLite pages so checkpointing does not expire a trial. */
function archiveDigest(db, check = () => {}) {
  checkArchiveBudget(db);
  const hash = createHash('sha256');
  const include = value => hash.update(JSON.stringify(value)).update('\n');
  // The previous digest did not include checkout and playhead state.
  include([2, db.prepare('PRAGMA application_id').get().application_id, db.prepare('PRAGMA user_version').get().user_version]);
  const tableExists = db.prepare("SELECT 1 FROM sqlite_schema WHERE name=? AND type='table'");
  const archiveTables = [...tables, ...optionalTables.filter(([table]) => tableExists.get(table))];
  for (const [table, order] of archiveTables) {
    include(table);
    for (const row of db.prepare('SELECT * FROM ' + table + ' ORDER BY ' + order).iterate()) {
      check();
      include(Object.values(row).map(value => value instanceof Uint8Array
        ? { bytes: value.byteLength, sha256: createHash('sha256').update(value).digest('hex') }
        : value));
    }
  }
  check();
  return hash.digest('hex');
}

/** The marker and base rows are published together in the new SQLite file. */
export function markPlaytestDryRun(db, check) {
  const digest = archiveDigest(db, check);
  db.exec('CREATE TABLE IF NOT EXISTS ' + baseTable + ' (id INTEGER PRIMARY KEY CHECK(id=1), sha256 TEXT NOT NULL, session TEXT NOT NULL)');
  db.prepare('INSERT OR REPLACE INTO ' + baseTable + ' VALUES (1,?,?)').run(digest, randomUUID());
}

function swapEntry(filename, source) {
  const swap = entry(filename);
  if (!swap) throw trialError('E_PLAYTEST_SWAP_MISSING', 'Dry-run archive does not exist: ' + filename);
  if (!swap.isFile() || sameFile(source, swap))
    throw trialError('E_PLAYTEST_SWAP_INVALID', 'Expected a separate regular dry-run archive: ' + filename);
  return swap;
}

function readBase(db, filename) {
  const base = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(baseTable)
    && db.prepare('SELECT sha256,session FROM ' + baseTable + ' WHERE id=1').get();
  if (typeof base?.sha256 !== 'string' || !digestPattern.test(base.sha256) || typeof base.session !== 'string' || !base.session)
    throw trialError('E_PLAYTEST_SWAP_INVALID', 'Dry-run archive is missing its source identity: ' + filename);
  return base;
}

export function readPlaytestDryRun(filename, { checkFreshness = true, check = () => {} } = {}) {
  const archivePath = canonicalPlaytestPath(filename);
  const effectivePath = playtestSwapPath(archivePath);
  const source = entry(archivePath);
  swapEntry(effectivePath, source);
  const base = readDatabase(effectivePath, db => readBase(db, effectivePath));
  const trial = { archivePath, effectivePath, session: base.session };
  if (checkFreshness) trial.stale = !source || readDatabase(archivePath, db => archiveDigest(db, check)) !== base.sha256;
  return trial;
}

export function assertPlaytestDryRunSnapshot(trial, db) {
  if (readBase(db, trial.effectivePath).session !== trial.session)
    throw trialError('E_PLAYTEST_HEAD_CHANGED', 'Dry-run archive changed: ' + trial.effectivePath);
}

export function requireFreshPlaytestDryRun(trial) {
  if (trial.stale) throw trialError('E_PLAYTEST_SWAP_STALE', 'Main archive changed since this dry run: ' + trial.archivePath);
}

export function dryRunOutput(trial) {
  const { archivePath, effectivePath, stale } = trial;
  return { dryRun: true, archivePath, effectivePath, ...(stale !== undefined && { stale }) };
}

/** Switch off WAL and hold SQLite's exclusive lock until both files are ready to move. */
function openPlaytestForMove(filename) {
  const busy = () => trialError('E_PLAYTEST_HEAD_BUSY', 'Close other SQLite connections before moving ' + filename);
  const db = openExistingPlaytestDatabase(filename);
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    if (db.prepare('PRAGMA journal_mode').get().journal_mode === 'wal'
      && db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy !== 0) throw busy();
    if (db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') throw busy();
    db.exec('BEGIN EXCLUSIVE');
    return db;
  } catch (error) {
    db.close();
    if ([5, 6].includes(error.errcode & 0xff)) throw busy();
    throw error;
  }
}

function requireClosedPlaytest(filename, before) {
  if (!sameFile(before, entry(filename)))
    throw trialError('E_PLAYTEST_HEAD_CHANGED', 'Playtest archive path changed: ' + filename);
  if (['-wal', '-shm', '-journal'].some(suffix => entry(filename + suffix)))
    throw trialError('E_PLAYTEST_HEAD_BUSY', 'SQLite journal files remain next to ' + filename);
}

export async function finishPlaytestDryRun(filename, operation) {
  if (!['adopt', 'discard'].includes(operation)) throw Error('Expected dry-run adopt or discard');
  const archivePath = canonicalPlaytestPath(filename);
  if (filename.endsWith('.swp') || archivePath.endsWith('.swp'))
    throw trialError('E_PLAYTEST_SWAP_INVALID', 'Pass the main archive path to dry-run ' + operation);
  const swapPath = playtestSwapPath(archivePath);
  return withPlaytestTargetLock(archivePath, async () => {
    const mainEntry = entry(archivePath);
    const trialEntry = swapEntry(swapPath, mainEntry);
    const result = { ok: true, archivePath, swapPath };
    if (operation === 'adopt') requireFreshPlaytestDryRun(readPlaytestDryRun(archivePath));
    else readDatabase(swapPath, db => readBase(db, swapPath));
    const trial = openPlaytestForMove(swapPath);
    let main;
    try {
      const base = readBase(trial, swapPath);
      if (operation === 'adopt') {
        checkArchiveBudget(trial);
        const archive = PlaytestArchive.open(adaptPlaytestDatabase(trial));
        await archive.validatePortable();
        Object.assign(result, { adopted: true, schemaVersion: archive.schemaVersion, paths: archive.paths() });
        main = openPlaytestForMove(archivePath);
        requireFreshPlaytestDryRun({ archivePath, stale: archiveDigest(main) !== base.sha256 });
      }
    } finally {
      try { main?.close(); }
      finally { trial.close(); }
    }

    requireClosedPlaytest(swapPath, trialEntry);
    if (operation === 'discard') {
      unlinkSync(swapPath);
      return { ...result, discarded: true };
    }
    requireClosedPlaytest(archivePath, mainEntry);
    // A single rename publishes the validated archive and consumes the sidecar together.
    renameSync(swapPath, archivePath);
    return result;
  });
}

/** Keep the companion file in place so every process locks the same SQLite inode. */
export async function withPlaytestTargetLock(filename, update, signal) {
  const lockPath = filename + '.write-lock';
  const deadline = performance.now() + 5_000;
  while (true) {
    signal?.throwIfAborted();
    const existing = entry(lockPath);
    const source = entry(filename);
    if (existing && (!existing.isFile() || sameFile(source, existing)))
      throw trialError('E_PLAYTEST_HEAD_BUSY', 'Invalid playtest target lock: ' + lockPath);
    const lock = new DatabaseSync(lockPath);
    try {
      let acquired = false;
      try {
        lock.exec('BEGIN IMMEDIATE');
        acquired = true;
      } catch (error) {
        if (![5, 6].includes(error.errcode & 0xff)) throw error;
      }
      if (acquired) {
        if (canonicalPlaytestPath(filename) !== filename)
          throw trialError('E_PLAYTEST_HEAD_CHANGED', 'Playtest target path changed: ' + filename);
        return await update();
      }
    } finally { lock.close(); }
    if (performance.now() >= deadline) throw trialError('E_PLAYTEST_HEAD_BUSY', 'Playtest target is busy: ' + filename);
    await delay(50, undefined, { signal });
  }
}
