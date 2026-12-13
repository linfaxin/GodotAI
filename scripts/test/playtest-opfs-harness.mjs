// Reopening the current document in its existing Worker can return cached state.
// Exercise SQLite OPFS in a fresh Chromium process using the same private profile.
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requirePlaytestDependency as dependency } from '../playtest-browser-build.mjs';
import { resolveBrowserExecutable } from './browser-launch.mjs';

const { chromium } = dependency('playwright'), { build } = dependency('esbuild');
const { executablePath } = resolveBrowserExecutable(chromium, 'chromium');
const bundle = async (entry, format, globalName) => (await build({
  entryPoints: [fileURLToPath(new URL(entry, import.meta.url))], format, globalName, bundle: true, write: false, platform: 'browser',
  alias: { '@godot-js/engine/playtest/archive-worker': fileURLToPath(new URL('../../packages/engine/dist/playtest/archive-worker.js', import.meta.url)) },
})).outputFiles[0].contents;

export async function withOpfsStore(run) {
  const files = new Map([
    ['/', ['text/html', '<!doctype html><script src="/client.js"></script>']],
    ['/client.js', ['application/javascript', await bundle('../../packages/engine/dist/playtest/browser-store.js', 'iife', 'api')]],
    ['/worker.js', ['application/javascript', await bundle('../../apps/playground/src/playtest-archive.worker.ts', 'esm')]],
    ['/playtest-sqlite.wasm', ['application/wasm', await readFile(join(dirname(dependency.resolve('@sqlite.org/sqlite-wasm')), 'sqlite3.wasm'))]],
  ]);
  const server = createServer((req, res) => {
    const item = files.get(req.url);
    if (!item) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': item[0], 'Cache-Control': 'no-store' }).end(item[1]);
  });
  const directory = await mkdtemp(join(tmpdir(), 'playtest-opfs-'));
  let context;
  async function launch() {
    await context?.close();
    context = await chromium.launchPersistentContext(join(directory, 'profile'), { executablePath, headless: true });
    const page = await context.newPage();
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.evaluate(() => {
      window.store = new api.BrowserPlaytestStore(new Worker('/worker.js', { type: 'module' }));
      window.openRecord = async name => {
        const response = await fetch('/' + name);
        if (!response.ok) throw Error('Test archive unavailable');
        return store.open(new File([await response.blob()], name));
      };
    });
    return page;
  }
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    await run({ directory, files, launch, version: () => context.browser().version() });
  } finally {
    await context?.close();
    server.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 4 });
  }
}
