import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { link, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createStaticServer } from '../apps/playground/scripts/serve.mjs';
import { launchBrowser } from '../apps/playground/scripts/browser-harness.mjs';
import { MAX_PLAYTEST_FILE_BYTES, PlaytestArchive, playtestRuntimeAssets } from '../packages/engine/dist/playtest/archive.js';
import { MAX_PLAYTEST_STEPS } from '../packages/engine/dist/playtest/game.js';
import { snapshotFiles } from '../packages/project-tools/dist/build-plan.js';
import { compileProject, compileResultMetadata } from '../packages/project-tools/dist/compiler.js';
import { prepareNodeProject } from '../packages/project-tools/dist/node/compiler.js';

const app = new URL('../apps/playground/', import.meta.url);
const { build } = createRequire(new URL('package.json', app))('esbuild');
const origin = server => 'http://127.0.0.1:' + server.address().port;
const json = (response, value) => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const close = server => new Promise(resolve => server.close(resolve));

async function withPreview(site, input, execute) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('src/playtest-cli.ts', app))],
    bundle: true, platform: 'browser', format: 'esm', target: 'es2022', write: false,
  });
  const viewer = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    try {
      if (url.pathname === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html' }).end(
          '<!doctype html><title>GodotAI playtest</title><div id="viewport" style="width:960px;height:540px"></div><script type="module" src="/app.js"></script>');
      } else if (url.pathname === '/app.js') {
        response.writeHead(200, { 'Content-Type': 'application/javascript' }).end(outputFiles[0].contents);
      } else if (url.pathname === '/build') {
        json(response, input.header);
      } else if (url.pathname === '/frames' && input.readFrames) {
        const first = Number(url.searchParams.get('first')), last = Number(url.searchParams.get('last'));
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first || last > first + 31)
          throw Error('Invalid playtest source range');
        json(response, input.readFrames(first, last));
      } else {
        const pack = /^\/packs\/([a-f0-9]{64})\.pck$/.exec(url.pathname);
        if (!pack || !input.header.packs.includes(pack[1])) response.writeHead(404).end();
        else response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(await input.loadPack(pack[1]));
      }
    } catch (error) { response.writeHead(422).end(String(error)); }
  });
  const preview = createStaticServer(site);
  let browser;
  let page;
  let opened = false;
  try {
    await Promise.all([listen(viewer), listen(preview)]);
    browser = await launchBrowser({ browser: 'chromium', headless: true,
      args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
    const context = await browser.newContext({ viewport: { width: 1000, height: 600 }, serviceWorkers: 'block' });
    const roots = [origin(viewer) + '/', origin(preview) + '/'];
    await context.route('**/*', route => roots.some(root => route.request().url().startsWith(root))
      || route.request().url().startsWith('blob:') ? route.continue() : route.abort());
    page = await context.newPage();
    await page.goto(origin(viewer));
    await page.waitForFunction(() => globalThis.godotPlaytestCLI, undefined, { timeout: 10_000 });
    opened = true;
    const run = await page.evaluate(({ root, archived }) => globalThis.godotPlaytestCLI.open(root, archived),
      { root: origin(preview) + '/', archived: !!input.archived });
    return await execute(page, run);
  } finally {
    try {
      if (opened) await page.evaluate(() => globalThis.godotPlaytestCLI.close()).catch(() => {});
    } finally {
      await browser?.close();
      await Promise.all([close(viewer), close(preview)]);
    }
  }
}
async function readBuild(project, site, entry) {
  const request = await prepareNodeProject({ project, release: path.join(site, 'engine-release.json'),
    ...(entry ? { launch: { kind: 'script', module: entry, export: 'start' } } : {}) });
  let source;
  try {
    if (request.plan.compatibility) throw Error('Use a Godot directory or a schema 4 project with an explicit playtest startup');
    source = JSON.stringify({
      schemaVersion: 4, runtime: 'engine', engineProfile: request.plan.inputs.engineProfile,
      launch: request.plan.launch, files: snapshotFiles(request.plan.snapshot),
      ...(request.preparation.resourceImports ? { resourceImports: request.preparation.resourceImports } : {}),
      ...(request.preparation.storedImportReceipts ? { importReceipts: request.preparation.storedImportReceipts } : {}),
      ...(request.preparation.importCacheObservations ? { importCacheObservations: request.preparation.importCacheObservations } : {}),
    });
  } catch (error) { request.releaseSnapshot(); throw error; }
  const result = await compileProject(request);
  const pack = result.pack;
  const compiled = compileResultMetadata(result);
  return { source, header: { compiled, packs: [compiled.packSha256] }, loadPack: () => pack };
}

async function readActions(filename) {
  if ((await stat(filename)).size > 128 * 1024) throw Error('Playtest input exceeds its byte budget');
  const { actions } = JSON.parse(await readFile(filename, 'utf8'));
  if (!Array.isArray(actions) || !actions.length || actions.length > 512)
    throw Error('Expected an input script with one to 512 actions');
  let steps = 0;
  return actions.map(({ key, holdSteps, waitSteps = 1 }) => {
    if (typeof key !== 'string' || !/^[a-zA-Z0-9]{1,32}$/.test(key)
      || ![holdSteps, waitSteps].every(value => Number.isSafeInteger(value) && value >= 1)
      || (steps += holdSteps + waitSteps) > MAX_PLAYTEST_STEPS)
      throw Error('Invalid playtest action or step budget');
    return { key, holdSteps, waitSteps };
  });
}

async function writeRuntime(archive, site, target) {
  const add = async (name, sha256) => archive.addAsset({ path: name, sha256, bytes: await readFile(path.join(site, name)) });
  const release = JSON.parse(await readFile(path.join(site, 'engine-release.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(path.join(site, 'manifest.json'), 'utf8'));
  await add('engine-release.json', target.descriptorSha256);
  await add('manifest.json', target.candidateId);
  for (const asset of playtestRuntimeAssets(release, manifest)) await add(asset.path, asset.sha256);
}

const adaptDatabase = db => ({
  exec(sql, ...bindings) { if (bindings.length) db.prepare(sql).run(...bindings); else db.exec(sql); },
  one(sql, ...bindings) { return db.prepare(sql).get(...bindings); },
  all(sql, ...bindings) { return db.prepare(sql).all(...bindings); },
});

export async function recordPlaytest(project, { site, entry, input, out, feedback }) {
  const actions = await readActions(input);
  const build = await readBuild(project, site, entry);
  const output = path.resolve(out);
  const scratch = await mkdtemp(path.join(path.dirname(output), '.godotrecord-'));
  const temporary = path.join(scratch, 'capture.sqlite');
  let database;
  try {
    database = new DatabaseSync(temporary);
    const pageSize = 4096;
    database.exec(`PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;
      PRAGMA page_size=${pageSize}; PRAGMA max_page_count=${MAX_PLAYTEST_FILE_BYTES / pageSize};`);
    const report = await withPreview(site, build, async (page, run) => {
      const { target, contract, initial, identity, releaseContext } = run;
      const header = { ...build.header, buildKey: build.header.compiled.buildKey, artifactId: build.header.compiled.artifactId,
        releaseId: target.releaseId, descriptorHash: target.descriptorSha256, candidateId: target.candidateId,
        sourceRevision: 0, recordingRun: identity, contract, initial,
        compiled: { ...build.header.compiled, releaseContext } };
      const archive = PlaytestArchive.create(adaptDatabase(database), header);
      archive.setProject(build.source);
      await writeRuntime(archive, site, target);
      const [sha256] = header.packs;
      await archive.addAsset({ path: 'packs/' + sha256 + '.pck', sha256, bytes: build.loadPack() });
      await page.exposeBinding('commitPlaytestFrames', ({ frame }, frames) => {
        if (frame !== page.mainFrame()) throw Error('Only the playtest host can commit frames');
        return archive.append('original', frames);
      });
      await page.evaluate(() => globalThis.godotPlaytestCLI.beginRecording());
      await page.frameLocator('#viewport iframe').locator('canvas').focus();
      const through = () => page.evaluate(() => globalThis.godotPlaytestCLI.recordingThrough());
      const wait = (start, steps) => page.waitForFunction(step => globalThis.godotPlaytestCLI.recordingThrough() >= step,
        start + steps, { timeout: 7_000 + Math.ceil(steps * 1000 / contract.tickRate) });
      for (const { key, holdSteps, waitSteps } of actions) {
        const start = await through();
        await page.keyboard.down(key);
        try { await wait(start, holdSteps); } finally { await page.keyboard.up(key); }
        await wait(await through(), waitSteps);
      }
      const capture = await page.evaluate(() => globalThis.godotPlaytestCLI.endRecording());
      if (capture.reason !== 'complete' || capture.observedThrough !== capture.committedThrough || !capture.committedThrough)
        throw Error('Playtest recording did not commit a complete prefix: ' + JSON.stringify(capture));
      archive.finish('original', 'complete');
      if (feedback) archive.addObservation('original', capture.committedThrough, 'feedback', { text: feedback });
      await archive.validatePortable({ assetsAlreadyVerified: true });
      const sourceTimelineSha256 = await archive.timelineDigest('original', capture.committedThrough);
      return { ok: true, out: output, buildKey: header.buildKey, artifactId: header.artifactId, releaseId: header.releaseId,
        run: identity, committedThrough: capture.committedThrough, sourceTimelineSha256 };
    });
    database.close();
    database = undefined;
    if ((await stat(temporary)).size > MAX_PLAYTEST_FILE_BYTES) throw Error('Playtest archive exceeds its byte budget');
    await link(temporary, output);
    return report;
  } finally {
    database?.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function verifyPlaytest(archive, preview, { timeline = 'original', step, single, timeout = 90_000,
  candidate, site, entry, assertion, preserveThrough = 0 }) {
  const track = archive.paths().find(item => item.id === timeline);
  const through = step ?? track?.through;
  if (!track || !Number.isSafeInteger(through) || through < 1 || through > track.through)
    throw Error('Replay step is outside the committed timeline');
  if (candidate && (through !== track.through || archive.header.contract.assertions[assertion] !== 'target'
    || !Number.isSafeInteger(preserveThrough) || preserveThrough < 0 || preserveThrough > through))
    throw Error('Candidate verification requires the full source timeline, a declared target assertion and a valid preserved prefix');
  const { header } = archive;
  const readFrames = (first, last) => archive.frames(timeline, first, last);
  const execute = (root, input, options) => withPreview(root, { ...input, readFrames }, async (page, run) => {
    const result = await page.evaluate(({ header, steps, through, options }) =>
      globalThis.godotPlaytestCLI.replay(header, steps, through, options),
    { header, steps: track.through, through, options: { timeout, single, ...options } });
    return { ...result, run: run.identity, releaseId: run.target.releaseId,
      buildKey: input.header.compiled.buildKey, artifactId: input.header.compiled.artifactId };
  });
  const original = await execute(preview, { header, archived: true,
    loadPack: async sha => (await archive.asset('packs/' + sha + '.pck')).bytes });
  const verified = original.event.kind === 'parked' && original.event.step === through;
  const sourceTimelineSha256 = await archive.timelineDigest(timeline, through);
  const report = { ok: verified, sourceTimelineSha256, timeline, through, original };
  if (!verified || !candidate) return report;
  const build = await readBuild(candidate, site, entry);
  const compared = await execute(site, build, { candidate: { assertion, preserveThrough } });
  return { ...report, ok: compared.comparison?.passed === true, candidate: compared };
}
