# GodotAI Store 回放对齐方案

评审基线为 GodotAI `1d34a9c8` 和 [1game-engine `cf8ba3e7`](https://github.com/1GameEngine/1game-engine/tree/cf8ba3e7)，2026-12-13。

本文记录首轮实现。后续默认快跳范围、等待定位后续播和严格历史校验见[对齐实施方案](store-replay-alignment.zh-CN.md)。

**实现与回归。** 工作台、宿主和浏览器回归已在同一套新引擎上验证。下文记录默认范围、验收和复跑方法。

本期只改变一项用户体验。打开支持恢复的完整录制后，用户在工作台点击定位或拖动滑条，可直接恢复目标帧，再沿原输入续播或接管。宿主主动发起的核验保持既有默认行为。参考 1game 的[定位控制](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/api/replay-coordinates.ts)和[恢复画面检查](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/docs/render-consistency-design.md)。

## 1. 四项独立评审的决定

| 方向 | 核实结果 | 实施决定 |
|---|---|---|
| 引擎与构建 | 旧引擎缺少每步结算回调。当前版本已能将回调编入 Web 主循环静态库 | 正式构建完整引擎，复用已有工具链 |
| 定位与兼容 | 选择检查点和原地复用分别读取开关。只改前者仍会重建预览 | 一次判断贯穿面板入口、合并拖动与原地复用 |
| 续播、接管与首绘 | 续播失败后从头重跑也能到达末帧。原分叉测试走显式开启的宿主路径 | 在无参数面板上核实实际运行身份、执行区间和分支结果 |
| 历史 | Counter 和 SavePointer 的 historyRequirement 均为 diagnostic，提交笔数无法证明续玩正确 | 取消独立分页验收，以续播、分支和 KV 结果为准，异常时再查历史 |

## 2. 面板改动

[配置读取](../../apps/playground/src/engine-preview.ts)与[入口](../../apps/playground/src/main.ts)保留未配置状态。URL 优先于站点配置。显式开启和关闭沿用当前行为，不增加公开开关。

未配置时，仅[工作台](../../apps/playground/src/workbench/playtest-panel.ts)定位按钮和滑条对声明 checkpointInPlace、从开局完整可见的归档自动尝试快跳。复用现有目标身份、构建、检查点和驱动校验。选段、滚动录制、隐藏前缀的副本、宿主主动定位与候选核验保持原路径。

- 按钮和滑条共用判断。将本次是否允许快跳随已有定位参数传给 seekInteractiveArchive 和 seekArchive。滑条显示、提交和原地复用都使用这一结果。首次定位可新建运行，后续在合格停帧复用。仍需等停帧确认后再播放或接管。
- 沿用 queueReplayControl。ScrubBatch 记住本批定位方式，同一归档、相同方式才合并到最终目标。不同方式顺序执行，防止宿主误收面板的后缀核验结果。保留已有取消、回滚和重跑逻辑。
- 直接命中返回 suffix-verified，restoredFrom 为目标步，targetReadback.kind 为 checkpoint，replayed 为 null。完整档从开局核验成功才返回 verified。定位不写分支。共享预览仍可向宿主订阅者报告面板停帧。

## 3. 用实际行为验收

### 主用例：从第 8 步续播，再从第 12 步接管

扩展[定位脚本](../../apps/playground/scripts/browser-playtest-checkpoint-seek-test.mjs)，复用现有 60 步 Counter 录制。在未指定开关的页面执行以下操作。通过 read_playtest_store_plan 的 evidence 读取本次新增的 replay-result，避免把历史观测当作本次结果。

| 操作 | 通过条件 |
|---|---|
| 点击定位第 7 步，停帧后拖至第 8 步 | 两步计数均为 0，必须分别核对 step 和 frameId。两次均直达，第二次 runId 相同且 inPlace 为真 |
| 从第 8 步续播至末尾 | 第 9 步计数变为 1，第 10 步释放。末帧与第 8 步同 runId，phase 为 resume，restoredFrom 为 8，核验区间为 9–60。若走 resume-recovery，只记为回退成功 |
| 用面板重新定位第 12 步，接管按空格 | 复用现有分叉操作，从本次面板停帧发起并核对 runId 和来源帧。第 13 步分支计数为 2，原路线仍为 1，原帧 ID 保留。导出后能重放新分支 |
| 在独立无参数页调用宿主定位 | 保留完整前缀核验。另在面板拖动尚未发布时请求宿主拖至同一步，核对两次新增回执各自的核验范围 |

接管测试共用同一套分叉和导出核验。宿主已有续播记录时，接管后首次输入前仍应保留第 12 步的停帧身份。在独立页面仅做面板定位时，宿主播放状态应为空。两种场景收到新输入后都应清空宿主播放状态。

保留显式 0、1 和站点覆盖测试。[片段提取脚本](../../apps/playground/scripts/browser-playtest-cli-extract-test.mjs)核对发送页面直接恢复第 4 步及帧身份。[原生与 React 用例](../../apps/playground/scripts/browser-playtest-react-test.mjs)先用面板恢复末帧，等确认停帧后再由宿主从头核验。

### 首绘与指针

仅在[渲染脚本](../../apps/playground/scripts/browser-playtest-render-evidence-test.mjs)的测试工程里给计数 Label 增加 Node2D 父节点 CountAnchor，并声明 position 探针。Label 局部位置归零，在[原有 paint](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-starter/start-native.ts) 中将锚点设为 (32 + 10 × count, 32)。保留固定 Marker 检查首绘时机。

该脚本使用独立的完整档 checkpointSource，第 1 步已按下空格。显式开启快速定位，捕获第 6 步首绘。确认实际直达、坐标为 (42, 32)，再对照隔离实例从开局重跑的同帧首绘。要求不同运行且结果为 match。这里只证明已采样的树和属性一致。首绘取证会关闭原地复用，复用由主用例验证。

直接复跑[指针脚本](../../apps/playground/scripts/browser-playtest-pointer-test.mjs)，沿用同运行恢复、旧触点释放、分支 KV 为 4、原线 KV 为 3 的断言。该脚本显式开启快跳，不用于证明默认选路。出现历史相关失败时才检查[历史覆盖与分页缺口](../../packages/engine/src/playtest/archive.ts)。

## 4. 构建与交付

旧引擎缺少[主循环补丁](../../scripts/release/patch-web-playtest.mjs)，实录停在第 0 步。新构建报告为 `built`，`sourceCertified` 为真，包含 `godotjs-web-playtest-v1`。站点清单与模板、发布元数据与构建报告的 SHA-256 分别匹配。Counter 实录写入 60 帧。

引擎 453 项、工作台 571 项 Node 测试及工作台类型检查通过。下列九组 Chromium 功能回归通过。选段导出与全量测试并发时曾超时，单独复跑通过。性能基准单独执行。

以下命令用于当前工作区，从 GodotAI 根目录执行。Full/debug 使用 window 构建参数，站点仍走 Worker Direct。正式报告应为 built、sourceCertified 为真，且包含 godotjs-web-playtest-v1。

```sh
set -e
source /workspace/.onboarding/activate.sh
source /workspace/.onboarding/cache/godot-web-check.xQ09Ac/emsdk/emsdk_env.sh
CACHE=/workspace/.onboarding/cache/godot-web-full.aWkObY
export GODOT="$CACHE/importer/Godot_v4.6.1-stable_linux.x86_64"
export GODOT_IMPORTER="$GODOT" BROWSER_EXECUTABLE=/usr/bin/chromium
BUILD_ROOT=$(mktemp -d)
export SITE="$BUILD_ROOT/site"
pnpm --filter '@godot-js/react-browser...' build
node scripts/test/build-browser-engine.mjs --godot-source "$CACHE/source" \
  --build-dir "$BUILD_ROOT/web" --profile full-engine-v1 --target template_debug \
  --execution-model window --out "$BUILD_ROOT/engine.json"
# 面板改动完成后再组站
node apps/playground/scripts/build.mjs --engine-report "$BUILD_ROOT/engine.json" \
  --execution-model window --out "$SITE" --skip-sdk-build
```

先确认 Counter 录制落盘到第 60 步，再执行其余回归。

```sh
for name in checkpoint-seek pointer render-evidence replay-control archive-snapshot cli-extract rigid-body react; do
  node "apps/playground/scripts/browser-playtest-${name}-test.mjs" --site "$SITE" --out "$BUILD_ROOT/$name" || exit 1
done
node apps/playground/scripts/browser-playtest-react-test.mjs --native --site "$SITE" --out "$BUILD_ROOT/native"
node apps/playground/scripts/browser-playtest-checkpoint-seek-test.mjs --site "$SITE" --benchmark --out "$BUILD_ROOT/benchmark"
```

## 5. 默认启用与实测

**符合条件的面板定位默认启用快跳。** 在本机 Chromium、SwiftShader 和 Full/debug Web 构建中，对同一份 2400 步 Counter 录制分别以 URL 开关 0 和 1 交替调用宿主定位，每个步号每种方式各 5 次。30 次均停在目标帧，恢复失败和回退均为 0。表中为调用总耗时 `elapsedMs` 的 P50，单位毫秒。P50 和 P95 均使用最近秩法，将每组样本按耗时升序排列，取第 ⌈样本数 × 分位数⌉ 个值。第 12 步的 4 次复用取第 2 个值作为 P50。`parkedMs` 仅表示面板更新时间。

| 目标步 | 从头重放 | 首次恢复 | 原地复用 |
|---:|---:|---:|---:|
| 12 | 5539.1 | 5443.4（1 次） | 300.8（4 次） |
| 1200 | 11991.9 | — | 558.1 |
| 2200 | 17550.6 | — | 566.5 |

第 1200 和 2200 步的复用耗时 P50 分别约为从头重放的 1/21 和 1/31。第 12 步首次恢复涉及新建运行，只有一个样本，无法据此判断首次恢复的速度优势。该结果只反映此环境和录制。需要回退时，将站点 `playtestCheckpointSeek` 设为 `false` 并移除 URL 强制开启参数，详见[工作台手册](../playtest.zh-CN.md)。

本轮不引入新归档协议、缓存、调度器、统一 SDK 或通用渲染系统。与 1game 的[定位控制](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/api/replay-coordinates.ts)和[渲染检查](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/docs/render-consistency-design.md)相比，定位期间排队播放、全量几何比较仍未覆盖。
