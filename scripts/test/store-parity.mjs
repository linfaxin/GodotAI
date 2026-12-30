import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sealSiteAcceptance } from '../../apps/playground/scripts/seal-site-acceptance.mjs';
import { digest, siteIdentity } from '../../apps/playground/scripts/site-evidence.mjs';
import { requirePlaytestDependency } from '../playtest-browser-build.mjs';
import { requireFullResults, storeBrowserPlan, validateStorePayloads, validateStoreTarget } from './store-parity-plan.mjs';
import { resolveBrowserExecutable } from './browser-launch.mjs';

import { verifyStoreRecords, verifyPlayerRecords } from './store-parity-records.mjs';
import { aggregateStoreResults, archiveHashes, checkBrowserReport, checkDevice, machineEvidence, playerEvidence,
  readStoreSuite, storeSources, suiteEvidence } from './store-parity-evidence.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const node = process.execPath;
const usage = 'pnpm test:store-parity <full|packed|2d|2d-playtest> --site DIRECTORY --out NEW_DIRECTORY [--full-results DIRECTORY] [--suite release|physics|performance|extended] [--historical-archive FILE] [--device INVENTORY_ID]\n'
  + 'pnpm test:store-parity player --site DIRECTORY --full-results RELEASE_DIRECTORY --out NEW_DIRECTORY --device INVENTORY_ID\n'
  + 'pnpm test:store-parity aggregate --results ROOT --out NEW_DIRECTORY';
const readJson = async filename => JSON.parse(await readFile(filename, 'utf8'));
const writeJson = (filename, value) => writeFile(filename, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const inside = (directory, filename) => {
  const relative = path.relative(directory, filename);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
};

async function runCheck(result, out, name, command, args, options = {}) {
  process.stderr.write(`[${result.lane}] ${name}\n`);
  const log = path.join(out, name + '.log');
  const started = performance.now();
  const child = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    env: { ...process.env, BROWSER: 'chromium', PLAYGROUND_PRESENTATION_BACKEND: 'direct',
      BROWSER_EXECUTABLE: result.browser?.executablePath, PLAYWRIGHT_CHROMIUM_EXECUTABLE: result.browser?.executablePath,
      PLAYGROUND_ACCEPTANCE_CONTEXT: undefined, ...options.env },
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  const text = `${child.stdout ?? ''}${child.stderr ?? ''}${child.error ? '\n' + child.error.message : ''}`;
  await writeFile(log, text);
  const expectedExit = options.exitCode ?? 0;
  const executed = !child.error && child.status !== null;
  const ok = executed && child.status === expectedExit && child.signal === null;
  const check = { name, ok, executed, skipped:false, candidateId:result.release.candidateId, batchId:result.batchId,
    durationMs:Math.round(performance.now()-started), expectedExit, exitCode:child.status, signal:child.signal,
    log:path.basename(log), logSha256:digest(text) };
  result.checks.push(check);
  if (ok && name === 'reject-mismatched-archive') {
    const rejection = JSON.parse(child.stdout || child.stderr);
    check.observedCode = rejection.code;
    await writeJson(path.join(out, 'reject-mismatched-archive.json'), rejection);
  }
  if (!ok) throw Error(`${name} failed. See ${log}`);
  return child.stdout || child.stderr;
}

async function checkArchiveMismatch({ archive, cli, consumer, isolated, run }) {
  const copy = path.join(consumer, 'wrong-profile.godotrecord');
  await copyFile(archive, copy);
  const database = new DatabaseSync(copy);
  try {
    const asset = database.prepare('SELECT encoding,bytes FROM assets WHERE path = ?').get('manifest.json');
    const manifest = JSON.parse(Buffer.from(asset.encoding === 'zlib' ? inflateSync(asset.bytes) : asset.bytes));
    const changed = Buffer.from(JSON.stringify({ ...manifest, runtimeProfile: 'engine-2d-v1' }));
    database.prepare('UPDATE assets SET sha256 = ?, encoding = ?, raw_size = ?, bytes = ? WHERE path = ?').run(digest(changed), 'raw', changed.length, changed, 'manifest.json');
  } finally {
    database.close();
  }
  const offline = { ...isolated, env: { ...isolated.env, BROWSER_EXECUTABLE: path.join(consumer, 'no-browser') } };
  const query = async (name, file) => JSON.parse(await run(name, node, [cli, 'frame', 'query', file,
    '--timeline', 'original', '--step', '1', '--field', '/count'], offline));
  const recorded = await query('query-original-archive', archive);
  assert.equal(recorded.ok, true);
  assert.equal(recorded.found, true);
  assert.deepEqual(await query('query-mismatched-archive', copy), recorded);
  const rejected = JSON.parse(await run('reject-mismatched-archive', node, [cli, 'verify', copy,
    '--timeline', 'original'], { ...offline, exitCode: 1 }));
  assert.equal(rejected.code, 'corrupt_asset');
}

async function checkPackedConsumer({ site, out, fullResults, result, run }) {
  const { release } = result;
  const full = await readStoreSuite(fullResults, 'full', 'release');
  assert.deepEqual(full.source, result.source);
  result.archives = archiveHashes(full);
  result.fullBatchId = full.batchId;
  requireFullResults(full, release);
  await verifyStoreRecords(fullResults, full);
  await run('sdk-pack-consumers', node, ['--test', 'packages/engine/test/packed-consumer.test.mjs',
    'packages/project-tools/test/packed-consumer.test.mjs']);
  const kit = path.join(out, 'kit');
  await run('build-playtest-kit', node, ['scripts/build-playtest-kit.mjs', '--out', kit]);
  const [packed] = JSON.parse(await run('pack-playtest-kit', 'npm', ['pack', '--json', '--ignore-scripts',
    '--pack-destination', out], { cwd: kit }));
  const tarball = path.join(out, packed.filename);
  const consumer = await mkdtemp(path.join(tmpdir(), 'godotai-store-consumer-'));
  const isolated = { cwd: consumer, env: { NODE_PATH: undefined, npm_config_update_notifier: 'false' } };
  try {
    await writeJson(path.join(consumer, 'package.json'), { name: 'godotai-store-consumer', private: true });
    await run('install-playtest-kit', 'npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=true', tarball], isolated);
    const packageRoot = path.join(consumer, 'node_modules', '@godot-js', 'playtest');
    const manifest = await readJson(path.join(packageRoot, 'package.json'));
    const cli = await realpath(path.join(packageRoot, manifest.bin['godotai-playtest']));
    assert(inside(await realpath(consumer), cli), 'Playtest CLI must resolve inside the isolated installation');
    const command = async (name, ...args) => JSON.parse(await run(name, node, [cli, ...args], isolated));
    const tests = [];
    for (const renderer of ['native', 'react']) {
      const archive = path.join(fullResults, renderer, renderer + '.godotrecord');
      const source = await command(`inspect-${renderer}`, 'inspect', archive);
      assert.equal(source.header.releaseId, release.releaseId);
      assert.equal(source.header.descriptorHash, release.descriptorHash);
      assert.equal(source.header.candidateId, release.candidateId);
      const replay = await command(`replay-${renderer}`, 'verify', archive, '--timeline', 'original');
      assert.equal(replay.ok, true);
      assert.equal(replay.through, source.paths.find(item => item.id === 'original').through);
      assert.deepEqual(replay.original.externalOrigins, []);
      await command(`materialize-${renderer}`, 'materialize', archive, renderer);
      tests.push({ name: renderer, project: `${renderer}/project.json`, input: 'counter-input.json', checks: [
        { at: 0, field: '/store/count', equals: 0 },
        { at: 'last', field: '/store/count', equals: 1 },
        { at: 'last', field: '/assertions/counted', equals: true },
      ] });
    }
    await writeJson(path.join(consumer, 'counter-input.json'), { actions: [{ key: 'Space', holdSteps: 3, waitSteps: 5 }] });
    await writeJson(path.join(consumer, 'project-tests.json'), { version: 1, tests });
    const checked = await command('rebuild-installed-projects', 'test', 'project-tests.json', '--site', site,
      '--out', path.join(out, 'project-tests'));
    assert.equal(checked.ok, true);
    assert.equal(checked.tests.length, tests.length);
    for (const test of checked.tests) {
      assert.equal(test.replay.source.releaseId, release.releaseId);
      assert.deepEqual(test.replay.original.externalOrigins, []);
    }
    await checkArchiveMismatch({ archive: path.join(fullResults, 'react', 'react.godotrecord'), cli, consumer, isolated, run });
    const examples = 'packed-playtest-examples.mjs';
    await copyFile(path.join(root, 'apps/playground/scripts', examples), path.join(consumer, examples));
    await run('packed-examples', node, [examples, site, path.join(out, 'examples')], isolated);
    assert.deepEqual(archiveHashes(await readStoreSuite(fullResults, 'full', 'release')), result.archives);
    await copyFile(path.join(consumer, 'package-lock.json'), path.join(out, 'consumer-package-lock.json'));
    return { name: manifest.name, version: manifest.version, tarball: packed.filename, sha256: digest(await readFile(tarball)) };
  } finally {
    await rm(consumer, { recursive: true, force: true });
  }
}

async function player(site, out, results, machine) {
  const result = { schemaVersion:2, lane:'player', machine, status:'failed', checks:[] };
  try {
    const { payloads, ...release } = await siteIdentity(site);
    const lane = release.profile === 'full-engine-v1' ? 'full' : '2d-playtest';
    const source = await readStoreSuite(results, lane, 'release');
    assert.deepEqual(source.release, release);
    checkDevice(source.machine, machine);
    Object.assign(result, { release, source:source.source, batchId:source.batchId, archives:archiveHashes(source) });
    for (const renderer of ['native','react']) {
      await runCheck(result, out, renderer, node, ['apps/playground/scripts/browser-playtest-player-test.mjs',
        '--archive', path.join(results, renderer, renderer + '.godotrecord'), '--site', site,
        '--out', path.join(out, renderer), '--review']);
    }
    result.artifacts = await playerEvidence(out, result, source);
    await verifyPlayerRecords(out, results, release);
    assert.equal((await siteIdentity(site)).siteHash, release.siteHash);
    result.status = 'passed';
  } catch (error) {
    result.error = error.message;
    throw error;
  } finally {
    await writeJson(path.join(out, 'result.json'), result);
  }
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    results: { type:'string' }, 'historical-archive':{ type:'string' }, device:{ type:'string' },
    suite: { type: 'string', default: 'release' }, site: { type: 'string' }, out: { type: 'string' }, 'full-results': { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  const [lane] = positionals;
  if (positionals.length !== 1 || !values.out) throw Error(usage);
  if (values['historical-archive'] && values.suite !== 'extended') throw Error(usage);
  if (lane === 'aggregate') {
    if (!values.results || values.site || values['full-results'] || values.suite !== 'release') throw Error(usage);
    const root = await realpath(values.results);
    await mkdir(values.out);
    const result = { schemaVersion:2, lane, status:'failed' };
    try {
      Object.assign(result, await aggregateStoreResults(root), { status:'passed' });
    } catch (error) {
      result.error = error.message;
      throw error;
    } finally {
      await writeJson(path.join(values.out, 'result.json'), result);
    }
    return console.log(JSON.stringify({ lane, status:result.status, suites:Object.keys(result.suites) }));
  }
  if (!['full', 'packed', '2d', '2d-playtest', 'player'].includes(lane) || !values.site || values.results
    || (lane === 'player' && values.suite !== 'release')
    || (lane === 'packed' || lane === 'player') !== Boolean(values['full-results'])) throw Error(usage);
  const site = await realpath(values.site);
  const out = path.join(await realpath(path.dirname(path.resolve(values.out))), path.basename(values.out));
  if (inside(site, out)) throw Error('Output must be outside the immutable candidate site');
  await mkdir(out);
  const suite = values.suite;
  const machine = machineEvidence(values.device ?? process.env.STORE_PARITY_DEVICE_ID);
  if (lane === 'player') return player(site, out, await realpath(values['full-results']), machine);
  const result = { schemaVersion:2, lane, suite, machine, status:'failed', node:process.version, checks:[] };
  const run = (...args) => runCheck(result, out, ...args);
  const browserEnv = { PLAYGROUND_ACCEPTANCE_CONTEXT: path.join(out, 'site-preflight', 'site-start.json') };
  const browser = (name, script, ...args) => run(name, node,
    [`apps/playground/scripts/${script}`, '--site', site, '--out', path.join(out, name), ...args],
    { env: browserEnv });
  try {
    const manifest = await readJson(path.join(site, 'manifest.json'));
    const engine = await readJson(path.join(site, 'engine-release.json'));
    result.target = validateStoreTarget(lane, suite, manifest, engine);
    result.plan = storeBrowserPlan(lane, suite, result.target);
    const candidate = await sealSiteAcceptance(site, path.join(out, 'site-preflight'), { begin: true });
    for (const file of ['engine-release.json', 'manifest.json'])
      await copyFile(path.join(site, file), path.join(out, 'site-preflight', file));
    const { payloads, ...release } = await siteIdentity(site);
    result.templates = validateStorePayloads(result.target, manifest.payloads, payloads);
    for (const name of result.templates) {
      const project = await readJson(path.join(site, 'playtest', name + '.json'));
      assert.equal(project.engineProfile, result.target.profile, 'Wrong profile for ' + name);
    }
    assert.equal(release.siteHash, candidate.siteHash);
    result.release = release;
    result.batchId = candidate.acceptanceBatchId;
    result.source = storeSources(engine.build, (await readJson(browserEnv.PLAYGROUND_ACCEPTANCE_CONTEXT)).testSources);
    const { chromium } = requirePlaytestDependency('playwright');
    const { executablePath } = resolveBrowserExecutable(chromium, 'chromium');
    const version = await run('chromium-version', executablePath, ['--version']);
    result.browser = { name: 'chromium', executablePath, version: version.trim() };

    // Run each independent renderer/fixture even when one misses its budget.
    const failures = [];
    for (const { name, script, args } of result.plan) {
      try {
        if (name === 'archive-version') {
          const historical = values['historical-archive'];
          if (!historical) throw Error('Extended requires --historical-archive from a different runtime release');
          const copy = path.join(out, name, 'historical.godotrecord');
          await mkdir(path.dirname(copy));
          await copyFile(historical, copy);
          await browser(name, script, ...args, '--archive', copy);
        } else if (name === 'player-pointer') {
          await browser(name, script, ...args, '--archive', path.join(out, 'pointer', 'pointer.godotrecord'));
        } else await browser(name, script, ...args);
        if (name === 'live-store') checkBrowserReport(name, await readJson(path.join(out, name, 'result.json')), result);
      } catch (error) {
        failures.push(error.message);
      }
    }
    if (failures.length) throw Error(failures.join('\n'));
    if (lane === 'packed') {
      result.package = await checkPackedConsumer({ site, out, fullResults: path.resolve(values['full-results']), result, run });
    } else if (lane === '2d') {
      const filename = path.join(out, '2d-demos.json');
      await run('2d-demos', node, ['apps/playground/scripts/browser-demo-regressions-test.mjs'], { env: {
        ...browserEnv, PLAYGROUND_TEST_DIRECTORY: site, PLAYGROUND_DEMO_REGRESSIONS_REPORT: filename,
      } });
      const demos = await readJson(filename);
      assert.equal(demos.status, 'passed');
      assert.equal(demos.candidateId, release.candidateId);
    } else if (lane === '2d-playtest' && suite === 'release') {
      const online = await readJson(path.join(out, '2d-playtest', 'result.json'));
      assert.equal(online.independent.source.releaseId, release.releaseId);
      assert.equal(online.independent.outcome, 'verified');
      assert.equal(online.projectHistory.crossSession.version, 'r1');
    }
    assert.equal((await siteIdentity(site)).siteHash, release.siteHash, 'Candidate site changed during validation');
    result.artifacts = await suiteEvidence(out, result);
    await verifyStoreRecords(out, result);
    result.status = 'passed';
  } catch (error) {
    result.error = error.message;
    throw error;
  } finally {
    await writeJson(path.join(out, 'result.json'), result);
  }
  console.log(JSON.stringify({ status: result.status, lane, checks: result.checks.length, release: result.release }));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
