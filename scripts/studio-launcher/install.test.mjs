import test from 'node:test';
import { spawnSync } from 'node:child_process';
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
    fs.symlinkSync(scripts + '/cli.mjs', path.join(kit, 'studio'));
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

test('install-only ignores incomplete demo history and never launches Studio', async (t) => {
    const { archive, release } = await fixture(t);
    const dir = path.dirname(archive);
    const env = { PATH: process.env.PATH, HOME: dir };
    const demo = path.join(dir, 'GodotAI/Store Jump');
    const state = path.join(dir, '.local/state/godotai-studio/projects', sha256(demo));
    fs.mkdirSync(state, { recursive: true });
    fs.mkdirSync(demo, { recursive: true });
    fs.writeFileSync(path.join(state, 'endpoint.json'), '{}');
    for (const name of ['index.mjs', 'paths.mjs', 'install.mjs'])
        fs.copyFileSync(path.join(import.meta.dirname, name), path.join(dir, name));
    fs.symlinkSync(path.join(import.meta.dirname, 'node_modules'), path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify(release));
    const run = () => spawnSync(process.execPath, ['index.mjs', '--install-only', '--json'],
        { cwd: dir, env, encoding: 'utf8', timeout: 30000 });
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const { version, sha256: digest, kitId } = release;
    const kit = path.join(dir, '.local/share/godotai-studio/kits', digest, 'kit');
    assert.equal(first.stdout, JSON.stringify({ kit, version, sha256: digest, kitId }) + '\n');
    fs.unlinkSync(archive);
    assert.equal(run().stdout, first.stdout);
    assert.deepEqual(fs.readdirSync(demo), []);
    assert.deepEqual(fs.readdirSync(state), ['endpoint.json']);
    assert.equal(fs.readFileSync(path.join(state, 'endpoint.json'), 'utf8'), '{}');
});

test('an embedded Skill needs a versioned HTTPS launcher and engine licenses', async (t) => {
    const { archive, release } = await fixture(t);
    const dir = path.dirname(archive);
    const { version } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'package.json')));
    fs.writeFileSync(archive + '.sha256', release.sha256 + '  kit.tar.gz\n');
    const pack = url => spawnSync(process.execPath, [
        'pack.mjs', '--kit', path.join(dir, 'kit'), '--out', path.join(dir, 'out'), '--embed',
    ], { cwd: import.meta.dirname, encoding: 'utf8', env: { ...process.env, GODOTAI_STUDIO_TGZ_URL: url } });
    assert.match(pack('https://example.com/latest.tgz').stderr, /当前版本文件名/);
    assert.match(pack('https://example.com/godotai-studio-' + version + '.tgz').stderr, /GODOT_SOURCE/);
    assert(!fs.existsSync(path.join(dir, 'out')));
});
