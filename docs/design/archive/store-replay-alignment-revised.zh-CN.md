# GodotAI Store 回放对齐 1game · 评审修订版

**开工结论　可以分批开工，暂不全量并行。** 优先修复接管前的两处校验缺口，同时打通录制中定位。历史扩容沿用现有帧格式，在新实验项目中验证。满足首批验收后，再开放其他场景。本文是实施建议，未改动产品代码。

评审基线为 [GodotAI 5ac6faa8](https://github.com/linfaxin/GodotAI/tree/5ac6faa8a35572d5b1b856e121159e825d8c1839) 和 [1game-engine cf8ba3e7](https://github.com/1GameEngine/1game-engine/tree/cf8ba3e7965d217217d3cf0958eb43e257cadf0f)。保留[原完整方案](store-replay-full-alignment.zh-CN.md)的 G1–G10、T01–T16 编号，开发范围和依赖以本版为准。当前产品行为见[试玩归档手册](../../playtest.zh-CN.md)。

[开工清单](#start) · [修订依据](#review) · [恢复与接管](#restore) · [提交历史](#history) · [录制中定位](#controls) · [后续能力](#later) · [验收与发布](#verify)

<a id="start"></a>

## 1. 先交付哪条流程

在 Full/debug 的 Counter 上，玩家录制到第 5 帧，第 6 帧正在写入。连按三次后退，等第 6 帧确认后停在第 3 帧。玩家能继续原输入，暂停后从已确认帧接管，首个新动作建立分支。重新打开时，原路线和分支都能读到正确的 Store、KV 和历史。SavePointer 首批覆盖已结算输入和待输入时的安全拒绝。真实拖拽跨运行保持需要单独验收。

**首批按两条开发线安排。** 引擎先修 G2，再接 G1，二者都改 `game.ts`。工作台同时做 G3 和 G5，共用一个操作队列。G7 与 G10 有独立人手即可同步做表中限定的改动，不拖住主流程。无需先合并一次大重构或建独立的测试框架。

| 项目 | 当前安排 | 本批边界 | 下一步及解除条件 |
|---|---|---|---|
| G1 提交历史 | 可开工，实验项目 | 扩展 v9 内联采集，严格录制超限明确失败 | 大帧、慢写、内存和跨端验证通过后，开放给声明支持的项目 |
| G2 恢复与接管 | **先修** | 复核现场和实际可撤销历史，保留直达与重演证据 | 分场景验证裁剪档和物理场景，合格后扩大自动定位 |
| G3 录制中定位 | **先做** | 提交帧预览、松手停录、拖动和步进排队 | 输入无法结算时保持录制。真实指针成功路径依赖 G6 |
| G4 严格历史滚动 | 暂缓写入改造 | 继续现有诊断滚动，严格项目保留全程 | G1、G2 通过且确需有限撤销跨裁剪时，先验证新根 |
| G5 共用播放控制 | 与 G3 合做 | 面板和宿主共享已确认位置、播放和取消 | 第二个独立使用方接入时再提取公共接口 |
| G6 手势与指针 | 先验证 | 真实按住、失焦、换宿主和待输入测试 | 能证明归属后再保留拖拽，多视口另验 |
| G7 渲染一致性 | 部分可开工 | 修正采样范围和缺样判定 | 能绑定原帧与恢复帧后，再开自动比较和完整几何 |
| G8 只试玩 | 先验证 | 证明可交互且不写原档与正常存档 | 隔离验证和 G2 通过后，开放入口 |
| G9 独立播放器 | 暂缓交互集成 | 保留只读交付，可先做载荷与降级用例 | G5、G8 及可执行归档导入通过后，接入同页试玩 |
| G10 批量诊断 | 部分可开工 | Web 同帧命中及多字段读回 | 新增数据源逐个验收，原生与 Web 分开声明 |

**首批完成标准**　G2 两个反例均改为无副作用地拒绝，合法接管仍成功。G3/G5 通过排队、取消和旧接口回归。G1 在受控样本上通过重开、接管和写入失败验证。三项可以分别合入，扩展模式未过跨端验证时保持关闭。此时仍有后续能力待验收。

<a id="review"></a>

## 2. 五个子会话的评审结论与取舍

| 独立评审方向 | 改变决策的依据 | 相对原方案的修订 |
|---|---|---|
| 归档与历史 | 旧端检查模式与笔数。新模式在现有帧中能保留 129 笔 | 取消首版 v10、两张日志表、跨帧增量链和迁移工程。第 4 节给出升级触发条件 |
| 录制与控制 | 已有队列、按帧停录、待播和播放状态。暂停后仍可能收到输入 | 合并原 D/E。先复用面板和宿主入口，去掉通用会话 v2 和额外的状态机 |
| 恢复与输入 | 停帧后宿主 KV 可改变，续播中历史也会裁掉。两种情况下普通接管都可能成功 | 把最终接管检查移到首项。沿用恢复证据和输入格式，推迟祖先索引、新输入协议和物理扩展 |
| 播放器与诊断 | 摘录缺少可执行数据，深度到限未必标明截断。同帧命中会重复恢复 | 分开做采样范围、Web 同帧读回和交互交付，取消首版全树分页与通用节点标识 |
| 交付与测试 | 旧用例已覆盖慢定位待播、时间窗口、分支和部分手势。现有性能套件主要测浏览 | 原 A–K 改为按用户流程合入。测试随改动补齐，取消无实测依据的 15% 发布阈值 |

### 哪些属于 1game 对照，哪些是 GodotAI 自选目标

- 1game [按目标装载运行态](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/replay/runtime-restorer.ts#L74-L149)，[定位前等录制收束](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/test/writable-replay-live-positioning.test.ts#L54-L181)。按最近祖先加速属于可选优化。物理状态无法证明时，GodotAI 只能重演或拒绝接管。
- 1game [裁剪时重建新根](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/replay/prefix-detach.ts#L30-L91)，共享新根时可跳过裁剪。新根可能只保留结算值。要求跨裁剪仍能撤销指定笔数，是 GodotAI 的额外保证。
- 1game [不录制试玩](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/test/headless-player-kv.test.ts#L214-L274)允许创建分支，停止可回到起点。GodotAI 选择原档不变、退出回进入帧。1game [批量诊断](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages-public/cli-1gameplay/src/frame/frame-debug-runner.ts#L87-L126)支持组合查询，跨任务同帧只恢复一次是本项目的优化目标。

<a id="restore"></a>

## 3. G2　先保证可以安全接管

### 3.1 两个已复现的反例

复用[停帧测试夹具](../../../packages/engine/test/playtest-reposition.test.mjs#L18-L94)，在进程内运行 Session、Worker、控制器与 Store。原生时钟、绘制和宿主存档使用夹具模拟。两个试验均针对未改动的基线。

| 操作 | 当前实测 | 改后验收 |
|---|---|---|
| 恢复第 2 步，令 `faults.changedHost = true`，再执行显式分支核对和普通接管 | `verify-parked-fork` 返回 `fork-state-changed`，普通 `takeover` 仍返回 `ack` | 普通接管也拒绝。旧停帧不被消耗，指针、KV、归档和分支数不变 |
| 要求可撤销 3 笔。第 3 步在 50 ms 写三笔，第 602 步再写一笔。以这四笔恢复 602，续播到 603 时读取倒数第四条并提交 `count = 1` | 第 603 步到达 10,050 ms，10 秒窗口把 50 ms 的最后一笔变成基线。可撤销次数从 3 降到 2，接管仍返回 `ack` | 可以继续查看。接管前按当前窗口拒绝，返回 `checkpoint-history-insufficient`。已有完整重演结果也执行相同检查 |

### 3.2 最小改动

1. **在驱动真正接管前检查。** 从 [显式分支校验](../../../packages/engine/src/playtest/game.ts#L1752-L1765)提取只读比较，供[普通接管](../../../packages/engine/src/playtest/game.ts#L2209-L2231)和手动接管复用。校验必须发生在改变录制状态、清理输入、释放按压和启动提交等待之前。宿主先核对归档、路线、稳定帧 ID 与运行身份，驱动核对停帧、Store、已绑定的宿主 KV 和未完成的操作。已有合法检查点包含的待处理效果按照本来的接管规则保留，不能套用显式分支对所有待处理效果的限制。
2. **以当前运行窗口为准。** 复用[历史判定](../../../packages/engine/src/playtest/game.ts#L220-L244)和[结算裁剪](../../../packages/engine/src/playtest/store-history.ts#L169-L188)，分别在安装前和接管前验证。基线不计撤销次数。`commits` 看实际可退笔数，`durationMs` 看连续覆盖时间，`full` 要求初始化至今无缺口。历史自初始化完整时保留已有例外。`diagnostic` 不新增撤销门槛。复用当前游标、首条时间和已有覆盖信息，缺少对初始化或缺口的证明时保守拒绝，不能由末值或游标独自推断完整。若历史中间丢失，重新建立连续基线后才能从那里计算可用范围。
3. **恢复沿用现有选择。** [recovery.ts](../../../packages/engine/src/playtest/recovery.ts#L7-L74) 选择目标检查点或合法起点，[session.ts](../../../packages/engine/src/playtest/session.ts#L364-L405) 负责原地恢复和失败回滚。只在项目声明、构建匹配、现场可恢复时直达。否则从实际可用起点重演，保留第一次失败原因。取消、数据损坏、来源不符时终止。回滚无法确认时销毁候选运行，清除接管资格。
4. **结果分开说明。** 看见画面、已确认运行态、可接管、已从开局核验需分别判定。直达目标时 `replayed = null`。缺少开局前缀时不能通过候选验证或 `replay-required`。继续使用 `recovery/1` 和既有首绘证据。仅在实测重演代价高且存在可用祖先检查点时，考虑增加一次有界回退。

**工作台也要处理拒绝。** [现有流程](../../../apps/playground/src/workbench/playtest-panel.ts#L2812-L2836)先挂接临时录制，失败会停掉预览。驱动明确拒绝且没有接收首帧时，解除临时录制和监听，保留原画面并透传原因，暂停接管资格直到重新确认。不得向未开始的录制发送结束命令。超时、运行身份变化或已收到新帧时，不再声称旧停帧有效，停预览并核对写入结果。

旧归档仍使用录制时的驱动。新版宿主能提前拦截已知不合格条件，不能代替旧驱动在接管瞬间读回宿主 KV。旧构建单列能力，无法确认的严格接管在新入口中禁用。

<a id="history"></a>

## 4. G1　沿用内联提交历史，先验证容量边界

### 4.1 对照与临时试验

现有 `trackCommit` 在超限时会清空本步明细，[本地结算](../../../packages/engine/src/playtest/game.ts#L1107-L1113)也只剩末值。旧读端按约定校验 64 或 128 笔。仅放宽写端、事后改存储或重新导出，都无法解决这两个问题。

**首选试验**　在新建实验项目上显式声明 `archiveProtocol: 9` 和拟议的 `storeHistoryMode: "extended"`，试用 256 笔上限。沿用 `storeCommits` 与帧结算值的现有编码、1 MiB 整帧预算、64 KiB 分块、2 MiB 批次暂存。v7 默认、v8 详细、v9 现有两种模式的上限均保持不变。256 是本次验证边界，尚无证据说明它覆盖全部项目。

在临时编译产物副本中只改模式识别、采集和读取上限。单步从 `count = 0` 连续执行 `commitChange`，大字段样本每笔还会替换 payload。通过现有分块接收器和内存 SQLite，重开同一数据库，以新控制器装载历史。接管后首个动作读取 `getFrameInfoAt(cursor - 3)` 并提交读到的状态，通过 `forkAndAppendFirst` 写入分支，再次重开并检查原线与分支。受控动作中不能直接调用 `travelToIndex`。

| 单步样本 | 基线 v9 详细模式 | 临时扩展模式 | 重开后的分支 count |
|---|---|---|---:|
| 64 / 65 / 128 笔 | 完整 | 完整 | 61 / 62 / 125 |
| 129 笔 | 整步明细缺失 | 13,656 字节，完整 | 126 |
| 20 笔，每笔 2 KiB | 完整，v7/v8 缺失 | 43,326 字节，完整 | 17 |
| 129 笔，每笔 2 KiB | 超过原笔数限制 | 270,152 字节，实际分块 | 126 |
| 256 笔小提交 | 超过原笔数限制 | 26,991 字节，完整 | 253 |
| 257 笔小提交，或 256 笔各 8 KiB | 超过原笔数限制 | 分别超笔数或字节，原型仍会省略明细，严格恢复被拒 | 无 |

64、65、128、129 笔及 20 笔大字段这五组样本的回退结果与 1game 的[提交日志](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/replay/store-journal-capture.ts)对照值一致。此处没有验证 OPFS、真实浏览器事件总预算、异机导入或高负载，原型未实现下文的超限处理。

### 4.2 实施限制与升级条件

- **先更新读端。** 扩展[契约校验](../../../packages/engine/src/playtest/game.ts#L342-L353)、[历史回执类型](../../../packages/engine/src/playtest/archive.ts#L40-L58)、[帧校验](../../../packages/engine/src/playtest/game.ts#L190-L206)、[采集](../../../packages/engine/src/playtest/game.ts#L1008-L1018)及模板绑定。仅允许新模式和 v9 同时声明，完整保留已有详细模式的操作记录语义。头部、归档版本和驱动须一致。旧读端在试验中报告 `Invalid playtest archive header`，故交付清单需写明最低读端，写入前确认各端支持。不能静默降级，不能改旧档版本号。
- **严格录制不得静默缺失。** 在[采集发布](../../../packages/engine/src/playtest/game.ts#L2528-L2558)与[持久化写入](../../../packages/engine/src/playtest/archive.ts#L2374-L2384)分别检查。新模式严格项目超限或无法解释本步时，停止在最后连续确认帧，给出首个缺失步、原因和预算。运行可能已推进，需从确认帧重新准备后才能接管。不得写入半帧、创建空分支或提前删除后缀。诊断模式保留末值并明确历史不可用。区分空数组与缺失。不能在公共帧校验器中一律要求明细，[输入重演](../../../packages/engine/src/playtest/session.ts#L477-L481)会主动剥离它。
- **验证真实开销。** 压测大 Store 配合小增量、操作记录开启、慢写和同刻零提交长序列。[逐笔解码](../../../packages/engine/src/playtest/game.ts#L179-L187)可能先展开大对象，[历史读取](../../../packages/engine/src/playtest/archive.ts#L1729-L1809)还受 8,192 条、8 MiB 及扫描跨度影响。先限制展开峰值或逐笔处理，超过 8,192 个同刻空帧时核对覆盖与实际可撤销窗口。分别测试分块、队列积压、超过 1 MiB、重开、导出及 CLI 临时库复制。
- **何时再改格式。** 如发布契约要求任何 v9 都可由旧端读取，扩展模式应改用显式新版本，仍可保留内联结构。只有真实需求超过整帧预算，或测得内联读取持续拖慢普通浏览时，才考虑按实体帧外置一份有界载荷。届时再补帧与历史同事务、摘要、幂等、CLI 复制、裁剪和派生校验。当前不建第二套传输、逐笔 SQL 表或迁移流水线。

<a id="controls"></a>

## 5. G3、G5　录制中定位与统一播放

改动集中在[工作台队列](../../../apps/playground/src/workbench/playtest-panel.ts#L3074-L3106)、[停录定位](../../../apps/playground/src/workbench/playtest-panel.ts#L3846-L3924)和[宿主参数校验](../../../apps/playground/src/playground-api.ts#L767-L794)。共用现有播放状态订阅与 `replayId`。保留[浏览时间线](../../../apps/playground/src/workbench/playtest-view-timeline.ts#L124-L255)的绘制时钟。面板续播时发布当前有效身份，宿主可暂停或调速，旧身份失效。只读画面位置与已核验停帧分别显示。

**入口选择**　保留现有 seek、scrub、step 在录制中返回 `busy`，以及显式 `stop_playtest_replay` 的原行为。工作台增加明确的「松开后结束录制并回看」操作。宿主需要一步完成时，新增一个可探测的定位命令，建议名 `position_playtest_capture`，只接受当前 `archiveId + runId + captureId + timeline` 和以下互斥目标之一。旧端没有该命令时继续用既有显式停录流程。禁止忽略新字段后意外停录。

| 目标 | 停录前解析 | 停录确认后 |
|---|---|---|
| 精确帧 `frameId` | 核对所选路径上已提交的实体帧 | 重查同一 ID。若已裁掉，返回保存范围、`parked: null` 和 `parkingError` |
| 滑条 `scrubStep` | 把当时的可见步解析为稳定 ID，拖动时只预览已提交的 Store、输入和断言 | 同一帧仍在就定位。只有头部裁剪允许调整至新根并提示。换档或改写路线不得沿用旧目标 |
| 相对步 `delta` | 记录非零整数，不预先扣除 | 首次从最终确认尾帧开始，后续从上次确认位置累计。到边界停止并报告是否移动 |

### 5.1 一次有效停录的顺序

1. **先占位再预查。** 到达时同步记录顺序和本次录制身份，按序做异步核帧。首个请求目标非法、身份过期或已取消时不改变录制。已接受的后续请求在同一队列按序处理，单项无效只拒绝该项。停录清空全局身份后，仍允许同一身份加入至首次定位结束。之后关闭加入窗口，拒绝迟到的旧录制指令。检查期间不调用会关闭当前运行的 `startView`。相邻拖动可合并到最后一个，精确位置和相对步保持顺序。
2. **稳定输入。** 同一录制共享一次暂停。先阻止新玩法输入进入本次结算，继续追踪真实释放和焦点变化。等正在结算的物理步完成。[暂停现有采集](../../../packages/engine/src/playtest/game.ts#L2050-L2098)本身不能阻止新输入。暂停后先等当前 `receivedThrough` 落盘并发布，[仍在等待确认时](../../../packages/engine/src/playtest/game.ts#L2005-L2020)驱动不接收输入结算。仅在驱动已声明 `inputFrames`、实现 `applyInput` 且确实能无损处理待输入时，结算一个同模拟时间的输入帧。不能安全处理时返回 `capture-input-pending`，恢复原来的运行或暂停状态并对账真实按压，不丢输入、不虚增物理步。
3. **确认落盘。** 待输入生成的新帧也要等落盘并发布。共用[面板内部输入处理](../../../apps/playground/src/workbench/playtest-panel.ts#L3755-L3781)，队列内不递归调用会报 busy 的公开入口。收到成功停录后再确认实际路线、已写尾帧和终结回执。允许[现有明确拒绝后重试](../../../packages/engine/src/playtest/session.ts#L271-L285)。若写入结果未知，只查[原操作回执](../../../packages/engine/src/playtest/recording.ts#L191-L211)。驱动停录超时和持久化回执丢失分别处理。前者[可能已移除请求](../../../packages/engine/src/playtest/session.ts#L245-L256)，存储回执不能证明驱动已停。无法确认时报告停录未确认，隔离本次运行，禁止盲目重发、自动恢复录制或发布新位置。验收计一次成功终结，不按请求数判断。
4. **再定位。** 相对步直接用真实尾帧计算，避免先停在第 1 帧。已有停录结束但首个定位未完成时，后来指令仍加入同一队列。空录制只展示有证据的初始状态。未产生首帧的分支回来源帧。定位失败单独返回保存结果，不自动重录。
5. **再开放操作。** 面板和宿主均以最终确认、必要绘制及第 3 节的接管检查为准。定位期间只保留一次待播，改选、取消、关闭或失败都会清空。播放确认启动即可放行暂停和调速，不让队列一直等到播完。旧 API 仍按原约定返回最终结果。

### 5.2 冲突按发生时机处理

- **停录发出前**，新的现场播放取消旧定位并继续当前录制，暂停取消旧定位并保持暂停，显式停止接手收束。主动取消回到请求前的录制状态。已接收的写入仍需完成。
- **停录已发出，结论未定**，取消仅撤销后续定位和待播。必须先查清写入结果。明确未生效时恢复原录制，生效后只控制录制结果。
- **已停录**，播放绑定最近未取消的目标。停止回该入口约定的可见起点。保留旧宿主完整档从第 1 步停止复位的行为。第 0 步仅在已有可信初始状态且入口支持时可选。
- 浏览按模拟时钟播放，保留 0× 保持、5×、末帧重播和同刻逐帧。输入核验逐步执行，保留已支持的 0.25–4×。入口显示能力差异，先不为倍率改驱动。

<a id="later"></a>

## 6. 剩余能力怎么做到位

### 6.1 G6 与 G2 的场景边界

[Counter](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-starter/Counter.ts#L14-L28) 已有纯输入处理。[SavePointer](../../../apps/playground/playtest-template-pointer/SavePointer.ts#L14-L34) 仅在物理步 `advance` 中消费指针并写 KV。因此先验证待输入时无损拒绝。需要成功停录时，再让新版模板在物理步和纯输入帧共用同一段逻辑，确保一次松手只写一次。旧驱动保持原能力。

[现有指针测试](../../../apps/playground/scripts/browser-playtest-pointer-test.mjs#L26-L102)覆盖原线 KV 为 3、分支为 4 和旧按压取消。补测真实按住未松开、失焦、多键同动作、节点卸载、触点 ID 复用与换宿主。[输入来源](../../../packages/engine/src/browser/dedicated/worker-input-samples.ts#L11-L58)随宿主变化，当前[接管](../../../packages/engine/src/playtest/game.ts#L2215-L2229)会主动释放指针。只有来源、按压身份、视口和目标都连续且能证明时才允许保留。其他情况恰好取消一次，禁止合成点击。若无法安全取消，则拒绝从该检查点接管。

多视口需先证明能采到[1game 类似的指针归属](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/protocol/src/engine/render-event-types.ts#L62-L88)，包括稳定目标、按下路径、路由、拖动阈值和悬停。仅有坐标命中无法证明归属。证明确有可用采集端后，再为有需求的项目协商扩展字段，旧输入格式保持严格校验。

物理沿用[已有场景测试](../../../apps/playground/scripts/playtest-physics-seek.mjs#L31-L67)。跳跃、平台、滚动容器及活动关节依次对照当前帧、下一步和后续轨迹。普通构建、2D 求解器补丁和 Full Jolt 各自记录。缺少接触、约束或拓扑信息时回到合法输入重演，无前缀则只读。没有失败样例时不增加物理补丁。

### 6.2 G4　滚动与分支

继续使用[事务式首帧分支](../../../packages/engine/src/playtest/archive.ts#L1425-L1457)和[新根重建](../../../packages/engine/src/playtest/archive.ts#L2466-L2524)。保留 `fork`、`replace`、共享路线保护、独占后缀替换确认和重试。`retentionSeconds: 0` 始终表示保留全部。诊断项目沿用 10、30、60 秒滚动。严格项目保留全程，`full` 不能承诺有损裁剪后仍完整。

有限撤销跨裁剪确有需求时，只试验每条受影响路径在新根前保留一份有界的窗口。包括 N 笔与此前基线，或 T 毫秒连续提交与截止基线，带来源范围，不重复计入新根自身提交。裁剪前先核对新根和下一帧，复核运行时实际可撤销次数。无法满足时拒绝该裁剪，不产生假完整。隐藏数据不得通过片段或反馈默认带出。需要额外历史才能运行时提示用户，未获选择则仅导出可见内容并标为只读。通过两次连续裁剪、分支共享、提升、删除和导出重开后才能开放。

### 6.3 G8 与 G9　只试玩和独立交付

1. **先验隔离。** [现有预览](../../../apps/playground/src/engine-preview.ts#L229-L238)的隔离校验运行不能直接当作交互运行。复用可见的归档预览，为匹配驱动试验明确的非录制接管能力。提议界面「只试玩」传 `recording: "off"` 到已确认支持的新入口。旧端缺少能力时禁用。不能把这个字段附给会忽略它的旧录制调用。
2. **从准备到退出都不写原档。** 在首次装载 KV 之前启用内存绑定。覆盖准备、失败、重试和退出时的 [恢复证据写入](../../../apps/playground/src/workbench/playtest-panel.ts#L2596-L2603)。临时证据只放内存。进入试玩时记录原停帧。退出后重建原停帧，失败则明确显示未恢复。用可统计调用的真实存档绑定验证正常进度无写入，核对原档修订、观测行、分支数和播放头不变。试玩中不产生可分享的新录制帧。
3. **再接播放器。** [只读摘录](../../../packages/engine/src/playtest/archive.ts#L2354-L2367)缺少执行所需状态。保持普通 HTML 可离线查看。交互包复用[片段导出](../../../packages/engine/src/playtest/archive.ts#L2255-L2305)、[浏览器导入](../../../packages/engine/src/playtest/browser-store.ts#L204-L224)和现有可执行资产，核对归档摘要、来源帧、运行时和清单。首版先支持完整档。允许自动播放、纯试玩、按实际路线反馈和另存可写副本，禁止直接写来源档或[读取正常玩家进度](../../../apps/playground/src/playtest-bundle-player.ts#L338-L356)。缺运行时降为只读。入口参数只收窄权限。片段按自身可执行范围准入，严格滚动档另等 G4。


### 6.4 G7　先修采样范围，再扩大检查

[原生观测](../../../bridge/jsb_runtime_observation.cpp#L80-L120)到深度边界时直接跳过子树，此时不一定声明截断。[当前比较器](../../../apps/playground/src/workbench/playtest-render-comparison.ts#L31-L51)会把两侧未标记截断的树视作完整。先加深层差异用例。能确定有遗漏时记录原因，无法证明完整时仅报告样本范围。旧引擎不提供边界证据时也遵循此规则。发现可证实差异仍报 `mismatch`，证明不足不能报全量 `match`。

保留现有双运行首绘比较。按 [1game 的两种检查](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/docs/render-consistency-design.md)补录制原帧与重建帧比较。CLI 先只查含输入批次的最后一个新增帧。在恢复现场或切回实时运行之前冻结原帧树、属性、视口和绘制序号。临时用运行、录制身份与步号关联。[CLI 先写副本再写主档](../../../scripts/playtest-run.mjs#L590-L616)，[主档会分配帧 ID](../../../packages/engine/src/playtest/archive.ts#L2388-L2404)，须由最终写事务返回真实尾帧 ID 和修订。不能复用临时 ID 或输入的起点 ID。提交冲突时不发布错误关联。重建同一帧再比较，绝不补读之后的画面。

自动检查只比较受支持的结构和声明属性。显式检查再加入节点和场景变换、Control 区域、Camera2D、视口和嵌套取景。首版限有界样本，缺页、能力不足或身份变化时返回 `unavailable`，无新增帧时跳过。输入已经提交后若发现差异，回执同时保留提交位置、等待失败及差异，禁止重发输入。完整几何、全树分页和其他渲染后端有可复现需求再加。

### 6.5 G10　同帧查询一次恢复

- 复用 [mixedFramePlan](../../../scripts/playtest-archive.mjs#L461-L508) 的单次归档快照和命名任务。在现有 32 项内先校验各项，再按同一修订、构建、时间线、解析后的帧 ID、后端、视口和核验目的合并。先做 Web 命中和多字段 Store 查询。保留离线任务及 `--compat` 行为，纯离线零启动。
- 每组恢复一次，用[同一停帧](../../../apps/playground/src/playtest-cli.ts#L203-L218)串行读取，核对 runId、步号和 Store 修订。查询期间运行身份变化则该组失效。多个点要证明是同一绘制才可声称同画面。区分字段不存在、值为 null、空白未命中和不支持。按任务 ID 还原顺序，保留其他组成功项。现有[混合查询测试](../../../packages/engine/test/playtest-record-output.test.mjs#L240-L295)把失败绑定到调用次数，需先拆出独立故障样本再验证一次恢复。
- 渲染树在 G7 有可信投影后接入。指定节点区域先支持根视口及可核对的节点路径，不能用点命中反推区域。历史日志与性能从实际录制观测读取，未采集返回 `not_recorded`，重演耗时另列。原生驱动在具备真实运行身份、读回和探针之前返回 `unsupported`。不得用归档 Store 代替运行态。

<a id="verify"></a>

## 7. 验收、交付和回退

### 7.1 验收矩阵

每项用例跟随实现提交。已有测试只补缺失断言。以下为开发通过条件，不代表新功能已通过验收。

| 用例 | 范围 | 必须验证的结果 |
|---|---|---|
| T01 | G1 | 第 4 节容量样本重开、接管、首个动作、分支重开。另测零笔、净变化为零、操作记录、同末值不同中间值，逐笔原因和顺序一致 |
| T02 | G1、G2、G4 | 复用[9、10、11 秒窗口](../../../packages/engine/test/playtest-archive-storage.test.mjs#L389-L437)，增加 602→603、同刻空帧及从头重演后接管。检查拒绝时无副作用 |
| T03 | G1、G7 | 实际跨块、丢块、乱序、超限、磁盘满、写入中断、同一 HEAD 并发、确认丢失。重开无半帧、无重复写、无临时 ID 错绑 |
| T04 | G1、G4 | 旧 v7/v8/v9 契约不变，旧端明确拒绝扩展模式。新端导出、派生、提升、删除和跨端重开核对逻辑内容、来源和帧 ID |
| T05 | G3 | 尾帧 5 连退三步到 2，延迟第 6 帧落盘则到 3。另测 `-1、定位 1、+1、+1` 到 3，延迟中间核帧不得被后续步进抢先。已切换模式但恢复未完仍只成功终结一次 |
| T06 | G3、G5、G6 | 待输入、旧身份、停录前后取消、目标过期、驱动和存储分别丢回执。无损拒绝、精确失败、滑条调整可区分。旧 v1 录制中仍返回 busy |
| T07 | G3、G5 | 复用[阻塞第 8 步](../../../apps/playground/scripts/browser-playtest-checkpoint-seek-test.mjs#L116-L166)的续播用例。只执行一次 9–60。新增宿主暂停面板播放、取消待播、同帧重选、切档和迟到结果 |
| T08 | G2、G5 | 同刻输入逐步可达，倍率变化不修改原始 delta，0× 可暂停，5× 浏览不漏终点。初始档、裁剪档、单帧和末帧按入口复位 |
| T09 | G2 | 宿主 KV 漂移时分支核对和普通接管均拒绝，工作台不销毁已知未变的停帧。直达、复用、合法重演、无前缀、取消与回滚失败逐项核对。完整核验不能以直达代替 |
| T10 | G4、G8 | 首帧失败不破坏旧后缀，连续裁剪两次、共享新根多笔、原线和子线独立。只试玩的写入哨兵为零。导出不泄露隐藏前缀 |
| T11 | G2 | 跳跃、平台、滚动、刚体、关节和 Jolt 按构建列出可达、可接管及拒绝原因。用另一运行核对本帧、下一步和后续轨迹 |
| T12 | G6 | 已有 SavePointer 3/4 样例保留。另测真实持续按压、换宿主、失焦、ID 复用、节点移除和多键。无粘键、幽灵点击或重复释放 |
| T13 | G7 | Store 相同，仅改变旋转、层序、深层子节点或视口。捕获差异或明确缺样。首绘与后绘分开，主档、试写副本和后缀替换均核对实际帧 |
| T14 | G10 | 同帧两个点和多个字段只恢复一次。跨帧独立、纯离线不启动，单项失败不污染其他结果。旧后端和无采样明确返回限制 |
| T15 | G8、G9 | 从反馈进入正确路线，自动播放、退出只试玩、分支导出、异机重开。缺运行时仍能读，URL 不能扩大授权，原档不变 |
| T16 | 全部 | 分开报告浏览、可执行定位和写入。滚动跨 36,000 步、慢写、导出并发和异常退出无错误发布。完整录制保持原步数上限 |

### 7.2 已执行与待执行

**本次已执行**　两仓库 HEAD 与远端一致。以下十个现有测试文件合计 169 项通过。另对当前代码复现了第 3 节两个问题，并在临时 JS 副本验证了第 4 节容量方案。试验使用真实的控制器、帧分块接收器和内存 SQLite，直接向新控制器传递检查点。没有经过浏览器的全部命令传输链路。试验不计入 169 项，也没有合入产品。

```bash
# 在 GodotAI 根目录，用已构建的当前版本执行
node --test packages/engine/test/playtest-{archive-storage,capture-ledger,capture-step,input-lifecycle,recovery,reposition,branch-deletion,record-output}.test.mjs \
  apps/playground/scripts/playtest-{render-comparison,store-plan}.test.mjs
```

**实现后执行**　按仓库要求重新构建，运行 `pnpm --filter @godot-js/engine test` 和 `pnpm test:playground`。在已有 Full/debug 站点上先执行以下回归，新增断言应补入对应脚本。完整构建、站点、历史反馈档、打包和异机步骤沿用[项目验收命令](../../playtest.zh-CN.md#本地交付验证)。

```bash
set -eu
: "${FULL:?请设置 Full/debug 站点目录}" "${OUT:?请设置新的结果目录}"
tests=apps/playground/scripts
node "$tests/browser-playtest-live-capture-test.mjs" --site "$FULL" --out "$OUT/live" --stop-capture
node "$tests/browser-playtest-live-capture-test.mjs" --site "$FULL" --out "$OUT/rolling" --rolling --capture-state --stop-capture
node "$tests/browser-playtest-replay-control-test.mjs" --site "$FULL" --out "$OUT/control"
node "$tests/browser-playtest-pointer-test.mjs" --site "$FULL" --out "$OUT/pointer"
node "$tests/browser-playtest-checkpoint-seek-test.mjs" --site "$FULL" --out "$OUT/seek"
node "$tests/browser-playtest-checkpoint-seek-test.mjs" --site "$FULL" --out "$OUT/benchmark" --benchmark --samples 20
```

- **只读浏览**沿用 [performance 套件](../../../scripts/test/store-parity-plan.mjs#L44-L74)。浏览器 Native 模板与 React 各 1,000 次随机热定位，60 和 120 Hz 各 20 次拖动。热定位 P95 ≤ 50 ms，松手到绘制 P95 ≤ 100 ms。检查输入频率、背景标签页、错帧和过期发布。这里的 Native 是浏览器模板。
- **可执行定位**复用[现有基准](../../../apps/playground/scripts/browser-playtest-checkpoint-seek-test.mjs#L326-L383)，2,400 步 Counter 取 12、1,200、2,200。跳跃档另传 `--archive`。按首建、热运行、实际复用、重演分组，列样本数、P50/P95、重演步数、失败和回退。请求 20 次不能保证每个分组各有 20 个样本。
- **写入**用相同且在两种模式均完整的样本，对照确认延迟、队列峰值、内存、产物大小和吞吐。超限样本单独验证明确失败。先测基线，再定预算。发生静默丢历史、错误接管、原档污染或错误帧发布时阻断相关功能。
- **发布前**按 [store-parity 汇总](../../../scripts/test/store-parity-evidence.mjs#L350-L392)保留同一次构建的结果。另测真实原生 CLI、不同求解器和第二台设备。默认 2D 核对未开放试玩，2D-playtest 按能力核对。当前未重建 Web 引擎，未做上述浏览器、原生或异机验收。这些条件影响发布，不妨碍首批开发。

### 7.3 启用与回退

先合接管保护与负例，工作台新入口单独启用。扩展历史先部署可识别它的读端，再由实验模板选择新模式。跨端、内存和故障用例未过前保持默认 v7 和原有详细模式。后续能力按第 1 节逐项开放。

异常时关闭相应入口或停止新建扩展档。正在写入的录制先确认结果，不中途换协议。已生成的档案保留匹配读端及运行资产，禁止降版重写。已知不安全的接管继续拒绝，允许有证据的浏览和重演。每项完成时记录覆盖构建、通过的 T 用例、限制和回退结果。十项全部核实后再声明完整对齐。
