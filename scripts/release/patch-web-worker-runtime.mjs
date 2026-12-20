/** Checked Godot 4.8 ordinary Worker startup, audio imports and presentation ABI. */
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {WORKER_XR_PATH,patchWorkerXR} from './patch-web-worker-xr.mjs';
import {WEB_LIFECYCLE_MAIN_EDITS} from './patch-web-lifecycle.mjs';
const XR_IMPLEMENTATION_SHA256='041395cda238d9b0fcc4f3942eadb6707101d4f0cd8fb201741193277a6eb57e';
export const WORKER_RUNTIME_PATCH='godotjs-web-worker-runtime-v1';
export const WORKER_RUNTIME_ABI=Object.freeze({protocolVersion:2,host:1,audio:1,presentation:1,lifecycle:1});
// Exact upstream signatures, including whitespace, are patch anchors.
// Keep each worker call beside its signature instead of rewriting parameter names.
function sampleImport(name, parameters, body) {
  const header = `\t${name}: function (${parameters}) {`;
  return [header, header + `\n\t\t// GODOTJS_WORKER_AUDIO_IMPORT_V1\n\t\tif (globalThis.__godotWorkerAudio) { ${body} }`];
}

const samples = [
  sampleImport("godot_audio_sample_stream_is_registered", "p_id",
    "return Number(globalThis.__godotWorkerAudio.sampleIsRegistered(GodotRuntime.parseString(p_id)));"),
  sampleImport("godot_audio_sample_register_stream", "p_id, p_frames, p_frames_count, p_loop_mode, p_loop_begin, p_loop_end",
    "globalThis.__godotWorkerAudio.sampleRegister(GodotRuntime.parseString(p_id), HEAPF32.subarray(p_frames >> 2, (p_frames >> 2) + p_frames_count * 2), p_frames_count, GodotRuntime.parseString(p_loop_mode), p_loop_begin, p_loop_end); return;"),
  sampleImport("godot_audio_sample_unregister_stream", "p_id",
    "globalThis.__godotWorkerAudio.sampleUnregister(GodotRuntime.parseString(p_id)); return;"),
  sampleImport("godot_audio_sample_start", "p_playback, p_stream, p_bus, p_offset, p_pitch_scale, p_volume, p_paused",
    "globalThis.__godotWorkerAudio.sampleStart(GodotRuntime.parseString(p_playback), GodotRuntime.parseString(p_stream), p_bus, p_offset, p_pitch_scale, HEAPF32.subarray(p_volume >> 2, (p_volume >> 2) + 8)); if (p_paused) globalThis.__godotWorkerAudio.samplePause(GodotRuntime.parseString(p_playback), true); return;"),
  sampleImport("godot_audio_sample_stop", "p_id",
    "globalThis.__godotWorkerAudio.sampleStop(GodotRuntime.parseString(p_id)); return;"),
  sampleImport("godot_audio_sample_set_pause", "p_id, p_pause",
    "globalThis.__godotWorkerAudio.samplePause(GodotRuntime.parseString(p_id), Boolean(p_pause)); return;"),
  sampleImport("godot_audio_sample_is_active", "p_id",
    "return Number(globalThis.__godotWorkerAudio.sampleIsActive(GodotRuntime.parseString(p_id)));"),
  sampleImport("godot_audio_get_sample_playback_position", "p_id",
    "return globalThis.__godotWorkerAudio.samplePosition(GodotRuntime.parseString(p_id));"),
  sampleImport("godot_audio_sample_update_pitch_scale", "p_id, p_pitch_scale",
    "globalThis.__godotWorkerAudio.samplePitch(GodotRuntime.parseString(p_id), p_pitch_scale); return;"),
  sampleImport("godot_audio_sample_set_volumes_linear", "p_id, p_buses, p_buses_size, p_volume, p_volume_size",
    "globalThis.__godotWorkerAudio.sampleVolumes(GodotRuntime.parseString(p_id), Array.from(HEAP32.subarray(p_buses >> 2, (p_buses >> 2) + p_buses_size)), HEAPF32.subarray(p_volume >> 2, (p_volume >> 2) + p_volume_size)); return;"),
  sampleImport("godot_audio_sample_bus_set_count", "p_count",
    "globalThis.__godotWorkerAudio.sampleBus('count', p_count); return;"),
  sampleImport("godot_audio_sample_bus_remove", "p_index",
    "globalThis.__godotWorkerAudio.sampleBus('remove', p_index); return;"),
  sampleImport("godot_audio_sample_bus_add", "p_index",
    "globalThis.__godotWorkerAudio.sampleBus('add', p_index); return;"),
  sampleImport("godot_audio_sample_bus_move", "p_from, p_to",
    "globalThis.__godotWorkerAudio.sampleBus('move', p_from, p_to); return;"),
  sampleImport("godot_audio_sample_bus_set_send", "p_index, p_send_index",
    "globalThis.__godotWorkerAudio.sampleBus('send', p_index, p_send_index); return;"),
  sampleImport("godot_audio_sample_bus_set_volume_db", "p_bus, p_volume_db",
    "globalThis.__godotWorkerAudio.sampleBus('volume', p_bus, p_volume_db); return;"),
  sampleImport("godot_audio_sample_bus_set_solo", "p_bus, p_enable",
    "globalThis.__godotWorkerAudio.sampleBus('solo', p_bus, Boolean(p_enable)); return;"),
  sampleImport("godot_audio_sample_bus_set_mute", "p_bus, p_enable",
    "globalThis.__godotWorkerAudio.sampleBus('mute', p_bus, Boolean(p_enable)); return;"),
  sampleImport("godot_audio_sample_set_finished_callback", "p_callback",
    "const callback = GodotRuntime.get_func(p_callback); globalThis.__godotWorkerAudio.setFinishedCallback(function (id) { const ptr = GodotRuntime.allocString(id); try { callback(ptr); } finally { GodotRuntime.free(ptr); } }); return;"),
];

const audioEdits = [
  [
    "\tgodot_audio_is_available: function () {",
    "\tgodot_audio_is_available: function () {\n\t\t// GODOTJS_WORKER_AUDIO_IMPORT_V1\n\t\tif (globalThis.__godotWorkerAudio) { return globalThis.__godotWorkerAudio.available() ? 1 : 0; }"
  ],
  [
    "\tgodot_audio_has_worklet: function () {",
    "\tgodot_audio_has_worklet: function () {\n\t\t// GODOTJS_WORKER_AUDIO_IMPORT_V1\n\t\tif (globalThis.__godotWorkerAudio) { return globalThis.__godotWorkerAudio.hasWorklet() ? 1 : 0; }"
  ],
  [
    "\tgodot_audio_has_script_processor: function () {",
    "\tgodot_audio_has_script_processor: function () {\n\t\t// GODOTJS_WORKER_AUDIO_IMPORT_V1\n\t\tif (globalThis.__godotWorkerAudio) { return 0; }"
  ],
  [
    "\tgodot_audio_init: function (\n\t\tp_mix_rate,\n\t\tp_latency,\n\t\tp_state_change,\n\t\tp_latency_update\n\t) {",
    "\tgodot_audio_init: function (\n\t\tp_mix_rate,\n\t\tp_latency,\n\t\tp_state_change,\n\t\tp_latency_update\n\t) {\n\t\t// GODOTJS_WORKER_AUDIO_IMPORT_V1\n\t\tif (globalThis.__godotWorkerAudio) { const audio = globalThis.__godotWorkerAudio; const result = audio.init(GodotRuntime.getHeapValue(p_mix_rate, 'i32'), p_latency, GodotRuntime.get_func(p_state_change), GodotRuntime.get_func(p_latency_update)); if (!result || !Number.isSafeInteger(result.sampleRate) || result.sampleRate <= 0 || !Number.isSafeInteger(result.channels) || result.channels < 1) throw new Error('E_WORKER_AUDIO_INIT'); GodotRuntime.setHeapValue(p_mix_rate, result.sampleRate, 'i32'); GodotOS.atexit(function (resolve, reject) { Promise.resolve(audio.close()).then(resolve, reject); }); return result.channels; }"
  ],
  [
    "\tgodot_audio_resume: function () {",
    "\tgodot_audio_resume: function () {\n\t\t// GODOTJS_WORKER_AUDIO_IMPORT_V1\n\t\tif (globalThis.__godotWorkerAudio) { globalThis.__godotWorkerAudio.resume(); return; }"
  ],
  [
    "\tgodot_audio_input_start: function () {",
    "\tgodot_audio_input_start: function () {\n\t\t// GODOTJS_WORKER_AUDIO_IMPORT_V1\n\t\tif (globalThis.__godotWorkerAudio) { return globalThis.__godotWorkerAudio.inputStart(); }"
  ],
  [
    "\tgodot_audio_input_stop: function () {",
    "\tgodot_audio_input_stop: function () {\n\t\t// GODOTJS_WORKER_AUDIO_IMPORT_V1\n\t\tif (globalThis.__godotWorkerAudio) { globalThis.__godotWorkerAudio.inputStop(); return; }"
  ],
  ...samples,
  [
    "\tgodot_audio_worklet_create: function (channels) {",
    "\tgodot_audio_worklet_create: function (channels) {\n\t\t// GODOTJS_WORKER_AUDIO_IMPORT_V1\n\t\tif (globalThis.__godotWorkerAudio) { globalThis.__godotWorkerAudio.streamCreate(channels); return 0; }"
  ],
  [
    "\tgodot_audio_worklet_start_no_threads: function (\n\t\tp_out_buf,\n\t\tp_out_size,\n\t\tp_out_callback,\n\t\tp_in_buf,\n\t\tp_in_size,\n\t\tp_in_callback\n\t) {",
    "\tgodot_audio_worklet_start_no_threads: function (\n\t\tp_out_buf,\n\t\tp_out_size,\n\t\tp_out_callback,\n\t\tp_in_buf,\n\t\tp_in_size,\n\t\tp_in_callback\n\t) {\n\t\t// GODOTJS_WORKER_AUDIO_IMPORT_V1\n\t\tif (globalThis.__godotWorkerAudio) { globalThis.__godotWorkerAudio.streamStart({ outPtr: p_out_buf, outSamples: p_out_size, inPtr: p_in_buf, inSamples: p_in_size, outCallback: GodotRuntime.get_func(p_out_callback), inCallback: GodotRuntime.get_func(p_in_callback), heap: function () { return HEAPF32; } }); return; }"
  ],
  [
    "\tgodot_audio_script_create: function (buffer_length, channel_count) {",
    "\tgodot_audio_script_create: function (buffer_length, channel_count) {\n\t\t// GODOTJS_WORKER_AUDIO_IMPORT_V1\n\t\tif (globalThis.__godotWorkerAudio) { throw new Error('E_WORKER_AUDIO_SCRIPT_PROCESSOR_UNSUPPORTED'); }"
  ]
];

const layouts={
  "main/main.cpp": {
    "sha256": "8ae41f727f4825757293fc992658b2b29bd515df6714b8c7816ea97be9a06857",
    "edits": [
      [
        "\nError Main::setup2(bool p_show_boot_logo) {",
        "\n#ifdef WEB_ENABLED\n// GODOTJS_WORKER_AUDIO_PREFERENCES_V1: queried only after Main::setup(false).\nextern \"C\" int godot_web_worker_audio_mix_rate() {\n\tGLOBAL_DEF_RST(PropertyInfo(Variant::INT, \"audio/driver/mix_rate\", PROPERTY_HINT_RANGE, \"11025,192000,1,or_greater,suffix:Hz\"), AudioDriverManager::DEFAULT_MIX_RATE);\n\tGLOBAL_DEF_RST(PropertyInfo(Variant::INT, \"audio/driver/mix_rate.web\", PROPERTY_HINT_RANGE, \"0,192000,1,or_greater,suffix:Hz\"), 0);\n\treturn MAX(0, int(GLOBAL_GET(\"audio/driver/mix_rate\")));\n}\nextern \"C\" int godot_web_worker_audio_latency() { return Engine::get_singleton()->get_audio_output_latency(); }\nextern \"C\" const char *godot_web_worker_audio_driver() {\n\tERR_FAIL_INDEX_V(audio_driver_idx, AudioDriverManager::get_driver_count(), \"\");\n\treturn AudioDriverManager::get_driver(audio_driver_idx)->get_name();\n}\n#endif\n\nError Main::setup2(bool p_show_boot_logo) {"
      ],
      [
        "\n/* Static members */",
        "\n#ifdef WEB_ENABLED\n#include <emscripten/emscripten.h>\n#ifndef XR_DISABLED\n#include \"servers/xr/xr_interface.h\"\n#endif\n// GODOTJS_WORKER_DRAW_CREDIT_V1: credit gates drawing, never simulation.\nstatic double godot_worker_draw_step_debt = 0.0;\nextern \"C\" EMSCRIPTEN_KEEPALIVE void godot_web_worker_reset_draw_credit() {\n\tgodot_worker_draw_step_debt = 0.0;\n}\nstatic bool godot_web_worker_draw_allowed(bool p_render_loop_enabled) {\n\t// Preserve the upstream draw(false) resource flush when a project disables rendering.\n\tif (!p_render_loop_enabled) return true;\n#ifndef XR_DISABLED\n\tXRServer *xr_server = XRServer::get_singleton();\n\tif (xr_server) {\n\t\tRef<XRInterface> primary = xr_server->get_primary_interface();\n\t\tif (primary.is_valid() && primary->is_initialized()) return true;\n\t}\n#endif\n\treturn EM_ASM_INT({\n\t\tconst callback = Module['godotWorkerDrawAllowed'];\n\t\treturn typeof callback !== 'function' || callback() !== false ? 1 : 0;\n\t}) != 0;\n}\n#endif\n\n/* Static members */"
      ],
      [
        "Error Main::setup(const char *execpath, int argc, char *argv[], bool p_second_phase) {",
        "Error Main::setup(const char *execpath, int argc, char *argv[], bool p_second_phase) {\n#ifdef WEB_ENABLED\n\tgodot_web_worker_reset_draw_credit();\n\tEM_ASM({ Module['godotWorkerResetDrawCredit'] = Module['_godot_web_worker_reset_draw_credit']; });\n#endif"
      ],
      [
        "void Main::cleanup(bool p_force) {",
        "void Main::cleanup(bool p_force) {\n#ifdef WEB_ENABLED\n\tgodot_web_worker_reset_draw_credit();\n\tEM_ASM({ delete Module['godotWorkerResetDrawCredit']; });\n#endif"
      ],
      [
        "\tGodotProfileZoneGrouped(_profile_zone, \"RenderingServer::draw\");\n#ifdef RD_ENABLED\n\tconst bool has_pending_resources_for_processing = RD::get_singleton() && RD::get_singleton()->has_pending_resources_for_processing();\n#else\n\tconst bool has_pending_resources_for_processing = false;\n#endif // RD_ENABLED\n\tbool wants_present = (DisplayServer::get_singleton()->can_any_window_draw() ||\n\t\t\t\t\t\t\t\t DisplayServer::get_singleton()->has_additional_outputs()) &&\n\t\t\tRenderingServer::get_singleton()->is_render_loop_enabled();\n\n\tif (wants_present || has_pending_resources_for_processing) {\n\t\twants_present |= force_redraw_requested;\n\t\tif ((!force_redraw_requested) && OS::get_singleton()->is_in_low_processor_usage_mode()) {\n\t\t\tif (RenderingServer::get_singleton()->has_changed()) {\n\t\t\t\tRenderingServer::get_singleton()->draw(wants_present, scaled_step); // flush visual commands\n\t\t\t\tEngine::get_singleton()->increment_frames_drawn();\n\t\t\t}\n\t\t} else {\n\t\t\tRenderingServer::get_singleton()->draw(wants_present, scaled_step); // flush visual commands\n\t\t\tEngine::get_singleton()->increment_frames_drawn();\n\t\t\tforce_redraw_requested = false;\n\t\t}\n\t}\n",
        "\tGodotProfileZoneGrouped(_profile_zone, \"RenderingServer::draw\");\n#ifdef RD_ENABLED\n\tconst bool has_pending_resources_for_processing = RD::get_singleton() && RD::get_singleton()->has_pending_resources_for_processing();\n#else\n\tconst bool has_pending_resources_for_processing = false;\n#endif // RD_ENABLED\n\tconst bool render_loop_enabled = RenderingServer::get_singleton()->is_render_loop_enabled();\n\tbool wants_present = (DisplayServer::get_singleton()->can_any_window_draw() ||\n\t\t\t\t\t\t\t\t DisplayServer::get_singleton()->has_additional_outputs()) &&\n\t\t\trender_loop_enabled;\n\n\t// Consult credit only where upstream would really draw. Low-usage/no-change\n\t// iterations and project-disabled/hidden frames must not accrue draw time.\n\tauto draw_frame = [&](bool p_present) -> bool {\n#ifdef WEB_ENABLED\n\t\tif (!godot_web_worker_draw_allowed(render_loop_enabled)) {\n\t\t\tgodot_worker_draw_step_debt += scaled_step;\n\t\t\treturn false;\n\t\t}\n\t\tconst double draw_step = scaled_step + godot_worker_draw_step_debt;\n\t\tRenderingServer::get_singleton()->draw(p_present, draw_step); // flush visual commands\n\t\tgodot_worker_draw_step_debt = 0.0;\n#else\n\t\tRenderingServer::get_singleton()->draw(p_present, scaled_step); // flush visual commands\n#endif\n\t\treturn true;\n\t};\n\tif (wants_present || has_pending_resources_for_processing) {\n\t\twants_present |= force_redraw_requested;\n\t\tif ((!force_redraw_requested) && OS::get_singleton()->is_in_low_processor_usage_mode()) {\n\t\t\tif (RenderingServer::get_singleton()->has_changed() && draw_frame(wants_present)) {\n\t\t\t\tEngine::get_singleton()->increment_frames_drawn();\n\t\t\t}\n\t\t} else if (draw_frame(wants_present)) {\n\t\t\tEngine::get_singleton()->increment_frames_drawn();\n\t\t\tforce_redraw_requested = false;\n\t\t}\n\t}\n"
      ]
    ]
  },
  "platform/web/web_main.cpp": {
    "sha256": "517bed7b4e469d124e24e6b643f22866fb4603acb39d27243ca56cf65ba7cdc2",
    "edits": [
      [
        "#include <emscripten/emscripten.h>",
        "#include <emscripten/emscripten.h>\n#include <emscripten/eventloop.h>\n#include \"servers/audio/audio_server.h\"\n#include \"servers/audio/audio_driver_dummy.h\"\n#include \"scene/main/scene_tree.h\""
      ],
      [
        "static bool shutdown_complete = false;",
        "static bool shutdown_complete = false;\n// GODOTJS_WORKER_RUNTIME_V1: a pending first setup phase owns one keepalive.\nstatic int worker_boot_phase = 0;\nstatic bool worker_boot_keepalive = false;\nstatic uint32_t worker_iteration = 0;\nstatic uint32_t worker_commit_serial = 0;\nstatic bool worker_in_iteration = false;\nextern \"C\" int godot_web_worker_audio_mix_rate();\nextern \"C\" int godot_web_worker_audio_latency();\nextern \"C\" const char *godot_web_worker_audio_driver();\nstatic void worker_release_boot_keepalive() {\n\tif (worker_boot_keepalive) { worker_boot_keepalive = false; emscripten_runtime_keepalive_pop(); }\n}\nextern \"C\" EMSCRIPTEN_KEEPALIVE void godot_web_worker_cancel_start() {\n\tEM_ASM({ Module['godotWorkerBootCancelled'] = true; Module['godotWorkerBootEpoch'] = (Module['godotWorkerBootEpoch'] || 0) + 1; });\n\tif (worker_boot_phase == 1 || worker_boot_phase == 2) { worker_boot_phase = -1; worker_release_boot_keepalive(); }\n\t// A partially constructed phase-1 runtime must be destroyed by its Worker\n\t// owner, not Main::cleanup(), which assumes setup2 initialized all servers.\n}\nextern \"C\" void godot_web_worker_frame_committed() {\n\tif (!worker_in_iteration) return;\n\tworker_commit_serial++;\n\tEM_ASM({ if (Module['godotWorkerCommit']) Module['godotWorkerCommit']($0 >>> 0, $1 >>> 0); }, worker_commit_serial, worker_iteration);\n}"
      ],
      [
        "\tif (os->main_loop_iterate()) {",
        "\tworker_iteration++;\n\tworker_in_iteration = true;\n\tEM_ASM({ if (Module['godotWorkerBeginIteration']) Module['godotWorkerBeginIteration']($0 >>> 0); }, worker_iteration);\n\tconst bool should_exit = os->main_loop_iterate();\n\tworker_in_iteration = false;\n\tEM_ASM({ if (Module['godotWorkerEndIteration']) Module['godotWorkerEndIteration']($0 >>> 0, $1 >>> 0); }, worker_iteration, worker_commit_serial);\n\tif (should_exit) {"
      ],
      [
        "/// When calling main, it is assumed FS is setup and synced.\nextern EMSCRIPTEN_KEEPALIVE int godot_web_main(int argc, char *argv[]) {\n\tgodot_init_profiler();\n\n\tos = new OS_Web();\n\n#ifdef TOOLS_ENABLED\n\tEditorNode::add_init_callback(&EditorDebuggerServerMessagePort::initialize);\n#endif\n\n\t// We must override main when testing is enabled\n\tTEST_MAIN_OVERRIDE\n\n\tError err = Main::setup(argv[0], argc - 1, &argv[1]);\n\n\t// Proper shutdown in case of setup failure.\n\tif (err != OK) {\n\t\t// Will only exit after sync.\n\t\temscripten_set_main_loop(exit_callback, -1, false);\n\t\tgodot_js_os_finish_async(cleanup_after_sync);\n\t\tif (err == ERR_HELP) { // Returned by --help and --version, so success.\n\t\t\treturn EXIT_SUCCESS;\n\t\t}\n\t\treturn EXIT_FAILURE;\n\t}\n\n\tprint_web_header();\n\n\tmain_started = true;\n\n\t// Ease up compatibility.\n\tResourceLoader::set_abort_on_missing_resources(false);\n\n\tint ret = Main::start();\n\tos->set_exit_code(ret);\n\tos->get_main_loop()->initialize();\n#ifdef TOOLS_ENABLED\n\tif (Engine::get_singleton()->is_project_manager_hint() && FileAccess::exists(\"/tmp/preload.zip\")) {\n\t\tPackedStringArray ps;\n\t\tps.push_back(\"/tmp/preload.zip\");\n\t\tSceneTree::get_singleton()->get_root()->emit_signal(SNAME(\"files_dropped\"), ps);\n\t}\n#endif\n\temscripten_set_main_loop(main_loop_callback, -1, false);\n\t// Immediately run the first iteration.\n\t// We are inside an animation frame, we want to immediately draw on the newly setup canvas.\n\tmain_loop_callback();\n\n\treturn os->get_exit_code();\n}\n",
        "static int start_web_runtime() {\n\tprint_web_header();\n\n\tmain_started = true;\n\n\t// Ease up compatibility.\n\tResourceLoader::set_abort_on_missing_resources(false);\n\n\tint ret = Main::start();\n\tos->set_exit_code(ret);\n\tif (ret != EXIT_SUCCESS || !os->get_main_loop()) return EXIT_FAILURE;\n\tos->get_main_loop()->initialize();\n#ifdef TOOLS_ENABLED\n\tif (Engine::get_singleton()->is_project_manager_hint() && FileAccess::exists(\"/tmp/preload.zip\")) {\n\t\tPackedStringArray ps;\n\t\tps.push_back(\"/tmp/preload.zip\");\n\t\tSceneTree::get_singleton()->get_root()->emit_signal(SNAME(\"files_dropped\"), ps);\n\t}\n#endif\n\temscripten_set_main_loop(main_loop_callback, -1, false);\n\t// Immediately run the first iteration.\n\t// We are inside an animation frame, we want to immediately draw on the newly setup canvas.\n\tEM_ASM({ if (Module['preMainLoop']) Module['preMainLoop'](); });\n\tmain_loop_callback();\n\tEM_ASM({ if (Module['postMainLoop']) Module['postMainLoop'](); });\n\n\treturn os->get_exit_code();\n}\n\nextern \"C\" EMSCRIPTEN_KEEPALIVE int godot_web_worker_resume() {\n\tif (worker_boot_phase != 1) return EXIT_FAILURE;\n\tworker_boot_phase = 2;\n\tconst String expected = godot_web_worker_audio_driver();\n\tif (expected == \"Dummy\") {\n\t\t// Explicit no-audio mode has no browser clock or native worker threads.\n\t\t// A Web auto rate of zero must not leak into the native dummy mixer.\n\t\tAudioDriverDummy::get_dummy_singleton()->set_use_threads(false);\n\t\tconst int requested_rate = godot_web_worker_audio_mix_rate();\n\t\tAudioDriverDummy::get_dummy_singleton()->set_mix_rate(requested_rate > 0 ? requested_rate : AudioDriverManager::DEFAULT_MIX_RATE);\n\t}\n\tError err = Main::setup2();\n\tint status = EXIT_FAILURE;\n\tif (err == OK) {\n\t\t// Preserve the selected native driver; failures may not silently fall back.\n\t\tif (AudioDriver::get_singleton() && String(AudioDriver::get_singleton()->get_name()) == expected) status = start_web_runtime();\n\t}\n\tworker_boot_phase = status == EXIT_SUCCESS ? 3 : -1;\n\tworker_release_boot_keepalive();\n\tEM_ASM({\n\t\tif ($0 === 0) { if (Module['godotWorkerStartResolve']) Module['godotWorkerStartResolve'](); }\n\t\telse if (Module['godotWorkerStartReject']) Module['godotWorkerStartReject'](new Error('E_WORKER_NATIVE_START: setup2, audio driver or start failed'));\n\t}, status);\n\treturn status;\n}\n\n/// When calling main, it is assumed FS is setup and synced.\nextern EMSCRIPTEN_KEEPALIVE int godot_web_main(int argc, char *argv[]) {\n\tgodot_init_profiler();\n\tconst bool worker_mode = EM_ASM_INT({ return typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope ? 1 : 0; });\n\tif (worker_mode) {\n\t\tEM_ASM({\n\t\t\tconst audio = globalThis.__godotWorkerAudio;\n\t\t\tif (!audio || typeof audio.prepare !== 'function' || !audio.available()) throw new Error('E_WORKER_AUDIO_BOOTSTRAP: install the declared audio bridge before OS_Web');\n\t\t\tif (typeof Module['godotWorkerStartResolve'] !== 'function') throw new Error('E_WORKER_START_API');\n\t\t});\n\t}\n\tos = new OS_Web();\n#ifdef TOOLS_ENABLED\n\tEditorNode::add_init_callback(&EditorDebuggerServerMessagePort::initialize);\n#endif\n\tTEST_MAIN_OVERRIDE\n\tError err = Main::setup(argv[0], argc - 1, &argv[1], !worker_mode);\n\tif (err != OK) {\n\t\tif (worker_mode) {\n\t\t\tEM_ASM({ if (Module['godotWorkerStartReject']) Module['godotWorkerStartReject'](new Error('E_WORKER_NATIVE_SETUP')); });\n\t\t\treturn EXIT_FAILURE;\n\t\t}\n\t\temscripten_set_main_loop(exit_callback, -1, false);\n\t\tgodot_js_os_finish_async(cleanup_after_sync);\n\t\treturn err == ERR_HELP ? EXIT_SUCCESS : EXIT_FAILURE;\n\t}\n\tif (!worker_mode) return start_web_runtime();\n\tworker_boot_phase = 1;\n\tworker_boot_keepalive = true;\n\temscripten_runtime_keepalive_push();\n\tEM_ASM({\n\t\tconst epoch = Module['godotWorkerBootEpoch'] = (Module['godotWorkerBootEpoch'] || 0) + 1;\n\t\tModule['godotWorkerBootCancelled'] = false;\n\t\tconst preferences = ({ mixRate: $0, latencyMs: $1, driver: UTF8ToString($2) });\n\t\tconst active = function () { return !Module['godotWorkerBootCancelled'] && Module['godotWorkerBootEpoch'] === epoch; };\n\t\tPromise.resolve().then(function () {\n\t\t\tif (!active()) return;\n\t\t\treturn globalThis.__godotWorkerAudio.prepare(preferences);\n\t\t}).then(function () {\n\t\t\tif (active()) Module['_godot_web_worker_resume']();\n\t\t}).catch(function (error) {\n\t\t\tif (!active()) return;\n\t\t\tModule['_godot_web_worker_cancel_start']();\n\t\t\tif (Module['godotWorkerStartReject']) Module['godotWorkerStartReject'](error);\n\t\t});\n\t}, godot_web_worker_audio_mix_rate(), godot_web_worker_audio_latency(), godot_web_worker_audio_driver());\n\treturn EXIT_SUCCESS;\n}\n"
      ]
    ]
  },
  "platform/web/display_server_web.cpp": {
    "sha256": "da9f07d94066802d44d9ec7ef13e92cb5d979db7a9336178848e1e32bf2936bc",
    "edits": [
      [
        "void DisplayServerWeb::swap_buffers() {",
        "extern \"C\" void godot_web_worker_frame_committed();\n\nvoid DisplayServerWeb::swap_buffers() {"
      ],
      [
        "\t\temscripten_webgl_commit_frame();\n\t}\n#endif\n}\n",
        "\t\tif (emscripten_webgl_commit_frame() == EMSCRIPTEN_RESULT_SUCCESS) {\n\t\t\tgodot_web_worker_frame_committed();\n\t\t}\n\t}\n#endif\n}\n"
      ]
    ]
  },
  "platform/web/js/engine/engine.js": {
    "sha256": "208dc2f81b946f9a12224f48a0eb9885f0af302a408270b892e99a27c6d5dab8",
    "edits": [
      [
        "\t\t\t\t\treturn new Promise(function (resolve, reject) {\n\t\t\t\t\t\tfor (const file of preloader.preloadedFiles)",
        "\t\t\t\t\tconst runtime = me.rtenv;\n\t\t\t\t\tconst workerMode = typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope;\n\t\t\t\t\tconst startPromise = new Promise(function (resolve, reject) {\n\t\t\t\t\t\tif (workerMode) {\n\t\t\t\t\t\t\t// GODOTJS_WORKER_START_BARRIER_V1\n\t\t\t\t\t\t\tlet settled = false;\n\t\t\t\t\t\t\truntime['godotWorkerStartResolve'] = function () { if (!settled) { settled = true; resolve(); } };\n\t\t\t\t\t\t\truntime['godotWorkerStartReject'] = function (error) { if (!settled) { settled = true; reject(error); } };\n\t\t\t\t\t\t\truntime['godotWorkerCancelStart'] = function () {\n\t\t\t\t\t\t\t\tif (settled) return;\n\t\t\t\t\t\t\t\tif (typeof runtime['_godot_web_worker_cancel_start'] === 'function') runtime['_godot_web_worker_cancel_start']();\n\t\t\t\t\t\t\t\truntime['godotWorkerStartReject'](new DOMException('Worker startup cancelled', 'AbortError'));\n\t\t\t\t\t\t\t};\n\t\t\t\t\t\t}\n\t\t\t\t\t\tfor (const file of preloader.preloadedFiles)"
      ],
      [
        "\t\t\t\t\t\tme.installServiceWorker();\n\t\t\t\t\t\tresolve();\n\t\t\t\t\t});",
        "\t\t\t\t\t\tme.installServiceWorker();\n\t\t\t\t\t\tif (!workerMode) resolve();\n\t\t\t\t\t});\n\t\t\t\t\tif (workerMode) runtime['godotWorkerStartPromise'] = startPromise;\n\t\t\t\t\treturn startPromise;"
      ]
    ]
  },
  "platform/web/js/libs/library_godot_audio.js": {
    "sha256": "d2b0e5a2451606b36c115c92e75e3dc9d398880831ff26d068f4823be38165dd",
    "edits": audioEdits
  },
  "platform/web/audio_driver_web.cpp": {
    "sha256": "98cda2c3b118370115ce068093676f898ba847be2c3b4d1bb55b315e9835cb01",
    "edits": [
      [
        "\tVector<AudioFrame> frames;\n\tint frames_total = mix_rate * length;",
        "\tVector<AudioFrame> frames;\n\t// GODOTJS_WORKER_SAMPLE_ADMISSION_V1: reject before native decode buffers.\n\tconst double frames_estimate = mix_rate * length;\n\tERR_FAIL_COND_MSG(!Math::is_finite(frames_estimate) || frames_estimate < 0 || frames_estimate > INT32_MAX / 2, \"Invalid sample decode size.\");\n\tconst int frames_total = int(frames_estimate);\n\tconst bool sample_cancelled = EM_ASM_INT({\n\t\tconst audio = globalThis.__godotWorkerAudio;\n\t\tif (!audio) return 0;\n\t\t// Revoked audio can still be called by the current native frame before quit.\n\t\tif (!audio.available()) return 1;\n\t\tif (!audio.samplePreflight($0, 2)) throw new Error('E_WORKER_SAMPLE_BUDGET');\n\t\treturn 0;\n\t}, frames_total);\n\tif (sample_cancelled) return;"
      ]
    ]
  },
  "platform/web/js/libs/library_godot_input.js": {
    "sha256": "c44dedf40e2e693fd9fc82138ef2b0a684cb23646f8bdd5c9087ea567269aa3c",
    "edits": [
      // The host has already collected every directory page. Pass cancellation
      // through the reader and return credit after the native callback completes.
      ['\t\t\t\t\t\tresolve();\n\t\t\t\t\t});\n\t\t\t\t}));\n\t\t\t};\n\t\t\tdrop.add_file',
       '\t\t\t\t\t\tresolve();\n\t\t\t\t\t}, reject);\n\t\t\t\t}));\n\t\t\t};\n\t\t\tdrop.add_file'],
      ['GodotInputDragDrop.process(drop).then(function () {',
       'return GodotInputDragDrop.process(drop).then(function () {\n\t\t\t\tif (ev.godotDropIsActive && !ev.godotDropIsActive()) throw new Error("E_WORKER_DROP_RETIRED");'],
      ['const out = [ROOT];', 'const out = [ROOT];\n\t\t\t\ttry {'],
      ['callback(out);\n\t\t\t}).catch(function (err) {',`callback(out);
                } catch (error) {
                    // Native normally removes ROOT. Discard partial copies if delivery fails.
                    if (ev.godotDropComplete) {
                        try {
                            for (const file of drop.files) if (FS.analyzePath(file.path).exists) FS.unlink(file.path);
                            for (const dir of drop.dirs.reverse()) if (FS.analyzePath(dir).exists) FS.rmdir(dir);
                            if (FS.analyzePath(ROOT).exists) FS.rmdir(ROOT);
                        } catch (cleanup) {
                            throw new AggregateError([error, cleanup], error.message + ': ' + cleanup.message);
                        }
                    }
                    throw error;
                }
            }).catch(function (err) {
                if (ev.godotDropComplete) throw err;`],
      ['GodotInputDragDrop._process_event(ev, callback);',`if (!ev.godotDropComplete) return GodotInputDragDrop._process_event(ev, callback);
                try {
                    return GodotInputDragDrop._process_event(ev, callback).then(
                        () => ev.godotDropComplete(), (error) => ev.godotDropComplete(error));
                } catch (error) {
                    ev.godotDropComplete(error);
                }`],
    ]
  },
  "servers/audio/audio_server.cpp": {
    "sha256": "fe8cdc3653a62c7232e12e50bec58b17ce41aa9ca6565e06c2cfd11fd54bcdea",
    "edits": [
      [
        "\tfor (int i = 0; i < AudioDriverManager::get_driver_count(); i++) {\n\t\tAudioDriverManager::get_driver(i)->finish();\n\t}\n\n\tfor (int i = 0; i < buses.size(); i++) {",
        "\tfor (int i = 0; i < AudioDriverManager::get_driver_count(); i++) {\n\t\tAudioDriverManager::get_driver(i)->finish();\n\t}\n\n#if defined(WEB_ENABLED) && !defined(THREADS_ENABLED)\n\t// GODOTJS_THREADLESS_AUDIO_SHUTDOWN_V1: no mixer can retire a final fade after Web audio closes.\n\t// Main::cleanup has already finished script languages; do not call user playback virtuals here.\n\t// The vector still owns each sample while its playback/sample Ref cycle is detached.\n\tfor (const Ref<AudioSamplePlayback> &sample : sample_playback_list) {\n\t\tif (sample.is_valid() && sample->stream_playback.is_valid()) {\n\t\t\tsample->stream_playback->set_sample_playback(nullptr);\n\t\t}\n\t}\n\tsample_playback_list.clear();\n\t{\n\t\tfor (AudioStreamPlaybackListNode *playback : playback_list) {\n\t\t\tplayback->state.store(AudioStreamPlaybackListNode::AWAITING_DELETION);\n\t\t\t_delete_stream_playback_list_node(playback);\n\t\t}\n\t}\n\t// SafeList deletions run only after the range iterators have left scope.\n\tplayback_list.maybe_cleanup();\n\t{\n\t\tfor (AudioStreamPlaybackBusDetails *details : bus_details_graveyard) {\n\t\t\tbus_details_graveyard.erase(details, [](AudioStreamPlaybackBusDetails *p) { delete p; });\n\t\t}\n\t}\n\tbus_details_graveyard.maybe_cleanup();\n\t{\n\t\tfor (AudioStreamPlaybackBusDetails *details : bus_details_graveyard_frame_old) {\n\t\t\tbus_details_graveyard_frame_old.erase(details, [](AudioStreamPlaybackBusDetails *p) { delete p; });\n\t\t}\n\t}\n\tbus_details_graveyard_frame_old.maybe_cleanup();\n#endif\n\n\tfor (int i = 0; i < buses.size(); i++) {"
      ]
    ]
  },
  "modules/webrtc/library_godot_webrtc.js": {
    "sha256": "c9321eb9398917f689f6a07b5265ca3b8b392e5080b81a6edd89d6084c948a6e",
    "edits": [
      [
        "\t\t\tconn.ondatachannel = null;\n\t\t\tIDHandler.remove(p_id);",
        "\t\t\tconn.ondatachannel = null;\n\t\t\t// GODOTJS_WORKER_RTC_DESTROY_V1: broker handles require explicit retirement.\n\t\t\ttry {\n\t\t\t\tif (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {\n\t\t\t\t\tconn.close();\n\t\t\t\t}\n\t\t\t} finally {\n\t\t\t\tIDHandler.remove(p_id);\n\t\t\t}"
      ],
      [
        "\t\t// Callbacks\n\t\tcreate: function",
        "\t\t// GODOTJS_WORKER_RTC_LIFETIME_V1: do not reuse old native userdata after close/reinitialize.\n\t\tis_current: function (p_id, p_connection) {\n\t\t\tconst worker = typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope;\n\t\t\treturn !worker || (IDHandler.get(p_id) === p_connection && p_connection.signalingState !== 'closed');\n\t\t},\n\n\t\t// Callbacks\n\t\tcreate: function"
      ],
      [
        "\tgodot_js_rtc_pc_offer_create: function (p_id, p_obj, p_on_session, p_on_error) {\n\t\tconst ref = IDHandler.get(p_id);\n\t\tif (!ref) {\n\t\t\treturn;\n\t\t}\n\t\tconst onsession = GodotRuntime.get_func(p_on_session).bind(null, p_obj);\n\t\tconst onerror = GodotRuntime.get_func(p_on_error).bind(null, p_obj);\n\t\tref.createOffer().then(function (session) {\n\t\t\tGodotRTCPeerConnection.onsession(p_id, onsession, session);\n\t\t}).catch(function (error) {\n\t\t\tGodotRTCPeerConnection.onerror(p_id, onerror, error);\n\t\t});\n\t},\n",
        "\tgodot_js_rtc_pc_offer_create: function (p_id, p_obj, p_on_session, p_on_error) {\n\t\tconst ref = IDHandler.get(p_id);\n\t\tif (!ref) {\n\t\t\treturn;\n\t\t}\n\t\tconst onsession = GodotRuntime.get_func(p_on_session).bind(null, p_obj);\n\t\tconst onerror = GodotRuntime.get_func(p_on_error).bind(null, p_obj);\n\t\tref.createOffer().then(function (session) {\n\t\t\tif (!GodotRTCPeerConnection.is_current(p_id, ref)) return;\n\t\t\tGodotRTCPeerConnection.onsession(p_id, onsession, session);\n\t\t}).catch(function (error) {\n\t\t\tif (!GodotRTCPeerConnection.is_current(p_id, ref)) return;\n\t\t\tGodotRTCPeerConnection.onerror(p_id, onerror, error);\n\t\t});\n\t},\n"
      ],
      [
        "\tgodot_js_rtc_pc_local_description_set: function (p_id, p_type, p_sdp, p_obj, p_on_error) {\n\t\tconst ref = IDHandler.get(p_id);\n\t\tif (!ref) {\n\t\t\treturn;\n\t\t}\n\t\tconst type = GodotRuntime.parseString(p_type);\n\t\tconst sdp = GodotRuntime.parseString(p_sdp);\n\t\tconst onerror = GodotRuntime.get_func(p_on_error).bind(null, p_obj);\n\t\tref.setLocalDescription({\n\t\t\t'sdp': sdp,\n\t\t\t'type': type,\n\t\t}).catch(function (error) {\n\t\t\tGodotRTCPeerConnection.onerror(p_id, onerror, error);\n\t\t});\n\t},\n",
        "\tgodot_js_rtc_pc_local_description_set: function (p_id, p_type, p_sdp, p_obj, p_on_error) {\n\t\tconst ref = IDHandler.get(p_id);\n\t\tif (!ref) {\n\t\t\treturn;\n\t\t}\n\t\tconst type = GodotRuntime.parseString(p_type);\n\t\tconst sdp = GodotRuntime.parseString(p_sdp);\n\t\tconst onerror = GodotRuntime.get_func(p_on_error).bind(null, p_obj);\n\t\tref.setLocalDescription({\n\t\t\t'sdp': sdp,\n\t\t\t'type': type,\n\t\t}).catch(function (error) {\n\t\t\tif (!GodotRTCPeerConnection.is_current(p_id, ref)) return;\n\t\t\tGodotRTCPeerConnection.onerror(p_id, onerror, error);\n\t\t});\n\t},\n"
      ],
      [
        "\tgodot_js_rtc_pc_remote_description_set: function (p_id, p_type, p_sdp, p_obj, p_session_created, p_on_error) {\n\t\tconst ref = IDHandler.get(p_id);\n\t\tif (!ref) {\n\t\t\treturn;\n\t\t}\n\t\tconst type = GodotRuntime.parseString(p_type);\n\t\tconst sdp = GodotRuntime.parseString(p_sdp);\n\t\tconst onerror = GodotRuntime.get_func(p_on_error).bind(null, p_obj);\n\t\tconst onsession = GodotRuntime.get_func(p_session_created).bind(null, p_obj);\n\t\tref.setRemoteDescription({\n\t\t\t'sdp': sdp,\n\t\t\t'type': type,\n\t\t}).then(function () {\n\t\t\tif (type !== 'offer') {\n\t\t\t\treturn Promise.resolve();\n\t\t\t}\n\t\t\treturn ref.createAnswer().then(function (session) {\n\t\t\t\tGodotRTCPeerConnection.onsession(p_id, onsession, session);\n\t\t\t});\n\t\t}).catch(function (error) {\n\t\t\tGodotRTCPeerConnection.onerror(p_id, onerror, error);\n\t\t});\n\t},\n",
        "\tgodot_js_rtc_pc_remote_description_set: function (p_id, p_type, p_sdp, p_obj, p_session_created, p_on_error) {\n\t\tconst ref = IDHandler.get(p_id);\n\t\tif (!ref) {\n\t\t\treturn;\n\t\t}\n\t\tconst type = GodotRuntime.parseString(p_type);\n\t\tconst sdp = GodotRuntime.parseString(p_sdp);\n\t\tconst onerror = GodotRuntime.get_func(p_on_error).bind(null, p_obj);\n\t\tconst onsession = GodotRuntime.get_func(p_session_created).bind(null, p_obj);\n\t\tref.setRemoteDescription({\n\t\t\t'sdp': sdp,\n\t\t\t'type': type,\n\t\t}).then(function () {\n\t\t\tif (!GodotRTCPeerConnection.is_current(p_id, ref)) return;\n\t\t\tif (type !== 'offer') {\n\t\t\t\treturn Promise.resolve();\n\t\t\t}\n\t\t\treturn ref.createAnswer().then(function (session) {\n\t\t\t\tif (!GodotRTCPeerConnection.is_current(p_id, ref)) return;\n\t\t\t\tGodotRTCPeerConnection.onsession(p_id, onsession, session);\n\t\t\t});\n\t\t}).catch(function (error) {\n\t\t\tif (!GodotRTCPeerConnection.is_current(p_id, ref)) return;\n\t\t\tGodotRTCPeerConnection.onerror(p_id, onerror, error);\n\t\t});\n\t},\n"
      ],
      [
        "\tgodot_js_rtc_pc_ice_candidate_add: function (p_id, p_mid_name, p_mline_idx, p_sdp) {\n\t\tconst ref = IDHandler.get(p_id);\n\t\tif (!ref) {\n\t\t\treturn;\n\t\t}\n\t\tconst sdpMidName = GodotRuntime.parseString(p_mid_name);\n\t\tconst sdpName = GodotRuntime.parseString(p_sdp);\n\t\tref.addIceCandidate(new RTCIceCandidate({\n\t\t\t'candidate': sdpName,\n\t\t\t'sdpMid': sdpMidName,\n\t\t\t'sdpMlineIndex': p_mline_idx,\n\t\t}));\n\t},\n",
        "\tgodot_js_rtc_pc_ice_candidate_add: function (p_id, p_mid_name, p_mline_idx, p_sdp) {\n\t\tconst ref = IDHandler.get(p_id);\n\t\tif (!ref) {\n\t\t\treturn;\n\t\t}\n\t\tconst sdpMidName = GodotRuntime.parseString(p_mid_name);\n\t\tconst sdpName = GodotRuntime.parseString(p_sdp);\n\t\tconst pending = ref.addIceCandidate(new RTCIceCandidate({\n\t\t\t'candidate': sdpName,\n\t\t\t'sdpMid': sdpMidName,\n\t\t\t'sdpMlineIndex': p_mline_idx,\n\t\t}));\n\t\tif (typeof WorkerGlobalScope !== 'undefined' && globalThis instanceof WorkerGlobalScope) {\n\t\t\t// Retire late close rejections; active errors retain their original rejected-Promise behavior.\n\t\t\tpending.catch(function (error) {\n\t\t\t\tif (GodotRTCPeerConnection.is_current(p_id, ref)) throw error;\n\t\t\t});\n\t\t}\n\t},\n"
      ]
    ]
  }
};
layouts['platform/web/web_main.cpp'].edits.push(...WEB_LIFECYCLE_MAIN_EDITS);
export const WORKER_RUNTIME_PATHS=Object.freeze([...Object.keys(layouts),WORKER_XR_PATH]);
const hash=source=>createHash('sha256').update(source).digest('hex');
const count=(source,text)=>source.split(text).length-1;
export function patchWorkerRuntimeFile(path,source){
 if(path===WORKER_XR_PATH){
  if(hash(readFileSync(new URL('./patch-web-worker-xr.mjs',import.meta.url)))!==XR_IMPLEMENTATION_SHA256)throw Error('E_WORKER_XR_IMPLEMENTATION_DRIFT');
  return {...patchWorkerXR(source),patchId:WORKER_RUNTIME_PATCH};
 }
 const layout=layouts[path];if(!layout||typeof source!=='string')throw Error('E_WORKER_RUNTIME_PATCH_UNSUPPORTED: '+path);
 let original=source;
 if(hash(source)!==layout.sha256){
  for(const [before,after]of [...layout.edits].reverse()){if(count(original,after)!==1)throw Error('E_WORKER_RUNTIME_PATCH_UNSUPPORTED: changed or partial '+path);original=original.replace(after,before);}
  if(hash(original)!==layout.sha256)throw Error('E_WORKER_RUNTIME_PATCH_UNSUPPORTED: modified '+path);
  return {code:source,changed:false,patchId:WORKER_RUNTIME_PATCH};
 }
 let code=source;for(const [before,after]of layout.edits){if(count(code,before)!==1)throw Error('E_WORKER_RUNTIME_PATCH_UNSUPPORTED: anchor '+path);code=code.replace(before,after);}
 return {code,changed:true,patchId:WORKER_RUNTIME_PATCH};
}
export function workerRuntimeBuildProof(patches){
 const records=patches.filter(record=>record.patchId===WORKER_RUNTIME_PATCH);
 if(records.length!==WORKER_RUNTIME_PATHS.length)throw Error('E_WORKER_RUNTIME_PROOF: incomplete patched source set');
 const files={};let implementation;for(const path of WORKER_RUNTIME_PATHS){
  const found=records.filter(record=>record.path===path),edges=patches.filter(record=>record.path===path);
  if(found.length!==1||!found[0].implementation?.sha256)throw Error('E_WORKER_RUNTIME_PROOF: '+path);
  let previous;for(const edge of edges){if(!(/^[a-f0-9]{64}$/).test(edge.beforeSha256)||!(/^[a-f0-9]{64}$/).test(edge.afterSha256)||previous&&previous!==edge.beforeSha256)throw Error('E_WORKER_RUNTIME_PROOF: broken source chain '+path);previous=edge.afterSha256;}
  files[path]=previous;implementation=found[0].implementation;
 }
 return {runtimeAbi:{...WORKER_RUNTIME_ABI},workerPatch:{patchId:WORKER_RUNTIME_PATCH,version:1,implementation,files}};
}
