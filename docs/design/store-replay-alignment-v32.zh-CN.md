# GodotAI Store 回放对齐 1game · 第 32 版实施方案

> **历史方案，已由 [v34 实施方案与验收结果](store-replay-alignment-v34.zh-CN.md) 取代。** 本文保留当时的实验和评审依据，开发与验收以 v34 为准。

基线为 [GodotAI 93cdeb7a](https://github.com/linfaxin/GodotAI/tree/93cdeb7a) 和 [1game-engine f6d7e90b](https://github.com/1GameEngine/1game-engine/tree/f6d7e90b)。v32 是方案编号。沿用现有归档格式、玩法契约版本和 v31 读写端发布顺序。现行行为查阅[试玩手册](../playtest.zh-CN.md)与[v31 实施记录](store-replay-alignment-v31.zh-CN.md)。本文区分基线实验、拟议改动和发布验收。

## 1. 版本目标与取舍

**玩家或 AI 选中一帧时，能知道接下来可以做什么、为什么受限，以及如何安全继续。** 允许续玩时，同构建、同模拟步长、同输入与同外部结果应产生可复核的后续玩法状态。拒绝或中断时，玩家存档、来源分支和已确认进度受到保护。

首个交付场景是作者收到试玩归档，定位到反馈帧，核对 Store，尝试接管，在新分支输入一次，导出并重开。验收同时覆盖无法接管的帧，保证定位、查看和导出仍按各自条件工作。

| 编号 | 本期决策 | 可交付结果 |
| --- | --- | --- |
| A · 接管判断 | 预检只读，执行时重新核验，首帧落盘后才确认普通分支 | 工作台、SDK 和 CLI 对同一证据给出相同结论与原因 |
| B · 历史身份 | 显式目标 ID 与已提供历史的身份校验独立于逐笔比较 | 已知错线在发送或安装前被拒绝，有效旧档仍可按原规则读取 |
| C · 历史需求 | 保持裁剪语义，区分玩法需求、可见窗口和传输限制 | 能解释第 601 步拒绝、第 604 步恢复资格的原因 |
| D · 存档隔离 | 项目首次读档前建立独立运行环境。先验证受控项目 | 回放、分支、临时试玩与候选验证不读写玩家自动存档 |
| E · 组合验收 | 复用现有模板，以连续运行为对照 | 自动定位首次偏差，保留原档、复现输入及版本证据 |

**本期边界。** 不更改 v1 的步内读取语义，不批量转换旧档，不默认开启 `recordOperations`，不扩大独立播放器核准范围。通用热更新、跨版本状态迁移、严格变步长滚动、子线独立回收和通用物理快照另行评估。长期撤销栈由玩法显式保存。v32 不承诺任意项目、任意历史帧均能接管。

**对齐依据。** 1game 在[启动游戏前安装 KV](https://github.com/1GameEngine/1game-engine/blob/f6d7e90b/packages/1gamerecord/src/player/api/create-replay-client-internal.ts#L118-L139)，并用[打砖块](https://github.com/1GameEngine/1game-engine/blob/f6d7e90b/apps/cli-demos/breakout/test/gameplay.contract.spec.ts)和[2048](https://github.com/1GameEngine/1game-engine/blob/f6d7e90b/apps/cli-demos/game-2048/test/gameplay.contract.spec.ts)对照连续运行与恢复后的输入效果。GodotAI 保留原生求解器重演、受控事务和原生绘制确认，按上述可观察结果验收。

## 2. 基线证据与复现条件

### 2.1 同一条时间线的接管资格会变化

使用[严格历史夹具](../../packages/engine/test/fixtures/strict-history.mjs)，v2 dense、固定 60 Hz、10 秒窗口、完整录制。第 1 步写入 1、2、3、4，第 2 至 601 步无 Store 写入，第 602 至 604 步各写一笔。每个目标都启动新实例，从开局逐笔重放到停帧，连续调用两次 `verify-parked-fork`，再发起手动 `takeover`。

| 玩法历史需求 | 第 600 步 | 第 601 步 | 第 603 步 | 第 604 步 |
| --- | --- | --- | --- | --- |
| `full` | 通过 · 5 条 | 拒绝 · 1 条 | 拒绝 · 3 条 | 拒绝 · 4 条 |
| `{ commits: 3 }` | 通过 · 5 条 | 拒绝 · 1 条 | 拒绝 · 3 条 | 通过 · 4 条 |
| `{ commits: 3, retain: true }` | 通过 · 5 条 | 通过 · 4 条 | 通过 · 4 条 | 通过 · 4 条 |

**实测结论。** 12 组预检与实际接管一致，重复预检前后 Store 历史相同。拒绝原因为 `checkpoint-history-insufficient`。条数包含基线。第 601 步只剩一条基线，可撤销零笔。第 604 步已积累三笔新提交，但开局已移出窗口，仍不能满足 `full`。这组结果仅覆盖已停帧的固定步长手动接管。附录 A 提供可直接运行的复现脚本。

### 2.2 其他实测与证据边界

| 情形 | 基线结果 | 设计影响 |
| --- | --- | --- |
| 错误拼接恢复历史 | SDK 实验中两条线分别写入 `[1,2,3,4]` 与 `[99,2,3,4]`。目标 ID 来自原线，历史来自子线。v1/v2 诊断模式接受，下一步回看可得 99。严格模式拒绝 | 修复已知身份冲突。实验主动传错参数，且诊断模式不保证玩法历史。未证明工作台正常选帧会传错 |
| 外部 KV 绑定 | 模拟宿主初值 9，项目据此构造 Store。注入归档 KV 2 后，宿主绑定变为 2，已构造的 Store 仍是 9 | 建立启动隔离测试。当前核准播放器未被证实会污染真实存档 |
| 历史传输受限 | 既有回归中，8 MiB 载荷只能带回 346 条，完整重演可重建 401 条并通过停帧检查 | 保留完整前缀重演，区分传输截断和自然裁剪 |
| 操作记录成本 | v2 单次写 600 KiB 字符串，关闭操作记录时帧为 614,761 字节，开启后出现 `frame-capacity` | 维持现有默认值，容量问题单独设计 |
| 玩法读取时序 | 第一个固定步内完成写入后，v1 历史读到上一结算值及 0 ms，v2 读到新值及约 16.67 ms | 保留版本差异，对新夹具显式配置 v2 |

以上来自 Node、控制器和 SQLite 夹具。Web 实际启动、Native 首次读档、跨端交接及玩家数据隔离仍需按第 8 节验收。

## 3. A · 停帧预检与写入

### 3.1 对外表达

沿用[恢复证据](../../packages/engine/src/playtest/recovery.ts)中的 `eligible`、`ineligible`、`unconfirmed`。预检是独立的即时查询，现有恢复回执继续记录当时的事实。下列类型是拟议最小接口，字段名在实施评审时冻结。

```ts
type Decision = {
  status: 'eligible' | 'ineligible' | 'unconfirmed'
  reason?: string
  next?: 'inspect' | 'reselect' | 'replay-prefix' | 'retry' | 'choose-frame'
}
type Readiness = {
  target: {
    archiveId: string
    timeline: string
    step: number
    frameId?: string
    revision?: string
    runId?: string
    positionId?: number
  }
  intent: 'manual' | 'script'
  actions: Record<'inspect' | 'restore' | 'resume' | 'takeover' |
                  'fork' | 'verifyCandidate', Decision>
  history?: {
    entries: number
    undoable?: number
    includesInitial?: boolean
    limitation?: 'window' | 'entry_limit' | 'byte_limit' | 'gap' | 'unknown'
  }
}
```

`eligible` 表示当前证据已满足该动作的前置条件。`ineligible` 表示有明确阻断原因。`unconfirmed` 表示缺少证据，例如只有离线归档、旧驱动缺少检查能力或刚切换了停帧。未知字段省略，禁止用零填充。`reason` 保留底层可识别原因，显示层再翻译成人话。`limitation` 是拟议的展示分类，保留原始 coverage 以便排查。

| 动作 | 最低判断条件 | 易混淆的边界 |
| --- | --- | --- |
| 查看 | 目标属于所选线且可见，读取成功 | 无匹配运行资产仍可查看可读数据 |
| 恢复 | 此处专指直接安装目标检查点。核对构建、帧、历史和目标回读 | 从更早步重演到目标单独记录路径 |
| 续播 | 已核验停帧，仍有后续输入，当前执行路径支持续播 | 末帧可接管但无后续输入 |
| 接管 | 指定手动或脚本意图，通过运行、输入、历史及录制容量检查 | 脚本还需交接能力，不能有未处理的触点阶段 |
| 建支 | 当前归档允许指定切点写入，父链、可见范围、修订及写权满足约束 | 离线创建空支不证明可接管。接管到新分支同时要求两项成立 |
| 候选验证 | 具备开局输入、匹配构建和可验证目标，满足原版证据要求 | 仅后缀验证成功不能证明完整路径 |

**第 601 步示例文案**　“已定位，可查看 Store。当前只能回退 0 笔，接管需要 3 笔。请选择其他帧。” 仅在已确认历史自然裁剪时显示。目标没有历史证据时显示“接管条件待核验”。不推断其他动作也失败。

### 3.2 预检执行顺序

1. **锁定查询对象。** 从同一份归档快照读取目标、父链和修订。保存运行与停驻位置的身份。更换时间线、重新定位、运行重启、归档修订变化、接管或取消后，旧结果立即失效。相同步号或共享帧 ID 均不能单独作缓存键。
2. **离线检查。** 检查可见范围、只读片段、原始前缀、父线完成状态、共享后缀、步数限制及恢复点来源。仅从元数据能排除的操作直接说明原因。拖动滑条期间不启动预览，不逐点读取完整历史。
3. **停稳后检查。** 仅对已确认的最终位置查询。复用 `describe`、`checkPlaytestWrite` 和运行时对历史、KV、Store、触点、待处理效果的检查。预检不执行 `takeover`、不申请写租约、不建支、不改变输入。迟到的回执只允许更新原请求，若身份变化直接丢弃。
4. **按意图区分。** [现有控制器](../../packages/engine/src/playtest/game.ts)的 `verify-parked-fork` 要求空闲，普通接管另有输入交接逻辑。提取共用只读判断，保留手动、脚本和停帧立即建支各自的条件。新驱动通过可选能力声明支持意图预检。老驱动可沿用已支持的检查，未覆盖条件标记待核验。第 0 步走真实开局检查与 `record`。
5. **重新确认写入。** 用户发起操作时重新读取目标和驱动，按现有流程复核修订、位置、父链、输入代次、录制上限和写权。预检成功不可绕过归档事务。普通接管到新分支在首笔新帧确认时建支。显式手工建支仍立即建支。“从这里继续”遵守追加、替换独占后缀或派生的现有规则。
6. **处理回执丢失。** 先按原请求与分支身份查询已提交位置。已写入则回显该结果，无法确认则停止并要求重开核对。禁止自动重发同一输入。普通接管首写前取消应回到来源帧且无空支。

**接入点。** SDK 在[恢复模块](../../packages/engine/src/playtest/recovery.ts)提供共用判断与返回类型，在[会话模块](../../packages/engine/src/playtest/session.ts)适配驱动。工作台在[位置控件与接管流程](../../apps/playground/src/workbench/playtest-panel.ts)复用结果。CLI 在[Web 命令](../../scripts/playtest-run.mjs)与[Native 命令](../../scripts/playtest-native-run.mjs)复用同一判断。先给现有查询和回执增加可选字段，保持旧 JSON 字段、退出码和离线命令语义。独立播放器保留[核准构建](../../apps/playground/src/playtest-approval.ts)和[完整档检查](../../apps/playground/src/playtest-player-continuation.ts)。

## 4. B · 恢复身份与失败处置

### 4.1 谁提供恢复点 ID

直接安装从归档 `frameTarget` 读取。先安装第 128 步再重演到第 202 步时，使用 `recoveryFor` 返回的第 128 步 ID 校验安装历史，停帧后另外核对第 202 步。帧、历史、ID 来自同一归档修订。禁止用待验证历史中的 `coverage.toFrameId` 生成 `expectedFrameId`。

| 请求条件 | v32 拟议行为 |
| --- | --- |
| 带历史且独立目标 ID、历史 ID 均存在 | 一致才进入后续验证。不同返回 `invalid-checkpoint-history`，包括诊断和未声明模式 |
| 给出了独立 ID，历史对象缺少 coverage 或 ID | 拒绝该对象。无历史参数与传入缺字段的历史对象分开处理 |
| 严格 v2 | 沿用两侧 ID 必须存在且一致的要求 |
| 严格 v1 | 沿用仅双侧无 ID 时允许旧档按位置恢复的规则 |
| 诊断或未声明，旧调用方未提供独立 ID | 保留旧读取路径，回执显示身份未核验。新版宿主有 ID 时必须传入，禁止将未核验的历史作为严格接管依据 |
| 没有历史参数 | 沿用契约对最终快照或历史不足的处理，不强制诊断项目生成历史 |

SDK 在大小检查后、内联或分片发送前完成身份检查。控制器对直接命令再校验一次，分片先完整组装并校验传输完整性，身份通过后才允许安装。覆盖 `restore`、`restoreState`、`restoreInPlace`。保持现有超限、坏 JSON、空值和步号错误分类。两侧 ID 同时取自错误分支的情形，单靠字符串相等无法发现，必须由宿主校验所选归档、路径与目标成员关系。

### 4.2 失败后的动作

| 失败类型 | 自动处理 | 状态与用户反馈 |
| --- | --- | --- |
| 身份冲突、逐笔偏差、数据矛盾 | 立即停止本次恢复 | 指出冲突步与字段，保留原档。不得隐藏错误重新从头执行 |
| 未安装且缺少可用检查点，或载荷截断 | 有可信前缀且策略允许时，按既有路径最多回退一次 | 记录原失败、实际起点、重演区间和目标读回 |
| 自然裁剪已确认导致玩法历史不足 | 不循环重演 | 若已停稳则保留查看能力，解释实际可退笔数。不能证明原因时保持待核验 |
| 归档修订、父线或位置改变 | 作废预检与旧写计划 | 重新读取并要求确认新的目标，不暗中切换到同一步其他帧 |
| 安装结果不明、绘制失败或写入回执丢失 | 停止未确认的运行，先核对既有结果 | 原地回滚成功才恢复原停帧，否则销毁候选实例并从已确认副本重开 |
| 存储占用、配额不足、达到步数限制 | 不释放其他运行的写权，不覆盖已确认前缀 | 展示最后确认步、是否可导出、能否重新打开 |

## 5. C · 玩法历史的保证范围

运行时的[历史窗口](../../packages/engine/src/playtest/store-history.ts)、[归档历史回执](../../packages/engine/src/playtest/archive.ts)和[项目需求检查](../../packages/engine/src/playtest/game.ts)分别负责实际保留、可交付数据和接管判定。三者共同决定结果。界面避免用归档帧数推算可撤销笔数。

| 项目需求 | 作者使用建议 | 接管判断 |
| --- | --- | --- |
| 默认或 `diagnostic` | 历史用于排查，玩法只依赖当前可恢复状态 | 允许只有可信末态。禁止宣称逐笔覆盖 |
| `{ commits: N }` | 仅要求当前窗口内有 N 笔 | 开局完整时允许不足 N 笔，否则检查连续提交和基线 |
| `{ commits: N, retain: true }` | v2 完整档在空闲后仍需回退 N 笔 | 保留时间窗口与最近 N 笔所需基线，继续受条数和字节限制，不启用滚动 |
| `{ durationMs: T }` | 回看指定模拟时长 | 检查窗口起点基线和连续性，包含真实开局的短局按实际历史判断 |
| `full` | 确实依赖初始化以来的全部历史 | 失去开局或出现缺口就拒绝。完整录制不保证运行时持有完整历史 |

**配置提示。** 当 `full` 配合有限窗口、要求时长超过保留时长、需要空闲后回退却只声明 `commits` 时，在项目声明检查中给出风险说明。保留旧档原声明。只有现行契约明确不支持的组合才拒绝启动。新玩法需要永久撤销时，将撤销数据放在受控 Store 中并限制其大小。

**统一计数。** 同一模拟时刻的多笔提交分别计算，纯输入和 KV 帧不凭空新增提交。基线不计入可撤销次数。查询已结算历史时按当前游标减去连续基线下标，真实开局采用下标 0。缺口、合成基线、自然裁剪、条数上限与传输截断分别显示。无法确认基线时不报告精确笔数。沿用固定步的整数边界计算与变步长模拟时间计算。

**回退依据。** 若只是 8 MiB 载荷截断，重演有机会补回完整可见历史。若完整重演后仍因自然窗口不足而失败，停止重试。不能因为回执为 `partial` 就一律禁止，也不能因满足项目最低笔数而忽略严格玩法实际可见的其他提交。

## 6. D · 初始化与 KV 隔离

### 6.1 本期承诺和限制

只对使用受控 Store 存储接口、可证明启动顺序的构建提供隔离保证。外部代码直接读取 `user://`、浏览器本地存储、自定义文件或远端服务的行为无法通过替换 Store 绑定自动隔离。此类项目维持现有准入范围，未经验证不得新增独立续玩资格。可信构建清单、资产校验和玩家正常存档路径保持原有约束。

| 场景 | 首次读取与恢复顺序 | 允许写入的目标 |
| --- | --- | --- |
| 正常游戏 | 现有玩家存档 | 沿用正常存档策略 |
| 从开局重演、候选验证 | 以归档开局 KV 构造各自实例，逐步消费原输入与外部结果 | 每个实例各自的临时副本，候选不得回写原版 |
| 新实例直接安装检查点 | 在私有开局环境完成声明与初值核验，安装时将 Store、时钟、输入与检查点 KV 一起切换，重建依赖目标 KV 的投影 | 仅运行副本。不得先加载末态再重复执行开局输入 |
| 原地恢复 | 暂存当前私有状态，验证目标并替换，绘制确认后发布 | 仅同一运行的私有副本，失败回滚或销毁 |
| 分支续玩 | 以已核验的停帧 KV 开始，首笔输入前不写普通新支 | 归档确认后只更新指定分支，原线和玩家档不变 |
| 临时试玩 | 从目标复制私有状态 | 退出、取消或失败时丢弃，不创建正式分支 |

如果脚本构造时缓存了基于 KV 的值，检查点安装必须能从目标 Store 与 KV 重建这些值。无法证明时关闭该项目的直接接管路径。有完整输入时在隔离环境重演。仅在加载后执行 `seed-storage` 无法修正构造器已经读取的状态。

### 6.2 实施顺序

1. **先加读写观察。** 在测试存储提供者记录首次读取、首次写入、写入目标、所属运行和生命周期阶段。只保存测试键或摘要。以玩家 9、归档开局 2、目标 5、分支首写 6 区分来源。
2. **建立边界。** 在宿主核准归档和构建后、任何项目模块执行前，为每个运行创建唯一的私有存储副本。缺失 KV、空对象与按域 KV 分开处理。配置由受信宿主传递，项目不能用归档内容指定玩家存储路径。未完成校验前不得访问玩家自动存档。
3. **Web 接入。** 追踪[预览入口](../../apps/playground/src/playtest-preview-context.ts)、[播放器](../../apps/playground/src/playtest-bundle-player.ts)与 [Worker](../../packages/engine/src/browser/dedicated/worker-playtest.ts)的实际加载顺序。先用启动探针证明私有绑定早于游戏模块求值。保留 `describe` 的契约和历史能力核验，后续注入只能指向私有存储。
4. **Native 接入。** 追踪[启动器](../../scripts/playtest-native-run.mjs)与[驱动](../../scripts/playtest-native-driver.ts)。在项目代码执行前传入独立配置。若引擎自动加载早于驱动 `_ready`，将初始化前移到启动宿主。未证明时不开放该路径的新权限。
5. **结算与销毁。** 复用 `stageCaptureStorage`、`confirmCaptureStorage` 和 `closeCaptureStorage` 的确认边界。仅将私有绑定交给回放运行，禁止向玩家绑定调用替换。释放旧运行时使旧回调失效。写入结果未知时保留归档副本供恢复，不把未确认状态当作已保存进度。

**停止条件。** 发现一次真实玩家存档读写、原版与候选共享可变副本、错误的第 0 步 Store，或准备阶段已触发外部写入，立即停止新增入口。先保存测试证据，再销毁候选运行。无法取得启动隔离证据的项目仅保留已验证安全的能力。

## 7. 开发拆分与依赖

建议按下表提交，评审时可分别合并。工作量以可验收的改动边界表示。D1 的启动测量决定 D2 是否需要修改构建或引擎启动顺序，因此不预设完成日期。

| 顺序 | 负责人角色与主要文件 | 交付与合入条件 |
| --- | --- | --- |
| T0 · 固化基线 | 引擎测试，`playtest-strict-history.test.mjs`、`playtest-retained-history.test.mjs` | 收入附录 A 的 12 组断言和错线、KV 的失败样本。基线缺口单独记录，避免提交永久跳过的测试 |
| T1 · B 身份 | SDK 与控制器，`session.ts`、`game.ts` | 三个恢复入口共用规则。内联、分片、旧档及正确重试通过 |
| T2 · A/C 判定 | 引擎，`game.ts`、`recovery.ts`、`store-history.ts` | 输出结论、原因和证据范围。预检无副作用，意图不同分别判断。依赖 T0 |
| T3 · 操作入口 | 工作台与 CLI，`playtest-panel.ts`、`playtest-run.mjs`、`playtest-native-run.mjs` | 能解释第 601 步拒绝、丢弃过期响应、在第 604 步重新核验。依赖 T1、T2 |
| D1 · 隔离测量 | Web 与 Native 启动维护者 | 在两端分别标记模块加载、构造、首次读写、就绪及恢复。可在 T0 后开始 |
| D2 · 隔离实现 | 宿主、运行时与播放器 | 按 D1 证据选择最早有效注入点。逐端核准，失败保持原准入范围 |
| T4 · E 组合验收 | 游戏夹具、CLI、浏览器与 Native 测试 | 按第 8 节提交对照证据，验证取消、重开、回滚。依赖 T3 和对应平台 D2 |
| T5 · 文档与发布 | 维护者 | 更新试玩手册、接口示例和实际变更说明，记录通过的端与版本、未开放项和回滚入口 |

## 8. 验收设计

### 8.1 游戏级对照

每个样本固定构建、初始 Store、归档开局 KV、随机种子、模拟步长、输入时间与外部结果。先保存连续运行的基准，再按相同的输入顺序执行其他路径。

| 路径 | 操作 | 对照重点 |
| --- | --- | --- |
| A | 从开局连续运行 | 保存预期状态及输入序列 |
| B | 关闭运行、重开归档、恢复后继续 | 核对初始化、资产、目标 KV 和第一笔输入 |
| C | 在现有运行定位并沿原输入续播 | 分别命中直接安装、原地替换和前缀重演，报告实际使用路径 |
| D | 接管到分支，脚本提交与 A 相同的后续输入 | 比较玩法结果。确认分支获得新帧 ID 且原线未改变 |

手动接管会按交接策略取消或释放部分旧输入。单独使用包含同样交接事件的对照序列。不能将用户主动改变的输入当作恢复偏差。对同一模拟时刻的多条输入按帧顺序检查，禁止只用毫秒定位。

| 首批样本 | 最小业务行为与验收值 |
| --- | --- |
| 数字合并与撤销 | 复用[严格历史测试](../../packages/engine/test/playtest-strict-history.test.mjs)的 96 ms 动画与同刻再按，分数从 8 到 16，动画进度归零。增加棋盘、随机新增格及空闲后回退三笔的实际状态断言 |
| 移动平台 | 复用[平台模板](../../apps/playground/playtest-template-platform/MovingPlatform.ts)。在起跳、空中、落地前后分别选择恢复点。记录位置、速度、接触状态、按键释放和跳跃次数。只有可证明独立恢复时才直接安装 |
| 背包和存档 | 扩展[存档模板](../../apps/playground/playtest-template-pointer/SavePointer.ts)测试副本。按实体 ID 选装备，重排列表并使旧采样迟到。私有开局读 2，恢复目标读 5，分支写 6，正常玩家档始终为 9。旧采样不得写入新实体 |

在目标帧和其后第 1、2、10、60、300 个模拟步比较状态，样本预留足够长的后缀，另逐条核对纯输入帧。精确比较业务 Store、逻辑时间、随机数状态、定时器、按键与触点、待处理效果、KV 和玩法实际依赖的历史。跨路径可有差异的运行 ID、分支新帧 ID、诊断墙钟单独验证身份关系。物理量按样本预先声明单位和容差，离散行为精确相同。未采集的原生状态列为未核验。首绘只证明采样属性，不能外推为像素一致。

### 8.2 必过的故障与兼容用例

| 编号 | 输入或故障 | 放行条件 |
| --- | --- | --- |
| A1 | 12 组空闲实验，重复预检后接管 | 结果符合第 2 节，预检前后 Store、KV、输入、位置、归档修订和分支数不变 |
| A2 | 快速拖动后切线，同一帧 ID 不同父链，旧请求晚到 | 只显示最终目标结果。旧写计划不能成功 |
| A3 | 第 0 步、末帧、只读片段、严格父线未完成、共享后缀、步数上限 | 分别判断可查看、续播、建支和接管。沿用 v31 父链与写入规则 |
| A4 | 预检后换页占用、修改归档、首写前取消或首写回执丢失 | 写前再次拒绝过期请求。普通取消无空支，回执丢失不重复输入 |
| B1 | v1/v2 严格与诊断，两个末态相同的分支，内联与分片，三个恢复入口 | 对已知 ID 冲突，SDK 零分片、零安装，控制器直达命令零提交，正确重试成功 |
| B2 | 旧版双侧无 ID、单侧缺失、坏 JSON、超限、隐藏恢复点 | 按第 4 节分类。恢复点 128 到目标 202 分别核对身份 |
| C1 | 全历史、按笔、按时间，零笔、缺口、同刻多笔、8,192 条、8 MiB 上下边界 | 不误认完整，不循环回退。对可重建的传输截断允许重演 |
| D1 | 模块首次读档、构造器缓存、启动失败、错误构建、外部绑定 | 玩家测试提供者零读取和零写入。运行私有 KV 与初始化后的 Store 一致 |
| D2 | 临时试玩取消、并发候选、跨实例晚到写入、恢复失败 | 原档与正常存档保留，运行之间无数据串用，旧回调无效 |
| E1 | 三个样本各走 A 至 D，Web 与 Native 各自重开并双向交接 | 支持路径全部通过，未支持路径明确拒绝。回退成功与直接恢复成功分开统计 |
| E2 | 归档导出重开，删除中间分支，模拟配额不足 | 原线和存活后代历史、帧 ID、KV、反馈可见性保持，失败保留已确认前缀 |

### 8.3 证据交付

每次验收使用新的输出目录，记录两仓提交、引擎与站点构建标识、平台、夹具、初值摘要、目标身份、原输入、预检与执行结果、实际恢复起点、重演范围、首笔确认位置。首次偏差至少保留帧、模拟步、提交序号、字段路径、期望值和实际值。大对象保存摘要和最小差异，真实玩家 KV 不进入报告。来源文件比较字节摘要，可写副本比较原线逻辑摘要，允许副本新增分支。

对预检增加调用次数与耗时观测。快速拖动不产生逐帧大历史读取，不启动额外实例。记录最终停帧到可交互的 P50、P95，按同一设备与 v31 对照。新增阻塞或明显退化须定位后再开放。不得拿回退路径替代直接恢复性能数据。

## 9. 复跑、发布与回退

### 9.1 复跑命令

从 GodotAI 仓库根目录运行。使用已安装工作区依赖的 Node 24 环境。先构建引擎。下列九个测试文件在本方案基线共 141 项通过，属于现行回归。新增实现后应补入第 8 节用例并重新跑完整套件。

```bash
set -eu
(cd packages/engine && npm run build)
node --test --test-concurrency=2 \
  packages/engine/test/playtest-{strict-history,retained-history,strict-rolling,store,trial,script-handoff,cli-handoff}.test.mjs \
  apps/playground/scripts/playtest-{approval,baseline}.test.mjs
```

合入前执行完整 Node 套件与工作台类型检查。浏览器和 Native 命令依赖与本次提交匹配的 Full/debug 站点、GodotJS 可执行文件和新的本地证据目录。`SITE`、`GODOT`、`OUT` 均由执行环境设置。以下是可复用的已有入口，新增启动隔离和游戏样本需要在 T4 接入。

```bash
set -eu
(cd apps/playground && npm run typecheck)
node --test --test-concurrency=2 packages/engine/test/*.test.mjs \
  apps/playground/scripts/*playtest*.test.mjs apps/playground/scripts/store-parity-plan.test.mjs

: "${SITE:?需要 Full/debug 站点}" "${GODOT:?需要 GodotJS}" "${OUT:?需要新的证据目录}"
node apps/playground/scripts/browser-playtest-panel-control-test.mjs \
  --refresh --strict --site "$SITE" --out "$OUT/panel"
node apps/playground/scripts/browser-playtest-current-fork-test.mjs \
  --site "$SITE" --out "$OUT/fork"
node apps/playground/scripts/browser-playtest-continue-test.mjs \
  --site "$SITE" --out "$OUT/continue"
node apps/playground/scripts/browser-playtest-store-handoff-test.mjs \
  --backend both --site "$SITE" --godot "$GODOT" --out "$OUT/handoff"
node apps/playground/scripts/browser-playtest-coin-test.mjs \
  --backend both --site "$SITE" --godot "$GODOT" --out "$OUT/coin"
```

### 9.2 分阶段放行

1. **读端与身份保护。** 先复核 v31 多级严格滚动归档的兼容读端已部署。SDK 与控制器各自拒绝明确错线，旧档有效用例通过。不得依赖回退到不支持多级分支的旧读端。
2. **只读预检。** 先内部对照预检与真实操作。混合新旧版本、旧驱动缺能力时，按项显示待核验，保留既有安全路径。出现误判先关闭新增提示或限制，再核对运行证据，绝不跳过最终写入检查。
3. **隔离运行。** Web 与 Native 分别提交首次读写顺序、失败清理及原档摘要。单端通过只说明对应端可用。跨端交接未通过前不宣称跨端完成。真实存档隔离未证明前不扩大独立续玩名单。
4. **发布签收。** T0 至 T5 均有结果，记录构建、平台、测试清单、失败及回退证据。所有支持路径通过才更新手册中的能力说明。禁止把未执行、回退后成功或单纯状态可读计作直接接管通过。

**阻断与回退。** 任一已知错线被接受、未确认首写重复执行、玩家档污染、原线被改写、私有反馈越界或同输入产生未解释的玩法偏差，停止受影响的新增写入。保留兼容读端、已确认的归档副本和匹配构建，先重开核对写入位置。恢复上一套已验证的宿主与驱动组合。发现身份或隔离风险时保持相关写入关闭，修复并复跑失败样本及相邻边界后再开。无需修改归档版本号或批量改写旧数据。

### 9.3 完成定义

- [ ] A 至 C 的拒绝原因能从 SDK、CLI 和工作台追溯到同一份证据，旧回执与旧档可读。
- [ ] 连续拖动、取消、跨页冲突及丢回执不会错位写入或重复建支。
- [ ] D 的首次读档与失败清理在 Web、Native 分别通过，外部直连存储的限制已公开。
- [ ] 三个代表性项目完成对应恢复路径与后续运行比对，支持与不支持的条件均有断言。
- [ ] 跨端双向重开、兼容读端、故障回退和原档保护均有可复查证据。
- [ ] 更新[试玩手册](../playtest.zh-CN.md)与实际交付记录。v33 再评估默认模板和作者接入体验。

## 附录 A · 可执行的 12 组基线实验

构建引擎后，在仓库根目录复制执行下列 Bash 代码。临时使用内存 SQLite。断言覆盖已停帧手动接管、预检结果稳定性及 Store 历史不变。归档修订、KV、真实输入和跨端验证仍按第 8 节执行。

```bash
node --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import test from 'node:test'
import { driver, record, denseProject, write, strict }
  from './packages/engine/test/fixtures/strict-history.mjs'

const insufficient = 'checkpoint-history-insufficient'
const cases = [
  ['full', [true, insufficient, insufficient, insufficient]],
  [{ commits: 3 }, [true, insufficient, insufficient, true]],
  [{ commits: 3, retain: true }, [true, true, true, true]]
]
for (const [historyRequirement, expected] of cases) {
  test(JSON.stringify(historyRequirement), async t => {
    const config = {
      game: { ...denseProject, historyRequirement },
      retention: 10_000,
      advance(store, step) {
        if (step === 1) for (const n of [1, 2, 3, 4]) write(store, n)
        if (step >= 602) write(store, step)
      }
    }
    const { archive, read } = await record(t, 604, config)
    for (const [i, step] of [600, 601, 603, 604].entries()) {
      await t.test(String(step), async sub => {
        const r = driver(sub, config)
        await r.session.prepare(archive.header, 604, step, read, strict)
        for (let n = 1; n <= step; n++) {
          r.tick(n)
          if (n % 32 === 0) await new Promise(resolve => setImmediate(resolve))
        }
        assert.equal(r.events.at(-1).kind, 'parked')
        const history = r.store.storeHistory.dump()
        const lengths = historyRequirement.retain ? [5, 4, 4, 4] : [5, 1, 3, 4]
        assert.equal(history.frames.length, lengths[i])
        const send = (command, extra = {}) => r.session.send(command, {
          step, positionId: 0, ...strict, ...extra
        }).then(() => true, error => error.message)
        assert.equal(await send('verify-parked-fork'), expected[i])
        assert.equal(await send('verify-parked-fork'), expected[i])
        assert.deepEqual(r.store.storeHistory.dump(), history)
        assert.equal(await send('takeover', { manual: true }), expected[i])
      })
    }
  })
}
NODE
```
