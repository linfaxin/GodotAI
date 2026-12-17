# GodotAI Store 回放对齐 1game · 第 27 版实施方案

**本轮交付**为严格检查点错线修复、三个 SDK 入口的回归测试及本文。第 2 至 7 节是下一轮拟实施的工作。尚未扩大滚动删除范围、开放更多项目接管或改变默认录制策略。

对照基线为 [GodotAI 2bab0e02](https://github.com/linfaxin/GodotAI/tree/2bab0e02) 和 [1game 8bc5fb5b](https://github.com/1GameEngine/1game-engine/tree/8bc5fb5b)。前一轮的完整档保留、Coin 跨端交接、滚动裁剪副本实验见[第 26 版](store-replay-alignment-v26.zh-CN.md)。已发布接口和操作步骤以[试玩手册](../playtest.zh-CN.md)为准。

**验收目标**是玩家在一局游戏中停在任一可恢复帧，关闭并重开归档，按原输入继续或从该处接管。用同一构建、同一随机状态直跑作对照。比较接管后的第一笔提交、首次松手、下一次计时推进和再次重开的结果。仅凭检查点末值一致无法放行。

| 顺序 | 工作 | 前置条件 | 放行证据 |
| --- | --- | --- | --- |
| P0，已实现 | 所有严格模式核对恢复点身份 | 既有帧 ID 与历史回执 | 正确配对得 1，错线在安装前拒绝 |
| P1-A | 固定步原线支持按笔保留和更多 N | P0，先读后写 | 裁剪副本重开、下一步与未裁剪档一致 |
| P1-B | 严格滚动支持变步长和同刻输入 | A 的恢复判定可复用 | 变步长边界、暂停、长空闲实测 |
| P1-C | 子线独立滚动及多级派生 | A 稳定，变步长组合另需 B | 兄弟线、孙线、删线后重开及故障注入 |
| P1-D | 实际玩法续玩回归 | 可先用完整档开工 | 持有触点松手和动画中断两类跨端对照 |
| P1-E | 普通项目独立播放器接管与隔离试玩 | D，加载前隔离验证 | 真存档零访问，首写只提交一次 |
| P2 | 嵌套写、首绘与点击诊断 | 各自独立验收 | 兼容性与误报测试，缺少证据时明确告知 |

## 1. 已修复的检查点错线

原线和子线在第 2 步分别写入 `[1,2,3,4]` 与 `[99,2,3,4]`。把原线帧及其 ID 和子线历史一起交给 SDK，两条线的步号、时钟、初值、末值可以全部一样。原有 `commits`、`durationMs`、`full` 仍会装入错误历史，回看三笔后把 99 写进 KV。原先仅 `retain: true` 能拦截。该反例由直接调用 SDK 构造，未发现工作台会自行混传。

[1game 的恢复实现](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages/1gamerecord/src/player/replay/runtime-restorer.ts#L73-L87)沿所选父链读取 Store、输入、KV 和时钟。GodotAI 继续使用已有的帧与历史回执，在[会话预检](../../packages/engine/src/playtest/session.ts)和[项目控制器](../../packages/engine/src/playtest/game.ts)共用 `checkpointHistoryError`，从当前驱动的契约取得版本。恢复起点早于用户选择帧时，比较恢复起点自己的 ID。

| 情形 | 行为 |
| --- | --- |
| v2 严格历史，含按笔保留 | 必须同时提供独立选定的 `expectedFrameId` 和历史 `coverage.toFrameId`，非空且相等 |
| v1 严格历史 | 任一侧有 ID 时同样核对，只有两侧均无 ID 的旧档可按原步号恢复 |
| 身份不符或所需 ID 缺失 | 返回 `invalid-checkpoint-history`，拒绝安装。停止本次操作，重新读取目标和修订，禁止换线重试 |
| 无历史或缺必要窗口 | 保持 `checkpoint-history-insufficient` 语义。确认未安装且有可信前缀才可重演 |
| 历史覆盖查询、默认和 diagnostic 回放 | 保持原有语义。覆盖检查本身不授权安装 |

**调用方迁移。** 旧 SDK 使用者若仅传入了带 ID 的历史，需要按[手册示例](../playtest.zh-CN.md#录像版本时间线与恢复条件)补传目标 ID。两者必须来自同一归档修订，不能用待验历史中的字段给自己作证。此次校验不防御同时伪造两侧 ID 和内容，也不为旧档生成身份。归档格式不变。

[回归用例](../../packages/engine/test/playtest-retained-history.test.mjs)覆盖四种声明与 `restore`、`restoreState`、`restoreInPlace`。错误请求不得发送历史分片、安装或提交命令，原地恢复保留停驻状态。随后用正确配对接管，检查新输入落下的 KV 为 1。另测直接向控制器发错线包、分片历史、v1 无 ID 旧档和 [Native 驱动错误分流](../../packages/engine/test/playtest-cli-handoff.test.mjs)。

## 2. P1-A · 先保证固定步长的可恢复性

### 2.1 分开处理三种窗口

1. **玩法能查询的历史**由 [StoreHistory](../../packages/engine/src/playtest/store-history.ts) 决定。`{ commits: N }` 只检查接管资格。`{ commits: N, retain: true }` 还要求保留最近 N 笔和一条基线。保留时长与笔数取覆盖更长的一侧，仍受总条数上限约束。保持现有默认值和旧档语义。
2. **玩家能看到的录像**由模拟时间窗口决定。令 V 为首个可见帧。隐藏帧不可被外部链接、反馈定位或普通查询重新暴露。
3. **磁盘上实际保留的前缀**由恢复依赖决定。令 P 为拟保留的首个物理基线帧，R 为从这段数据可独立安装的恢复点。仅当 `P ≤ R ≤ V` 且下述证据齐备，才允许回收 P 以前的独占数据。

实测对照用 1 秒 Store 历史、首步连续写 1 到 4、随后空闲 61 个固定步，再写 5。表中数量包含基线，观察的是运行时历史。不同引擎重开的可读长度还受各自归档规则影响。

| 配置 | 空闲结束 | 再写一笔 |
| --- | ---: | ---: |
| [1game 按提交裁剪](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages/game-store/src/create-game-store.ts#L366-L425) | 5 | 1 |
| GodotAI 仅声明三笔 | 1 | 2 |
| GodotAI 显式保留三笔 | 4 | 4 |

保留 GodotAI 显式按笔保证。对齐结果以玩法声明、恢复后可读的值和下一次操作为准。对 `full` 保留完整历史，若历史已缺失则禁止严格接管。首批继续排除零时长滚动，完整档已有的零时长能力保持不变。

### 2.2 实现与边界

- 先在 [game.ts](../../packages/engine/src/playtest/game.ts) 与 [archive.ts](../../packages/engine/src/playtest/archive.ts) 拆分读取、可新录制和允许物理裁剪的条件。先验证 v2 dense、固定步、正保留时长、已声明检查点接管与保留。扩展 N 的候选范围沿用 1 至 8,191，先在副本验证。未启用新能力的项目维持原规则。
- 由 V 向前分页读取真实提交，复用 `checkpointHistoryPages`、`firstRetainedHistoryIndex` 和固定步截止取整。按同帧笔序计数，空帧和纯 KV 帧不增加笔数。取满足时间与笔数的最早所需基线 P，保留 P 整帧，重建其 Store 与 KV 增量所依赖的基线。若需要真实初值，保留开局。
- 在 P 至 V 上找 R。对按笔保留的项目，从 P 算起满足 N+1 条真实历史和覆盖时间基线的首个共同候选，再逐项验证。只有接管门槛的项目仍以实际安装后的窗口判断，不替它延长运行时历史。核对帧 ID、历史连续性、初值、笔序、时钟、持有输入和检查点独立恢复能力。不能把手势中间帧提升为独立根。
- 读写双方共用同一恢复点查找。R 等于 V 只能证明直装 V，不能记作已重演到 V。需要验证 V 的输入时须从严格早于 V 的恢复点执行。复用 [recovery.ts](../../packages/engine/src/playtest/recovery.ts) 的恢复来源和已有核验范围，保留 `verified` 与 `suffix-verified` 的区别。
- 找不到可信 R、超预算或存在共享依赖时，跳过物理删除，保留可恢复前缀。若连 V 也不可安全恢复，只允许有证据的回看或重演，不开放接管。只有在旧读端能明确拒绝新组合时才可沿用现有格式。若新增语义会被旧端误读，先引入可判别的版本再放开写入。

### 2.3 副本必须过的用例

以固定 60 Hz、Store 保留 1 秒、可见窗口 64 步为第一组样本。下面给出前一轮副本实验的复测目标。256 帧仅用于预算边界实验，不能直接作为产品默认值。

| 样本 | 重开后应观察到 |
| --- | --- |
| 每 21 步一笔，V=320，保留三笔 | P=252、R=315。从 R 逐笔核验到 V，下一次回看三笔的结果与完整档相同 |
| 每 98 步一笔，V=320 | 仅有三笔，仍需真实初值。即便增加搜索预算也不能删除开局 |
| 每 85 或 86 步一笔，V=384 | 85 的候选跨度为 256 帧，86 的为 259 帧。预算不足时保留旧前缀 |
| 第 256 步写 8 笔，第 319 步写 2 笔，V=320 | P=256、R=316。R 与 V 在同一帧所需的基线下标分别是 4 和 6，不可按后者截掉前者 |
| N 取 1、3、61、128、8,191 | 从不足 N 笔、恰好 N 笔到超过上限逐一测。计入基线后最多 8,192 条，历史不足不得补造初值 |
| 长按跨边界、同刻多次输入、纯 KV、空闲后首写 | 比较按压身份、松手次数、时间、逐笔 Store、KV 和下一条定时器。无法独立恢复的帧不可作为根 |

每组从同一数据复制完整档和裁剪档，在副本真正执行删除、关闭 SQLite、重开、校验全部路径、继续写入、再次重开。比较 R、V、V 后一帧及 HEAD 的 ID、所属路径、可查询历史、逻辑摘要和首次新操作。V 前隐藏的 R 仅由内部恢复接口验证。用 Web 归档 Worker 重复关键路径，验证操作取消、过期修订和并发打开。

## 3. P1-B · 变步长与同刻输入

沿用 `simulationPosition`、`simulationBoundary` 和 `windowStart` 的模拟时间语义。固定步按 tick 判定，变步长按实际累计模拟毫秒判定。可见窗口和 Store 保留期分别计算，不用墙钟或输入时间推算。重复时间上的可见首帧取同刻最早位置，Store 基线则依提交顺序选择截止时间及之前的最后一笔，再叠加显式 N 笔保证。

1. 在 [严格滚动测试](../../packages/engine/test/playtest-strict-rolling.test.mjs) 增加时间表驱动的样本。保留期 1,000 ms，分别推进 999、1,000、1,001 ms，再用一个大步跨越截止点。不存在精确时刻时用首次满足条件的真实帧作为候选，不造帧。
2. 同一模拟时刻插入按下、移动、取消、再次按下、写 KV 和松开。按帧 ID 逐一恢复，检查当前按压 ID、输入时钟、事件顺序和消费次数。暂停期间只增加输入帧时不能按帧数误删。
3. 长时间无提交、零模拟增量密集写入、超大单帧分别验证。若看不到足够历史，回到可信前缀或只读回看。确认预算和故障处理通过后再启用变步长写入。

## 4. P1-C · 多级分支的独立窗口

[1game 沿当前分支派生](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages/1gamerecord/src/player/replay/session-branches.ts#L74-L125)，[共享根阻止裁剪](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages/1gamerecord/src/player/replay/prefix-detach.ts#L30-L42)。GodotAI 普通归档已有多代分支。要扩展的是严格滚动中目前共用原线可见起点、恢复根和一级派生的限制。

- **路径读取。** 让 `paths`、`startOf`、`replayStartFor`、`recoveryFor` 从选中时间线读取或重算 V、P、R。沿 `frameWindows` 找真实所有者。影响分支的数据变化必须使旧恢复计划过期。现有 `path_retention` 若不足以无歧义地重建恢复范围，先对副本试验版本化元数据和旧端拒读。
- **写入。** 保留已完成原线。首个新帧和新分支在同一事务提交，取消不留空支。子线可选择完整保留或独立滚动，默认继承当前产品行为。共享后缀不得原地覆盖。续写前核对父帧、原线末帧、写入租约和修订。
- **回收。** 由 `timelineCoverage` 合并所有存活路径的可见区间及隐藏恢复依赖。新根仍共享时先跳过切根。通过 `removeUnreferenced` 只清理确实无引用的帧、ID 和观测。删除中间线时用既有 `deleteBranch` 转移共享前缀，再核验保留路径。任一所需恢复点失效就回滚。
- **验收。** 从原线派生甲和乙，再从甲派生丙。让三条子线交替越过切点，分别在共享前缀和独占后缀留下反馈。导出、重开，先删乙，再删甲。逐次验证丙仍能从其 V 接管、存活帧 ID 不变、KV 及反馈无串线、过期精确链接报错，原线摘要不变。增加两个写入者争用同一修订、删除计划过期和首帧提交回执丢失。

## 5. P1-D · 两类真实玩法回归

先在完整档跑通，再复用到 A、B、C。以[独立项目测试](../../apps/playground/scripts/browser-playtest-coin-test.mjs)为入口参考，新增两个最小玩法夹具。每个夹具同时保留直跑路线、冷开直装、原地恢复和前缀重演结果。相同前缀共享帧 ID，接管后产生不同的新帧 ID。

| 场景 | 停驻点与操作 | 业务断言 |
| --- | --- | --- |
| [持有触点后松手](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/apps/cli-demos/breakout/test/gameplay.contract.spec.ts) | 在非零触点拖住挡板且球仍附着时停驻。脚本恢复后用相同 ID 发一次零时长松手，另一路取消 | 松手只发射一次，速度、挡板位置和生命值一致。取消不触发发射。接着推进 20 步核对轨迹 |
| [动画中断后再次合并](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/apps/cli-demos/game-2048/test/gameplay.contract.spec.ts) | 首次移动后推进 96 ms，在动画未完成时恢复。再次按下、推进 96 ms、松开，分别取帧 | 第二次合并在按下帧生效一次，动画起点重置，松开不重复计分。已托管随机种子时连同生成位置和随机状态一起比较 |
| Coin 基线 | 第 1 步写 129 笔，空闲 60 步后恢复，再松手并触发定时器 | 脚本接管读到 126，工作台真实按键接管先释放旧按压再按松，得分 255。两种输入交接分别比对 |

按 Web → Native → Web 和 Native → Web → Native 各跑一次。使用匹配的构建和 SDK，固定时钟、随机种子及受控存档。按原输入续播要逐帧比较 Store、输入、断言、KV 和已声明原生观测。新分支允许有意变化，比较与同输入直跑的差异。活动物理、外部网络副作用与最终像素需独立验证，逻辑测试不能替代这些证据。

## 6. P1-E · 普通项目独立接管与隔离试玩

普通受控项目已可从工作台接管。后续分两步扩大覆盖面，每一步先从一个独立项目试点。

1. **独立播放器续玩。** 从[构建核准](../../apps/playground/src/playtest-approval.ts)与[播放器接管](../../apps/playground/src/playtest-player-continuation.ts)接入。站点提供受信的构建清单，校验发行版、构建、项目产物、契约、存档能力及目标身份。只对通过核准的完整归档开放。片段、派生档和滚动档保持现有限制，分别完成恢复和隔离验收后再评估。
2. **只试玩。** 沿用[站点授权](../../apps/playground/src/playtest-trial-build.ts)和[工作台](../../apps/playground/src/workbench/playtest-panel.ts)返回原停帧的流程。项目代码加载前建立临时 KV，禁止持久绑定。对网络、支付与原生写入逐项确认隔离能力，无法控制时不授予资格。结束、失焦中断、取消、崩溃和重开均检查真实存档无访问、归档修订无变化。
3. **反例。** 伪造同名模板、错构建、导入档自行声明授权、旧租约、并发打开、加载期访问存档和丢失提交回执。核准失败可回看可信数据。首帧结果不明时先查归档，禁止重复输入。保留现有 Counter 和 SavePointer 回归。

## 7. P2 · 兼容写入和诊断

| 项目 | 实施方案 | 验收与停止条件 |
| --- | --- | --- |
| 嵌套写 | [1game](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages/game-store/src/create-game-store.ts#L275-L346) 默认将嵌套编辑排到下一轮。先给 GodotAI 的 `commitChangeCompat` 补迁移示例和对照测试。普通 `commitChange` 维持现有重入保护 | 同轮兄弟写、跨轮读、等值替换、作用域写回、捕获异常后结算、1,024 次调用边界均有预期。确认只有外层原因进入一笔历史。默认语义变更需要单独的兼容评审 |
| 自动首绘检查 | 对照 [1game 渲染检查](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/docs/render-consistency-design.md)。复用 [CLI 步进](../../scripts/playtest-run.mjs) 与[场景比较器](../../apps/playground/src/workbench/playtest-render-comparison.ts)。仅在可重复的 Web 手动固定步输入上试验自动轻量检查，显式 `--check-render` 保留全部已有检查 | 重复探针去重，树截断、缺属性、缺首绘时返回证据不足。测可见性、顺序、位置和旋转差异，记录额外耗时与误报。在有稳定数据前保持显式启用，诊断失败不能重发已提交输入 |
| 单次点击追踪 | 参考 [1game 的单击回执](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages-public/cli-1gameplay/src/runtime/step-runner.ts#L660-L668)。按已消费的输入身份把按下、抬起和真实回调关联到对应帧，几何命中单列 | 覆盖重叠控件、穿透、取消、目标消失与回调抛错。缺派发或处理器观测就标明不可用，不补点、不拆成第二次执行。提交后报错仍携带原提交位置 |

## 8. 放行、故障处理与回退

**提交顺序。** 先合入 P0 并发布匹配的读端、驱动和 SDK。D 的两个完整档夹具可同时开发。A 先交付恢复判定与副本测试，再单独评审物理裁剪。B、C 分别通过自己的副本测试后才启用组合。E 以构建清单逐个试点。P2 可分别发布，不能改变归档正确性的判定。

**容量与性能。** 保持 [v9 单帧预算](../../packages/engine/src/playtest/capture-frame-parts.ts)、[历史预算](../../packages/engine/src/playtest/store-history.ts) 和 [文件预算](../../packages/engine/src/playtest/archive.ts)。测试 1 MiB 编码帧、8 MiB 明细展开、8 MiB 检查点及 320 MiB 文件边界，分别验证刚好达到与超出。统计每次查找解码帧次、读写字节、峰值内存、提交与冷开耗时，记录构建、设备、样本分布和重复次数。对照同一输入的完整档和现有固定步实现。不能保证恢复或成本不可控时禁用新增裁剪，不自动扩容。

| 故障 | 预期 | 回退动作 |
| --- | --- | --- |
| ID 缺失、同终值错线、逐笔偏离 | 停止并保留现有档，标出来源时间线、目标 ID、步号及可用笔序 | 核对同一修订的帧和历史，不用另一条线或一次重跑掩盖原错误 |
| 窗口不足、预算耗尽、共享引用 | 未安装且有可信起点时允许从更早处重演。回收证据不足时保留前缀 | 暂停新增物理裁剪，超过文件预算停止追加并报告最后确认帧 |
| 事务内磁盘满、锁竞争、删除中断 | 同一事务的写入与删除一并回滚，重开后原前缀可读 | 释放写权，核实落盘位置，再决定后续操作 |
| 提交后通知失败、回执丢失 | 区分已接收、已持久化和已发布位置，避免把成功提交当作失败重做 | 按写入身份查回首帧和分支结果，未确认前禁止重发 |
| 存档污染或外部副作用 | 立即停用受影响构建的接管与试玩 | 撤销站点授权，保留隔离副本和匹配运行资产供排查 |

**回退范围。** 逐项关闭未验证的新写入，保留能读取已生成文件的版本。禁止删改历史声明、伪造新 ID 或改旧档版本号。物理删除无法靠回退代码恢复，因此每次扩大删除范围前，先在保留完整源档的副本上通过全部读回、故障和续写测试。

## 9. 验证记录和复跑入口

本轮修复前，三种未启用 `retain` 的严格声明在三个 SDK 入口和原始控制器请求中均未拒绝错线。修复后引擎构建、工作台类型检查通过。引擎全套 Node 测试与下列工作台脚本共 759 项通过，零失败、零跳过。专项测试已包含在总数中。Native 驱动使用内存文件和同步时钟，本轮未重跑真实 Web 与 Native 交接。

在 GodotAI 根目录运行，使用已安装的工作区依赖和支持 `node:sqlite` 的 Node 环境。本轮使用 Node 24。

```bash
(cd packages/engine && npm run build)
(cd apps/playground && npm run typecheck)
node --test packages/engine/test/playtest-{retained-history,cli-handoff}.test.mjs
node --test --test-concurrency=2 packages/engine/test/*.test.mjs \
  apps/playground/scripts/*playtest*.test.mjs apps/playground/scripts/store-parity-plan.test.mjs
```

下列为下一轮已有联测入口。先构建与当前代码匹配的 Full/debug 站点和 Native 可执行文件。将 SITE 指向站点目录、GODOT 指向可执行文件、OUT 指向独立结果目录。新增玩法与多级裁剪夹具随各项实现提交，不能用这些基线脚本替代。

```bash
node apps/playground/scripts/browser-playtest-coin-test.mjs \
  --site "$SITE" --godot "$GODOT" --backend both --out "$OUT/coin"
node apps/playground/scripts/browser-playtest-store-handoff-test.mjs \
  --site "$SITE" --godot "$GODOT" --backend both --commits 129 --out "$OUT/handoff"
node apps/playground/scripts/browser-playtest-pointer-test.mjs --site "$SITE" --out "$OUT/pointer"
node apps/playground/scripts/browser-playtest-trial-test.mjs --site "$SITE" --out "$OUT/trial"
```

1game 的对照用例在相应仓库根目录执行，先确保工作区库已构建。两类玩法只取玩法契约测试。

```bash
(cd packages/1gamerecord && node_modules/.bin/vitest run \
  test/{writable-replay-fork-defaults,live-prune-index,capture-prune-dependencies,writable-replay-live-capture,writable-replay-session-state,writable-replay-export-snapshot,start-playhead,journal-restore}.test.ts)
(cd packages/game-store && node_modules/.bin/vitest run --minWorkers=1 --maxWorkers=2 \
  test/{create-game-store,restore-preparation,scope-store}.test.ts)
(cd apps/cli-demos/breakout && node_modules/.bin/vitest run test/gameplay.contract.spec.ts)
(cd apps/cli-demos/game-2048 && node_modules/.bin/vitest run test/gameplay.contract.spec.ts)
```
