import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDeletionFixture } from '../../packages/engine/test/fixtures/branch-deletion.mjs';
import { adaptPlaytestDatabase } from '../playtest-sqlite.mjs';
import { withOpfsStore } from './playtest-opfs-harness.mjs';

await withOpfsStore(async ({ directory, files, launch, version }) => {
  async function openPage() {
    const page = await launch();
    await page.evaluate(() => {
      window.readPages = async id => {
        const result = {};
        for (const path of ['short', 'grand']) {
          let cursor = null;
          const pages = [];
          do {
            const { items, next } = await window.store.feedbackAt(id, path, 8, cursor);
            pages.push(items.map(({ feedbackId, frameId, text }) => ({ feedbackId, frameId, text })));
            cursor = next;
          } while (cursor !== null);
          result[path] = pages;
        }
        return result;
      };
    });
    return page;
  }
  const tests = [];
  for (const version of [7, 8]) for (const cut of [9, 17]) for (const risk of [false, true]) {
    const name = tests.length + '.godotrecord', path = join(directory, name);
    const sqlite = new DatabaseSync(path);
    try { createDeletionFixture(adaptPlaytestDatabase(sqlite), version, cut, risk ? 'feedback' : undefined); }
    finally { sqlite.close(); }
    files.set('/' + name, ['application/octet-stream', await readFile(path)]);
    tests.push({ version, cut, risk, name });
  }
  const first = await openPage();
  const staged = await first.evaluate(async cases => {
    const results = [];
    for (const { name } of cases) {
      const { id, schemaVersion } = await openRecord(name);
      const before = await readPages(id);
      const { next: cursor } = await store.storeCommitPage(id, 'short', { limit: 5, direction: 'backward' });
      const plan = await store.planBranchDeletion(id, 'middle');
      let error = null;
      try { await store.deleteBranch(id, plan); } catch (e) { error = e.code ?? e.message; }
      results.push({ id, schemaVersion, before, error, cursor });
    }
    return results;
  }, tests);
  const second = await openPage();
  for (const [i, { version, cut, risk }] of tests.entries()) {
    const { id, schemaVersion, before, error, cursor } = staged[i];
    assert.equal(schemaVersion, version);
    assert.equal(error, risk ? 'not_ready' : null);
    assert.deepEqual(before.grand.map(p => p.length), [64, 2]);
    const { paths, after, history } = await second.evaluate(async ({ id, cursor }) => {
      const { paths } = await store.reopen(id);
      const history = await store.storeCommitPage(id, 'short', { cursor, limit: 1 })
        .then(page => page.commits[0].step, e => e.code);
      return { paths, after: await readPages(id), history };
    }, { id, cursor });
    assert.equal(history, risk ? cursor.step - 1 : 'not_ready');
    assert.deepEqual(after, before);
    assert.equal(paths.some(p => p.id === 'middle'), risk);
    assert.equal(paths.find(p => p.id === 'long').cut, risk ? cut : Math.min(14, cut));
  }
  console.log(JSON.stringify({ chromium: version(), cases: tests.length, status: 'passed' }));
});
