import fs from 'node:fs';
import path from 'node:path';
import { atomic, check, copyProject, directory, inside, json, manifest } from './files.mjs';
import { canonical, demoPaths, readBinding } from '../studio-launcher/paths.mjs';

const exists = (file) => !!fs.lstatSync(file, { throwIfNoEntry: false });
const overlap = (a, b) => inside(a, b) || inside(b, a);

// Preflight reads only. Creation waits until the service has validated every
// site asset. Never silently adopt a directory found at the default location.
export function planDemo(kit, root, explicitProject) {
    const releaseFile = path.join(kit, '.studio-release.json');
    if (explicitProject && !exists(releaseFile)) return;
    const paths = demoPaths(root);
    const { project, home, binding } = paths;
    // Only an explicit open of the exact default path with an installed Kit
    // may restore a missing binding. Never change an existing association.
    if (explicitProject && (explicitProject !== project || exists(binding))) return;
    const release = exists(releaseFile) ? json(releaseFile) : null;
    const state = canonical(root);
    const realKit = fs.realpathSync(kit);
    check(
        !overlap(project, state) && !overlap(project, realKit) && !overlap(state, realKit),
        'invalid_state_directory',
        '工程、Kit 和状态目录不能重叠。'
    );
    const fresh = !explicitProject && !exists(home);
    if (explicitProject) {
        const endpoint = path.join(home, 'endpoint.json');
        if (exists(endpoint)) {
            const prior = json(endpoint);
            check(prior.project === project && prior.projectId === path.basename(home),
                'incomplete', '请先恢复原工程与历史。');
        }
    } else if (fresh) {
        check(
            !exists(project),
            'exists',
            '目录已存在，未覆盖。核对后可用 studio start --project 打开，或先移走原目录。' + project
        );
        manifest(path.join(kit, 'starter'));
    } else {
        check(
            fs.lstatSync(project, { throwIfNoEntry: false })?.isDirectory(),
            'missing_project',
            '请先恢复原工程目录 ' + project
        );
        const prior = readBinding(paths);
        check(
            prior && (prior.sha256 ?? null) === (release?.sha256 ?? null),
            'kit_mismatch',
            '找不到匹配的发行记录，请使用原 Kit 的 start --project 打开。'
        );
    }
    return {
        project,
        home,
        prepare(kitId) {
            check(!release || release.kitId === kitId, 'kit_mismatch', '站点与发行记录不一致。');
            if (!fresh) return;
            // Check the state parent without leaving an empty project history.
            fs.accessSync(directory(path.dirname(home)), fs.constants.W_OK | fs.constants.X_OK);
            directory(path.dirname(project));
            check(!exists(home), 'busy', '另一个进程正在创建工程。');
            copyProject(path.join(kit, 'starter'), project);
        },
        bind({ historyId }, kitId) {
            if (fresh || explicitProject) {
                check(!exists(binding), 'busy', '工程发行记录已存在，请重试。');
                atomic(binding, { ...release, kitId, historyId });
            } else
                check(
                    readBinding(paths)?.historyId === historyId,
                    'unknown_history',
                    '工程历史已改变，请检查状态目录。'
                );
        },
    };
}
