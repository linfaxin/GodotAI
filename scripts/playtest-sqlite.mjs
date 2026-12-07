import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

export const adaptPlaytestDatabase = db => ({
  exec(sql, ...bindings) { if (bindings.length) db.prepare(sql).run(...bindings); else db.exec(sql); },
  one(sql, ...bindings) { return db.prepare(sql).get(...bindings); },
  all(sql, ...bindings) { return db.prepare(sql).all(...bindings); },
});

export function openExistingPlaytestDatabase(filename) {
  const url = pathToFileURL(filename);
  url.searchParams.set('mode', 'rw');
  return new DatabaseSync(url.href);
}
