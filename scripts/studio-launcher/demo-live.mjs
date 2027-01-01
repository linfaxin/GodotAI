// Run with an embedded launcher tarball and a prepared full Chromium directory.
// The first launch is through npx, then the npm cache is removed before reopening.
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { requirePlaytestDependency } from '../playtest-browser-build.mjs';

const bundle = path.resolve(process.argv[2]);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-v3-'));
const data = path.join(root, '.local/share/godotai-studio');
const env = { PATH: process.env.PATH, HOME: root, LANG: 'C.UTF-8', npm_config_cache: path.join(root, 'npm') };
process.env.PLAYWRIGHT_BROWSERS_PATH = path.resolve(process.argv[3]);
const chromium = requirePlaytestDependency('playwright').chromium;
const profile = path.join(data, 'creator-profile');
fs.mkdirSync(data, { recursive: true });
fs.symlinkSync(path.resolve(process.argv[3]), path.join(data, 'browsers'));
const installed = () =>
    path.join(
        data,
        'kits',
        fs.readdirSync(path.join(data, 'kits')).find((s) => /^[0-9a-f]{64}$/.test(s)),
        'kit/studio'
    );
let child, context, page;

async function poll(read) {
    for (let attempt = 0; attempt < 90; attempt++) {
        if (await read()) return;
        await page.waitForTimeout(500);
    }
    throw Error('Timed out waiting for persistence');
}
async function start(command, args) {
    child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'inherit'], detached: true });
    const lines = createInterface({ input: child.stdout });
    const [line] = await Promise.race([
        once(lines, 'line'),
        once(child, 'exit').then(() => {
            throw Error('launcher exited');
        }),
    ]);
    lines.close();
    const info = JSON.parse(line);
    context = await chromium.launchPersistentContext(profile, {
        headless: !process.env.DISPLAY,
        chromiumSandbox: true,
        executablePath: chromium.executablePath(),
        viewport: { width: 1440, height: 920 },
    });
    page = context.pages()[0];
    page.setDefaultTimeout(45000);
    await page.goto(info.origin);
    await page.locator('#studio-access').setInputFiles(info.accessFile);
    await page.waitForSelector('#record:enabled');
    return info;
}
async function stop() {
    await context?.close();
    if (child && child.exitCode === null && !child.signalCode) {
        const done = once(child, 'exit');
        process.kill(-child.pid, 'SIGTERM');
        await done;
    }
}
try {
    const first = await start('npx', ['--yes', '--offline', '--package=' + bundle, 'godotai-studio', '--json']);
    const click = (id) => page.locator('#' + id).click();
    await click('record');
    await page.waitForSelector('#capture:text("等待首步")');
    await page.locator('#stage iframe').contentFrame().locator('canvas').focus();
    await page.keyboard.press('Space', { delay: 90 });
    await page.waitForFunction(
        () => Number(document.querySelector('#capture').title.match(/已接收 (\d+)/)?.[1]) > 55
    );
    await click('mark');
    await click('feedback');
    const draft = () => page.locator('.draft textarea').first();
    await draft().fill('保留首跳');
    await click('send');
    await poll(async () =>
        page.evaluate(async () => {
            const { call } = await import('/api.js');
            return !!(await call({ kind: 'list' })).items[0]?.evidence;
        })
    );
    const state = await page.evaluate(async () => {
        const { call } = await import('/api.js');
        const { items } = await call({ kind: 'list' });
        return await call({ kind: 'inspect', feedbackId: items[0].feedbackId, revisionId: items[0].revisionId });
    });
    assert.equal(state.store.jumps, 1);
    assert.equal(state.store.player.grounded, true);
    await click('global');
    await draft().fill('下次继续');
    await poll(async () =>
        page.evaluate(async () => {
            const { openJournal } = await import('/outbox.mjs');
            const { call } = await import('/api.js');
            const db = await openJournal(await call({ kind: 'status' }));
            return (await db.rows()).some((r) => JSON.stringify(r).includes('下次继续'));
        })
    );
    await click('return');
    await click('finish');
    await page.getByRole('button', { name: '结束并保存' }).click();
    await page.waitForSelector('#record:enabled');
    await stop();
    fs.rmSync(env.npm_config_cache, { recursive: true, force: true });
    const second = await start(installed(), ['start', '--demo', '--json']);
    assert.deepEqual(second, first);
    await click('feedback');
    await draft().waitFor();
    assert.equal(await draft().inputValue(), '下次继续');
    await page.locator('[data-feedback-id]').getByText(/^回看/).first().click();
    await page.locator('#seek').waitFor();
    console.log('Jump, landing, evidence, persistent draft, restart without npm and replay passed', root);
} catch (error) {
    if (page && !page.isClosed()) console.error((await page.locator('body').innerText()).slice(-520));
    throw error;
} finally {
    await stop();
}
