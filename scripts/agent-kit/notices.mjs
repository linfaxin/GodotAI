import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Keep engine notices next to the distributed payload, not in the sealed site.
export async function writeNotices(kit) {
    const root = path.resolve(import.meta.dirname, '../..');
    const { build } = JSON.parse(await readFile(path.join(kit, 'site/engine-release.json')));
    const text = [
        'GodotAI Studio — third-party notices',
        'Additional license materials: site/third-party, site/assets/monaco-*, tools/node_modules (including Playwright LICENSE, NOTICE and ThirdPartyNotices.txt).',
        '@sqlite.org/sqlite-wasm — Apache License 2.0 (see tools/node_modules/playwright/LICENSE). SQLite is in the public domain.',
    ];
    async function include(title, file, expected) {
        const bytes = await readFile(file);
        if (expected && createHash('sha256').update(bytes).digest('hex') !== expected)
            throw Error('License does not match engine build: ' + title);
        text.push(title + '\n' + bytes.toString());
    }
    if (process.env.GODOT_SOURCE) {
        for (const name of ['LICENSE.txt', 'COPYRIGHT.txt'])
            await include(
                'Godot — ' + name,
                path.join(process.env.GODOT_SOURCE, name),
                build.godotSource.inputs[name]
            );
    } else console.warn('Local build without Godot notices. Set GODOT_SOURCE before preparing a distribution.');
    await include(
        'QuickJS-NG',
        path.join(root, 'quickjs-ng/LICENSE'),
        build.engineSource.inputs['quickjs-ng/LICENSE']
    );
    for (const name of ['react', 'react-reconciler', 'scheduler'])
        await include(name, path.join(root, 'scripts/jsb.react/node_modules', name, 'LICENSE'));
    await include('GodotJS', path.join(root, 'LICENSE'));
    await writeFile(path.join(kit, 'THIRD-PARTY-NOTICES.txt'), text.join('\n\n'));
}
