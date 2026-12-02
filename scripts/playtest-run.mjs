import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { link, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createStaticServer } from '../apps/playground/scripts/serve.mjs';
import { MAX_PLAYTEST_FILE_BYTES, PLAYTEST_EXTENSION, PlaytestArchive, playtestRuntimeAssets } from '../packages/engine/dist/playtest/archive.js';
import { MAX_PLAYTEST_STEPS } from '../packages/engine/dist/playtest/game.js';
import { snapshotFiles } from '../packages/project-tools/dist/build-plan.js';
import { compileProject, compileResultMetadata } from '../packages/project-tools/dist/compiler.js';
import { prepareNodeProject } from '../packages/project-tools/dist/node/compiler.js';
import { resolveBrowserExecutable } from './test/browser-launch.mjs';

const app = new URL('../apps/playground/', import.meta.url);
const requirePlayground = createRequire(new URL('package.json', app));
const { build } = requirePlayground('esbuild');
const origin = server => 'http://127.0.0.1:' + server.address().port;
const json = (response, value) => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const close = server => new Promise(resolve => server.close(resolve));

async function withPreview(site, input, execute, browser) {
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
        else {
          const bytes = await input.loadPack(pack[1]);
          response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(bytes);
        }
      }
    } catch (error) { response.writeHead(422).end(String(error)); }
  });
  const preview = createStaticServer(site);
  let ownedBrowser;
  let context;
  let page;
  try {
    await Promise.all([listen(viewer), listen(preview)]);
    if (!browser) {
      const { chromium } = requirePlayground('playwright');
      const { executablePath } = resolveBrowserExecutable(chromium, 'chromium');
      ownedBrowser = await chromium.launch({ executablePath, headless: true,
        args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
    }
    const chromium = browser ?? ownedBrowser;
    context = await chromium.newContext({ viewport: { width: 1000, height: 600 },
      ...(input.archived ? { serviceWorkers: 'block' } : {}) });
    const externalOrigins = new Set();
    if (input.archived) {
      const roots = [origin(viewer) + '/', origin(preview) + '/', 'blob:'];
      await context.route('**/*', route => {
        const url = route.request().url();
        if (roots.some(root => url.startsWith(root))) return route.continue();
        externalOrigins.add(new URL(url).origin);
        return route.abort();
      });
    }
    page = await context.newPage();
    await page.goto(origin(viewer));
    await page.waitForFunction(() => globalThis.godotPlaytestCLI, undefined, { timeout: 10_000 });
    const run = await page.evaluate(({ root, archived, capture }) => globalThis.godotPlaytestCLI.open(root, archived, capture),
      { root: origin(preview) + '/', archived: !!input.archived, capture: input.capture === true });
    const result = await execute(page, run);
    return input.archived ? { ...result, externalOrigins: [...externalOrigins] } : result;
  } finally {
    await page?.evaluate(() => globalThis.godotPlaytestCLI?.close()).catch(() => {});
    try { await context?.close(); }
    finally { await Promise.all([ownedBrowser?.close(), close(viewer), close(preview)]); }
  }
}

async function readBuild(project, site, entry, captureSource = false) {
  const request = await prepareNodeProject({ project, release: path.join(site, 'engine-release.json'),
    ...(entry ? { launch: { kind: 'script', module: entry, export: 'start' } } : {}) },
  { skipPlaytestOutputs: true });
  let source;
  try {
    if (request.plan.compatibility) throw Error('Use a Godot directory or a schema 4 project with an explicit playtest startup');
    if (captureSource) source = JSON.stringify({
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
  const { actions } = JSON.parse(await readFile(filename, 'utf8'));
  if (!Array.isArray(actions) || !actions.length) throw Error('Expected a nonempty input script');
  let steps = 0;
  return actions.map(({ key, holdSteps, waitSteps = 1 }) => {
    if (typeof key !== 'string' || !key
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

export async function recordPlaytest(project, { site, entry, input, out, feedback, schemaVersion, allowVersion2Writes }) {
  const actions = await readActions(input);
  const build = await readBuild(project, site, entry, true);
  const output = path.resolve(out);
  const scratch = await mkdtemp(path.join(path.dirname(output), PLAYTEST_EXTENSION + '-'));
  const temporary = path.join(scratch, 'capture.sqlite');
  let database;
  try {
    database = new DatabaseSync(temporary);
    const pageSize = 4096;
    database.exec(`PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;
      PRAGMA page_size=${pageSize}; PRAGMA max_page_count=${MAX_PLAYTEST_FILE_BYTES / pageSize};`);
    const report = await withPreview(site, { ...build, capture: true }, async (page, run) => {
      const { target, contract, initial, identity, releaseContext } = run;
      const header = { ...build.header, buildKey: build.header.compiled.buildKey, artifactId: build.header.compiled.artifactId,
        releaseId: target.releaseId, descriptorHash: target.descriptorSha256, candidateId: target.candidateId,
        sourceRevision: 0, recordingRun: identity, contract, initial,
        compiled: { ...build.header.compiled, releaseContext } };
      const archive = PlaytestArchive.create(adaptDatabase(database), header, { schemaVersion, allowVersion2Writes });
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
        await page.keyboard.down(key);
        try { await wait(await through(), holdSteps); } finally { await page.keyboard.up(key); }
        await wait(await through(), waitSteps);
      }
      const capture = await page.evaluate(() => globalThis.godotPlaytestCLI.endRecording());
      if (capture.reason !== 'complete' || capture.observedThrough !== capture.committedThrough || !capture.committedThrough)
        throw Error('Playtest recording did not commit a complete prefix: ' + JSON.stringify(capture));
      archive.finish('original', 'complete');
      if (feedback) archive.addObservation('original', capture.committedThrough, 'feedback', { text: feedback });
      await archive.validatePortable({ assetsAlreadyVerified: true });
      const sourceTimelineSha256 = await archive.timelineDigest('original', capture.committedThrough);
      return { ok: true, out: output, schemaVersion: archive.schemaVersion, buildKey: header.buildKey, artifactId: header.artifactId, releaseId: header.releaseId,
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
  candidate, site, entry, assertion, preserveThrough = 0, browser }) {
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
  }, browser);
  const original = await execute(preview, { header, archived: true,
    loadPack: sha => readFile(path.join(preview, 'packs', sha + '.pck')) });
  const verified = original.event.kind === 'parked' && original.event.step === through;
  const sourceTimelineSha256 = await archive.timelineDigest(timeline, through);
  const report = { ok: verified, sourceTimelineSha256, timeline, through, original };
  if (!verified || !candidate) return report;
  const build = await readBuild(candidate, site, entry);
  const compared = await execute(site, build, { candidate: { assertion, preserveThrough } });
  return { ...report, ok: compared.comparison?.passed === true, candidate: compared };
}
