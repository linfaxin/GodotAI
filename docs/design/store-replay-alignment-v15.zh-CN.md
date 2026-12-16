# GodotAI Store 回放对齐 1game · 第十五版实施方案

**建议本期三项全部开工，分批合入。** A 保证恢复一致，B 保证脚本接管后输入只生效一次。两项作为首批交付。C 为单步超过 128 笔提交的项目提供实验能力，默认关闭，可并行开发。普通项目不依赖 C。真实 Web 和原生端验收通过前，不能宣告已对齐或全量上线。

本版汇总前几轮评审结论，可独立实施。两仓已核对主线 [GodotAI 98ca2daa](https://github.com/linfaxin/GodotAI/tree/98ca2daab5f7cfb0d42ddfca0be356246047ff55) 和 [1game-engine 107aa7e8](https://github.com/1GameEngine/1game-engine/tree/107aa7e81ec67e8b295d574fc54aa23022aca2ed)。新增字段和行为均为提案。现有行为见[试玩归档手册](../playtest.zh-CN.md)。

## 1. 对齐目标与本轮修订

**核心验收**　在保留 10 秒历史的项目中，按下指针时在同一步把 `v` 从 0 依次写到 129。抬起时先读游标前三笔，再写入得分并累计抬起次数。分别连续运行、从按下帧恢复后接续同一个抬起。两端都应得到 **126 分，抬起只处理一次**。GodotAI 同步核对 KV 得分和分支首写。首批用普通档重做。按下帧总计 64 笔有效提交，含原生写回，不另写按压标记，整帧控制在 32 KiB 内。抬起另起一帧，预期 61 分。129 笔由 C 联测。

| 对照路径 | 抬起前历史长度 | 历史初值 | 回退三笔 |
|---|---:|---:|---:|
| 1game 零时长点击 | 130 | 0 | 126 |
| 1game 从按下帧 `fromFrame` 继续 | 129 | 1 | 126 |
| GodotAI 从开局重演、新实例直达、原地恢复 | 130 | 0 | 126 |

[1game 按日志恢复](https://github.com/1GameEngine/1game-engine/blob/107aa7e8/packages/1gamerecord/src/archive/shared/journal-restore.ts#L161)可能重设初值。两端各读自己的档，跨引擎比玩法结果。GodotAI 内部要求更严格。同一构建、分支、目标帧及保留配置下，获准严格接管的三条路径必须给出相同的历史初值、可见提交顺序与内容、游标、当前 Store、KV、模拟时间和持有输入。相同下一条命令得到相同结果。墙钟、裁剪代次和可选操作编码不参与判定。

**六个子会话的独立评审结果**

| 方向 | 复现的问题或证据 | 相对第十四版的决策 |
|---|---|---|
| 宿主与恢复 | 旧驱动可在拒绝前把 KV 从 0 写到 12。目标历史不足又可能误触回滚，关闭原本可用的运行 | 首次写 KV 前查能力。发送检查点前复用同一判定，未安装时保留原停帧 |
| 历史窗口 | 1,224 个目标中，直达与重演均允许 216 个，均拒绝 1,008 个 | 只留一个可选计数。按实际窗口判断，去掉重复开关和静态时长推断 |
| 片段与滚动 | 从步 2 开始的独立片段可退三笔，却缺少更早的可见历史 | 取消导出新增的整窗要求。保留原导出条件，写入时另验 |
| 脚本输入 | 没有 `applyInput` 时抬起可被吞掉。两步在途时停录可过早成功 | 入队前检查有效事件能否消费。批次未结算时拒绝停录 |
| 容量与传输 | 小于字节上限的合包仍会超节点或深度。约 107 KiB 的三帧可展开出 9.55 MB 查询结果 | 复用命令校验、分片、查询预算与分页。仅高密度模式新增查询限制 |
| 1game 玩法 | 258 次成对的同值写入只产生 129 笔。追加等值对象替换后，1game 得 127 分，GodotAI 得 126 分 | 按各自 Store 实际提交计数，记录等值替换差异，不改判等 |

**范围约束**　沿用现有 Store、历史、命令、输入队列、SQLite 表、分片和事务。不引入新服务、独立日志、全档预扫、去重缓存或第二套恢复流程。

## 2. A · 严格接管前如何判定历史可信

### 2.1 分清回看、严格写入和片段导出

| 场景 | 规则 |
|---|---|
| 普通回看、候选构建和修复对比 | 保持现有帧末校验。即使归档声明 `full`，旧驱动仍可按原能力回看。`storeVerification.scope='frame-end'`、`verifiedThrough` 和 `replay-required` 含义不变 |
| 缺省或 `diagnostic` 项目 | 沿用原接管条件，界面注明仅核对帧末。`dense` 仅改变容量。B 的显式输入能力独立协商 |
| 声明 `historyRequirement` 为 `commits`、`durationMs` 或 `full` 的项目 | 新宿主在录制、准备严格接管和继续写入前要求逐笔能力。普通回看停帧不能直接升级，先按严格条件重新定位。旧宿主未请求时维持原协议 |
| 导出和派生 | `extractClip` 在 `first > 0 && !replayPrefix` 时仅检查[现有项目最低条件](../../packages/engine/test/playtest-archive-history.test.mjs)。首帧为 0 时核对开局。独立片段可只读回看，派生副本首次接管仍须通过 A。允许明确选择 `replayPrefix`，不自动补隐藏前缀，不扩大分享范围 |

**先协商，再初始化。** [Web 基线](../../apps/playground/src/playtest-preview-context.ts)和[原生驱动](../../scripts/playtest-native-driver.ts)复用首个 `describe`，在 `seed-storage` 前核对实际契约、逐笔支持、保留时长及按需请求的脚本能力。仅有 `takeoverValidation` 不够。归档声明的时长冲突则拒绝严格操作，旧档未知用驱动实值。通过后按需注入 KV 并回读。由宿主显式传入操作意图。仅凭归档声明或 `capture` 参数不能开启严格校验。

[Web CLI](../../apps/playground/src/playtest-cli.ts)、[回放包](../../apps/playground/src/playtest-bundle-player.ts)、[面板](../../apps/playground/src/workbench/playtest-panel.ts)和原生运行器共用此顺序。[Session](../../packages/engine/src/playtest/session.ts) 在严格 `record / prepare / restore-checkpoint` 中显式携带 `compareCommits:true` 并要求回显。驱动实际执行前也核对。未确认则不授予严格接管权。

**真实起点。** [控制器](../../packages/engine/src/playtest/game.ts)在严格录制或从头重演前，核对当前 Store、历史初值及唯一 `init` 条目与本次开局一致，游标、步号、模拟时间均为零，`getContinuousStart() === -1`。直装时核对项目真实初值、归档头与历史包，即使首条已自然裁掉。

### 2.2 只用一套窗口判断

1. **按归属取前态。** [归档](../../packages/engine/src/playtest/archive.ts)按分支、稳定帧 ID 和源修订读页。`frameStoreHistory / historyPage`、逐笔重演和再裁剪共用 `ownedFrames`，每页最多回看一帧，跨切点取父线，止于 `replayStartFor`。第 1 步用归档初值。隐藏前态只供校验。
2. **分清零笔与缺口。** `[]` 需前态可证且 Store 不变，允许只变 KV。旧档缺明细、前态不可知的空根或与前态矛盾的空明细计缺口。仅规范化校验或导出副本，保留原始 `replayFrames` 和摘要。可验证的操作由 `checkedStoreCommits` 核对，冲突按损坏处理。新录制拒绝矛盾明细，C 还要求明细存在。
3. **检查实际可见窗口。** 扩展 `checkpointHistorySatisfies` 的严格检查，复用 `checkpointStoreHistoryReceipt` 和[现有裁剪算法](../../packages/engine/src/playtest/store-history.ts)。固定步按整数步算截止点，可变步用模拟时间。窗口必须连续，且从真实开局、截止时刻及之前最后一笔真实提交，或自然保留的最近 8192 条真实记录开始。组包时临时标记缺口合成的基线，仍可见时拒绝。8 MiB 截断不等于自然裁剪。不能只看 `partial` 或 `gaps`。
4. **再查项目需要。** `commits:N` 要求 N 次可退及基线，`durationMs:M` 要求时间基线和连续后缀。尚短但完整到开局时可通过。`full` 必须连续到真实开局。直接检查实际条目，不静态比较两段时长。例如保留 0 ms，10 ms 最后提交，空走到 16.25 ms，仅剩该基线时可满足 1 ms，不能回退一笔。

### 2.3 原地恢复与续播

**严格重演的传输随 A 落地。** 发送明细时，对完整 `source` 命令复用 [`isProjectData`](../../packages/engine/src/browser/protocol.ts)。不合格的多帧包在发送前拆为单帧，逐包核对步号。单帧仍超深度或节点数，已协商 v9 时走 Session 的 `sendLarge` 和[现有分片](../../packages/engine/src/playtest/capture-frame-parts.ts)，必要时小帧也分两片。无法承载就明确拒绝，已发包不盲重试。

- **发送前**　Session 在发历史分片或 `restore-checkpoint` 前先执行第 2.2 节的窗口判定。证据不足返回 `checkpoint-history-insufficient`，保留原位置和重演源。`seekArchive` 不得因此关闭预览或回滚尚未开始的安装。驱动仍独立复核。仅在确认检查点未生效或已成功回滚，且存在可信起点时，才可换起点重演。无前缀可用时保留回看。已知差异、源变更、结果未知均禁止自动重跑。
- **安装后**　由驱动核对实际窗口、游标、Store、KV、时钟、随机数、定时器、持有顺序、待消费效果与原生观测。Web 等待当前实例绘制完成，原生端等待实际结算回执。只回传核对结果。直装跳过的输入不计已重演。原地恢复在 `commit-checkpoint` 前复核目标和回显，提交确认后一起切换位置、校验方式、计数与源。暂存后失败才回滚，成功回滚保留旧 `positionId` 和旧源，更新绘制信息。提交或回滚未知则关闭该实例，重开核对。
- **续播时**　`attachSource` 只在本次已确认逐笔校验时发送明细。`finish` 后取 `#lastCommits`，在 `publishFrame` 推进验证水位前先比帧末，再比笔数、顺序、原因、模拟时间和状态。中间状态相对帧末解码，用 `playtestJSON` 比较。差异立即报告首个失败步及笔序，即使末值相同也禁止接管。
- **只留一个计数**　`covered?:number` 表示当前可见历史末尾连续核对的条数。未协商时未定义，严格开局置 1，可信直装置实际长度。任一侧缺明细置 0，仍查帧末。匹配则加本步笔数并封顶到当前历史长度，零笔也随裁剪收缩。严格接管须已协商、覆盖整个实际窗口、通过 `hasRequiredHistory` 和现有现场检查。缺口退出窗口后可恢复资格。整段逐笔核对只做内部测试，遇首个缺口报告证据不足。

## 3. B · 脚本接管后输入只消费一次

### 3.1 明确谁能继续写入

- 面板绑定已确认的实例、归档、分支、帧 ID、步号和源尾。`verify-parked-fork / takeover` 校验步号、`positionId` 及 A 的结果。[外部 API](../../apps/playground/src/playground-api.ts)在停帧回执、`fork_playtest_from_current_frame` 透传序号，缺省按初始 0。同一步重定位成功也使旧序号失效，严格重定位后须凭新回执重新发起建支，禁止替旧请求补最新序号。
- [CLI](../../scripts/playtest-archive.mjs) 的 `step / branch` 支持 `--input-handoff script`，覆盖 `step --dry-run`。仅限非零停帧、`manual:true`、已确认 `inputHandoff:'script'`。在本次运行内复用接管 `request`，作为 `takeoverRequest` 传给 `capture-step / end-recording`。步进另带上次确认的 `fromStep`，`until` 提早结束用实际回执。退出清除绑定。旧请求、错步和并发冲突在入队前拒绝。[Worker](../../packages/engine/src/browser/dedicated/worker-playtest.ts)仍以 `captureId` 关联输出。

### 3.2 延续手势并安全停录

1. 仅显式脚本续按时跳过 `releasePointers(true)` 和 `prepareInput` 的交接补释放。保留动作顺序、设备、指针 ID、坐标、输入时间及 `transfer`。现场输入或任一指针事件未消费时拒绝交接。开局录制、原脚本、继续原输入和[物理接管](../../packages/engine/src/playtest/input-lifecycle.ts)保持原行为。
2. 先验整批输入和预算，再用 `held` 副本按顺序去重。允许松开再按、续接移动、抬起或取消。同 ID 活动时须先取消才可重按。若 `inputOnly` 含有效动作边沿或指针事件且玩法没有 `applyInput`，在去重后、修改持有状态或调用 `queuePointers` 前拒绝，可改用正常 tick。保留去重后无事件、只变 KV 和时钟的合法输入。非法批次不触发建支。
3. 显式续按的 `captureStep` 在途时，普通停录和定位停录均返回 `capture-input-pending`。等实际步进回执后再停。首个有效步只发一次 `started-branch`。复用 `prepareFork`、`continuationExpectation`、[首帧事务](../../packages/engine/src/playtest/archive-worker.ts)、[录制账本](../../packages/engine/src/playtest/capture-ledger.ts)及 `appendAtHead`，保留修订检查。自动建支或替换在首写提交前保留原尾，替换被占用时拒绝。立即建支已提交但接管失败则 `ready:false`。试跑可写临时副本，原档不变。超时先查接收、提交和发布水位，重开核实，禁止重发输入。

## 4. C · 实验 v9 高密度历史

在现有枚举中只增加一个取值 `storeHistoryMode:'dense'`，要求 `archiveProtocol:9`。旧端打开即拒绝，普通档 64 笔、`detailed` 128 笔不变。容量与 A 的验证强度独立。第 1 节另声明 `historyRequirement:{commits:3}` 并完成协商。

| 边界 | 最小实现与失败行为 |
|---|---|
| 录制 | 更新 `PlaytestContract / PlaytestHistoryReceipt`、契约校验、`bindController / trackCommit`。每步最多 256 笔有效提交。沿用编码 1 MiB、检查点 8 MiB 的独立上限。`validStoreCommits` 在已有解码循环内累计替换为完整状态后的 UTF-8 JSON，含元数据、操作、分隔符和数组，每步最多 8 MiB |
| 写档与读档 | 仅 `record / branch` 最终帧强制明细，零笔写 `[]`。只做一次整帧校验。失败在删除明细重试前调用 `interruptCapture('frame-capacity', true)`，保留已提交前缀。`validatedFrameJSON` 覆盖追加与分支首写，`readOwnFrames` 拒缺失，`auditFrames` 拒可证矛盾。执行、导出或建支遇损坏停止 |
| 批量历史查询 | 仅 `dense` 的 `storePlan` 历史结果共享既有 `MAX_PLAYTEST_EXCERPT_BYTES` 8 MiB 上限。按任务顺序计入明细 UTF-8 JSON 和分隔符，每次至多暂存一帧。预算不足的项保留 `taskId`、返回 `read_failed` 并提示 `storeCommitPage`。保留已成功结果，普通查询继续。此预算只约束历史部分 |

## 5. 开工顺序与验收清单

**可以同时写三组失败用例。** 建议三个提交，测试随功能提交。A 先确定 `game.ts / archive.ts` 的共享判定和回显，B 并行做输入验证，C 并行做读端和容量测试。先合 A，再合 B。C 先交付读端，通过三项联测后按项目开放写入。

| 批次 | 主要回归入口 | 合入条件 |
|---|---|---|
| A · 首批 | [窗口](../../packages/engine/test/playtest-history-window.test.mjs)、[归档](../../packages/engine/test/playtest-archive-history.test.mjs)、[原地恢复](../../packages/engine/test/playtest-reposition.test.mjs) | 三路获准严格接管时窗口及下一步相同。旧驱动回看正常，能力不足时在注入 KV 前拒绝严格请求。安装前拒绝或已确认回滚时保留旧位置 |
| B · 首批 | [步进](../../packages/engine/test/playtest-capture-step.test.mjs)、[面板](../../apps/playground/scripts/browser-playtest-current-fork-test.mjs)、[Web](../../scripts/playtest-run.mjs)及[原生运行器](../../scripts/playtest-native-run.mjs) | 参数、能力及实际回执贯通。旧请求零写入，抬起只消费一次。普通脚本、物理接管和试跑通过 |
| C · 实验 | [容量](../../packages/engine/test/playtest-capture-ack.test.mjs)、[归档存取](../../packages/engine/test/playtest-archive-storage.test.mjs)、[浏览器冷重开](../../scripts/test/playtest-opfs-store-plan.mjs) | 旧端拒绝新模式。新端 129 和 256 笔重开成功。超限保留前缀，非法分支首写不改原尾 |

**必须覆盖的反例**

1. **初值与逐笔偏差**　历史初值 99、开局值 0 时拒绝。第 2 步 `[2,3]` 改为 `[99,3]` 时停在第 1 笔。普通档 64 笔仅改第 35 笔、末值不变时也须拒绝。覆盖检查点续播、原地定位、回滚后续播。不得跳过偏差继续报成功。
2. **窗口与片段**　10 ms 一步、保留 40 ms、要求可退两笔。每步写入步号，第 2 步有缺口，第 7 步接管。第 3 步写入时基线更新，下一步读基线加 100 得 103。跳过该笔时两路均拒绝。带隐藏前缀的矛盾 `[]` 再裁剪后仍是缺口。另取保留 10 秒、要求可退三笔的项目。独立片段从步 2 开始，首帧内有 `[2,3,4,5]` 四笔，可导出并回看。由于缺少原窗口前段，派生后不能在该帧严格接管。少一笔或 `full` 缺开局仍按原条件拒绝导出。
3. **容量与位置**　60 Hz、400 步、每步一笔且带 24,000 字节不变字段。保留 10 秒时不能用字节截短的 346 条直装，从头重演得 401。旧档实际保留 100 ms 得 7。合成首条加 8191 笔仍不足。另从步 2 定位到步 5，历史不全时保留步 2、源尾 8 和原建支资格。
4. **输入竞态**　位置 1 经定位 2 回滚仍有效，定位 3 成功后只有 3 有效。同在步 5 接管两次，首次未写即停。迟到的旧步进和停录不得影响新录制。另在步 1 发两步，提前停录被拒，结算后停在 3，抬起一次。无 `applyInput` 的有效仅输入帧拒绝后用 tick 成功。
5. **高密度**　129、256 笔单改第 75 笔而末值相同，严格重演均拒绝。第 2 步 257 笔或展开超额，重开只留第 1 步。覆盖无提交、仅 KV、合包超节点、单帧超深度、分片超时及 3 × 129 笔历史分页。

**发布前**　在真实 Godot Web、[CLI 分支互操作](../../apps/playground/scripts/browser-playtest-cli-branch-test.mjs)和原生重开中执行对应容量的核心用例。父线步 5 接管，子线步 6 在途时连续后退三次，只停录一次，最终停在 3。续播暂停在 4，建支首写 5。核对各线尾部、稳定帧 ID、输入、Store 和 KV。补测断线、迟到回执、兼容写队列、候选构建和物理写回。回退时关闭实验写入和脚本续按，保留新档读端。严格证据不足时只允许回看。

## 6. 证据边界与暂缓项

- **主线回归**　1,038 项通过，包括 GodotAI 引擎 349、工作台 42、1game 回放 644、Breakout 3。另跑 11 项独立 1game 玩法测试，含 3 项 64 笔对照，核对了真实记录。现有浏览器 OPFS 冷重开、切线和旧修订拒绝通过。
- **隔离原型**　TypeScript 编译及 351 项回归通过，含重复的引擎用例，不加到主线总数。固定和可变步长、不同保留时长、缺口及三类需求共 72 组，1,224 个目标授权判断一致。普通 64 笔在 v7、v9 均得 61 分，均能识别第 35 笔偏差。129、256 笔共 12 条正常路径通过，8 条偏差路径均被拦截。输入与旧驱动验证使用模拟宿主，传输使用真实序列化和重组、模拟回执。
- **真实浏览器，测试归档**　Chromium 154 重启后用原型 Worker 读 OPFS SQLite。三项历史查询前两项各得 129 笔，第三项单独超限，后续普通查询仍得 258。分页 4 次按序取全 387 笔。检查点仅容纳 339 条，明确报告字节截断。此实验未覆盖真实 Godot 玩法运行及原生端到端。
- **暂缓**　滚动裁剪和分享范围仍按现行规则。同刻输入会让最近 1 秒与最近 60 帧覆盖不同范围，先保留按秒导出。保留 1game 短历史、[等值对象替换](https://github.com/1GameEngine/1game-engine/blob/107aa7e8/packages/game-store/src/create-game-store.ts#L294)与[同 ID 再按](https://github.com/1GameEngine/1game-engine/blob/107aa7e8/packages/solid-runtime/src/event/scene-event-manager.ts#L1269)的差异。1game 能恢复 257 笔，GodotAI 的 256 笔是实验上限。依赖这些行为的迁移项目须单独做玩法对照，不计入本次可开工范围。
