import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEngineIdentity, nativeEngineIdentityInputs } from '@godot-js/engine/identities';
import { digest, nativeReleaseFixture, sealRelease } from '../../packages/engine/test/fixtures/native-release.mjs';
import { buildKit, prepareStarter, stageSite } from './build.mjs';
import { validateSite } from './site.mjs';

test('build CLI runs its entry point and rejects missing arguments', () => {
  const result = spawnSync(process.execPath, [path.join(import.meta.dirname, 'build.mjs')], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage: .*build.mjs/);
});

// Sealed synthetic data exercises packaging only. No browser or engine runs.
async function fixture(t, changeTemplate = () => {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'agent kit #'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const site = path.join(directory, 'site');
  const game = path.join(directory, 'game');
  const { manifest: release, files } = await nativeReleaseFixture();
  release.engine.version = '4.8.stable';
  release.runtimeProfile = release.profile = 'full-engine-v1';
  release.runtimeAbi = { protocolVersion: 2, host: 1, audio: 1, presentation: 1, lifecycle: 1,
    observation: 1, gameProbe: 1, inputScript: 1 };
  release.execution.lifecycleAbi = 1;
  release.engineId = await createEngineIdentity(nativeEngineIdentityInputs(release));
  sealRelease(release);
  const template = {
    schemaVersion: 4, runtime: 'engine', engineProfile: release.runtimeProfile,
    launch: { kind: 'script', module: 'res://src/start.ts', export: 'start' },
    files: { '/project.godot': 'config_version=5\n', '/src/start.ts': 'export function start() {}', '/src/App.tsx': 'export const app = true;',
      '/src/Driver.ts': 'export default class Driver {}', '/driver.tscn': '[gd_scene format=3]', '/data.bin': [0, 255] },
  };
  changeTemplate(template);
  files.set('playtest/store-template.json', JSON.stringify(template));
  files.set('engine-release.json', JSON.stringify(release));
  files.set('preview.html', 'synthetic');
  files.set('demo-release.json', '{}');
  const entry = 'runtime.worker.js', audioWorklet = 'runtime.audio.worklet.js';
  files.set(entry, '/* worker */');
  files.set(audioWorklet, '/* audio */');
  const payloads = {};
  for (const [name, bytes] of files) {
    payloads[name] = { bytes: Buffer.byteLength(bytes), sha256: digest(bytes) };
    await mkdir(path.dirname(path.join(site, name)), { recursive: true });
    await writeFile(path.join(site, name), bytes);
  }
  const manifest = {
    schemaVersion: 3, runtimeProfile: release.runtimeProfile, engineReleaseId: release.id,
    executionModel: 'window', engineTarget: 'template_debug', payloads,
    runtime: { abi: release.runtimeAbi, executionBackend: 'worker', defaultPresentationBackend: 'direct',
      presentationBackends: ['direct'], entry, audioWorklet, assets: { [entry]: payloads[entry], [audioWorklet]: payloads[audioWorklet] } },
  };
  const save = () => writeFile(path.join(site, 'manifest.json'), JSON.stringify(manifest));
  await save();
  return { site, game, release, manifest, save };
}

test('expands a sealed Schema 4 project to a new directory including binary assets', async t => {
  const { site, game } = await fixture(t);
  await prepareStarter(site, game);
  assert.equal(await readFile(path.join(game, 'src/start.ts'), 'utf8'), 'export function start() {}');
  assert.deepEqual(await readFile(path.join(game, 'data.bin')), Buffer.from([0, 255]));
  await assert.rejects(prepareStarter(site, game), { code: 'EEXIST' });
  await assert.rejects(buildKit(site, game), { code: 'EEXIST' });
  assert.equal(await readFile(path.join(game, 'project.godot'), 'utf8'), 'config_version=5\n');
  await assert.rejects(buildKit(site, path.join(site, 'out')), /outside/);
});

test('staging drops stale preview variants and delivery metadata only in the copy', async t => {
  const { site, game } = await fixture(t);
  const staged = site + '-staged';
  const derived = ['preview.html.gz', 'preview.html.br', 'delivery-manifest.json'];
  for (const name of derived) await writeFile(path.join(site, name), '{}');
  await stageSite(site, staged);
  await prepareStarter(staged, game);
  for (const name of derived) {
    await assert.rejects(readFile(path.join(staged, name)), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(site, name), 'utf8'), '{}');
  }
});

test('rejects mismatched ABI, release ID, SDK payloads and a different engine version', async t => {
  const { site, manifest, release, save } = await fixture(t);
  manifest.runtime.abi.inputScript = 0;
  await save();
  await assert.rejects(validateSite(site), /Input Script/);
  manifest.runtime.abi.inputScript = 1;
  manifest.engineReleaseId = '0'.repeat(64);
  await save();
  await assert.rejects(validateSite(site), /E_WORKER_RELEASE_SITE/);
  manifest.engineReleaseId = release.id;
  delete manifest.payloads['.playground/vendor.js'];
  await save();
  await assert.rejects(validateSite(site), /vendor.js/);
  release.engine.version = '4.6.1.stable';
  await writeFile(path.join(site, 'engine-release.json'), JSON.stringify(release));
  await assert.rejects(validateSite(site), /4\.6\.1\.stable/);
});

test('rejects altered, missing or symlinked hidden files before writing a game', async t => {
  const { site, game } = await fixture(t);
  const vendor = path.join(site, '.playground/vendor.js');
  await writeFile(vendor, 'changed');
  await assert.rejects(prepareStarter(site, game), /vendor.js/);
  await rm(vendor);
  await assert.rejects(prepareStarter(site, game), /vendor.js/);
  await symlink('vendor.development.js', vendor);
  await assert.rejects(prepareStarter(site, game), /E_SITE_SYMLINK/);
});

test('a failed build from a read-only site preserves the error and removes staged files', async t => {
  const { site, game, release } = await fixture(t);
  const hidden = path.join(site, '.playground');
  release.engine.version = '4.6.1.stable';
  await writeFile(path.join(site, 'engine-release.json'), JSON.stringify(release));
  await chmod(hidden, 0o500);
  try {
    await assert.rejects(buildKit(site, game), /4\.6\.1\.stable/);
    await assert.rejects(readFile(game), { code: 'ENOENT' });
  } finally { await chmod(hidden, 0o700); }
});

test('rejects other templates and out-of-tree project paths', async t => {
  for (const [change, reason] of [
    [p => { p.engineProfile = 'engine-2d-v1'; }, /Store Jump template/],
    [p => { p.schemaVersion = 3; }, /Schema 4/],
    [p => { p.launch.export = 'default'; }, /Store Jump entry/],
    [p => { p.files['/../outside'] = 'x'; }, /Invalid path/],
  ]) {
    const { site, game } = await fixture(t, change);
    await assert.rejects(prepareStarter(site, game), reason);
    await assert.rejects(readFile(path.join(game, '../outside')), { code: 'ENOENT' });
  }
});

test('a site with the old standalone controller cannot become the game SDK starter', async t => {
  const { site, game } = await fixture(t, template => { template.files['/src/Playtest.ts'] = 'export {}'; });
  await assert.rejects(prepareStarter(site, game), /game SDK/);
});
