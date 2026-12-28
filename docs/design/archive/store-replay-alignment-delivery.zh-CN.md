# GodotAI Store 回放对齐 1game · 第六版交付方案

**可以启动 9 项限定范围的开发，G4 只做验证。建议暂缓 G4 的产品开发。** 优先让用户能从录制中连续后退、按原输入续播、接管并重开分支。严格历史自动滚动沿用现有限制。扩容、通用试玩、复杂物理直装和完整渲染对齐分别验收，不阻塞首批。

首批验收覆盖一条完整操作流程。第 5 帧已写入，第 6 帧还在写。用户点三次后退，最终确认第 6 帧后依次停在 5、4、3。按原输入续播到目标，暂停、接管并写出新分支。重开后，原线和分支在同一模拟步各自读回正确的 Store、存档值和可撤销历史。连续后退只触发一次停录，不重复消费输入。

本稿独立可执行。基线为 [GodotAI 5ac6faa8](https://github.com/linfaxin/GodotAI/tree/5ac6faa8a35572d5b1b856e121159e825d8c1839) 与 [1game-engine 2b3f78a5](https://github.com/1GameEngine/1game-engine/tree/2b3f78a55ee12966eade967935a44027d292a505)，核对时均与各自远端 HEAD 一致。沿用[第五版](store-replay-alignment-execution.zh-CN.md)的编号。本轮完成六个子会话的独立验证及原生、浏览器、传输交叉实验。下文区分现状、隔离原型和待交付行为，产品代码未改动。

[开工与修订](#start) · [验证证据](#proof) · [历史与接管](#history) · [工作台与输入](#control) · [滚动、试玩和诊断](#rest) · [验收与发布](#test)

<a id="start"></a>

## 1. 开工清单与相对第五版的修订

| 工作项 | 本次可交付的最小范围 | 第五版需要修订的地方 | 依赖与未开放范围 |
|---|---|---|---|
| G1 提交历史 | 修正读写一致性、稀疏历史、兼容批次和核验说明 | 帧末相同仍可能退到错误值。容量同时受在途字节限制 | 先按现有格式开发。扩容只做实验 |
| G2 恢复接管 | 统一可退窗口和安装判定，接管前复验 | 将可安装、帧末核对和逐笔核对分开 | 与 G1 共用历史用例。未知物理现场不直接接管 |
| G3 连续定位 | 录制中可连续单步、预览后定位 | 补真实按钮和等待期输入。松手保持预览，确认后才停录 | 与 G5 共改面板。保留其他调用方的互斥 |
| G4 严格滚动 | **仅做样本与成本验证，暂停产品接入** | 撤回按笔数自动裁剪的开发建议，单笔样本 960 步没有合格根 | 不放宽严格模式，不做增量缓存 |
| G5 播放控制 | 定位后续播、暂停与调速共用同一播放身份 | 刷新摘要不应取消同一目标的待播，换线应及时取消 | 依赖 G3 的最终位置，沿用宿主接口 |
| G6 鼠标交接 | 筛掉跨坐标映射的旧按压 | 删掉单凭尺寸通知或交接开始就永久失效的规则 | 可独立开发。触控、多视口另验 |
| G7 渲染比较 | **从文档转为小功能**，手动步进批次末帧按需比较 | 原运行须在停录前采样，确认主档后绑定结果 | 先验证同帧绘制，再复用 G10。文字、颜色及完整几何后置 |
| G8 只试玩 | 仅 SavePointer，从原停帧进出，完全隔离正常存档与源档 | 进入和退出重建都须禁止写观测，单独隔离 KV 仍会改档 | 依赖 G2。默认关闭，真实浏览器验收后启用 |
| G9 独立播放器 | 明确导入完整档，按真实路线只读回看 | 保留选帧规则，明确导入副本与只试玩的边界 | 可独立开发。同页交互、另存分支后置 |
| G10 联合诊断 | **从文档转为小功能**，一次 Web 命中可选返回树及属性 | 现有命中解析会丢弃附带的渲染结果 | 先于 G7 合并。不加多路径数组、日志或性能采集系统 |

**排期建议。** 引擎先做 G1/G2，工作台同一负责人做 G3/G5 和接管拒绝清理，两边并行。G6、G9 可独立合入。G8 可先做零写入测试，非零帧入口等 G2。诊断侧先实现 G10 的一次读取，G7 同时验证绘制时序，复用读取后再合并。G4 仅保留可复现实验。九项可开始开发不代表九项都能独立合并。

**复杂度上限。** 复用现有归档、事务、Session、播放身份、绘制和查询。保留现有档头与表，不引入新格式、后台扫描、持久历史索引、全局调度器、第二个播放器或公共会话 SDK。新状态只随相应操作、按压或历史实例存在。

<a id="proof"></a>

## 2. 影响开工判断的实验证据

### 2.1 六个子会话各自验证了什么

| 评审方向 | 复现与判定 | 证据边界 |
|---|---|---|
| 恢复（G1/G2） | 第 3 个录制帧的两笔 `2→3` 改为 `99→3`，末值不变。第 8 帧退两笔，从头或从第 2 帧恢复得 2，直装第 3 帧或更晚得 99。逐笔原型定位到第 3 帧 | 真实 SQLite、控制器和含纯输入的样本，Session 传输模拟 |
| 控制（G3/G5） | Chromium 拖到 4，三次输入一次松手，现状停录 0 次。结束回看后上一帧隐藏。临时改动在停录与绘制延迟时实现 `5→4→3`。原面板同档摘要刷新使续播从 1 次降到 0 次 | 真实 HTML、面板和浏览器操作，写库、绘制与续播用适配器 |
| 历史裁剪（G4） | 单笔、间歇四笔、持续四笔三组，精确边界逐步检查分别前移 0、32、960 次。批量写入会错过合格根 | 单路线、内存 SQLite、小状态。重开抽检，详见第 5 节 |
| 交接（G6） | 64 组浏览器对照。宽度 `400→800→400` 且无移动，旧建议把应写 3 的值留在 2。仅比较首尾又会把应为 0.6 的坐标写成 0.3 | 真实输入宿主、控制器及模板逻辑，展示和投递用适配器 |
| 诊断（G7/G10） | 1game 点击自动发现文字和颜色变化，退出码 7 并返回已提交帧 3。运动自动检查通过，显式检查发现 5 处几何差异。GodotAI 停录后请求展示返回 `not-parked` | 真实 1game CLI 与 GodotAI 控制器，联合采样用模拟原生回执 |
| 只试玩（G8） | 9 组对照。普通浏览零写入，复用接管准备进出各一次共多 4 条观测，修订和哈希改变。临时内存发布路径在正常及回退时均零改动 | 真实面板函数与原生 SQLite 档副本，运行与绘制用适配器 |

### 2.2 容量要分别验证落盘、重开与实时传输

用 GodotJS 4.6.1 无头驱动和临时 SavePointer 在一步写入 N 笔。接管后读取 `peekFrame(cursor-3)` 的值，作为新提交写入分支，再起原生进程重演。对照 1game 的提交日志、恢复载荷和 `travelToIndex`。两端比较的是回退值，GodotAI 此处未直接调用 1game 的撤销接口。

| 样本 | 当前 v9 详细模式或临时扩展的结果 | 1game 回退值 | Worker 在途量实验 |
|---|---|---|---|
| 128 × 2 KiB | 现有详细模式，重开 125 | 125 | 事件 275,797 B，空载与已占 512 KiB 均通过 |
| 129 × 2 KiB | 现有模式末值正确、明细缺失，拒绝严格直装。临时扩展重开 126 | 126 | 扩展事件 278,010 B，两种负载均通过 |
| 256 × 2 KiB | 临时扩展重开 253 | 253 | 549,021 B，空载通过，已占 512 KiB 时失败 |
| 256 × 4 KiB | 临时扩展重开 253，帧本身 1,044,682 B | 253 | 空载也在第 17 个事件超限，累计尝试至少 1,055,459 B |
| 257 笔小字段 | 超过实验上界，明细缺失，拒绝严格直装 | 254 | 未验证 |

Chromium 154 的真实归档 Worker、SQLite WASM 和 OPFS 将四个成功样本导入、导出、再导入，匹配读端的帧 ID、历史和结果一致。原读端拒绝全部三份扩展档。实时传输实验复用原生帧、实际控制器发射、Worker 分块和现有发送预算逻辑，人工设置初始在途量，尚未覆盖完整网站。

**决定。** 沿用 v7 的 64 笔、v8/v9 详细模式的 128 笔。实验枚举 `extended` 留在隔离样本。提高上限前须在释放草稿前同时计算笔数、帧编码、转义后分块、[在途量](../../../packages/engine/src/browser/dedicated/worker-runtime.ts#L379-L391)和写入批次。严格模式超限报告失败步和最后确认位置，不确认半帧。诊断模式可标明缺口。查询超限沿用分页。

<a id="history"></a>

## 3. G1、G2　可靠恢复每一笔提交

### 3.1 归档只维护一套提交语义

参照 [1game 提交日志](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/store-journal-capture.ts)。按 `archiveId + timeline + frameId` 确定实体位置，沿祖先路径读取。同一模拟步可能有多帧输入，一帧可有多笔提交，净变化为零也要保留真实提交。可见序号只用来导航。

1. **前态检查。** `storeCommits: []` 表示没有提交，末值须等于本路径前态。首帧比初始值，分支首帧比父切点，跨页带前驱。已裁根没有前驱时，只把可证明的起值当基线。缺字段表示明细未知，不能推断为空。普通追加和[分支首帧直写](../../../packages/engine/src/playtest/archive.ts#L1439-L1449)同事务校验，矛盾则拒写，原分支数及修订不变。
2. **旧档统一读法。** [审计](../../../packages/engine/src/playtest/archive.ts#L853-L870)、[单帧、分页及导出](../../../packages/engine/src/playtest/archive.ts#L1575-L1700)、[检查点与时间基线](../../../packages/engine/src/playtest/archive.ts#L1729-L1840)共用判断。遇伪空或缺口，从可信末值重新累计，不能确认末值则拒绝严格直装。按 32 帧倒查，跨页让出执行权，空帧验证但不计笔数。到有效基线、真实断点或 8,192 条、8 MiB 限额为止。超限如实标明覆盖范围，结果按提交顺序返回。
3. **兼容批次。** [先创建对象再改子字段](../../../packages/engine/src/playtest/game.ts#L937-L965)可能生成不能一次应用的 `operations`。新写端对跨批操作验算，不能重建精确末值则省略可选操作，保留真实提交和状态。旧档先走[原校验](../../../packages/engine/src/playtest/store-history.ts#L120-L138)。只有逐条顺序应用能精确还原各记录末值，才在本次安装副本剥离不兼容操作，并禁用依赖该操作的迁移。冲突仍拒绝。原文件和通用恢复校验不变。

### 3.2 明确核验范围，避免将帧末一致误报为逐笔一致

现有 [Session 发送](../../../packages/engine/src/playtest/session.ts#L475-L482)会移除提交明细，[逐帧比较](../../../packages/engine/src/playtest/game.ts#L1181-L1184)核对输入、Store 末值、效果、存档等字段。第 2 节的 `99→3` 样本表明，即使从头逐帧通过，也无法由此证明归档中每笔历史都等于原运行。

- 普通定位保留轻量路径。复用现有摘要说明安装起点、实际重演区间和核对字段。直装只说明检查点能安装，跳过的前缀未核验。依赖未核验历史时，不能对外保证中间值与原运行一致。恢复资格与证据范围分别给出。
- 首批在回归测试中逐笔对照真实运行与归档，按条数、顺序、状态比较，忽略墙钟时间。差异定位首个帧及 `storeCommits`。只要重演发现冲突，禁止沿冲突记录接管。
- 若需面向用户保证逐笔一致，只允许显式从合法起点重演时对实际覆盖段核对。复用现有分包预算，单帧过大或任一侧缺明细就报告该段未核验，要求该保证时拒绝放行。默认路径不传全量明细，不增加持久证明或新的全局校验服务。

### 3.3 统一时间边界和可退资格

固定步下，满足 `(当前模拟步 − 提交模拟步) × 1000 ≥ 窗口毫秒 × tickRate` 的最后一笔为基线。同一步多笔取最后一笔，基线不算可退笔数。纯输入不推进模拟时间，变步长按实际增量。将同一规则用于[结算](../../../packages/engine/src/playtest/game.ts#L1093-L1113)、[安装](../../../packages/engine/src/playtest/game.ts#L864-L867)、[历史裁剪](../../../packages/engine/src/playtest/store-history.ts#L169-L188)、归档查询与[资格判断](../../../packages/engine/src/playtest/game.ts#L220-L244)。

在 StoreHistory 保留一个连续历史起点索引，`-1` 表示自初始化完整覆盖。释放草稿前遇 `draft.historyGap` 或 `draft.commits === undefined` 时，保留诊断记录。若无本步末条或末条不符，就用当前真实末值补本步基线，即使与上一步值相同也要使用当前时间。起点移到该末条。移除头部时同步修正，失去初始化后下限为 0。安装成功按已校验的覆盖重建索引，失败不能污染原现场。

沿用初始化完整覆盖的既有例外。其他情况中，`commits` 看游标距连续基线的笔数，`durationMs` 看该基线是否覆盖截止点，`full` 要求自初始化无缺口。诊断模式保留原行为。按[恢复策略](../../../packages/engine/src/playtest/recovery.ts#L7-L74)，直装不足时从合法起点重演。缺前缀且原生物理无法还原时只读。

### 3.4 在改变输入与建支之前复验

保留[初始声明核对](../../../apps/playground/src/workbench/playtest-panel.ts#L2150-L2154)。重演效果已入队且现场停稳后记下位置、Store、宿主 KV 和待处理效果。[接管清理输入前](../../../packages/engine/src/playtest/game.ts#L2209-L2231)复验这些值及当前可退资格。普通接管允许未变化的合法效果，[显式建支](../../../packages/engine/src/playtest/game.ts#L1752-L1765)沿用更严格要求。沿用 `describe` 判定驱动能力，旧驱动不能复验时禁用严格接管。第 0 步用原 `record` 并核对初值和 KV。

- 明确拒绝且未分配采集身份、未接收新帧时，清除临时监听，保留画面与原因。不发结束命令，不建支。
- 普通接管未收到真实事件或新帧即取消，只撤销本次临时指针变化，保留原有效果。有真实事件则重建。手动分支和第 0 步结束回到 `live`，重新准备。
- 显式建支在[写入前预检](../../../apps/playground/src/workbench/playtest-panel.ts#L3995-L4022)。已持久化后现场变化则保留唯一分支并返回 `ready: false`。已接收新帧、断联或结果不明时废弃旧停帧，暂停后续写入，查原操作，禁止盲目重试。

<a id="control"></a>

## 4. G3、G5、G6　工作台与输入

### 4.1 连续后退要从真实界面可达

采用[现有面板控件](../../../apps/playground/src/workbench/playtest-panel.ts#L334-L413)与[停录方法](../../../apps/playground/src/workbench/playtest-panel.ts#L3846-L3924)。仅同一工作台串行处理，保留[宿主 API](../../../apps/playground/src/playground-api.ts#L767-L780)原有互斥。参照 [1game 定位时对待输入的处理](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/writable-replay-session.ts#L591-L657)。

1. 录制中与本次定位等待时，单独显示并启用可用的前后步按钮，明确提示首次操作会结束录制。不全局解除 `pending`。历史条在弹窗外，保留拖动预览，松手只更新选中目标。[“结束录制并回看”](../../../apps/playground/src/workbench/playtest-panel.ts#L1392-L1412)在有有效选择时显示并提交目标帧号。未选或收起历史时，仍默认回看最终确认尾帧。取消选择或仅预览不结束录制。首次相对步从实际尾帧计算，不从预览值计算。
2. 点击首项同步占用现有互斥状态，随后验证归档、路线、运行、采集代次与实体目标。非法请求不停录。沿用 [`endCapture(..., true)`](../../../packages/engine/src/playtest/session.ts#L271-L289)，只对已知结算或写入等待，在进度变化后有限重试。有未消费输入则保留原暂停状态和输入并结束这串操作，不替玩家推进。
3. 核对 `acceptedThrough = committedThrough = 驱动停步`。内部首项允许私有 `delta`，与精确地址互斥。在实际可见范围内从 `committedThrough + delta` 直接定位，避免先跳第 1 帧。后续点击用局部 Promise 逐次等待上次成功停帧，再调原定位方法。只合并相邻预览，保留每次单步。首次失败、换档或换线立即取消余项。
4. 精确帧按稳定 ID 复验。已裁掉则返回已写范围、`parked: null` 及原因。仅预览滑条可夹到新根，空录制不制造第 1 帧。停录前取消不动现场，停录发出后先核实原结果。驱动响应丢失查运行，落盘未确认查原写入。均不重复发起停录。已有确认位置时取消只丢后续操作。

### 4.2 续播只跟随仍有效的目标

[当前待播判断](../../../apps/playground/src/workbench/playtest-panel.ts#L2530-L2544)以 `summary === source` 限制续播。同档同线刷新摘要时对象会替换。保留原请求对象作为操作身份，改为核对档 ID、路线、目标帧 ID、当前运行和实际停帧。刷新后重新检查目标仍存在且可执行。改选、换线、换档、失败或取消立即清除待播，不能仅比较档 ID。

沿用 [`parkReplay` 后的播放逻辑](../../../apps/playground/src/workbench/playtest-panel.ts#L3420-L3498)，同目标只启动一次。面板与宿主共用 `replayId`，[准备和缓冲也可暂停](../../../apps/playground/src/workbench/playtest-panel.ts#L3540-L3555)，播放就绪后调速。旧 ID 或迟到回执不能覆盖新位置。浏览保留 0×、5×，同一时刻的输入逐帧可达。按原输入重演不跳步、不改物理增量。

### 4.3 只取消确已跨映射的旧鼠标按压

[输入宿主](../../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L318-L325)按下时记录归一化所用矩形的位置和尺寸。该次按压在其他矩形下采过移动就记住这一事实，后续移回不清除。仅发生缩放通知或开始交接不触发失效。

交接请求匹配且接收画布指针时，在 [`activate` 保留集合](../../../packages/engine/src/browser/dedicated/worker-input-samples.ts#L91-L140)中过滤同一 `pressId` 的旧按压。条件是已跨矩形移动，或确认时矩形仍不同。交给现有 `releasePointers` 取消一次，不向待处理队列塞样本。确认前真实松手不结算旧点击。等待中新按下、键盘及手柄保留，交接失败不影响正常拖动。取消本身不建支。

<a id="rest"></a>

## 5. 严格滚动、只试玩、独立播放与诊断

### 5.1 G4　保留严格录制，暂缓自动裁剪

[1game 裁剪](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/prefix-detach.ts#L66-L107)能将新根重建成一条完整状态，并重建 KV。单条完整状态不能保证还能再退 N 笔。GodotAI 现有[计数器](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-starter/Counter.ts#L10-L20)和[指针模板](../../../apps/playground/playtest-template-pointer/SavePointer.ts#L13-L20)均为 `diagnostic`，未提供严格项目的收益证据。

**反例与成本。** 固定 60 Hz，保留目标 600 步，时间窗口 10 秒，要求可退 3 笔。先写满 600 步，再写 960 步。新根没有前驱时，至少须在根内有 4 笔完整状态，第一笔作基线。每步一笔永远不满足。其余两组分别为每 30 步有一次四笔、其他步一笔，以及每步四笔。

- 逐步写入时，三组分别可裁 0、32、960 次。改为每次追加 32 步，只查精确边界，间歇组变为 0/30。候选步 `t−599` 总为奇数，四笔步总为偶数。
- 每批向前看 32 个候选，再完整验证保留段。间歇与全四笔均可裁 30/30，间歇组最多多留 29 步。三轮中位数折合每步 1.10、1.37 ms，单次批量写入 P95 为 57.55、70.47 ms。单笔组仍为 0/30。此处测量写入延迟，不能推算界面帧率。

**当前做法。** 严格项目需完整录制时使用 `retentionSeconds: 0`，不静默改变用户指定的保留范围。诊断模式沿用原行为。保留[驱动条件](../../../packages/engine/src/playtest/game.ts#L362-L370)和[归档条件](../../../packages/engine/src/playtest/archive.ts#L562-L571)。不增加隐藏前缀、每步写入契约、增量缓存或后台任务。

**重启开发条件。** 有真实严格项目，先按实际提交分布、批次和大小测可裁比例、最大多留量、空间与写入延迟。项目明确接受多留范围且有可执行上限，成本符合其录制要求，再考虑仅限固定步、无纯输入、`commits: N`、时钟可信且允许检查点接管和保留的场景。`durationMs`、`full` 继续关闭。没有合格根且将越过约定上限时，拒绝该次追加并停在最后确认位置。

若重启，在[原事务](../../../packages/engine/src/playtest/archive.ts#L2466-L2524)删除前校验所有受影响路线及每个保留位置，复用 G1/G2，包括已裁根未移动时的新增段和分支首帧。窗口 60 ms，第 2 步四笔、3–7 空、8 再四笔，第 6 步已经不能退三笔。只验根和尾会误放行。保留真实帧 ID，片段不夹带额外前缀。失败不改变修订及尾帧。

### 5.2 G8　只试玩须把运行存档和源档都隔离

参照 [1game 关闭录制时的 KV 用例](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/test/headless-player-kv.test.ts#L214-L274)。首版仅开放内置 SavePointer。进入前若正在录制直接拒绝，先于任何结束运行操作。保存原档、路线、实体帧。默认关闭，验证通过才开放。

1. 在[构造 Store](../../../packages/engine/src/playtest/game.ts#L529-L540)前使用独立内存 KV，注入初始值。打开[普通可见预览](../../../apps/playground/src/engine-preview.ts#L233-L250)。第 0 步直接用普通预览。非零帧用 `describe` 确认支持后发独立内部 `trial` 命令，旧驱动保持停帧。
2. [Session](../../../packages/engine/src/playtest/session.ts#L244-L249)核对来源和替换状态。[Worker](../../../packages/engine/src/browser/dedicated/worker-playtest.ts#L102-L118)要求当前普通预览已就绪且绘制确认，无采集、验证或替换。控制器核对模板、位置、时钟、G2 现场和未处理效果，成功转 `live` 等真实输入。沿用输入交接，不分配采集身份。
3. 进入和退出均走 [`seekInteractiveArchive`](../../../apps/playground/src/workbench/playtest-panel.ts#L2492-L2509)，检查点失败回退也传同一发布选项。为 `ReplayPublication` 加一个内部 `memoryOnly`，在 [`finishReplay`](../../../apps/playground/src/workbench/playtest-panel.ts#L1083-L1159)跳过 `note` 和 `saveProbe`，保留内存核验摘要。避开[显式恢复另写的观测](../../../apps/playground/src/workbench/playtest-panel.ts#L2435-L2482)。仅传只读数据库会触发写入错误。
4. 正常退出、取消或异常均销毁临时运行，按原帧重建。原目标失效则提示，不跳尾。正常存档 `snapshot`、`replace` 调用为零，采集身份、新录制帧、分支及观测增量为零。核对播放头、修订和源文件哈希不变。禁止为试玩导入持久副本。

### 5.3 G9　按明确意图导入完整档

通过 [`openFullArchive`](../../../packages/engine/src/playtest/browser-store.ts#L222-L226)校验文件类型与构建。只有显式导入才创建持久副本。复用[时间轴与反馈选帧](../../../apps/playground/src/playtest-bundle-player.ts#L121-L214)，按模拟时间分页，同刻可单步，初始档显示第 0 步。缺引擎时只看可读状态和反馈。

定位顺序为显式实体帧或反馈、[导入回执中的有效播放头](../../../packages/engine/src/playtest/archive-worker.ts#L376-L426)、当前活动路线可见尾帧。显式目标无效须报错。无有效目标时查 `branches(id)`，缺省 `activeTimeline` 可能代表正常原线，也可能是损坏。`needsRepair` 为真时提示选线或修复，不猜原线或列表首项。明确有效位置仍可只读。重启后不要把当前路线当成文件原播放头。交互和另存分支等 G2/G5/G8 通过后再评估。

### 5.4 G10 先补一次联合读取，G7 复用同一份采样逻辑

**G10。** [1game 选择器](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages-public/cli-1gameplay/src/frame/select-parser.ts#L206-L214)实测一条查询可组合运行态、事件、日志、性能、渲染、Store 与命中，用了两次恢复，其中日志和性能为空。GodotAI 先给 `frame plan` 的 Web `hit` 任务增加可选树和属性。未请求时保留旧回执。

- 在[现有命中入口](../../../apps/playground/src/playtest-cli.ts#L203-L219)确认停帧绘制后，一次 `gameProbe({runId, hit, tree, props, screenshot: false})` 取得命中和渲染样本。可选 Store 沿用同一停帧的 `readLiveStore`，`field: ""` 或 `"/player"` 取根或共同子树。区分缺失与 `null`，遵守[节点及字节预算](../../../packages/engine/src/playtest/live.ts#L55-L68)。
- [运行脚本](../../../scripts/playtest-run.mjs#L678-L688)与[归档任务](../../../scripts/playtest-archive.mjs#L470-L498)把树、属性和采样标识作为与 `hit` 并列的结果传递，避免被 `readPlaytestFrameHit` 丢弃。核对任务、构建、运行、路线、实体帧、修订、路径。无法证明同帧时标明缺失，身份冲突使该任务失败，不覆盖其他成功项。纯离线查询不启动引擎。

**G7。** 首版按需比较手动步进批次最后一个实际新增帧。复用[已有查询](../../../apps/playground/src/workbench/playtest-panel.ts#L3369-L3403)和[比较器](../../../apps/playground/src/workbench/playtest-render-comparison.ts#L29-L51)。[原生采样](../../../bridge/jsb_runtime_observation.cpp#L508-L558)首批只比较结构及 `visible`、`position`、`rotation`。

1. 原运行完成步进且暂停时，先确认目标步已绘制，停录前采样。只复用 G10 的树和属性查询。[状态采样](../../../packages/engine/src/browser/dedicated/worker-game-probe.ts#L43-L46)只有 `iteration`，改用不带命中的 `screenshot: true` 采样取得 `renderSerial`，并核对构建、运行、位置与视口。若无新增帧不比较。无法绑定同一帧时返回 `unavailable`，禁止拿任意后续画面补齐。
2. [当前回执](../../../scripts/playtest-run.mjs#L590-L616)的 `frameId` 可能是输入起点。在 [`appendAtHead` 提交](../../../packages/engine/src/playtest/archive.ts#L2875-L2886)后、同一写锁内，从 `live.frameTarget(timeline, committedThrough)` 和 `live.revision` 单独返回实际末帧 ID 和修订。旧档缺 ID 或修订则只报告比较不可用，保留已提交回执。按可验证位置独立重建并确认绘制。两个运行各验自身身份，用相同构建、视口、查询和树深。显式属性可超过树深。比较结果附在原提交结果上，失败不重发输入。
3. 在可比范围内有确定差异报 `mismatch`，必要字段缺失、截断或采样范围不一致且不能判定时为 `unavailable`，证据完整且一致才为 `match`。文字、颜色、全面几何、每次输入自动检查及真实日志性能采集保留为后续差距。

<a id="test"></a>

## 6. 验收、发布与撤回

### 6.1 交付用例

先将反例加入现有[归档](../../../packages/engine/test/playtest-archive-storage.test.mjs)、[停帧](../../../packages/engine/test/playtest-reposition.test.mjs)、[宿主](../../../apps/playground/scripts/playground-api.test.mjs)及浏览器用例，再改实现。下表是合入条件，扩容、G4 和复杂物理只约束各自的后续放行。

| 用例 | 工作项 | 通过条件 |
|---|---|---|
| T01 | G1 | 覆盖 64、65、128、129、256、257 笔和大字段。按模式保留或明确报限。嵌套创建、普通更新、可顺序重建旧档和真实冲突均验安装及回退值 |
| T02 | G1、G2 | 第 3 帧 `99→3`、多一笔、缺明细分别验帧末和逐笔结果。40 ms 窗口、末值 `1,2,2,4,5,6`、第 2 帧伪空时退三得 2。9、10、11 秒和 603、615、627 步比较直装与重演。8,193 和 16,387 个同刻空输入不吞掉有效历史，不跨真断点 |
| T03 | G1 | 真实 Worker 测空载、512 KiB 在途、转义膨胀、慢写、写满、中断及回执丢失。半帧不确认，错误显示最后确认位置 |
| T04 | G1、G4 | v1、v2、v7、v8、v9 伪空一致。切点 0 和 1 的矛盾分支首帧拒写，修订和其他路线不变。旧读端明确拒绝扩展档 |
| T05 | G3 | 真实按钮在停录和绘制等待中均可操作。尾帧 5 连退到 2，第 6 帧在途则到 3。混合操作 `5→4→1→2→3`，停录一次。滑条预览不提交 |
| T06 | G3、G5 | 面板和宿主互斥。待松键只消费一次。覆盖早晚取消、驱动与落盘两种未确认、裁剪、空录制、换档和换线 |
| T07 | G3、G5 | 定位第 8 步阻塞后只续播一次 9–60。同档同线摘要刷新保留待播，改选作废。准备及缓冲可暂停、播放后可调速，旧 ID 失效 |
| T08 | G2、G5 | 同刻输入逐帧可达。倍率不改变物理增量。初始档、单帧、末帧和已裁档按真实范围定位 |
| T09 | G2 | 初始或停稳后 KV 变化拒绝。合法效果保留，新增效果拒绝。断点后退一得 11、退二拒绝。60 Hz、10 秒窗口，第 15 步三笔、第 614 和 615 步各一笔，截止基线取第 15 步末笔，只能退两笔。空接管取消可重试，已写分支不重复，旧驱动禁止严格建支 |
| T10 | G4 | 复现三种分布与批次错位。重启前覆盖第 6 步过期、三路线删父提升、分支首帧、片段、重开和失败回滚。各保留位置实际撤销与 KV 对照 |
| T11 | G2 | 按构建验证跳跃、平台、滚动、接触、关节与 Jolt 的停帧、下一步及后续轨迹。缺证据走合法重演或只读 |
| T12 | G6 | 缩放往返有无移动、同尺寸平移、失焦、拒绝、48 个待处理移动、松手重按和换宿主均无重复点击或取消。原线 3、分支 4 |
| T13 | G7 | 主档末帧与起点 ID 不同。原运行绘制缺失、错误视口、树深不一致、截断均不得伪报一致。验证层序、可见性、深度外旋转和无新增帧，差异不重发输入 |
| T14 | G10 | 一次探针取命中、树和属性，在同一停帧读根或子树。覆盖缺失与空值、4,096/4,097 节点、字节超限、错帧、旧修订、部分失败和离线零启动 |
| T15 | G8、G9 | 试玩进入、回退、取消和异常退出均零写入。绘制前、替换中、录制与验证均拒绝。独立导入验证原线缺省、分支活动、损坏路线、显式错误位置、跨端重开 |
| T16 | 全部 | 首批贯通录制至分支重开。分测定位、写入和历史展开。G4 另跑 36,000 步与长期无合格根样本。异常退出不发布未确认位置 |

### 6.2 复跑与启用条件

本轮基线共 **1,242 项通过**。GodotAI 引擎 459、工作台 572，1game 录制 47、CLI 146、四个示例 18。独立实验不重复计数。这些结果覆盖现有代码，尚未对新方案完成全流程验收。

以下从两个仓库的共同父目录运行，使用 Node 24、已安装依赖和匹配产物。实现改动后先在 GodotAI 执行 `pnpm --filter @godot-js/engine test` 重建并测试。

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

实施后在 GodotAI 根目录，使用匹配的 Full/debug 站点跑现有浏览器流程，再补上表的新增场景。现有滚动测试不覆盖 T10。

```bash
set -eu
: "${FULL:?请设置站点目录}" "${OUT:?请设置新的结果目录}" "${RECORD:?请指定匹配的模板录制档}"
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

**放行。** 先合 G1/G2 的读写修复和拒绝处理，再启用 G3/G5。G6、G9、G10 独立验收。G7 先证明原运行与重建各自绑定正确绘制，再开放比较。G8 要求真实浏览器全程零写入。G4 未满足第 5.1 节条件前保持关闭。沿用[本地交付验证](../../playtest.zh-CN.md#本地交付验证)的实验目标，热定位 P95 ≤ 50 ms，松手至绘制 P95 ≤ 100 ms。按复用、新建、重演分别报告样本数、P50/P95、回退和失败。另测在途字节、写入确认、展开内存与裁剪成本。

**撤回。** 出现回退值不符、重复消费、错误建支或源档污染，停止对应入口，先核对在途写入，保留原档和匹配读端。诊断不可用不撤销已成功的输入。停止裁剪只能阻止后续删除。本轮未重建完整 Full/debug 网站，真实浏览器输入到引擎绘制的联测、复杂物理、长时性能及异机交付仍待实施后验证。
