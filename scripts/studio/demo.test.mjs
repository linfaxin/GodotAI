import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { planDemo } from './demo.mjs';
import { verificationBrowser } from './browser.mjs';
import { atomic, directory, hash, json } from './files.mjs';
import { demoPaths, readBinding } from '../studio-launcher/paths.mjs';

function fixture(t) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "新 工程'"));
    const home = process.env.HOME;
    process.env.HOME = tmp;
    t.after(() => {
        process.env.HOME = home;
        fs.rmSync(tmp, { recursive: true, force: true });
    });
    const root = path.join(tmp, 'state'),
        kit = path.join(tmp, 'kit');
    const starter = path.join(kit, 'starter');
    fs.cpSync(path.resolve(import.meta.dirname, '../agent-kit/starter'), starter, { recursive: true });
    directory(path.join(starter, 'game/src'));
    fs.writeFileSync(path.join(starter, 'game/src/start.ts'), 'export function start(){}');
    const release = { kitId: hash('site'), sha256: hash('archive'), version: '1.0.0' };
    atomic(path.join(kit, '.studio-release.json'), release);
    return { kit, root, release, paths: demoPaths(root) };
}

test('demo binds only a matching Kit, reopens without resetting source and refuses missing history', (t) => {
    const { root, kit, release, paths } = fixture(t);
    const plan = planDemo(kit, root);
    assert.throws(() => plan.prepare('bad'), { code: 'kit_mismatch' });
    assert(!fs.existsSync(paths.project));
    plan.prepare(release.kitId);
    assert.throws(() => planDemo(kit, root), { code: 'exists' });
    const info = { historyId: 'history', project: paths.project, projectId: hash(paths.project) };
    atomic(path.join(paths.home, 'endpoint.json'), info);
    atomic(path.join(paths.home, 'initial.json'), { kitId: release.kitId });
    fs.writeFileSync(path.join(paths.home, 'project.sqlite'), 'fixture');
    plan.bind(info, release.kitId);
    assert.deepEqual(readBinding(paths), { ...release, historyId: 'history' });
    const file = path.join(paths.project, 'game/src/start.ts');
    fs.writeFileSync(file, 'changed');
    planDemo(kit, root).prepare(release.kitId);
    assert.equal(fs.readFileSync(file, 'utf8'), 'changed');
    atomic(path.join(kit, '.studio-release.json'), { ...release, sha256: hash('newer') });
    assert.throws(() => planDemo(kit, root), { code: 'kit_mismatch' });
    atomic(paths.binding, { ...json(paths.binding), historyId: 'elsewhere' });
    assert.throws(() => readBinding(paths), /不一致/);
    fs.renameSync(paths.project, paths.project + ' moved');
    assert.throws(() => planDemo(kit, root), { code: 'missing_project' });
});

test('demo never takes over an empty directory or starts inside the state root', (t) => {
    const { paths, kit, root } = fixture(t);
    directory(paths.project);
    assert.throws(() => planDemo(kit, root), { code: 'exists' });
    assert.throws(() => planDemo(kit, paths.project), { code: 'invalid_state_directory' });
    assert.deepEqual(fs.readdirSync(paths.project), []);
});

test('an explicit browser is checked on each invocation without silent fallback', async (t) => {
    const previous = process.env.BROWSER_EXECUTABLE;
    t.after(() => {
        if (previous === undefined) delete process.env.BROWSER_EXECUTABLE;
        else process.env.BROWSER_EXECUTABLE = previous;
    });
    process.env.BROWSER_EXECUTABLE = '/does-not-exist';
    assert.throws(() => verificationBrowser(), /路径无效/);
    process.env.BROWSER_EXECUTABLE = process.execPath;
    assert.equal(await verificationBrowser(), process.execPath);
});

test('a blocked state directory leaves no starter and the same launch can retry', (t) => {
    const { paths, root, kit, release } = fixture(t);
    const plan = planDemo(kit, root);
    directory(root);
    const parent = path.dirname(paths.home);
    fs.writeFileSync(parent, 'blocked');
    assert.throws(() => plan.prepare(release.kitId), { code: 'EEXIST' });
    assert(!fs.existsSync(paths.project));
    fs.unlinkSync(parent);
    planDemo(kit, root).prepare(release.kitId);
    assert(fs.existsSync(paths.project));
});

test('explicitly reopening a copied starter restores only the missing demo binding', (t) => {
    const { paths, root, kit, release } = fixture(t);
    planDemo(kit, root).prepare(release.kitId);
    const file = path.join(paths.project, 'AGENTS.md');
    fs.writeFileSync(file, 'creator edit');
    assert.equal(planDemo(kit, root, paths.project + ' copy'), undefined);
    const recovery = planDemo(kit, root, paths.project);
    recovery.prepare(release.kitId);
    assert(!fs.existsSync(paths.binding));
    const info = { historyId: 'original', project: paths.project, projectId: hash(paths.project) };
    atomic(path.join(paths.home, 'endpoint.json'), info);
    atomic(path.join(paths.home, 'initial.json'), { kitId: release.kitId });
    fs.writeFileSync(path.join(paths.home, 'project.sqlite'), 'fixture');
    recovery.bind(info, release.kitId);
    assert.equal(planDemo(kit, root, paths.project), undefined);
    assert.equal(readBinding(paths).historyId, 'original');
    planDemo(kit, root).prepare(release.kitId);
    assert.equal(fs.readFileSync(file, 'utf8'), 'creator edit');
});

test('missing history blocks launcher, demo and explicit project opens without recreating SQLite', (t) => {
    const { paths, root, kit, release } = fixture(t);
    const plan = planDemo(kit, root);
    plan.prepare(release.kitId);
    const info = { historyId: 'original', project: paths.project, projectId: hash(paths.project) };
    atomic(path.join(paths.home, 'endpoint.json'), info);
    atomic(path.join(paths.home, 'initial.json'), { kitId: release.kitId });
    plan.bind(info, release.kitId);
    assert.throws(() => readBinding(paths), { code: 'incomplete' });
    assert.throws(() => planDemo(kit, root), { code: 'incomplete' });
    const result = spawnSync(process.execPath, [
        path.join(import.meta.dirname, 'cli.mjs'), 'start', '--json', '--site', kit,
        '--project', paths.project, '--state', root,
    ], { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 1);
    const error = JSON.parse(result.stderr);
    assert.equal(error.code, 'incomplete');
    assert.match(error.message, /project\.sqlite/);
    assert(!fs.existsSync(path.join(paths.home, 'project.sqlite')));
    assert.deepEqual(json(path.join(paths.home, 'endpoint.json')), info);
});
