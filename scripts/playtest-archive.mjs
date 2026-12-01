#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { copyFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  MAX_PLAYTEST_FILE_BYTES, PlaytestArchive, playtestRuntimeAssets,
} from '../packages/engine/dist/playtest/archive.js';

export async function readPlaytestArchive(filename, { extractTo } = {}) {
  const size = (await stat(filename)).size;
  if (size < 512 || size > MAX_PLAYTEST_FILE_BYTES) throw Error('Playtest file exceeds budget or is empty');
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA cache_size=-4096; BEGIN;');
    const archive = PlaytestArchive.open({
      exec(sql, ...bindings) { if (bindings.length) db.prepare(sql).run(...bindings); else db.exec(sql); },
      one(sql, ...bindings) { return db.prepare(sql).get(...bindings); },
      all(sql, ...bindings) { return db.prepare(sql).all(...bindings); },
    });
    if (extractTo === undefined) {
      await archive.validatePortable();
      return { archive, close: () => db.close() };
    }
    const extracted = await materializePlaytest(archive, extractTo);
    return { archive, extracted, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

async function materializePlaytest(archive, destination) {
  const directory = path.resolve(destination);
  await mkdir(directory);
  let assets = 0;
  try {
    await archive.validatePortable({
      async onAsset(asset) {
        const target = path.join(directory, asset.path);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, asset.bytes, { flag: 'wx' });
        assets++;
      },
    });
    await writeFile(path.join(directory, 'playtest-source.json'), JSON.stringify(archive.header, null, 2), { flag: 'wx' });
    await writeFile(path.join(directory, 'project.json'), archive.project(), { flag: 'wx' });
    return { directory, assets };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function bundlePlaytestReplay(archive, { out, timeline = 'original', step, before = 180, after = 120, previewBase, includeRuntime = false }) {
  if (!out || !previewBase || !Number.isSafeInteger(step) || step < 0)
    throw Error('bundle-replay requires --out NEW_DIR --step N --preview-base URL');
  if (archive.header.contract.checkpointVersion !== 1)
    throw Error('此归档不支持重绘原画面。请在 Playground 使用「下载回放 HTML」。');
  const root = new URL(previewBase);
  if (!(root.protocol === 'https:' || root.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(root.hostname))
    || root.username || root.password || root.search || root.hash)
    throw Error('Use HTTPS or a loopback HTTP preview root without credentials, query or fragment');
  if (!root.pathname.endsWith('/')) root.pathname += '/';
  const feedback = archive.feedbackAt(timeline, step, null).items[0];
  if (!feedback) throw Error('No saved feedback at the selected step and timeline');
  const clip = await archive.excerpt({ path: timeline, feedback, before, after });
  const { releaseId, candidateId, descriptorHash, buildKey, artifactId, sourceRevision, artifactSet, packs, compiled } = archive.header;
  const { releaseRoot: _originalRoot, ...releaseContext } = compiled.releaseContext ?? {};
  const { generation: _originalGeneration, ...manifest } = compiled;
  const launch = { version: 1, previewBase: root.href,
    releaseId, candidateId, descriptorHash, buildKey, artifactId, sourceRevision, packs,
    ...(artifactSet ? { artifactSet } : {}), compiled: { ...manifest, releaseContext } };
  const application = new URL('../apps/playground/', import.meta.url);
  const { build } = createRequire(new URL('package.json', application))('esbuild');
  const directory = path.resolve(out);
  await mkdir(directory);
  try {
    const player = path.join(directory, 'player');
    await mkdir(path.join(player, 'packs'), { recursive: true });
    await copyFile(new URL('scripts/playtest-bundle.html', application), path.join(player, 'index.html'));
    await writeFile(path.join(player, 'launch.json'), JSON.stringify(launch));
    await writeFile(path.join(player, 'clip.json'), JSON.stringify(clip));
    await build({ entryPoints: [fileURLToPath(new URL('src/playtest-bundle-player.ts', application))],
      outfile: path.join(player, 'player.js'), bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true });
    for (const sha of packs) {
      const name = 'packs/' + sha + '.pck';
      await writeFile(path.join(player, name), (await archive.asset(name)).bytes);
    }
    if (includeRuntime) {
      const preview = path.join(directory, 'preview');
      const descriptor = await archive.asset('engine-release.json');
      const site = await archive.asset('manifest.json');
      const decode = new TextDecoder();
      const runtime = playtestRuntimeAssets(JSON.parse(decode.decode(descriptor.bytes)), JSON.parse(decode.decode(site.bytes)));
      await mkdir(preview);
      await writeFile(path.join(preview, descriptor.path), descriptor.bytes);
      await writeFile(path.join(preview, site.path), site.bytes);
      for (const { path: name } of runtime) {
        const target = path.join(preview, name);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, (await archive.asset(name)).bytes);
      }
    }
    return { directory, player: path.join(directory, 'player'), previewBase: root.href,
      ...(includeRuntime ? { preview: path.join(directory, 'preview') } : {}), range: clip.range };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [operation, filename, ...args] = process.argv.slice(2);
  const [timeline, from, to] = args;
  if (!filename || !['inspect', 'frames', 'observations', 'materialize', 'bundle-replay'].includes(operation))
    throw Error('Usage: node scripts/playtest-archive.mjs <inspect|frames|observations|materialize> <file> [path or destination] [first] [last]\n'
      + '       node scripts/playtest-archive.mjs bundle-replay <file> --out NEW_DIR --step N --preview-base URL [--timeline original] [--before 180] [--after 120] [--include-runtime]');
  if (operation === 'materialize' && !timeline) throw Error('Choose a new destination directory');
  const { archive, close, extracted } = await readPlaytestArchive(filename,
    operation === 'materialize' ? { extractTo: timeline } : undefined);
  try {
    let result;
    if (operation === 'inspect') result = { header: archive.header, paths: archive.paths(), assets: archive.assetEntries() };
    else if (operation === 'bundle-replay') {
      const { values } = parseArgs({ args, options: {
        out: { type: 'string' }, step: { type: 'string' }, timeline: { type: 'string', default: 'original' },
        before: { type: 'string', default: '180' }, after: { type: 'string', default: '120' },
        'preview-base': { type: 'string' }, 'include-runtime': { type: 'boolean', default: false },
      } });
      for (const key of ['step', 'before', 'after'])
        if (!/^\d+$/.test(values[key] ?? '')) throw Error('Expected a nonnegative integer for --' + key);
      result = await bundlePlaytestReplay(archive, { out: values.out, timeline: values.timeline,
        previewBase: values['preview-base'], includeRuntime: values['include-runtime'],
        step: Number(values.step), before: Number(values.before), after: Number(values.after) });
    }
    else if (operation === 'frames') result = archive.frames(timeline, Number(from), Number(to ?? from));
    else if (operation === 'observations') result = archive.observations(timeline, Number(from ?? 0));
    else result = extracted;
    console.log(JSON.stringify(result, null, 2));
  } finally { close(); }
}
