#!/usr/bin/env node
// Build an npm launcher from a verified Agent Kit. Never publishes or uploads.
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { t } from 'tar';
import { validateRelease } from './install.mjs';
import { sha256 } from './paths.mjs';

const { values: v } = parseArgs({
    options: {
        kit: { type: 'string' },
        out: { type: 'string' },
        url: { type: 'string' },
        embed: { type: 'boolean' },
    },
});
if (!v.kit || !v.out || !!v.url === !!v.embed || path.basename(v.kit) !== 'kit')
    throw Error('Usage: node pack.mjs --kit /path/to/kit --out DIRECTORY (--url https://…/kit.tar.gz | --embed)');
const out = path.resolve(v.out),
    archive = path.resolve(v.kit) + '.tar.gz';
const pkg = JSON.parse(await fs.readFile(new URL('./package.json', import.meta.url)));
// An embedded package can also be used locally before a distribution URL exists.
const skillUrl = process.env.GODOTAI_STUDIO_TGZ_URL;
if (skillUrl) {
    const url = new URL(skillUrl);
    if (!v.embed || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
        url.href !== skillUrl || !/^https:\/\/[a-z0-9.:%_~\/-]+$/i.test(skillUrl) ||
        !url.pathname.endsWith('/' + pkg.name + '-' + pkg.version + '.tgz'))
        throw Error('GODOTAI_STUDIO_TGZ_URL 需要 --embed 和带当前版本文件名的固定 HTTPS 地址。');
}
async function fileHash(file) {
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(file)) digest.update(chunk);
    return digest.digest('hex');
}
const kitHash = await fileHash(archive);
// Take the guide and metadata from the exact payload being delivered.
let manifest, notices, guide;
await t({
    file: archive,
    strict: true,
    onReadEntry(entry) {
        if (entry.type !== 'File') return;
        if (entry.path === 'kit/site/manifest.json') manifest = entry.concat();
        if (entry.path === 'kit/THIRD-PARTY-NOTICES.txt') notices = entry.concat();
        if (entry.path === 'kit/skills/godotai/SKILL.md') guide = entry.concat();
    },
});
if (!manifest) throw Error('Kit 归档缺少站点清单。');
const licenses = (await notices)?.toString();
if ((v.url || skillUrl) && !['Godot — LICENSE.txt', 'Godot — COPYRIGHT.txt'].every(name => licenses?.includes(name + '\n')))
    throw Error('Rebuild with GODOT_SOURCE to include the matching engine notices.');
const source = (await guide)?.toString();
const marker = '<!-- godotai-release -->';
if (skillUrl && source?.split(marker).length !== 2) throw Error('Kit 缺少可分发的 GodotAI Skill。');
const release = {
    version: pkg.version,
    url: v.url ?? null,
    bytes: (await fs.stat(archive)).size,
    sha256: kitHash,
    kitId: sha256(await manifest),
};
validateRelease(release);
if ((await fs.readFile(archive + '.sha256', 'utf8')).trim() !== release.sha256 + '  kit.tar.gz')
    throw Error('Kit 校验失败');
await fs.mkdir(out, { recursive: true });
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-pack-'));
try {
    for (const name of ['index.mjs', 'paths.mjs', 'install.mjs', 'README.md', '../../LICENSE'])
        await fs.copyFile(new URL(name, import.meta.url), path.join(temp, path.basename(name)));
    if (v.embed) await fs.copyFile(archive, path.join(temp, 'kit.tar.gz'));
    await fs.writeFile(path.join(temp, 'release.json'), JSON.stringify(release, null, 2));
    const { private: internal, ...metadata } = pkg;
    await fs.writeFile(
        path.join(temp, 'package.json'),
        JSON.stringify(
            {
                ...metadata,
                bundleDependencies: ['tar'],
                os: ['linux'],
                cpu: ['x64'],
                ...(v.embed && { private: true }),
            },
            null,
            2
        )
    );
    execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefer-offline'], {
        cwd: temp,
        stdio: 'inherit',
    });
    const filename = execFileSync('npm', ['pack', '--silent', '--ignore-scripts'], {
        cwd: temp,
        encoding: 'utf8',
    }).trim();
    await fs.copyFile(path.join(temp, filename), path.join(out, filename), fs.constants.COPYFILE_EXCL);
    if (skillUrl) {
        const instructions = [
            '## 固定发行包',
            '',
            '版本 `' + release.version + '`，Kit 归档 SHA-256 `' + release.sha256 + '`。',
            '优先复用 `${XDG_DATA_HOME:-$HOME/.local/share}/godotai-studio/kits/<Kit 归档 SHA-256>/kit`，核对其中的 `.studio-release.json`。',
            '缺少该版本时，在独立临时目录运行以下命令。任一步失败即停止。安装后核对 JSON 中的 version 和 sha256，使用返回的 kit 绝对路径。清理本次临时目录及其中的 npm 缓存。',
            '',
            '```sh',
            'set -eu',
            'curl --fail --location --proto "=https" --output studio.tgz "' + skillUrl + '"',
            'echo "' + await fileHash(path.join(out, filename)) + '  studio.tgz" | sha256sum -c - >&2',
            'npm_config_cache="$PWD/npm" npx --yes --offline --package="$PWD/studio.tgz" godotai-studio --install-only --json',
            '```',
        ].join('\n');
        await fs.mkdir(path.join(out, 'godotai'), { recursive: true });
        await fs.writeFile(path.join(out, 'godotai/SKILL.md'), source.replace(marker, () => instructions), { flag: 'wx' });
    }
    console.log(path.join(out, filename), release);
} finally {
    await fs.rm(temp, { recursive: true, force: true });
}
