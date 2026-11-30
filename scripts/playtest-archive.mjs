#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAX_PLAYTEST_FILE_BYTES, PlaytestArchive,
} from '../packages/engine/dist/playtest/archive.js';

export async function readPlaytestArchive(filename, { extractTo } = {}) {
  const size = (await stat(filename)).size;
  if (size < 512 || size > MAX_PLAYTEST_FILE_BYTES) throw Error('Playtest file exceeds budget or is empty');
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA cache_size=-4096; BEGIN;');
    const archive = PlaytestArchive.open({
      exec(sql, ...bindings) { if (bindings.length) db.prepare(sql).run(...bindings); else db.exec(sql); },
      one(sql, ...bindings) { return db.prepare(sql).get(...bindings); },
      all(sql, ...bindings) { return db.prepare(sql).all(...bindings); },
    });
    if (extractTo === undefined) {
      await archive.validatePortable();
      return { archive, close: () => db.close() };
    }
    const extracted = await materializePlaytest(archive, extractTo);
    return { archive, extracted, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

async function materializePlaytest(archive, destination) {
  const directory = path.resolve(destination);
  await mkdir(directory);
  let assets = 0;
  try {
    await archive.validatePortable({
      async onAsset(asset) {
        const target = path.join(directory, asset.path);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, asset.bytes, { flag: 'wx' });
        assets++;
      },
    });
    await writeFile(path.join(directory, 'playtest-source.json'), JSON.stringify(archive.header, null, 2), { flag: 'wx' });
    await writeFile(path.join(directory, 'project.json'), archive.project(), { flag: 'wx' });
    return { directory, assets };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [operation, filename, timeline, from, to] = process.argv.slice(2);
  if (!filename || !['inspect', 'frames', 'observations', 'materialize'].includes(operation))
    throw Error('Usage: node scripts/playtest-archive.mjs <inspect|frames|observations|materialize> <file> [path or destination] [first] [last]');
  if (operation === 'materialize' && !timeline) throw Error('Choose a new destination directory');
  const { archive, close, extracted } = await readPlaytestArchive(filename,
    operation === 'materialize' ? { extractTo: timeline } : undefined);
  try {
    let result;
    if (operation === 'inspect') result = { header: archive.header, paths: archive.paths(), assets: archive.assetEntries() };
    else if (operation === 'frames') result = archive.frames(timeline, Number(from), Number(to ?? from));
    else if (operation === 'observations') result = archive.observations(timeline, Number(from ?? 0));
    else result = extracted;
    console.log(JSON.stringify(result, null, 2));
  } finally { close(); }
}
