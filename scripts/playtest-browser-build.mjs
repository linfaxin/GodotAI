import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const playtestApplication = new URL('../apps/playground/', import.meta.url);
export const requirePlaytestDependency = createRequire(new URL('package.json', playtestApplication));
const entries = {
  cli: 'src/playtest-cli.ts',
  player: 'src/playtest-bundle-player.ts',
  studio: 'src/studio-runtime.ts',
  'playtest-archive.worker': 'src/playtest-archive.worker.ts',
};

export async function buildPlaytestBrowserEntry(name) {
  if (!Object.hasOwn(entries, name)) throw Error('Unknown playtest browser entry');
  try { return await readFile(new URL('playtest-bundles/' + name + '.js', playtestApplication)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const { build } = requirePlaytestDependency('esbuild');
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(entries[name], playtestApplication))],
    bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', minify: name !== 'cli',
  });
  return outputFiles[0].contents;
}

export async function buildPlaytestNativeDriver() {
  try { return await readFile(new URL('playtest-bundles/native.js', playtestApplication)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const { build } = requirePlaytestDependency('esbuild');
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('./playtest-native-driver.ts', import.meta.url))],
    bundle: true, write: false, platform: 'neutral', format: 'cjs', target: 'es2022', external: ['godot', 'godot-jsb'],
  });
  return outputFiles[0].contents;
}
