#!/usr/bin/env node
import { chmod, cp, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildPlaytestBrowserEntry, buildPlaytestNativeDriver, playtestApplication, requirePlaytestDependency } from './playtest-browser-build.mjs';

const { values } = parseArgs({ options: { out: { type: 'string' }, 'agent-kit': { type: 'boolean' } } });
if (!values.out) throw Error('Expected --out NEW_DIRECTORY');
const directory = path.resolve(values.out);
const read = async url => JSON.parse(await readFile(url, 'utf8'));
const engineRoot = new URL('../packages/engine/', import.meta.url);
const engine = await read(new URL('package.json', engineRoot));
const projectTools = await read(new URL('../packages/project-tools/package.json', import.meta.url));
const playground = await read(new URL('package.json', playtestApplication));
const scripts = path.join(directory, 'scripts');
const app = path.join(directory, 'apps', 'playground');
await mkdir(directory);
try {
  await mkdir(path.join(app, 'scripts'), { recursive: true });
  await mkdir(path.join(app, 'playtest-bundles'));
  const { build } = requirePlaytestDependency('esbuild');
  const bin = path.join(scripts, 'playtest-archive.mjs');
  await build({
    entryPoints: ['playtest-archive.mjs', 'agent-kit/site.mjs'].map(name => fileURLToPath(new URL(name, import.meta.url))),
    outbase: import.meta.dirname, outdir: scripts, outExtension: { '.js': '.mjs' }, bundle: true, platform: 'node', target: 'node24', format: 'esm', packages: 'external',
    define: { 'import.meta.agentKit': String(!!values['agent-kit']) },
    external: ['../apps/playground/scripts/serve.mjs'],
    plugins: [{ name: 'bundled-engine-sdk', setup(context) {
      context.onResolve({ filter: /^@godot-js\/engine\// }, ({ path: name }) => {
        const binding = engine.exports['.' + name.slice(engine.name.length)];
        if (!binding?.import) return { errors: [{ text: 'Unknown engine SDK export ' + name }] };
        return { path: fileURLToPath(new URL(binding.import, engineRoot)) };
      });
    } }],
  });
  await chmod(bin, 0o755);
  await cp(new URL('studio/', import.meta.url), path.join(scripts, 'studio'), {
    recursive: true, filter: source => (!values['agent-kit'] || !source.endsWith('.c')) && !source.endsWith('.test.mjs') && !source.endsWith('-live.mjs'),
  });
  await mkdir(path.join(scripts, 'studio-launcher'));
  await copyFile(new URL('studio-launcher/paths.mjs', import.meta.url), path.join(scripts,'studio-launcher/paths.mjs'));
  // Standalone Studio can build the export helper on first export, as in a checkout.
  if (!values['agent-kit'])
    await copyFile(new URL('build-studio-publisher.cjs', import.meta.url), path.join(scripts, 'build-studio-publisher.cjs'));
  await chmod(path.join(scripts, 'studio/cli.mjs'), 0o755);
  await copyFile(new URL('playtest-browser-build.mjs', import.meta.url), path.join(scripts, 'playtest-browser-build.mjs'));
  for (const name of ['serve.mjs', 'playtest-player.html', 'playtest-bundle.html'])
    await copyFile(new URL('scripts/' + name, playtestApplication), path.join(app, 'scripts', name));
  await Promise.all(['cli', 'player', 'studio', 'playtest-archive.worker'].map(async name =>
    writeFile(path.join(app, 'playtest-bundles', name + '.js'), await buildPlaytestBrowserEntry(name))));
  await writeFile(path.join(app, 'playtest-bundles', 'native.js'), await buildPlaytestNativeDriver());
  const { ['@godot-js/engine']: _engine, ...compilerDependencies } = projectTools.dependencies;
  const manifest = { name: '@godot-js/playtest', version: engine.version, type: 'module', license: 'MIT',
    description: 'Controlled GodotAI playtest archives and deterministic project regression tests',
    engines: { node: '>=24' }, bin: { 'godotai-playtest': 'scripts/playtest-archive.mjs', 'godotai-studio': 'scripts/studio/cli.mjs' },
    dependencies: { ...compilerDependencies, playwright: playground.devDependencies.playwright,
      '@sqlite.org/sqlite-wasm': playground.dependencies['@sqlite.org/sqlite-wasm'] },
  };
  await writeFile(path.join(directory, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  await mkdir(path.join(directory, 'examples'));
  for (const name of ['README.md', 'examples/counter.json', 'examples/jump.json', 'examples/pointer.json'])
    await copyFile(new URL('./playtest-kit/' + name, import.meta.url), path.join(directory, name));
  await copyFile(new URL('../LICENSE', import.meta.url), path.join(directory, 'LICENSE'));
} catch (error) {
  await rm(directory, { recursive: true, force: true });
  throw error;
}
