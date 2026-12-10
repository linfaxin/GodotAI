import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sealSiteAcceptance } from '../../apps/playground/scripts/seal-site-acceptance.mjs';
import { digest, siteIdentity } from '../../apps/playground/scripts/site-evidence.mjs';
import { requirePlaytestDependency } from '../playtest-browser-build.mjs';
import { resolveBrowserExecutable } from './browser-launch.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const node = process.execPath;
const usage = 'pnpm test:store-parity <full|packed|2d|2d-playtest> --site DIRECTORY --out NEW_DIRECTORY [--full-results DIRECTORY]';
const readJson = async filename => JSON.parse(await readFile(filename, 'utf8'));
const writeJson = (filename, value) => writeFile(filename, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const inside = (directory, filename) => {
  const relative = path.relative(directory, filename);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
};

async function runCheck(result, out, name, command, args, options = {}) {
  process.stderr.write(`[${result.lane}] ${name}\n`);
  const log = path.join(out, name + '.log');
  const child = spawnSync(command, args, {
    cwd: options.cwd ?? root,
    env: { ...process.env, BROWSER: 'chromium', PLAYGROUND_PRESENTATION_BACKEND: 'direct',
      BROWSER_EXECUTABLE: result.browser?.executablePath, PLAYWRIGHT_CHROMIUM_EXECUTABLE: result.browser?.executablePath,
      PLAYGROUND_ACCEPTANCE_CONTEXT: undefined, ...options.env },
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  });
  await writeFile(log, `${child.stdout ?? ''}${child.stderr ?? ''}${child.error ? '\n' + child.error.message : ''}`);
  const ok = child.status === (options.exitCode ?? 0) && !child.error;
  result.checks.push({ name, ok, exitCode: child.status, signal: child.signal, log: path.basename(log) });
  if (!ok) throw Error(`${name} failed. See ${log}`);
  return child.stdout || child.stderr;
}

async function checkArchiveMismatch({ archive, cli, consumer, isolated, run }) {
  const copy = path.join(consumer, 'wrong-profile.godotrecord');
  await copyFile(archive, copy);
  const database = new DatabaseSync(copy);
  try {
    const manifest = JSON.parse(Buffer.from(database.prepare('SELECT bytes FROM assets WHERE path = ?').get('manifest.json').bytes));
    const changed = Buffer.from(JSON.stringify({ ...manifest, runtimeProfile: 'engine-2d-v1' }));
    database.prepare('UPDATE assets SET sha256 = ?, bytes = ? WHERE path = ?').run(digest(changed), changed, 'manifest.json');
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

async function checkPackedConsumer({ site, out, fullResults, release, run }) {
  const full = await readJson(path.join(fullResults, 'result.json'));
  assert.equal(full.status, 'passed', 'Full/debug checks must pass before exporting archives');
  assert.equal(full.lane, 'full');
  assert.deepEqual(full.release, release, 'Full/debug archives must use this candidate');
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
    await run('install-playtest-kit', 'npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', tarball], isolated);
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
    for (const test of checked.tests) {
      assert.equal(test.replay.source.releaseId, release.releaseId);
      assert.deepEqual(test.replay.original.externalOrigins, []);
    }
    await checkArchiveMismatch({ archive: path.join(fullResults, 'react', 'react.godotrecord'), cli, consumer, isolated, run });
    await copyFile(path.join(consumer, 'package-lock.json'), path.join(out, 'consumer-package-lock.json'));
    return { name: manifest.name, version: manifest.version, tarball: packed.filename, sha256: digest(await readFile(tarball)) };
  } finally {
    await rm(consumer, { recursive: true, force: true });
  }
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    site: { type: 'string' }, out: { type: 'string' }, 'full-results': { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) return console.log(usage);
  const [lane] = positionals;
  if (positionals.length !== 1 || !['full', 'packed', '2d', '2d-playtest'].includes(lane)
    || !values.site || !values.out || (lane === 'packed') !== Boolean(values['full-results'])) throw Error(usage);
  const site = await realpath(values.site);
  const out = path.join(await realpath(path.dirname(path.resolve(values.out))), path.basename(values.out));
  if (inside(site, out)) throw Error('Output must be outside the immutable candidate site');
  await mkdir(out);
  const result = { schemaVersion: 1, lane, status: 'failed', node: process.version, checks: [] };
  const run = (...args) => runCheck(result, out, ...args);
  const browserEnv = { PLAYGROUND_ACCEPTANCE_CONTEXT: path.join(out, 'site-preflight', 'site-start.json') };
  const browser = (name, script, ...args) => run(name, node,
    [`apps/playground/scripts/${script}`, '--site', site, '--out', path.join(out, name), ...args],
    { env: browserEnv });
  try {
    const manifest = await readJson(path.join(site, 'manifest.json'));
    const full = lane === 'full' || lane === 'packed';
    assert.equal(manifest.runtimeProfile, full ? 'full-engine-v1' : 'engine-2d-v1');
    assert.equal(manifest.engineTarget, full ? 'template_debug' : 'template_release');
    assert.equal(manifest.runtime?.executionBackend, 'worker');
    assert.equal(manifest.runtime.defaultPresentationBackend, 'direct');
    if (full) {
      assert.equal(manifest.runtime.abi.gameProbe, 1, 'Full/debug GameProbe is required');
      assert.equal(manifest.runtime.abi.inputScript, 1, 'Full/debug Input Script is required');
    } else {
      assert.equal(manifest.runtime.abi.playtest, lane === '2d-playtest' ? 1 : undefined,
        'Use distinct default 2D and --playtest build reports');
    }
    const candidate = await sealSiteAcceptance(site, path.join(out, 'site-preflight'), { begin: true });
    const { payloads, ...release } = await siteIdentity(site);
    for (const file of ['preview-playtest.html', 'preview-playtest.js']) {
      assert.equal(Object.hasOwn(payloads, file), lane !== '2d', `Unexpected candidate asset ${file}`);
    }
    assert.equal(release.siteHash, candidate.siteHash);
    result.release = release;
    const { chromium } = requirePlaytestDependency('playwright');
    const { executablePath } = resolveBrowserExecutable(chromium, 'chromium');
    const version = await run('chromium-version', executablePath, ['--version']);
    result.browser = { name: 'chromium', executablePath, version: version.trim() };

    if (lane === 'full') {
      await browser('live-store', 'browser-playtest-live.mjs');
      const live = await readJson(path.join(out, 'live-store', 'result.json'));
      assert.equal(live.status, 'passed');
      assert.equal(live.candidateId, release.candidateId);
      await browser('native', 'browser-playtest-react-test.mjs', '--native');
      await browser('react', 'browser-playtest-react-test.mjs');
      await browser('render-evidence', 'browser-playtest-render-evidence-test.mjs');
    } else if (lane === 'packed') {
      result.package = await checkPackedConsumer({ site, out, fullResults: path.resolve(values['full-results']), release, run });
    } else if (lane === '2d') {
      const filename = path.join(out, '2d-demos.json');
      await run('2d-demos', node, ['apps/playground/scripts/browser-demo-regressions-test.mjs'], { env: {
        ...browserEnv, PLAYGROUND_TEST_DIRECTORY: site, PLAYGROUND_DEMO_REGRESSIONS_REPORT: filename,
      } });
      const demos = await readJson(filename);
      assert.equal(demos.status, 'passed');
      assert.equal(demos.candidateId, release.candidateId);
    } else {
      await browser('2d-playtest', 'browser-playtest-online-test.mjs', '--project-versions');
      const online = await readJson(path.join(out, '2d-playtest', 'result.json'));
      assert.equal(online.independent.source.releaseId, release.releaseId);
      assert.equal(online.independent.outcome, 'verified');
      assert.equal(online.projectHistory.crossSession.version, 'r1');
    }
    assert.equal((await siteIdentity(site)).siteHash, release.siteHash, 'Candidate site changed during validation');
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
