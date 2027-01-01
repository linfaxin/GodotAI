import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { execFileSync } from 'node:child_process';
import { x } from 'tar';
import { sha256 } from './paths.mjs';

export function validateRelease(release) {
    const { sha256: hash, kitId, bytes, version, url } = release;
    if (
        ![hash, kitId].every((v) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)) ||
        !Number.isSafeInteger(bytes) ||
        bytes <= 0 ||
        typeof version !== 'string' ||
        !/^[0-9][a-zA-Z0-9.-]*$/.test(version) ||
        (url !== null && (typeof url !== 'string' || new URL(url).protocol !== 'https:'))
    )
        throw Error('发行信息不完整。请从可信来源重新获取启动包。');
}

async function verifyKit(kit, release) {
    const root = await fs.realpath(kit);
    for (const file of [
        'studio',
        'tools/node_modules/@godot-js/playtest/scripts/studio/publish',
        'STUDIO.md',
        'starter/game/src/start.ts',
        'starter/tests/jump.json',
        'site/manifest.json',
    ]) {
        const actual = await fs.realpath(path.join(root, file));
        if (!actual.startsWith(root + path.sep) || !(await fs.stat(actual)).isFile())
            throw Error('Kit 文件异常 ' + file);
        if (file === 'studio' || file.endsWith('/publish')) await fs.access(actual, fs.constants.X_OK);
    }
    if (sha256(await fs.readFile(path.join(root, 'site/manifest.json'))) !== release.kitId)
        throw Error('Kit 站点清单不匹配，请恢复原版本。');
}

function safeMember(name, entry) {
    const within = (p) =>
        !p.includes('\\') &&
        !path.posix.isAbsolute(p) &&
        (p === 'kit' || p.startsWith('kit/')) &&
        !p.split('/').includes('..');
    if (!within(name) || !['Directory', 'File', 'SymbolicLink'].includes(entry.type))
        throw Error('Kit 内有不支持的路径或类型 ' + name);
    if (
        entry.type === 'SymbolicLink' &&
        (path.posix.isAbsolute(entry.linkpath) ||
            !within(path.posix.join(path.posix.dirname(name), entry.linkpath)))
    )
        throw Error('Kit 链接超出目录 ' + name);
    return true;
}

async function download(release, target, embedded) {
    let input;
    if (release.url) {
        const response = await fetch(release.url, { signal: AbortSignal.timeout(15 * 60 * 1000) });
        if (!response.ok || !response.url.startsWith('https:'))
            throw Error('下载 Kit 失败 HTTP ' + response.status);
        input = response.body;
    } else {
        if (!embedded) throw Error('请使用原本地发行包恢复 Kit ' + release.version);
        input = createReadStream(embedded);
    }
    const hash = createHash('sha256');
    let bytes = 0,
        next = 10;
    await pipeline(
        input,
        async function* (stream) {
            for await (const chunk of stream) {
                bytes += chunk.length;
                if (bytes > release.bytes) throw Error('Kit 大小不匹配');
                hash.update(chunk);
                if (bytes * 100 >= next * release.bytes) {
                    console.error('Kit ' + Math.floor((bytes * 100) / release.bytes) + '%');
                    next = Math.floor((bytes * 100) / release.bytes) + 10;
                }
                yield chunk;
            }
        },
        createWriteStream(target, { flags: 'wx', mode: 0o600 })
    );
    if (bytes !== release.bytes || hash.digest('hex') !== release.sha256)
        throw Error('Kit 下载不完整或摘要错误，请重试。');
}

export async function install(root, release, embedded) {
    validateRelease(release);
    const dest = path.join(root, release.sha256);
    const kit = path.join(dest, 'kit');
    const checkInstalled = async () => {
        const saved = JSON.parse(await fs.readFile(path.join(kit, '.studio-release.json')));
        if (saved.sha256 !== release.sha256 || saved.kitId !== release.kitId)
            throw Error('安装记录不匹配，请检查 ' + dest);
        await verifyKit(kit, release);
        return kit;
    };
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    if (
        await fs.lstat(dest).catch((e) => {
            if (e.code !== 'ENOENT') throw e;
        })
    )
        return checkInstalled();
    const temp = await fs.mkdtemp(path.join(root, '.install-'));
    try {
        console.error(
            '准备 Kit ' + release.version + ' · ' + Math.ceil(release.bytes / 1048576) + ' MiB → ' + dest
        );
        const file = path.join(temp, 'kit.tar.gz');
        await download(release, file, embedded);
        await x({ cwd: temp, file, strict: true, filter: safeMember });
        await fs.unlink(file);
        const staged = path.join(temp, 'kit');
        await verifyKit(staged, release);
        await fs.writeFile(path.join(staged, '.studio-release.json'), JSON.stringify(release), {
            flag: 'wx',
            mode: 0o600,
        });
        // Atomic, exclusive publication. Concurrent downloads cannot replace a ready Kit.
        try {
            execFileSync(
                path.join(staged, 'tools/node_modules/@godot-js/playtest/scripts/studio/publish'),
                [temp, dest],
                { env: {}, stdio: 'pipe' }
            );
        } catch (error) {
            if (error.status !== 17) throw error;
        }
        return await checkInstalled();
    } finally {
        await fs.rm(temp, { recursive: true, force: true });
    }
}
