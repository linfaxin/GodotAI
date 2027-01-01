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
const digest = createHash('sha256');
for await (const chunk of createReadStream(archive)) digest.update(chunk);
// Read only the two files used for release metadata, directly from the payload.
let manifest, notices;
await t({
    file: archive,
    strict: true,
    onReadEntry(entry) {
        if (entry.type !== 'File') return;
        if (entry.path === 'kit/site/manifest.json') manifest = entry.concat();
        if (entry.path === 'kit/THIRD-PARTY-NOTICES.txt') notices = entry.concat();
    },
});
if (!manifest) throw Error('Kit 归档缺少站点清单。');
if (v.url && !(await notices)?.includes('Godot — COPYRIGHT.txt'))
    throw Error('Rebuild with GODOT_SOURCE to include the matching engine notices.');
const release = {
    version: pkg.version,
    url: v.url ?? null,
    bytes: (await fs.stat(archive)).size,
    sha256: digest.digest('hex'),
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
    console.log(path.join(out, filename), release);
} finally {
    await fs.rm(temp, { recursive: true, force: true });
}
