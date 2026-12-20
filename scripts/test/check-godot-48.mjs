#!/usr/bin/env node
/** Exercise both integration pipelines against a clean 4.8-stable checkout.
 * Copy only patch inputs and never write into the supplied engine tree. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cp, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {resolve, join} from 'node:path';
import {runInNewContext} from 'node:vm';
import {sourceVersion} from '../release/godot-version.mjs';
import {patchAudioServerFinish} from '../release/patch-web-audio-server-finish.mjs';
import {prepareNativeEngine} from './prepare-native-engine.mjs';
import {applyWebEnginePatches} from '../release/patch-web-engine.mjs';
import {WORKER_RUNTIME_PATHS, patchWorkerRuntimeFile} from '../release/patch-web-worker-runtime.mjs';
import {patchNativeObserverFile} from '../release/patch-native-observer.mjs';

const root = process.argv[2];
if (!root) throw Error('Usage: node scripts/test/check-godot-48.mjs PATH_TO_CLEAN_4.8_STABLE');
const source = resolve(root);
assert.equal(sourceVersion(source), '4.8.stable', 'Expected Godot 4.8-stable');

// These guards now ship upstream. They must hold before our patches run.
assert.match(await readFile(join(source, 'platform/web/audio_driver_web.cpp'), 'utf8'),
    /void AudioDriverWorklet::finish_driver\(\) \{\s+if \(thread\.is_started\(\)\) \{/);
assert.doesNotMatch(await readFile(join(source, 'platform/web/detect.py'), 'utf8'), /"_emscripten_proxy_main"/);
assert.match(await readFile(join(source, 'drivers/gles3/storage/texture_storage.cpp'), 'utf8'),
    /_create_render_target_backbuffer\(RenderTarget \*rt\) \{[^}]*MAX\(1, Image::get_image_required_mipmaps/);

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function verify(path, apply) {
    const first = await apply(path);
    const latest = new Map(first.map(record => [record.path, record.afterSha256]));
    await apply(path);
    for (const [file, hash] of latest) {
        assert.equal(sha(await readFile(join(path, file))), hash, 'Patch drift on second pass for ' + file);
    }
    return latest;
}

async function verifySampleDriver(code) {
    const library = {};
    const calls = [];
    const bridge = {
        sampleBus: (...args) => calls.push(args),
        sampleStart: (id, stream, bus, offset, pitch, volumes) => calls.push([id, stream, bus, offset, pitch, volumes.length]),
        samplePause: (...args) => calls.push(args),
    };
    const errors = [];
    const failure = new Error('position worklet unavailable');
    const createDriver = runInNewContext(code + '\nGodotSampleDriver', {
        autoAddDeps() {}, mergeInto: Object.assign, LibraryManager: {library},
        GodotRuntime: {parseString: String, error: error => errors.push(error)}, HEAPF32: new Float32Array(8), __godotWorkerAudio: bridge,
    });
    // A failed module load must not attempt to construct an unregistered processor.
    const driver = createDriver({
        sampleRate: 48000,
        audioWorklet: {addModule: async () => { throw failure; }},
        createBufferSource: () => ({start() {}, playbackRate: {}}),
    }, 'position.js');
    driver.createStream('sample', {length: 48000});
    driver.createPlayback('voice', 'sample').start(0);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors, [failure]);

    library.godot_audio_sample_bus_set_count(3);
    library.godot_audio_sample_start(1, 2, 0, 0.5, 1, 0, 1);
    assert.deepEqual(calls, [['count', 3], ['1', '2', 0, 0.5, 1, 8], ['1', true]]);
}

const scratch = resolve('work');
await mkdir(scratch, {recursive: true});
const tmp = await mkdtemp(join(scratch, 'godot-48-'));
try {
    for (const platform of ['native', 'web', 'proxy-pthread']) {
        const target = join(tmp, platform);
        const inputs = ['core', 'main', 'scene/main', 'servers', 'modules/godot_physics_2d', 'modules/jolt_physics'];
        if (platform !== 'native') inputs.push('platform/web', 'drivers/gles3', 'modules/webrtc', 'modules/websocket', 'modules/webxr');
        for (const dir of inputs) await cp(join(source, dir), join(target, dir), {recursive: true});
        const apply = {
            native: async path => (await prepareNativeEngine(path)).patches,
            web: applyWebEnginePatches,
            'proxy-pthread': path => applyWebEnginePatches(path, {executionModel: 'proxy-pthread'}),
        }[platform];
        const files = await verify(target, apply);
        const node = 'scene/main/node.cpp';
        const patched = await readFile(join(target, node), 'utf8');
        assert.equal(patched.match(/jsb::NativeMutationScope/g)?.length, 3);
        assert.match(patched, /NativeMutationScope godotjs_mutation\(get_instance_id\(\), child->get_instance_id\(\)\)/);
        assert.throws(() => patchNativeObserverFile(node, patched + '\n'), /E_NATIVE_OBSERVER/);
        if (platform === 'proxy-pthread') {
            const audio = await readFile(join(target, 'servers/audio/audio_server.cpp'), 'utf8');
            assert.match(audio, /GODOTJS_AUDIO_SERVER_FINISH_V1/);
            assert.throws(() => patchAudioServerFinish(audio + '\n'), /E_AUDIO_SERVER_FINISH_PATCH_UNSUPPORTED/);
            const entry = await readFile(join(target, 'platform/web/web_main.cpp'), 'utf8');
            assert.match(entry, /GODOTJS_WEB_LIFECYCLE_V1/);
            assert.doesNotMatch(entry, /GODOTJS_WORKER_RUNTIME_V1/);
        }
        if (platform === 'web') {
            for (const path of WORKER_RUNTIME_PATHS) assert.ok(files.has(path), path);
            await verifySampleDriver(await readFile(join(target, 'platform/web/js/libs/library_godot_audio.js'), 'utf8'));
            const engine = 'platform/web/js/engine/engine.js';
            assert.throws(() => patchWorkerRuntimeFile(engine, patched), /E_WORKER_RUNTIME/);
            assert.match(await readFile(join(target, 'servers/rendering/renderer_viewport.cpp'), 'utf8'),
                /ViewportScope probe_scope[^;]+DisplayServerEnums::MAIN_WINDOW_ID/);
            // A directory previously used by the threadless build must also be reusable.
            await verify(target, path => applyWebEnginePatches(path, {gameProbe: false}));
            for (const file of ['platform/web/web_main.cpp', 'servers/rendering/renderer_viewport.cpp',
                'servers/rendering/rendering_server_default.cpp', 'drivers/gles3/rasterizer_gles3.cpp']) {
                assert.doesNotMatch(await readFile(join(target, file), 'utf8'), /jsb::game_probe::/, file);
            }
            const restored = await verify(target, applyWebEnginePatches);
            for (const [path, hash] of files) assert.equal(restored.get(path), hash, path);
        }
        console.log(platform, files.size, 'files verified');
    }
} finally {
    await rm(tmp, {recursive: true, force: true});
}
