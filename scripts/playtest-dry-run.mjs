import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_PLAYTEST_FILE_BYTES } from '../packages/engine/dist/playtest/archive.js';

const tables = [
  ['header', 'id'], ['initial_project', 'id'], ['assets', 'path'], ['paths', 'id'],
  ['frames', 'path, step'], ['observations', 'id'],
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
  } finally { db.close(); }
}

/** Hash logical rows rather than SQLite pages so checkpointing does not expire a trial. */
function archiveDigest(db, check) {
  const pageCount = db.prepare('PRAGMA page_count').get().page_count;
  const pageSize = db.prepare('PRAGMA page_size').get().page_size;
  if (pageCount * pageSize > MAX_PLAYTEST_FILE_BYTES) throw Error('Playtest archive exceeds its byte budget');
  const hash = createHash('sha256');
  const include = value => hash.update(JSON.stringify(value)).update('\n');
  include([db.prepare('PRAGMA application_id').get().application_id, db.prepare('PRAGMA user_version').get().user_version]);
  for (const [table, order] of tables) {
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

export function readPlaytestDryRun(filename, check = () => {}) {
  const archivePath = canonicalPlaytestPath(filename);
  const effectivePath = playtestSwapPath(archivePath);
  const swap = entry(effectivePath);
  if (!swap) throw trialError('E_PLAYTEST_SWAP_MISSING', 'Dry-run archive does not exist: ' + effectivePath);
  const source = entry(archivePath);
  if (!swap.isFile() || source && source.dev === swap.dev && source.ino === swap.ino)
    throw trialError('E_PLAYTEST_SWAP_INVALID', 'Expected a separate regular dry-run archive: ' + effectivePath);
  const base = readDatabase(effectivePath, db => {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(baseTable)) return;
    return db.prepare('SELECT sha256,session FROM ' + baseTable + ' WHERE id=1').get();
  });
  if (typeof base?.sha256 !== 'string' || !digestPattern.test(base.sha256) || typeof base.session !== 'string' || !base.session)
    throw trialError('E_PLAYTEST_SWAP_INVALID', 'Dry-run archive is missing its source identity: ' + effectivePath);
  return { archivePath, effectivePath, session: base.session,
    stale: !source || readDatabase(archivePath, db => archiveDigest(db, check)) !== base.sha256 };
}

export function requireFreshPlaytestDryRun(trial) {
  if (trial.stale) throw trialError('E_PLAYTEST_SWAP_STALE', 'Main archive changed since this dry run: ' + trial.archivePath);
}

export function dryRunOutput(trial) {
  return { dryRun: true, archivePath: trial.archivePath, effectivePath: trial.effectivePath, stale: trial.stale };
}

/** Keep the companion file in place so every process locks the same SQLite inode. */
export async function withPlaytestTargetLock(filename, update, signal) {
  const lockPath = filename + '.write-lock';
  const deadline = performance.now() + 5_000;
  while (true) {
    signal?.throwIfAborted();
    const existing = entry(lockPath);
    const source = entry(filename);
    if (existing && (!existing.isFile() || source && source.ino === existing.ino && source.dev === existing.dev))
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
