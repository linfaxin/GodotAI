import { readFile } from 'node:fs/promises';
import path from 'node:path';

// Use the site's SDK and runtime profile, but supply the entire playable project.
export async function coinProject(site, { retain = false } = {}) {
  const { engineProfile, files } = JSON.parse(await readFile(path.join(site, 'playtest/native-template.json'), 'utf8'));
  const sdk = Object.entries(files).filter(([name]) => name.startsWith('/src/')
    && !['/src/Counter.ts', '/src/mount-counter.ts', '/src/start.ts'].includes(name));
  return {
    schemaVersion: 4, runtime: 'engine', engineProfile,
    launch: { kind: 'script', module: 'res://src/start.ts', export: 'start' },
    editor: { selected: '/src/Coin.ts', mode: 'production' },
    files: {
      ...Object.fromEntries(sdk),
      '/src/Coin.ts': await readFile(new URL('Coin.ts', import.meta.url), 'utf8'),
      '/src/start.ts': await readFile(new URL('start.ts', import.meta.url), 'utf8'),
      '/src/scenario.ts': 'export const retain = ' + retain + ';',
      '/coin.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://src/Coin.ts" id="1"]\n[node name="Coin" type="Node"]\nscript = ExtResource("1")\n',
      '/package.json': '{"private":true}',
      '/project.godot': 'config_version=5\n[application]\nconfig/name="Coin Toss"\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
    },
  };
}
