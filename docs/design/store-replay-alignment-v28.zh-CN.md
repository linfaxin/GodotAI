# GodotAI Store 回放对齐 1game · 第 28 版开工方案

**第 27 版不宜全部开工，第 28 版首批四项可以开工。** 首批可以同时做 v1 恢复身份预检、两个玩法回归、固定步滚动副本验证，以及共用原线窗口的多级分支。后两项改动集中在同一归档文件，分别提交、顺序合入。真实归档扩大删除范围和通用试玩授权均未放行。

本版替代[第 27 版](store-replay-alignment-v27.zh-CN.md)的待办清单。对照 GodotAI 本地 `1b2bbe8c`（含 `b2cbc9a1` 的修复）、[GodotAI 主线 2bab0e02](https://github.com/linfaxin/GodotAI/tree/2bab0e02) 和 [1game 主线 8bc5fb5b](https://github.com/1GameEngine/1game-engine/tree/8bc5fb5b)。六个子会话分别复核身份、滚动、分支、玩法、播放器和诊断。下文标记为“原型”的结果来自临时内存替换或独立夹具，均未合入产品。

## 1. 开工范围与修订

| 原条目 | 本版决定 | 原因与完成标志 |
| --- | --- | --- |
| P0 恢复身份 | **先做一处 SDK 兼容修复** | 同版本可拒绝错线。新 SDK 配旧 v1 控制器有遗漏，三入口要在分片前拒绝 |
| D 真实玩法 | **立即做两个测试** | 复用一套受控驱动和 SQLite，先验恢复后的第一条业务操作。删除两个独立项目和全组合跨端要求 |
| A 固定步滚动 | **仅在副本开工** | 先覆盖显式按笔保留。复用历史回执和现有恢复点，不新增表、索引或协议。解决长档兼容后再评审新删除 |
| C 多级分支 | **先做共享窗口派生** | 子孙线可保留全部后续。独立滚动待有文件增长实例及回收证据再做 |
| B 变步长滚动 | **只做时间边界测试** | 单改准入会混用毫秒和步号。正式写入等待 A 及时间口径验证 |
| E 普通项目 | **限单项目测试站试验** | 可先准备 Coin 夹具。缺匹配站点，浏览器验收待补。通用只试玩暂缓 |
| P2 兼容与诊断 | **删除重复工作，保留一个可选小修** | 嵌套写已有回归，点击已有模板回调。仅修默认探针去重，不默认开启首绘，不建追踪系统 |

**统一验收问题。** 同一构建下，关库重开后能否从选中帧继续，下一次操作是否与直跑一致，原分支能否再次读回。使用已有帧 ID、修订、事务和错误码。只检查涉及的业务字段和受影响路径。新增测试仅在能暴露一种未覆盖错误时保留。

## 2. 先补 v1 跨版本身份预检

[会话预检](../../packages/engine/src/playtest/session.ts) 的 `checkpointHistoryPayload` 当前随 `compareCommits` 执行。[控制器](../../packages/engine/src/playtest/game.ts) 也会校验，但归档携带的旧项目代码可能没有新校验。第 27 版把“拒绝前不发分片，原会话可重试”说得过宽。

| 实测组合 | 错线结果 |
| --- | --- |
| 当前 SDK 和控制器，v1/v2 × 逐笔开关 × 三入口 | 12 组均拒绝。v1 关闭逐笔时，大历史已发送 8 片及一次安装请求。控制器拒绝后，两个直接恢复入口关闭会话 |
| 当前 SDK 与 `2bab0e02` 旧控制器，v1 严格，逐笔选项省略或为 false | 三入口都可能装入另一线的历史。相同末值 4，回看三笔从 1 变为 99 |
| 仅在 SDK 补身份预检的原型，旧控制器 | v1/v2 × 开启、关闭、省略 × 三入口共 18 组均在分片前拒绝，随后正确重试读回 1 |

这是人为混传的 SDK 反例，未发现工作台会自行混传。**实施只改 SDK 与测试。** 在 `checkpointHistoryPayload` 增加 v1 已声明严格历史且未开启逐笔比较的分支，复用 `checkpointHistoryError`，只拦截 `invalid-checkpoint-history`。保留其余错误分流、诊断模式和双侧无 ID 的 v1 旧档。不得强开逐笔比较、改变现有回退条件或要求重新打包历史项目。

在[现有错线测试](../../packages/engine/test/playtest-retained-history.test.mjs)中复用两支 `[1,2,3,4]` 和 `[99,2,3,4]`。给 v1 增加大历史、逐笔关闭与省略两例，覆盖 `restore`、`restoreState`、`restoreInPlace`。用命令记录断言零分片、零安装、原停帧不变，再正确恢复。这样日常测试不依赖 Git 历史或另存旧引擎。身份错误始终停止，不得自动重放或补发输入。

## 3. D · 用两个业务动作检验续玩

复用 [strict-history.mjs](../../packages/engine/test/fixtures/strict-history.mjs) 的 `driver`、`archiveOf` 和 `checkpoint`。在一个测试文件中启用 v2 dense、`inputFrames`、`variableDelta`、`applyInput`。每例跑一条直跑路线，关库重开后从停驻点脚本接管，提交首帧并再次重开。共享前缀 ID 保持一致，新帧 ID 与原线不同。两个临时夹具已跑通这一流程，尚未写入正式测试。

| 对照 | 停驻与操作 | 最小断言 |
| --- | --- | --- |
| [持有触点](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/apps/cli-demos/breakout/test/gameplay.contract.spec.ts) | 触点 7 按下，推进 16 ms，在仍持有时停驻。从同一帧分别发同刻松手和取消 | 持有清空，松手生效一次、取消零次。若夹具记录发射速度则与直跑相同。删去两条线逐步比对 20 步物理轨迹 |
| [打断动画](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/apps/cli-demos/game-2048/test/gameplay.contract.spec.ts) | 首次松键 `up@96` 停驻，恢复后再发 `down@96`、推进 96 ms、`up@192` | 按下时分数 8→16、版本 1→2，动画进度依次为 0、96、96，松键不重复计分。用确定性状态消除随机出生干扰 |

原地替换、前缀重演、脚本交接的共性行为已有测试。Coin 保留为跨端基线，其固定步模型不替代上述输入时序。只有出现平台特有偏差时才加对应端的样例。

## 4. A · 固定步滚动只扩展一个组合

**首批边界。** v2 dense、固定步、正 Store 保留时长、支持检查点接管与保留，新增 `{ commits: N, retain: true }` 的原线副本试验。N 沿用现有合法范围 1 至 8,191。仅声明 `{ commits: 3 }` 的现行滚动语义保持不变。其余未承诺按笔保留的 N、零时长、`full` 和变步长先用完整档，不增加配置项。

**先保护旧档。** [archive.ts](../../packages/engine/src/playtest/archive.ts) 的 `stepLimit` 和滚动准入共用 `supportsStrictPlaytestRetention`。实测使用归档 API 创建的 36,001 步、无滚动窗口、显式保留三笔的完整档可通过现有 `validatePortable`。仅放宽共享判断后重开报 `Invalid playtest path`。在原型中保持完整档原有判定后重新通过。把此例加到兼容回归，不改变录制端现有步数限制。另测 36,000 步以上无法直装且没有独立恢复点的情况，`prepare` 仍有上限，不能承诺总能从头重演。

**只改现有候选选择。** V 是首个可见帧，P 是需保留的物理基线帧，R 是可独立安装的恢复点。三者共用现有读取结果，不持久化新的位置表。

1. 由 V 的 `checkpointHistoryPages` 找 P。整帧保留 P，以免同帧有多笔且 R 比 V 需要更早的笔。需要真实初值时保留开局。
2. 在 `recoveryCheckpoint` 中保留现有固定步时间候选。仅对显式按笔保留，从 P 起按帧序累计真实提交数，取达到 N+1 笔的首帧与时间候选中较晚者。空帧、纯 KV 帧不计笔数。仅对 `retain: true` 允许候选的模拟步号大于或等于时间目标，原有三笔模式保持等号。例如 P=252，时间目标为 312，第四笔在 315，继续要求相等会误拒绝。计数只选候选，随后仍由 `strictCheckpoint` 验证历史、输入、时钟、ID 和基线归属。
3. 只有 `P ≤ R ≤ V` 且冷开能重算 R 时才可回收 P 前的独占帧。R 等于 V 只能证明直装 V。重演 V 的输入需更早的起点。找不到候选、缺证据、手势未闭合、存在共享依赖或超过读取预算时保留前缀。写端与读端用同一算法，不能靠本次录制的内存状态重开。

**副本原型结果。** 60 Hz，Store 保留 1 秒，可见窗口 64 步，最终 384 步，V=320。第 320 步后先关库重开，续写到 384，完成后再次重开，恢复到 V、输入一次、建立子线并重开核对 KV 和原帧 ID。使用实际控制器，绘制回执由测试驱动模拟。提交值等于所在步号。

| 写入分布 | N | P | R | 接管后回看 N 笔的 KV |
| --- | ---: | ---: | ---: | ---: |
| 每步一笔 | 3 | 260 | 320 | 317 |
| 每 21 步一笔 | 3 | 252 | 315 | 252 |
| 每 98 步一笔 | 3 | 开局 | 从头重演 | 0 |
| 每步一笔 | 61 | 259 | 320 | 259 |
| 每步一笔 | 128 | 192 | 320 | 192 |

**允许真实裁剪前还须通过三类检查。** 复用[严格滚动测试](../../packages/engine/test/playtest-strict-rolling.test.mjs)，只增加影响判定的组合。

- 同帧 8+2 笔、长按跨边界和稀疏极限。保留三笔，步 256 写 8 笔、319 写 2 笔，核对 R=316 与 V=320 所需基线下标 4 和 6。V=384 时每 85 与 86 步写入分别跨 256 和 259 帧，验证超预算时跳过裁剪。256 帧只是计数试验预算，不能当作总解码上限。
- 同一输入下比较完整档与副本的恢复耗时、读帧次数、首写、KV 和下一次推进。补浏览器 Worker 重开、过期修订及最大 N 的样本。没有实测收益或读取成本不可接受就维持现状。
- 在一次拟裁剪的事务里用 `PRAGMA max_page_count` 注入磁盘满，核对回滚及最后已确认帧。提交回执丢失时先查结果。沿用现有单帧、历史和文件预算，不为每个场景制造大文件。

## 5. C · 多级派生可以先于独立裁剪

[1game 当前路径回收](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages/1gamerecord/src/player/replay/prefix-detach.ts#L30-L42)遇到共享根也会停止。GodotAI 普通档已有多级能力。首批只把严格滚动的派生起点从“已完成的原线”扩展到“已完成的当前线”。沿用原线的 P、R、V，所有子孙线保留完整后续。该方案不依赖 A 的新声明或 B 的时间单位修正。

**最小改动。** 在 [archive.ts](../../packages/engine/src/playtest/archive.ts) 同步调整打开校验和建支校验。仍检查父链合法、原线完成、切点可见、共享物理根相同，禁止子线选择滚动窗口。同步核对 [CLI](../../scripts/playtest-run.mjs) 和[面板](../../apps/playground/src/workbench/playtest-panel.ts)入口、父线状态与首帧写权。保留现有“接管首写才建支”和显式手动建支的区别。不得仅放宽按钮或取消共享后缀保护。

**副本原型验证。** 原线 192 步，P=68、V=R=128。甲在 160、乙在 180 派生。丙分别从甲的 128、150、176、225 步派生，覆盖继承区和自有后缀。四组副本先删乙再删甲，关库重开，丙的 683 个可见位置逐一核对帧 ID、Store、KV、反馈文字，原线摘要不变。重挂会改变所有者路径，不能据此要求丙的所有者摘要不变。

**必须保留的拒绝。** 让丙、丁从甲的 225 和 180 步派生。若丙在共享的 165 步写入私有反馈或诊断，删甲会扩大可见范围。现有 `reparentEvidence` 会以 `not_ready` 拒绝，原事务回滚。无私有观测时可重挂。甲在 175 步继续时保留共享后缀，显式截断返回 `E_PLAYTEST_SUFFIX_OCCUPIED`。

**放行前**补 CLI 和工作台各一次从子线接管、首帧确认丢失、取消和重开验证。实测旧读端拒开四个孙线档，先部署可读版本，再允许写出。子线独立裁剪仅在有真实容量样档、共享窗口确实不够时重评，当前不改 `path_retention`、删除算法或反馈归属。

## 6. 其余工作只保留必要验证

### B · 变步长先锁定时间单位

原型只放开准入时，384 步、窗口 64 个标准 tick、每步分别 10、20、100 ms，V 全部误为 0。让 `simulationPositionAt` 对变步长绕开固定步快捷路径，复用原有毫秒读取后，V 分别为 278、331、374。现行产品仍拒绝这个组合。

先在副本复测三例，补一个有同刻按松、暂停和单步跨越截止点的样例。主线[严格滚动测试](../../packages/engine/test/playtest-strict-rolling.test.mjs)继续要求拒绝该组合。等毫秒判定可以独立测试或正式支持变步长时再合入正向用例。正式支持前，`strictCheckpoint` 不得传入固定步号，`recoveryCheckpoint` 必须用模拟毫秒找真实候选。可见起点保留同刻最早帧，历史基线按提交顺序取截止点及以前最后一笔。完成检查点安装、重开追加和 A 的故障验收后，再决定是否启用。期间沿用完整档。

### E · 独立续玩和只试玩分开判断

- **独立播放器可做单站试验。** [续玩入口](../../apps/playground/src/playtest-player-continuation.ts)已能处理严格 v2 完整档。模拟站点已核准和浏览器文件读接口时，仿 Coin 夹具从第 0、61 步接管后取消均未建支，第 61 步读到 126、127、128、129。当前[核准清单](../../apps/playground/src/playtest-approval.ts)只识别两个模板，Coin 尚未获准。
- **下一步只验证一个构建。** 用匹配的 Full/debug 测试站和常规 `bundle-player --site`，为测试站明确选择的 Coin 构建核验产物及契约。保留[打包核准](../../scripts/playtest-player-approval.mjs)与[运行前核准](../../apps/playground/src/playtest-bundle-player.ts)。扩展[播放器用例](../../apps/playground/scripts/browser-playtest-continuation-test.mjs)，测第 0、61 步取消、重新按松、仅一支、导出重开、真实存档哨兵不变、错构建拒绝。片段、派生档和滚动档仍不开放独立续玩。
- **通用只试玩暂缓。** [Store 构造](../../packages/engine/src/playtest/game.ts)时实测 `storageBinding.snapshot()` 早于 `ready(trial=false)`。事后检查或注入 KV 无法证明加载时零访问。保留 Counter 和 SavePointer 的现有范围。只有能在项目加载前证明无真实存档绑定、外部写入可控时，才重评新项目。不新增授权服务或通用沙箱。

### P2 · 去掉重复实现

| 工作 | 处理 |
| --- | --- |
| 嵌套写 | [手册](../playtest.zh-CN.md)和现有 Store 测试已覆盖 `commitChangeCompat`、重入与失败结算。删除新增兼容层及重复迁移教程 |
| 首绘 | 保留显式 `--check-render`。可独立修复 [stepSceneQuery](../../scripts/playtest-render.mjs) 从契约派生默认探针时的重复项，按路径和属性去重，保持显式参数原校验。只有 `global_position` 时属性列表为空，匹配只说明已采样的树结构一致 |
| 点击 | [UI 用例](../../apps/playground/scripts/browser-playtest-ui-test.mjs) 已在真实 `gui_input` 松手回调写入 `uiHit` 和计数。复用遮挡、隐藏和穿透回归。它不能证明任意项目的全阶段派发，暂不增加通用追踪器 |

## 7. 合入顺序、回退和复核

1. **先合 SDK 小修与两个玩法测试。** 两者可并行。v1 身份错误须在发送前拒绝，正确重试和无 ID 旧档仍能工作。
2. **归档改动拆开合入。** 优先验证 C 的共享窗口和读端，再合 A 的副本测试与旧档兼容。两项都涉及 `archive.ts`，分别通过后再做一次组合验证，选每 21 步提交的原线，从子线接管并删旁支重开。B 和 E 的小试验不阻塞这两项。
3. **单独决定是否开放新写入。** 旧端拒读、匹配读端部署、关库重开、原线未改、首写不重复、故障回滚是对应功能的放行条件。发现错线、丢笔、重复输入或真实存档访问，关闭受影响的新写入，保留已验证的读端、源档和运行资产。禁止改头字段伪装旧格式。已删除数据无法靠回退代码恢复。

**本次复核结果。** GodotAI 引擎与下列工作台测试共 759 项通过，零跳过。1game 共 193 项通过，包括 18 项活动路径录制与裁剪、8 项玩法、126 项 Store 和 41 项 CLI 测试。专项复跑和临时原型不重复计入。CLI 的 3 个渲染差异夹具直接裸跑受自动首绘检查影响，按仓库指定的单元与集成配置复跑通过。缺少匹配站点的 `playtest/pointer-template.json`，本轮未执行真实浏览器、OPFS 或 Web 与 Native 跨端联测。

以下是已构建工作区的基线命令。临时原型只用于评审，参数、预期和应落入的正式测试见各节。产品基线命令不会启用未合入的功能。

```bash
# GodotAI
node --test --test-concurrency=2 packages/engine/test/*.test.mjs \
  apps/playground/scripts/*playtest*.test.mjs apps/playground/scripts/store-parity-plan.test.mjs

# 1game-engine
(cd packages/1gamerecord && node_modules/.bin/vitest run test/{writable-replay-live-capture,live-prune-index}.test.ts)
(cd packages/game-store && node_modules/.bin/vitest run --minWorkers=1 --maxWorkers=2 test/create-game-store.test.ts)
for demo in breakout game-2048; do
  (cd "apps/cli-demos/$demo" && node_modules/.bin/vitest run test/gameplay.contract.spec.ts)
done
(cd packages-public/cli-1gameplay && node_modules/.bin/vitest run --config vitest.unit.config.ts test/step-perf-gate-cli.test.ts)
(cd packages-public/cli-1gameplay && node_modules/.bin/vitest run --config vitest.integration.config.ts \
  --minWorkers=1 --maxWorkers=2 test/{input-trace.integration,input-trace-errors.integration}.test.ts)
```
