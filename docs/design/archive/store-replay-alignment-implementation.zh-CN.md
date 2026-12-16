# GodotAI Store 回放对齐 1game · 开工方案

**结论　首批可以开工。十项都能开展具体工作，其中七项可做限定范围的实现，三项先做验证。暂不同时承诺十项完整交付。**

首批交付一条可重复的流程。Counter 录制到第 5 帧，第 6 帧正在写入，连续后退三步。写入确认后停在第 3 帧。用户能继续原输入、暂停、接管、写出分支，再打开原线和分支。接管条件变化时给出原因，不能把未经确认的状态写成新路线。另用带存档绑定的测试项目验证 KV，用 SavePointer 验证按压和松手。

评审依据为 [GodotAI 5ac6faa8](https://github.com/linfaxin/GodotAI/tree/5ac6faa8a35572d5b1b856e121159e825d8c1839) 和 [1game-engine cf8ba3e7](https://github.com/1GameEngine/1game-engine/tree/cf8ba3e7965d217217d3cf0958eb43e257cadf0f)。五个子会话交叉复核了[上一版](store-replay-alignment-revised.zh-CN.md)。本版独立给出实施决策，沿用[最初方案](store-replay-full-alignment.zh-CN.md)的 G、T 编号。文中新增字段、行为和处理规则均为拟议改动。

[排期](#start) · [修订与证据](#evidence) · [历史与接管](#history) · [录制中定位](#control) · [其余能力](#rest) · [验收与发布](#test)

<a id="start"></a>

## 1. 开工清单

| 目标 | 现在做 | 完整交付还需要什么 |
|---|---|---|
| G1 提交历史 | 实现。先修虚假完整、稀疏历史漏读，再试验扩容 | 通过真实 Worker 传输、内存与跨端重开测试，才开放扩展模式 |
| G2 恢复和接管 | 实现。统一固定步时间，在执行接管前检查当前历史与宿主存档 | 工作台正确处理拒绝和已经写入的分支。复杂物理逐场景核验 |
| G3 录制中定位 | 实现。复用现有停录入口、定位队列和帧确认 | 通过连续后退、并发落盘、待输入拒绝、取消和裁剪测试 |
| G4 严格历史滚动 | 验证。用现有片段抽取检查新根及下一帧 | 能守住有限撤销窗口、共享分支和导出范围，再开放相应裁剪 |
| G5 统一播放控制 | 实现。与 G3 共用实际停帧、续播和取消逻辑 | 面板与宿主能互相暂停、调速，旧播放身份失效 |
| G6 真实指针与手势 | 验证。原运行持续按住、换运行、失焦各测一次 | 目标和按压归属可证明后才保留，复杂路由按需补采集 |
| G7 渲染比较 | 实现。先修有限采样被当成全树一致 | 原帧与恢复帧的绘制身份可靠后，再自动比较及补几何 |
| G8 只试玩 | 验证。内存存档模板做零录制帧试玩，另测真实存档绑定 | G2 通过，进入、游玩、退出全程不写来源档及正常存档 |
| G9 独立播放器 | 实现。完整档导入、按实际路线与模拟时间回看 | 同页交互等 G5、G8。严格滚动片段另等 G4 |
| G10 批量诊断 | 实现。单个 Web 命中任务附带多个运行态字段 | 其余后端与查询按实际读回能力开放 |

**建议先排两条主线。** 引擎先做 G2 的运行态检查和 G1 的历史正确性，再改采集容量。工作台同时做 G3/G5 的排队与播放，并由同一负责人接上 G2 拒绝清理，避免两人同时修改 `playtest-panel.ts` 的录制生命周期。先合驱动，再启用工作台入口。

**可单独安排。** G7 比较器、G9 只读回看、G10 Web 多字段各有独立提交边界。G4/G6/G8 先写可判定成败的用例。有资源即可并行，主线无需等待。G7 后续自动比较与 G10 都会改 Web CLI，分开合入。首批无需公共会话 SDK、归档迁移、原生补丁或通用任务调度器。

<a id="evidence"></a>

## 2. 相对上一版，哪些结论变了

| 评审方向 | 新证据 | 决策 |
|---|---|---|
| 运行恢复 | 同一固定步有两种时间计算结果，显式建分支与普通接管的落盘时机也不同 | 先统一时间，按分支是否已提交区分拒绝后果 |
| 归档与容量 | 零提交声明可能掩盖状态变化。帧字节、传输字节、恢复后内存差别很大 | 先修读取和校验。256 笔只作实验边界，保留现有格式和上限作为默认 |
| 面板和宿主 | 旧端拒绝含 `target` 的停录请求。[1game 也保留未消费输入并拒绝定位](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/replay/writable-replay-session.ts#L591-L657) | 复用原停录入口。停录时不自动补输入帧 |
| 试玩和交付 | 现有片段、内存试玩及完整档导入可分别验证 | G4 的验证不等扩容，G9 的回看不等只试玩。继续单独约束原档不变 |
| 实施范围 | [1game 的批量查询测试](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages-public/cli-1gameplay/test/frame-snapshot-batch.test.ts#L200-L220)允许同一帧多次恢复 | 取消跨任务只恢复一次的硬指标。保留同一任务的字段和命中必须来自同一停帧 |

### 本轮复现的边界

前 3 行使用当前引擎编译产物和内存 SQLite。后 2 行使用隔离的 JS 实验副本，仅新增显式扩展模式及笔数识别。字节数为该夹具的实测值，不能作为其他项目的容量保证。

| 场景 | 观测结果 | 要防止的后果 |
|---|---|---|
| 60 Hz，第 3 步同刻写入 1、2、3，第 602 步写 602，第 603 步写 1，窗口 10 秒 | 连续运行至 603 时为 10,049.999999999993 ms，游标 5。从 602 恢复再推进为 10,050 ms，游标 2。第 604 步不写入，两边均为 2 | 相同输入和画面出现两套接管资格 |
| 三帧 Store 从 0 依次变为 1、2、3，故意把第 2 帧提交明细改成空数组 | 第 2 帧检查失败，到第 3 帧历史却变成 `[0,1,3]`，`full` 通过 | 后续正常提交掩盖中间缺口。这是构造的异常归档 |
| 前三帧各写一笔，其余均为同模拟时刻的无提交输入帧 | 第 8,192 帧有 4 条含初始基线。第 8,193 帧只取到 2 条，三笔撤销判定失败。原始提交仍在 | 把扫描的帧数当成历史条数，误拒绝合法恢复 |
| 一帧 256 笔，每笔改写 4 KiB | 帧为 1,039,687 B，18 个事件序列化后合计 1,048,596 B，已超过默认在途预算 20 B | 帧能写入本地 SQLite，跨 Worker 却可能中断 |
| 固定字段 256 KiB，仅将小计数改 256 次 | 帧 289,135 B，整帧历史查询结果序列化为 67,140,548 B，检查点中只剩含基线 30 条 | 能回退三笔也不能证明可恢复全历史。查询结果大小与进程峰值内存分别测量 |


<a id="history"></a>

## 3. G1、G2　先让历史可信，再扩大容量

### 3.1 同一帧只用一个时间基准

固定步沿用 [playtestSimulationTimeMs](../../../packages/engine/src/playtest/game.ts#L165-L168) 的模拟步乘固定步长，在[实际结算](../../../packages/engine/src/playtest/game.ts#L1093-L1113)、检查点恢复和后续续播使用同一计算方式。输入帧只推进输入时钟。变步长项目仍按原始 delta 累计，不改归档时间或旧驱动。截止时间及以前最后一笔作为基线，不计撤销次数。避免只在某个比较位置增加浮点容差。

复用 [StoreHistory](../../../packages/engine/src/playtest/store-history.ts#L114-L188)，只补连续历史的起点和是否仍覆盖真实初始化。通过检查的恢复在正式安装时更新，试投影与失败回滚不污染旧值。出现缺口时截断连续性，新基线不能跨过缺口。裁剪时同步调整。项目可自定义提交原因，不能靠字符串 `init`、`checkpoint` 判断来源。

在安装前和接管前都执行[同一资格规则](../../../packages/engine/src/playtest/game.ts#L220-L244)。完整覆盖初始化时沿用既有例外。否则 `commits` 看当前游标距连续起点的笔数，`durationMs` 看当前模拟时间距基线的时长，`full` 必须覆盖初始化且无缺口。仅诊断项目不加撤销门槛。第 603 步两条路径均应只可退两笔，要求三笔时拒绝。第 604 步空步验证越过边界后仍一致。

### 3.2 在真正改变运行状态前核对

复用[显式分支检查](../../../packages/engine/src/playtest/game.ts#L1752-L1765)。在[接管清输入、释放按压前](../../../packages/engine/src/playtest/game.ts#L2209-L2231)，核对当前停帧、Store、宿主 KV、待处理操作和实际历史。普通接管保留检查点已有的合法待处理效果，拒绝停帧后新增或改变的效果。显式分支保留更严格的限制。第 0 步走 `record`，独立核对初始状态与 KV。

| 时点 | 处理 |
|---|---|
| 普通接管明确拒绝，未分配采集身份且未接收新帧 | [撤销临时监听与录制](../../../apps/playground/src/workbench/playtest-panel.ts#L2812-L2836)，不发结束命令，保留画面并撤销接管资格。透传原因，不落分支 |
| 显式立即分支 | [建支前验证、建支后再验](../../../apps/playground/src/workbench/playtest-panel.ts#L3995-L4022)。预检失败不建支。已持久化后现场才改变时，保留唯一分支并返回 `ready: false` |
| 超时、断联或已经收到新帧 | 不能当作明确拒绝。停止使用旧停帧，查询已发出的写入结果，禁止重建分支或重复输入 |

保留[现有恢复策略](../../../packages/engine/src/playtest/recovery.ts#L7-L74)。目标检查点有资格则直接恢复，否则从合法起点重演。区分可查看、已恢复、可接管和已完整核验。直达不计重演，缺开局前缀不得通过完整核验。旧驱动无法证明现场时，新入口关闭严格接管。物理按场景比较当前帧、下一步和后续轨迹。缺少求解器现场时允许合法重演，无可执行起点则只读。

### 3.3 修正历史读写

- **验证零提交。** `storeCommits: []` 要求末值等于同一路径的前态。第 1 步比初始值，分支首帧比父切点，跨页延续前态。缺失字段代表未知。新写端拒绝矛盾数据，[旧档审计](../../../packages/engine/src/playtest/archive.ts#L853-L870)和恢复读端不得把缺口判完整。裁剪根无前驱时仅作可证明的基线。零净变化可以有多笔有效提交，不能以首尾相等删除明细。
- **区分帧和笔。** [检查点读取器](../../../packages/engine/src/playtest/archive.ts#L1729-L1809)沿当前祖先路径分批向前查，跳过经确认的空帧，遇缺口、合法起点、所需时间基线或条数及字节限制停止。按序重建结果，保留 8,192 条、8 MiB 的现有约束和分页让出机制。避免在每次定位加载整档。空页不能直接当作历史结束。
- **保留已证实能力。** 路径、帧 ID、分支原子替换、反馈和 KV 仍使用原有事务。录制扩展不依赖滚动迁移。严格写入检查放在采集和持久化边界，[重演输入本来就省略提交明细](../../../packages/engine/src/playtest/session.ts#L475-L482)，不能一律拒绝。

### 3.4 扩容只在新实验项目启用

原 v7、v8、v9 行为不变。拟仅为匹配的 v9 新项目开放 `storeHistoryMode: "extended"`，继续内联 `storeCommits`。旧端会拒绝新枚举，先部署读端再开放写入。旧档不改头、不追补缺失历史。现有试验在 129 笔和 20 笔各 2 KiB 下，接管后首个动作读取倒数第四条并提交，重开分支得到 126 和 17。256 笔是试验护栏。

1. [源端](../../../packages/engine/src/playtest/game.ts#L1008-L1018)在仍有草稿时检查笔数和可编码性，覆盖物理帧和纯输入帧。严格扩展录制无法完整保留本步时明确停止，报告首个失败步和最后确认帧。运行若已推进，从确认帧重新准备。诊断模式可保留末值并注明缺失。
2. 复用分块和提交确认。分别校验整帧、[序列化事件及已有在途量](../../../packages/engine/src/browser/dedicated/worker-runtime.ts#L379-L390)、归档批次。加入大量引号、慢写、消息丢失和失败通知测试。能预判的超限在首块前拒绝，传输中断不得确认半帧。无需另建传输协议。
3. [解码提交](../../../packages/engine/src/playtest/game.ts#L179-L187)时按需逐笔展开，按结果字节限制单次响应，超限引导使用[现有历史分页](../../../packages/engine/src/playtest/archive.ts#L1590-L1667)。写入、传输、重开、实际撤销分别验收。只有代表性项目持续超出内联能力时再评估独立存储。

<a id="control"></a>

## 4. G3、G5　沿用停录入口和播放队列

**入口。** 工作台拖动时只读已提交的 Store、输入和断言，清楚提示松开后结束录制。精确帧复用 `stop_playtest_replay` 的 `timeline + frameId`。如需宿主一次完成相对步或拖动，在相同录制身份下接受以下互斥的 `target` 分支。示例为拟议参数，仅演示相对步。

```ts
await api.stop_playtest_replay({
  archiveId, capture: { runId, captureId },
  target: { kind: "step", delta: -1 }
})
```

滑条使用 `target: {kind: "scrub", timeline, frameId}`，锁定用户看到的实体帧。禁止与顶层帧地址混传。当前[旧端参数检查](../../../apps/playground/src/playground-api.ts#L767-L780)会拒绝 `target`。不能把裸 `delta` 传给可能忽略它的旧端。没有目标时仍回首个保留录制帧。原 seek、scrub、step 在录制中的 `busy` 语义保留。

1. **按到达顺序占位。** 使用[同一队列](../../../apps/playground/src/workbench/playtest-panel.ts#L3074-L3106)，再异步核对归档、运行和录制代次。非法首个请求不改变录制。精确请求和相对步逐个执行，只合并相邻拖动。不同档或代次绝不共用结果。
2. **同次请求共享一次有效停录。** 复用 [closeCaptureForReplay](../../../apps/playground/src/workbench/playtest-panel.ts#L3846-L3897)，保留本次身份和停录结果至首个定位结束。仅新定位流程允许加入。其间到达的同组请求即使全局录制身份已清空也能排队，旧式并发停录仍返回 `busy`。后续迟到的旧身份拒绝。禁止在已占用的操作内再次调用公开排队入口。
3. **不替玩家消费输入。** 已进入结算的物理步等它完成。只有明确的 `step-settling` 或 `capture-commit-pending` 拒绝可在暂停或提交确认后有限重试。仍有未消费输入时保留队列及原录制状态，对外返回 busy 和原因，允许继续运行后重试。禁止自动新增输入帧或推进物理。驱动停录超时与持久化回执丢失分开报告，后者仅查原写入，不能据此断言驱动已经停止。
4. **按实存路线定位。** 首个相对步以最终确认尾帧为准，后续在上一个确认位置上累计。精确帧被裁掉时返回保存范围、`parked: null` 和 `parkingError`，滑条才允许调整到新根。换线、覆盖或重录后不凭步号猜测。无录制帧时不虚构第 1 帧。
5. **统一续播。** 使用 `parkReplay` 获得执行停帧，复用 [startReplay](../../../apps/playground/src/workbench/playtest-panel.ts#L3420-L3498) 发布新 `replayId` 后放行队列。面板与宿主可相互暂停、调速。按实际身份核对待播，同档摘要刷新不应取消它。播放只启动一次，改选、取消或失败清待播。停录生效前新现场播放可取消旧定位，停录发出后先确认结论，再决定是否播放归档。浏览保留 0× 和 5×，输入核验按驱动支持范围逐步执行。


<a id="rest"></a>

## 5. 六项配套工作，各自到哪里停止

### G4　先验裁剪，不先建隐藏历史

复用[片段抽取](../../../packages/engine/src/playtest/archive.ts#L2255-L2305)和[新根重建](../../../packages/engine/src/playtest/archive.ts#L2466-L2524)。无初始化前缀且要求回退三笔时，新根三笔只有两次可退，四笔才够。验新根及下一帧，再验连续两次裁剪、共享根和删除父分支。时间窗口另验截止基线。只有当前路径保留的数据满足要求，才允许相应裁剪。不能满足时保持完整录制，禁止擅自扩大分享范围。

默认继续只允许诊断项目滚动，`full` 不做有损裁剪。[1game 的新根重建](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/src/player/replay/prefix-detach.ts#L30-L91)也可能只保留末值。若项目确实要求任意滚动边界均可撤销，再单独评估有界的根前基线与提交，避免重复计算根帧。

### G6　先取得真实手势证据

[现有指针测试](../../../apps/playground/scripts/browser-playtest-pointer-test.mjs#L26-L102)检查原线存档为 3、分支为 4，并含旧按压取消后的新点击。新增真实指针持续按住、失焦、同一动作多键、换宿主和触点 ID 复用。必须证明输入来源、按压身份、目标与视口连续，才保留原手势。否则只取消一次，不补发按下或点击。不能安全取消时拒绝接管。

[SavePointer](../../../apps/playground/playtest-template-pointer/SavePointer.ts#L14-L34) 目前在物理步处理指针。G3 不依赖它新增纯输入帧。只有实际需要暂停时处理指针且可验证不重复写入时才提取共用逻辑。复杂场景等能采集[稳定目标、按下路径与坐标路由](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/protocol/src/engine/render-event-types.ts#L62-L88)后再扩展格式。

### G7　只在证据范围内报告一致

[深度到限](../../../bridge/jsb_runtime_observation.cpp#L80-L120)时不一定标记截断。先在 [TypeScript 比较器](../../../apps/playground/src/workbench/playtest-render-comparison.ts#L29-L51)结合实际查询深度核对边界。能确认差异就报差异，边界以下未知时仅说明已采样部分或返回 `unavailable`。当前 [Worker](../../../packages/engine/src/browser/dedicated/worker-runtime-observation.ts#L164-L183) 只认三种截断原因，首批不单改原生枚举。

后续按 [1game 两档检查](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/docs/render-consistency-design.md)补自动结构与显式几何比较。冻结本批最后一个新增帧的原始投影和同一帧重建投影，核对构建、视口、运行和绘制序号。[CLI 从临时库回写主档](../../../scripts/playtest-run.mjs#L590-L616)可能重分配 ID，只绑定最终事务确认的帧和修订。提交后比较失败仍须返回已写位置，禁止重发输入。双运行首绘检查继续单独报告。

### G8　只试玩先验隔离

复用现有可见预览，在内存 KV 模板验证从停帧进入可交互现场、产生零录制帧、退出回到原帧。子会话在进程内通过[手动接管](../../../packages/engine/src/playtest/game.ts#L2209-L2231)后[立即结束录制](../../../packages/engine/src/playtest/game.ts#L2096-L2114)验证了进入 live 的可能性，但该路径会分配采集身份，绑定宿主 KV 时仍能写入。该组合仅作对照试验，不能直接发布。

必须在首次加载 KV 前隔离正常存档，恢复证据只留内存。用真实绑定统计写入，连同原档修订、观测、分支和播放头逐一对比。取消、异常退出及重开也要通过。复用路径不能保证时，再给支持的驱动添加明确的非录制入口。原 `retentionSeconds: 0` 仍指保留全部。[1game 关闭录制](https://github.com/1GameEngine/1game-engine/blob/cf8ba3e7/packages/1gamerecord/test/headless-player-kv.test.ts#L214-L274)可保留新分支。GodotAI 选择来源档完全不变，作为单独验收项。

### G9　完整档回看先交付

复用 [openFullArchive](../../../packages/engine/src/playtest/browser-store.ts#L222-L226) 和[玩家回看](../../../apps/playground/src/playtest-player-review.ts#L23-L54)。由真实路线、可见窗口和有效播放头选帧，去掉固定 `original` 与固定返回当前帧的计时逻辑。核对匹配构建，缺运行时退到可读内容。持久导入副本须由用户明确选择，不能把它当作临时存档隔离。

普通 HTML 保留离线只读。交互包携带可执行归档、匹配资产和授权范围。G5、G8 通过后才开放同页试玩、按实存路线反馈和另存分支，URL 不能增加权限。片段有合法起点才允许执行。

### G10　一个命中任务读取多个字段

扩展[混合计划](../../../scripts/playtest-archive.mjs#L461-L508)、[验证调用](../../../scripts/playtest-run.mjs#L658-L688)和[停帧读取](../../../apps/playground/src/playtest-cli.ts#L203-L218)。保留原单字段参数，新增互斥的多字段请求。在同一任务内串行读，校验任务、帧、运行、步号和 Store 修订。运行变化时该任务失败，不用归档值伪装运行值。纯离线任务零启动，按任务 ID 返回原顺序，保留部分成功。

后续加入已有采集数据的日志、性能和渲染投影。未录制返回 `not_recorded`，后端无能力返回 `unsupported`。点命中不能推出完整节点区域。跨任务复用等实测耗时证明有必要再做。

<a id="test"></a>

## 6. 验收与发布

### 6.1 用例和通过条件

| 用例 | 工作项 | 验收结果 |
|---|---|---|
| T01 | G1 | 64、65、128、129、256、257 笔及大字段按模式验证。129 笔成功样本首个动作回退三笔后重开为 126。零提交矛盾不能通过 full |
| T02 | G1、G2 | 保留 9、10、11 秒用例。补 602→603→604 和 8,192→8,193。连续运行与恢复后可退次数一致，真实缺口不能跳过 |
| T03 | G1 | 真实分块、转义膨胀、大 Store 小改动、慢写、丢回执、写满和中断。超限有原因，未确认帧不当作成功 |
| T04 | G1、G4 | 新旧契约兼容矩阵、导出、重开、分支提升和删除。原始 ID 与来源可核对，旧端不能误读新模式 |
| T05 | G3 | 尾帧 5 连退三步到 2，第 6 帧已接收且延迟确认时到 3。混合后退、定位 1、前进两步到 3，核帧慢也不乱序 |
| T06 | G3、G5 | 旧端拒绝新 target 且不停止录制。旧式并发停录保持 busy。待输入不新增帧。分别注入旧身份、取消、驱动超时、落盘回执丢失和目标被裁 |
| T07 | G3、G5 | 阻塞第 8 步后仅续播一次 9–60。同档刷新不中断待播，改选可取消。宿主能暂停面板播放 |
| T08 | G2、G5 | 同刻帧单步可达，倍率不改物理增量，初始档、单帧、裁剪档及末帧按入口正确复位 |
| T09 | G2 | 第 2 步停帧后改变宿主 KV，普通接管与显式预检均拒绝。另测初始 KV、待处理效果、分支落盘后漂移、恢复失败 |
| T10 | G4、G8 | 共享前缀与独占后缀无误删，连续裁剪和片段不夹带隐藏历史。只试玩不写原档及绑定存档 |
| T11 | G2 | 跳跃、平台、滚动、接触、关节、Jolt 分构建验当前帧和后续轨迹，缺能力时明确回退或拒绝 |
| T12 | G6 | 真实拖拽、失焦、按压复用、换宿主无重复释放、粘键或重复写 KV |
| T13 | G7 | 同 Store 改旋转、层序、深层节点或视口。缺样不得全量匹配，临时帧 ID 不得冒充主档身份 |
| T14 | G10 | 单个命中任务附多字段，区分不存在、null、空白和不支持。错帧或旧修订被拒绝，离线成功项保留 |
| T15 | G8、G9 | 反馈定位、回看、试玩退出、分支导出、异机重开。缺引擎可读，入口参数不提权 |
| T16 | 全部 | 分开测只读拖动、可执行定位、写入和展开开销。滚动跨 36,000 步、异常退出后不误发布，完整档维持原上限 |

### 6.2 当前验证边界与复跑

本轮在基线现有构建产物上运行引擎 459 项、工作台选定测试 44 项，全部通过。第 2 节试验单独运行，未纳入这些测试。以下命令从 GodotAI 根目录执行。

```bash
(cd packages/engine && node --test test/*.test.mjs)
node --test apps/playground/scripts/{playground-api,playtest-render-comparison,playtest-store-plan}.test.mjs
```

实现后重新构建并运行 `pnpm --filter @godot-js/engine test`、`pnpm test:playground`。将新增反例放入现有[归档](../../../packages/engine/test/playtest-archive-storage.test.mjs)、[停帧](../../../packages/engine/test/playtest-reposition.test.mjs)、[宿主参数](../../../apps/playground/scripts/playground-api.test.mjs)及相应浏览器脚本。已构建匹配 Full/debug 站点后执行下列回归。功能检查和基准分开跑。

```bash
set -eu
: "${FULL:?请设置站点目录}" "${OUT:?请设置新的结果目录}"
tests=apps/playground/scripts
for name in current-fork replay-control checkpoint-seek pointer render-evidence cli-hit
do
  node "$tests/browser-playtest-$name-test.mjs" --site "$FULL" --out "$OUT/$name"
done
node "$tests/browser-playtest-live-capture-test.mjs" --site "$FULL" --out "$OUT/live" --stop-capture
node "$tests/browser-playtest-live-capture-test.mjs" --site "$FULL" --out "$OUT/rolling" --rolling --capture-state --stop-capture
node "$tests/browser-playtest-checkpoint-seek-test.mjs" --site "$FULL" --out "$OUT/benchmark" --benchmark --samples 20
```

沿用[现有交付验证](../../playtest.zh-CN.md#本地交付验证)。只读热定位 P95 ≤ 50 ms、松手到绘制 P95 ≤ 100 ms。可执行定位按复用、新建、重演分组报告样本数、P50/P95、失败和回退。写入只比较历史均完整的相同样本，单列峰值内存、实际传输量和确认延迟。本轮没有重建 Web 引擎，也没有完成浏览器、OPFS、原生 CLI、实验物理及异机验收。

**启用与撤回。** 先交付接管校验和工作台流程。扩展录制在各端读写及负载验证前保持关闭。按工作项记录构建、用例、限制和回退证据。遇到历史误判、错误接管、重复写入或污染存档时停止开放对应入口。写入中的操作先确认结果，保留匹配读端和旧档，不能靠修改档案版本号回退。十项目标分别通过相应场景后再宣布全部对齐。
