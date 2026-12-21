# GodotAI 初始帧观察实施方案 V3

**已实现。** CLI 支持首次输入前建档、Web 和 Native 初态截图与命中。初态读取复用已有的只读呈现和归档机制。本文取代前两版方案，验收方法见第 4 节。

基线为 [GodotAI a0ce572f](https://github.com/linfaxin/GodotAI/tree/a0ce572f26cb3cffef3a0f5708d7357ea403c798) 和 [1game c48133a8](https://github.com/1GameEngine/1game-engine/tree/c48133a83699891e2fe143f236e36e5a5c780257)。对齐 1game 的[开局截图](https://github.com/1GameEngine/1game-engine/blob/c48133a83699891e2fe143f236e36e5a5c780257/packages-public/cli-1gameplay/test/frame-screenshot-cli.test.ts)和[首次输入前查询](https://github.com/1GameEngine/1game-engine/blob/c48133a83699891e2fe143f236e36e5a5c780257/packages-public/cli-1gameplay/test/input-trace.integration.test.ts)。

## 1. 交付范围

第 0 步支持离线查询 Store、读取缓存截图，以及在无缓存时实时截图和查询命中。普通重演核验仍要求至少有一步记录。

Agent 可以在首次输入前建档、读 Store、看图、查询根视口的 GUI 命中，再提交第一步。旧档也能回看仍可见的第 0 步。初态从受控项目就绪并完成初始存档注入后算起。允许项目启动预热、布局和绘制。观察时玩法与模拟步号均保持 0，不输入、不追加、不改主档。

**首版沿用项目已有的只读呈现能力。** 未缓存的截图和命中要求项目支持 [`view-frame`](../../packages/engine/src/playtest/game.ts)，即声明 `checkpointVersion: 1` 且有可用的 `restore` 呈现器。Counter、Store 模板和 SavePointer 可作正例。当前 [Jump 模板](../../apps/playground/playtest-template/Player.ts)不满足，实时观察明确失败，仍可离线读 Store。首版不承诺覆盖全部模板。

只新增一个命令 `create`。沿用归档格式、缓存、引擎协议、SDK 和现有命令。无需新状态、常驻服务、截图与命中联合协议或工作台改造。纯 GUI 条件等待和模板改造另行评估。

### 最短使用流程

在空目录使用安装后的工具和配套 Full 站点。以下以站点自带的 Counter 项目为例。

```sh
godotai-playtest create "$FULL/playtest/native-template.json" --site "$FULL" --out game.godotrecord
godotai-playtest frame query game.godotrecord --step 0 --field /count
godotai-playtest frame screenshot game.godotrecord --step 0 --out initial.png
godotai-playtest frame hit game.godotrecord --step 0 --point 0.02,0.02
printf '%s\n' '{"steps":[{"steps":1,"input":[{"action":"increment","pressed":true},{"action":"increment","pressed":false}]}]}' > first.json
godotai-playtest step game.godotrecord --expect-head 0 --input first.json
godotai-playtest frame query game.godotrecord --step 1 --field /count
godotai-playtest frame query game.godotrecord --step 0 --field /count
```

预期三次计数依次为 0、1、0。命中只回答该点对应哪个 Control，允许有效空白。示例用 Counter 已声明的逻辑动作验证第一步。截图与命中可分别启动运行，按同一归档帧定位。要证明按钮实际可命中，使用第 4 节的专门用例。

## 2. 最小实现

### A · Web 读取初态

1. **先确定目标。** 在[归档入口](../../scripts/playtest-archive.mjs)沿用只读快照、活动分支、预期帧和计划修订检查。截图、命中省略位置取所选分支 HEAD。显式 `--step 0` 与 `--frame-id` 均交给 [`frameTarget`](../../packages/engine/src/playtest/archive.ts) 判定。冲突、裁剪或片段隐藏的目标在读缓存或启动引擎前拒绝。初态 ID 沿用 `initial:<recordingRun.runId>`，采样另核对本次运行身份。
2. **只分流零步观察。** [`verifyPlaytest`](../../scripts/playtest-run.mjs) 仅为目标 0 的截图或命中放行，含计划里的命中。复用归档预览和初始 KV 注入，连同截图一起核对构建、契约与完整初态。跳过输入重演。普通核验、候选比较、恢复、接管和 `--check-render` 维持原规则。正步仍走原有重演和停帧校验。
3. **一次呈现，一次采样。** 在[浏览器 CLI](../../apps/playground/src/playtest-cli.ts) 中，从受控空闲会话调用一次 [`session.view(0, store, native)`](../../packages/engine/src/playtest/session.ts)。等待本次绘制确认，采样前后核对同一运行、会话、`viewing` 模式和步号 0。沿用 `interruptible`，让取消和已有的 `--timeout` 覆盖呈现与读取，退出时由 `withPreview` 清理。成功后复用[恢复证据](../../packages/engine/src/playtest/recovery.ts)，传入 `baselineReadback: true`，得到 `targetReadback.kind=baseline`、`replayed=null`。不伪造停帧事件。

| 入口 | 沿用的读取方式与检查 |
|---|---|
| `frame screenshot` | 调用 [`runner.screenshot`](../../apps/playground/src/playtest-cli.ts)。初态截图与回执的视口代次相同，绘制序号不早于回执。沿用现有 PNG、`--offline` 和 `--cache` 行为 |
| `frame hit` | 调用 `gameProbe({runId, hit, screenshot:false})`，不传 `parkedStep`。两轴为归一化坐标 `[0,1)`。复用 [`matchesRootPoint`](../../scripts/playtest-render.mjs) 核对实际根视口坐标。只有有效空白可返回 `target:null` |
| `frame plan` | 去掉命名任务 `hit`、`hit-render` 对 0 的硬拦截。单点沿用上行校验。联合项由 `observeInitial` 在采样前后检查 `viewing`，同一运行读取命中和场景，仅指定 `field` 时读取实时 Store 并核对位置。保留顺序、`taskId`、缺失值与显式空值的区别及分项失败 |

### B · 零步建档

新增 `create PROJECT --site DIR --out FILE.godotrecord [--entry FILE] [--storage FILE]`，使用 Web 构建。`--entry` 用于目录项目，JSON 项目按自身启动配置执行。更新 [CLI 帮助、参数解析与命令白名单](../../scripts/playtest-archive.mjs)、[试玩手册](../playtest.zh-CN.md)和[随包指南](../../scripts/playtest-kit/README.md)。保留 `record` 的输入要求及空录制行为。

- 复用[现有建档准备](../../scripts/playtest-run.mjs)。校验输出与初始存档，调用 `readBuild(project, site, entry, true)` 保留源码。通过 `withPreview` 和 `capture:true` 取得符合录制条件的受控基线和身份，随后关闭预览。无需开始录制、建立帧流或切换写入日志。
- 在 [`publishPlaytestArchive`](../../scripts/playtest-record-output.mjs) 的临时库内用 `recordingHeader`、`PlaytestArchive.create` 和 `storeRecordingBuild` 写入初态及资产，执行 `finish('original','complete')` 和 `validatePortable`。暂存初态 ID 和摘要，发布成功才返回 `ok`、`out`、`timeline`、`step:0`、`frameId`、构建身份及源摘要。已有输出不覆盖，失败不留半成品。
- 建档成功只证明受控基线已保存。首次 [`step`](../../scripts/playtest-run.mjs) 保留现有写入资格、初态和 HEAD 校验。宿主存档变化时拒绝写入，主档保持原样。首次提交后仍可按初态 ID 回查。

### C · Native 读取同一归档

在 [Native 宿主](../../scripts/playtest-native-run.mjs)和[驱动](../../scripts/playtest-native-driver.ts)中，仅为 `target === 0 && !advances && (hit || screenshot)` 放行观察。保留零步续录及已有位置、身份、存档和契约检查。直连使用 `session.send('view-frame', {step:0, store, native})`，校验成功回执的步号和 `afterDraw:true`。采样前后确认仍为 `viewing`、步号 0。直连回执没有 Worker 绘制序号。

所有 Native 无头运行在加载场景前按项目窗口尺寸设置根视口，宽高分别优先取有效的窗口覆盖值，否则取项目视口尺寸。录制、续录、核验和命中使用相同布局，避免窗口宽度进入游戏状态时出现基线不一致。

命中复用 [`native.playtestHit`](../../bridge/jsb_native_world.cpp) 及根视口坐标检查，保持暂停、可提交且处于物理和互操作调用之外。截图沿用图形驱动的 `frame_post_draw` 与 `force_draw`，无头截图明确失败。初态不调用 `present-parked`。Native 沿用已有基线证据，无需新增建档命令或计划后端。

## 3. 实施前交叉评审

| 独立子会话 | 验证结果与设计取舍 |
|---|---|
| 分支、裁剪与缓存 | 3 份 SQLite 归档、10 次离线查询。分支 HEAD 为 0 可取初态。片段与滚动档即便能从 0 重演且保留 PNG，也会隐藏初态。沿用可见性检查即可 |
| Web 探针与超时 | SDK 拒绝传入 `parkedStep=0` 或合并命中和截图。坐标 `0.999999999` 经浮点换算会落在宽 960 的视口之外。复用现有坐标检查，跳过重演时显式保留超时 |
| 建档与首次写入 | 两种契约下，模拟宿主存档变化后基线仍可显示录制资格，实际录制拒绝接管。保留首次写入校验，省去建档时试录 |
| 跨端与模板 | 真实 Counter、React 渲染器和绑定配模拟 Godot 节点，两端均能再次呈现且无录制帧。Jump 预热后仍返回 `view-unavailable`。不使用固定延时或额外模拟步作为回退 |

## 4. 验收

Web 使用 [Godot 4.8](../godot-4.8.zh-CN.md) Full/debug、单线程 Worker Direct、GameProbe ABI 1 和 Chromium。Native 使用匹配的 GodotJS 4.8。无头环境可以验证命中，截图需要图形显示。

```sh
node apps/playground/scripts/browser-playtest-cli-hit-test.mjs --site "$FULL" --out "$OUT" --godot "$GODOT" --native-screenshot
```

1. **画面和命中一致。** 在[现有浏览器用例](../../apps/playground/scripts/browser-playtest-cli-hit-test.mjs)中加载[独立 Counter 夹具](../../apps/playground/scripts/fixtures/initial-frame/Counter.ts)，仅在模拟步 `advance` 增加 `ticks`。按 `ticks===0` 切换 Front 与 Back，另设忽略鼠标的高对比色块。按 0 → 1 → 0 读取，命中应为 Front → Back → Front，色块中心像素随之切换。空步对照必须得到 `ticks=1,count=0`，防止用计数不变误判未推进。
2. **主档可继续使用。** 重开后按 HEAD、步号和 ID 反复观察，核对主档摘要、修订和输入记录不变。首步按松后得到 `ticks=1,count=1`，无残留按键。再写 `--expect-head 0` 被拒绝。回查初态后正步仍可重演。用 SavePointer 另测初始 KV。
3. **失败可辨认。** 覆盖隐藏帧、错误 ID、过期修订、初态不符、无呈现器、无探针、坐标越界、运行切换、取消与超时。不得输出错误 PNG 或假空白。混合计划检查 `ok`、`failures` 和逐项结果，保留可成功的离线查询。
4. **交付回归。** 在[独立包示例](../../apps/playground/scripts/packed-playtest-examples.mjs)中另建测试档，保留原示例的固定结束步号。覆盖 Web 原生场景、React、Native 及既有正步、试跑、分支和接管路径。保留创建与首次提交回执、对应截图和命中、观察前后主档摘要。各端按自身视口验收。
5. **Native 视口一致。** 独立录制一份原生归档，核验后分别命中第 0、1 步。测试场景要求整个色块位于视口内，默认的 64×64 无头窗口会在启动时失败。对照使用默认尺寸和窗口覆盖值，确认截图尺寸、命中视口和游戏记录的窗口宽度一致。
