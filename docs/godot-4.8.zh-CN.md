# Godot 4.8 回归

本分支基于 Godot `4.8-stable`（`6b1d9928daae3867beddb1110a99468b4b09cf34`）。
以下命令在 Linux x86_64 上运行，使用 Node 24、pnpm 10.11、SCons 4.10、
Python 的 `zstandard` 包、Emscripten 6.0.12 和 Chromium。需要安装 Godot 编译依赖。
回归目标为无窗口 QuickJS-NG 编辑器和多线程 Web 调试模板，使用精简模块集。
测试项目会创建 JSWorker，要求启用线程。浏览器测试服务器提供跨源隔离响应头。
补丁命令的 `--threads` 会关闭只支持单线程的 GameProbe 和 InputScript。

## 准备源码

在已提交适配代码的仓库根目录运行。将 `SOURCE` 指向干净的上游 checkout。
两个构建目录相互独立，避免补丁和生成文件混用。

```bash
set -euo pipefail
SOURCE=/path/to/godot
test "$(git -C "$SOURCE" rev-parse HEAD)" = 6b1d9928daae3867beddb1110a99468b4b09cf34
git submodule update --init quickjs-ng
pnpm install --frozen-lockfile
pnpm build
node scripts/test/check-godot-48.mjs "$SOURCE"

WORK=$(mktemp -d)
N="$WORK/native"
B="$WORK/web"
for root in "$N" "$B"; do
  mkdir -p "$root/modules/GodotJS"
  git -C "$SOURCE" archive HEAD | tar -xf - -C "$root"
  git archive HEAD | tar -xf - -C "$root/modules/GodotJS"
  cp -a scripts/out "$root/modules/GodotJS/scripts/"
  cp -a impl/web/js "$root/modules/GodotJS/impl/web/"
done
mkdir -p "$N/modules/GodotJS/quickjs-ng"
git -C quickjs-ng archive HEAD | tar -xf - -C "$N/modules/GodotJS/quickjs-ng"
node scripts/test/prepare-native-engine.mjs --godot-source "$N" --out "$WORK/native.json"
node scripts/release/patch-web-engine.mjs "$B" --threads > "$WORK/web.json"
```

## 编译

```bash
common=(-j4 skip_js_runtime=yes optimize=none debug_symbols=no modules_enabled_by_default=no
  module_GodotJS_enabled=yes module_tilemap_enabled=yes module_godot_physics_2d_enabled=yes
  module_jpg_enabled=yes module_gdscript_enabled=yes module_freetype_enabled=yes
  module_svg_enabled=yes module_text_server_fb_enabled=yes)
(cd "$N" && scons "${common[@]}" platform=linuxbsd target=editor arch=x86_64 \
  use_quickjs_ng=yes tests=yes module_zip_enabled=yes vulkan=no opengl3=no x11=no wayland=no alsa=no \
  pulseaudio=no dbus=no speechd=no udev=no sdl=no fontconfig=no accesskit=no)
# 在已激活 emsdk 6.0.12 的 shell 中运行
(cd "$B" && scons "${common[@]}" platform=web target=template_debug threads=yes \
  dlink_enabled=no module_godot_physics_3d_enabled=yes module_websocket_enabled=yes \
  lto=none use_closure_compiler=no)
```

## 验证

`GODOT` 用于生成测试项目的 TypeScript 声明。显式指定矩阵使用的运行时、导出器和模板，
以免 `--skip-builds` 复用 `tests/bin` 中其他版本的产物。

```bash
export GODOT="$N/bin/godot.linuxbsd.editor.x86_64"
export GODOTJS_TEST_HOST_QJS="$GODOT" GODOTJS_TEST_WEB_EXPORTER="$GODOT"
export GODOTJS_TEST_WEB_BROWSER_TEMPLATE="$B/bin/godot.web.template_debug.wasm32.zip"
export GODOTJS_TEST_WEB_EXTENSIONS=0
export GODOTJS_TEST_BROWSER="$(command -v chromium)" BROWSER_EXECUTABLE="$(command -v chromium)"
"$GODOT" --version
pnpm test -- --runtimes host-qjs,web-browser --skip-builds
mkdir -p "$WORK/unit/modules" "$WORK/unit/tests"
ln -s "$N/tests/data" "$WORK/unit/tests/data"
ln -s "$PWD" "$WORK/unit/modules/GodotJS"
(cd "$WORK/unit" && "$GODOT" --headless --test '--test-case=[jsb]*,[jsb.internal]*')
node scripts/test/resource-format-probe.mjs --mode binary --godot "$GODOT" --out "$WORK/resources"
pnpm test:browser:unit
```

检查矩阵中的 `host-qjs` 和 `web-browser` 均为 `PASS`，C++ 测试计数大于零且无失败。
资源探针用浏览器 Worker 生成二进制资源，比较 Node 端输出，再由 Native 加载生成的 PCK。

## 本次验证结果

使用上述精简配置，分别运行了两个目标。浏览器为 Chromium 154。

| 检查 | 结果 |
| --- | --- |
| Native C++ 的 `[jsb]` 和 `[jsb.internal]` | 68 个用例、1,625 条断言通过 |
| `host-qjs` 和 `web-browser` | 均为 `PASS`，各完成 3 轮 JSWorker 通信并输出 `GODOTJS_TEST_PROJECT_COMPLETED` |
| 二进制资源探针 | 浏览器 Worker 与 Node 的输出一致，Native 与单线程 Web 均成功加载同一份 PCK |
| `pnpm test:browser:unit` | 689 项通过，跳过真实 pthread 释放和 GPU 双目 XR 两项 |

单线程 Web 另测了脚本启动、节点挂载、属性读写和不支持 JSWorker 时的异常处理。
本次未覆盖 V8、JSC、Web QuickJS 或发布模板。Native 没有启用 3D 物理和系统字体。
无窗口编辑器在生成类型和导出时会报告字体不可用，退出时还会报告未释放的 RID 和资源。
这些日志在 4.6.1 的同类构建中也有出现，仍需单独排查。
