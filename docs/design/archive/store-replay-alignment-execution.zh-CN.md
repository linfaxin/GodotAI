# GodotAI Store 回放对齐 1game · 第五版实施方案

**建议十项全部启动，按八项功能开发、两项文档和回归测试排期。** 首批交付 G1、G2、G3、G5。G4 只开发按提交笔数验证的裁剪，G8 只开发内存存档模板的只试玩。两者默认关闭，真实工作台联测通过后再分别启用。G7、G10 先验收现有能力，后续功能单独排期。十项全面对齐仍有未验证场景。

首批用户验收流程是录制、连续后退、续播、接管、分支重开。第 5 帧已写入，第 6 帧已接收但仍在写，连续后退三次后应停在第 3 帧。用户继续原输入、暂停、接管并写出新分支。重开后同一步可以对应两条不同路线，原线、分支的帧、Store 和存档均与各自录制结果相符。

本稿独立给出开发范围和通过条件。基线为 [GodotAI 5ac6faa8](https://github.com/linfaxin/GodotAI/tree/5ac6faa8a35572d5b1b856e121159e825d8c1839) 和 [1game-engine 2b3f78a5](https://github.com/1GameEngine/1game-engine/tree/2b3f78a55ee12966eade967935a44027d292a505)。沿用[第四版](store-replay-alignment-validated.zh-CN.md)的工作项和测试编号。六个子会话独立验证，本轮另做原生引擎与浏览器归档交叉测试。下述改动均为实施建议，临时原型尚未并入产品。

[开工与修订](#start) · [验证依据](#proof) · [历史与接管](#history) · [工作台与输入](#control) · [裁剪、试玩和配套](#rest) · [验收与发布](#test)

<a id="start"></a>

## 1. 开工清单与相对第四版的变化

| 工作项 | 现在交付什么 | 这次修订 | 暂不承诺 |
|---|---|---|---|
| G1 提交历史 | 修复伪空提交、稀疏历史、兼容批次的错误操作明细 | 同时验算操作与实际末值。先保证已有档能正确读取 | 扩大所有项目的单帧上限 |
| G2 恢复与接管 | 统一截止点、安装和接管资格，停稳后复验 Store、KV 与效果 | 用一个私有索引表示连续历史起点，保留诊断记录 | 所有物理场景从任意帧直接恢复 |
| G3 录制中定位 | 同一工作台内连续单步、拖动、精确定位只停录一次 | 首次相对步在内部从确认尾帧算，删去公开 `target` 及跨请求加入窗口 | 多调用方各自并发停同一录制 |
| G4 严格历史滚动 | **由验证转开发**，先做有条件的安全裁剪 | 验证每个保留位置。候选不合格时保留现有前缀 | 任意切点、严格时长、全历史有损裁剪 |
| G5 统一播放控制 | 同一播放身份支持面板和宿主续播、暂停与调速 | 准备和缓冲时可暂停，调速等播放就绪 | 第二套会话和事件流 |
| G6 鼠标交接 | 只过滤确认交接时失效的旧按压 | 放弃缩放时立即取消，保留正常录制和新按压 | 触控、多视口手势无损接续 |
| G7 渲染比较 | **先补文档和回归测试**，声明结构和属性的比较范围 | 两端已使用同一查询，无须改现有状态枚举 | 自动检查每次输入结果、全场景几何一致 |
| G8 只试玩 | **由验证转开发**，SavePointer 模板从停帧进入内存试玩 | 第 0 步复用普通预览，非零步只增加一条受控进入路径 | 通用项目存档隔离、任意项目副作用隔离 |
| G9 独立播放器 | 显式导入完整档，按实际路线只读回看 | 正常默认原线和损坏的活动路线分开处理，复用现有选帧逻辑 | 同页互动、分享和分支导出全部开放 |
| G10 联合诊断 | **先补文档和回归测试**，一次命中读取根或共同子树 | 多路径参数移出首批，超限同时看字节、节点等预算 | 任意多字段、跨任务缓存及未采集的数据 |

**开发顺序**

1. 引擎并行处理 G1 的归档读写、G2 的运行态。共用回退值用例。工作台由同一负责人实现 G3/G5 和 G2 的拒绝处理，避免重复修改录制生命周期。G6 可独立加浏览器回归和交接过滤。
2. G4 先写裁剪事务试验和失败回滚，依赖 G1/G2 的真实窗口判定才能启用。G8 先做模板隔离和退出重建，依赖 G2 的复验后才能放行。两者不互相等待。G9 只读、G7/G10 文档和测试可立即独立合入。
3. 首批流程跑通后，按第 6 节分别放行。无需新归档版本、表、统一调度器、公共会话 SDK 或第二个播放器。延续现有稳定帧 ID、共享前缀、写入事务和 Worker。

<a id="proof"></a>

## 2. 哪些结论有实验支撑

| 验证对象 | 观测结果 | 适用范围 |
|---|---|---|
| 真实控制器、Node SQLite、临时运行态修复 | 13 组对照和 77 项既有回归通过。第 615 步两条恢复路径退两笔均得 3，退三笔均拒绝。断点后退一笔均为 11，16 ms 通过、17 ms 拒绝 | 历史连续性与实际回退值。兼容批次问题另做四组对照 |
| 面板原函数、真实宿主和驱动、模拟写库与绘制 | 15 个场景。慢写后 `6→5→4→3`，混合操作 `5→4→1→2→3`，各一次成功停录。直接串联旧公开操作会额外停在第 1 帧 | 支持单面板精简方案，多调用方并发不在验证范围 |
| 严格滚动原型 | 3 条路线各裁两次，删父线、重开、抽片段后对照 576 次。另一个 10 秒窗口逐帧对照 600 次。共 1,176 次位置对照，包含重复位置，实际撤销值和 KV 一致 | 固定步、按笔数、完整提交。无新表，未证明高负载成本 |
| Chromium 154 输入 | 17 组可信鼠标场景及额外时序对照。缩放即取消使正常录制应写 4 却停在 2，交接时多塞一条取消会挤满已有 48 个移动样本的队列 | 真实输入宿主、Worker 检查、控制器和模板，展示与投递使用适配器 |
| 真实 GodotJS 4.6.1 无头引擎 | SavePointer 录到 4 步。从开局重演、从第 2 步续走、直达第 3 步均读到 `slot=2`。接管后重开原线为 3、分支为 4 | 用临时启动脚本打包实际模板与原生驱动。未测画面与浏览器物理输入 |
| 原生裁剪与只试玩原型 | 录制 67 步，裁剪首帧为 2→2→4。现有读端从第 4 步恢复到 4、5、67 均为 3。试运行从第 2 或第 3 步点击后 2→3，重建第 2 步读回 2，零录制帧、零采集身份、零建支，源文件哈希不变 | 裁剪用了增加单步提交的模板和临时归档写端。试玩使用匹配的临时驱动，输入经控制器注入 |
| 浏览器归档与选帧 | 原生三份测试档经真实归档 Worker、SQLite WASM、OPFS 导入、导出、再导入，历史与帧 ID 一致，已裁第 3 帧不可读。另测 8 种入口及错误路线 | 证明跨端数据可读。没有执行完整浏览器引擎到绘制的联测 |

本轮重跑 GodotAI 引擎 459 项、工作台 572 项，1game 录制 47 项、CLI 146 项、四个示例 18 项，合计 1,242 项通过。另实跑 1game CLI 渲染及字段选择。原型回归不与基线重复累计。上述实验证明了开发边界，尚不能替代合入后的联合验收。

<a id="history"></a>

## 3. G1、G2　让同一位置得到同一回退值

### 3.1 历史读写只维护一套规则

按 [1game 提交日志](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/store-journal-capture.ts)的语义，一次有效提交对应一次可撤销变化。用 `archiveId + timeline + frameId` 确定位置，按祖先路径查实体记录。同一步可有多笔提交，同一模拟时刻可有多个输入帧。可见序号、录制步和模拟步不能混用。

- **校验前态。** `storeCommits: []` 要求末值等于本路径前态。第 1 步比初始值，分支首帧比父切点，跨页带前驱。无前驱的裁剪根只从可证明的首条值算起。缺字段表示明细未知。多次写入后净变化为零也保留提交。[普通追加和分支首帧直写](../../../packages/engine/src/playtest/archive.ts#L1439-L1449)在同一事务内检查，矛盾时修订和分支数不变。重演输入原本可省略明细，保留该语义。
- **所有读端一致。** [审计](../../../packages/engine/src/playtest/archive.ts#L853-L870)、[单帧和分页](../../../packages/engine/src/playtest/archive.ts#L1575-L1667)、[历史导出](../../../packages/engine/src/playtest/archive.ts#L1670-L1700)、[检查点与时间基线](../../../packages/engine/src/playtest/archive.ts#L1729-L1840)共用判断。旧档遇缺口，从可信末值重新累计，无法确认末值则拒绝严格恢复。缺口前的数据仍可诊断，不能证明完整。
- **以条数和字节为限。** 沿实际路径每批倒查 32 帧并带前态，批间让出执行权。遇可信起点、时间基线、真实断点或 8,192 条、8 MiB 上限才停。空页和查找时间基线时跳过的空帧均要验证。结果按提交顺序返回，不为一次定位加载整档。
- **兼容批次。** [嵌套写入](../../../packages/engine/src/playtest/game.ts#L937-L965)先创建对象再更新子字段时，拼出的可选 `operations` 可能无法从原前态一次应用，导致归档显示完整、安装却失败。仅在记录操作且跨批时验算。新写端无法重建精确末值就省略可选操作，保留实际提交及状态。旧档先按[现有严格校验](../../../packages/engine/src/playtest/store-history.ts#L120-L138)执行。只有逐条顺序应用能精确重建记录末值时，才在本次恢复副本剥离不兼容操作，并禁用依赖该操作的迁移。真实值冲突仍拒绝。原文件和通用 `restoreFromDump` 校验不变。

### 3.2 窗口、安装与资格

固定步以 `simulationStep` 和 `tickRate` 判断截止点。窗口 W 毫秒，满足 `(当前模拟步 − 历史模拟步) × 1000 ≥ W × tickRate` 的最后一笔为基线。同一步多笔取最后一笔，基线不计可退次数。变步长保留实际 delta，纯输入不推进模拟时间。共用该规则处理[结算](../../../packages/engine/src/playtest/game.ts#L1093-L1113)、[安装](../../../packages/engine/src/playtest/game.ts#L864-L867)、[裁剪](../../../packages/engine/src/playtest/store-history.ts#L169-L188)、归档查询与[资格判定](../../../packages/engine/src/playtest/game.ts#L220-L244)。

在 StoreHistory 内加一个连续起点索引即可。`-1` 表示从初始化连续覆盖。释放草稿前遇 `draft.historyGap` 或 `draft.commits === undefined`，保留已完成的诊断记录，若本步没有末条或末条与实际末值不符，按本步模拟时间补本地基线。即使数值回到上一步原值也不能沿用旧时间。起点移到该末条。历史头部裁去 k 条后同步修正索引，真正删除初始化后下限为 0。安装从已校验覆盖信息重建，失败不得改变原现场。不能根据 `reason` 文本推测来源。

保留从初始化完整覆盖时的既有例外。其余情况下，`commits` 看游标距离连续基线的笔数，`durationMs` 看连续基线能否覆盖所需截止点，`full` 必须无缺口且覆盖初始化。诊断项目不额外限制撤销。验收比较资格和实际回退值，允许诊断记录数量不同。

### 3.3 接管前最后一次检查

保留[初始声明核对](../../../apps/playground/src/workbench/playtest-panel.ts#L2150-L2154)和[恢复策略](../../../packages/engine/src/playtest/recovery.ts#L7-L74)。合格检查点可直接安装，否则从合法起点重演。只有开局至目标逐步比对才属于完整核验。原生物理现场无法还原且没有合法重演前缀时只读。

重演效果入队且实际停稳后，记下位置、Store、宿主 KV、待处理效果。在[接管改变输入之前](../../../packages/engine/src/playtest/game.ts#L2209-L2231)复验这些值和当前历史资格。普通接管允许未变化的合法效果，[显式建支](../../../packages/engine/src/playtest/game.ts#L1752-L1765)沿用更严格检查。第 0 步走原 `record` 并核对初始值与 KV。复用 `describe` 确认驱动支持现场复验，旧驱动不能证明时禁用严格接管，显式建支也要在持久化之前检查。

| 情形 | 最小处理 |
|---|---|
| 未分配采集身份、未接收新帧就明确拒绝 | 清临时监听与录制状态，保留画面和原因。不发结束命令，不建支，重新准备后再试 |
| 普通接管尚无真实输入或新帧就取消 | 仅撤销此次生成的临时指针变化，保留原有效果。真实事件已到时重建。手动分支和第 0 步录制结束后回到 live，另行准备 |
| 显式建支 | [提交前预检](../../../apps/playground/src/workbench/playtest-panel.ts#L3995-L4022)，失败不写。已持久化后现场变化，保留唯一分支并返回 `ready: false` |
| 已接收新帧、断联或结果不明 | 旧停帧失效，暂停后续写入并查询原操作。禁止凭超时重建分支或重发输入 |

### 3.4 容量单独验证

默认保留 v7 的 64 笔、v8/v9 详细模式的 128 笔和现有字节限制。129 笔及大字段仍是对齐目标。沿用内联提交和现有分块，`extended` 仅在隔离 v9 实验测试，256 笔是实验上界。旧读端拒绝新枚举，不改旧档头。先证明读、写、真正回退和重开，再决定是否启用。

采集在释放草稿前核算笔数、编码后帧、[序列化事件与在途量](../../../packages/engine/src/browser/dedicated/worker-runtime.ts#L379-L390)及写入批次。严格扩展录制遇超限须报失败步和最后确认帧，从确认位置恢复。诊断模式可报告缺口。半帧不确认，查询超预算走已有分页。此前 256 次各 4 KiB 的帧小于 1 MiB，事件合计仍超出 20 B。单帧能落库不足以证明传输可用。

<a id="control"></a>

## 4. 工作台与输入

### 4.1 G3　只在首个相对操作上扩展内部方法

首批由同一工作台发起一串操作。沿用[宿主 API](../../../apps/playground/src/playground-api.ts#L767-L780)，不添加公开 `target`，不向旧端发送裸 `delta`。当前录制中宿主的 seek、scrub、step 保持原有忙碌语义。旧式停录仍可指定 `timeline + frameId`，未指定则回首个保留录制帧。跨调用方同时发起相对定位留作后续兼容需求。

1. 拖动只预览已确认数据，提示松开后结束录制。首项同步调用 [`stopCaptureAtFrame`](../../../apps/playground/src/workbench/playtest-panel.ts#L3900-L3924)，沿用当前互斥状态，再异步验证归档、运行、采集代次和实体帧。非法请求不停录。
2. 复用 [`closeCaptureForReplay`](../../../apps/playground/src/workbench/playtest-panel.ts#L3846-L3897) 与 [`endCapture(..., true)`](../../../packages/engine/src/playtest/session.ts#L271-L289)。仅对明确的步结算或写入待确认，在相应进度发生后有限重试。内部保留原因，不能把所有 `busy` 都重试。若待消费输入仍在，保留输入与原暂停状态，结束这串定位。不得代玩家推进一步。普通结束录制可能把尚未松手的末帧报告为完成。
3. 验证 `acceptedThrough = committedThrough = 驱动停步`。仅内部增加私有可选相对步，和精确地址互斥。第一步以 `committedThrough + delta` 在实存路线的可见范围内取值。直接停到目标，避免中途先停第 1 帧。随后按上一次成功停帧串行调用已有单步和定位方法。只合并相邻拖动，首次失败立即结束后续动作。
4. 选中帧按 ID 复验。精确帧被裁，回执保留已写范围并返回 `parked: null` 和原因。只有滑条可调整到新根。换线或换档使旧操作失效。无录制帧时不制造第 1 帧。
5. 停录前取消不改变现场。已发出停录时必须收齐实际结果，禁止重发。驱动回执丢失先核实运行，落盘未确认只查原写入。任一未确认都阻断后续定位。首个停帧已确认再取消，保留该帧和保存范围。

对照 [1game 定位与待输入处理](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/writable-replay-session.ts#L591-L657)。该方案只在同一面板内顺序执行，其他调用方继续按现有互斥行为处理。

### 4.2 G5　共享已确认的位置和播放身份

经 `parkReplay` 得到可执行停帧，调用[现有播放逻辑](../../../apps/playground/src/workbench/playtest-panel.ts#L3420-L3498)发布 `replayId`。同目标只启动一次，同档摘要刷新不丢失待播，改选、失败或取消清除待播。两端按当前 ID 操作，[准备及缓冲时仍可暂停](../../../apps/playground/src/workbench/playtest-panel.ts#L3540-L3555)，确认播放后调速。旧 ID 和迟到回执不得改写新位置。同刻输入逐帧可达，浏览保留 0×、5×。按原输入核验时不跳步、不改物理增量。

### 4.3 G6　只在交接确认时过滤失效的旧按压

[浏览器宿主](../../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L318-L325)按下时记住实际归一化使用的画布位置和尺寸。缩放或平移改变映射后只标记失效，交接开始和确认时复查。重复通知但矩形相同不影响操作。仅当请求匹配且接收画布指针时，在 [`activate`](../../../packages/engine/src/browser/dedicated/worker-input-samples.ts#L91-L140) 的原有保留集合中剔除相同 `pressId` 的失效旧鼠标按压。取消交给既有 `releasePointers`，不往待交接队列追加样本。

确认前真实松手，宿主收到一次 `up`，游戏取消原按压，不能结算旧点击。等待中重新按下的指针、键盘及手柄继续有效。取消本身不建分支。正常拖动不因交接请求被拒而丢失。多视口路径与触摸身份另行验证。参照 [1game 的输入归属](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/apps/cli-demos/view-portal/test/gameplay.contract.spec.ts#L222-L257)，项目继续用 Store 保存影响下一步的滑动和动画进度。

<a id="rest"></a>

## 5. 两项新开工能力和配套工作

### 5.1 G4　先实现可拒绝的裁剪

**限制输入。** 首版仅支持新录制、固定步、无纯输入帧、已知历史窗口、声明 `checkpointTakeover` 和 `checkpointRetention` 且要求 `commits: N` 的项目。沿用诊断项目原行为。`full`、`durationMs` 和任意边界裁剪保持关闭。无前驱新根即使同刻有 128 笔，也无法证明 1 ms 时长。每帧只有一笔的项目不会因本改动自动取得严格滚动能力。

**先判定，后删除。** 在[原裁剪事务](../../../packages/engine/src/playtest/archive.ts#L2466-L2524)中、删除行前验证候选根及受影响的实际路线。复用 G1 的前态、有效提交与展开预算，复用 G2 的截止规则。

- 根有可恢复检查点，至少 N+1 笔完整提交，首笔作基线。确认保留段各帧检查点、前态、操作和预算。按提交顺序只需追踪最近 N 笔所在模拟步，最早一笔必须严格晚于当前截止点。空步也会导致历史过期。
- 首轮或换根时按页顺序验证。已经验证且根不变时复用同一写入流程的已知前缀，只检查新增部分。发生分支编辑、重开或证据失效时重新验证。已有裁剪根时，即使本次不换根，也需验证新增段，包括[绕过普通追加的分支首帧](../../../packages/engine/src/playtest/archive.ts#L1439-L1449)。先测成本，避免逐帧重复恢复，不建持久索引或后台扫描服务。
- 候选不满足而现有窗口仍安全时，保留当前前缀并显示实际范围。例如 64 帧目标下，尾帧 65、66、67 的起点为 2、2、4，第 66 帧多保留一帧。仅允许在明确接受延迟裁剪的录制中启用。若必须严格限制保留时长，保持该能力关闭。触及现有容量或已裁窗口不能继续证明安全，回滚当前追加并停录，返回最后确认位置。不得擅自扩大导出范围或承诺恢复已删数据。
- 将[驱动能否滚动](../../../packages/engine/src/playtest/game.ts#L362-L370)和[当前写入是否可裁](../../../packages/engine/src/playtest/archive.ts#L562-L571)分开核实，不能直接放宽全局布尔判断。驱动、归档和工作台确认支持前，保持入口关闭。共享分支、父线删除和片段均走已有事务，保留帧 ID。

**必须防住中间帧失效。** 窗口 60 ms，第 2 步四笔，第 3–7 步空，第 8 步再四笔。第 2、3 和尾部都能退三笔，第 6 步却不可退。仅测首尾会漏判。保留旧前缀也无法挽回运行时已过期的历史。参照 [1game 的裁剪后重建](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/prefix-detach.ts#L30-L91)。

### 5.2 G8　从内存模板进入只试玩

1. 首版仅启用[自带内存 KV 的 SavePointer](../../../apps/playground/playtest-template-pointer/SavePointer.ts#L8-L34)。构造 [ControlledPlaytestStore](../../../packages/engine/src/playtest/game.ts#L529-L540) 前确定不接正常存档。使用[普通可见预览](../../../apps/playground/src/engine-preview.ts#L233-L250)，沿用初始 KV 注入和停帧恢复。采集、验证预览会[拦截无采集身份的输入](../../../packages/engine/src/browser/dedicated/worker-playtest.ts#L241-L245)。
2. 第 0 步直接复用普通预览。非零停帧建议用现有 `describe` 声明能力，增加一个内部 `trial` 命令。限定模板、目标、时钟、存档及 G2 现场均通过，首版拒绝未处理效果。设为 `live` 等待首个真实输入，沿用已有输入交接。旧驱动拒绝独立命令且仍处于 `parked`。不向旧 `resume` 添加可能被忽略的参数，不增加公开 SDK。
3. 在 [Session](../../../packages/engine/src/playtest/session.ts#L244-L249) 沿用接管的来源和替换检查，在 [Worker](../../../packages/engine/src/browser/dedicated/worker-playtest.ts#L102-L118) 明确要求普通预览、当前运行已就绪、无采集、无待确认绘制或替换。浏览器对照实验中，仅改控制器会让绘制前、采集及验证运行都进入 `live`。加上 Worker 检查后三者均拒绝并保持 `parked`。
4. 不分配采集身份，不写录制帧、观测、分支和播放头，不自动导入持久副本。退出时关闭临时预览，从原档与稳定帧 ID 重建原停帧。取消和异常退出同样处理。目标已失效时明确提示，禁止用尾帧替代。
5. 用真实绑定计数，正常存档 `snapshot` 和 `replace` 均为零。错误绑定的对照实验把正常值 731 改为 4。进入与退出比对源文件哈希、修订、分支和位置。任一无法保证就禁用。`retentionSeconds: 0` 仍表示完整录制。相比 [1game 关闭录制](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/test/headless-player-kv.test.ts#L214-L274)，这里额外约束原档完全不变。

### 5.3 G9　显式导入完整档并只读回看

接入 [`openFullArchive`](../../../packages/engine/src/playtest/browser-store.ts#L222-L226)，校验构建及文件类型。复用[原工作台选择规则](../../../apps/playground/src/workbench/playtest-panel.ts#L1499-L1519)和[播放器时间轴](../../../apps/playground/src/playtest-bundle-player.ts#L121-L214)，沿用已有反馈选帧流程。按模拟时间分页，同刻帧可单步，初始档可展示第 0 步。缺引擎可看状态和反馈。

先验证明确给出的实体帧或反馈位置，错误应报不可用。未指定则用[导入回执的有效目标](../../../packages/engine/src/playtest/archive-worker.ts#L376-L426)。失效的文件播放头按既有读端处理。无目标时调用 `branches(id)`。正常原线可能省略 `activeTimeline`，活动路线损坏也可能被省略。若 `needsRepair` 为真，提示选线或修复，禁止猜测原线。有效目标仍可只读查看。其余按活动路线 ID 取可见尾帧，不取列表第一项。

文件附带的播放头只用于导入时定位，先保存回执。重启 Worker 后已有副本仍在，当前路线可能不同。明确导入才创建持久副本，不把 `openFullArchive` 当作 G8 临时沙箱。交互播放器等 G2、G5、G8 验收后再开放反馈和另存分支，链接不能扩展权限。

### 5.4 G7、G10　先用现有接口完成常用诊断

**G7。** [两端已经用相同查询](../../../apps/playground/src/workbench/playtest-panel.ts#L3369-L3403)。保留[比较器](../../../apps/playground/src/workbench/playtest-render-comparison.ts#L29-L51)状态和 `treeDepth`。它标明结构深度，显式属性可超出该深度。可证实的差异优先报 `mismatch`，截断或缺必要证据报 `unavailable`，`match` 仅表示同一采样范围内一致。不同深度采同一棵树可能误报，先测试查询一致。后续按 [1game 渲染检查](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/docs/render-consistency-design.md)补输入后自动结构检查与显式几何检查。比较批次最后一个实际新增帧，锁定构建、运行、视口和绘制序号。只绑定[主档确认的 ID 和修订](../../../scripts/playtest-run.mjs#L590-L616)，比较失败不能重发输入。

**G10。** [1game 选择器](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages-public/cli-1gameplay/src/frame/select-parser.ts#L206-L214)可返回整份状态。GodotAI 的 [`hit`](../../../apps/playground/src/playtest-cli.ts#L203-L218) 已支持 `field: ""` 或 `field: "/player"`，先一次读取共同子树，再本地取值。4,096 节点、8,231 B 可读，4,097 节点、8,233 B 已超出[读取预算](../../../packages/engine/src/playtest/live.ts#L55-L68)。超限且确需跨子树时再将原 `field` 扩至非空路径数组，旧端会拒绝，禁止新增可能被静默忽略的 `fields`。同一命中内串读并逐项核对运行、归属、实际停帧、路径与修订。不能要求回执一定有 `paused` 字段。单值格式不变，缺失和空值分开，离线任务零启动，保留其他成功项。日志、性能与渲染按真实采集能力开放。

<a id="test"></a>

## 6. 验收、上线与撤回

### 6.1 验收矩阵

以下是合入条件。先把本轮反例加进已有[归档](../../../packages/engine/test/playtest-archive-storage.test.mjs)、[停帧](../../../packages/engine/test/playtest-reposition.test.mjs)、[宿主接口](../../../apps/playground/scripts/playground-api.test.mjs)和浏览器测试，再改实现。标为后续的能力只约束对应发布，首批不等待它们。

| 用例 | 工作项 | 通过条件 |
|---|---|---|
| T01 | G1 | 64、65、128、129、256、257 笔按各模式保留或明确报限。嵌套创建后更新、普通更新、旧档顺序可重建及真实冲突四例分别验安装与撤销。扩容后 129 笔退三得 126，20 笔大字段得 17 |
| T02 | G1、G2 | 40 ms 窗口六帧末值 `1,2,2,4,5,6`，第 2 帧伪空，退三得 2。覆盖 9、10、11 秒，603、615、627 步边界，实际回退值一致。同刻空输入延续到 8,193 和 16,387 帧，正常历史不漏、真断点不越过 |
| T03 | G1 | 真实 Worker 分块、转义膨胀、慢写、写满、丢回执和中断。不得确认半帧，显示失败步和最后确认位置。超大查询可分页 |
| T04 | G1、G4 | v1、v2、v7、v8、v9 伪空提交读端一致。切点 0 和 1 的矛盾分支首帧写入失败，其他路线与修订不变。旧端拒绝新枚举 |
| T05 | G3 | 尾帧 5 连退到 2，第 6 帧在途时到 3。混合操作得到 `5→4→1→2→3`。只停一次，无意外中间停帧或额外观测 |
| T06 | G3、G5 | 面板和旧宿主两种先后顺序都互斥。早取消不停，晚取消保留确认位置。待松键保持原状态且只消费一次。覆盖两种未确认、裁剪、空录制和换线 |
| T07 | G3、G5 | 第 8 步阻塞后只续播一次 9–60。同档刷新不断播，改选取消。准备和缓冲可暂停，播放后两端可调速，旧 ID 失效 |
| T08 | G2、G5 | 同刻输入逐帧可达。倍率不改变物理增量，初始档、单帧、末帧与裁剪档按真实范围定位 |
| T09 | G2 | 初始及停帧后 KV 改变均拒绝。合法效果保留，新增效果拒绝。普通空接管取消可重试，已写分支不重复。断点后退一得 11、退二拒绝。旧驱动无法复验不建严格分支 |
| T10 | G4 | 要求退三笔的根三笔拒绝、四笔可用。复现中间第 6 步过期、连续延迟裁剪和三路线删父提升。已有裁剪根的新分支首帧也校验。失败追加回滚，修订与尾帧不变，片段不夹带隐藏前缀 |
| T11 | G2 | 分构建验证跳跃、平台、滚动、接触、关节及 Jolt 的停帧、下一步和后续轨迹。不满足时合法重演或只读 |
| T12 | G6 | 正常拖动、缩放、同尺寸平移、重复通知、连续失焦、拒绝交接、48 个待处理移动、等待中松手重按和换宿主。无重复取消或点击，键盘与手柄不受影响，原线 3、分支 4 |
| T13 | G7 | 同深度树、深度外显式旋转、层序、缺属性及真实截断。结构深度不一致不可误报场景变化。后续自动比较须绑定最终提交帧 |
| T14 | G10 | 单次命中读取根或共同子树，区分缺失和 null。覆盖 4,096 与 4,097 节点、字节超限及零启动离线查询。后续多路径读取拒绝错帧、旧修订和漏项 |
| T15 | G8、G9 | 进入、取消、正常及异常退出后核对文件和存档。绘制前、替换中、采集和验证运行均拒绝试玩。原线缺省、分支活动、保存位置冲突、活动路线损坏、初始档、错误实体帧及跨端导入分别验收 |
| T16 | 全部 | 分测定位、写入、历史展开及连续裁剪。滚动跨 36,000 步，另测长期无合格根的受限行为，不能静默无限保留。异常退出不发布未确认位置 |

### 6.2 复跑与交付

从共同父目录使用 Node 24、匹配的编译产物和已有依赖复跑基线。实现后先在 GodotAI 执行 `pnpm --filter @godot-js/engine test` 重建并测试。以下命令不包含本次隔离原型。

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

实施后在 GodotAI 根目录使用匹配的 Full/debug 站点，先跑现有流程，再跑新增验收。现有滚动测试只覆盖原能力，不能替代 T10。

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

沿用[本地交付验证](../../playtest.zh-CN.md#本地交付验证)的实验目标，热定位 P95 ≤ 50 ms，松手至绘制 P95 ≤ 100 ms。可执行定位按复用、新建、重演分组报告样本数、P50/P95、回退和失败。额外记录在途字节、写入确认延迟、展开内存和裁剪耗时。本轮未重建匹配的 Full/debug 网站，真实浏览器输入到引擎绘制的全流程、复杂物理、长期性能与异机交付仍需验收。

**发布顺序和撤回。** 先合 G1/G2 与拒绝清理，再启用 G3/G5。G4、G8 单独验证后按支持范围启用，其他项可独立合入。错误回退、错误建支、重复消费或存档污染均停止对应入口。先核实在途写入，保留原档与匹配读端。撤回裁剪仅停止未来删除，已裁数据不能恢复。
