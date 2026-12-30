import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { PlaytestArchiveError } from '../packages/engine/dist/playtest/archive.js';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

// An archive can supply a digest, never a directory, path or remote URL.
function engineFile(hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('Invalid engine cache key');
  return path.resolve(process.env.GODOTAI_ENGINE_CACHE || path.join(homedir(), '.cache', 'godotai', 'engine'), hash);
}

const engineCache = {
  async get(hash, size) {
    const file = await open(engineFile(hash), 'r').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      throw new PlaytestArchiveError('missing_asset', 'Missing engine cache entry ' + hash + '. Set GODOTAI_ENGINE_CACHE or request a portable archive.');
    });
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size !== size) throw new PlaytestArchiveError('corrupt_asset', 'Invalid engine cache size ' + hash);
      return await file.readFile();
    } finally { await file.close(); }
  },
  async put(hash, bytes) {
    const destination = engineFile(hash);
    try {
      const existing = await this.get(hash, bytes.length);
      if (createHash('sha256').update(existing).digest('hex') === hash) return;
    } catch (error) {
      if (!['missing_asset', 'corrupt_asset'].includes(error.code)) throw error;
    }
    await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
    const temporary = destination + '.' + randomUUID();
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      await rename(temporary, destination);
    } finally { await rm(temporary, { force: true }); }
  },
};

export const adaptPlaytestDatabase = db => ({
  engineCache,
  exec(sql, ...bindings) { if (bindings.length) db.prepare(sql).run(...bindings); else db.exec(sql); },
  one(sql, ...bindings) { return db.prepare(sql).get(...bindings); },
  all(sql, ...bindings) { return db.prepare(sql).all(...bindings); },
});

export function openExistingPlaytestDatabase(filename) {
  const url = pathToFileURL(filename);
  url.searchParams.set('mode', 'rw');
  return new DatabaseSync(url.href);
}
