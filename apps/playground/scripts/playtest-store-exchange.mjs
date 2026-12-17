// Exercise the archive worker in isolation. No gameplay engine runs on this page.
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { buildPlaytestBrowserEntry } from '../../../scripts/playtest-browser-build.mjs';
import { launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

export async function withStorePage(input, directory, run) {
  const root = await mkdtemp(join(directory, 'opfs-'));
  const sqlite = dirname(createRequire(import.meta.url).resolve('@sqlite.org/sqlite-wasm'));
  await Promise.all([
    writeFile(join(root, 'index.html'), '<!doctype html><input type="file">'),
    writeFile(join(root, 'archive.js'), await buildPlaytestBrowserEntry('playtest-archive.worker')),
    copyFile(join(sqlite, 'sqlite3.wasm'), join(root, 'playtest-sqlite.wasm')),
    build({ entryPoints: [fileURLToPath(import.meta.resolve('@godot-js/engine/playtest/browser-store'))],
      bundle: true, platform: 'browser', format: 'esm', outfile: join(root, 'browser-store.js') }),
  ]);
  const server = createStaticServer(root);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await launchBrowser({ browser: 'chromium', headless: true });
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port + '/');
    await page.locator('input').setInputFiles(input);
    return await run(page, root);
  } finally {
    await browser?.close();
    server.close();
  }
}

export async function exchangeStoreGame(input, child, heads) {
  return withStorePage(input, dirname(input), async (page, root) => {
    const receipt = await page.evaluate(async () => {
      const { BrowserPlaytestStore } = await import('./browser-store.js');
      const db = new BrowserPlaytestStore(new Worker('./archive.js', { type: 'module' }));
      try {
        const { summary } = await db.openFullArchive(document.querySelector('input').files[0]);
        const { timeline, step, frameId } = await db.frameTarget(summary.id, { timeline: 'original', step: 2 });
        const snapshot = await db.exportSnapshot(summary.id, { timeline, step, frameId });
        const imported = await db.openFullArchive(snapshot.file, undefined, undefined, summary.header);
        const link = document.body.appendChild(document.createElement('a'));
        link.href = URL.createObjectURL(snapshot.file);
        link.download = link.textContent = 'export.godotrecord';
        return { id: imported.summary.id, build: summary.header, saved: snapshot.playhead,
          opened: imported.target?.frameId };
      } finally { db.close(); }
    });
    assert.deepEqual(receipt.saved, { timeline: 'original', step: 2, frameId: heads.original.releaseId });
    assert.equal(receipt.opened, heads.original.releaseId);
    const file = join(root, 'export.godotrecord');
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('a').click()]);
    await download.saveAs(file);
    // The one-shot launch position must not survive a real worker restart.
    await page.reload();
    const result = await page.evaluate(async ({ id, build, child }) => {
      const { BrowserPlaytestStore } = await import('./browser-store.js');
      const db = new BrowserPlaytestStore(new Worker('./archive.js', { type: 'module' }));
      try {
        const { summary, target } = await db.reopenFullArchive(id, build);
        const head = timeline => db.frameTarget(id, { timeline, step: summary.paths.find(p => p.id === timeline).through });
        const scores = [];
        for (const timeline of ['original', child, 'original', child]) {
          const { frameId, frame } = await head(timeline);
          scores.push([frameId, frame.store.score, frame.storage.score, frame.store.count]);
        }
        return { local: target?.frameId, scores };
      } finally { db.close(); }
    }, { ...receipt, child });
    assert.equal(result.local, heads.original.frameId);
    const pair = [[heads.original.frameId, 1, 1, 2], [heads[child].frameId, 127, 127, 1]];
    assert.deepEqual(result.scores, [...pair, ...pair]);
    return file;
  });
}
