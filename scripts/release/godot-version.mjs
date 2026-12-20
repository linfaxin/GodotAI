import {existsSync, readFileSync} from 'node:fs';
import {join} from 'node:path';

// Official and custom builds of the same stable release share an engine version.
export function godotRelease(version) {
    return version?.replace(/[.-]stable(?:[.+-].*)?$/, '');
}

export function isResourceToolVersion(version, expected) {
    if (typeof version !== 'string') return false;
    const release = godotRelease(version);
    return release === '4.8' &&
        (!expected || release === godotRelease(expected));
}

// Match the engine's version string, which omits a zero patch number.
export function sourceVersion(root) {
    const file = join(root, 'version.py');
    const text = readFileSync(file, 'utf8');
    const field = name => {
        const value = text.match(new RegExp(`^${name}\\s*=\\s*["']?(\\w+)["']?\\s*$`, 'm'))?.[1];
        if (!value) throw new Error(`Missing ${name} in ${file}`);
        return value;
    };
    const patch = field('patch');
    return [field('major'), field('minor'), ...(patch === '0' ? [] : [patch]), field('status')].join('.');
}

// Check before copying or patching anything in a reused SCons tree.
export function checkBuildVersion(source, destination) {
    const requested = sourceVersion(source);
    if (requested !== '4.8.stable') throw new Error(`Expected Godot 4.8-stable, found ${requested} in ${source}`);
    if (existsSync(join(destination, 'SConstruct'))) {
        const existing = sourceVersion(destination);
        if (existing !== requested) {
            throw new Error(`Godot build directory ${destination} contains ${existing}, requested ${requested}. Use a separate directory.`);
        }
    }
    return requested;
}
