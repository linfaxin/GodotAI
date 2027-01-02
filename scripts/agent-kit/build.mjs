#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { playtestRuntimeAssets } from '@godot-js/engine/playtest/archive';
import { readProjectDocument } from '@godot-js/project-tools/project-document';
import { collectManifestPayloads } from '../../apps/playground/scripts/profile-resources.mjs';
import { invalidateSiteDelivery } from '../../apps/playground/scripts/site-delivery-state.mjs';
import { requirePlaytestDependency } from '../playtest-browser-build.mjs';
import { validateStoreTarget } from '../test/store-parity-plan.mjs';
import { buildPublisher } from '../build-studio-publisher.cjs';
import { writeNotices } from './notices.mjs';
import { validateSite } from './site.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const run = (cwd, command, args) => execFileSync(command, args, {
  cwd, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, NODE_PATH: '' },
});

// A sealed source may be read-only. Create writable staging directories for
// clean removal on failure, without following links out of the site.
async function copyTree(source, target) {
  await mkdir(target);
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name), to = path.join(target, entry.name);
    if (entry.isDirectory()) await copyTree(from, to);
    else if (entry.isFile()) await copyFile(from, to);
    else throw Error('Expected a regular file or directory: ' + from);
  }
}

export async function stageSite(source, target) {
  await copyTree(source, target);
  // The manifest verifies raw files, but the preview server prefers compressed variants.
  await invalidateSiteDelivery(target);
}

export async function prepareStarter(site, game) {
  const { manifest, release } = await validateSite(site);
  validateStoreTarget('full', 'release', manifest, release);
  playtestRuntimeAssets(release, manifest);
  const actual = await collectManifestPayloads(site);
  for (const name of new Set([...Object.keys(manifest.payloads), ...Object.keys(actual)])) {
    const expected = manifest.payloads[name];
    if (!expected || !actual[name] || actual[name].sha256 !== expected.sha256 || actual[name].bytes !== expected.bytes)
      throw Error('Missing, changed or unlisted site file: ' + name);
  }
  const template = JSON.parse(await readFile(path.join(site, 'playtest/store-template.json')));
  if (template.schemaVersion !== 4 || template.engineProfile !== manifest.runtimeProfile || template.project)
    throw Error('Expected the Schema 4 Store Jump template for ' + manifest.runtimeProfile);
  const { document } = await readProjectDocument(template);
  const { launch, files } = document;
  if (launch.kind !== 'script' || launch.module !== 'res://src/start.ts' || launch.export !== 'start')
    throw Error('Expected the Store Jump entry res://src/start.ts exporting start');
  if (!files['/src/App.tsx'] || !files['/src/Driver.ts'] || !files['/driver.tscn'] || files['/src/Playtest.ts'])
    throw Error('Expected a Store Jump project using the game SDK and shared Driver');
  await mkdir(game);
  for (const [name, content] of Object.entries(files)) {
    const filename = path.resolve(game, '.' + name);
    if (!filename.startsWith(path.resolve(game) + path.sep)) throw Error('Invalid template path: ' + name);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, typeof content === 'string' ? content : Buffer.from(content), { flag: 'wx' });
  }
}

async function installTools(scratch, tools) {
  // pnpm rewrites workspace: references. Install the three packed packages
  // together in a clean directory, with no links to the checkout.
  for (const name of ['engine', 'project-tools'])
    run(path.join(root, 'packages', name), 'pnpm', ['pack', '--pack-destination', scratch]);
  const playtest = path.join(scratch, 'playtest');
  run(root, process.execPath, ['scripts/build-playtest-kit.mjs', '--agent-kit', '--out', playtest]);
  buildPublisher(path.join(playtest, 'scripts/studio/publish'));
  run(playtest, 'npm', ['pack', '--ignore-scripts', '--loglevel=error', '--pack-destination', scratch]);
  const packages = (await readdir(scratch)).filter(name => name.endsWith('.tgz'));
  const overrides = { esbuild: requirePlaytestDependency('esbuild/package.json').version };
  await writeFile(path.join(scratch, 'package.json'), JSON.stringify({ private: true, overrides }));
  run(scratch, 'npm', ['install', '--ignore-scripts', '--loglevel=error', '--no-save', '--package-lock=false', '--no-audit',
    '--no-fund', '--prefer-offline', '--omit=dev', '--include=optional', ...packages]);
  await mkdir(tools);
  await rename(path.join(scratch, 'node_modules'), path.join(tools, 'node_modules'));
  for (const name of ['site.mjs', 'play.mjs'])
    await copyFile(path.join(import.meta.dirname, name), path.join(tools, name));
  for (const name of ['godotjs', 'godotai-playtest', 'godotai-studio'])
    run(tools, path.join(tools, 'node_modules/.bin', name), ['help']);
  run(tools, process.execPath, ['--input-type=module', '-e',
    "import './site.mjs'; import { transformSync } from 'esbuild'; transformSync('let x: number', { loader: 'ts' })"]);
}

async function publishArchive(out, scratch) {
  const archive = out + '.tar.gz';
  const packed = path.join(scratch, 'kit.tar.gz');
  run(path.dirname(out), 'tar', ['-czf', packed, '--', path.basename(out)]);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(packed)) hash.update(chunk);
  const checksum = hash.digest('hex') + '  ' + path.basename(archive) + '\n';
  // Neither publication may replace a previous build.
  await link(packed, archive);
  try { await writeFile(archive + '.sha256', checksum, { flag: 'wx' }); }
  catch (error) { await rm(archive); throw error; }
  return checksum;
}

export async function buildKit(site, out) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !process.versions.node.startsWith('24.'))
    throw Error('Build the kit on Linux x86_64 with Node.js 24');
  site = await realpath(site);
  const parent = await realpath(path.dirname(path.resolve(out)));
  const name = path.basename(path.resolve(out));
  if (parent === site || parent.startsWith(site + path.sep)) throw Error('Output must be outside the site');
  out = path.join(parent, name);
  const scratch = await mkdtemp(path.join(parent, '.agent-kit-'));
  try {
    await mkdir(out);
    try {
      const starter = path.join(out, 'starter');
      await mkdir(path.join(starter, 'tests'), { recursive: true });
      for (const name of ['AGENTS.md', 'tests/jump.json'])
        await copyFile(path.join(import.meta.dirname, 'starter', name), path.join(starter, name));
      const stagedSite = path.join(out, 'site');
      await copyFile(path.join(root,'scripts/studio/README.md'),path.join(out,'STUDIO.md'));
      await stageSite(site, stagedSite);
      await prepareStarter(stagedSite, path.join(starter, 'game'));
      await writeNotices(out);
      await installTools(scratch, path.join(out, 'tools'));
      // A link to npm's .bin symlink is rejected by strict tar extraction.
      const cli = await realpath(path.join(out, 'tools/node_modules/.bin/godotai-studio'));
      await symlink(path.relative(out, cli), path.join(out, 'studio'));
      const skill = 'skills/godotai/SKILL.md';
      await mkdir(path.join(out, path.dirname(skill)), { recursive: true });
      await copyFile(path.join(import.meta.dirname, skill), path.join(out, skill));
      return await publishArchive(out, scratch);
    } catch (error) { await rm(out, { recursive: true, force: true }); throw error; }
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

if (process.argv[1] === import.meta.filename) {
  const { values } = parseArgs({ options: { site: { type: 'string' }, out: { type: 'string' } } });
  if (!values.site || !values.out) throw Error('Usage: node scripts/agent-kit/build.mjs --site DIRECTORY --out NEW_DIRECTORY');
  process.stdout.write(await buildKit(values.site, values.out));
}
