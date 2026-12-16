# GodotAI Store 回放对齐 1game · 验证修订版

**建议批准 8 项限定范围的开发，另 2 项只做验证。** 十项现在都有可执行的任务。严格历史滚动和只试玩的安全条件尚未证实，暂不排入功能发布。首批优先解决回退值错误、接管现场变化和录制中定位，扩容与复杂手势单独验收。

首批用一条用户流程验收。Counter 已写到第 5 帧，第 6 帧已接收但未确认。用户连续后退三次，写入确认后停在第 3 帧。用户随后能按原输入续播、暂停、从这里接管，写出一条可重开的分支。原路线仍可查看。用带真实存档绑定的项目检查接管拒绝和重试，用 SavePointer 检查拖动与松手。

评审基线为 [GodotAI 5ac6faa8](https://github.com/linfaxin/GodotAI/tree/5ac6faa8a35572d5b1b856e121159e825d8c1839) 和 [1game-engine 2b3f78a5](https://github.com/1GameEngine/1game-engine/tree/2b3f78a55ee12966eade967935a44027d292a505)。本文件独立定义实施范围，沿用[第三版](store-replay-alignment-implementation.zh-CN.md)的 G1–G10、T01–T16 编号。新增行为与接口均为提案。第 2 节区分现有代码、隔离原型和未验收场景。

[开发顺序](#start) · [修订依据](#evidence) · [历史、恢复和裁剪](#history) · [定位和播放](#control) · [手势、播放器和诊断](#rest) · [验收和发布](#test)

<a id="start"></a>

## 1. 哪些可以开工

| 工作项 | 当前差距 | 现在可以做什么 | 完整对齐还需要 |
|---|---|---|---|
| G1 提交历史 | 空提交可能掩盖变化，稀疏历史漏读，单帧容量有限 | 开发。统一历史读写校验，修基线与分页 | 129 笔和大字段通过真实录制、传输、回退及重开 |
| G2 恢复与接管 | 恢复路径改变可退次数，停帧后现场可能变化 | 开发。统一窗口边界，接管前复验，取消可重试 | 按构建证明复杂物理场景可恢复或可重演 |
| G3 录制中定位 | 原停录可指向已写帧，混合连续操作会被拒绝 | 开发。停录一次，按序处理精确帧、拖动、相对步 | 真实慢写、未消费输入、超时和裁剪下均无误写 |
| G4 严格历史滚动 | 新根可能丢失撤销所需的前态 | **只验证**。用现有片段与分支事务测有限窗口 | 新根、下一帧和各共享分支都满足窗口，导出不越界 |
| G5 播放控制 | 面板与宿主无法稳定接续同一次播放 | 开发。共用确认停帧、播放身份和倍率 | 两端互控，取消和旧回执不影响新播放 |
| G6 指针与手势 | 缩放后可能继续使用过期按压位置 | **新增可开发项**。仅修浏览器鼠标交接时的安全取消 | 触控、多视口及目标路径连续性另验 |
| G7 渲染比较 | 有限深度的相同采样可能被解释成全树一致 | 开发。明确采样范围并优先报告可见差异 | 对同一实际写入帧自动比较结构，按需检查几何 |
| G8 只试玩 | 接管会启动录制，正常 KV 可能已被读取或写入 | **只验证**。在构造前隔离存档，测进入、退出和异常 | 全程零录制、零正常存档访问，来源档不变，可返回原帧 |
| G9 独立播放器 | 完整档可能选错分支，已有离线包可按时间播放 | 开发。把完整档接入已有只读时间轴 | 可执行包的试玩、反馈和分支导出依赖 G2、G5、G8 |
| G10 批量诊断 | 同一次命中只能附一个运行态字段 | 开发。先读取共用子树，跨子树时扩展现有参数 | 按后端能力放开日志、性能和渲染联合查询 |

**两条主线并行。** 引擎先用同一组反例落地 G1 的前态检查和 G2 的窗口规则，再加现场复验。工作台同步做 G3/G5，修改 `playtest-panel.ts` 的同一人负责 G2 拒绝后的清理。先合入驱动检查，再开启工作台接管入口。最后联合验收上面的 Counter 流程。

**独立工作。** G6、G7、G9、G10 可各自提交。G4、G8 现在就写能判定通过或失败的试验，不能用演示替代正式入口的放行条件。G4 不依赖扩容，G9 只读不依赖 G8。不要为并行开发拆出第二个会话、调度器、存储服务或播放器。

<a id="evidence"></a>

## 2. 相对第三版的修订与验证

五个子会话分别验证历史与裁剪、恢复与接管、录制控制、播放器与输入、渲染与 CLI，并对照各自的实验复核本稿。另用 Chromium 154、项目归档 Worker、SQLite WASM 和浏览器本地文件系统 OPFS 交叉验证完整档。下表中的原型均在隔离副本或测试适配器中执行，未改产品代码。

| 验证方法 | 关键观测 | 对方案的修订 |
|---|---|---|
| Node SQLite，v1、v2、v7、v8、v9 异常归档 | 单改检查点后历史从 `[0,1,3]` 变为 `[2,3]`，审计、单帧、分页和导出历史仍可能报告完整。40 ms 样本两种读法均允许退三笔，结果分别为 1 和 2 | 检查扩至所有读端、时间基线和分支首帧。验收比对实际回退值 |
| 固定步连续运行、恢复后续走、直接恢复 | 只统一乘法可修第 603 步，第 615、627 步仍得到 `5/5/2` 次可退。用模拟步比较后三处均为 `2/2/2` | 固定步改用离散步边界，变步长仍按实测时间 |
| 控制器与宿主 KV，临时停帧检查 | 合法原生效果可能没有对应检查点。空接管取消会遗留合成的指针取消事件。单独加入停帧快照检查后原有 77 项通过 | 在重演完成后取实际现场，仅撤销本次接管造成的临时变化 |
| 真实宿主参数检查和控制器，模拟持久化、绘制 | 旧精确请求并发得 `[3,busy]`。队列原型分别走出 `5→4→3→2`、`6→5→4→3`、`5→4→1→2→3`，每组只成功停录一次 | 精确帧也加入新 `target`。旧顶层参数保留原并发规则，区分两种未确认 |
| Chromium 可信鼠标输入，真实输入宿主 | 鼠标停在 x=160，画布宽 400→800，原按压仍为 0.4，正确位置为 0.2。试验调用已有取消方法后仅产生一次取消 | G6 从纯验证提升到鼠标交接修复。其余手势仍需证据 |
| Chromium 独立包和完整档 | 独立包能定位分支、区分同刻帧、5× 播放。完整档返回 `alternate:2`，套用录制反馈选帧器却得到 `original:4` | 复用时间轴，独立处理导入位置。正常导入产生本地副本，不能直接用于只试玩 |
| 真实比较器、解析器及 SQLite 计划，模拟 Web 读回 | 9 个比较样本中，深度 4 的叶子和其下隐藏第 5 层的节点无法区分。旧 CLI 静默忽略 `fields`，却会明确拒绝数组 `field` | 保留比较状态，限定一致范围。扩展单个现有参数，逐项检查结果 |

**最新 1game 对照。** 评审期间合入的 #986 只改了四个示例及其测试。示例把[滑动起点与释放前状态](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/apps/cli-demos/snake/test/gameplay.contract.spec.ts#L38-L65)、[合并动画进度](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/apps/cli-demos/game-2048/src/store.ts#L54-L67)和[同方向的多个输入来源](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/apps/cli-demos/view-portal/src/game.tsx#L162-L181)保存在项目 Store。GodotAI 沿用同一分工。项目保存影响下一步的业务状态，引擎保证恢复、按压归属和交接，首批不增加通用手势或动画存档系统。

**浏览器归档实测。** 用合成项目的 Node SQLite 文件，在浏览器导入、读取历史、选择分支、导出、再导入、关闭并重建 Worker。比对同一来源帧历史和分支帧 ID。v7 的 64 笔、v8 的 128 笔、v9 详细模式的 128 笔大字段均通过，分支读回值依次为 61、125、125。临时扩展读端另通过 129 笔、每笔 2 KiB 的样本，读回 126。现有读端拒绝该扩展头。构建不匹配返回 `invalid_identity`，未留下额外副本。此试验覆盖文件往返，未覆盖 Godot 实时采集和原生物理恢复。

**基线回归。** GodotAI 引擎 459 项、工作台 572 项，1game 录制 47 项、CLI 146 项、最新四个示例 18 项，合计 1,242 项通过。原型复跑的 77 项、手工构造反例和浏览器试验单列。各修复尚未合并联测，不能据此宣布完整对齐。

<a id="history"></a>

## 3. 引擎实现与裁剪验证

### 3.1 G1　同一条历史必须读出同一结果

沿用 [1game 的逐笔提交语义](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/store-journal-capture.ts)。位置由归档、路线和稳定帧 ID 确定。录制步号、可见位置、模拟步、帧内提交序号分别使用。跨分支取沿当前路径实际拥有该帧的记录，不能只按步号查。回退一笔指一次有效提交，同帧可有多笔。

**一个前态检查，复用已有读写流程。** 明示 `storeCommits: []` 时，帧末 Store 必须等于本路径前态。第 1 步比初始值，分支首帧比父切点，跨页带前一帧。缺字段表示明细未知。已裁根没有前驱时只认能证明的基线。末值相同仍可能发生多笔写入，保留明细。

- 写入在同一事务内检查普通追加、[分支首帧直写](../../../packages/engine/src/playtest/archive.ts#L1439-L1449)和替换后转分支。矛盾时拒绝并保持路线、修订与尾帧不变。仅用于[重演的输入](../../../packages/engine/src/playtest/session.ts#L475-L482)允许省略提交。
- 读取让[审计](../../../packages/engine/src/playtest/archive.ts#L853-L870)、[单帧和分页](../../../packages/engine/src/playtest/archive.ts#L1575-L1667)、[历史导出](../../../packages/engine/src/playtest/archive.ts#L1670-L1700)、[检查点及时间基线](../../../packages/engine/src/playtest/archive.ts#L1729-L1840)共用判断。遇到矛盾就标记断点。后续只能从该帧可信末值重新累计，禁止跨越断点或宣称 `full`。无法取得可信末值就拒绝恢复。旧档保留原件。
- 复用 `ownedFrames` 沿祖先路径倒查，每批 32 帧并带前态。按实际历史条目和字节计费，保留 8,192 条、8 MiB 限制。遇有效时间基线、真实缺口、起点或容量上限才停止。空页继续，批间让出执行权，结果按提交顺序返回。时间基线查找也要核对被跳过的空帧，不能只查最近非空数组。

**必测反例。** 60 Hz、窗口 40 ms，六帧末值为 `1,2,2,4,5,6`。将第 2 帧提交伪造为空，第 3 帧真实为空。第 6 帧的连续历史应为 `[2,4,5,6]`，退三笔得到 2。错误实现得到 `[1,4,5,6]`，同样通过次数检查。另构造前三帧有提交、后续均为同刻空输入的序列，8,193 和 16,387 帧都应保留 `[0,1,2,3]`。在 8,193 插入真实缺口后不得再读到更早历史。

### 3.2 G2　统一截止点与接管资格

固定步用项目 `tickRate` 和 `simulationStep` 确定窗口。对毫秒窗口 W，取满足 `(当前模拟步 − 历史模拟步) × 1000 ≥ W × tickRate` 的最后一笔作为基线。同一步多笔取最后一笔，基线本身不计可退次数。实现时在同一处计算截止模拟步，按现有固定时钟映射历史时间，避免用两个浮点毫秒值相减决定边界。变步长沿用实际 delta，纯输入不推进模拟时钟。无时间窗口时只应用已有容量和连续性限制。

[运行结算](../../../packages/engine/src/playtest/game.ts#L1093-L1113)、[安装检查点](../../../packages/engine/src/playtest/game.ts#L864-L867)、[窗口裁剪](../../../packages/engine/src/playtest/store-history.ts#L169-L188)、[资格判定](../../../packages/engine/src/playtest/game.ts#L220-L244)和归档查询共用这一规则。60 Hz、10 秒窗口，第 15 步同刻写三笔，第 614、615 步各一笔。第 615 步基线为第 15 步最后一笔。三条路径都应允许退两笔，拒绝要求三笔的接管，满足 10 秒时长。

在现有 StoreHistory 内保留连续历史的起点和是否仍覆盖初始化。恢复以已校验的归档覆盖信息为准，裁剪同步更新，试恢复失败不污染原值。合法提交、65 笔溢出及项目捕获嵌套写入异常都可能显示为 `init:0 → checkpoint:65`，不能凭原因字符串推断。

结算时在释放草稿前判断 `draft.commits === undefined || draft.historyGap`。任一成立就把本步实际末值作为新的连续起点，严格恢复和接管不能跨缺口计算可退次数。保留诊断记录和已完成的提交。末条缺失或与实际末值不符时才补本地基线。归档仍标记明细缺失，不把补出的基线当成一笔真实提交。

**复核时排除的做法。** 一遇缺口就清空历史，会破坏[已有兼容性测试](../../../packages/engine/test/playtest-store.test.mjs#L988-L1008)，隔离复跑仅 76/77 通过。改为按需补末值后 77/77 通过。另测异常发生在本帧首笔、已有写入之后、后续另有成功写入，以及 65 笔溢出，下一步写入再退一笔，均回到正确末值。严格接管资格仍需单独验收。

保留完整初始化覆盖时的既有例外。否则 `commits` 按连续可退笔数，`durationMs` 按截止基线，`full` 必须可追溯至初始化且无缺口。诊断项目不增加撤销限制。依据[现有恢复策略](../../../packages/engine/src/playtest/recovery.ts#L7-L74)，合格检查点可直达，失败从合法起点重演。直达记录恢复位置和空重演区间，完整核验仍需从开局逐步核对。缺物理现场且无法重演时只读。参照 [1game 运行态恢复](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/runtime-restorer.ts#L74-L149)。

### 3.3 G2　停稳后取证，改变现场前复验

重演产生的合法原生效果全部入队、成功停帧后，记下实际位置、Store、绑定 KV 与待处理效果。在[接管清输入和释放指针之前](../../../packages/engine/src/playtest/game.ts#L2209-L2231)验证这些值和实际可退历史。普通接管允许未变化的合法效果，显式建支沿用[更严格的检查](../../../packages/engine/src/playtest/game.ts#L1752-L1765)。第 0 步单独走 `record` 并核对初始状态和 KV。旧驱动无法验证时不开放严格接管。

| 发生时点 | 处理及用户可见结果 |
|---|---|
| 普通接管在分配采集身份、接收新帧前明确拒绝 | [清掉临时监听和录制状态](../../../apps/playground/src/workbench/playtest-panel.ts#L2812-L2836)，不发停录，不建支。保留画面，提示原因，需要重新准备才能接管 |
| 普通 `takeover` 在首个真实输入或新帧之前取消 | 只撤销此次接管生成的临时指针变化，保留原有待处理效果。现场未变可重试。真实事件已到或来源不明时重新准备，禁止整队覆盖。手动分支和第 0 步录制[结束后回到 live](../../../packages/engine/src/playtest/game.ts#L2096-L2114)，均重新准备 |
| [显式立即建支](../../../apps/playground/src/workbench/playtest-panel.ts#L3995-L4022) | 持久化前预检，失败不建支。提交后现场发生变化，保留唯一已建分支，返回 `ready: false` 和原因 |
| 超时、断联或已接收新帧 | 旧停帧失效。先查原操作结果，未确认时暂停写入，不重建分支或重发输入 |

### 3.4 G1　容量试验单独放行

默认保留 v7 的 64 笔、v8/v9 详细模式的 128 笔及各版字节限制。先修正确性。仅在隔离试验中让新 v9 项目识别 `storeHistoryMode: "extended"`，继续内联提交，256 笔只作测试上界。旧端会拒绝新枚举。若后续启用，先部署匹配读端，再允许新档显式写入。旧档不改头，不迁移，不推测缺失明细。

1. [采集端](../../../packages/engine/src/playtest/game.ts#L1008-L1018)在草稿仍可见时核算物理帧和输入帧。严格扩展录制无法完整保留时停止，报首个失败步和最后确认帧。现场已推进时从确认帧重新准备。诊断模式可以保留末值并显示缺口。
2. 沿用现有分块、[在途预算](../../../packages/engine/src/browser/dedicated/worker-runtime.ts#L379-L390)和写入确认。分别核算整帧、转义后的事件、已有在途数据与落库批次。可预判超限时首块前拒绝，传输中断不确认半帧。曾测 256 笔各 4 KiB，帧为 1,039,687 B，18 个事件合计 1,048,596 B，超出 1 MiB。
3. 沿用提交分页，避免一次展开全部状态。曾测 256 KiB 固定字段配 256 次小更新，帧仅 289,135 B，整次查询序列化达到 67,140,548 B。单独记录内存峰值。若代表性项目持续超过内联限制，再评估独立存储。当前不立项 v10、新表或新传输协议。

### 3.5 G4　先证明裁剪后仍可安全撤销

复用[片段抽取](../../../packages/engine/src/playtest/archive.ts#L2255-L2305)和[新根重建](../../../packages/engine/src/playtest/archive.ts#L2466-L2524)。无初始化前缀且要求退三笔时，新根三笔只够退两笔，四笔才能通过。隔离实验已验证这两个边界，并在 v8 诊断滚动下连续裁剪两次、删除父线，两个子线的新根与下一帧 ID 和历史保持一致。

还要对每条受影响路线检查笔数、时长、连续裁剪、共享前缀、独占后缀及导出可见范围。达不到窗口要求时保留完整录制，不允许为满足撤销而在分享包中夹带前缀。通过前维持诊断项目可滚动，`full` 不做有损裁剪。[1game 新根处理](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/prefix-detach.ts#L30-L91)也允许仅保留末值。仅在确有任意切点撤销需求时，再评估额外保留少量根前数据。

<a id="control"></a>

## 4. G3、G5　录制中定位和统一播放

### 4.1 一个停录入口，两种兼容行为

拖动时只预览已确认帧的 Store、输入与断言，提示松开将结束录制。保留 [`stop_playtest_replay`](../../../apps/playground/src/playground-api.ts#L767-L780)。旧式捕获请求不指定位置时回首个保留录制帧，顶层 `timeline + frameId` 精确停录仍独占，并发返回 `busy`。原 seek、scrub、step 在录制时的拒绝行为不变。

新增可排队的 `target`，必须同时具备 `archiveId`、`capture.runId`、`capture.captureId`。精确帧和滑条均锁定用户所见的实体帧，只有滑条允许在裁剪后调整位置。拟议类型和调用如下。

```ts
type StopTarget =
  | { kind: "frame", timeline: string, frameId: string }
  | { kind: "scrub", timeline: string, frameId: string }
  | { kind: "step", delta: number }

await api.stop_playtest_replay({
  archiveId, capture: { runId, captureId },
  target: { kind: "step", delta: -1 }
})
```

`delta` 必须为非零安全整数。拒绝混用顶层帧地址、裸 `delta`、播放身份或缺少采集身份的 `target`。旧端有采集身份时会拒绝新 `target`，却可能忽略裸 `delta` 并回首帧，因此调用方不得将新请求降级为裸参数。返回沿用 `replay-stop/1`，成功解析后的 `target` 仍为 `{step, frameId}`。

### 4.2 复用现有顺序和确认机制

1. **入队。** 复制参数并在[原定位队列](../../../apps/playground/src/workbench/playtest-panel.ts#L3074-L3106)按到达顺序占位，与[旧式停录](../../../apps/playground/src/workbench/playtest-panel.ts#L3900-L3911)同步互斥，再异步校验身份和实体帧。旧式请求不能在新请求占位后、设置待处理状态前抢先停录。非法首项释放占位，不得停录。只合并相邻拖动，相对步和精确定位逐项执行。队列内部直接调用现有实现，避免再次等待自己的队列。
2. **停稳。** 同一归档、运行及录制代次共享一次有效的 [`closeCaptureForReplay`](../../../apps/playground/src/workbench/playtest-panel.ts#L3846-L3897)。直到首次定位完成才关闭加入窗口。其间已入队的请求保留，之后迟到的旧身份拒绝。停录发出前可取消，发出后先确认结果再处理取消。
3. **保护输入。** 只对 `step-settling` 和 `capture-commit-pending` 在相应结算或写入确认后有限重试。还有未消费输入时保留输入、原暂停或运行状态，返回 `busy` 和原因，取消依赖本次停录的后续定位。用户恢复后可重试。禁止自动推进物理或补输入帧。参照 [1game 定位处理](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/writable-replay-session.ts#L591-L657)。
4. **处理未确认。** 丢弃成功停录的驱动回执时，实测驱动已 `parked`，宿主报 `write_unconfirmed`，归档仍在录制。驱动未确认时先核对现场，落盘未确认时查询原写入。无法确认就停止定位，明确哪一步未知，不重发停录或输入。
5. **定位。** 首个相对步从最终确认尾帧算起，之后从上次确认的停帧累计。精确帧被裁时返回已保存范围、`parked: null` 和 `parkingError`，只有滑条可调整到新根并返回实际帧。换线、覆盖或重录后不凭步号猜测。没有录制帧时不制造第 1 帧。
6. **续播。** `parkReplay` 取得可执行停帧，复用 [`startReplay`](../../../apps/playground/src/workbench/playtest-panel.ts#L3420-L3498) 分配 `replayId`。同一目标只启动一次。同档摘要刷新保留待播，改选、取消或失败清除待播。`preparing` 阶段调速实测为 `not_ready`，在确认 `playing` 后开放两端调速。[暂停](../../../apps/playground/src/workbench/playtest-panel.ts#L3540-L3555)在准备和缓冲期间仍可请求，拒绝旧 ID。浏览保留 0×、5×，同刻帧逐个可达，输入核验不跳帧、不改变物理增量。

<a id="rest"></a>

## 5. 其余工作项的实现边界

### G6　鼠标交接时安全取消

复用[画布尺寸通知](../../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L318-L325)及[现有按压与取消逻辑](../../../packages/engine/src/browser/dedicated/worker-input-samples.ts#L91-L140)。在浏览器侧判断从按压到交接期间画布坐标映射是否变化。确认失效时让旧按压退出交接，沿原路径取消一次。只处理受影响的鼠标，不清键盘、手柄，不补按下、点击或第二次释放。仅尺寸通知重复且实际映射没变时不取消正常拖动。

实验中在缩放后显式调用 `cancelMouse()`，同一个按压只收到 `down → cancel`。等待交接确认时真实松手则只收到一次 `up`。实际接入要联测控制器的 `releasePointers`，保证 Store 与 KV 不重复写入。触摸、多视口、悬停和手势还需要[目标路径与坐标路由证据](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/protocol/src/engine/render-event-types.ts#L62-L88)。无法安全取消时拒绝接管。暂不增加归档字段，不改 [SavePointer 的物理步处理](../../../apps/playground/playtest-template-pointer/SavePointer.ts#L14-L34)。

### G7　说明渲染比较能证明什么

[原生树采样](../../../bridge/jsb_runtime_observation.cpp#L80-L120)到深度上限时可能未标记截断。沿用 [TypeScript 比较器](../../../apps/playground/src/workbench/playtest-render-comparison.ts#L29-L51)的 `status` 和现有查询深度 `treeDepth`。可证实差异优先报 `mismatch`。真实截断、缺失必要属性或样本不可比时返回 `unavailable`。仅到达深度边界时，`match` 表示已采样结构和指定属性一致，展示实际深度，禁止推断整棵树一致。首批无须修改原生枚举。

后续按 [1game 渲染检查](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/docs/render-consistency-design.md)补自动结构和显式几何。先锁定本批最后一个新增帧的原始绘制和同帧恢复绘制，核对构建、运行、视口与绘制序号。[CLI 从临时库回写主档](../../../scripts/playtest-run.mjs#L590-L616)时只发布最终事务确认的帧 ID 和修订。已写入后比较失败仍返回写入结果，不重发输入。

### G8　只试玩先验证数据隔离

[构造 ControlledPlaytestStore 时](../../../packages/engine/src/playtest/game.ts#L529-L540)就会读取宿主 KV，必须在创建这个 Store 前选用独立内存副本，从所选停帧恢复。真实绑定的 `snapshot`、`replace` 调用均须为零。现有[关闭录制入口](../../../apps/playground/src/playtest-bundle-player.ts#L339-L360)可能读取正常进度。手动接管再立即结束仍分配采集身份，不能直接发布。`retentionSeconds: 0` 仍表示全量保留。

记录进入前、游玩后、正常退出、取消、异常退出及重开的文件、修订、分支、观测、播放头和正常存档。试玩期间不分配采集身份、不新增录制帧、不自动导入持久副本，临时结果只存内存。退出恢复实际原停帧。先在现有预览证明隔离，确有必要才给支持的驱动补非录制入口。相比 [1game 的关闭录制行为](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/test/headless-player-kv.test.ts#L214-L274)，这里额外要求来源档完全不变。

### G9　完整档选帧接入已有播放器

使用 [`openFullArchive`](../../../packages/engine/src/playtest/browser-store.ts#L222-L226) 并校验构建、文件类型和可见范围。先保存[导入时返回的目标](../../../packages/engine/src/playtest/archive-worker.ts#L376-L426)，导入副本会清除原文件附带的播放头。只为完整档补选帧，保留[录制后的反馈流程](../../../apps/playground/src/playtest-player-review.ts#L23-L54)。

选择顺序为 **明确请求的帧或反馈位置 → 文件保存的有效播放头 → 活动路线尾帧 → 原线尾帧**。显式地址错误应报错，不能悄悄换线。优先级降级仅用于缺省信息。活动路线为 `original` 时[摘要可能省略它](../../../packages/engine/src/playtest/archive-worker.ts#L94-L102)，此时 `paths[0]` 可能恰是分支。按 ID 查原线，地址不可验证时提示不可用。

复用[离线包的时间轴和控件](../../../apps/playground/src/playtest-bundle-player.ts#L121-L214)，用 `createViewTimeline`、`pagedDueStep`、`frameTarget` 处理同刻帧、倍率和裁剪范围。缺引擎时仍可读状态和反馈。显式导入才保留持久副本，临时预览需清理。交互包等 G2/G5/G8 通过后再开放切换试玩、反馈和另存分支。URL 不扩大操作权限。严格滚动片段另等 G4。

### G10　同次命中读取多个字段

复用[现有计划](../../../scripts/playtest-archive.mjs#L461-L508)、[执行检查](../../../scripts/playtest-run.mjs#L658-L688)和 [Web 命中读取](../../../apps/playground/src/playtest-cli.ts#L203-L218)。小对象先用 `field: ""` 或 `"/player"` 一次读公共子树，再用 `selectStoreValue` 取值。公共子树超过 32 KiB 读回限制且需跨子树时，将原 `field` 扩为字符串或非空路径数组。保留单值回执，数组逐项按原顺序返回路径、存在性和值，缺失与 `null` 分开。禁止另传 `fields`。

同一任务只命中一次，在同一停帧串行读取，逐项检查任务、帧、运行、归属、步号、请求路径和 Store 修订。缺项或漂移令该任务失败，不用归档值冒充运行值。离线任务零启动，其他成功项保留。[1game 批量用例](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages-public/cli-1gameplay/test/frame-snapshot-batch.test.ts#L200-L220)允许同帧多次恢复，无需跨任务缓存。后续日志、性能和渲染区分未录制与后端不支持。

<a id="test"></a>

## 6. 验收与发布

### 6.1 开发验收单

下表是实施后要通过的条件。部分样本已在隔离环境验证，合入后仍需在真实调用链重跑。

| 用例 | 工作项 | 通过条件 |
|---|---|---|
| T01 | G1 | 覆盖 64、65、128、129、256、257 笔及大字段。按模式正确保留或明确失败。扩展样本首次操作回退三笔写分支，重开 129 笔得 126，20 笔得 17 |
| T02 | G1、G2 | 9、10、11 秒窗口，603、615、627 步及相邻空步，三条路径游标、实际回退值及资格一致。40 ms 反例退到 2。同刻 8,193、16,387 帧不漏历史也不越过真缺口 |
| T03 | G1 | 真实 Worker 分块、转义、慢写、写满、中断与丢回执。不确认半帧，报告失败步和最后确认帧，超大查询走分页 |
| T04 | G1、G4 | v1、v2、v7、v8、v9 伪空提交各读端一致。切点 0、1 的错误分支首帧原子拒绝。旧端拒绝新枚举，导出重开保留稳定 ID |
| T05 | G3 | 尾帧 5 连退到 2，第 6 帧已接收且慢写时到 3，混合操作 5→4→1→2→3。延迟核帧仍有序，每组一次有效停录 |
| T06 | G3、G5 | 新旧请求同轮两种先后顺序均互斥。旧端拒绝新目标。待输入保持原状态，松键只消费一次。覆盖旧身份、取消、两种未确认、空录制和裁剪 |
| T07 | G3、G5 | 阻塞第 8 步后只续播一次 9–60。同档刷新不丢待播，改选可取消。准备和缓冲可暂停，播放就绪后两端可调速 |
| T08 | G2、G5 | 输入同刻单步可达。倍率不改变物理增量。初始、单帧、裁剪档及末帧的定位与复位符合实际可见范围 |
| T09 | G2 | 第 0 步及停帧后 KV 漂移拒绝。合法待处理效果通过，新增效果拒绝。普通空接管取消后可重试。已写分支不重复。异常缺口末值 10，下一步写 11 后退一笔得 10 |
| T10 | G4、G8 | 三笔新根拒绝，四笔新根和下一帧通过。连续两次裁剪、删除父线后各路径可读，分享不含隐藏前缀。只试玩零录制、正常绑定零读写 |
| T11 | G2 | 跳跃、平台、滚动、接触、关节及 Jolt 按构建验当前帧、下一步和后续轨迹。无法证明时回退重演或只读 |
| T12 | G6 | 同宿主按住、缩放、连续失焦、确认前松手、换宿主、触点复用和多键。无重复释放、粘键或重复 KV 写入。保留原线 3、分支 4 的回归。原输入重演从松手前恢复时只触发一次滑动，键盘与鼠标同向按住时先松一个仍有效 |
| T13 | G7 | 同 Store 改旋转、层序、深层节点或视口。真实可见差异优先，边界仅报范围内一致。缺证据不可判全量匹配，临时 ID 不作主档 ID。中断动画时比对同帧 Store 进度与显示属性，撤销后不再续播旧动画 |
| T14 | G10 | 单任务一次命中，多路径含空串、缺失、空值、跨子树和超限。错归属、错帧或旧修订拒绝，离线成功项保留，旧端不得静默漏读 |
| T15 | G8、G9 | 活动分支与保存的原线播放头冲突时选保存位置。无播放头且原线活动时不取列表首项。错误构建拒绝。另测试玩退出、分支导出、异机重开和无引擎只读 |
| T16 | 全部 | 分开测只读拖动、可执行定位、写入与展开。滚动跨 36,000 步，完整档维持原上限。异常退出后不发布未确认帧 |

### 6.2 复跑方式

从两个仓库的共同父目录执行，使用 Node 24、已装依赖和匹配的引擎产物。下列命令复跑基线，不包含临时原型。实现后先在 GodotAI 执行 `pnpm --filter @godot-js/engine test` 重建并测试。新增用例直接加入[归档测试](../../../packages/engine/test/playtest-archive-storage.test.mjs)、[停帧测试](../../../packages/engine/test/playtest-reposition.test.mjs)、[宿主测试](../../../apps/playground/scripts/playground-api.test.mjs)及对应浏览器脚本。

```bash
set -e
(cd GodotAI/packages/engine && node --test test/*.test.mjs)
(cd GodotAI && pnpm test:playground)
(cd 1game-engine/packages/1gamerecord && node_modules/.bin/vitest run \
  test/writable-replay-live-positioning.test.ts test/input-v2-consumption.test.ts \
  test/headless-player-kv.test.ts test/journal-restore.test.ts \
  test/journal-capacity.test.ts test/capture-prune-dependencies.test.ts)
(cd 1game-engine/packages-public/cli-1gameplay && node_modules/.bin/vitest run \
  test/frame-snapshot-batch.test.ts test/check-render-*.test.ts)
for demo in snake game-2048 view-portal view-source-interaction
do
  (cd "1game-engine/apps/cli-demos/$demo" && node_modules/.bin/vitest run test/gameplay.contract.spec.ts)
done
```

实施后在 GodotAI 根目录，以匹配的 Full/debug 站点和测试模板录制档执行。功能测试与性能测试分开采集。

```bash
set -eu
: "${FULL:?请设置站点目录}" "${OUT:?请设置新的结果目录}" "${RECORD:?请指定匹配的原生或平台模板录制档}"
tests=apps/playground/scripts
for name in current-fork replay-control checkpoint-seek pointer render-evidence cli-hit
do
  node "$tests/browser-playtest-$name-test.mjs" --site "$FULL" --out "$OUT/$name"
done
node "$tests/browser-playtest-player-test.mjs" --site "$FULL" --out "$OUT/player" --archive "$RECORD" --review
node "$tests/browser-playtest-live-capture-test.mjs" --site "$FULL" --out "$OUT/live" --stop-capture
node "$tests/browser-playtest-live-capture-test.mjs" --site "$FULL" --out "$OUT/rolling" --rolling --capture-state --stop-capture
node "$tests/browser-playtest-checkpoint-seek-test.mjs" --site "$FULL" --out "$OUT/benchmark" --benchmark --samples 20
```

沿用[本地交付验证](../../playtest.zh-CN.md#本地交付验证)的实验目标，热定位 P95 ≤ 50 ms，松手至绘制 P95 ≤ 100 ms。可执行定位按复用、新建和重演分组，记录样本数、P50/P95、回退和失败。写入对比使用同样完整的历史，记录实际传输字节、确认延迟及内存峰值。

### 6.3 合入与撤回

先合 G1/G2 正确性与工作台拒绝处理，再合 G3/G5 联动。其余可开发项各自通过相应用例后独立发布。扩展容量、严格滚动、只试玩及交互播放器在各自前置验证通过前保持关闭。本轮未重建 Full/debug 引擎，未完成真实采集到绘制的联测、原生 CLI、复杂物理、性能和异机验收。

出现错误回退、错误接管、重复写入或存档污染时停止开放受影响的功能，先核实在途操作。保留原文件及匹配读端，回退写端不改档案头。十项目标按表中完整条件分别签收，不能用基线通过代替功能验收。
