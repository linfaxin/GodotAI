import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export const stateRoot = () =>
    path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'godotai-studio');
export const dataRoot = () =>
    path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'godotai-studio');

// Resolve existing ancestors even before the first project has been created.
export function canonical(name) {
    const dir = path.resolve(name);
    if (fs.lstatSync(dir, { throwIfNoEntry: false })) return fs.realpathSync(dir);
    return path.join(canonical(path.dirname(dir)), path.basename(dir));
}

export function demoPaths(root = stateRoot()) {
    const project = path.join(canonical(path.join(os.homedir(), 'GodotAI')), 'Store Jump');
    const home = path.join(canonical(root), 'projects', sha256(project));
    return { project, home, binding: path.join(home, 'demo-release.json') };
}

// SQLite creates a new database by default. Never open a registered project
// with missing state, even when the user supplies the project path directly.
export function checkHistory(home, required = false) {
    if (!required && !fs.existsSync(path.join(home, 'endpoint.json')) && !fs.existsSync(path.join(home, 'demo-release.json')))
        return;
    for (const name of ['endpoint.json', 'initial.json', 'project.sqlite']) {
        const file = path.join(home, name);
        const stat = fs.statSync(file, { throwIfNoEntry: false });
        if (!stat?.isFile() || !stat.size)
            throw Object.assign(Error('本机历史不完整，请先恢复原文件 ' + file), { code: 'incomplete' });
    }
}

export function readBinding({ home, project, binding }) {
    checkHistory(home);
    if (!fs.existsSync(binding)) return null;
    const record = JSON.parse(fs.readFileSync(binding));
    const endpoint = JSON.parse(fs.readFileSync(path.join(home, 'endpoint.json')));
    const initial = JSON.parse(fs.readFileSync(path.join(home, 'initial.json')));
    if (
        !record.historyId ||
        record.historyId !== endpoint.historyId ||
        project !== endpoint.project ||
        endpoint.projectId !== sha256(project) ||
        record.kitId !== initial.kitId
    )
        throw Error('示例历史与本机版本记录不一致，请恢复原状态目录。');
    return record;
}
