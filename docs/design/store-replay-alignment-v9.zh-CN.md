# GodotAI Store 回放对齐 1game · 第九版实施方案

> 本文记录 #68 的实施范围。合入后复现的恢复差异和后续验收见[第十五版实施方案](store-replay-alignment-v15.zh-CN.md)。

**开工结论**　按本版范围可以开工。九项进入开发，G4 只补滚动回归。优先打通历史恢复和连续操作。**原始十项还不能全部按完整范围开工。** 例如，129 笔明细、严格滚动、任意项目试玩和可接管的独立播放器仍有差距。第 1 节逐项标明边界。

**首批完成标准**　父线第 5 帧接管，子线第 6 帧正在写入。连续点三次后退，只停录一次，等 6 确认后在子线依次停到 5、4、3。途中刷新同一档的摘要，仍可续播。以受控时序暂停在 4，再从这里接管，新分支首写第 5 帧。另用长录制验证真实重开面板、调速和暂停，避免要求用户在 3 帧内完成操作。关闭重开，父子线各自的帧 ID、Store、同帧存档（KV）和可退范围正确。写入结果不明时，既不重复输入，也不重复建支。

基于已拉取的 [GodotAI 5ac6faa8](https://github.com/linfaxin/GodotAI/tree/5ac6faa8a35572d5b1b856e121159e825d8c1839) 和 [1game-engine 2b3f78a5](https://github.com/1GameEngine/1game-engine/tree/2b3f78a55ee12966eade967935a44027d292a505)。本文是本轮实施与验收的唯一依据。历史评审稿已[归档](archive/store-replay-alignment-v8.zh-CN.md)，当前操作说明见[试玩归档手册](../playtest.zh-CN.md)。

[范围与修订](#scope) · [六组验证](#proof) · [历史与接管](#store) · [工作台与输入](#player) · [播放器与诊断](#tools) · [验收与发布](#release)

<a id="scope"></a>

## 1. 以 1game 的操作结果为准，逐项划定范围

| 项目 | 本批工作 | 相对第八版的修订 | 仍有差距或启用条件 |
|---|---|---|---|
| G1 提交历史 | 逐笔还原，校验前态、空步和录制回执 | 分开判断归档省略明细和运行时缺口 | 维持现有上限，大批提交不保证可逐笔回退 |
| G2 恢复接管 | 统一历史窗口，接管前复核现场 | 确认只需一个私有起点，复用结算结果判缺口 | 复杂物理需按项目验证，必要时重演或只读 |
| G3 连续定位 | 录制中连续单步，只停一次 | 验收到再次接管首写，补同档刷新和过期操作 | 面板先行，宿主并发仍互斥 |
| G4 滚动保留 | **只补诊断模式回归** | 逐帧配对 Store 和 KV，加入删父及子线重开 | 两端根内撤销序列有差异，严格滚动暂缓 |
| G5 播放控制 | 面板和宿主共用一次播放 | 补停帧发布前的第三处摘要检查和迟到结果保护 | 旧驱动不支持的控制如实提示 |
| G6 鼠标交接 | 取消跨坐标映射的旧按压 | 与试玩强制释放分开，禁止误清键盘 | 仅画布主鼠标，不扩到复杂手势和多视口 |
| G7 渲染比较 | 手动步进后按需比较末帧场景 | 用 `step --check-render`，锁内取主档末帧，快照内查修订 | 只比当前结构和选定属性，首绘与全量几何暂缓 |
| G8 只试玩 | 内置 SavePointer，进出均不改档 | 初始和非零步共用 `trial` 确认，取消宿主主动失焦 | 先做隔离，待 G2、真实输入和零写入验收后启用 |
| G9 独立播放器 | 显式导入和重开完整档，只读浏览 | 单个归档 Worker，分页绑定副本和帧 | 原画面另需预览源，接管、反馈编辑和导出暂缓 |
| G10 联合诊断 | 同一任务读命中、树、属性及可选 Store 字段 | 保留 `hit-render`，按逐项回执判定成败 | 与 G7 共用 Web 采样，不做日志、性能与跨任务缓存 |

**拆分工作。** 引擎侧合并做 G1/G2，随附 G4 回归。工作台合并做 G3/G5，先用受控回执验证，再接真实归档。G6、G9 状态浏览可各自合入。G7/G10 共改 CLI，先定一份内部采样结果。G8 可并行补隔离用例，等 G2 后接通。无需为十个编号建立十套组件。

**改动上限。** 复用现有事务、稳定帧 ID、录制进度、Session、播放器和比较器。两端各自读写原格式。无需归档 v10、新表、持久索引、后台裁剪、全局队列、额外只读存储层或公开 SDK 扩展。

<a id="proof"></a>

## 2. 六个子会话的反例与验证范围

| 专项 | 复现结果与决定 | 验证边界 |
|---|---|---|
| 历史资格 | 同一时刻发生缺口，裁头后两份历史、游标、裁剪次数和检查点相同，可退笔数却为 2 和 1。私有起点能区分。两种缺口共 12 组，复用结算结果后 77 项回归通过 | 控制器、SQLite、临时运行时，未含复杂物理 |
| 滚动与分支 | 7 组各测根和下一步，14/14 的终态、KV 和接管后继一致。删父后 1game 14 次重开与对照相同，GodotAI 两条子线共 35 个可见位置不变 | 真实归档和接管流程，测试宿主及合成帧。未验证每笔独立 KV |
| 连续操作 | 同档刷新早到，只停在 5 就关闭。刷新出现在续播后，暂停返回 `not_ready`。补 `finishReplay` 复验后两例都到新分支首写，换线、换帧和再次刷新均阻断旧操作 | Chromium 面板 9 组，真实录制器，驱动、绘制和写入回执模拟 |
| 试玩输入 | 鼠标取消时调用 `canvas.blur()` 会误松空格。只转发失焦仍会清空 `inspect`。缩小原生取消范围后，按键保留至真实松键，下一次点击只写一次 | Chromium 24 组对照，人工触发取消，桥接模拟。Godot 4.6.1 无头 4 组验证原生通知 |
| 播放器 | A 重复导入 4 次产生 4 份，加 B 共 5 份。交替重开 8 轮及重启后数量和受检副本不变。未绑定副本的旧查询把 2 读成 102。另一个 Worker 连列目录都可能被占用 | Chromium、CLI 生成的播放器、真实 Worker 和 SQLite WASM，测的是存储接口 |
| CLI 诊断 | 仅新增反馈就能使旧修订失效，末帧 ID 和内容仍相同。现成验证调用会放过旧修订。比较器若直接使用 CLI 报告会把不同构建判成一致。旧 CLI 拒绝新任务时进程仍可返回 0 | 真实 CLI、SQLite 和比较器，页面样本模拟。新增接口待实现 |

### 主会话补验　Web 链路已可用

**上轮站点阻塞已解除。** 用当前源码重建 Full/debug，构建报告 `built`、`sourceCertified: true`、`gameProbe: 1`。用匹配的 Worker SDK 重新组站，Chromium 154、Direct 录制 Counter 至第 60 步，接收、写入与观察均为 60。现有命中测试通过。真实分支用例在第 3 步建支，首写计数 1、原线 0，导出重开验证到第 5 步，原线保留至 606。本次验证未绕过构建校验，旧站点的配置和 SDK 导出错误无需产品兼容分支。

**G7/G10 可共用场景采样。** 在临时 CLI 副本接入现有 `gameProbe`，复用真实 Web、归档和比较器。从第 1 帧替换到 3，再追加到 5。每次在停录前采样，在主档提交后按修订与末帧 ID 独立重建。两次均取得未截断的 6 节点树，`Front.visible` 分别为真、假，各自重建比较均为 `match`。同一停帧查询 `(0.02, 0.02)`，命中由 `Front` 变为 `Back`，`/count` 由 0 变为 1。已验证采样路径，正式参数、任务分派、失败处理及 G8 真实失焦仍需实现和验收。

<a id="store"></a>

## 3. G1、G2、G4　历史与接管

### 3.1 G1　从正确的前态恢复每一笔

用 `archiveId + timeline + frameId` 定位，沿父链读。分开计算可见帧、模拟步与提交笔数。对照 [1game 提交日志](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/store-journal-capture.ts)，保留同一步多笔及净变化为零的真实提交。

- **空步。** `storeCommits: []` 要求帧末 Store 等于前态。首帧比初值，分支比父切点，跨页带前驱，已裁根只从能证明的状态起算。缺字段表示未知。追加与[分支首写](../../packages/engine/src/playtest/archive.ts#L1439-L1449)在原事务内拒绝矛盾，保留原修订和路线。
- **读取。** [审计](../../packages/engine/src/playtest/archive.ts#L853-L870)、[分页和导出](../../packages/engine/src/playtest/archive.ts#L1575-L1700)、[检查点历史](../../packages/engine/src/playtest/archive.ts#L1729-L1840)共用前态规则。旧档伪空或断档从可信末值重新累计，不能证明则拒绝严格直装。每批倒查 32 帧，空步校验但不计笔数，到可信基线、断点或 8,192 条、8 MiB 限额为止，按正序返回覆盖范围。
- **操作。** [同一草稿](../../packages/engine/src/playtest/store.ts#L326-L354)内按序验路径并应用，允许后项使用前项创建的父对象。数组只能改已有下标或紧接尾部追加，拒绝跳号后补齐、删除后补回。结构变化用整数组替换。根替换单独出现。每笔与[记录状态](../../packages/engine/src/playtest/store-history.ts#L116-L138)精确核对，冲突不安装。
- **合并。** [`mergeFrom`](../../packages/engine/src/playtest/store-history.ts#L148-L165)先校验来源和 `requireOperations`。规范化初值内容相同，直接复用已验状态。异初值继续验证目标路径、数组顺序、默认值。保留冲突拒绝，不增加迁移模式。

**证据范围。** [Session](../../packages/engine/src/playtest/session.ts#L475-L482)发送重演源时省略明细，[帧末比较](../../packages/engine/src/playtest/game.ts#L1181-L1184)无法区分 `2→3` 和 `99→3`。第 8 帧退两笔可能分别得到 2 和 99。界面注明安装点和实际重演范围，跳过前缀或缺失明细不能标为逐笔核验。回归按笔数、顺序和状态对照，忽略墙钟。已知冲突阻断依赖该记录的接管。

**容量差距。** 归档 v7 和实验 v9 默认每步 64 笔，v8 与启用 [`detailed`](../../packages/engine/src/playtest/game.ts#L188-L199) 的 v9 每步 128 笔。沿用现有[字节限制](../../packages/engine/src/playtest/store-history.ts#L26-L35)。129 笔样本中 1game 可退三笔到 126，GodotAI 可能仅存末值，必须报告明细缺失。放宽限制前需验证编码、分块、在途槽位及字节和旧端回执，本批保持上限。

### 3.2 G1/G3　停录前分清接收、写入与发布

复用 [`PlaytestRecording`](../../packages/engine/src/playtest/recording.ts#L111-L175) 的 `acceptedThrough / committedThrough / publishedThrough`，分别表示连续接收、已写到绑定档、已完成发布回调的末帧。以下沿用上轮实测，单帧 128 笔，每笔替换 2 KiB，已有 25,000 B 在途，前三行改变[64 个槽位](../../packages/engine/src/browser/dedicated/worker-protocol.ts#L15-L19)的占用数。

| 场景 | 三项进度 | 如何处理 |
|---|---|---|
| 已用 57 个 | 1 / 1 / 1 | 分块、帧和步进确认齐全，还须取得停录确认 |
| 已用 58 个 | 1 / 1 / 1 | 步进确认丢失，保留已写帧，停止后续输入 |
| 已用 59 个 | 0 / 0 / 0 | 只有分块，驱动显示第 1 步也不得发布半帧 |
| 丢停录确认 | 1 / 1 / 1 | `describe` 显示 `parked` 仍不能判定本次成功 |
| 发布失败 | 1 / 1 / 0 | 第 1 帧可重开，`firstMissing` 可为空，禁止自动接管 |

[停录定位](../../apps/playground/src/workbench/playtest-panel.ts#L3870-L3897)核对原请求、采集身份、本次 `captureSeek` 确认、录制结果 `complete`、驱动停步与三项进度。能力声明和 `waitForCommit(0)` 都不能证明第 1 帧已保存。

驱动回执丢失，停止当前操作链，展示已确认范围，关闭不确定运行，从已保存档重新准备。原写入回执丢失，只走[已有重开及原写入查询](../../packages/engine/src/playtest/recording.ts#L192-L227)。仍无法核实则标为未确认，不重发输入或建支。CLI 临时档确认与主档保存分开处理。

### 3.3 G2　一个连续起点，分别判断直装与重演

1. **统一历史窗口。** 历史时钟与固定模拟步一致时，取满足 `(当前模拟步 − 提交模拟步) × 1000 ≥ 窗口毫秒 × tickRate` 的最后一笔为基线。同一步多笔取末笔，基线本身不计可退笔数。纯输入不推进模拟时间，变步长累计实际增量。普通预览单独回退或恢复 Store 历史后，从恢复的时间继续累加。[结算](../../packages/engine/src/playtest/game.ts#L1138-L1165)、[裁剪](../../packages/engine/src/playtest/store-history.ts#L188-L210)、安装与[资格判定](../../packages/engine/src/playtest/game.ts#L580-L589)使用同一时钟。
2. **只记连续起点。** `-1` 表示初始化以来完整。仅在 `finish` 给 `#lastCommits` 赋值后，用 `#lastCommits === undefined` 判本次运行时缺口。诊断记录仍取 `draft.commits`。有缺口时以本步末值和本步时间设基线，已有正确末条则复用，不能借用同值的旧时间。删头 `n > 0` 后起点为 `max(0, 旧起点 − n)`。仅在安装成功时按实际覆盖重设，再应用窗口。在连续覆盖范围内，实际可退笔数为 `cursor − max(0, 起点)`。起点为 `-1` 时沿用从初始化完整覆盖的资格例外，不能多算一次撤销。其余情况按 `commits` 检查实际笔数，按 `durationMs` 检查连续时长，`full` 一律拒绝。
3. **验证索引必要性。** 40 ms 窗口，步长依次为 `10,10,0,0,0,30,10,8` ms。第 3–5 帧为纯输入，默认模式在第 3 或 4 帧造成 65 笔溢出，另用捕获异常复测。第 6 帧裁头后双方可见历史相同，游标均为 4，连续起点却是 2 和 3。要求退两笔时只有前者能接管。第 7 帧再裁头，两者均归 0。只比较时间、布尔标志或裁剪次数无法区分。
4. **选择恢复路径。** [按现有策略](../../packages/engine/src/playtest/recovery.ts#L7-L74)先验检查点历史，不足或直装失败再从合法前缀重演。例中先写 33,000 字符再删除，帧预算令归档省略明细，直装不能退四笔，从头重演却可退到 2。重演按真实本地提交重新判定，禁止用归档 `frame.storeCommits` 反推运行时缺口。两条路径均失败则只读，旧档绑定旧构建，旧驱动不能证明复验能力时拒绝严格接管。
5. **接管现场。** 效果入队并停稳后记下位置、Store、KV 和待处理效果。[改变输入前](../../packages/engine/src/playtest/game.ts#L2209-L2231)重核现场和历史资格，保留未改变的合法效果。第 0 步按 `record` 核对初值与 KV。显式建支在[持久化前预检](../../apps/playground/src/workbench/playtest-panel.ts#L3995-L4022)，要求驱动支持、历史合格且无待处理效果。写后现场变化只返回已建分支和 `ready: false`。未分配身份且未收帧就拒绝，只清临时监听。普通 `takeover` 未收帧就取消，只回撤本操作的指针变化。真实事件已到、手动分支或第 0 步录制结束后重新准备。不确定写入按 3.2 处理。

### 3.4 G4　保留两端真实语义

[1game](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/prefix-detach.ts#L66-L107)在新根缺完整快照时，将多笔增量折成完整状态。[GodotAI](../../packages/engine/src/playtest/archive.ts#L1776-L1796)保留可还原的根内提交。新根两笔增量 `9→10`，两端序列分别为 `[10]`、`[9,10]`。按“上一笔或当前值加 100”接管，重开分别得 110、109。上轮 12 个位置有 4 个因此不同，不能删除真实提交来抹平。

本轮改用同帧 Store 和 KV 计算后继，14 个位置均一致。后继值为 Store 计数加 `KV.n`、`KV.carry` 和 `KV.gone`，缺键计 0。后继空步中 `carry=77`，`gone` 已删除，Store 都是 10，KV.n 却由 105 变 106，接管结果由 192 变 193。验收必须覆盖跨根继承、删除、同帧 KV、依赖两者的写入、删父后保留的帧 ID 和子线重开。没有每笔独立 KV 的承诺。

保留[诊断模式](../playtest.zh-CN.md#L855-L862)的 `partial/retention` 提示和现有[滚动限制](../../packages/engine/src/playtest/game.ts#L362-L370)。玩法依赖撤销时声明严格需求或把必要的撤销栈放入受控 Store，完整录制使用 `retentionSeconds: 0`。严格需求不得静默降级。只有实际项目能证明保留窗口跨根可恢复且写入成本可接受，才评估新裁剪算法。

<a id="player"></a>

## 4. G3、G5、G6、G8　工作台与输入

### 4.1 G3　一次停录，连续单步

对照 [1game 的可写会话](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/writable-replay-session.ts)，定位前先停止接受新的录制操作，再等在途写入。

1. [录制历史条](../../apps/playground/src/workbench/playtest-panel.ts#L334-L413)拖动与松手只预览已确认数据。[结束录制并回看](../../apps/playground/src/workbench/playtest-panel.ts#L1392-L1412)提交选帧，未选或收起时回确认尾帧。录制中及本串定位完成前保持前后步可用，停录确认至首次绘制之间仍接收点击，首次操作提示会结束录制。
2. 第一项同步占用面板操作，检查档、运行、采集身份和目标。非法请求不停录。复用 [`endCapture(..., true)`](../../packages/engine/src/playtest/session.ts#L271-L289)，只对已明确等待结算或写入且出现进度的情况有限重试。保留未消费输入和原暂停状态，不自动推进。
3. 按 3.2 确认后，在[原定位方法](../../apps/playground/src/workbench/playtest-panel.ts#L3900-L3924)内用私有 `delta`，与精确目标互斥。第一步从 `committedThrough + delta` 定位，后续从最近成功停帧逐步执行。面板内一条 Promise 链即可，只合并相邻预览。首写生成子线就按回执路线走，共享前缀仍核对实体帧 ID。
4. 用户改选、换档或取消使后续操作失效，切回不恢复。停录前取消不改现场，发出后先查原结果，首个停帧确认后取消就保留它。目标被裁返回已写范围、`parked: null` 及原因，只有预览滑条可调整到新根。空录制不造帧，失败不继续，宿主仍沿用互斥。

### 4.2 G5　控制同一次播放

- **启动。** 非零帧在 [`runOperation`](../../apps/playground/src/workbench/playtest-panel.ts#L2684-L2725) 内准备可执行停帧，释放 `pending` 后复核请求，再调 [`resumeReplay`](../../apps/playground/src/workbench/playtest-panel.ts#L3420-L3498)。已停稳直接续播，同目标只发布一个 `replayId`。从[第 0 步](../../apps/playground/src/workbench/playtest-panel.ts#L2735-L2765)启动，将确认的初始画面交给 `startReplay`，沿用 `seekArchive` 从 0 执行，共用暂停信号、倍率和状态回调。首帧前暂停保留初始画面，不伪造第 1 帧，不放宽宿主参数。
- **控制。** 播放会关闭面板，重开时按 `hostPlayback` 显示[已有控件](../../apps/playground/src/workbench/playtest-panel.ts#L2280-L2293)，随 [`publishReplayState`](../../apps/playground/src/workbench/playtest-panel.ts#L596-L605) 刷新。按当前 ID 调用[暂停与调速](../../apps/playground/src/workbench/playtest-panel.ts#L3519-L3555)，准备、缓冲中可暂停。就绪后允许 0.25–4×，结束恢复只读绑定。0×、5× 只供浏览。逐帧核验，不跳步、不改物理增量。
- **刷新。** 在[停帧发布前](../../apps/playground/src/workbench/playtest-panel.ts#L1093-L1105)、[定位完成](../../apps/playground/src/workbench/playtest-panel.ts#L2530-L2544)和[读取续播目标](../../apps/playground/src/workbench/playtest-panel.ts#L2632-L2645)复用同一判断。仅摘要对象被替换，原请求仍有效，档、路线、运行、Session、存储及已有停帧仍一致，才能重读一次目标与原尾帧 ID，均匹配才采用新摘要。复验期间再次变化、用户切换或身份失配就结束旧操作。不得借刷新自动追到新尾帧。保留 [`stillCurrent`](../../apps/playground/src/workbench/playtest-panel.ts#L1123-L1155) 对迟到绘制、位置和证据的保护。

### 4.3 G6　录制交接只取消无效旧按压

按下时保存[归一化使用的画布矩形](../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L50-L72)。按压期间若曾在不同矩形采过移动就记到释放。交接确认且接收指针时，在 [`activate`](../../packages/engine/src/browser/dedicated/worker-input-samples.ts#L91-L140) 只考虑同时存在于 `begin` 快照和当前按压集合的同一 `pressId`，过滤其中跨矩形移动过或当前矩形仍不同的按压。用已有 `releasePointers` 取消一次，不追加样本。

宽度 `400→800→400` 且未移动，正常松手仍有效。在 800 时采过 x=240，不能把归一化 0.3 当成回到 400 后的 0.6。确认前已松手，不结算旧点击。保留等待中的新按压、键盘与手柄，交接失败不影响正常拖动。

### 4.4 G8　仅内置 SavePointer 开放只试玩

**进入。** 正在录制就拒绝，先于关闭原运行。记住副本、路线与帧 ID。构造 Store 前绑定独立内存 KV，初始化至确认期间屏蔽输入。Session 复核运行及替换状态，[Worker](../../packages/engine/src/browser/dedicated/worker-playtest.ts#L102-L118) 确认普通预览就绪且已绘制，无录制、验证或替换。`describe` 不支持内部 `trial` 命令则禁用。

**确认。** 第 0 步和非零帧共用一次 `trial`，不新增启动配置。控制器核对模板、位置、时钟、KV 和待处理效果，释放旧输入。第 0 步核对 `idle`、初值及 KV，确认后保留普通预览。非零帧才核对回放来源和 G2 停帧资格，合格后恢复到可玩状态。只有当前运行、请求和步号均匹配的成功回执才让宿主启用临时标记。等待新输入再推进，不调用接管或分配采集身份。拒绝、退出和换运行均清标记，旧回执无效。

**鼠标取消。** 仅在本次试玩的鼠标主键被强制释放时，从[宿主按压登记](../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L112-L134)移除，向 Worker 转发画布 `blur`，仅鼠标取消且页面可见、窗口和画布仍实际聚焦时补 `focus`，再补兼容 `mouseup`。不要调用宿主 `canvas.blur()`。在[模板焦点通知](../../apps/playground/playtest-template-pointer/SavePointer.ts#L64-L87)触发的 [`releaseInput('native-focus')`](../../packages/engine/src/playtest/game.ts#L1421-L1432) 中，仅本次试玩走 `store.releasePointers()`。真实失焦仍由宿主发 `keyup`。普通预览、真实松手和其他模板沿用原逻辑。Web 若不能保证先取消再松手，保持关闭。

**退出。** 主动返回或进入失败时，按原帧 ID 重建，目标失效明确提示，不跳尾。工作台停止预览或启动其他运行时，只清理临时试玩状态，保持归档面板关闭。第 0 步恢复只读画面，非零帧走 [`seekInteractiveArchive`](../../apps/playground/src/workbench/playtest-panel.ts#L2668)。用内部 `ReplayPublication.memoryOnly` 在 [`finishReplay`](../../apps/playground/src/workbench/playtest-panel.ts#L1188) 跳过 `note`、`saveProbe`，同时避开 `noteCheckpoint`。正常存档的 `snapshot` 和 `replace` 零调用，采集身份、录制帧、分支和观测零新增，原档哈希、修订与播放头不变。

<a id="tools"></a>

## 5. G9、G7、G10　独立播放器与诊断

### 5.1 G9　导入一次，按具体副本重开

复用 [`bundle-player`](../../apps/playground/src/playtest-bundle-player.ts#L121-L221) 的资源、时间轴和 `openArchiveStore`。轻量反馈包继续用 `bundle-replay`。浏览只读状态和反馈，原画面需要匹配引擎及独立预览源。

1. **副本。** 同源目录共享 OPFS。仅用户明确导入完整档时新建副本。导入会清掉副本的文件播放头。仅在验收时比较源文件导入前后哈希，并以导入完成时的副本为只读基线。重开使用副本名，不按录制身份或反馈 ID 猜文件。一个播放器复用一个归档 Worker，退出时关闭。占用时提示关闭另一页后重试。启动失败的 Worker 已关闭，重试时新建一个并按原副本名重开，不自动重导或建并发池。
2. **先验后切。** [导入和重开](../../packages/engine/src/playtest/browser-store.ts#L198-L226)携带预期构建和可选目标。[Worker](../../packages/engine/src/playtest/archive-worker.ts#L376-L426) 统一核验完整档、构建、资源、录制身份与目标。防止通用 `selection` 或当前副本的提前返回跳过检查。用 `frameTarget(timeline, step, frameId)` 同时处理第 0 步与普通帧，指定反馈则用 `feedbackById` 复核同一帧。指定反馈必须给路线，缺失就要求选线，不扫描猜测。通过后才 `switchArchive`，失败清理暂存，当前档与副本数不变。
3. **默认目标。** 显式目标错误立即拒绝。未指定时优先用导入回执 `target`，可来自文件播放头或有效活动线尾帧。缺失则查 `branches(id)`，`needsRepair` 要求选线或修复，正常取实际活动线尾帧。重启后重开尊重本次选择。
4. **读取。** 沿用 [`openView`](../../apps/playground/src/workbench/playtest-panel.ts#L2193-L2220) 的 `expectedArchiveId` 和 `anchor`，有帧 ID 时带上。反馈也绑定副本和目标。切换后取消旧请求，丢弃迟到结果。禁止浏览写观测、接管、反馈编辑及分支导出。G8 不借此导入路径。

### 5.2 G7　按需比较手动步进的实际末帧

对照 [1game 原始与重建投影比较](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages-public/cli-1gameplay/src/runtime/check-render.ts#L289-L321)。拟为 [`step`](../../scripts/playtest-archive.mjs#L306-L319) 加 `--check-render`。旧端会明确拒绝该参数，在输入 JSON 顶层加 `checkRender` 却会被静默忽略。未指定参数时不采样。首批限定 Chromium、Full `template_debug`、Direct 和 `gameProbe:1`。只比较当前树、层序与选定的 [`visible`、`position`、`rotation`](../../bridge/jsb_runtime_observation.cpp#L508-L558)。

1. **采原样。** [最后一次实际步进](../../apps/playground/src/playtest-cli.ts#L78-L124)收到确认后、停录前，记录运行、采集身份、实际步与视口。`captureStep` 回执只有步号和条件匹配等信息，采集身份沿用开始录制回执和写入回调。用 `runner.gameProbe` 读取树和属性，`screenshot: false`。前后复核目标稳定，不能单凭 `capturePaused` 判断。无新增帧跳过，提前结束按实际末步。录制态不调用要求回放停帧的 `hit()`。
2. **取主档位置。** `recordingThrough()` 只表明接收。用 `commitRecording()` 确认相同步写到临时档，核对写入回调的 `captureId`。正常停录后，在 [`appendAtHead` 成功且仍持原写锁时](../../scripts/playtest-run.mjs#L590-L616)取 `live.frameTarget(timeline, committedThrough)` 和 `live.revision`。单独返回主档末帧与修订，保留原 `frameId` 的起点语义。
3. **独立重建。** 在用于重建的同一只读快照内显式核对修订、路线、实际末步和帧 ID，复用 `storePlan` 的修订检查。现有 [`capture` 检查](../../scripts/playtest-archive.mjs#L54-L68)写死 `original`，[`expectedFrame`](../../scripts/playtest-run.mjs#L622-L633) 只比内容。仅添加反馈就会改变修订，即使末帧未变也应报告不可比。扩展[观测分支](../../scripts/playtest-run.mjs#L663-L686)，无截图、无命中时仍能读场景，并核对契约、初值和已验证的停帧。
4. **比较。** 两次运行 ID 必须不同，各自与请求匹配。向[比较器](../../apps/playground/src/workbench/playtest-render-comparison.ts#L9-L51)传完整 `gameProbe.run`，验证 `run.buildKey` 存在且相同。CLI 报告顶层 `buildKey` 不能代替。还要核对发行版本、视口、DPR、查询与返回属性。身份不符或证据不够报 `unavailable`，可比范围内有确定差异报 `mismatch`，覆盖完整且一致才报 `match`。用独立的 `renderCheck` 返回比较结果，保留[步进结果与退出语义](../../scripts/playtest-archive.mjs#L799-L803)、条件失败原因和提交位置。缺少采样或比较失败不回滚已提交输入，不自动重发。首绘、像素和逐输入自动对照暂缓。

### 5.3 G10　一次恢复，同时读命中与场景

仅为 [`frame plan`](../../scripts/playtest-archive.mjs#L461-L508) 增加命名任务 `hit-render`，沿用普通 `hit`。分派入口和 `mixedFramePlan` 都要识别新操作。下例为拟议的 `--plan-file` 内容，节点路径取自本轮样本。

```json
[{"taskId":"button","op":"hit-render","at":{"timeline":"original","step":3},"point":{"x":0.02,"y":0.02},"field":"/count","render":{"tree":{"depth":4},"props":[{"path":"/root/PlaygroundEngineBootstrap/Front","property":"visible"}]}}]
```

- 在同一只读快照预检修订、任务 ID、帧和[探针参数](../../packages/engine/src/browser/dedicated/worker-game-probe.ts#L81-L119)。只恢复一次，在[现有命中入口](../../apps/playground/src/playtest-cli.ts#L203-L219)确认绘制，用 `gameProbe({runId, hit, tree, props, screenshot: false})` 同时读取。与 G7 共用内部场景读取。可选 Store 在同一停帧读取，`field: ""` 取根，缺失值与 `null` 分开。沿用节点和字节预算。
- 返回并列的 `hit`、`render` 及可选 `runtimeStore`。核对副本、运行、构建、路线、帧、路径、属性及[根视口实际命中点](../../bridge/jsb_runtime_observation.cpp#L306-L322)。原生坐标含 `viewport.position` 偏移，回执仅含尺寸。首版只支持能确认原点为零的根视口，禁止用 CSS 尺寸或 DPR 反推。按向量计算精度允许舍入，仍要求点在视口内。实测 300×150 根视口，`(0,0)` 命中前景，`(1/3,1/3)` 得 `(100,50)`。`x=0.999999` 得 299.99969482421875，返回空命中。`x=0.9999999999999999` 三次均返回 `not_ready`。保留不可用原因，不能当作空命中或有效命中。
- 丢项、错点或身份不符只失败该项。纯离线任务零启动。旧 CLI 普通及 `--compat` 下新任务返回 `invalid_task`，其他离线项仍可成功，进程退出码可能为 0。调用者检查 `ok`、`failures` 和各 `taskId` 回执。禁止把渲染字段塞进旧 `hit`，旧端可能忽略后报成功。无需全局渲染开关或跨任务调度。

<a id="release"></a>

## 6. 验收与交付

### 6.1 开发验收清单

将反例加入现有[归档](../../packages/engine/test/playtest-archive-storage.test.mjs)、[录制](../../packages/engine/test/playtest-recording.test.mjs)、[定位](../../packages/engine/test/playtest-reposition.test.mjs)、[CLI](../../packages/engine/test/playtest-record-output.test.mjs) 和浏览器测试。以下是验收要求，不能由第 2 节的隔离实验替代。

| 用例 | 项目 | 应通过的场景 |
|---|---|---|
| T01 | G1/G2 | 新建父项后写入、删除、数组追加后写子项成功。跳号后补齐、删数组项后补回、混合根替换、末值冲突均拒绝。同初值合并成功，异序数组迁移拒绝 |
| T02 | G1/G2 | 区分 `99→3`、多一笔与缺明细。8,193 及 16,387 个同刻空输入不丢实际历史。60 Hz、10 秒窗口，第 15 步三笔、614 和 615 各一笔，末步可退两笔 |
| T03 | G1/G3 | 复跑 3.2 五例，加小帧、字节满、慢写与中断。完整帧只落一次，半帧不可见，结果未知不重发 |
| T04 | G1/G4 | 64、65、128、129 笔按版本报告覆盖。旧档伪空各读取端一致。父切点 0、1 的矛盾分支首写被拒，修订不变 |
| T05 | G3 | 尾帧 5 连退到 2，6 在途则到 3，首写分支仍到子线 3。分别延迟停录与绘制，停一次，拖动松手不提交 |
| T06 | G3/G5 | 首次定位前、续播后暂停前各刷新一次同档，均完成开篇操作。复验中再次刷新、换线再切回、换目标或尾帧均停止旧操作。覆盖早晚取消、待松键、空录制、目标被裁与并发 |
| T07 | G5 | 第 8 步准备后只播放一次 9–60。另用长录制重开面板 2×、宿主 4×，缓冲中可暂停。旧 ID 和迟到绘制不改新位置 |
| T08 | G2/G5 | 第 0 步双端控制，首帧前暂停合法。同刻输入逐帧可达，调速不改物理增量 |
| T09 | G2 | 复跑 3.3 的两类缺口和大字段。初始或停稳后 KV 改变、新增效果拒绝，原合法效果保留。空接管可重试，已建分支不重复 |
| T10 | G4 | 单笔根 5，4 不可读，5/6/8 可退 0/1/3。另测根双笔、根首笔完整、根空、后继空、后继首笔完整、根无 KV 变化。完整指 1game 的 `full` 记录。按 3.4 核对继承、删除、后继、共享帧身份和已知差异 |
| T11 | G2 | 旧驱动不能证明现场则限制严格接管。复杂物理直装按构建测跳跃、平台、接触、关节和 Jolt 轨迹，缺证据走合法重演或只读 |
| T12 | G6 | 缩放往返有无移动、同尺寸平移、48 个待处理移动、拒绝和失焦。等待中松手、重按再缩放，新按压仍有效。不重复点击或取消，原线 3、分支 4 |
| T13 | G7 | 追加和替换均取主档末帧。仅反馈改变修订、不同构建、错视口、截断、属性变化、提前结束与零新增均正确分类。旧端拒绝参数且档不变 |
| T14 | G10 | 一项一次恢复。错运行、错帧、丢项、错点、原点未知、分数与临界坐标、超限均逐项处理。两种旧端模式保留离线结果，检查回执和退出码 |
| T15 | G8/G9 | 试玩第 0、3 步按住空格取消鼠标、双键、实际切窗、隐藏和返回、迟到确认及异常退出。初值 0、2 不误增，右半区再点只加 1。播放器独立测错构建、缺资源、错帧、跨副本分页和重复导入。第二页被占用时首页仍可读，释放后第二页重建 Worker 重开，数量、修订和副本哈希不变 |
| T16 | 全部 | 真正落盘运行开篇流程，重开核对所有路线。记录定位耗时、在途事件与字节、写入确认和历史展开。异常退出不发布未确认位置 |

### 6.2 复跑、合入与撤回

本轮重新执行的选定基线 **1,242 项通过**，其中 GodotAI 引擎 459、工作台 572，1game 录制 47、CLI 146、四个示例 18。隔离实验和其中重复的 77 项未计入总数。下列命令从两仓共同父目录运行，使用 Node 24、已安装依赖和匹配产物。改动引擎后先在 GodotAI 根目录运行 `pnpm --filter @godot-js/engine test` 重建。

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

**Web 复跑。** 在 GodotAI 根目录用[官方构建工具](../../scripts/test/build-browser-engine.mjs)和[组站脚本](../../apps/playground/scripts/build.mjs)生成匹配站点。本轮在独立目录增量编译，复用了已生成的资源和校验过的 SDK。下例适合重新构建，依赖已就绪的 SCons、Emscripten、Godot 导入器、Chromium 和 Playwright。已有匹配站点与录制时，设好 `FULL`、`RECORD` 和 `OUT`，可直接从 `tests=` 开始。`OUT` 使用源码树外的新目录。最后的性能采样单独运行，不计入功能测试结果。

**本轮 Web 结果。** 9 组既有脚本通过，覆盖 `cli-hit`、`current-fork`、`replay-control`、`checkpoint-seek`、`pointer`、`render-evidence`、`player`、`live`、`rolling`。这些脚本验证既有能力，未覆盖全部新增交互。指针分支重开后存档值为 4，播放器完成离线导出和重开。长档保留 2,400 帧，定位核验至 2,200。普通录制与滚动录制分别结束于 1,440、2,422，接收、写入和发布一致，无缺帧。这里记录的是本轮实测位置，不要求复跑的实时录制具有相同长度。未跑性能基准，未验证复杂物理全量直装。

```bash
set -eu
: "${GODOT_SRC:?Godot 源码目录}" "${GODOT:?Godot 导入器路径}" "${OUT:?源码树外的新目录}"
mkdir -p "$OUT"
export GODOT GODOT_IMPORTER="$GODOT"
FULL="$OUT/site"
RECORD="$OUT/counter.godotrecord"
pnpm --filter '@godot-js/react-browser...' build
node scripts/test/build-browser-engine.mjs --godot-source "$GODOT_SRC" \
  --build-dir "$OUT/web" --profile full-engine-v1 --target template_debug \
  --execution-model window --out "$OUT/engine.json"
node apps/playground/scripts/build.mjs --engine-report "$OUT/engine.json" \
  --execution-model window --work-dir "$OUT/export" --out "$FULL" --skip-sdk-build
echo '{"steps":[{"steps":1},{"steps":59,"input":[{"action":"increment","pressed":true}]}]}' > "$OUT/input.json"
node scripts/playtest-archive.mjs record "$FULL/playtest/native-template.json" \
  --site "$FULL" --input "$OUT/input.json" --out "$RECORD"
tests=apps/playground/scripts
for name in cli-hit current-fork replay-control checkpoint-seek pointer render-evidence
do
  node "$tests/browser-playtest-$name-test.mjs" --site "$FULL" --out "$OUT/$name"
done
node "$tests/browser-playtest-player-test.mjs" --site "$FULL" --out "$OUT/player" --archive "$RECORD" --review
node "$tests/browser-playtest-live-capture-test.mjs" --site "$FULL" --out "$OUT/live" --stop-capture
node "$tests/browser-playtest-live-capture-test.mjs" --site "$FULL" --out "$OUT/rolling" --rolling --capture-state --stop-capture
node "$tests/browser-playtest-checkpoint-seek-test.mjs" --site "$FULL" --out "$OUT/benchmark" --benchmark --samples 20
```

**合入顺序。** 先合 G1/G2 和 G4 回归，再合 G3/G5 并跑 T16。G6、G9 状态浏览可独立交付。G7/G10 需通过真实站点的新增采样用例，G8 还要验证实际输入与零写入。按[本地交付验证](../playtest.zh-CN.md#本地交付验证)区分复用、新建和重演，报告样本数、P50、P95 和失败。热定位 P95 ≤ 50 ms、松手至绘制 P95 ≤ 100 ms 作为实验目标，不能用单元测试耗时代替。

**撤回。** 发现错误回退、重复消费、错写分支或污染源档，关闭对应入口，核实在途写入，保留原档和兼容读端。诊断失败单独报告。未通过的扩展能力不随核心功能启用。
