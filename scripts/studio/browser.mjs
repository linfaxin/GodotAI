import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { requirePlaytestDependency } from '../playtest-browser-build.mjs';
import { dataRoot } from '../studio-launcher/paths.mjs';

function executable(file) {
    try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
    } catch {
        return false;
    }
}

function managed() {
    // Set before Playwright resolves its registry. Keep browser binaries out of
    // the npx cache and out of the (potentially read-only) Kit.
    process.env.PLAYWRIGHT_BROWSERS_PATH ||= path.join(dataRoot(), 'browsers');
    const { chromium } = requirePlaytestDependency('playwright');
    return chromium.executablePath();
}

// Only probe a desktop browser on a cold start. The accepted version is
// independent of Playwright's private registry and automation overrides.
function desktopBrowser() {
    const bin = ['/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'].find(executable);
    if (!bin) return;
    const version = spawnSync(bin, ['--version'], { timeout: 2500, encoding: 'utf8' }).stdout;
    if (version?.split(/\s+/).includes('143.0.7499.4')) return bin;
}

let preparing;
export function verificationBrowser(signal) {
    const explicit =
        process.env.BROWSER_EXECUTABLE || process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || process.env.CHROMIUM;
    if (explicit) {
        if (!path.isAbsolute(explicit) || !executable(explicit))
            throw Error('自动验证浏览器路径无效，请检查 BROWSER_EXECUTABLE 或取消手动指定。');
        return Promise.resolve(explicit);
    }
    return managedBrowser(signal);
}

function managedBrowser(signal, bin = managed()) {
    if (preparing) return preparing;
    if (executable(bin) && fs.existsSync(path.resolve(bin, '../../INSTALLATION_COMPLETE')))
        return Promise.resolve(bin);
    preparing = installBrowser(bin, signal).finally(() => {
        preparing = undefined;
    });
    return preparing;
}

async function installBrowser(bin, signal) {
    signal?.throwIfAborted();
    console.error('正在准备配套 Chromium（含媒体组件）→ ' + process.env.PLAYWRIGHT_BROWSERS_PATH);
    const cli = path.join(path.dirname(requirePlaytestDependency.resolve('playwright/package.json')), 'cli.js');
    const child = spawn(process.execPath, [cli, 'install', 'chromium', '--no-shell'], {
        stdio: ['ignore', 2, 2],
        signal,
    });
    const [code] = await once(child, 'exit');
    if (code !== 0 || !executable(bin)) throw Error('浏览器安装失败，请检查网络、磁盘空间和系统库后重试。');
    console.error('浏览器已就绪。');
    return bin;
}

export async function openDemo(origin, signal) {
    signal.throwIfAborted();
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) throw Error('未找到图形桌面。');
    const cached = managed();
    const system = !executable(cached) && desktopBrowser();
    const ready = managedBrowser(signal, cached);
    if (system) ready.catch((error) => console.error('自动验证暂不可用。' + error.message));
    const bin = system || (await ready);
    signal.throwIfAborted();
    const child = spawn(
        bin,
        ['--user-data-dir=' + path.join(dataRoot(), 'creator-profile'), '--no-first-run', origin],
        { detached: true, stdio: 'ignore' }
    );
    child.once('error', (err) => console.error('无法打开浏览器。' + err.message));
    child.once('exit', (code) => {
        if (code) console.error('浏览器已退出，请检查系统库或手动打开 ' + origin);
    });
    child.unref();
}
