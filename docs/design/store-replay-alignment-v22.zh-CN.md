# GodotAI Store 回放对齐 1game · 第二十二版实施方案

**实施状态**　T1～T10 已接入 GodotAI 源码。Native 和 Web 均已运行实际玩法。旧版契约继续按原规则读写，严格滚动录制和隔离续玩仍需满足各自的准入条件。尚未发布。具体结果和复现命令见第 8 节。[使用手册](../playtest.zh-CN.md)记录当前接口。

**首批验收看两条线。** 玩家回到过去续玩。原线得 1 分，子线得 127 分。保存、关闭、重开后，交替切线两轮仍应看到 `1 → 127 → 1 → 127`。分数、KV、松开次数、帧归属都要一致。整个过程模拟时间可以一直为 0。

本方案接续[第十五版](store-replay-alignment-v15.zh-CN.md)，本轮核对的基线为 [GodotAI e180a6d9](https://github.com/linfaxin/GodotAI/tree/e180a6d91809bbbcb95d06db9dd8c0360ec5d4ce) 和 [1game-engine 23081b3f](https://github.com/1GameEngine/1game-engine/tree/23081b3f530026ae73bc39b13c1f91ca1fd5502f)。现有操作见[试玩手册](../playtest.zh-CN.md)。第 1–5 节为实施要求，第 6 节记录复审修订和回归条件。

## 1. 实施范围与修订

| 工作 | 首期交付 | 实施约束 | 验收 |
|---|---|---|---|
| 步内历史 | 同步回调可读已完成提交 | 保留失败当步停止，补验缺口过期后仍不可接管 | T1 |
| 等值替换 | 按批次记账，保持作用域写回正确 | 区分浅拷贝列表和替换列表成员 | T2 |
| 契约与容量 | v2 复用 SQLite v9 dense 和现有分片 | 验证发送前改值与途中改值，复用同一读帧路径 | T3 |
| 严格滚动 | **固定步固定窗口，原线和一级非滚动子线** | 用超过 36,000 帧的档验证隐藏起点和分支重开 | T4 |
| 窗口与定位 | 逐帧、拖动、反馈、导出 | 同步号、同分数的两条线也须按帧 ID 分开 | T5 |
| 任意可见帧恢复 | 直装、原地替换、可信起点重演 | 目标在上限内时，超长档只准备到目标 | T6 |
| 只试玩 | **核准的 SavePointer 和 Counter** | 复用站点资源清单，保留普通项目主动回看 | T7 |
| 独立播放器续玩 | **核准的完整档工作副本** | 限制新增执行入口及自动恢复，取消不留空支 | T8 |
| 渲染检查 | **Web 手动定长步进的 2D 首绘** | 同时排除提前和迟到的回执，分片只重组一次 | T9 |
| 触摸接续 | 脚本 ID、重按、接管 | 沿用命令分流，补测暂停触摸和错误输入后的恢复 | T10 |

**改动上限。** 项目显式选 v2，沿用一个 Store、Session、归档 Worker、Native 桥和现有 SQLite 格式。旧档不改写，v1 保留原有语义。无新增表、恢复索引、后台任务、持久播放头、对象或触点映射服务。首期不做跨构建严格迁移、多级滚动分支、任意项目存档隔离或 3D 一致性。

## 2. 用同一局游戏验收

扩展[已有夹具](../../apps/playground/scripts/fixtures/playtest-store-handoff.ts)。初值 `v=0`、`obj={x:1}`。按下时独立写入 `v=1…N`，等值组再赋新对象 `{x:1}`。松开时先读 `getFrameInfoAt(getCurrentFrameIndex()-3)` 的 v，再写得分、KV 和累计松开次数。缺失须显式报告，夹具用 −1 标记。两端各读自己的归档。

1. **原线。** 第 1 帧按下写 129 笔并做等值替换。第 2 帧松开得 127 分。第 3 帧同帧按下写 4 笔普通值并松开。终值为 1 分、松开 2 次。夹具按路径检查次数，不能沿用全局最多一次的断言。
2. **回到第 1 帧建支。** 关闭重开，分别用检查点直装和 `--replay-prefix` 从头重演，两路都用 `--input-handoff script` 沿用原触点并只松开一次。子线第 2 帧得 127 分、松开 1 次，原线的后续、帧 ID 和摘要不变。普通手动接管缺少原物理按压依据时取消旧手势，需重新按松。
3. **切线与导出。** 按首页顺序检查两个线尾。原线和子线第 2 帧的分数都是 127，ID 必须不同。在原线第 2 帧导出，首次导入仍命中该帧。重开本机副本依照活动线定位。两条线都要能重新验证。

| 补充场景 | 1game 对照 | GodotAI v2 验收 |
|---|---|---|
| 同批 0、1、3、4 笔 | 缺失、缺失、0、1。冷开 3 笔可能缺失 | 真实初值仍在时为缺失、缺失、0、1 |
| 129 笔普通、等值替换 | 126、127 | 同左。旧 v1 dense 等值组仍为 126 |
| 257、1,024、1,025 笔小状态 | 254、1,021、1,022 | 同左。v1 dense 拒绝 257 笔 |
| 129 笔后等 999 ms，再写 1 笔并冷开 | 127 | 127 |
| 同上间隔 1,000 ms，再写 0、1、3、4 笔并冷开 | 126、缺失、缺失、130。同批再写 1 笔就松开仍为 127 | 126、127、129、130，保持本端直跑可读的历史 |
| 小状态按松分帧，8,192、8,193 笔 | 8,189、8,190 | 字节充足且要求回退三笔时前者得 8,189，后者停在超限帧之前。要求 `full` 且丢失初值时拒绝直装 |

**保留的差异。** [1game 从最近完整快照恢复](https://github.com/1GameEngine/1game-engine/blob/23081b3f/packages/1gamerecord/src/archive/shared/journal-restore.ts#L161-L187)，冷开可能少读历史。GodotAI 以本端自然保留范围为准。另据 [1game 续玩逻辑](https://github.com/1GameEngine/1game-engine/blob/23081b3f/packages/1gamerecord/src/player/replay/writable-replay-session.ts#L743-L774)，中途续玩后立即暂停，可能留下空支或截短原线。GodotAI 新增续玩入口沿用首写建支，取消不改原线，不增加模式开关。两端不要求绝对下标、墙钟、诊断日志或跨进程对象身份相同。

## 3. Store 与协议

### T1　步内读取与失败处理

[玩法步进](../../packages/engine/src/playtest/game.ts)及[纯输入回调](../../packages/engine/src/playtest/game.ts)内，已有 `storeHistory` 引用可读已结算前缀及本步完成的提交。长度、游标、范围和单笔查询保持一致。复用 `finish` 时钟，固定步按整数，可变步按 `pending.deltaMs`。纯输入和仅 KV 不推进时钟。

- 同轮编辑读共享草稿，`store.read()` 和 `getCurrentStateDetail()` 读上一轮完成值。历史头为 10，外层写 20，延后两轮写 40、50，后两轮分别读到 20、40。外层成功后历史头变 50，游标加一。
- 第一笔有效写入才截断未来。受控步内禁止 seek、恢复和合并。宿主、reader、渲染、投影、写回和 observe 只读已结算历史。成功后按序合并并发布一次，退出时恢复读法。避免逐笔复制窗口。
- 普通 recipe、写回暂存或 `writeAfterSolve` 抛错使整步失效。[结算](../../packages/engine/src/playtest/game.ts)中 `writeback.check` 抛错只使该回执为 `failed`，与 `superseded` 一样不中止整步。
- 兼容队列异常已捕获，且尚无有效编辑时可继续。残留编辑或跨轮改回再失败时，录制报 `store-history-gap`，保留上次确认前缀。严格重演在缺口当步停止，即使缺口随后过期也不恢复接管资格。正常零笔写 `[]`。

### T2　等值替换与作用域写回

[兼容队列](../../packages/engine/src/playtest/game.ts)按 [1game 轮次](https://github.com/1GameEngine/1game-engine/blob/23081b3f/packages/game-store/src/create-game-store.ts#L294-L355)共用每轮一份草稿。根、scope、路径编辑逐个检查同步返回，嵌套进入下一轮。任一轮有效且整队成功，只用外层原因记一笔。普通编辑禁止重入，原生写回不入队。含外层最多 1,024 次调用。

- 赋自身、换回原引用、同轮 0→1→0、换位后换回为 0 笔。等值新对象或数组、等值对象换位、跨轮改回为 1 笔。独立两次提交改回为 2 笔。全量 commit 沿用原约定。
- **换列表时保留未改动的成员。** [合并快照](../../packages/engine/src/playtest/store.ts)遇到本轮已有代理，先用[已有函数](../../packages/engine/src/playtest/store.ts)取对应节点，再判断冻结来源。同路径未变成员保留采样资格。真正替换成员时旧 `expectedTarget` 返回 `superseded`。移位、改值、浅拷贝后改回按 GodotAI 冻结快照处理。
- [scopePaths](../../packages/engine/src/playtest/store.ts) 只缓存冻结快照。选择项变化时按当前草稿重算，选择器执行期间禁止写和删除，`finally` 恢复。reader 按值去重。日志跳过最终引用未变的容器，保留显式标量重置及真实替换。超过 256 项不授予严格迁移资格。
- 检查点安装确认后，仅对仍有效的采样用 `scope.read()` 重取写回目标。不得复用 `rebuild(state)` 的临时对象或无条件重采。无法恢复采样有效性时只允许从可信开局重演。

### T3　版本、容量与校验

1. 采用 `version=2`、`archiveProtocol=9`、`storeHistoryMode='dense'`。计分项目声明 `historyRequirement={commits:3}`、`checkpointVersion=1`、`checkpointTakeover`、`inputFrames`、`pointers`、`storage`。能回滚才启用 `checkpointInPlace`。v1 默认、detailed、dense 上限仍为 64、128、256 笔。
2. 注入 KV 前核对构建、契约和历史配置。[Session](../../packages/engine/src/playtest/session.ts) 在首次 describe 未收到 ready 时也验证完整契约。首次请求可省版本，v1 回显可省或为 1，v2 成功回执及后续命令含分片均带 `contractVersion=2`。拒绝未知版本、矛盾回显、中途切版及跨契约候选。
3. 请求号、命令、版本和所要求的 `manual`、`compareCommits`、`inputHandoff` 匹配后，才更新能力和通知订阅者。Web 此时绑定 captureId。普通拒绝保留原错误，身份不明则停实例并丢弃随后首帧。
4. 最终命令先按 `isProjectData` 拆批，再走[已有分片](../../packages/engine/src/playtest/session.ts)。[补钟](../../packages/engine/src/browser/dedicated/worker-playtest.ts)后[录制端](../../packages/engine/src/playtest/recording.ts)编码一次，先判 1 MiB 帧，再判队列。单步最多 8,192 笔，展开明细、检查点历史各限 8 MiB。松开也占一笔。按松分帧的 8,192 笔小状态可以通过，同帧 8,191 笔加松开仍可能超字节限制。超限保留确认前缀，不删笔、不重发输入。
5. **传输校验。** 仅 v2 分片历史在最终 `restore-checkpoint` 带 `historyChecksum`，复用 [frameChecksum](../../packages/engine/src/playtest/capture-frame-parts.ts)。拼接后、安装前发现缺片、错序或校验不符即丢弃暂存并停下。它只能检查发送后的变化。
6. **玩法验证。** 同构建 v2 严格录制、续播、接管和 `verify` 共用 [requiresCommitComparison](../../packages/engine/src/playtest/session.ts)。修正 [Native 主机](../../scripts/playtest-native-run.mjs)、[驱动](../../scripts/playtest-native-driver.ts)与 [Web CLI](../../apps/playground/src/playtest-cli.ts) 的判断。dense 已共用[读帧函数](../../packages/engine/src/playtest/archive.ts)，须把比较选项传到 [Session](../../packages/engine/src/playtest/session.ts)，否则会移除明细。核对数量、顺序、原因、模拟时间和状态，另核目标历史、输入和 KV。报告首差与最后核验位置。直装仅证明目标读回，只有重演过的区间可标为已验证。

## 4. 定位、滚动与恢复

### T5　先区分可见位置与恢复数据

归档保留物理起点 P（`retainedFrom`）。首个可见位置 V（`visibleStart`）由已确认尾帧和录制窗口推算。[路径摘要](../../packages/engine/src/playtest/archive-worker.ts)和[增量回执](../../packages/engine/src/playtest/archive-worker.ts)都带 P、V，V 不落库。

- [按时间取段](../../packages/engine/src/playtest/archive.ts)选第一帧模拟时间不早于尾时刻减窗口的帧，同刻的 tick、输入和 KV 全保留。纯固定 tick 取 `V=max(P, through-retentionSteps)`，可变步展示按记录时间。反馈显式终点不变，按帧数取段单算，分享超限预告。
- [面板](../../apps/playground/src/workbench/playtest-panel.ts)、[查看器](../../apps/playground/src/playtest-archive-review.ts)、[播放器](../../apps/playground/src/playtest-player-review.ts)只展示 V 起的帧。旧步号、帧 ID、反馈 ID 过期即拒绝。界面书签可提示后移到 V 并重取 ID。沿用[定位队列](../../apps/playground/src/workbench/playtest-panel.ts)，相对步进累加，连续拖动只取最后目标，随后步进从该目标算。
- 只有[导出副本](../../packages/engine/src/playtest/archive.ts)替换播放头。整档导出提示包含隐藏前缀。展示取段不暴露它。[首次导入](../../packages/engine/src/playtest/archive-worker.ts)读出并清除文件定位。[本机重开](../../apps/playground/src/playtest-archive-review.ts)无指定位置时取活动线尾，活动线失效就提示选线。所需开局已删时拒绝[依赖前缀的可执行片段](../../packages/engine/src/playtest/archive.ts)。

### T4　裁剪前验证一个可重演起点

首期限定 v2 dense、固定步、正数 `retentionSteps`、已知且固定的正数 Store 保留期、`commits:3`、`checkpointRetention`、`checkpointTakeover`、完整提交明细和可重建检查点。诊断录制沿用原策略。

1. [每跨过一个 64 帧边界](../../packages/engine/src/playtest/archive.ts)在原写事务尝试一次，核对修订与写权，重试未推进则跳过。原线结束及[实时导出副本](../../packages/engine/src/playtest/archive-worker.ts)按归档头补一次。每批确认都更新 V。
2. 带真实初值 `strictInitial` 验证 V 的[历史回执](../../packages/engine/src/playtest/archive.ts)。完整、满足要求、无缺口或合成基线，才取 `coverage.fromStep` 整帧为候选 P。P 未前移、为 0 或 1、无真实提交、检查点无效、含活动触点、已交付或未决指针事件时保留旧根。原始帧身份缺失或错配则终止写入。
3. 用 [Store 取整函数](../../packages/engine/src/playtest/store-history.ts)算 `K = -fixedHistoryCutoffStep(0, durationMs, tickRate)`。在候选 P 到 V 中找第一个模拟步恰为 `sim(P)+K` 的帧 R。K 须为正安全整数，相加不溢出。纯 tick 直接相加，有同刻输入则按模拟步二分查找。K 取自 Store，录制窗口只决定 V。
4. R 的检查点须可独立恢复，输入有效，严格历史从同一候选 P 开始且满足回退三笔。R=V 复用结果。找不到或不合格就保留旧前缀。通过后把 P 的 Store、KV 存为完整值，保留 ID 和逐笔记录，按现有引用检查回收更早原帧。恢复时共用这段计算，无需保存 R 或逐帧试装。
5. [原线](../../packages/engine/src/playtest/archive.ts)完成后固定，禁止续写、覆盖、截短，删除全部子线后仍生效。只从可见位置建[一级子线](../../packages/engine/src/playtest/archive.ts)，继承原线 P、V。允许修改独占后缀、删除非活动子线和建同级线。检查所有写入口，包括自动转叉、[首写](../../packages/engine/src/playtest/archive.ts)及 [CLI 续写](../../packages/engine/src/playtest/archive.ts)，截短前拒绝子线非零窗口。普通完整档不受此限制。
6. [CLI](../../scripts/playtest-run.mjs)、[面板](../../apps/playground/src/workbench/playtest-panel.ts)及[预检](../../apps/playground/src/workbench/playtest-panel.ts)按归档头正窗口和驱动 `rollingCapture` 判断长档资格，含 P=0 的严格滚动原线转叉及一级子线。运行时传 `rolling:true`，子线落盘始终 `window=0`，保留全部后续。普通档仍限 36,000 步。
7. 每批照常检查安全整数、脚本、单帧、队列及 320 MiB 文件预算，失败回滚本批并停止。长按、大状态或稀疏写入可能长期无法回收。

### T6　只恢复到有依据的位置

- **打开时审计。** 同一修订复用 [validateRecording 和 auditFrames](../../packages/engine/src/playtest/archive.ts)。每页 128 帧核验归属、录制帧 UUID 和 T10 输入，覆盖隐藏帧、Native 打开及 OPFS 重开。同修订已过 `validatePortable` 就不重复扫描。受控追加逐帧检查，外部替换后重验。
- **先试目标。** [宿主](../../apps/playground/src/workbench/playtest-panel.ts)与[控制器](../../packages/engine/src/playtest/game.ts)对 v2 续播和接管执行相同限制。只有声明 `checkpointTakeover` 才能执行 `restore-checkpoint`。否则允许 `view-frame` 或可信开局重演。仅查看的实例不可直接接管。优先复用同源、执行位置已确认的实例，其次装目标检查点，能确认回滚才原地替换。
- **安装前已知不可用或历史不足时回退。** P>0 的严格滚动档用 T4 重算 R，要求 `P < R ≤ V` 且 R 早于目标 T。复核修订、归属、ID、历史、输入和检查点后走[内部读取](../../packages/engine/src/playtest/archive.ts)重演到 T。P 本身无执行资格。片段沿用已证明的起点。
- **P=0 时看目标步号。** 可见的 T=0 沿用开局校验。可信开局重演适用于 1≤T≤36,000。若整线超长，单次定位、验证或接管在[面板](../../apps/playground/src/workbench/playtest-panel.ts)和 [Web CLI](../../apps/playground/src/playtest-cli.ts) 仅调用 `prepare(header,T,T,read,…)`，避免把[整条线的长度](../../scripts/playtest-run.mjs)当作所需步数。[Native 已按目标准备](../../scripts/playtest-native-driver.ts)。暂停回执按实际线尾计算 `sourceEnd`，继续播放复用[重新定位](../../apps/playground/src/workbench/playtest-panel.ts)。目标超过上限且无可用检查点时只读，保留[现有上限](../../packages/engine/src/playtest/session.ts)。
- **差异即停。** 安装后读回不符、缺提交或重演偏离时报告首差、安装点、实际重演范围及最后核验帧。原地失败须确认回滚，结果不明先停机查证。接管前复核运行、位置、帧 ID、分支、修订及目标的接管资格。

| 滚动用例 | 必须出现的结果 |
|---|---|
| 60 Hz，录制 10 秒，前四帧模拟步 1、1、1、2 | 尾模拟步 601、602 时 V 分别为 1、4。短档 V≥0 |
| Store 11 秒，录制 10 秒。第 1 步标记，第 2 步写 129 笔加等值替换 | 尾步 603，P=0、V=3。第 2 帧隐藏。从 3、603 恢复各 132 条，松开得 127。子线再走 607 步后 V 仍为 3 |
| 两个 10 秒窗口，无指针，每步一笔 | 1,345～1,600 单帧追加共验 4 次，结束补验一次。P=400、V=1,000。尾帧 1,801 补裁后 P=601、V=1,201 |
| 录制 64 步，Store 60 步，第 65 帧起加 160 KiB 字段 | 尾帧 192，P=4、R=64、V=128。V 和尾帧只装得下 51 条。用 R 的 61 条重演至 192，再接管写 193。第 91 帧出错只核验至 90 |
| 同窗口，每四步首步写，对照仅在 65、126、127、128 写 | 尾帧 192，候选 P=65、R=125、V=128。前者 R 有 16 条可裁，后者 V 有 4 条但 R 仅 1 条，保留开局 |
| 周期样本每四步插入两帧同刻输入 | 模拟步 65、125、128 对应归档帧 97、187、190。按帧号加 60 得 157，误落模拟步 105 |
| 从第一步起每步 160 KiB，尾帧 127 | V=63 历史超限，P=0。若自然保留只余一笔，不得补造三笔历史 |
| 整线 36,001，录制 36,000 步，P=0、V=1，目标 63 只装得下 51 条 | 从开局重演到 63，KV=63，子线写 64 成功。不得提示整条线已验证 |
| 尾帧 36,001，录制 64 步，Store 60 步，每步写或仅末六步写 | P 分别为 35,877、0。直装后子线写 36,002，重开 V 均为 35,937 |
| P=35,972、R=36,032、V=36,096，尾帧 36,160 | 从 R 重演至尾帧，子线续三帧，冷开重演至 36,163。改错子线首步则停在 36,161 |

## 5. 试玩、播放器、首绘与输入

### T7　只试玩不影响普通回看

1. **限定检查范围。** 新旧档进入只试玩、播放器续玩，以及这两项自动触发的显示、返回和异常恢复，都要先核准。普通预览、用户主动查看自己工程的原画面、普通回放与旧分享保留原有校验和操作。普通项目的外部存档不在隔离承诺内。缺核准时禁用新增入口，禁止自动转入普通回放。
2. **复用站点资源。** Full/debug 可运行站点在[两个模板生成后](../../apps/playground/scripts/build-frontend.mjs)写一个 `playtest/approved.json`，按模板及打包形态记录 `{buildKey,artifactId}`。先纳入 Web 实际产物，CLI 单包不自动取得资格。沿用[站点构建](../../apps/playground/scripts/build.mjs)、[刷新](../../apps/playground/scripts/build-shell.mjs)和 [fetchReleaseAsset](../../apps/playground/src/engine-assets.ts) 收录与校验，不改清单结构。刷新时重新生成，非适用站点不留旧文件。
3. **在执行游戏前核对。** 由可信站点最终清单原字节算 `candidateId`，同时核对 `releaseId`、`descriptorHash`。沿用 [assertArtifactSet](../../packages/engine/src/artifact-set.ts) 等实包检查，比对实际构建及产物身份。检查早于[启动](../../apps/playground/src/engine-preview.ts)，因为[构造 Store](../../packages/engine/src/playtest/game.ts) 就可能读外部存档。模板源码或自报版本不能单独放行。
4. **运行与退出。** 同改[面板](../../apps/playground/src/workbench/playtest-panel.ts)和 [supportsTrial](../../packages/engine/src/playtest/game.ts)。保留 SavePointer 的指针和内存存档条件。仅为核准的无存档 [Counter](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-starter/Counter.ts) 增加键盘分支并声明 trial。两者均须可原地恢复。新开普通预览实例，先 describe 再[注入档内 KV](../../apps/playground/src/playtest-preview-context.ts)或恢复。`trialReady` 只确认首绘。
5. 不领写权、不建支、不写反馈。失焦释放输入，退出销毁实例并核对源修订。[失败返回](../../apps/playground/src/workbench/playtest-panel.ts)也走同一检查，无法确认时停留在数据视图。`window=0` 仍代表完整录制。

### T8　独立播放器只续写工作副本

- [bundle-player](../../scripts/playtest-archive.mjs)拟增加可选 `--site`。打包器从独立可信站点取得 T7 依据。候选、发布、描述及实包均匹配，才向宿主 [launch.json](../../scripts/playtest-archive.mjs) 写入对应核准项。缺省不授予续玩。不能从归档复制授权，也不能仅凭 `--include-runtime` 放行。
- [导入](../../packages/engine/src/playtest/archive-worker.ts)要求 `expectedBuild` 匹配和归档校验通过，保留 [OPFS 工作副本](../../packages/engine/src/playtest/archive-worker.ts)。无续玩资格仍可看数据、反馈及按原规则主动查看原画面。只读分享和片段不编辑。
- 续玩前关闭查看实例，在 [runner.run 前](../../apps/playground/src/playtest-bundle-player.ts)核验 T7 条件，另开可接管实例，无需 trial 开关。只恢复档内 KV，禁用玩家存档绑定和 `createPlayerAutosave`。`captureStorage:true` 只表示有录制能力。
- 复用[面板的录制与接管回执](../../apps/playground/src/workbench/playtest-panel.ts)，匹配后绑定录制标识。首写前领写权，用 `forkAndAppendFirst` 原子建支和首写。完成后可切线、导出、重开。双页竞争或结果不明先查实际落盘范围，禁止重复交付输入。

### T9　只接受目标的第一次绘制

首期限 Web Full、`template_debug`、window 单线程、direct 模式、`gameProbe` ABI 1、手动定长步进及[已有 2D 属性](../../apps/playground/src/workbench/playtest-render-comparison.ts)。

1. 目标为 `recorder.receivedThrough + advance.steps`。同一端口先挂 [gameProbe](../../packages/engine/src/browser/dedicated/worker-runner.ts)，带目标及 `screenshot:true`，随即发最后的步进命令，不等待探针。
2. [Worker](../../packages/engine/src/browser/dedicated/worker-playtest.ts) 转发前绑定实例、录制对象、captureId 和请求号。仅当前探针从 `advance.steps` 倒数，每成功转发一个 frame 减一。分片引用算一帧，分片本身不计。末帧转发时记 `renderSerial`。无关回执忽略，同请求提前到达或到达时序号已变均判不可用。兼容纯输入同步回执。
3. 主端重组一次，核对帧、回执、步号、captureId 和时钟。录制首绘须满足 `renderSerial > frame.clock.rendersBeforeStep`。恢复侧新开实例，先挂探针再直装同一目标。各自核对视口代次和绘制顺序，比较视口、像素比和节点属性，不跨实例比较绘制序号。
4. 无新增帧为 `skipped`。丢帧、缺片、缺回执、缺首绘、绘制前再推进或结束、[节点树截断](../../bridge/jsb_runtime_observation.cpp)或证据不足均为 `unavailable`。差异定位到节点和属性。显式检查失败或不可用返回非零，不重发输入。

### T10　只扩展脚本触摸

[脚本](../../scripts/playtest-action-script.mjs)先校验安全整数。仅 v2 手动 `capture-step` 的逻辑 touch 放宽 ID 和重按。`inputHandoff` 只决定继承方式。`capture-input-frame`、[物理输入](../../packages/engine/src/playtest/input-lifecycle.ts)和设备采样规则不变。鼠标仅 ID 0，拒绝重按。v1 的事件、快照和未决输入仍拒绝越界值。

- 按 `device:id` 区分，最多 8 个活动触点。重按替换归属和点击资格，不补 up 或 cancel。未知触点 move、up、cancel 整批拒绝。内部取消保留原 ID。
- 从可信前态用 [applyPointers](../../packages/engine/src/playtest/game.ts) 应用已交付事件，核对活动快照。未决事件不提前应用。覆盖追加、分支首写、跨页和冷开。脚本交接复核 positionId、takeoverRequest 及更新后的 fromStep，失败不得建支。
- 对照 [1game 交互验收](https://github.com/1GameEngine/1game-engine/blob/23081b3f/docs/interaction-reachability.md)，追加两个行为用例。触摸画布一次、操作暂停、恢复、再触摸画布一次，游戏收到的 down 累计为 1、1、1、2。暂停时等[尾帧提交确认](../../apps/playground/src/workbench/playtest-panel.ts)再读数。两层控件重叠时分别核对目标和未命中方的计数。复用已有输入路由，不新增暂停面板或场景标记字段。

## 6. 复审修订与回归条件

六个子会话分别核对 Store、归档、滚动与恢复、播放器、输入与首绘、1game 对照。复审后沿用现有协议、写事务和回放实例，修订如下。

- **写入与迁移。** 普通编辑按冻结快照选择对象。容器赋回自身后再改子项，只记录实际改动，迁移保留新版本增加的默认字段。真正替换容器仍记录整个值。
- **归档导入导出。** 面板和宿主共用已确认的位置。切到另一条线查看同一步后，导出必须保存新选中的帧。无播放头的文件在编辑器空闲打开。严格滚动档允许直接恢复可用的超长档检查点。
- **可执行片段。** v2 非零起点依次核对检查点接管能力、触点来源和自然保留的历史。缺少任一条件时提示带前缀重试，前缀已被裁掉则不能补造。原地安装在预检被拒后重新确认原画面，允许继续播放。
- **CLI 与播放器。** v2 覆写前先校验待裁后缀，在现有提交事务内核对源修订及起点帧 ID。Native 同一快照复用一次核验结果。播放器复用归档打开时选定的位置，退出续玩会取消未完成的加载。
- **传输与录制。** v2 候选末帧只传一次，订阅者仍按顺序收到帧和暂停事件。协议错误导致实例退出时通知录制端收尾，保留已确认前缀。

| 编号 | 回归条件 |
|---|---|
| T1 | 16.75 ms 后纯输入不走时。第 2 步缺口在第 5 步已过期，两个目标均只核验到第 1 步。兼容空批捕获异常可继续 |
| T2 | 对 hp=10 的成员采样，列表浅拷贝、map 只换别项、filter 只删别项后原位写回为 30。真正替换成员仍为 10。日志开关、256 与 257 项、有效与失效采样均测 |
| T3 | v2 回显错误后零发布、零落盘。1,024 笔样本分片途中改 1,021 为 1,022，安装前拒绝。若发送前已改，严格从头验证须报 `storeCommits.state-1020`，核验到 0。另测 1 MiB、8 MiB 及各加一，补钟和队列超限 |
| T4 | 第 4 节滚动用例全部通过。拒绝父线改写、删除末支后截短、二级转叉和子线非零窗口。失败保留末次确认前缀 |
| T5 | P=68，V 从 128 移到 129 时旧反馈失效。1game 同刻 ID `[0,1,2,6]` 连退两次到 1，拖到尾再退到 2，导出重开保留 2 和未来 6。GodotAI 按路径和帧 ID 核对，拒绝兄弟线独有 ID。初始帧沿用 [`initial:` 标识](../../packages/engine/src/playtest/frame-selection.ts) |
| T6 | 同时验未声明安装、超长线早期目标、旧修订、回滚、错位置及首差。破坏任一隐藏或可见帧 ID 均拒绝。隐藏 R 不可公开定位 |
| T7 | Counter 0→1→0、3→4→3。缺核准或替换存档绑定时，隔离入口及自动返回均零启动、外部读写为零。无 `--site` 的普通旧档仍可主动回看 |
| T8 | [SavePointer](../../apps/playground/playtest-template-pointer/SavePointer.ts) 初值 8，左左右得 13，子线再左得 15。重开一致，玩家 IndexedDB 900、本地存档 800、原文件摘要和原线 ID 不变。取消不留空支 |
| T9 | 1 走 4 步只采 5，分支 52 走 4 步采 56。普通和分片帧都测提前回执、迟到一绘、丢末帧、视口变化及父级缩放未覆盖，不得误报匹配 |
| T10 | 脚本测 −7、0、65,535、65,536、正负最大安全整数。满 8 指可重按，第 9 指拒绝。按钮内重按为 2 down、1 up、0 cancel、1 click。非法物理包之后槽 0 可用，漏取消及第 128、129 帧快照改动均检出 |

## 7. 构建与回退

引擎 SDK、Web Worker、[预编译 Native 驱动](../../scripts/playtest-browser-build.mjs)和项目内 Playtest.ts 使用同一版源码构建。模板改变后同步生成核准清单。发布前用同一站点分别核验两个后端的录制、接管和文件往返。

若发生丢失已确认帧、重复输入、跨线写入、暴露隐藏帧或污染玩家存档，关闭受影响的写入或执行入口。保留原档和匹配读端，按修订、帧 ID 和实际落盘范围查证。禁止把 v2 降写为 v1。

## 8. 实施结果与复测

使用 Godot 4.6.1、Emscripten 4.0.11 和 Chromium 154。Web 为 Full、`template_debug`、window、Direct。重新编译的 WASM 包含 `godotai_playtest_budget` 和 `godotai_playtest_settled`，解决了旧站点等待 Store 就绪超时的问题。

| 范围 | 实际结果 |
|---|---|
| T1、T2 | 步内历史、失败批处理、等值替换与作用域回写都有正式回归。129 笔加等值替换，v1 仍得 126，v2 得 127。 |
| T3 | Web 与 Native 均通过 8,192 笔分帧录制、重演与恢复，得 8,189。8,193 笔在第 2 帧报 `frame-capacity`，第 1 帧保留。另在发送前改动第 1,021 笔，两端均在第 1 帧报 `storeCommits.state-1020`，核验至 0。 |
| T4～T6 | 36,001 帧的长档可从开局定位到 63 并续写 64。另一组从隐藏的 36,032 重演至 36,160，子线续写至 36,163 后冷开，改错首笔时停在 36,161。SQLite 写满和 Chromium 双页争用、OPFS 配额不足均未丢失原线或留下空支。 |
| T7、T8 | 两个核准模板均验证第 0、3 步进出。SavePointer 试玩前后两组快照逐字节相同。播放器初值 8，原线 13，子线 15。取消无空支，导出重开一致，玩家数据 900 和 800 未读取或修改。 |
| T9、T10 | 真正的 Web 首绘在第 5、56 帧匹配，故意改错和证据不足分别报 `mismatch`、`unavailable`。触屏按下、暂停、恢复、再次触摸的累计按下次数为 1、1、1、2。重叠控件、穿透及脚本触点边界测试通过。 |

**同局往返。** Web 录制交给 Native 接管再由 Web 核验，反向亦然。分别执行直装和 `--replay-prefix`。两个方向、两种方式的原线第 3 帧为 1，子线第 2 帧为 127，原线摘要与帧 ID 保持不变。工作台导出时仅在副本保存定位，第 0 步校验完整 `initial:运行ID`。导入和本机重开采用各自的定位规则。

**实机发现并修正。** 归档重试 `describe` 时沿用已知 v2 版本。Web 分片按结构化克隆实际交付的文本计算在途字节，最多容纳一帧，包头和回执继续占用普通事件预算。启动队列和运行队列共用计算规则。进入只试玩时复核当前修订号，避免把前一次定位产生的观测误判为归档变更。

### 复审后的验证

修复期间引擎和 Playground 全脚本共 1,230 项通过。修复作用域订阅和首绘检查后，重跑引擎与回放相关脚本，704 项通过。两组统计有重叠。引擎编译、Playground 类型检查和完整 Web 站点构建均通过。

- 在新站点复测 129 笔双向接管。Web 和 Native 分别录制，另一端分别用检查点及前缀重演接管，交回录制端核验。四组得分和 KV 均为 `1 → 127 → 1 → 127`，两份源文件摘要均未改变。
- Chromium 切换同一步的两条线，未读新帧时不保存旧位置。读帧后 API、面板和重开文件的帧 ID 一致，第 0 步重开仍可导出。另用短录制扩展出 36,001 步滚动档，在真实浏览器中从第 36,001 步恢复，回执未声称重演前缀。
- Chromium 中，v2 候选按页读取归档，每个纯输入帧发回结果后再取下一帧。连续 2 帧各 8,192 笔、连续 14 帧各 1,024 笔，以及纯输入帧和物理帧交替的 8 帧样本，均与原版逐帧一致。单帧 8,193 笔仍在第 2 帧停止，保留第 1 帧。
- v2 按 `read()` 返回的对象引用选择作用域，普通更新、兼容队列更新和同轮先修改相邻成员后再更新均命中同一目标。等值替换后，按旧引用选择的订阅者收到一次目标消失通知，按位置选择的订阅者不重复收到等值通知。
- Chromium 第 7 步检查带 `Timer` 子节点的 `Button.visible` 和 `Node2D.position`，原始首绘与重建首绘一致。局部位置依赖无法核实的父级变换时仍返回 `unavailable`。
- 严格滚动录制在原线定位窗口时只读取帧元数据。Node SQLite 内存库预写 832 帧，保留 600 步，开启输入帧后逐帧追加 20 次，每次追加平均完整解码量从 161.4 帧降至 16.1 帧。
- Native 两次同值写入产生不同帧 ID，过期续写返回 `E_PLAYTEST_HEAD_CHANGED`，刷新后成功续写。损坏后缀被拒后源文件字节不变。截断手势的片段被拒，加 `--replay-prefix` 后通过核验。
- 独立播放器导入后提示“已打开本机副本”。加载资源时退出再打开，原线和玩家存档不变。分支续玩至 15 分后导出、重开一致。

**验证范围。** 双页与配额测试使用真实 Chromium OPFS，磁盘不足通过 SQLite 页数上限触发。触摸来自 Chromium 的触摸设备模拟。未覆盖实体手机及全部浏览器或显卡组合。

单次本机抽样中，36,001 帧文件为 21.32 MiB，第 63 帧定位约 46 ms，从开局重演至该帧约 2.58 秒。Node 进程峰值 RSS 约 255 MiB，包含夹具与事件队列。此轮有并行任务，样本前 63 帧含 160 KiB 字段，后续帧使用小状态。该数据仅供排查长档开销。

### 复现

使用同一源码构建引擎 SDK、Playground 和项目内的 Playtest.ts。`SITE` 为完整站点目录，`GODOT` 为启用 GodotJS 的原生可执行文件，`OUT` 为新的测试输出目录。`HANDOFF` 取同局脚本打印的双线文件路径。

```sh
node --test --test-concurrency=2 packages/engine/test/*.test.mjs apps/playground/scripts/*playtest*.test.mjs
node apps/playground/scripts/browser-playtest-store-handoff-test.mjs --site "$SITE" --godot "$GODOT" --backend both --commits 129 --out "$OUT/handoff"
node apps/playground/scripts/browser-playtest-store-quota-test.mjs "$HANDOFF"
for test in archive-snapshot trial continuation cli-hit pointer ui; do
  node "apps/playground/scripts/browser-playtest-$test-test.mjs" --site "$SITE" --out "$OUT/$test"
done
```

去掉 `--commits 129` 可扩展到完整的数量与时间边界。只测原生玩法和浏览器文件往返时使用 `--backend native --opfs`。各轮都要保留匹配的运行资产。变更引擎或模板后重新生成站点核准清单。
