# Godot 4.8 回归

Native、Web 和 Playground 统一使用 Godot `4.8-stable`（`6b1d9928daae3867beddb1110a99468b4b09cf34`）。
以下命令在 Linux x86_64 上运行，使用 Node 24、pnpm 10.11、SCons 4.10、
Python 的 `zstandard` 包、Emscripten 6.0.12 和 Chromium。需要安装 Godot 编译依赖。
Native 使用无窗口编辑器，Web 使用 Chromium。基础矩阵使用精简构建，完整 3D Playground 另行编译。
测试项目会创建 JSWorker，要求启用线程。浏览器测试服务器提供跨源隔离响应头。
补丁命令的 `--threads` 会关闭只支持单线程的 GameProbe 和 InputScript。

4.8 将 RegEx 移入核心。显式 Web 构建同时启用 `tilemap` 与 `visual_shader`。
Web 模板沿用上游的 Worklet 线程退出检查、代理入口和画布缓冲分配。
音频上下文退出、播放对象回收和 Worker 回调仍由项目补丁处理。
资源工具继续写入 PCK v3，并能读取 v3 和 v4。切换版本后需重新生成导入缓存与发布清单。

## 准备源码

在已提交适配代码的仓库根目录运行。将 `SOURCE` 指向干净的上游 checkout。
每个目标使用独立的源码目录，避免补丁和生成文件混用。
Native 和 Web 构建脚本会在修改文件前检查已有构建目录的 Godot 版本。
升级时为新引擎创建独立构建目录。切换前的版本可从 Git 历史恢复。

```bash
set -euo pipefail
SOURCE=/path/to/godot
test "$(git -C "$SOURCE" rev-parse HEAD)" = 6b1d9928daae3867beddb1110a99468b4b09cf34
git submodule update --init quickjs-ng
pnpm install --frozen-lockfile
pnpm -C tests/project install --ignore-workspace --frozen-lockfile
pnpm build
node scripts/test/check-godot-48.mjs "$SOURCE"

WORK=$(mktemp -d)
N="$WORK/native"
B="$WORK/web"
prepare_engine() {
  local root="$1"
  mkdir -p "$root/modules/GodotJS"
  git -C "$SOURCE" archive HEAD | tar -xf - -C "$root"
  git archive HEAD | tar -xf - -C "$root/modules/GodotJS"
  cp -a scripts/out "$root/modules/GodotJS/scripts/"
  cp -a impl/web/js "$root/modules/GodotJS/impl/web/"
  if [[ "$2" = qjs ]]; then
    mkdir -p "$root/modules/GodotJS/quickjs-ng"
    git -C quickjs-ng archive HEAD | tar -xf - -C "$root/modules/GodotJS/quickjs-ng"
  fi
  if [[ "$3" = web ]]; then
    node scripts/release/patch-web-engine.mjs "$root" --threads > "$root.json"
  else
    node scripts/test/prepare-native-engine.mjs --godot-source "$root" --out "$root.json"
  fi
}
prepare_engine "$N" qjs native
prepare_engine "$B" browser web
```

## 编译

```bash
common=(-j4 skip_js_runtime=yes debug_symbols=no modules_enabled_by_default=no
  module_GodotJS_enabled=yes module_tilemap_enabled=yes module_godot_physics_2d_enabled=yes
  module_jpg_enabled=yes module_gdscript_enabled=yes module_freetype_enabled=yes
  module_svg_enabled=yes module_text_server_fb_enabled=yes)
(cd "$N" && scons "${common[@]}" platform=linuxbsd target=editor optimize=none arch=x86_64 \
  use_quickjs_ng=yes tests=yes module_zip_enabled=yes vulkan=no opengl3=no x11=no wayland=no alsa=no \
  pulseaudio=no dbus=no speechd=no udev=no sdl=no fontconfig=no accesskit=no)
# 在已激活 emsdk 6.0.12 的 shell 中运行
(cd "$B" && scons "${common[@]}" platform=web target=template_debug optimize=none threads=yes \
  dlink_enabled=no module_godot_physics_3d_enabled=yes module_websocket_enabled=yes \
  lto=none use_closure_compiler=no)
```

## 验证

`GODOT` 用于生成测试项目的 TypeScript 声明。显式指定矩阵使用的运行时、导出器和模板。
矩阵在生成类型前核对各编辑器的版本，并从 Linux 发布版和 Web 的启动日志中核对模板版本。
具名后端目标还会核对测试项目报告的 `godot-jsb.impl`。即使传入 `--skip-builds`，
矩阵会拒绝旧版引擎及与目标不符的 JavaScript 运行时。

```bash
export GODOT="$N/bin/godot.linuxbsd.editor.x86_64"
export GODOTJS_TEST_HOST_QJS="$GODOT" GODOTJS_TEST_WEB_EXPORTER="$GODOT"
export GODOTJS_TEST_WEB_BROWSER_TEMPLATE="$B/bin/godot.web.template_debug.wasm32.zip"
export GODOTJS_TEST_WEB_EXTENSIONS=0
export GODOTJS_TEST_BROWSER="$(command -v chromium)" BROWSER_EXECUTABLE="$(command -v chromium)"
"$GODOT" --version
pnpm test -- --runtimes host-qjs,web-browser --skip-builds --check-editor-cleanup
mkdir -p "$WORK/unit/modules" "$WORK/unit/tests"
ln -s "$N/tests/data" "$WORK/unit/tests/data"
ln -s "$PWD" "$WORK/unit/modules/GodotJS"
(cd "$WORK/unit" && "$GODOT" --headless --test '--test-case=[jsb]*,[jsb.internal]*')
node scripts/test/resource-format-probe.mjs --mode binary --godot "$GODOT" --out "$WORK/resources"
pnpm test:browser:unit
```

检查矩阵中的 `host-qjs` 和 `web-browser` 均为 `PASS`，C++ 测试计数大于零且无失败。
资源探针用浏览器 Worker 生成二进制资源，比较 Node 端输出，再由 Native 加载生成的 PCK。

## 增加 V8、Web QuickJS 和发布模板

以下命令接续上面的步骤，复用编译参数和验证环境。
`V8_DEPS` 指向包含 `v8/`、`lws/` 的 SDK 目录，本次使用 V8 12.4.254.21 和
libwebsockets 4.3.5 的 Linux x86_64 预编译库。

```bash
V="$WORK/v8"
Q="$WORK/web-qjs"
L="$WORK/linux-release"
R="$WORK/web-release"
native=(platform=linuxbsd arch=x86_64 vulkan=no opengl3=no x11=no wayland=no alsa=no
  pulseaudio=no dbus=no speechd=no udev=no sdl=no fontconfig=no accesskit=no)
web=(platform=web threads=yes dlink_enabled=no module_godot_physics_3d_enabled=yes
  module_websocket_enabled=yes lto=none use_closure_compiler=no)
release=(target=template_release optimize=size)

prepare_engine "$V" v8 native
ln -s "${V8_DEPS:?}/v8" "$V8_DEPS/lws" "$V/modules/GodotJS/"
(cd "$V" && scons "${common[@]}" "${native[@]}" target=editor optimize=none tests=yes module_zip_enabled=yes cxxflags=-I.)
prepare_engine "$L" qjs native
(cd "$L" && scons "${common[@]}" "${native[@]}" "${release[@]}" use_quickjs_ng=yes \
  lto=none module_godot_physics_3d_enabled=yes)
prepare_engine "$Q" qjs web
(cd "$Q" && scons "${common[@]}" "${web[@]}" target=template_debug optimize=none use_quickjs_ng=yes)
prepare_engine "$R" browser web
(cd "$R" && scons "${common[@]}" "${web[@]}" "${release[@]}")

export GODOTJS_TEST_HOST_V8="$V/bin/godot.linuxbsd.editor.x86_64"
export GODOTJS_TEST_WEB_QJS_TEMPLATE="$Q/bin/godot.web.template_debug.wasm32.zip"
export GODOTJS_TEST_LINUX_RELEASE_TEMPLATE="$L/bin/godot.linuxbsd.template_release.x86_64"
export GODOTJS_TEST_WEB_RELEASE_TEMPLATE="$R/bin/godot.web.template_release.wasm32.zip"
pnpm test -- --runtimes host-v8,host-qjs,linux-release,web-release,web-browser,web-qjs \
  --skip-builds --check-editor-cleanup
(cd "$WORK/unit" && "$GODOTJS_TEST_HOST_V8" --headless --test '--test-case=[jsb]*,[jsb.internal]*')
```

`--check-editor-cleanup` 会检查类型生成后的 CanvasItem、ObjectDB 和资源泄漏日志。
发布目标需要显式选择，使用 `--export-release`，并要求运行时报告 `template_release`。
`web-browser` 和 `web-qjs` 要求调试模板。使用 `--skip-builds` 时，矩阵也会检查实际运行的模板模式。
导出预设包含 `config/test.notcsv`，以便验证 Papa Parse 读取实际文件。
Native 检查 `OS.execute` 能启动 Node。Web 未提供 `EngineConfig.onExecute`，检查返回值为 -1 且输出为空。
浏览器断言失败和 GodotJS 报告的未捕获异常都会使测试失败。

## 真实 pthread 释放和 XR 双目渲染

`proxy-pthread` 使用独立的引擎构建。下面的测试读取构建报告、核对模板哈希，
在跨源隔离的 Chromium 中启动引擎并检查退出事件。XR 用例可使用软件 WebGL。

```bash
node scripts/test/build-browser-engine.mjs --godot-source "$SOURCE" \
  --build-dir "$WORK/proxy" --out "$WORK/proxy.json" --target template_release \
  --profile engine-2d-v1 --execution-model proxy-pthread --jobs 2
GODOTJS_WEB_ENGINE_REPORT="$WORK/proxy.json" GODOT_XR_GPU_TEST=1 pnpm test:browser:unit
node scripts/test/browser-pthread-integration.mjs --engine-report "$WORK/proxy.json" --out "$WORK/pthread"
node scripts/test/web-worker-transfer-probe.mjs --report "$WORK/proxy.json" \
  --out "$WORK/transfer" --rounds 100 --batch 64
```

## 完整 3D Playground

将 `GODOT_IMPORTER` 指向带 glTF 的官方 4.8-stable 编辑器。此处使用同一个编辑器导入和导出。
浏览器测试直接加载构建出的站点。完整引擎验收默认在 Chromium 中额外执行 50 轮音频预览。

```bash
node scripts/test/build-browser-engine.mjs --godot-source "$SOURCE" \
  --build-dir "$WORK/full" --out "$WORK/full.json" --target template_release \
  --profile full-engine-v1 --execution-model window --jobs 4
GODOT_SOURCE="$SOURCE" GODOT="${GODOT_IMPORTER:?}" GODOT_IMPORTER="$GODOT_IMPORTER" \
  node apps/playground/scripts/build.mjs --engine-report "$WORK/full.json" \
  --work-dir "$WORK/site-build" --out "$WORK/site" --skip-sdk-build
export PLAYGROUND_TEST_DIRECTORY="$WORK/site"
export PLAYWRIGHT_CHROMIUM_EXECUTABLE="$(command -v chromium)"
for suite in shell resource-converters engine-bridge full-engine; do
  node "apps/playground/scripts/browser-${suite}-test.mjs"
done
```

## 本次验证结果

本次使用 Linux x86_64、Chromium 154 和 SwiftShader。V8 编辑器复用了同配置下
已编译的 Godot 核心，重新编译了 GodotJS 模块和测试入口并重新链接。

| 检查 | 结果 |
| --- | --- |
| 运行时矩阵 | `host-v8`、`host-qjs`、`linux-release`、`web-release`、`web-browser`、`web-qjs` 全部通过，每个目标完成 3 轮 JSWorker 通信 |
| 发布版 | Linux QuickJS-NG 和 Web 浏览器 JS 均输出 `GODOTJS_TEST_TEMPLATE_RELEASE` 和 `GODOTJS_TEST_PROJECT_COMPLETED` |
| Native C++ QuickJS-NG | 68 个用例、1,625 条断言通过 |
| Native C++ V8 | 63 个用例、1,575 条断言通过 |
| SDK 与 Playground | 引擎和项目工具 863 项、Playground 610 项通过。Playground 用 `--test-concurrency=1` 避免前端构建争抢 CPU |
| Playground 资源包 | 官方 4.8 导出的 PCK v4 和 SDK 生成的 PCK v3 均通过索引与内容校验。2D 两个包分别有 42、37 项，完整 3D 分别有 115、110 项 |
| 完整 3D Playground | 48 个引擎模块，72 项资源。界面 10 项、资源转换 7 项、引擎桥接 8 项、完整引擎 16 项验收通过。64 个音频上下文全部关闭 |
| 二进制资源探针 | 浏览器 Worker 与 Node 的输出一致，Native 与单线程 Web 均成功加载同一份 PCK |
| `pnpm test:browser:unit` | 685 项通过，无跳过，包含真实 pthread 释放及 WebGL 双目 XR |
| `proxy-pthread` | Chromium 集成测试 3 项通过。宿主收到匹配的引擎开始、结束事件，退出码为 0。压力测试完成 100 轮、12,800 次带脚本对象传输 |

在测试项目副本中，把 V8 和浏览器 JS 分别传给 `host-qjs` 和 `web-qjs`，
两项均报告后端不匹配。Playground 的页脚与依赖列表均显示发布清单中的 `4.8.stable`。
本机无头 Chromium 在默认页面合成设置下等待场景就绪超时。仅对测试进程添加
`--disable-gpu-compositing` 并保留 WebGL 后，真实站点的 `browser-shell-test.mjs` 通过。

在测试项目副本中禁用 Worker 后，尽管项目仍发出完成信号，
`host-qjs` 和 `web-browser` 均报告缺少三轮 Worker 完成标记并判定失败。

类型生成曾遗漏释放临时场景。对同一个双节点场景连续取三次资源描述，
孤立节点增量从 6 降到 0。完整项目生成类型后也未再报告 CanvasItem、ObjectDB 或资源泄漏。
精简编辑器未启用系统字体和 3D 物理，仍会报告 fontconfig 不可用。
单线程 Web 另测了脚本启动、节点挂载、属性读写和不支持 JSWorker 时的异常处理。
本次未验证 macOS JavaScriptCore、实体 GPU 或 XR 设备。

多线程集成测试首次运行时，第二个会话在释放已脱离场景树的节点时报告了一次
`E_NATIVE_RELEASE_CHANGED`。用同一份模板连续复测三次，9 个会话全部通过。
尚未定位首次失败的原因，节点释放校验仍然启用。

在编译负载较高时，Web QuickJS 曾超过 20 秒的异步用例等待时间，浏览器单测也出现过一次退出计时失败。
保留原超时和断言，在编译结束后运行测试可减少争用。
空项目用 `--headless --editor --quit` 立即退出时，官方 4.8 和自编译版均曾崩溃。
不同构建共用 Linux 编辑器缓存时，`--import --quit-after 30` 也曾复现，不能依赖固定等待帧数。
Playground 的模型导入器使用临时项目内的独立缓存，连续两次生成了全部 72 项资源。
Web 导出直接使用 Godot 自带的资源扫描，省去一次编辑器启动。空项目的退出崩溃仍未定位。
