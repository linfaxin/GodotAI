# GodotAI Store 回放对齐 1game · 第七版实施方案

**建议现在开工。** 10 个工作项都可安排任务，其中 9 项按下表限定范围开发，G4 只补普通滚动回归测试。十项原始目标尚不能全部按完整功能开工。严格跨裁剪撤销、容量扩展、通用试玩、复杂物理直接恢复和首绘一致性仍有独立限制。

首批让玩家在录制中连续后退，沿原输入续播，暂停后接管，重开时能还原两条路线。验收时第 5 帧已确认，第 6 帧正在写。连按三次后退，等第 6 帧确认后只停录一次，依次停在 5、4、3。若第 6 帧也是新分支首写，三次定位都属于新分支，即使帧数据来自共享前缀。重开核对两条路线各自的 Store、KV、输入和可撤销历史。

基线已拉取并核对至 [GodotAI 5ac6faa8](https://github.com/linfaxin/GodotAI/tree/5ac6faa8a35572d5b1b856e121159e825d8c1839) 和 [1game-engine 2b3f78a5](https://github.com/1GameEngine/1game-engine/tree/2b3f78a55ee12966eade967935a44027d292a505) 的 `origin/main`。本稿沿用[第六版](store-replay-alignment-delivery.zh-CN.md)的 G1–G10、T01–T16，独立说明范围、做法和验收。六个子会话分别验证历史、滚动、控制、试玩、播放器与渲染，另交叉验证传输和 CLI。原型均在隔离环境运行，尚未改动产品代码。

[开工与修订](#scope) · [验证依据](#proof) · [历史和恢复](#history) · [交互和试玩](#interaction) · [播放器和诊断](#tools) · [验收和发布](#release)

<a id="scope"></a>

## 1. 开工清单与第六版修订

| 项目 | 本轮要交付的结果 | 相对第六版的决定 | 依赖与边界 |
|---|---|---|---|
| G1 提交历史 | 修正前态、空帧和稀疏历史，保留可还原的操作 | 同一草稿顺序验算，去掉新构建的写端剥离。补事件数耗尽反例 | 保持现有容量。129 笔以上仍有差距 |
| G2 恢复与接管 | 对同一帧统一窗口与接管资格，现场变化拒绝 | 新旧构建分别处理，旧档无前缀时不能指望从头重演 | 与 G1 并行，合并前共测。未知物理现场只读 |
| G3 连续定位 | 面板连续单步和选帧回看只停录一次 | 首写时跟随确认的新分支，用户主动改选才取消 | 与 G5 共同修改面板。宿主并发互斥不变 |
| G4 滚动保留 | **只补回归**，验证新根、可退笔数、接管和分支重开 | 两边单笔样本在新根行为一致，撤回新增裁剪算法的排期 | 诊断滚动照常可用，严格窗口保留原限制 |
| G5 播放控制 | 面板和宿主可接续同一次播放 | 准备停帧后释放互斥，再调用已有续播。校正两处对象引用判断 | 依赖 G3 确认位置，保留初始帧专用路径 |
| G6 鼠标交接 | 旧按压跨映射才取消，等待中新按压继续有效 | 保留原小范围方案，录制交接和普通试玩分开测试 | 独立开发。多视口、触摸和完整手势归属后置 |
| G7 渲染比较 | 手动步进后，按需比较当前停步场景与同帧重建场景 | 解除对 G10 的依赖，删掉默认截图要求 | 只比较结构和支持的属性，首绘、文字、颜色、完整几何后置 |
| G8 只试玩 | SavePointer 模板从停帧进入独立内存试玩，退出回原帧 | 保留非零帧内部命令，准备期屏蔽输入，放行后用普通预览输入 | 先做隔离，依赖 G2。失焦和零写入验收前关闭 |
| G9 独立播放器 | 显式导入完整档，按目标只读回看 | 切档前校验目标，重开绑定具体副本，复用完整播放器资源 | 可独立开发。互动、反馈写入和分支导出后置 |
| G10 联合诊断 | 一项 Web 任务同时取命中、树、属性和可选 Store | 旧端会忽略附加字段，改用明确的任务名 | 复用原命中执行路径。无跨任务缓存和新采集系统 |

**开工顺序。** 引擎并行做 G1/G2，工作台由同一负责人完成 G3/G5 与接管失败清理。G4 回归、G6、G9 可独立合入。G7、G10 同在 CLI，分别实现采样比较和任务解析，协调共用脚本的合并顺序即可。G8 先验证不写源档和正常存档，再接入 G2。首批不等待配套功能。

**明确删减。** 不改档头、表和存档格式，不做自动升级、永久历史索引、后台扫描、全局调度器、第二个播放器或公共会话 SDK。增加的状态只在当前操作、按压或历史实例内有效。沿用现有 Worker、SQLite 事务、稳定帧 ID 和运行身份。两种引擎分别使用自己的档案格式。

<a id="proof"></a>

## 2. 改变方案的复现实验

| 核验点 | 实际结果 | 适用范围 |
|---|---|---|
| 同帧提交与旧片段 | 第 2 帧先创建对象或数组再写子字段。无前缀旧片段可通过文件校验，直装第 3 帧和退回根第 2 帧均失败。改为草稿内顺序验算，六组合规样本恢复及再装成功，两组错误末值仍拒绝 | 真实控制器和 SQLite，隔离修改另跑 77 项回归。未换掉旧档绑定的运行时 |
| 普通滚动 | 两边都裁到第 5 步，重开 5、6、8 分别可退 0、1、3 笔。根上接管后写 105 并重开，GodotAI 原线第 6 步仍为 6 | 原版 1game 会话、SQL.js，原版 GodotAI 控制器、SQLite。测试宿主，窗口不同，只比较裁后行为 |
| 定位与续播 | 父线 5 接管，首写 6 在途。锁死父线只停在子线 5，改跟确认结果得子线 `5→4→3`。续播嵌套执行零读取即 `busy`，摘要刷新时第二处检查又会报 `not_ready` | 8 组点击与 4 组续播对照。Chromium、面板、录制与队列真实，存储、驱动及绘制用适配器 |
| 停步与绘制 | 第 2 步确认时绘制计数仍为零。录制端再绘两次仍无首绘凭据，恢复端有。模拟同一步位置变化，早采一致、晚采不一致，普通截图也受影响 | 真实 Session、Worker 逻辑与控制器，模拟绘制时序和属性变化 |
| 试玩输入 | 手动接管立刻结束仍分配 1 个采集身份，无新输入已从第 3 步走到 5。临时试玩入口保持在 3，收到新点击后 KV 从 2 到 3。恢复前误按使定位失败 | Chromium 可信点击、真实输入宿主和模板逻辑。DOM 到 Godot 事件和时钟用适配器 |
| 完整档导入 | 先导入 A 再报错帧，当前档已从 B 换成 A，副本数 1→2。预检后四种失败均保留 B 和原 1 份副本。按反馈链接重开指定 B 却得到 A，按副本精确重开得到 B | Chromium 154、归档 Worker、SQLite WASM、OPFS 和真实文件。预检改动只在实验构建 |
| 传输与诊断 | 当前容量内也能出现完整帧已送达、步进回执未送达。旧 CLI 面对附加渲染参数会报成功但不返回渲染结果 | 实际控制器及发送预算逻辑，人工设置在途量。真实 CLI 计划和 SQLite，运行核验回执模拟 |

这些实验能确定开发边界。完整 Web 运行、复杂物理、真实失焦顺序和长时性能仍须在实施后验证。

<a id="history"></a>

## 3. 历史、接管与滚动

### 3.1 G1　以真实提交为单位，保留有效操作

参照 [1game 提交日志](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/store-journal-capture.ts)。`archiveId + timeline + frameId` 确定位置，沿祖先路径取帧。一模拟步可有多个输入帧，一帧可有多笔提交，写后又改回的过程仍能逐笔撤销。

1. `storeCommits: []` 必须与路径前态相符，缺字段表示未知。第一帧对初始值，分支首帧对父切点，分页带前驱。已裁根只从可证明的状态起算。普通追加及[直写分支首帧](../../../packages/engine/src/playtest/archive.ts#L1439-L1449)均在事务内拒绝矛盾记录。失败保持原修订、尾帧和分支数。
2. [审计](../../../packages/engine/src/playtest/archive.ts#L853-L870)、[分页及导出](../../../packages/engine/src/playtest/archive.ts#L1575-L1700)和[恢复历史](../../../packages/engine/src/playtest/archive.ts#L1729-L1840)共用前态判断。旧档遇伪空或明细缺口，从可信末值重新累计。没有可信末值就拒绝严格直装。恢复按 32 帧倒查，异步路径批间让出执行权，空帧核对但不计提交。到有效基线、断点或 8,192 条、8 MiB 限额为止，按正序交付并标明覆盖。
3. **新构建只修一处操作应用。** [`applyStoreOperations`](../../../packages/engine/src/playtest/store.ts#L326-L354)当前先用固定前态验证所有路径，先建父对象再写子项会误拒。当 `before === base` 时，在已有草稿中逐条检查路径、数组约束并立即应用，让后项能看到前项。保留根替换限制、[末值精确核对和异初值迁移检查](../../../packages/engine/src/playtest/store-history.ts#L116-L165)。保留原操作，不给每次写入再加一次恢复演算。
4. **旧构建按现有能力回退。** [归档绑定原构建](../../../apps/playground/src/workbench/playtest-panel.ts#L948-L964)。能从合法前缀重演就重演，无前缀又无法安装时只读并提示原因。若后续必须恢复这类无前缀旧片段，仅对已确认的顺序兼容问题，在安装副本上逐条还原并比对每笔末值，通过后才可移除该笔可选操作，禁用依赖它的迁移。首批不加旧档改写或通用修复器。

### 3.2 核验和传输各有独立边界

[Session](../../../packages/engine/src/playtest/session.ts#L475-L482)在发送重演源时去掉提交明细，[现有比较](../../../packages/engine/src/playtest/game.ts#L1181-L1184)核对帧末等字段。把第 3 帧中间值从 `2→3` 改成 `99→3`，第 8 帧退两笔，从头重演得 2，直接安装第 3 帧或更晚得 99。普通定位沿用现有消息，摘要区分安装点和实际逐帧核对区间。直装跳过的前缀及缺明细区间不能声称逐笔核验。回归测试按条数、顺序、状态逐笔比较，忽略墙钟时间。明确发现冲突则拒绝依赖冲突记录的接管。

默认保留 v7 的 64 笔和 v8/v9 详细模式的 128 笔。v9 单步写 129 笔，末值可达 129 但无明细。1game 对照可退三笔到 126。前轮临时扩展虽能重开，旧读端拒绝该档。首批保持格式，单独记录容量差距。

本轮在现有上限内复现了在途事件数量的影响。用原版控制器、[分块](../../../packages/engine/src/playtest/game.ts#L1313-L1333)、Worker 和接收器，设置 25,000 B 在途量，单个手动步写 128 笔，每笔替换 2 KiB 字段。沿用[默认上限](../../../packages/engine/src/browser/dedicated/worker-protocol.ts#L15-L19)与[发送判断](../../../packages/engine/src/browser/dedicated/worker-runtime.ts#L379-L391)。

| 预先在途事件 | 接收器得到的结果 | 处理要求 |
|---|---|---|
| 57 | 5 个分块、完整帧及步进确认均到达 | 仍以实际落盘确认为准 |
| 58 | 完整帧已重组，`capture-step` 回执缺失 | 查询原操作和已写位置，不重发输入 |
| 59 | 只有分块，完整帧、拒绝和结束通知均未送达 | 不确认半帧，超时不能推断已经安全停录 |

**首批仅补失败处理和测试。** 继续区分驱动、接收、落盘三个结果。已落盘则保留，结果不明时停止发起后续操作，能核实原运行与原写入才继续，否则显示最后确认位置与未确认范围。不要假定还能发出错误通知。以后扩容先证明笔数、编码、转义后分块、在途字节、事件槽位及最终回执都能容纳。无需新增重试服务。

### 3.3 G2　统一可退窗口与接管前复验

- **同一截止点。** 固定步选满足 `(当前模拟步 − 提交模拟步) × 1000 ≥ 窗口毫秒 × tickRate` 的最后一笔作基线。同一步取最末笔，基线不算可退笔数。纯输入不推进模拟时钟，变步长用实际增量。[结算](../../../packages/engine/src/playtest/game.ts#L1093-L1113)、[裁剪](../../../packages/engine/src/playtest/store-history.ts#L169-L188)、安装和[资格判断](../../../packages/engine/src/playtest/game.ts#L220-L244)共用该规则。
- **连续起点。** StoreHistory 仅需一个私有索引，`-1` 表示从初始化完整覆盖。遇 `historyGap` 或 `commits === undefined`，保留诊断记录。无本步末条或末条不符时以真实末值补本步基线，值相同也用本步时间。起点移到该末条，裁头时同步修正，失去初始化后下限为 0。安装按覆盖信息重建，验证失败不改原现场。
- **恢复路径。** 保留完整初始化的现有例外。其余场景下，`commits` 看游标距连续基线的笔数，`durationMs` 看能否覆盖截止点，`full` 要求自初始化无缺口。诊断项目保留原行为。按[已有恢复策略](../../../packages/engine/src/playtest/recovery.ts#L7-L74)优先安装合格检查点，再尝试合法前缀重演，均不可行则只读。
- **复验时机。** 现有初始声明检查保留。重演效果入队、现场停稳后记录位置、Store、宿主 KV 与待处理效果。在[改变输入前](../../../packages/engine/src/playtest/game.ts#L2209-L2231)核对这些值和当前可退资格。普通接管可保留未变化的合法效果，显式建支沿用更严格检查。第 0 步按原 `record` 核对初值与 KV。旧驱动经 `describe` 无法证明复验能力时禁用严格接管。
- **失败与取消。** 明确拒绝且没分配身份、没收新帧时清监听，保留画面和原因。普通空接管取消只撤销自己的临时指针变化，真实事件已到则重新准备。显式建支在[写前预检](../../../apps/playground/src/workbench/playtest-panel.ts#L3995-L4022)，落盘后现场变化返回唯一分支和 `ready: false`。断联或接收结果不明时停写，先核实原操作。

### 3.4 G4　用回归验证现有滚动，不新增裁剪算法

[1game 裁剪](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/prefix-detach.ts#L66-L107)可把新根重建成一条完整状态。GodotAI 沿用[诊断滚动条件](../../../packages/engine/src/playtest/game.ts#L362-L370)与[归档限制](../../../packages/engine/src/playtest/archive.ts#L562-L571)。回归样本每步一笔。1game 每步 16 ms，窗口 50 ms，录至 8。GodotAI 开启 `diagnostic`、`checkpointTakeover`、`checkpointRetention`，窗口 64 步，录至 68。对比第 2 节结果，合入时还须验证第 4 步不可访问、覆盖显示 `partial/retention`、分支共享前缀和 KV。

**严格撤销仍暂缓。** 若要求新根继续能退三笔，没有前驱时至少要有四笔完整状态。上轮单笔样本连续 960 步无合格根。扩大候选搜索也不能解决。需要完整记录时明确选择 `retentionSeconds: 0`，不擅自改动保留范围。重启条件是有真实严格项目、可接受的多留量及容量上限，并能逐个验证每条受影响路线的所有保留位置和写入成本。仅验根尾会遗漏中间过期。现阶段不保留隐藏前缀，不放宽全局资格。

<a id="interaction"></a>

## 4. 录制控制、输入和只试玩

### 4.1 G3　用一次停录完成连续定位

1. 保留[现有历史条](../../../apps/playground/src/workbench/playtest-panel.ts#L334-L413)。拖动和松手只预览已确认帧。有效选择由[结束录制并回看](../../../apps/playground/src/workbench/playtest-panel.ts#L1392-L1412)显示并提交，未选或收起历史则回最终确认尾帧。录制中及本次等待时仅启用可用的前后步按钮，首次点击提示将结束录制，其他互斥保持。
2. 第一项同步占用面板操作，核对归档、运行、采集身份、路线与目标，非法目标不停录。复用[停录定位](../../../apps/playground/src/workbench/playtest-panel.ts#L3846-L3924)和 [`endCapture(..., true)`](../../../packages/engine/src/playtest/session.ts#L271-L289)。只对可确认的结算或写入进度有限重试。存在尚未消费的输入时保留现场、暂停状态及输入，结束本串操作，不能代玩家推进。
3. 核对 `acceptedThrough = committedThrough = 驱动停步`。首个相对操作只在内部增加与精确地址互斥的 `delta`，从 `committedThrough + delta` 在可见范围直接定位，不先跳第 1 帧。后续按上一成功停帧串行调用原单步方法，局部 Promise 即可。可合并预览，不能合并单步。
4. **跟随本次首写，不跟随用户改选。** 第一帧写入可能新建子线。只允许同一录制的首写与停录回执确认目的路线，再按该路线和 `parked` 执行后续操作。共享帧按稳定 ID 验证。主动换档、改选或取消使本次请求失效，即便切回也不复活。同档同线摘要刷新可继续。
5. 停录前取消不改现场。停录已发出时核实原结果，不重发。失败、结果不明或目标已裁则结束后续定位。已裁精确目标保留已写范围，返回 `parked: null` 及原因，只有预览滑条可调整到新根。空录制不制造第 1 帧。已有停帧才取消时保留该位置。旧宿主的并发请求沿用原互斥。

### 4.2 G5　准备和播放分两步，共用一个播放身份

[面板入口](../../../apps/playground/src/workbench/playtest-panel.ts#L2684-L2725)当前有独立续播路径。[宿主续播](../../../apps/playground/src/workbench/playtest-panel.ts#L3420-L3498)已能分配 `replayId`。对非零帧，面板只在 `runOperation` 内将只读画面准备成可执行停帧。释放 `pending` 后复核请求有效性，直接调用 `resumeReplay`，不在占用同一互斥时再次入队。已停稳的帧直接走后一步。第 0 步仍走原初始路径。

[定位完成](../../../apps/playground/src/workbench/playtest-panel.ts#L2530-L2544)和[续播读帧](../../../apps/playground/src/workbench/playtest-panel.ts#L2632-L2645)两处均要处理同档摘要替换。核对本次请求、档 ID、路线、运行与会话、停帧和原尾帧 ID。摘要更新时最多重新核对一次，身份不一致、再次变化或取消就退出。禁止全局删除对象引用检查。每次只发布一个新播放 ID，旧 ID 和迟到回执失效。准备、缓冲可暂停，就绪后两端可调速。浏览保留 0×、5×，同刻输入可单步，原输入核验不改物理步长。

### 4.3 G6　只过滤失效的旧鼠标按压

[输入宿主](../../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L50-L72)按下时保存归一化所用画布矩形。旧按压在另一矩形下采过移动，就记到该按压结束。仅缩放通知或交接开始不使它失效。请求匹配且新运行接收画布指针时，在 [`activate`](../../../packages/engine/src/browser/dedicated/worker-input-samples.ts#L91-L140) 过滤同一 `pressId` 下跨矩形移动过、或确认时矩形仍不同的旧按压。

取消只走既有 `releasePointers` 一次，不在队列附加样本。确认前已松手不结算旧点击。等待中新按下、键盘及手柄保留，交接失败不影响正常拖动。宽度 `400→800→400` 没有移动时保留。若在 800 时采过 x=240 的移动，不把 0.3 当作回到 400 后的 0.6。

### 4.4 G8　只试玩仅开放 SavePointer

[模板](../../../apps/playground/playtest-template-pointer/SavePointer.ts#L8-L34)使用内存 KV。只开放可证明隔离的模板。正在录制先拒绝，不结束原运行。保存原档、路线和稳定帧 ID。以下三道检查缺一则关闭入口。

- **源档不写。** 进入和退出都走 [`seekInteractiveArchive`](../../../apps/playground/src/workbench/playtest-panel.ts#L2492-L2509)，沿检查点失败回退传递同一 `ReplayPublication.memoryOnly`。在 [`finishReplay`](../../../apps/playground/src/workbench/playtest-panel.ts#L1083-L1159) 跳过 `note` 和 `saveProbe`，避开显式恢复另写的 `noteCheckpoint`。核验摘要只留内存。已有接管准备进出一次会新增 4 条观测。仅以只读模式打开数据库仍将触发写入错误。
- **正常存档不接入。** 构造 Store 前绑定独立内存 KV 并注入初值。第 0 步用普通预览。非零帧复用 `describe` 声明一个内部 `trial` 命令，旧驱动保持停帧。Session 复验来源及替换，[Worker](../../../packages/engine/src/browser/dedicated/worker-playtest.ts#L102-L118)要求当前普通预览已就绪、绘制确认、无录制、验证或替换。控制器复验模板、位置、时钟、G2 资格及无待处理效果，成功后才进入等待用户输入的实时模式。不能通过接管再取消模拟试玩。
- **输入有明确起点。** 初始化至确认前隔离试玩画布输入，防止误按提前进入 `live`。失败回原帧，不自动回到开局试玩。确认后释放旧指针与按键，等普通预览的[新输入](../../../apps/playground/playtest-template-pointer/SavePointer.ts#L64-L87)，不走依赖采集身份的物理输入批次。失焦须覆盖[宿主合成松手](../../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L108-L138)在前和原生取消在前两种顺序。在普通预览中验证按下未松手时失焦，KV 应保持 2。若宿主先发松手导致写成 3，优先在该试玩路径先取消旧手势再交还焦点，验证通过前暂不启用。

退出、取消或异常时销毁临时预览，按原帧重建。目标失效明确提示，不跳尾。正常存档 `snapshot`、`replace` 均零调用，采集身份、录制帧、分支、观测增量均为零，源档哈希、修订及播放头不变。不导入持久副本。

<a id="tools"></a>

## 5. 独立播放器与联合诊断

### 5.1 G9　完整档导入必须先校验、再切换

当前 [`bundle-replay`](../../../scripts/playtest-archive.mjs#L125-L174) 面向反馈片段。实测无反馈时打包失败，产物也缺归档 Worker 与 SQLite。复用 `bundle-player` 的运行资源和[原时间轴](../../../apps/playground/src/playtest-bundle-player.ts#L121-L214)，在具备完整资源的播放器提供显式导入。保留轻量反馈包原行为。

1. 给 [`openFullArchive`](../../../packages/engine/src/playtest/browser-store.ts#L218-L226) 增加可选目标，复用已有地址结构。只在用户显式导入时建立副本。在 [Worker 的完整档分支](../../../packages/engine/src/playtest/archive-worker.ts#L376-L426)先检查档案类型和预期构建，再复用 `selectFrame` 或 `feedbackById` 解析目标。不能在通用 `selection` 分支提前返回而跳过完整档校验。验证录制身份、选帧与资源完整性后才允许 `switchArchive`。失败清理暂存，当前档和持久文件数不变。
2. 显式实体帧或反馈优先，无效就报错。未指定时优先使用导入回执的有效 `target`，它可能来自文件播放头，也可能是活动路线尾帧。缺失再查 `branches(id)`。缺省活动路线且 `needsRepair` 为真时要求选线或修复，其余按实际活动路线取可见尾帧。禁止猜列表第一项。第 0 步可看，同刻帧可单步。
3. 多个副本可共享相同录制、帧和反馈 ID。非零帧确定副本后用 [`reopenFrame`](../../../packages/engine/src/playtest/browser-store.ts#L198-L210) 传入副本名、路线、帧 ID 和可选反馈 ID。`reopenFeedbackLink` 可能优先选当前副本。初始帧不经此接口，用 `reopen(name)` 后按路线调用 `frameTarget` 取第 0 步并核实可见范围。导入时副本的原播放头被清除，重启以明确选择为准。只读回看不提供接管、写反馈、另存分支。原文件不变。

### 5.2 G7　比较已停步场景，首绘保证单独验收

[1game 检查](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages-public/cli-1gameplay/src/runtime/check-render.ts#L289-L321)对比原始投影与重建投影。GodotAI 复用[场景采样](../../../apps/playground/src/workbench/playtest-panel.ts#L3369-L3403)和[比较器](../../../apps/playground/src/workbench/playtest-render-comparison.ts#L9-L51)。首版只在明确请求时比较一次手动步进批次最后一个实际新增帧。

1. 步进确认后、停录前采原运行。校对请求、采集身份、实际步、构建、运行和视口，采样前后目标须稳定。手动步进完成时 `capturePaused` 可能为假，不能只靠该字段判定。无新增帧跳过，原运行已丢失或步进未确认则不可用。`screenshot: false` 只承诺当前停步采样，不声称画面首绘一致。
2. [当前返回的 `frameId`](../../../scripts/playtest-run.mjs#L590-L616) 可能是输入起点。在 `appendAtHead` 成功后、同一写锁内，另取 `live.frameTarget(timeline, committedThrough)` 和 `live.revision`，绑定实际末帧与修订。按此位置独立重建，核对各自运行身份和相同构建、视口、树深及显式查询。比较失败仍保留已提交结果，禁止重发输入。
3. 首批比较结构、层序和[已支持属性](../../../bridge/jsb_runtime_observation.cpp#L508-L558) `visible`、`position`、`rotation`。显式属性可超出树深。可比范围内发现明确差异报 `mismatch`，缺必要字段、截断或无法绑定时报 `unavailable`，完整且一致才报 `match`。不能用两次重建代替原运行。
4. 首绘单独后置。[现有探针](../../../packages/engine/src/browser/dedicated/worker-playtest.ts#L80-L93)在手动录制确认时不产生首绘凭据。若要求首绘，需提前绑定请求、录制身份、实际停止步和首次绘制序号。`until` 提前结束或目标不符必须拒判。仅加截图仍不能证明首绘。

### 5.3 G10　旧端应明确拒绝新任务

[当前混合计划](../../../scripts/playtest-archive.mjs#L461-L508)会忽略普通 `hit` 上额外的渲染字段。普通与 `1game` 兼容模式共 14 组对照，正确及错误的附加参数都可返回成功却没有结果。建议只在 CLI 增加命名任务 `hit-render`。旧端按未知操作拒绝，旧 `hit` 格式与原生路径不变。

**拟议的 Web 任务示例**

```json
{"taskId":"button","op":"hit-render","at":{"timeline":"original","step":3},"point":{"x":0.5,"y":0.5},"field":"/count","render":{"tree":{"depth":4},"props":[{"path":"/root/Button","property":"visible"}]}}
```

- 在 `frame plan` 分派及 `mixedFramePlan` 识别该操作，沿用命名任务的唯一 ID、修订和位置预检。复用[探针参数校验](../../../packages/engine/src/browser/dedicated/worker-game-probe.ts#L81-L119)，非法参数在启动前拒绝。单任务一次恢复，确认停帧后用 `gameProbe({runId, hit, tree, props, screenshot: false})` 一次取命中、树及属性。可选 Store 在同一停帧沿用 [`readLiveStore`](../../../apps/playground/src/playtest-cli.ts#L203-L219)，`field: ""` 可取根，受[现有预算](../../../packages/engine/src/playtest/live.ts#L55-L68)约束。
- [运行脚本](../../../scripts/playtest-run.mjs#L678-L688)将 `render` 和 `runtimeStore` 与 `hit` 并列返回，避免被命中解析丢弃。校对构建、运行、归档修订、路线、帧、命中点、属性和路径。缺联合结果或身份不符只使该项失败，保留离线项和其他成功项。缺失值与 `null` 区分。纯离线查询不启动引擎。
- 隔离原型 7 组通过，包括有效回执、漏项、旧运行、命中不符、非法深度、错步和旧任务。命中不符的样本是两份回执中目标不同。只验证了 CLI 聚合与 Worker 解析，实际请求坐标和 Web 命中点对应关系仍须联测。跨任务合并、多路径、日志和性能采集保留为后续差距。

<a id="release"></a>

## 6. 验收、发布和撤回

### 6.1 开发完成的判定

先把反例加入[归档](../../../packages/engine/test/playtest-archive-storage.test.mjs)、[停帧](../../../packages/engine/test/playtest-reposition.test.mjs)、[命中与归档输出](../../../packages/engine/test/playtest-record-output.test.mjs)、[宿主](../../../apps/playground/scripts/playground-api.test.mjs)及现有浏览器测试。以下为实施后的验收要求。后置能力不阻塞首批。

| 用例 | 工作项 | 必须满足 |
|---|---|---|
| T01 | G1 | 64、65、128、129 笔及大字段准确报告明细。对象、数组和普通写入覆盖带前缀和无前缀片段，正确操作保留，错误末值拒绝，异初值迁移不放宽 |
| T02 | G1/G2 | `99→3`、多一笔、缺明细分别验证。8,193 和 16,387 个同刻空输入不吞有效历史、不跨断点。60 Hz、10 秒窗口，第 15 步三笔、614 和 615 步各一笔，末步可退两笔 |
| T03 | G1 | 57/58/59 个在途事件、字节满、写满、中断、回执丢失和转义膨胀。半帧不可见，完整帧只落一次，确认不明不自动重发 |
| T04 | G1/G4 | 旧档和 v7–v9 伪空读端一致。父切点 0、1 的矛盾分支首帧拒写，修订和其他路线不变 |
| T05 | G3 | 面板真实点击。尾帧 5 连退到 2，6 在途则到 3，首写分支也到子线 3。停录和绘制分别延迟，只停录一次，预览松手不停录 |
| T06 | G3/G5 | 改选后切回不继续，同档刷新不丢步。覆盖早晚取消、未松键、空录制、已裁目标、宿主并发及驱动和写入两类未确认 |
| T07 | G3/G5 | 第 8 步准备后只续播一次 9–60。刷新后重验停帧和尾帧，尾帧被替换则拒绝。准备和缓冲可暂停，播放后两端调速，旧 ID 无效 |
| T08 | G2/G5 | 同时刻输入逐帧可达。倍率不改变物理增量。初始档、单帧、末帧和已裁档按实际范围定位 |
| T09 | G2 | 初始或停稳后 KV 改变拒绝。合法效果保留，新增效果拒绝。空接管取消可重试，已落分支不重复，旧驱动严格接管受限 |
| T10 | G4 | 新根 5，第 4 步不可读。重开 5/6/8 各退 0/1/3，接管后第 6 步新线 105、原线 6。补 KV、父线删除和片段重开。严格项目不静默切换 |
| T11 | G2 | 复杂物理直接恢复另行验跳跃、平台、接触、关节与 Jolt 的停帧、下一步及轨迹。无证据时合法重演或只读 |
| T12 | G6 | 缩放往返有无移动、同尺寸平移、48 个待处理移动、拒绝、失焦及松手重按。无重复点击或取消，原线 3、分支 4 |
| T13 | G7 | 起点与末帧 ID 不同、条件提前结束、无新增帧、属性漂移、缺样及截断。当前态不冒充首绘，差异不重发输入 |
| T14 | G10 | 有效命中只恢复一次。缺结果、错运行、错帧、命中冲突、非法树深、4,096/4,097 节点及字节上限，失败不破坏其他结果。旧端明确拒绝新任务 |
| T15 | G8/G9 | 试玩误按、先后失焦、检查点回退、取消和异常退出均不污染。错帧、错构建、错录制和缺资源导入不切档。重复 ID 的两个副本和第 0 步精确重开 |
| T16 | 全部 | 跑通开篇描述的操作流程，重开核对两条路线。统计定位、在途事件和字节、写入确认及历史展开，异常退出不发布未确认位置 |

### 6.2 复跑和发布顺序

本轮重新执行的基线共 **1,242 项通过**。GodotAI 引擎 459、工作台 572，1game 录制 47、CLI 146、四个示例 18。隔离原型与追加对照不并入基线总数。以下使用 Node 24、已安装的依赖和匹配产物，从两个仓库的共同父目录执行。实现后先在 GodotAI 用 `pnpm --filter @godot-js/engine test` 重建并测试。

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

实施后在 GodotAI 根目录使用匹配的 Full/debug 站点跑下列已有流程，并单独增加 T01–T16 的新场景。现有滚动测试没有覆盖整组 T10。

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

**合入顺序。** 先合 G1/G2 与拒绝清理，再启用 G3/G5。G4 新增回归随相关修复合并。G6、G7、G9、G10 分别通过对应测试即可交付。G8 需真实浏览器完成从准备到退出的隔离与失焦验收。沿用[本地交付验证](../../playtest.zh-CN.md#本地交付验证)的实验目标，热定位 P95 ≤ 50 ms，松手至绘制 P95 ≤ 100 ms。按复用、新建、重演分组报告样本量、P50/P95、回退与失败，不能用写入耗时代替界面延迟。

**撤回。** 错退、重复消费、错误建支或源档污染立即停用对应入口，先核实在途写入，保留原档与兼容读端。观察或比较失败不能撤销已成功的输入。停止裁剪只能阻止未来删除。本轮没有部署新版 Full/debug 站点，未验证的场景不得对外宣称已支持。
