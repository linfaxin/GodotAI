import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { c } from 'tar';
import { install, validateRelease } from './install.mjs';
import { sha256 } from './paths.mjs';
import { buildPublisher } from '../build-studio-publisher.cjs';

async function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "启动包 '"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kit = path.join(dir, 'kit'),
        scripts = 'tools/node_modules/@godot-js/playtest/scripts/studio';
    for (const file of [
        'STUDIO.md',
        'starter/game/src/start.ts',
        'starter/tests/jump.json',
        'site/manifest.json',
        scripts + '/cli.mjs',
    ]) {
        fs.mkdirSync(path.dirname(path.join(kit, file)), { recursive: true });
        fs.writeFileSync(path.join(kit, file), 'test', { mode: 0o755 });
    }
    buildPublisher(path.join(kit, scripts, 'publish'));
    fs.mkdirSync(path.join(kit, 'tools/node_modules/.bin'));
    fs.symlinkSync(
        '../@godot-js/playtest/scripts/studio/cli.mjs',
        path.join(kit, 'tools/node_modules/.bin/godotai-studio')
    );
    fs.symlinkSync('tools/node_modules/.bin/godotai-studio', path.join(kit, 'studio'));
    const archive = path.join(dir, 'kit.tar.gz');
    await c({ cwd: dir, file: archive, gzip: true }, ['kit']);
    const data = fs.readFileSync(archive);
    return {
        archive,
        root: path.join(dir, 'kits'),
        release: { version: '1.0.0', url: null, kitId: sha256('test'), sha256: sha256(data), bytes: data.length },
    };
}

test('two installers reuse the same complete Kit with executable relative links, even offline', async (t) => {
    const { root, archive, release } = await fixture(t);
    const [a, b] = await Promise.all([install(root, release, archive), install(root, release, archive)]);
    assert.equal(a, b);
    fs.unlinkSync(archive);
    assert.equal(await install(root, release), a);
    assert.deepEqual(fs.readdirSync(root), [release.sha256]);
    fs.writeFileSync(path.join(a, 'site/manifest.json'), 'changed');
    await assert.rejects(install(root, release), /清单/);
});

test('incomplete, corrupt or wrong-site downloads are never executed or published', async (t) => {
    const { root, archive, release } = await fixture(t);
    for (const patch of [{ bytes: 1 }, { sha256: '0'.repeat(64) }, { kitId: '0'.repeat(64) }]) {
        await assert.rejects(install(root, { ...release, ...patch }, archive), /大小|摘要|清单/);
        assert.deepEqual(fs.readdirSync(root), []);
    }
    assert.throws(() => validateRelease({ ...release, url: 'http://example.com/kit.tar.gz' }), /发行信息/);
});

test('HTTPS path streams the pinned archive and recovers after an interrupted response', async (t) => {
    const { root, archive, release } = await fixture(t);
    release.url = 'https://example.com/kit.tar.gz';
    let success = false;
    t.mock.method(globalThis, 'fetch', async (url) => {
        assert.equal(url, release.url);
        return { ok: true, url, body: success ? fs.createReadStream(archive) : [Buffer.from('short')] };
    });
    await assert.rejects(install(root, release), /不完整/);
    success = true;
    assert.ok(fs.existsSync(await install(root, release)));
});
