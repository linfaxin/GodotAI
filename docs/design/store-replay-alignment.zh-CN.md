# GodotAI Store 回放对齐实施方案

> 恢复身份校验、面板接管失败提示和 11 步续玩回归已实现，见[第 34 版实施方案与验收结果](store-replay-alignment-v34.zh-CN.md)。历次评审与实验见[第 33 版](store-replay-alignment-v33.zh-CN.md)和[第 32 版](store-replay-alignment-v32.zh-CN.md)。

> 检查点错线修复、接管输入回归、严格滚动多级分支及发布顺序见[第 31 版实施方案与验收结果](store-replay-alignment-v31.zh-CN.md)。

> 完整档按笔保留、普通项目接管和回归记录见[第 26 版实施方案](store-replay-alignment-v26.zh-CN.md)，包含副本验证、复跑命令和放行条件。现行接口见[试玩手册](../playtest.zh-CN.md)。

> 余下十项差异的修订、实现及回归结果见[第二十二版实施方案](store-replay-alignment-v22.zh-CN.md)。本文保留早期实现记录。#68 对应[第九版](store-replay-alignment-v9.zh-CN.md)，#69 对应[第十五版](store-replay-alignment-v15.zh-CN.md)。

2026-12-15 · 第三轮联合评审后实施。基线为 [GodotAI 2a82c971](https://github.com/linfaxin/GodotAI/tree/2a82c971) 和 [1game-engine cf8ba3e7](https://github.com/1GameEngine/1game-engine/tree/cf8ba3e7)。本文取代上一版，当前行为见[试玩归档手册](../playtest.zh-CN.md)。

**本次包含六项开发和两项回归。** 结束录制并回看，拖到目标后可以立即点「继续原输入」。确认停帧后可以接管。保留现有时间线、回放队列和归档格式。

## 1. 范围和验收

| 工作 | 交付内容 | 验收重点 |
|---|---|---|
| A1 定位后续播 | 只读回看和可执行快跳都接住一次续播点击 | 慢定位时只从确认帧播放一次 |
| A2 停录定位 | 宿主明确结束录制时可指定已提交帧 | 目标无效时不得先停录 |
| A3 扩大快跳 | 有有效目标检查点的完整档可新建实例直达 | 分开验证原地复用、新建运行和拒绝恢复后的重演 |
| B1 起点、B2 倍率 | 随 A1 验证现有控制行为 | 没有失败就不改执行驱动 |
| B3 严格历史 | 恢复前按实际可保留的历史判断资格 | 恢复和导出都使用可保留的基线 |
| B4 画面诊断 | 开放已有的 Node2D 旋转探针 | 独立验证恢复后的旋转差异 |
| C1 CLI 批量诊断 | 一个命中的同时读回一个运行态 Store 字段 | 独立验证实际 Web 运行与离线查询使用同一修订 |

## 2. 工作台和宿主

### A1　一次点击，等当前目标确认再续播

[1game 的慢恢复测试](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/engine-worker/test/integration.test.tsx#L2444-L2518)覆盖等待最后一次定位再播放。GodotAI 的只读「播放」和宿主队列已有等待能力，缺口在面板「继续原输入」。

面板只为自己发起的定位保留一次可取消的续播请求。点击时绑定当时选定的目标。再次点击取消待播，点击后重新选帧、切档、关闭或定位失败也清除待播。接管和反馈继续等待确认帧。

- **结束录制并回看**进入[只读浏览](../../apps/playground/src/workbench/playtest-panel.ts#L1388-L1412)。松手后点击续播，等待 [timeline.settled()](../../apps/playground/src/workbench/playtest-view-timeline.ts#L246)，通过 [confirmedView()](../../apps/playground/src/workbench/playtest-panel.ts#L2169) 核对已绘制帧，再走现有执行准备。
- **快进或停帧滑条**使用本次定位返回的实际停帧。等操作和队列占用释放，核对当前归档、时间线与停帧身份，再走[面板续播](../../apps/playground/src/workbench/playtest-panel.ts#L2692)。[通用点击入口](../../apps/playground/src/workbench/playtest-panel.ts#L1211-L1238)会忽略忙时请求、捕获错误，不能凭按钮已启用或 Promise 已结束判断定位成功。

**验收**　两条路径各用一次可控延迟。第 8 步仍在等待时点续播，确认接管按钮仍禁用，再释放回执。对 60 步 Counter，核对本次仅有一次 9–60 的续播，第 9 步只加一次，末帧计数为 1。改选或失败后不能从原帧误播。沿用[浏览测试](../../apps/playground/scripts/browser-playtest-view-test.mjs)和[面板快跳测试](../../apps/playground/scripts/browser-playtest-checkpoint-seek-test.mjs#L103-L175)。

### A2　指定停录后要恢复的帧

工作台已有选帧后「结束录制并回看」，保持该行为。宿主需要一次调用直达时，只扩展 [stop_playtest_replay](../../apps/playground/src/playground-api.ts#L767) 的录制分支，省去先恢复首帧再定位的开销。宿主可以这样调用。

```ts
await api.stop_playtest_replay({
  archiveId, capture: { runId, captureId }, timeline, frameId
})
```

1. timeline 和 frameId 成对传入，均省略时仍复位到保留首帧。先校验录制身份，再通过 [captureFrame](../../packages/engine/src/playtest/browser-store.ts#L357) 核实目标属于当前录制路线、已经提交且不是初始帧。无效请求保留录制。
2. 复用 [closeCaptureForReplay](../../apps/playground/src/workbench/playtest-panel.ts#L3845-L3896)。停录前校验目标帧时取消请求，返回 `cancelled` 并保留录制。停录命令发出后仍等待写入回执。[forSeek](../../packages/engine/src/playtest/game.ts#L2079-L2096) 遇未消费输入或效果时返回 busy。等待写入确认后，在实际写入的时间线上复核步号和帧 ID，直接停到目标。
3. 停录完成后若目标已裁剪，返回录制结果、最终范围和 parkingError，parked 为空。保存成功后不重复停录。普通 finish_playtest_capture 和录制中直接 seek、scrub、step 的行为不变。

**兼容性已核对**　旧版本收到 capture 和顶层 timeline 时，在调用停录逻辑前返回 invalid_input。嵌套 target 会被旧版本忽略并触发停录，因此不采用。旧站点收到不支持的请求后保持录制，不自动降级为普通结束。

**验收**　扩展 [live-capture](../../apps/playground/scripts/browser-playtest-live-capture-test.mjs#L716-L801)，验证无地址回首帧、指定帧直达、取消校验、非法目标或待输入时保持录制、停录后目标过期仍能区分保存和定位结果。[常规回归](../../scripts/test/store-parity-plan.mjs#L67)在关闭历史面板时也运行指定帧停录。

### A3　扩大完整档快跳

扩大[工作台快跳范围](../../apps/playground/src/workbench/playtest-panel.ts#L569-L573)。从开局完整可见且声明 checkpointTakeover 的录制可尝试恢复目标。仍需稳定帧 ID、有效检查点和匹配构建。沿用现有开关与宿主默认核验行为。片段、滚动档及候选验证保持原路径。

- 满足[原地替换条件](../../apps/playground/src/workbench/playtest-panel.ts#L2396)才复用运行，否则新建实例。直接恢复的证据为 restoredFrom 等于目标、replayed 为空，不能声称已从开局完整核验。
- 缺检查点时从合法起点重演。恢复被拒时按[现有规则](../../apps/playground/src/workbench/playtest-panel.ts#L2462-L2475)回退并保留失败原因。取消或目标失效后不自动重跑。
- 面板默认条件和 B3 一起交付。旧归档仍使用原有驱动。若要获得新的严格历史校验，需用更新后的 SDK 构建并录制。

**验收**　在无开关页面点击「快进到该步」并拖动滑条。显式「恢复到该步」无法证明默认选路。Counter 应复用运行，跳跃和移动平台能通过新实例直达并继续下一步，刚体碰撞中拒绝恢复应回退。核对帧身份、实际执行区间和下一步状态。对同一长档比较新实例直达与从头重演耗时，首次和复用分开。实测数据见下文。

## 3. B3 严格历史校验

**修复前，驱动可能错误地允许从检查点继续。** 原运行和恢复后的运行都可能按同一个时间窗口裁剪。修正资格判断即可，无需增加存储容量。

项目要求三次可撤销提交和此前基线。保留窗口为 10 秒，在 0 毫秒提交三次，目标步再提交一次。内存 SQLite 与实际控制器的复现结果如下。

| 目标时间 | 归档提供 | 修复前 | 修复后 |
|---|---:|---|---|
| 9 秒 | 5 条 | 允许恢复，保留 5 条 | 允许 |
| 10 秒 | 5 条 | 允许恢复和接管，实际只剩基线与 1 次提交 | 拒绝恢复 |
| 11 秒 | 2 条 | 拒绝恢复 | 拒绝恢复 |

[检查点准入](../../packages/engine/src/playtest/game.ts#L220-L245)修复前依据加载前的记录判断，[安装后](../../packages/engine/src/playtest/game.ts#L866)才按[保留窗口](../../packages/engine/src/playtest/store-history.ts#L181-L184)裁剪。三次归档覆盖状态都是 complete，单看该字段无法判断可撤销次数。

**修复**　提取现有裁剪逻辑中计算首条保留记录的部分，供结算和恢复前校验共用。用当前 Store 的 retentionMs 计算实际基线，只有从初始化起的记录仍完整保留时，才适用完整覆盖规则。其余按实际可撤销条数或时间窗口检查。历史不足时，在改变 Store 和 KV 前返回 checkpoint-history-insufficient。诊断型项目保持原行为。[导出可执行片段](../../packages/engine/src/playtest/archive.ts#L2299)时若有录制窗口信息，沿用同一检查。

**验收**　覆盖表中三个时间点和缺少窗口字段的旧档。9 秒接管后的首个操作应读到三笔提交前的状态。10 秒与 11 秒应拒绝不合格检查点。允许按原规则重演完整输入，重演成功也不能证明可永久撤销。沿用[现有玩法测试](../../packages/engine/test/playtest-reposition.test.mjs#L324-L346)。

## 4. 复用现有能力

[1game 按时间选择显示帧](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/replay/writable-replay-session.ts#L364-L390)与 GodotAI 的「浏览原画面」相近。「继续原输入」逐步执行与核验，两者分别验收。

- **B1 起点**　完整档停止回第 0 步，裁剪档回可见起点。只有初始帧时禁用续播。完整档宿主 stop 仍回到第 1 步。
- **B2 倍率**　[只读时间线](../../apps/playground/src/workbench/playtest-view-timeline.ts#L124)在 0× 保持，在 5× 可达末帧。输入核验保留 0.25–4× 和竞争变速 busy 行为。

## 5. 两项独立诊断改动

**B4 显式旋转检查。** [原生探针](../../bridge/jsb_runtime_observation.cpp#L518)与 [Worker](../../packages/engine/src/browser/dedicated/worker-game-probe.ts#L201-L205)已支持 rotation。只补[试玩契约类型和校验](../../packages/engine/src/playtest/game.ts#L273-L359)。在[渲染测试](../../apps/playground/scripts/browser-playtest-render-evidence-test.mjs)中让恢复路径单独改变父节点旋转。Store 相同仍应报告 rotation 差异，缺样时报告无法判断。该检查只覆盖已声明属性。

**C1 命中与运行态 Store。** 对照 [1game 混合查询](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages-public/cli-1gameplay/src/frame/frame-debug-runner.ts#L142-L157)，保留纯离线 frame plan。增加一个命名 hit 任务，允许附带一个 Store 字段。整批使用[一次归档快照](../../scripts/playtest-archive.mjs#L53)。在[同一已提交停帧](../../apps/playground/src/playtest-cli.ts#L203-L220)执行命中和 [readLiveStore](../../packages/engine/src/browser/dedicated/worker-runner.ts#L1108)，关联 frameId、runId 与 step。runtimeStore 与 hit 并列返回，[命中解析器](../../packages/engine/src/playtest/frame-hit.ts#L20)只保留命中字段。

归档字段和运行态字段分别取值。运行态不支持时，保留同一批的离线结果。

## 6. 验证记录

三个方向的独立评审覆盖操作流程、恢复历史和诊断范围。仅调整归档时间边界无法覆盖缺少窗口信息的旧档，最终采用运行时实际窗口。复跑环境沿用[构建说明](store-replay-parity.zh-CN.md#4-构建与交付)。运行工作台 Node 测试时使用仓库的 GodotJS 运行器，站点构建使用官方 Godot 导入资源。

- 引擎 459 项、工作台 572 项 Node 测试通过，工作台类型检查通过。
- Chromium 154，Full/debug Worker Direct，Godot 4.6.1。引擎报告为 `built` 且 `sourceCertified` 为真，包含 `godotjs-web-playtest-v1`，模板与站点清单、构建报告与发布元数据的散列分别匹配。
- Counter 的两条慢定位路径均先扣住第 8 步读取，点击续播后再放行。各自只执行一次第 9–60 步，末帧计数为 1。重复点击取消、改选、失败、接管分叉和重开核验通过。原生和 React 视图覆盖选帧停录、0× 保持、5× 到末尾，单独验证初始帧和片段起点。
- SavePointer 在按下指针的第 3 步立即请求续播。第 4 步原线 KV 为 3。回到第 3 步接管，检查取消旧指针和新按下、释放的输入证据。导出重开后分支 KV 为 4，原线帧 ID 不变。
- 旋转测试中，恢复后的父节点多转 0.5 弧度。首绘和当前停帧均只报告 `CountAnchor:rotation` 差异。CLI 在同一帧命中前景按钮并读到计数，单测用不同的实测值和归档值区分数据来源。

- 宿主指定停录测试最终保存至第 271 步，直达第 30 步。错误路线、缺失目标及未消费输入均保持录制。滚动用例在预查后推进窗口，目标第 1,470 步失效，最终保留 1,488–2,087 步。返回 `capture.recording.reason = complete`、`parked = null` 和 `parkingError`，可复位至保留首帧。
- 无开关工作台中，跳跃和移动平台均能在新实例恢复接地帧，拖至倒数第二帧后续播至末帧。跳跃模板缺检查点时从头重演，刚体碰撞期间拒绝恢复后确认了回退和分支来源。旧项目接地缓存差异触发恢复重演，输入前缀不一致时拒绝接管。
- 共 14 组 Chromium 功能回归通过。复跑 `apps/playground/scripts/browser-playtest-<名称>-test.mjs` 时传入 `--site` 和独立的 `--out`。运行 `checkpoint-seek`、`view`、`live-capture --stop-capture`、`replay-control`、`replay-rate`、`store`、`platform`、`rigid-body`、`pointer`、`render-evidence`、`cli-hit`，前三组分别再加 `--initial-only`、`--native`、`--rolling`。并发执行时遇到过录制启动提前结束和快照编码超时，单独复跑通过。

### 长档对照

同一份 2,400 步跳跃录制，使用 `browser-playtest-checkpoint-seek-test.mjs --archive <文件> --benchmark --samples 3`。宿主开关分别固定两种策略，交替执行。记录从调用到回执的耗时，单位为秒。每项取三次中位数，18 次均新建运行，无原地复用。无开关面板的选路用功能脚本另验。

| 目标步 | 从头重演 | 检查点恢复 | 耗时减少 |
|---:|---:|---:|---:|
| 12 | 5.56 | 4.82 | 13% |
| 1,200 | 19.45 | 6.60 | 66% |
| 2,200 | 25.53 | 5.02 | 80% |

两种策略首次调用都定位到第 12 步，分别耗时 6.65 秒和 4.82 秒。长距离定位收益明显，因此保留完整档的默认快跳。样本来自当前云端软件渲染环境，适合比较两条路径，不能代表其他设备的绝对耗时。
