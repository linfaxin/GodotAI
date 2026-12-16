# GodotAI Store 回放对齐 1game · 第八版实施方案

**建议开工，但不宜把完整对齐作为本批交付承诺。** 9 项可在下表范围内开发，G4 只补普通滚动回归。核心先做 G1、G2、G3、G5。G7、G8、G10 的 Web 验收需要匹配的 Full/debug 站点，G9 的状态浏览可先独立交付。

**首批用户验收。** 父线第 5 帧接管后，新分支第 6 帧正在写入。连续点击三次后退，只停录一次。确认实际写到 6 后，按新分支依次停在 5、4、3。重开面板能暂停、调速，宿主能接续控制。按原输入播放后再次接管，重开核对每条路线的实体帧、Store、KV 和声明范围内的可撤销历史。发生未确认写入时，不重复输入或建支。

已拉取并核对两仓 `origin/main`，基线为 [GodotAI 5ac6faa8](https://github.com/linfaxin/GodotAI/tree/5ac6faa8a35572d5b1b856e121159e825d8c1839) 与 [1game-engine 2b3f78a5](https://github.com/1GameEngine/1game-engine/tree/2b3f78a55ee12966eade967935a44027d292a505)。本稿沿用[第七版](store-replay-alignment-v7.zh-CN.md)编号，可单独用于分工和验收。六个子会话独立验证操作恢复、滚动、播放、输入、播放器和渲染。另做录制确认与命中坐标实验。以下是待实施方案，隔离原型没有并入产品。

[开工范围](#scope) · [验证结果](#proof) · [历史和接管](#store) · [交互和试玩](#player) · [播放器和诊断](#tools) · [验收与发布](#release)

<a id="scope"></a>

## 1. 开工范围与第七版修订

| 项目 | 这次做什么 | 相对第七版的修订 | 交付边界 |
|---|---|---|---|
| G1 提交历史 | 校验前态、空帧、分批操作，区分接收、写入和发布 | 同一草稿逐条应用时禁止数组中途产生空洞。补齐回执丢失场景 | 保持既有容量和档案格式 |
| G2 恢复接管 | 统一可退窗口，接管前复核真实现场 | 恢复、同初值合并与异初值迁移分别验收 | 和 G1 并行。旧驱动能力不足时保守回退 |
| G3 连续定位 | 复用现有停录入口，在面板内连续单步 | 成功停录要有原命令回执。不能用当前模式推断上一次操作成功 | 与 G5 合并修改面板，保持宿主互斥 |
| G4 滚动保留 | **只补回归**，保留普通滚动 | 新增多笔和空步对照。两端撤销序列存在实质差异 | 不删真实提交，不放开严格历史滚动 |
| G5 播放控制 | 面板和宿主操作同一次播放 | 控件在重开面板后可达，第 0 步也发播放 ID | 复用现有控件，保留只读浏览倍率 |
| G6 鼠标交接 | 跨坐标映射的旧按压只取消一次 | 区分录制交接与试玩失焦，不全局修改输入行为 | 仅画布主鼠标，复杂手势另验 |
| G7 渲染比较 | 对比手动步进批次末帧和同帧重建的场景 | 明确临时档与主档身份、采样时机和平台条件 | CLI 先开发，首绘和像素一致性后置 |
| G8 只试玩 | 内置 SavePointer 模板进出不写入原档或正常存档 | 第 0 步也有误点击，先取消旧手势再补松手 | 默认关闭。G2、失焦和零写入验收后启用 |
| G9 独立播放器 | 显式导入或重开完整档，按选定位置只读浏览 | 复用同一套切档前检查，覆盖初始帧、同源副本与跨构建 | 状态浏览先行，原画面需独立预览源 |
| G10 联合诊断 | 一项 Web 任务读取命中、树、属性和可选 Store | 加入请求坐标与实际命中点的核对，兼顾浮点误差 | 旧任务不变。实际采样需匹配站点 |

**分工。** 引擎负责 G1/G2 和 G4 测试。工作台统一处理 G3/G5 与 G2 拒绝后的清理。输入侧 G6 可独立合入，G8 先做隔离。G9 的完整档检查集中在归档 Worker。G7/G10 可分别写测试和实现，协调同一 CLI 文件的合并。正式启用按第 6 节分项验收。

**复杂度约束。** 复用 SQLite 事务、稳定帧 ID、现有 Session、录制回执和播放器。无需新档头、表、永久索引、隐藏前缀、后台裁剪、全局调度器或第二套播放接口。引擎各自读写自己的归档。本批不做通用档案修复工具、跨任务缓存或公开 SDK 扩展。

<a id="proof"></a>

## 2. 本轮实证与开工限制

| 验证对象 | 观察结果 | 证据范围 |
|---|---|---|
| 提交恢复 | 第七版草稿能错误地接受“先写数组下标 1，再补 0”。相同初值的合并还误拒 5 类合法操作。修订原型通过 15 组对照及 77 项既有回归 | 隔离的 Store 与历史实现，未替换归档绑定的旧运行时 |
| 滚动后接管 | 6 种提交分布各测新根与下一步。只用当前值写入时 12/12 相同，读取上一笔再写时 4/12 不同 | 两侧原版归档与接管流程、测试宿主。样本数不代表线上概率 |
| 录制确认 | 10 组中可区分步进回执丢失、停录回执丢失、分块未完成及发布失败。写入帧数相同仍可对应不同结果 | 原版控制器、Session、录制器、Worker 逻辑和 SQLite，人工设置在途量及故障 |
| 播放控制 | 原面板在播放时关闭，重开后控件仍隐藏。复用控件后面板 2×、宿主 4× 同步，缓冲中暂停到第 4 帧。从初始画面启动也通过 | Chromium 真实面板与播放控制，驱动、存储、绘制用适配器 |
| 试玩失焦 | 按下未松手，先发合成松手会使第 0、3 步的存档从 0、2 变成 1、3。画布先失焦则值不变，再真实点击只写一次 | Chromium 154 测第 0、3 步，Godot 4.6.1 无头复核第 3 步，完整 Web 投递顺序与焦点恢复待验 |
| 独立播放器 | 两个同源目录实际共享 OPFS。B 导入跨构建 A 会拒绝，原重开路径却能切到 A。初始帧地址错误时也会先切档。原型两例均保留 B 和原有 2 份文件 | 真实 CLI 包、播放器页面、Worker 与 SQLite 测试档，未验证原画面 |
| 步进采样 | 接收至第 2 步时写入回调仍未触发。替换 1→3、追加 3→5 均显示返回的 `frameId` 为起点，临时档与主档的末帧 ID、修订也不同 | 真实 CLI 方法和 SQLite 写入，页面运行模拟 |
| 命中坐标 | 100×100 视口中 1/3 映射为 33.333335876…，接近 1 的坐标可舍入到右界。模拟错点仍能通过原回执解析 | Godot 无头验证向量运算，真实 Worker 解析器配模拟样本。没有完成原生命中查询 |

**真实 Web 验收目前受阻。** 本地缓存站点启动报 `E_WORKER_CONFIGURATION_FIELDS`，按官方流程刷新副本报 `E_WORKER_SDK_EXPORT_DRIFT`。当前原生二进制也未提供视口命中接口。需要用匹配当前源码、Worker SDK 和引擎产物的 Full/debug Direct 站点，先跑一次录制、回放和命中冒烟测试。保留构建校验，不为旧测试站点增加兼容分支。该限制影响 Web 联测和正式启用，不阻塞下述代码开发。

<a id="store"></a>

## 3. G1、G2、G4　历史与接管

### 3.1 归档前态和逐笔操作

**定位与读写。** 使用 `archiveId + timeline + frameId` 定位，按父链读取。可见帧序号、模拟步和提交笔数相互独立。参照 [1game 提交日志](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/store-journal-capture.ts)，同一步多笔及净变化为零的真实提交均保留。

- `storeCommits: []` 要求末值等于本路线前态。首帧比初始值，分支首帧比父切点，跨页带前驱。已裁根只从可证明的状态起算。缺字段表示未知。普通追加和[分支首帧直写](../../../packages/engine/src/playtest/archive.ts#L1439-L1449)在原事务内拒绝矛盾，修订与路线不变。
- [审计](../../../packages/engine/src/playtest/archive.ts#L853-L870)、[分页及导出](../../../packages/engine/src/playtest/archive.ts#L1575-L1700)、[检查点历史](../../../packages/engine/src/playtest/archive.ts#L1729-L1840)共用前态核对。旧档遇伪空或缺口，从可信末值重新累计。无法确认时拒绝严格直装。每批倒查 32 帧，空帧校验但不计笔数。到可信基线、实际断点或 8,192 条、8 MiB 限额为止，按正序返回覆盖范围。
- [操作应用](../../../packages/engine/src/playtest/store.ts#L326-L354)在同一前态重建时，按顺序在已有草稿内验路径并应用，后项可引用前项新建的父对象。直接父项为数组时，沿用合法下标检查，禁止逐项删除和跳号赋值，允许写入末尾下一项。数组结构编辑沿用整数组操作。根替换必须单独出现。每笔仍与[记录末值](../../../packages/engine/src/playtest/store-history.ts#L116-L138)精确核对，冲突不得安装。
- [`mergeFrom`](../../../packages/engine/src/playtest/store-history.ts#L148-L165)先完整校验来源，保留 `requireOperations`。规范化的初始状态内容相同时可直接复用已验证的逐帧状态，避免重复套用操作。仅比较一次初值，不能只看对象引用。不同初值继续检查目标路径、数组顺序与默认值，冲突仍拒绝。无需新增迁移模式。

**核验范围。** [Session](../../../packages/engine/src/playtest/session.ts#L475-L482)发送重演源时省略提交明细，[逐帧比较](../../../packages/engine/src/playtest/game.ts#L1181-L1184)核对帧末等字段。第 3 帧的 `2→3` 改成 `99→3` 后，帧末一致，第 8 帧退两笔却可能分别得到 2、99。定位摘要注明安装点和实际重演范围。跳过的前缀或缺失的明细不得标为逐笔核验。逐笔对照先用于回归，核对数量、顺序、状态并忽略墙钟，发现冲突则拒绝依赖冲突记录的接管。

**容量。** 保持 v7 的 64 笔与 v8/v9 详细模式的 128 笔。129 笔时可能只有末值，明确报告明细不可用。1game 此样本可退三笔到 126，仍是差距。扩容另验编码、转义后分块、在途事件数和字节、终止回执及旧端兼容，本批不改上限。

### 3.2 录制成功需要哪些证据

继续使用 [`PlaytestRecording`](../../../packages/engine/src/playtest/recording.ts#L111-L175) 的 `acceptedThrough`、`committedThrough`、`publishedThrough`。不增加额外状态机。以下数字依次表示连续接收、已写入录制器所绑定的档、已完成发布回调的末帧。实验只录 1 帧，共 128 笔，每笔替换 2 KiB 字段，已有 25,000 B 在途。前 3 行改变[默认 64 个事件槽位](../../../packages/engine/src/browser/dedicated/worker-protocol.ts#L15-L19)的已用数，后 2 行单独注入故障。

| 场景 | 三项进度 | 判定与恢复 |
|---|---|---|
| 已用 57 个槽位 | 1 / 1 / 1 | 5 个分块、帧和步进确认均到达。另核对停录回执后才能定位 |
| 已用 58 个槽位 | 1 / 1 / 1 | 帧已写入，步进确认丢失。保留已写位置，停止后续输入 |
| 已用 59 个槽位 | 0 / 0 / 0 | 只收到分块。驱动仍显示第 1 步，重开无第 1 帧。不可生成半帧 |
| 仅丢失停录确认 | 1 / 1 / 1 | `describe` 可显示 `parked`，仍不能宣布本次停录成功 |
| 发布回调失败 | 1 / 1 / 0 | `publish-failed` 时第 1 帧仍可重开，`firstMissing` 可为空。保留数据，禁止自动接管 |

[停录定位](../../../apps/playground/src/workbench/playtest-panel.ts#L3870-L3897)要求原命令和录制身份匹配、`captureSeek` 确认、录制结果 `complete`，并核对驱动停步与三个进度一致。`describe.captureSeek` 仅声明能力，`waitForCommit(0)` 成功也不能证明预期的第 1 帧存在。

**恢复原则。** 驱动回执丢失时停止当前操作链，展示最后确认范围，关闭不可确认的运行后从已保存档重新准备。原写入回执丢失时只走[已有重开及原写入查询](../../../packages/engine/src/playtest/recording.ts#L192-L227)，不能核实则保留未确认状态。不重发输入、不重新建支。CLI 手动步进另有临时档，只有主档事务成功才能对外宣布已保存。

### 3.3 可撤销窗口、安装与现场复验

1. **统一时间。** 固定步以满足 `(当前模拟步 − 提交模拟步) × 1000 ≥ 窗口毫秒 × tickRate` 的最后一笔为基线，同一步多笔取末笔，基线不计可退笔数。纯输入不推进模拟时间，变步长用实际增量。[结算](../../../packages/engine/src/playtest/game.ts#L1093-L1113)、[裁剪](../../../packages/engine/src/playtest/store-history.ts#L169-L188)、安装和[资格判定](../../../packages/engine/src/playtest/game.ts#L220-L244)用同一规则。
2. **只保留一个连续起点。** 私有索引 `-1` 表示从初始化完整覆盖。遇 `historyGap` 或 `commits === undefined` 时保留诊断记录，按当前真实末值与本步时间重设基线。已有本步正确末条就复用，同值不能沿用旧时间。删头同步修正索引。安装成功才发布新索引。保留初始化完整覆盖的既有例外，其余按 `commits`、`durationMs`、`full` 分别判断笔数、时长和完整性。
3. **恢复失败有退路。** 按[已有策略](../../../packages/engine/src/playtest/recovery.ts#L7-L74)合格检查点可直装，直装不合格或失败才从合法前缀重演。旧档绑定原构建，新规则不会自动修复旧运行时。两条路径都不能恢复目标现场时只读。旧驱动无法通过 `describe` 证明现场复验能力时禁止严格接管。
4. **接管前复核。** 效果入队且停稳后记下位置、Store、KV、待处理效果。[改变输入之前](../../../packages/engine/src/playtest/game.ts#L2209-L2231)再次核对及重算历史资格。普通接管保留未改变的合法效果。第 0 步录制沿用 `record`，核对初值与 KV。显式建支在[持久化前预检](../../../apps/playground/src/workbench/playtest-panel.ts#L3995-L4022)，写后现场变化只返回已建分支和 `ready: false`。
5. **失败不污染现场。** 未分配采集身份且未收帧就拒绝，只清理临时监听。普通空接管取消只撤销该操作生成的临时指针变化。真实事件已到则重建。断联及不确定写入按 3.2 处理。

### 3.4 G4　保留普通滚动，记录多笔差异

[1game](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages/1gamerecord/src/player/replay/prefix-detach.ts#L66-L107)在新根没有完整快照时把多笔增量重建成一条完整状态。[GodotAI](../../../packages/engine/src/playtest/archive.ts#L1776-L1796)保留能还原的根内提交。根为 `9→10` 且均为增量时，两端可读序列分别为 `[10]`、`[9,10]`。按“取上一笔，无则取当前值，再加 100”接管，分支重开分别是 110、109。根已有完整快照或根为空步时，本轮两端一致。

**决定保留 GodotAI 的真实提交。** [诊断模式](../../playtest.zh-CN.md#L855-L862)只承诺用于排查。保持 `partial/retention` 提示，测试终态、KV、分支及真实可退范围。玩法若依赖历史，应声明严格要求或把必需撤销栈存入受控 Store，完整录制用 `retentionSeconds: 0`。沿用[滚动资格](../../../packages/engine/src/playtest/game.ts#L362-L370)，不静默降级。此前单笔项目连续 960 步都找不到能再退三笔的新根。出现真实严格需求并证明覆盖、存储与写入成本前，不启动新裁剪算法。

<a id="player"></a>

## 4. G3、G5、G6、G8　工作台和输入

### 4.1 G3　连续单步只停录一次

1. [录制历史条](../../../apps/playground/src/workbench/playtest-panel.ts#L334-L413)拖动和松手只预览已确认数据。有效选帧用[结束录制并回看](../../../apps/playground/src/workbench/playtest-panel.ts#L1392-L1412)明确提交。未选或收起时回最终确认尾帧。录制及本次等待中单独显示可用的前后步按钮，首次操作提示将结束录制。保留其他互斥。
2. 第一项同步占用面板操作，复验档、运行、采集身份与目标。非法请求不停录。复用 [`endCapture(..., true)`](../../../packages/engine/src/playtest/session.ts#L271-L289)，只有明确等待结算或写入且已出现进度时才有限重试。未消费输入保留，原暂停状态不变，不替玩家推进。
3. 按 3.2 确认后，在[原停录定位方法](../../../apps/playground/src/workbench/playtest-panel.ts#L3900-L3924)内用私有 `delta` 计算首个相对目标，和精确地址互斥。从 `committedThrough + delta` 在可见范围直接定位。后续点击以最近成功停帧为起点，在当前面板用一条 Promise 链串行执行。只合并相邻预览，不合并单步。
4. 本次录制的首写可能创建子线，跟随停录回执的实际路线。共享前缀仍按实体帧 ID 复核。同档同线刷新继续，用户改选、换档或取消立即废弃后续项，切回不恢复。精确目标被裁时返回已写范围、`parked: null` 和原因，仅预览滑条可调整到新根。
5. 停录发出前取消不改现场，发出后先核实原结果。首个停帧确认后取消就保留它。空录制不制造第 1 帧，失败停止后续定位。宿主旧接口继续按原互斥处理。

### 4.2 G5　让正在播放的运行可以被控制

- **共用播放入口。** 非零帧只在 [`runOperation`](../../../apps/playground/src/workbench/playtest-panel.ts#L2684-L2725) 内准备可执行停帧。释放 `pending` 后复核请求，再调用 [`resumeReplay`](../../../apps/playground/src/workbench/playtest-panel.ts#L3420-L3498)，不能在同一次互斥内嵌套入队。已停稳则直接续播。同目标只发布一个 `replayId`。
- **初始帧也可控。** 从[第 0 步](../../../apps/playground/src/workbench/playtest-panel.ts#L2735-L2765)播放时，内部把已确认的初始画面交给 `startReplay`。复验起点、尾帧和当前运行，沿用 `seekArchive` 从 0 实时执行，传入同一暂停信号、倍率与状态回调。首帧前暂停且只确认至 0 时保留初始画面，旧驱动拒绝则报告限制。不得伪造第 1 帧或放宽宿主的停帧参数。
- **按钮真正可达。** 当前播放会关闭面板。重新打开时，按 `hostPlayback` 显示[已有播放和倍率控件](../../../apps/playground/src/workbench/playtest-panel.ts#L2280-L2293)，随 [`publishReplayState`](../../../apps/playground/src/workbench/playtest-panel.ts#L596-L605) 刷新。操作按当前 ID 调 [`pauseReplay` 与 `setReplayRate`](../../../apps/playground/src/workbench/playtest-panel.ts#L3519-L3555)。准备、缓冲可暂停，就绪后允许 0.25–4×。结束恢复只读绑定，0×、5× 只供浏览。逐帧核验不跳步，不改物理增量。
- **摘要刷新。** [定位完成](../../../apps/playground/src/workbench/playtest-panel.ts#L2530-L2544)和[读取续播目标](../../../apps/playground/src/workbench/playtest-panel.ts#L2632-L2645)都核对请求、档、路线、运行、停帧和原尾帧 ID。摘要对象替换时最多重读一次，若再次变化或已取消则退出。旧播放 ID 和迟到回执不得改写新位置。

### 4.3 G6　录制交接只处理失效的旧按压

按下时保存[实际归一化矩形](../../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L50-L72)。同一按压曾在不同矩形下采过移动就记到该按压结束。交接确认且接收画布指针时，在 [`activate`](../../../packages/engine/src/browser/dedicated/worker-input-samples.ts#L91-L140) 中仅过滤跨矩形移动过、或当前矩形仍不同的旧 `pressId`。只用已有 `releasePointers` 取消一次，不往队列追加样本。

宽度 `400→800→400` 且没有移动，正常松手仍有效。在 800 时采过 x=240，则不能把归一化的 0.3 当成回到 400 后的 0.6。确认前已松手不结算旧点击。等待中新按压、键盘和手柄保留。交接失败不影响正常拖动。

### 4.4 G8　只试玩限内置 SavePointer

**进入。** 正在录制直接拒绝，先于结束原运行。保留原档、路线与帧 ID。构造 Store 前绑定独立内存 KV。初始化至试玩就绪期间屏蔽画布输入。第 0 步用普通预览，非零帧由 `describe` 确认支持后使用单独的内部 `trial` 命令。复用接管再取消会分配采集身份并提前推进，不适合此入口。

**放行。** Session 复核来源和替换状态。[Worker](../../../packages/engine/src/browser/dedicated/worker-playtest.ts#L102-L118)要求当前普通预览已就绪且绘制确认，无录制、验证或替换。控制器核对模板、位置、时钟、G2 资格和待处理效果。先释放旧输入，等普通预览收到新的真实输入才推进。不走依赖采集身份的录制输入路径，失败回原帧。

**强制松手。** 仅在该模板试玩的主鼠标强制释放分支，先从[宿主按键登记](../../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L112-L134)移除，再使画布失焦，最后补兼容 `mouseup`。若画布已无焦点，先转发画布失焦事件，避免漏掉[模板原生取消](../../../apps/playground/playtest-template-pointer/SavePointer.ts#L64-L87)。验证重复通知不重复取消，后续点击能重新获得焦点。真实松手、普通预览及其他模板不改。第 0 步同样需要此保护。

**退出与隔离。** 进入、失败回退和退出重建均走 [`seekInteractiveArchive`](../../../apps/playground/src/workbench/playtest-panel.ts#L2492-L2509)。用 `ReplayPublication.memoryOnly` 在 [`finishReplay`](../../../apps/playground/src/workbench/playtest-panel.ts#L1083-L1159) 跳过 `note`、`saveProbe`，避开 `noteCheckpoint`，核验摘要留内存。正常、取消和异常退出均销毁试玩，按原 ID 重建。目标失效提示，不跳尾。正常存档的 `snapshot`、`replace` 零调用。采集身份、录制帧、分支和观测零新增，原档哈希、修订和播放头不变。不能证明隔离时保持关闭。

<a id="tools"></a>

## 5. G9、G7、G10　播放器与诊断

### 5.1 G9　导入与重开共用切档前检查

同源的两个播放器即使位于不同目录，也能看到相同的 OPFS 副本列表。复用 [`bundle-player` 资源和时间轴](../../../apps/playground/src/playtest-bundle-player.ts#L121-L214)，增加明确的完整档导入和重开操作。`bundle-replay` 保持轻量反馈包用途。状态与反馈可先只读浏览，原画面需要匹配引擎与独立预览源。

1. [导入与重开请求](../../../packages/engine/src/playtest/browser-store.ts#L198-L226)传入预期构建及可选目标。在 [Worker](../../../packages/engine/src/playtest/archive-worker.ts#L376-L426) 共用完整档校验。先核对文件类型、构建及必要资源，再校验录制身份和地址。不能让通用 `selection` 提前返回而跳过检查。即使命中当前副本也要验证。
2. 绑定具体副本名，使用 `frameTarget(timeline, step, frameId)` 统一解析第 0 步和普通帧。若指定反馈，再用 `feedbackById` 核对同一实体帧。给定路线与反馈 ID 时先解析帧，未提供路线时要求选线。所有检查完成才允许 `switchArchive`，失败清理暂存，原当前档和副本数不变。不要先切档再查第 0 步，也不要按同一录制的反馈 ID 猜副本。
3. 显式目标优先，错误即拒绝。无显式目标先用导入回执 `target`，可能是文件播放头或有效活动线尾帧。缺失时查 `branches(id)`。`needsRepair` 为真要求选线或修复，正常情况按实际活动线选尾，不取列表第一项。导入时文件播放头会被清除，重启按本次选择重开。
4. 只在明确导入时创建持久副本。浏览不写观测，不启用接管、编辑反馈或分支导出。G8 试玩不得借用此导入路径。

### 5.2 G7　按需比较批次末帧的当前场景

参照 [1game 的原始与重建投影比较](https://github.com/1GameEngine/1game-engine/blob/2b3f78a5/packages-public/cli-1gameplay/src/runtime/check-render.ts#L289-L321)。首批仅手动步进，比较同一目标的树、层序及 [`visible`、`position`、`rotation`](../../../bridge/jsb_runtime_observation.cpp#L508-L558)。Web 先限定 Chromium、Full `template_debug`、Direct、具备 `gameProbe:1` 的运行。

1. [最后一次实际步进](../../../apps/playground/src/playtest-cli.ts#L78-L124)确认后、停录前，记录运行、采集身份、实际步与视口。调用 `runner.gameProbe` 读取树和属性，`screenshot: false`。录制端不能复用要求已回放停帧的 `hit()`。采样前后目标必须稳定，不能单凭 `capturePaused` 判断。无新增帧跳过。
2. 复用 `commitRecording()` 确认相同步已写入临时档，并核对写入的 `captureId`。`recordingThrough()` 仅反映接收进度。正常停录后按[主档提交流程](../../../scripts/playtest-run.mjs#L590-L616)在 `appendAtHead` 成功且仍持同一写锁时读 `live.frameTarget(timeline, committedThrough)` 与 `live.revision`。另行返回实际末帧 ID 和修订，不能使用输入起点或临时档的 ID。
3. 独立重建主档该帧，复验两次运行各自身份、相同构建、视口和查询。沿用[比较器](../../../apps/playground/src/workbench/playtest-render-comparison.ts#L9-L51)。可比范围内有确定差异报 `mismatch`，缺证据、目标错位或截断无法判定报 `unavailable`，完整且一致才报 `match`。保留成功提交，不因比较失败重发输入。
4. 本结果只说明采样时状态。若要求首绘，必须另有绑定实际停止步、请求和绘制序号的凭据。普通截图不能替代。首绘、自动检查每次输入、文字、颜色和全面几何检查继续后置。

### 5.3 G10　一次 Web 命中可附带场景和 Store

旧 CLI 会忽略普通 `hit` 多出的渲染参数，仍返回成功。仅为 [`frame plan`](../../../scripts/playtest-archive.mjs#L461-L508) 增加一个明确的命名任务 `hit-render`，旧端能拒绝未知任务。示例为拟议接口。

```json
{"taskId":"button","op":"hit-render","at":{"timeline":"original","step":3},"point":{"x":0.5,"y":0.5},"field":"/count","render":{"tree":{"depth":4},"props":[{"path":"/root/Button","property":"visible"}]}}
```

- 预检任务 ID、修订、帧和[探针参数](../../../packages/engine/src/browser/dedicated/worker-game-probe.ts#L81-L119)。只恢复一次。在[现有命中入口](../../../apps/playground/src/playtest-cli.ts#L203-L219)确认绘制后，用 `gameProbe({runId, hit, tree, props, screenshot: false})` 同次读取。可选 Store 仍在同一停帧读取，`field: ""` 取根。缺失值和 `null` 分开，沿用节点和字节预算。
- [运行脚本](../../../scripts/playtest-run.mjs#L678-L688)把 `render`、`runtimeStore` 与 `hit` 并列返回。核对档、运行、构建、路线、帧、属性、路径和命中点。仅检查回执结构会放过错点。按[根视口实际坐标](../../../bridge/jsb_runtime_observation.cpp#L306-L322)验证点在视口内，允许向量计算的浮点舍入误差，不直接比较双精度乘积。舍入到右界或下界时不得误报有效命中。Web 联测确认坐标空间，证据不足时报告不可用。
- 缺请求结果、身份不符或点位冲突仅失败该项。纯离线任务零启动。保留旧 `hit` 格式。暂不加跨任务合并、多路径数组、日志或性能采集系统。

<a id="release"></a>

## 6. 验收、合入与撤回

### 6.1 开发验收清单

先将反例加入既有[归档](../../../packages/engine/test/playtest-archive-storage.test.mjs)、[录制](../../../packages/engine/test/playtest-recording.test.mjs)、[定位](../../../packages/engine/test/playtest-reposition.test.mjs)、[CLI 输出](../../../packages/engine/test/playtest-record-output.test.mjs)和浏览器测试。下表为待实现行为的验收条件，后置能力只约束各自的发布。

| 用例 | 项目 | 验收条件 |
|---|---|---|
| T01 | G1/G2 | 父项新建后写入、删除、数组追加后写子项可恢复。跳号后补齐、删除数组项后补回、混合根替换及末值冲突均拒绝。同初值合并成功，异序数组迁移拒绝 |
| T02 | G1/G2 | 区分 `99→3`、多一笔和缺明细。8,193 及 16,387 个同刻空输入不丢历史。60 Hz 下 10 秒窗口，第 15 步三笔、614 和 615 各一笔，末步可退两笔 |
| T03 | G1/G3 | 复跑 3.2 的五种场景，另测 1 笔小帧、字节满、慢写、中断和发布失败。完整帧只落一次，半帧不可见，结果未知不重发 |
| T04 | G1/G4 | 64、65、128、129 笔按版本报告真实覆盖，旧档伪空各读端一致。父切点 0、1 的矛盾分支首帧拒写，原修订不变 |
| T05 | G3 | 尾帧 5 连退到 2，6 在途则到 3。首写分支仍到子线 3，分别延迟停录与绘制。只停一次，拖动松手不提交 |
| T06 | G3/G5 | 切走再切回不继续，同档刷新不丢步。覆盖早晚取消、待松键、空录制、目标被裁、宿主并发和未确认回执 |
| T07 | G5 | 第 8 步准备后只播放一次 9–60。重开面板调到 2×、宿主调到 4×，缓冲中可暂停。尾帧被替换拒续，旧 ID 失效 |
| T08 | G2/G5 | 第 0 步启动也能双端控制，首帧前暂停不报非法第 0 步。同刻输入逐帧可达，变速不改变物理增量 |
| T09 | G2 | 初始或停稳后 KV 改变拒绝。原合法效果保留，新增效果拒绝。空接管取消可重试，已落分支不重复，旧驱动严格接管受限 |
| T10 | G4 | 单笔根 5，第 4 步不可读，5/6/8 可退 0/1/3。再测根两笔增量、首笔完整、空根、后继空、后继完整。核对终态、已知差异、KV、父线删除与分支重开 |
| T11 | G2 | 复杂物理直接恢复分构建验证跳跃、平台、接触、关节与 Jolt 的停帧和后续轨迹。缺证据走合法重演或只读 |
| T12 | G6 | 缩放往返有无移动、同尺寸平移、48 个待处理移动、拒绝、失焦和松手重按。无重复点击或取消，原线 3、分支 4 |
| T13 | G7 | 替换与追加都绑定主档末帧。条件提前结束、无新帧、错视口、截断和属性变化均有正确结果。比较失败不重发输入 |
| T14 | G10 | 单项一次恢复。错运行、错帧、丢项、错点、分数坐标、临界坐标和超限逐项处理。旧端拒绝新操作，离线任务零启动 |
| T15 | G8/G9 | 第 0 和 3 步试玩测准备误按、两种失焦顺序、重新聚焦、回退及异常退出。独立播放器测跨构建、同源不同副本、错帧、缺资源和初始帧，失败保留当前档和文件数 |
| T16 | 全部 | 贯通开篇操作，重开核对父子线。记录定位、在途事件与字节、写入确认及历史展开，异常退出不发布未确认位置 |

### 6.2 复跑与发布

本轮重新执行的基线 **1,242 项通过**，其中 GodotAI 引擎 459、工作台 572，1game 录制 47、CLI 146、四个示例 18。隔离实验和其中重复的 77 项未计入总数。下列命令从两仓共同父目录运行，使用 Node 24、已安装依赖和匹配产物。改动引擎后先在 GodotAI 根目录运行 `pnpm --filter @godot-js/engine test` 重建。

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

站点匹配后在 GodotAI 根目录执行以下联测。先跑录制和命中冒烟测试，再跑其他现有流程及上表新增用例。现有滚动测试不覆盖全部多笔差异。

```bash
set -eu
: "${FULL:?请设置站点目录}" "${OUT:?请设置新的结果目录}" "${RECORD:?请指定匹配的模板录制档}"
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

**交付顺序。** 先合 G1/G2 与 G4 回归，再合 G3/G5 并验收核心流程。G6、G9 状态浏览独立验收。G7、G10 需要真实 Web 样本通过，G8 还须完整输入、失焦和隔离测试通过。按[本地交付验证](../../playtest.zh-CN.md#本地交付验证)区分复用、新建及重演，报告样本数、P50/P95 和失败。沿用热定位 P95 ≤ 50 ms、松手至绘制 P95 ≤ 100 ms 的实验目标，本轮未实测达标。

**撤回。** 出现错误回退、重复消费、分支错写或源档污染，停止对应入口，先核实在途写入，保留原档和兼容读端。诊断失败不撤销成功输入。严格滚动、扩容、任意项目试玩、首绘一致性、复杂物理直装及互动播放器仍需独立验证，不计入本轮完成范围。
