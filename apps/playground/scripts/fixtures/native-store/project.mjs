import { readFile } from 'node:fs/promises';
import path from 'node:path';

// Low-level tests mutate controller internals. Keep their source out of author projects and releases.
export async function nativeFixture(site) {
  const { engineProfile } = JSON.parse(await readFile(path.join(site, 'playtest/counter-template.json'), 'utf8'));
  const source = file => readFile(new URL(file, import.meta.url), 'utf8');
  const engine = file => source('../../../../../packages/engine/src/playtest/' + file);
  const files = {
    '/project.godot': 'config_version=5\n\n[application]\nconfig/name="Godot Store playtest"\n\n[rendering]\nrenderer/rendering_method="gl_compatibility"\n',
    '/package.json': '{"private":true}',
    '/src/start.ts': await source('start-native.ts'),
    '/src/Counter.ts': await source('Counter.ts'),
    '/src/mount-counter.ts': await source('mount-counter.ts'),
    '/counter.tscn': await source('counter.tscn'),
    '/src/Playtest.ts': await engine('game.ts'),
  };
  for (const file of ['store', 'store-history', 'playtest-data', 'archive-store-codec', 'live', 'input-lifecycle', 'capture-frame-parts'])
    files['/src/' + file + '.ts'] = await engine(file + '.ts');
  return { schemaVersion: 4, runtime: 'engine', engineProfile, files,
    launch: { kind: 'script', module: 'res://src/start.ts', export: 'start' },
    editor: { selected: '/src/Counter.ts', mode: 'production' } };
}

export async function importNativeFixture(page, site) {
  const previous = await page.evaluate(() => globalThis.godotPlayground.get_project_context().result.projectId);
  const project = await nativeFixture(site);
  await page.locator('#import').setInputFiles({ name: 'controller-test.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(project)) });
  await page.waitForFunction(id => {
    const workbench = globalThis.__playgroundWorkbench.inspect();
    const api = globalThis.godotPlayground;
    const { projectId, activeRunId } = api.get_project_context().result;
    const run = activeRunId && api.get_run({ runId: activeRunId }).result;
    return projectId !== id && workbench.project.files['/src/Counter.ts'] && run?.projectId === projectId && run.state === 'running';
  }, previous, { timeout: 90_000 });
}
