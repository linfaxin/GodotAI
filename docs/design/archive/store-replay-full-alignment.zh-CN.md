# GodotAI Store 回放能力对齐 1game 的完整实施方案

**状态**　待评审，尚未实施　｜　**基线日期**　2026-12-15　｜　**范围**　GodotAI 引擎、工作台、宿主 SDK、播放器与 CLI

对照版本为 [GodotAI `5ac6faa8`](https://github.com/linfaxin/GodotAI/tree/5ac6faa8) 与 [1game-engine `cf8ba3e7`](https://github.com/1GameEngine/1game-engine/tree/cf8ba3e7)。实现落在 GodotAI 仓库。现有行为以[试玩归档手册](../../playtest.zh-CN.md)和代码为准。[首轮定位方案](../store-replay-parity.zh-CN.md)与[上一轮实施记录](../store-replay-alignment.zh-CN.md)保留为历史依据。下文的归档 v10、会话 v2、新增参数、写入性能阈值和开发分期均为提案。§9.3 仅列已有命令。

**建议先定三件事。** 新档独立存储逐笔提交。录制中松开主滑条后，等待停录确认再定位。接管前分别核验运行现场与可撤销历史。首版在 Full/debug 的 Counter、SavePointer 上验证这条流程，已有项目和旧档沿用原契约。

[差距清单](#scope) · [基线实测](#baseline) · [历史与裁剪](#history) · [会话控制](#session) · [恢复策略](#recovery) · [输入与渲染](#evidence) · [播放器与 CLI](#tools) · [开发顺序](#delivery) · [验收矩阵](#tests) · [启用与回滚](#rollout)

<a id="scope"></a>

## 1. 交付目标与优先级

玩家正在录制，按住指针拖动物体。此时拖到历史帧，松手后立即点播放，再暂停并选择「从这里玩」。全过程只使用一条时间线。画面、Store、存档、按压状态与模拟时间都对应同一帧。玩家可以保留原路线、替换当前分支独有的后续帧，或只试玩而不录制。作者导出后在另一环境打开，能定位到同一帧，并区分从检查点恢复与从开局逐步核验。

**首个可交付版本**同时解决两类高频问题。先让大批提交可完整落盘，再让录制时的拖动、单步和播放通过同一入口执行。两项可并行开发。其后扩展可恢复场景、诊断和独立播放器。最终验收覆盖下表全部十项。

| 编号 | 优先级 | 1game 对照行为 | GodotAI 当前差距 | 完成标准 | 设计 |
|---|---|---|---|---|---|
| G1 | P0 | 按提交记录 Store 变化，恢复历史窗口 | 帧内提交历史受笔数和字节限制 | 129 笔及大字段样本均可重开、回退三笔、接管 | §3 |
| G2 | P0 | 按目标检查点安装 Store、KV、时间和输入 | 可执行定位依赖项目重建能力 | 每个可见帧给出明确恢复路径，合格帧直接恢复，失败有证据 | §5 |
| G3 | P0 | 定位前暂停并等写入完成，相对步逐个执行 | 录制中的 seek、scrub、step 返回 busy | 一次操作停稳、确认写入并定位，连续相对步无丢失 | §4.2 |
| G4 | P1 | 裁剪前为保留的首帧重建基线，保护共享前缀 | 严格历史与滚动裁剪冲突 | 有限撤销窗口可跨裁剪恢复，分支互不破坏 | §3.4 |
| G5 | P1 | 可写回放会话统一发布帧、路线、倍率和录制进度 | 浏览、面板续播、宿主分别持有状态 | 共用会话、播放头、倍率和事件流，面板操作可由宿主接续 | §4 |
| G6 | P1 | 快照保留目标、按下路径、坐标映射和手势状态 | 指针缺少目标、手势与多视口上下文 | 还原拖拽、悬停及按压归属，失效目标安全取消 | §6.1 |
| G7 | P1 | 输入后自动查结构，显式检查再对比几何 | 依赖局部树和显式探针 | 对同一提交帧自动比较结构，显式比较几何，缺样可识别 | §6.2 |
| G8 | P1 | 玩家模式允许关闭录制 | 从历史帧接管会启动录制 | 可选择关闭录制，游玩和退出不改变原档 | §4.4 |
| G9 | P2 | 播放器可切换回看和玩家操作，支持分支导出 | 独立回放页只读 | 同一可执行播放器支持回看、接管、反馈和导出 | §7.1 |
| G10 | P2 | 同帧可联合查询运行态 Store、渲染、命中、日志与性能 | CLI 运行态批量查询有限 | 同一帧共享一次恢复，联合查询 Store、渲染、命中和诊断 | §7.2 |

**已完成，保留回归。** #67 已支持慢定位后一次点击续播、指定已提交帧停录、合格完整档默认快跳、按运行时窗口校验历史、旋转探针和单个命中任务附带一个运行态 Store 字段。现有稳定帧 ID、分支共享前缀、KV 恢复、只读回看、候选验证和反馈交付继续沿用。此次不重做存档容器，不要求 `.godotrecord` 与 `.1gamerecord` 互读，不将 1game 的运行时引入 Godot。

<a id="baseline"></a>

## 2. 基线证据与必须保持的语义

### 2.1 可复现的容量问题

初始值为 `{count: 0, payload: ""}`。单个逻辑步内连续调用 `commitChange("add", …)`，每次递增 count。大字段样本每次将 payload 替换为不同字符重复 2,048 次。GodotAI 用受控驱动录制一帧，写入内存 SQLite，重开归档，读取历史，再让新控制器按 `historyRequirement: {commits: 3}` 恢复。1game 开启历史，使用 `StoreJournalCapture`、`buildRestorePayload` 和新 Store 的 `travelToIndex` 验证。这是两条 Store 路径的功能对照，未测两引擎端到端性能。

| 单步样本 | 1game 恢复后回退三笔的 count | GodotAI v7 默认 | v8 详细 | v9 实验版，详细模式 | v10 目标 |
|---|---:|---|---|---|---:|
| 64 笔 | 61 | 完整 | 完整 | 完整 | 61 |
| 65 笔 | 62 | 缺失 | 完整 | 完整 | 62 |
| 128 笔 | 125 | 缺失 | 完整 | 完整 | 125 |
| 129 笔 | 126 | 缺失 | 缺失 | 缺失 | 126 |
| 20 笔，每笔 2 KiB | 17 | 缺失 | 缺失 | 完整 | 17 |

五组最终值都正确。「缺失」表示该步全部提交明细被省略，覆盖状态为 `unavailable`，严格恢复返回 `checkpoint-history-insufficient`。20 笔样本在 v9 中编码后为 43,326 字节。v7/v8 的 32 KiB 帧预算无法容纳它，v9 扩大传输上限后仍受笔数限制。实现入口见 [Store 写入](../../../packages/engine/src/playtest/game.ts)、[历史窗口](../../../packages/engine/src/playtest/store-history.ts)和[已有容量测试](../../../packages/engine/test/playtest-archive-storage.test.mjs)。

### 2.2 四个不变量

1. **身份。** `archiveId + timeline + frameId` 定位当前归档中的实体帧。绝对 `step` 保留录制语义，路径序号 `ordinal` 从可见首帧的 0 开始。分支共享实体帧，同一步号可对应不同帧。接收跨副本链接时再核对来源录制、构建和来源时间线。HEAD 指路线尾部，播放头可以停在中间。
2. **时间。** 用模拟时间驱动显示和裁剪。输入时钟、物理步、帧序号分开存储。多个 input-only 帧可以拥有同一模拟时间，按时间播放可合并显示，逐帧操作必须逐个到达。按原输入核验必须消费每帧。
3. **提交。** 区分接收、持久化确认、发布和绘制。反馈、导出、接管只能使用相应操作所需的确认位置。迟到的旧回执不能覆盖新会话。落盘成功后绘制失败要分别报告，禁止重复写帧。
4. **证据。** 浏览成功只证明画面已呈现。恢复成功要读回运行态。完整核验要求从初始化逐步检查到目标。直接恢复记录 `restoredFrom = target`、`replayed = null`，保留 `suffix-verified` 语义。候选修复和回归检查仍需完整输入前缀。原生物理现场无法证明时，允许回退或拒绝接管。

对照 [1game 帧坐标](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/docs/1gamerecord-frame-coordinates-contract.md)、[分支契约](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/docs/1gamerecord-branch-contract.md)。GodotAI 复用 [frame-selection.ts](../../../packages/engine/src/playtest/frame-selection.ts)、[recording.ts](../../../packages/engine/src/playtest/recording.ts) 和 [recovery.ts](../../../packages/engine/src/playtest/recovery.ts)。

<a id="history"></a>

## 3. G1、G4　独立保存提交历史和滚动窗口

### 3.1 v10 的数据边界

继续使用单文件 SQLite，复用 `paths`、`frames`、`frame_ids`、`observations` 和现有 Store/KV 全量与增量编码。最终帧快照负责快速读取结算值。新增 journal 负责提交顺序、原因、中间值与可选操作。二者在同一事务提交，历史完整时，重建出的末值必须和帧结算值一致。v10 帧 JSON 不再重复内嵌 `storeCommits`。

下列 DDL 用于评审读写关系，正式迁移需同步补上列类型、取值范围、长度、外键及表结构校验。外键指向唯一的 `frame_ids.frame_id`，沿用项目显式删除和孤儿检查，避免依赖连接的外键开关。

```sql
CREATE TABLE history_frames (
  frame_id TEXT PRIMARY KEY NOT NULL REFERENCES frame_ids(frame_id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK(status IN ('complete','gap')),
  commit_count INTEGER NOT NULL CHECK(commit_count >= 0),
  reason TEXT,
  digest TEXT NOT NULL,
  CHECK((status='complete' AND reason IS NULL) OR
        (status='gap' AND reason IS NOT NULL AND commit_count=0))
);
CREATE TABLE store_commits (
  frame_id TEXT NOT NULL REFERENCES history_frames(frame_id) ON DELETE CASCADE,
  idx INTEGER NOT NULL CHECK(idx >= 0),
  ticked_ms REAL NOT NULL CHECK(ticked_ms >= 0),
  timestamp_ms INTEGER NOT NULL CHECK(timestamp_ms >= 0),
  reason TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('full','delta')),
  payload TEXT NOT NULL,
  operations TEXT,
  PRIMARY KEY(frame_id, idx)
) WITHOUT ROWID;
```

- 第 0 步从 header 的初始状态读取。每个新录制实体帧都写一条 `history_frames`，包括零提交帧。缺行按损坏处理。完整且零提交时，最终 Store 必须与前一帧相同。缺口帧禁止关联任何提交。读取器需独立核对实际条数和状态，不能只依赖 SQL 行内约束。出现变化又回到原值的多次提交仍须保存。
- `idx` 从 0 连续递增。首笔增量以该路径前一帧的结算值为基线，后续以同帧前一笔为基线。新根无前驱时首笔必须全量，或有经校验的窗口基线。增量不经济时写全量。限制连续增量长度，首版建议每 32 笔至少一个全量锚点，压测后调整。
- `operations` 仅在确实记录操作时保存。全量或差量可重建提交值，不能据此声称能精确迁移操作。保留 `commitChangeCompat` 的嵌套批次、失败及无效写入语义。
- 摘要覆盖有序逻辑内容、状态、缺口原因和实际帧身份。内容摘要与身份摘要分开，编码变化不改变逻辑比较结果。迁移核对时沿用 `logicalTimelineDigest` 的身份与来源证明。精确核验提交序列时忽略诊断墙钟，只比较逻辑时间、顺序、原因和状态变化。

### 3.2 采集、传输和落盘

1. 在 `ControlledPlaytestStore.trackCommit` 处分流 v10，保留结算前有效写入。解决 65/129 笔在源端就被丢弃的问题。分离「待持久化的本步提交」与「按时间裁剪的本地撤销窗口」。结算失败撤销本批草稿，订阅者仍只收到最终快照。
2. 结算后冻结帧主体与提交批次。使用 `runId + captureId + step + 批次序号` 关联，写入事务内分配或复核稳定帧 ID。首块附带清单，所有块确认后再提交引用这份清单的落盘请求。清单包含笔数、总字节、块数、编码版本和散列。丢块、异序、同序异内容、换代和超额都拒绝提交。重复同内容块只确认一次。
3. 复用 [capture-frame-parts.ts](../../../packages/engine/src/playtest/capture-frame-parts.ts) 和 [capture-transfer.ts](../../../packages/engine/src/playtest/capture-transfer.ts) 的分块与校验能力。首版沿用 64 KiB 分块和 2 MiB 整批暂存预算，分别统计帧主体、历史、队列和整档容量。历史与帧主体独立编码，禁止再次拼回帧消息。同步提交回调不得阻塞等待异步确认。新批次入队前如空间不足，在步间暂停推进，待已确认批次释放空间。单批自身超出硬上限时执行第 5 条，不能靠分块绕过总额。同步覆盖原生驱动、Web Worker、OPFS 和 Node SQLite。
4. 在 [archive.ts](../../../packages/engine/src/playtest/archive.ts) 的写事务中校验写入代次、前置 HEAD 和连续步号，同时写入帧、ID、历史、KV、分支变化、裁剪和修订。首个新帧与独占后缀替换必须同成同败。提交完成后确认 `committedThrough`，再释放外部发布，推进 `publishedThrough`。回执丢失仅按原操作查询，禁止重新执行分支编辑。
5. 严格历史超限、源端不可完整解释或持久化失败时，结束在最后连续确认帧，报告 `firstMissing`、限制类型、实际值和预算。仅显式诊断策略允许保存带 `gap` 的结算帧。诊断缺口要在工作台、CLI 和导出摘要一致可见。任何策略都不得将缺口标成完整。

对照 [1game StoreJournalCapture](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/replay/store-journal-capture.ts)。GodotAI 已掌握受控步骤中的每次写入，优先使用本步批次。若适配器只能提供 `dumpRange`，必须核对实例、`pruneEpoch`、长度和尾条摘要，失效后全量重取并验证重叠前缀。

### 3.3 读取、恢复与迁移

- 离线查询、双向历史分页、`history-dump`、检查点恢复和片段导出共用一套有序读取器。先固定修订和路径，再按祖先链及 `idx` 读取。游标包含修订、时间线、帧 ID、方向和帧内提交下标。修订变化时重新请求，禁止读到兄弟分支。
- 先找可用基线，再回放增量。检查条数、编码、顺序、时间、末值和摘要。按恢复端实际窗口模拟安装后裁剪，校验 `commits`、`durationMs`、`full`。基线不计为撤销次数。现有 8,192 条和 8 MiB 检查点预算需独立报告，不能用磁盘历史完整代替运行时可用。窗口放不下时，尝试合法输入重演，并在接管前复核实际历史。
- v1–v9 保留各自读写限制。现有 v8/v9 有额外历史表拒绝逻辑，新 DDL 只在 v10 启用。旧档仍绑定录制时的驱动。迁移一律在副本解码、重建、复核、重开，保留稳定 ID、来源、反馈、分支、KV、可见区间及原证据。缺失的旧明细保持 `gap`，不能补造提交。存储格式升级不能为旧驱动新增运行时能力。
- 新功能协商分开声明归档格式、采集协议及恢复能力。只在整条写入链支持时启动 v10 录制。老读端收到新档明确提示升级，禁止就地改版本号。降级导出仅在无损可表示时允许，否则提供原档和明确标注的只读摘要。

### 3.4 滚动、片段与分支

裁剪前计算三个不同边界。可见首帧决定滑块范围，可执行起点决定最早能重演的位置，历史基线决定可撤销的最早提交。隐藏基线不能出现在滑块、普通反馈分享或步号计数中。

| 项目要求 | 裁剪保留规则 | 空间不足时 |
|---|---|---|
| diagnostic | 保留新根的完整结算状态和恢复所需数据，可报告历史缺口 | 允许降为仅结算帧，明确提示 |
| 最近 N 笔 | 为最早可接管帧保留 N 笔及之前的基线，或从初始化完整覆盖 | 拒绝会破坏要求的裁剪，停止有损录制 |
| 最近 T 毫秒 | 按模拟时间保留窗口内全部提交和截止时刻最后一笔基线 | 同上，按实际运行窗口再次检查 |
| full | 保留自初始化以来全部历史。严格有界的滚动模式与此冲突 | 禁用有损滚动，提供完整录制选项 |

在 v10 增加按 `timeline + rootFrameId` 索引的历史前缀，保存新根之前的基线、必要提交和来源范围。前缀独立拥有数据，不引用将被删除的帧。新根帧自身的提交不能重复计入。裁剪、抽取、派生、删除父分支和提升子分支时一起更新。重写 Store/KV 全量锚点后再清理无引用数据。先验证最早帧及其下一帧可恢复，再提交新边界。若某条路线已不可独立执行，继续保留输入前缀或拒绝裁剪。

可执行片段导出时列明隐藏前缀的范围和体积。用户只允许分享可见内容时，无法满足历史要求则提供只读片段。不得为满足恢复条件扩大用户选定的反馈或额外带出私有历史。对照 [1game 裁剪重建](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/replay/prefix-detach.ts)。

<a id="session"></a>

## 4. G3、G5、G8　一个会话控制录制、回看和接管

### 4.1 控制面与公开接口

参照 1game 的[统一状态快照](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/replay/writable-replay-session.ts#L246-L276)，从 [playtest-panel.ts](../../../apps/playground/src/workbench/playtest-panel.ts) 提取与 DOM 无关的会话协调器，建议新增 `packages/engine/src/playtest/replay-session.ts`。复用 `queueReplayControl` 的排队规则和 [PlaytestSession](../../../packages/engine/src/playtest/session.ts) 的驱动通信。工作台、[宿主 API](../../../apps/playground/src/playground-api.ts) 和独立播放器只负责发命令和订阅。已有 [view timeline](../../../apps/playground/src/workbench/playtest-view-timeline.ts) 继续负责按模拟时间选帧和绘制，不能再独立决定可接管位置。

新增 `createReplaySession` 和宿主 `playtest_replay_v2`，在握手中声明支持的命令与能力。以下为拟议调用示例。对旧宿主只暴露其能处理的入口，尤其避免把新增字段传入可能忽略它们的旧停录或写入命令。

```ts
const player = await createReplaySession({
  archiveId, timeline, startAt: { kind: "frame-id", frameId },
  purpose: "interactive"
})
const unsubscribe = player.subscribe(renderControls)
await player.scrubToIndex(80)
await player.step(-1)
await player.play({ mode: "timeline", rate: 1 })
await player.pause()
await player.takeOver({ recording: "off" })
await player.returnToReplay()
unsubscribe()
await player.dispose()
```

| 会话字段 | 语义 |
|---|---|
| `sessionId / generation / requestId` | 会话、运行代次和请求的身份，切档与换运行时拒绝旧回复 |
| `archiveId / revision / timeline` | 当前归档修订和活动路线，结构写入需预期修订 |
| `head / requested / visible / parked` | 归档尾部、最新请求、实际绘制和已恢复位置，均可为空。位置含绝对步、帧 ID 和可见路径序号 |
| `phase` | `loading / recording / draining / seeking / paused / playing / live / failed / disposed` |
| `mode / rate / capabilities` | 时间线播放或输入核验、确认倍率、可定位及接管的能力和限制原因 |
| `capture / recovery / lastError` | 写入进度、最近一次恢复证据和结构化错误，成功保存与定位失败可同时存在 |

首次订阅给出一致快照。每次发布携带单调序号，回调抛错不改变已提交操作。面板发起播放，宿主仍能看到同一会话并暂停或调速。旧 `replayId` 仅控制原宿主播放，不能误控新会话。无显示宿主以运行态读回作为停稳条件，`visible` 为空且不声称已绘制。销毁后释放订阅、计时器、预览及读锁，尚未确定结果的持久化写入保留查询通道。

### 4.2 从录制直接定位

工作台保留「录制中查看已提交帧」作为无副作用的检查工具。主回放滑条在按下时提示「松开将结束录制并回看」。拖动预览只读，释放时才向会话提交定位。新宿主可直接发起 seek、scrub 或相对 step，显式绑定当前 `runId + captureId`。旧 v1 接口保留原有 busy 和显式停录行为。

| 顺序 | 操作 | 失败或取消 |
|---|---|---|
| 1. 预查 | 固定录制身份、路线和已提交边界。精确地址解析为帧 ID，滑条保存当时选中的 ID，相对步保存 delta | 目标非法、身份过期或此时取消，保持录制 |
| 2. 收束输入 | 暂停接纳新输入，等本次已进入物理结算的帧完成。符合契约且可纯输入结算的事件写入同模拟时间的独立帧 | 无法无损结算的动作或原生效果，返回 `capture-input-pending`，恢复原录制状态，禁止静默丢弃或凭空推进物理 |
| 3. 等待提交 | 多个定位共用一次暂停与停录。依次确认已接收帧、写入、外部发布和终结回执。以实际确认的分支为准 | 停录命令发出后，即使取消也必须等写入结论。写入未确认只查回执，不重复停录 |
| 4. 重新定位 | 重新读取最终窗口。精确定位要求同一帧，拖动目标过期可落到新根并标明调整，相对步从最终已确认尾帧开始计算 | 精确目标过期返回已保存范围、`parked: null` 与 `parkingError`。无有效录制帧时仅展示真实初始状态 |
| 5. 发布 | 完成 §5 的读回和必要绘制。仅最新未取消目标可启动待播并开放反馈、接管 | 取消或恢复失败不能触发旧目标播放。已保存的录制始终可重开 |

实现接入现有 `closeCaptureForReplay`、`stopCaptureAtFrame`、`waitForCommit` 和驱动 `end-recording`。冻结输入期间要记住真实键和触点的最终持有状态，恢复录制时对账，避免丢失释放事件。尚未落下首个分支帧时，取消接管后回到来源帧，不能留下空分支。

**并发规则**

- 连续拖动仅合并同一归档、路线、验证目的与代次的相邻请求。旧请求返回实际停帧和 `superseded` 标志。精确帧请求、导出和分支编辑构成顺序边界。重复 `step(-1)` 必须累计，不能被拖动合并逻辑吞掉。
- 定位期间点播放，绑定最新目标，确认后只启动一次。面板「取消待播」、改选目标、切档、失败或关闭都会清除待播。显式 `pause` 取消待播并停在最近可确认位置，`stop` 取消旧意图并回到可见起点。
- 停录前可取消尚未生效的操作。已提交停录后，新的播放指令只能作用于录制结果。对仍在写入的归档，导出在队列中捕获一次已确认快照，不等待未来输入。
- 归档尾部正常追加允许按稳定 ID 重新核对已选帧。换档、改写路径、切换分支或重录同一步时，不得单凭步号沿用旧确认。结构写与首帧准备冲突时返回 `revision_changed`。

参考 [1game 定位前的暂停逻辑](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/replay/writable-replay-session.ts#L635-L658)及[1game 实时定位测试](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/test/writable-replay-live-positioning.test.ts)。现有 [GodotAI 录制测试](../../../apps/playground/scripts/browser-playtest-live-capture-test.mjs) 的 v1 拒绝断言保留，另加 v2 成功及失败路径。

### 4.3 播放、起点与倍率

| 行为 | v2 时间线播放 `timeline` | v2 原输入核验 `verify-input` |
|---|---|---|
| 选帧 | 按模拟时间取到期最后一帧，绘制繁忙时允许跳过显示 | 按归档顺序执行每个输入和物理增量，禁止跳过 |
| 倍率 | 支持有限非负倍率，界面提供 0×、0.25×、0.5×、1×、2×、4×、5× | 新驱动至少覆盖界面各档，0× 保持，吞吐不足时报告实际进度。旧驱动维持已声明范围 |
| 暂停再播放 | 保留已确认倍率与位置，改速按实际已绘制帧重新计时 | 以最后核验步为锚，下一步只执行一次，倍率不修改录制的 delta |
| 停止 | 完整档回真实第 0 步，裁剪档回可见首帧 | 使用同一可见起点，必要时重建运行 |
| 末帧点击播放 | 多帧档回起点播放，只有一帧时保持暂停 | 明确选择「重新核验」后从合法起点开始，末帧的「继续原输入」仍禁用 |
| 接管 | 先把所见帧提升为可执行停帧 | 从实际确认的停帧进入接管 |

挂载时按 `startAt`、有效保存播放头、HEAD 的顺序选择，显式地址非法直接报错。反馈链接优先传入经核对的 `startAt`。第 0 步必须有可验证的初始状态，缺少录制帧时不伪造第 1 步。保持 v1 宿主 stop 回第一个录制帧、输入续播 0.25–4× 的既有兼容性。通过能力回执区分驱动限制、暂时繁忙和倍率非法。

### 4.4 从当前帧继续玩

v2 将「录不录」「保留多久」「如何处理旧路线」分离，禁止复用有歧义的零值。

| 选择 | 新接口 | 存档行为 |
|---|---|---|
| 只试玩 | `{recording:"off"}` | 用隔离内存 Store 与 KV 继续，不创建分支，不改原档、存档绑定、反馈或播放头。退出时恢复原停帧 |
| 保留全部 | `{recording:"full", branch:"fork"}` | 首个新帧落盘时创建分支，之后保留后续帧 |
| 滚动保留 | `{recording:"window", seconds:30, branch:"replace"}` | 首版提供 10、30、60 秒，按模拟时间裁剪。共享或继承的后续自动保留并转为分支 |

`full` 与 `window` 均允许 `fork` 或 `replace`。替换前展示将删除的独占帧和反馈数，确认后到首帧提交前保持旧后缀。只读片段如需录制，明确创建可写副本并保留来源。关闭录制时可在隔离运行中试用可执行片段。仅有画面或状态的片段关闭接管按钮并给出原因。

旧 GodotAI 的 `retentionSeconds: 0` 继续表示全部保留。1game 的 `captureWindowTickedMs: 0` 表示关闭录制。适配时按行为映射，禁止数值透传。对照 [1game 玩家模式](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord-ui-controller/src/core/controller-userplay.ts)。

<a id="recovery"></a>

## 5. G2　目标帧恢复与可执行性

### 5.1 统一选择恢复路径

在 `recovery.ts` 增加无副作用的计划函数。输入包含目标、可见范围、可执行起点、构建身份、驱动能力、有效检查点、历史要求、是否取首绘和操作目的。工作台、SDK、Web CLI、原生 CLI 使用同一决策表，各宿主只执行计划。

| 操作目的 | 首选 | 允许的回退 |
|---|---|---|
| 浏览 | 用目标帧 Store 与原生观测调用 `present` | 无原画面时明确显示「仅状态」 |
| 交互定位、单步、停止 | 目标检查点可直接读回时，优先复用合格实例，否则创建隔离实例 | 最近合格祖先检查点加后续输入，再尝试合法起点 |
| 可执行片段、滚动档、隐藏前缀副本 | 使用该路径内可证明完整的目标或祖先检查点 | 只能使用实际包含的前缀。不可执行时保留浏览 |
| 接管和续播 | 首先复核当前停帧的身份、输入边界、运行状态、历史和用途 | 按上述策略重新准备。接管另需满足 `checkpointTakeover` 或完整重演条件 |
| 从开局证明、候选验证、`replay-required` | 从初始化逐帧重放并核验 | 无完整前缀时拒绝，不能以检查点替代 |

候选索引按路径、稳定 ID 和步号组织，复用现有父链查询。归档中的 Store 全量锚点只用于数据解码，不能当作物理检查点。预筛版本、合法范围、历史覆盖和项目能力。首版最多尝试一次目标和一次最近合格祖先，再回到合法起点，相同步去重。运行中检测到内容损坏、构建不符、源帧失效或取消时直接终止。项目拒绝重建、历史不足或读回不一致可受控回退，始终保留第一次失败证据。

### 5.2 先验证，再发布

1. 读取同一修订的帧、Store 历史、分域 KV、随机数、计时器、待处理效果、输入快照、模拟时间及原生观测。冻结旧停帧和当前代次。
2. 决定复用或重建。复用要求相同构建、档案及有效停帧，驱动声明 `checkpointInPlace` 且可回滚。取首绘证据、候选验证、拓扑变化或无法撤销的项目使用独立运行。
3. 暂停回调和外部副作用，安装候选 Store、KV 和时钟，执行项目 `restore.rebuild`，重建物理、滚动与输入归属。只读浏览仅调用 `present`。运行恢复期间产生的信号不得当成新玩法输入。
4. 读回 Store、KV、原生状态、输入与断言，核对步号、帧 ID 和运行身份。需要浏览器绘制时，再核对 `renderSerial` 和 `geometryEpoch`。发布前复核目标仍有效，成功后一次切换播放头和可操作状态。
5. 失败时回滚旧 Store、历史、KV、输入、运行和画面。回滚无法确认则销毁候选运行，清除不可用停帧，禁止接管。新建预览已替换旧实例时不能返回旧运行的成功回执。

在现有 `recovery/1` 之外通过会话 v2 返回尝试列表，每次含策略、起点、运行 ID、是否复用、实际核验区间、历史覆盖、读回、绘制、接管资格、失败原因和耗时。恢复后续播若发生偏离，保留偏离帧与首次不一致字段，再单独报告从头重跑结果。性能统计单列回退，不能把重跑成功算作直接恢复成功。

### 5.3 Godot 特有的恢复边界

| 场景 | 实施方式 | 通过条件 |
|---|---|---|
| Native / React Counter、SavePointer | 复用已验证的停帧原地替换 | 连续定位保持运行身份，取消可恢复前一帧 |
| 跳跃与移动平台 | 先隔离恢复，再逐项验证接地缓存、平台速度、接触法线和首个物理步 | 恢复步与下一步和独立重演一致后才开放复用 |
| 滚动容器 | 通过 [scroll.ts](../../../packages/engine/src/playtest/scroll.ts) 恢复偏移、绑定身份和切片，重置临时手势锁 | 同名控件重挂后旧绑定不能写回 |
| 2D 刚体和关节 | 普通构建仅恢复项目证明安全的姿态。活动接触使用匹配的 [GodotPhysics2D 补丁](../../../scripts/release/patch-playtest-physics-2d.mjs) | 接触和关节冲量、休眠及后续轨迹通过，缺少求解器能力时走输入重演 |
| 3D Jolt | 在匹配的 Full 实验构建校验空间、物体顺序、拓扑与约束，再使用 [Jolt 补丁](../../../scripts/release/patch-playtest-jolt.mjs) | 拓扑不符或缺少必要状态时拒绝直达，验证原路线仍可重演 |

将「能展示」「能直接恢复」「能经重演到达」「能接管」分别返回。普通构建无法复原的活动物理现场不承诺恒定耗时或任意帧直接恢复。没有足够数据时要指出缺少哪项能力、可运行的起点或所需构建。参考 [1game RuntimeRestorer](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/replay/runtime-restorer.ts)。

<a id="evidence"></a>

## 6. G6、G7　输入现场与画面一致性

### 6.1 保存输入归属

在 [input-lifecycle.ts](../../../packages/engine/src/playtest/input-lifecycle.ts) 的物理样本基础上设计 `inputEvidence.version = 2`。逻辑动作和已消费指针仍是原输入重演的依据。快照额外描述恢复后的实际持有关系，不再向玩法补发历史 down。

| 信息 | 采集与恢复规则 |
|---|---|
| 物理按压 | 保留来源、焦点代次、pressId、设备、控件、采样顺序、按下时间和时钟映射。多键绑定同一动作时，最后一个物理键释放才产生逻辑 up |
| 节点与视口 | 记录稳定场景、视口、按下节点、捕获节点和祖先路径。优先项目稳定 ID，路径回退需校验节点类型和绑定代次。禁止持久化实例指针或临时对象 ID |
| 坐标与手势 | 保存按下点、最近物理采样、视口与画布变换、路由路径、拖动阈值是否已跨过、取消与捕获状态。多视口统一校验一个指针只有一个当前归属 |
| 悬停与焦点 | 保存最近物理悬停、命中归属与焦点标识。恢复期间不派发点击、焦点变化、hover 或滚动回调。不记录输入框明文 |
| 接管 | 同一来源且按压身份连续时才保留。异源、失焦、ID 复用、原节点已卸载时产生一次可追踪的释放或取消。若无法判断归属，禁用该检查点的直接接管 |

扩展 [worker-playtest.ts](../../../packages/engine/src/browser/dedicated/worker-playtest.ts)、原生输入采样和归档校验。定义原生与 Web 可共同表达的最小输入集，缺少路由信息的旧档继续走现有策略，不能标注为完整手势恢复。恢复后首个新输入要记录实际消费关系，复核没有幽灵点击、粘键或重复分支帧。

对照 [1game 指针快照](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/protocol/src/engine/render-event-types.ts#L38-L88)及[多场景集成测试](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/engine-worker/test/integration.test.tsx#L1817)。

### 6.2 两档渲染检查

当前 [render comparison](../../../apps/playground/src/workbench/playtest-render-comparison.ts) 比较采样树与声明属性。基线的树深度为 4、节点上限为 200、契约属性探针最多 16 项。保留现有调试查询，新增与帧提交绑定的比较入口。

| 模式 | 触发 | 比较内容 |
|---|---|---|
| 自动 | 在支持的构建上，CLI 含输入的步进批次结束后检查最后一个新增帧，可显式关闭 | 稳定节点身份、父子顺序、类型、可见性、文本及已纳入名单的关键显示属性 |
| 显式 | 提议 `step --check-render` 或 SDK `checkRender: true` | 自动范围加 Node2D 局部变换、Control 布局矩形、场景与 Canvas 变换、Camera2D、视口矩阵及嵌套取景 |
| 首绘取证 | 宿主显式请求 `first-parked` | 两个独立运行在相同视口和目标帧上的首次绘制，附可选 PNG 与几何差异 |

实现入口为 [原生观测](../../../bridge/jsb_runtime_observation.cpp)、[Worker 探针](../../../packages/engine/src/browser/dedicated/worker-game-probe.ts)、[停帧探针](../../../packages/engine/src/browser/dedicated/worker-parked-probe.ts) 和 [Web CLI](../../../apps/playground/src/playtest-cli.ts)。

1. 为原运行捕获提交时投影，在隔离实例强制重建同一帧，并在恢复提交时封存对应投影。比对两份冻结数据。分别绑定构建、档案修订、帧、运行、视口和绘制序号，禁止异步读取后来一帧补样。
2. 树按稳定标识分块读取，所有页属于同一投影。显式几何模式优先比较发布时的局部系数，报告首个几何样本、路径和差值。自动模式不因浮点尾差阻塞普通输入。完整场景能力按节点类型和后端声明，3D 或未支持类型需报告范围。
3. 输出 `match / mismatch / unavailable / skipped`、比较范围、缺失字段、首条差异及总数。截断、缺页、视口变化、探针缺失不能给出全量匹配。无新增帧时跳过。只有状态和结构一致也不能证明像素或点击命中一致。
4. 输入已提交后才发现差异时，返回 `committedThrough` 和失败证据，禁止自动重发输入。若等待条件同时失败，两项结果均需返回。附件按归档及帧 ID 隔离，默认不进入反馈包。默认 2D release 继续关闭相关能力，2D-playtest 缺少通用探针时返回明确的不支持原因。

参考 [1game 渲染检查设计](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/docs/render-consistency-design.md)和[检查器](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages-public/cli-1gameplay/src/runtime/check-render.ts)。

<a id="tools"></a>

## 7. G9、G10　独立播放器与调试工具

### 7.1 同一页面完成回看与试玩

将 [bundle player](../../../apps/playground/src/playtest-bundle-player.ts)、[玩家回看](../../../apps/playground/src/playtest-player-review.ts) 与[只读回放](../../../apps/playground/src/workbench/playtest-replay.ts) 接到 §4 会话。保留现有 `bundle-replay`、`bundle-player` 默认行为，提议为可执行包新增 `--interactive`。分享者可以在同一入口开放自动播放、从当前帧试玩、反馈、分支导出。接收者无需打开工作台。

| 交付物 | 可用行为 | 明确限制 |
|---|---|---|
| 普通单文件 HTML | 离线查看 Store、输入、断言、附图和反馈 | 不携带引擎的文件只读 |
| 可执行交互包 | 同页定位、播放、暂停、只试玩、分支与导出 | 由打包清单、受信预览源、历史运行时和归档能力共同决定 |
| 初始帧包 | 无有效后续时默认打开试玩入口，可收起面板 | 关闭玩家入口时展示初始帧并提供说明 |
| 可执行片段 | 有合法起点时允许隔离试玩，录制须另存派生档 | 来源档只读，反馈定位和可见范围保持原样 |

**启动顺序。** 先核对运行资产、预览源、浏览器能力、可写存储和制品摘要，再加载匹配引擎。URL 可请求 `mode=autoplay`、`mode=userplay` 或 `userplay=0`。URL 只能收窄清单授权。显式禁用玩家入口优先于自动打开。缺失运行时时保持可读，并说明如何取得匹配构建。

**持久化与反馈。** 历史试玩用会话内 KV。除用户明确保存派生档外，不写玩家正常进度。录制关闭时禁用需要新帧证据的反馈按钮。开启录制后可在已确认帧上标记反馈、导出单条反馈或分支，沿用现有离线重试、幂等回执与发布版本隔离。交付前展示含源码、初始 KV、隐藏历史和诊断附件的范围。复用现有双源部署，不承诺所有浏览器均可在 `file://` 上离线执行完整引擎。

对照 [1game 播放器启动](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages-public/1gamerecord-player-html/src/player-main.ts)与[玩家模式开关](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages-public/1gamerecord-player-html/src/shell-config.ts)。

### 7.2 批量帧诊断

扩展 [playtest-archive.mjs](../../../scripts/playtest-archive.mjs) 的 `mixedFramePlan` 和 [store-plan.ts](../../../packages/engine/src/playtest/store-plan.ts)。保留已有 `query / diff / history / evidence / events / hit`，新增运行态多字段查询、渲染树、指定节点区域、日志和性能任务。下面是提议的 `frame plan` 输入，新增任务名尚不可用。

```json
[
  {"taskId":"saved","op":"query","at":{"timeline":"original","step":42},"field":"/count"},
  {"taskId":"live","op":"runtimeStore","at":{"timeline":"original","step":42},"fields":["/count","/player/hp"]},
  {"taskId":"tree","op":"render","at":{"timeline":"original","step":42}},
  {"taskId":"button","op":"hitNode","at":{"timeline":"original","step":42},"nodeId":"confirm","space":"viewport"},
  {"taskId":"cost","op":"perf","at":{"timeline":"original","step":42}}
]
```

- 整批沿用单次只读归档快照、期望修订、任务 ID 和现有最多 32 项的限制。先解析坐标、验证能力和字段，再按构建、时间线、帧 ID、视口、后端、核验目的分组。纯离线组不启动引擎。
- 同组只恢复一次，冻结运行态 Store 与渲染投影，再执行命中查询。多点命中不能注入点击或 hover。返回原始任务顺序、数据来源、修订、帧 ID 和运行 ID。区别字段缺失、值为 null、空白未命中与能力不可用。
- 日志和性能按采集契约显式启用，绑定原帧、类型和计量单位，限制字节并报告截断。区分录制时的数据与本次重演测量，禁止用重演耗时冒充历史性能。未采集时返回 `not_recorded`。
- 公开 SDK 支持同一计划结构。单项失败保留其他结果，汇总 `ok: false` 和失败项。旧 `--compat` 保留当前分支、正向比较与具名任务检查。旧原生、2D 或缺少探针的运行时返回 `unsupported`，离线结果仍有效。

参考 [1game 批量诊断](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages-public/cli-1gameplay/src/frame/frame-debug-runner.ts#L126-L164)。原生适配落在 [playtest-native-driver.ts](../../../scripts/playtest-native-driver.ts) 与 [playtest-native-run.mjs](../../../scripts/playtest-native-run.mjs)，与 Web 共用计划校验及结果格式。

<a id="delivery"></a>

## 8. 实施顺序与合并边界

每一行建议独立提交评审。编号表示依赖关系，不表示已创建 PR。A 完成后可以同时启动历史和会话两条工作，首版先在 Full/debug 的 Counter、SavePointer 上打通 B、C、D、E、F，再扩展复杂场景。首版仅用于新建完整档，有限窗口和副本迁移待批次 G 完成后再启用。表中列出各批次负责的验收子集，K 执行全部场景。

| 批次 | 依赖 | 主要改动与责任模块 | 合并前证据 |
|---|---|---|---|
| A　冻结对照样例 | 无 | 引擎测试、工作台脚本。固定 §2 样本、v7/v8/v9 旧档、分支和输入序列，记录当前结果 | T01、T02、T05 旧行为可复现，源档摘要固定 |
| B　v10 读取与数据校验 | A | `archive.ts`、新增 journal 编解码与 SQLite 适配。先读测试夹具，保留旧写端 | T01、T04 的读取部分。验证预制新旧档，拒绝损坏样本 |
| C　v10 写入 | B | `game.ts`、`store-history.ts`、`capture-*.ts`、`recording.ts`、归档 Worker 和原生驱动 | T01–T03，浏览器与 Node 重开后历史、ID 和 KV 一致 |
| D　统一会话 | A | 新协调器、工作台面板、view timeline、宿主适配和 SDK 导出 | T07、T08 的已停录场景。面板与宿主跨入口操作，旧接口无回归 |
| E　录制中定位 | D | 输入收束、写入确认、停止与定位队列、旧接口分流 | T05–T07，延迟和取消场景重复运行，检查停录次数和最终帧 |
| F　恢复计划与分支 | C、D | `recovery.ts`、`session.ts`、工作台、CLI、关闭录制的隔离接管 | T08–T10 的完整档场景，证据区分直达、重演、拒绝 |
| G　窗口与迁移 | C、F | 滚动裁剪、前缀保留、导出与派生、OPFS 和 Node 副本迁移 | T02–T04、T08–T10 的裁剪、迁移和分支场景，原档可读且未被改写 |
| H　物理与输入 | E、F | 输入归属、滚动、刚体、求解器能力及构建声明 | T11、T12，普通和实验构建分别出报告 |
| I　渲染与诊断 | D、F | 原生采样、Worker、冻结投影、帧计划和 CLI | T13、T14，结构与几何差异能独立定位 |
| J　独立交付 | E、F、G | 玩家页、交互包、能力检查、分支与反馈导出 | T15，两个来源与真实异机交接 |
| K　逐步启用 | G、H、I、J | 完整矩阵、性能对照、手册、示例、包消费测试 | T01–T16，保留开关回退记录与未支持范围 |

**第一批代码从哪里开始。** 在 [playtest-archive-storage.test.mjs](../../../packages/engine/test/playtest-archive-storage.test.mjs) 现有 100 笔样例上增加 §2 的五组参数和重开后首个玩法操作。再从 [playtest-reposition.test.mjs](../../../packages/engine/test/playtest-reposition.test.mjs) 复用恢复及回滚夹具。控制侧从 [replay-control](../../../apps/playground/scripts/browser-playtest-replay-control-test.mjs) 和 [live-capture](../../../apps/playground/scripts/browser-playtest-live-capture-test.mjs) 加入可控的输入与落盘延迟。旧版期望不改，新行为由版本和能力选择。

<a id="tests"></a>

## 9. 验收矩阵

### 9.1 功能与故障注入

每个测试保存原档身份、运行构建、输入序列、期望与实测结果。涉及运行的用例同时核对目标帧、首个后续帧和导出重开结果。脚本成功退出不能替代数据断言。

| 用例 | 覆盖 | 操作 | 通过条件 |
|---|---|---|---|
| T01 | G1 | 跑 §2 五组样本，另测 0 笔、净变化为 0 的两笔、嵌套批次、数组及删除 | 末值、逐笔原因及次序一致。129 笔恢复后首次玩法读取回退三笔为 126，大字段为 17 |
| T02 | G1、G4 | 做三次独立实验，每次在 0 毫秒连续提交三笔，再分别在 9、10、11 秒追加一笔。保留窗口 10 秒。另测无窗口字段旧档 | 9 秒允许。10、11 秒实际不够三笔时，在改变 Store、KV 前拒绝。覆盖字段完整不能绕过校验 |
| T03 | G1、G4 | 注入缺块、重复、异序、磁盘满、写入中断、提交后丢回执、跨进程并发追加 | 不产生半帧、重复历史和双分叉。重开能识别最后连续确认位置。相同基线至多一方写入成功 |
| T04 | G1、G4 | 迁移 v7/v8/v9 及缺帧 ID 的旧档，抽取、派生、提升子分支、删除旧路线，跨端重开 | 原档摘要不变。逻辑内容、稳定身份、归属、反馈、修订与缺口可追溯。损坏数据被拒绝 |
| T05 | G3 | 录制尾帧为 5，延迟第 6 帧落盘，连续三次后退，再试精确寻帧和拖动 | v2 只停录一次，从确认后的 6 到 3。无延迟的 5 到 2。v1 直接定位仍返回 busy |
| T06 | G3、G5 | 录制有待消费输入，预查时取消、停录后取消、目标过期和旧 captureId 分别执行 | 停录前无效请求保留录制。停录后明确保存结果。精确地址过期不跳别帧，滑条过期才可落新根 |
| T07 | G3、G5 | 60 步 Counter，阻塞第 8 步定位后点播放。再测改选、取消、切档、迟到回执和宿主暂停面板播放 | 只启动一次 9–60 步，计数只加一次。取消后不误播。所有入口观察到相同位置 |
| T08 | G2、G5 | 完整、裁剪、仅初始帧、同刻输入帧和可变步长，测试 0×、0.25×、1×、4×、5×、末帧播放 | 停止回各自可见起点，0× 无推进，变速不跳时间，逐步核验无漏帧，单帧不空转 |
| T09 | G2、G4 | 目标检查点命中、仅祖先可用、只有输入可用、无可执行前缀、强制完整核验各一组 | 直达无重演，祖先从下一步开始，回退保留失败原因。无完整前缀不得通过候选验证 |
| T10 | G4、G8 | 两个分支共享前缀，分别滚动并裁剪。测试 fork、replace 和 off，同步修改其他分支 | 独占后缀与首帧原子替换，共享路线不丢失。关闭录制时原档修订、原 KV 和分支数不变 |
| T11 | G2 | 跳跃、平台、刚体接触、活动关节、Jolt，分别使用普通和实验构建，注入回滚失败 | 每个声明可恢复的场景核对本帧、下一帧和后续轨迹。拒绝后安全重演或清空资格，不能复用失效实例 |
| T12 | G6 | SavePointer 第 3 步拖动中接管，另测跨来源、失焦、ID 复用、多场景、控件删除及多键同动作 | 原线 KV 为 3，分支 KV 为 4。只有真实持续按压可保留，释放或取消恰好一次，旧路线帧 ID 不变 |
| T13 | G7 | 保持 Store 相同，仅改变父旋转 0.5 弧度、缩放、顺序、视口矩阵、深层节点。更换运行并制造缺样 | 匹配到正确路径和字段。读到后续帧、缺页或能力不足不得报 match。失败后输入只提交一次 |
| T14 | G10 | 同帧联合归档值、运行态多字段、两个命中、节点区域、日志和性能，再测修订冲突和无探针环境 | 同组一次恢复、同一运行身份。纯离线零启动。失败保留成功项，未采集信息不得编造 |
| T15 | G8、G9 | 从反馈链接进入交互页，切换自动播放和玩家模式，关闭录制试玩，再复位、录制分支、导出异机重开 | 精确回到原帧，衍生来源可核对，禁用入口不能由 URL 打开。缺引擎仍可查看状态，原档不变 |
| T16 | 全部 | 长档、连续拖动、大字段、滚动跨 36,000 步、导出中写入及异常退出 | 符合 §9.2 的指标，记录性能和回退分布。完整录制在扩容前仍执行原上限 |

### 9.2 性能与可靠性

- **沿用现有浏览指标。** Native 与 React 各做 1,000 次随机热定位和 60 Hz、120 Hz 各 20 次拖动。热定位 P95 ≤ 50 ms，松手到绘制 P95 ≤ 100 ms。按[现有验收规则](../../playtest.zh-CN.md)检查输入频率及前后台有效性。只读浏览期间错帧、过期发布和额外 Worker 数均为 0。
- **独立测量可执行定位。** 对同一 2,400 步 Counter 和跳跃档，交替测第 12、1,200、2,200 步。分组记录首建、原地、目标新实例、祖先加重演和从头重跑。每组至少 20 次，报告 P50、P95、实际重演步数、回退率与失败数。预期直达的受控样本必须零错误、零意外回退。首次加载与热定位分别报告。
- **写入代价。** 对相同的可表示样本，比较 v7/v8 与 v10 的录制吞吐、队列峰值、确认延迟、导出大小、内存和首个新输入到发布的耗时。历史已缺失的旧档不得拿来证明新格式性能退化。对等样本建议同机交替跑三批，若至少两批确认延迟 P95 或峰值内存增加超过 15%，暂缓默认启用并定位原因。此项为新建议，评审后冻结。
- **证据分层。** 用同一设备、引擎、构建参数、浏览器版本和输入脚本。区分软件渲染与硬件结果。严格历史项目无静默缺口、无错误接管、无重复写入，任何一例失败均阻断对应能力上线。

### 9.3 复跑入口

以下为仓库现有命令。新用例先加入 [store-parity-plan.mjs](../../../scripts/test/store-parity-plan.mjs)，再同步[证据汇总](../../../scripts/test/store-parity-evidence.mjs)与[归档重验](../../../scripts/test/store-parity-records.mjs)。站点使用同一源码和对应构建报告，结果写入新目录。性能用例单独执行。环境变量含义及其余交付步骤见[试玩归档手册](../../playtest.zh-CN.md)与[构建记录](../store-replay-parity.zh-CN.md)。

```sh
# 从 GodotAI 根目录执行，使用仓库匹配的 Node、pnpm 和 GodotJS 运行器
set -eu
pnpm --filter '@godot-js/react-browser...' build
pnpm --filter @godot-js/engine test
pnpm test:playground

# 已构建 Full/debug、默认 2D、2D-playtest 站点后执行
# FULL、DEFAULT_2D、PLAYTEST_2D 为站点目录，HISTORICAL_CLIP 为历史运行时的反馈档
# AUTHOR_DEVICE 为设备台账编号，OUT 为本次未使用过的输出根目录
: "${OUT:?请设置新的输出根目录}" "${AUTHOR_DEVICE:?请设置设备台账编号}"
mkdir -p "$OUT/full" "$OUT/packed" "$OUT/2d" "$OUT/2d-playtest"
export STORE_PARITY_DEVICE_ID="$AUTHOR_DEVICE"
pnpm test:store-parity full --site "$FULL" --out "$OUT/full/release"
pnpm test:store-parity packed --site "$FULL" --full-results "$OUT/full/release" --out "$OUT/packed/release"
pnpm test:store-parity 2d --site "$DEFAULT_2D" --out "$OUT/2d/release"
pnpm test:store-parity 2d-playtest --site "$PLAYTEST_2D" --out "$OUT/2d-playtest/release"
for lane in full 2d-playtest
do
  site="$FULL"
  if [ "$lane" = 2d-playtest ]
  then
    site="$PLAYTEST_2D"
  fi
  pnpm test:store-parity "$lane" --site "$site" --suite physics --out "$OUT/$lane/physics"
  pnpm test:store-parity "$lane" --site "$site" --suite extended --historical-archive "$HISTORICAL_CLIP" --out "$OUT/$lane/extended"
  pnpm test:store-parity "$lane" --site "$site" --suite performance --out "$OUT/$lane/performance"
done
```

异机验收使用同一批封存站点与 release 结果。在另一台设备上重新设置目录变量，以该设备的台账编号作为 `PLAYER_DEVICE`。两组 `player` 结果带回录制机后，执行最后一行汇总。

```sh
# 播放机
pnpm test:store-parity player --site "$FULL" --device "$PLAYER_DEVICE" --full-results "$OUT/full/release" --out "$OUT/full/player"
pnpm test:store-parity player --site "$PLAYTEST_2D" --device "$PLAYER_DEVICE" --full-results "$OUT/2d-playtest/release" --out "$OUT/2d-playtest/player"
# 录制机
pnpm test:store-parity aggregate --results "$OUT" --out "$OUT/summary"
```

默认 2D 验收应拒绝未授权的试玩能力，Full 和 2D-playtest 分别按能力清单核验。Web、原生 CLI、实验性 2D 求解器和 Jolt 的证据分别保留。

<a id="rollout"></a>

## 10. 启用、回滚与完成定义

| 顺序 | 启用条件 | 回滚措施 |
|---|---|---|
| 1. 先部署读端 | 旧档重开和损坏样本通过，SDK、浏览器 Worker、原生 CLI 均能识别新格式 | 关闭新建 v10，已生成的 v10 继续保留匹配读端 |
| 2. 显式试用写端与会话 | 通过 完整档对应的 T01–T10 后，用测试模板试用 v10 与 v2。滚动和迁移另需批次 G 对应测试。旧项目沿用原版本 | 新会话切回 v1，新录制按既有契约创建。进行中录制先确认写入，禁止中途换协议 |
| 3. 按场景开放快跳 | 对应模板通过 T11、T12 和定位基准，普通与求解器构建分开登记 | 复用 `playtestCheckpointSeek=false` 关闭自动快跳并移除 URL 强制开启，保留显式恢复和合法重演 |
| 4. 开放诊断与独立播放器 | 对应能力通过 T13–T16、包消费与异机交接 | 独立关闭自动检查、交互入口或单个后端能力。保留状态查询、原始证据与只读回放 |
| 5. 新项目默认启用 | 完成全矩阵、性能评审、手册与迁移示例。保留历史构建和匹配读端 | 回退默认模板和运行策略，严禁降版重写用户原档 |

**完成定义。** 每一项 G1–G10 都应链接到实现提交、对应 T 用例、原档和派生档摘要、实际构建身份及失败样本。汇总分别列出「已对齐」「仅特定构建支持」「可回退」「仍缺失」。需要实验引擎、只能查看或只能重演的场景必须保留限制说明。新增协议在旧版、混合版本、取消、断电重开和错误恢复路径验收完成之前保持显式启用。

**本方案的验证边界。** 基线检查已运行 GodotAI 引擎 459 项、工作台 572 项，以及 1game Store 与历史 338 项、Record 465 项、Worker 131 项、渲染检查 118 项。§2 的容量样本已单独复验。上述结果只描述当前版本。本文没有实现新协议，也没有重新构建 Godot Web 引擎或执行新方案的完整浏览器和异机验收。
