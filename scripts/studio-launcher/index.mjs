#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import { demoPaths, dataRoot, readBinding } from './paths.mjs';
import { install } from './install.mjs';

async function main() {
    const { values } = parseArgs({ options: { help: { type: 'boolean', short: 'h' }, 'install-only': { type: 'boolean' }, json: { type: 'boolean' } } });
    if (values.help)
        return console.log(
            'godotai-studio [--install-only] [--json] · 仅安装 Kit，或默认创建或继续 Store Jump · Linux x86_64 桌面，Node.js 24。首次需联网。'
        );
    if (process.platform !== 'linux' || process.arch !== 'x64' || !process.versions.node.startsWith('24.'))
        throw Error('需要 Linux x86_64 桌面和 Node.js 24（含 npm/npx）。');
    const current = JSON.parse(fs.readFileSync(new URL('./release.json', import.meta.url)));
    let saved;
    if (!values['install-only']) {
        const paths = demoPaths();
        saved = readBinding(paths);
        if (!saved?.sha256 && fs.existsSync(paths.home))
            throw Error('已有本机历史但找不到发行记录。请用原 Kit 的 studio start --project 打开 ' + paths.project);
    }
    // Pin the archive, not its delivery method.
    const useCurrent = !saved || saved.sha256 === current.sha256;
    const { historyId, ...release } = useCurrent ? current : saved;
    const embedded = useCurrent && !current.url ? new URL('./kit.tar.gz', import.meta.url) : undefined;
    // Respect the desktop's configured HTTPS proxy for the Kit download too.
    if (process.env.HTTPS_PROXY || process.env.https_proxy) http.setGlobalProxyFromEnv?.();
    const kit = await install(path.join(dataRoot(), 'kits'), release, embedded);
    if (values['install-only']) {
        const { version, sha256, kitId } = release;
        console.log(values.json ? JSON.stringify({ kit, version, sha256, kitId }) : kit);
        return;
    }
    const child = spawn(
        process.execPath,
        [path.join(kit, 'studio'), 'start', '--demo', ...(values.json ? ['--json'] : [])],
        { stdio: 'inherit' }
    );
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => child.kill(sig));
    const [code] = await once(child, 'exit');
    process.exitCode = code ?? 1;
}
main().catch((error) => {
    console.error('Studio 未启动。' + error.message, error.cause?.message ?? '');
    process.exitCode = 1;
});
