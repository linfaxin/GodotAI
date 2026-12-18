# GodotAI Store 回放对齐 1game · 第 33 版实施方案

> **历史方案，已由 [v34 实施方案与验收结果](store-replay-alignment-v34.zh-CN.md) 取代。** 本文保留当时的实验和评审依据，开发与验收以 v34 为准。

评审基线为 [GodotAI 93cdeb7a](https://github.com/linfaxin/GodotAI/tree/93cdeb7a) 和 [1game-engine f6d7e90b](https://github.com/1GameEngine/1game-engine/tree/f6d7e90b)。沿用[现行试玩契约](../playtest.zh-CN.md)和 [v31 读端兼容顺序](store-replay-alignment-v31.zh-CN.md)。v33 是设计文档编号。

## 1. 这次交付什么

作者选中一条分支的历史帧时，系统应拒绝能识别的错线历史。若当前帧的历史不足，工作台应解释本次接管为何失败。换到满足要求的帧后，接管产生的第一笔真实玩法结果应与连续运行一致，重开归档仍能验证原线未被改写。

| 工作项 | 立即可做 | 完成标志 |
| --- | --- | --- |
| A · 恢复身份 | 修改归档读取、SDK 发送和控制器安装三个现有位置 | 新读端提供的冲突 ID 被拒绝。正确重试、旧诊断载荷及原有严格路径通过 |
| B · 接管反馈 | 只改工作台对已确认拒绝的提示 | 用户能区分历史不足和其他失败，能重选帧重试。保持真实执行检查 |
| C · 行为回归 | 固化一个 SQLite 续玩案例，核对私有 KV 绑定并补手册 | 第 601 步拒绝、第 604 步通过，第 605 步写入正确，重开后两线分离 |

三个起点互不阻塞。建议先落 C 的基线断言，再合 A，最后联验 B。A 的兼容性验证不依赖 UI。B 不等待新协议。C 直接使用现有夹具。

## 2. 独立评审改变了哪些决定

| 评审方向 | 复核证据 | 对 v32 的修订 |
| --- | --- | --- |
| 接管与历史 | 有待处理的触点移动时，`verify-parked-fork` 报 `fork-unavailable`，普通接管能成功，脚本接管报 `capture-input-pending`。第 36,000 步检查可通过，完整录制接管却报 `step-capacity`，满足条件的滚动接管可成功 | 删除六动作统一查询、意图预检协议和位置缓存。只在原来的停帧建支流程使用该检查 |
| 恢复身份 | v1/v2 的诊断或未声明模式，即使归档有帧 ID，当前序列化历史也没有内层 `coverage`。直接要求它存在会拒绝合法恢复 | 先让读端带上已有 ID。非严格模式只拦截双方明确冲突，保留无 ID 兼容路径 |
| KV 隔离 | 手册已要求每次运行独享绑定。用同一个玩家存档读 9 再写 2 属于错误接入。两个私有绑定从 8 到 13，接管后分别为 13 和 15 | 保留接口、启动顺序与核准范围。增加正例与使用说明。推迟 Web、Native 启动改造 |
| 验收范围 | 已有[续玩](../../packages/engine/test/playtest-store-continuation.test.mjs)、[同刻按键](../../packages/engine/test/playtest-strict-history.test.mjs)和[触点](../../packages/engine/test/playtest-touch.test.mjs)回归。1game 的 [2048 用例](https://github.com/1GameEngine/1game-engine/blob/f6d7e90b/apps/cli-demos/game-2048/test/gameplay.contract.spec.ts)比较确定性业务结果并排除随机新格 | 删除三个新游戏、所有路径交叉排列和固定 300 步采样。用一次真实回退读数、写入和重开证明续玩有效 |

v32 的 12 组空闲实验仍成立，结论仅适用于对应的已停帧手动场景。入口、输入和录制窗口不同可以产生相反结果。现有[历史窗口回归](../../packages/engine/test/playtest-history-window.test.mjs)还证明，完整开局即使只有一笔也可能满足三笔需求。界面不得用 `storeHistoryLength - 1` 推断能否接管。

## 3. A · 只修复能够证实的身份冲突

### 3.1 三处改动

1. **[归档读取](../../packages/engine/src/playtest/archive.ts) · `checkpointHistoryPages`。** 严格模式继续生成完整覆盖信息。诊断和未声明模式从物理拥有者与安装步调用 `idAt(ownerPath, at.step)`。有真实 ID 时，只在序列化的历史对象内附加 `coverage: { toFrameId }`，没有 ID 时保持原形。外层回执的状态、原因和字节数继续按最终载荷计算。不增加数据库列，不改磁盘格式，不重写旧档。
2. **[SDK](../../packages/engine/src/playtest/session.ts) · `checkpointHistoryPayload`。** 复用现有校验，在大小检查后、内联或首片发送前，覆盖 v1 和 v2 关闭或省略逐笔比较的路径。保留现有开启逐笔比较时的强校验。三入口共用同一处逻辑，不在各端另写解析器。
3. **[控制器](../../packages/engine/src/playtest/game.ts) · `checkpointHistoryError`。** 将非严格的身份冲突检查放在诊断早退之前，复用同一函数。绕开 SDK 的直接命令也在组装及传输完整性检查后、安装前拒绝。只有明确冲突才返回 `invalid-checkpoint-history`，原有错误优先级保持不变。

内层身份字段必须参与现有 UTF-8 字节预算循环。不得在长度确定后拼接。避免给诊断历史补整套严格元数据，`coverage.fromStep === 0` 会改变安装端对初始历史的判断。已有 `coverage` 外层查询回执不能代替随安装载荷传递的身份。

### 3.2 兼容规则

| 安装条件 | 处理 |
| --- | --- |
| 非严格，独立目标 ID 和载荷 ID 一致 | 继续检查时间、末态和其他既有条件。身份相同不代表完整历史 |
| 非严格，两侧明确冲突 | 拒绝，不自动回退或重发。保留安装前已有的有效停帧 |
| 非严格，旧载荷缺 ID、调用方未提供目标 ID，或没有历史参数 | 沿用原有兼容行为。没有完成身份核验，不能据此获得严格接管资格 |
| 严格 v1、严格 v2、显式逐笔比较 | 保持原契约。严格 v1 仅保留既有双侧无 ID 的旧档例外。严格 v2 要求两侧一致。诊断或未声明模式显式开启 `compareCommits` 仍需完整校验，仅有 `toFrameId` 不能满足 |
| 坏 JSON、超限、历史不足、步号错误 | 按原有分类处理。不得统一改报错线，也不得把已知冲突降级为历史不足 |

独立目标 ID 由宿主从同一修订的 `frameTarget` 或 `recoveryFor` 获取。先装第 128 步再重演至第 202 步时，安装核对 128，停帧核对 202。不要从待验证的历史反推目标 ID。共享前缀的同一物理帧可以属于多条线，所选父链与写权仍由归档核验。两侧同时取错、缺失 ID 或遭篡改无法仅靠相等比较识别。

### 3.3 合入测试

扩展[既有错线测试](../../packages/engine/test/playtest-retained-history.test.mjs)。两线同一步分别写入 `[1,2,3,4]` 和 `[99,2,3,4]`，末态均为 4。必须使用归档真实生成的两份历史，避免测试手工补 ID 掩盖读取端遗漏。

- v1/v2 × 诊断/未声明 × 内联/分片，复用一套参数化用例覆盖 `restore`、`restoreState`、`restoreInPlace`。SDK 错线时零历史分片、零安装、零提交，原历史和停驻位置不变。原线正确重试回看三笔得到 1。
- 直接控制器命令至少验证一次绕过 SDK 仍拒绝。另测旧无 ID 载荷、新载荷配旧调用方、无历史、合法共享前缀及原严格回归。
- 在[归档容量测试](../../packages/engine/test/playtest-archive-storage.test.mjs)补断言。恰好 8 MiB 时可读取，增加 1 字节触发原有裁剪，最末状态和目标 ID 保留，回执字节数等于真实 UTF-8 长度。禁止为保住条数悄悄删去 ID。

## 4. B · 让接管失败可以解释

改动限定在[工作台](../../apps/playground/src/workbench/playtest-panel.ts)普通接管和“从这里继续”已有的拒绝处理。复用真实命令的 `PlaytestCommandRejected` 和现有归档错误。仅在人机界面翻译明确拒绝，保留原错误码和底层原因。未收到回执的情况仍走现有未确认清理流程。

| 情况 | 建议显示与操作 |
| --- | --- |
| `checkpoint-history-insufficient` | “当前帧的历史不足，无法接管。请重新选帧。” 可显示项目声明的需求。没有证据时不显示实际缺少几笔 |
| `invalid-checkpoint-history` | 属于安装阶段，保留原错误和停止恢复的处理，不在接管拒绝处另行解析或翻译 |
| 其他拒绝、会话变更、回执未知 | 保留原分流。不可把不确定的写入描述为未写入，不自动重发输入 |

不改变按钮资格、录制状态机、宿主 API、CLI JSON、退出码或重试策略。拖动不增加查询。停帧建支、普通接管和脚本接管分别执行现有检查。首写仍在归档事务中核对修订、位置和写权。手工立即建支的取消语义保持原样。

**验收。** 现有[面板控制脚本](../../apps/playground/scripts/browser-playtest-panel-control-test.mjs)每步写入，单独打开 `--strict` 无法稳定触发历史不足。保留原用例，在严格测试中另加一个短场景。v1 固定 60 Hz、窗口 100 ms、要求三笔，共 11 个模拟步。第 1 步写一笔，2 至 7 空闲，从第 8 步恢复每步一笔。用完整输入重演到第 7 步，点接管应明确拒绝。重选第 10 步后可接管，旧提示消失。该时间序列已由 Node 控制器验证，真实面板仍需执行。取消和首写回执丢失沿用既有回归。

## 5. C · 一条完整回归与一个存档正例

### 5.1 从等待十秒到第一笔新写入

在[严格历史测试](../../packages/engine/test/playtest-strict-history.test.mjs)复用 `driver`、`record` 和 SQLite 临时文件。v2 dense、固定 60 Hz、窗口 10 秒、`storage: true`、`historyRequirement: { commits: 3 }`。原线连续录至第 605 步并保存逻辑摘要。每个接管点都用新实例从开局重放。

| 步 | 原线输入或写入 | 要核对的事实 |
| --- | --- | --- |
| 1 | 依次写入 1、2、3、4 | 同一时刻有四笔真实提交 |
| 2 至 601 | 空闲 | 第 601 步可停帧，只剩值 4 的基线。实际手动接管报历史不足，归档仍只有原线 |
| 602 至 604 | 各写一次当前步号 | 第 604 步可读序列为 4、602、603、604。实际手动接管通过 |
| 605 | 读当前游标前三笔得 `x`，写 `count = 1000 + x` 与 `KV.score = x` | 连续运行和接管首帧均为 `count = 1004`、`score = 4`。比较整份 Store 与 KV |
| 关闭并重开 | 在 604 切点用 `forkAndAppendFirst` 写子线首帧，完成子线并重开文件 | 子线 605 的 ID 与原线不同，两线业务结果相同，原线逻辑摘要未变 |

第 601 步的拒绝是既有契约的正确结果。保留 `retain: true`、`full`、传输截断和真实开局的已有回归。无需改变裁剪算法或复制 v32 的全部排列。定位关心的是“这一帧能否继续”，成功必须用后续真实写入证明。

### 5.2 存档隔离只补缺少的证据

[试玩手册](../playtest.zh-CN.md)已要求每个运行独享 `storageBinding`，恢复会绝对替换绑定内容。将玩家真实存档直接交给回放实例违反该约定。补充一句使用限制，`seed-storage` 不会重跑构造器。需要归档值的派生状态应在注入后计算，或从恢复状态重建。

复用[Store 测试](../../packages/engine/test/playtest-store.test.mjs)或严格历史夹具，为两个实例分别提供私有绑定。起始值 8，原线写至 13，另一实例恢复并接管写至 15。预期原线仍为 13，分支为 15，玩家测试存档不变。只保留一条绑定正例。既有[独立播放器回归](../../apps/playground/scripts/browser-playtest-continuation-test.mjs)另核对 IndexedDB 900、localStorage 800、原档和核准名单。

**重新立项条件。** 若在符合独享约定的支持入口仍观察到玩家存档读写、错误初始 Store 或实例串用，先停用受影响入口，采集最早读写阶段和最小复现，再决定是否调整 Web 或 Native 启动顺序。当前不改启动器、不扩核准范围，不承诺隔离项目自行发起的网络、文件或原生副作用。

## 6. 验证记录与交付顺序

### 6.1 本次评审已做

四个子会话分别核对了接管、身份、存档与测试范围。主评审复跑关键样本并独立修改临时编译产物副本验证 A。以下实验属于方案可行性证据，未将原型写入引擎源码，各组回归有重叠，不累加。

| 范围 | 结果 |
| --- | --- |
| 当前版本 | 复现四种非严格配置下正常历史无内层身份。待处理触点和步数上限反例成立。第 601、604、605 步 SQLite 闭环及私有绑定正例通过 |
| 隔离原型 | 8 组配置各覆盖 3 个恢复入口，错线拒绝、正确重试及旧载荷兼容通过。另验内联直接命令拒绝 |
| 容量与回归 | 含多字节数据的 8,388,608 字节载荷保留 321 条。多 1 字节后按原规则保留 320 条并报告 `byte_limit`。隔离副本中 11 个既有测试文件共 217 项通过 |
| 尚未执行 | 正式 TypeScript 改动后的构建、工作台提示、旧新构建混用、真实浏览器与 Native 交接。不能据此宣布发布验收通过 |

### 6.2 实施后复跑

从 GodotAI 根目录使用 Bash 执行。第一组覆盖改动区域，新增断言应收入已有文件。合入前再运行仓库完整引擎与工作台试玩回归。

```bash
set -eu
(cd packages/engine && npm run build)
(cd apps/playground && npm run typecheck)
node --test --test-concurrency=2 \
  packages/engine/test/playtest-{retained-history,strict-history,archive-storage,history-window,store,store-continuation,script-handoff}.test.mjs \
  apps/playground/scripts/playtest-{approval,baseline}.test.mjs
node --test --test-concurrency=2 packages/engine/test/*.test.mjs \
  apps/playground/scripts/*playtest*.test.mjs apps/playground/scripts/store-parity-plan.test.mjs
```

第二组复用已有真实入口。使用与提交匹配的 Full/debug 站点、GodotJS 与新的证据目录。面板提示需在 B 中补断言，以下命令本身不证明已覆盖新提示。

```bash
set -eu
: "${SITE:?需要 Full/debug 站点}" "${GODOT:?需要 GodotJS}" "${OUT:?需要新证据目录}"
node apps/playground/scripts/browser-playtest-panel-control-test.mjs \
  --refresh --strict --site "$SITE" --out "$OUT/panel"
node apps/playground/scripts/browser-playtest-continuation-test.mjs \
  --site "$SITE" --out "$OUT/player"
node apps/playground/scripts/browser-playtest-store-handoff-test.mjs \
  --site "$SITE" --godot "$GODOT" --backend both --commits 129 --out "$OUT/handoff"
```

### 6.3 合入、发布、回退

1. **合入。** A 用正式源码重新构建，覆盖第 3 节的正反例与容量边界。B 证明提示来自真实拒绝且不改变执行。C 在可重开的临时文件上执行，手册与测试同步。各项按自己的验收提交。
2. **发布。** 核对 v31 多级分支兼容读端。用相同源档验证新读端配旧调用方、旧诊断载荷配新 SDK、新 SDK 配旧驱动及全新组合。混用时能读取不等于已防错线。只有双方携带独立身份且有效校验路径存在时才声明冲突保护。记录构建标识、命令结果与失败样本即可。
3. **阻断与回退。** 正常旧档被拒、严格校验被放宽、已知错线成功安装、真实存档污染或原线被改写均阻断对应发布。保留来源归档和兼容读端，暂停受影响的写入，退回上一套验证过的组合。若仅提示有误则单独撤回文案。无需迁移归档、增加新开关或建立独立报告系统。

**开工判断。** v33 的 A、B、C 已有明确落点、失败样本与验收条件，均可开工。v32 的统一查询协议、通用启动改造和大型游戏矩阵不纳入本轮。真实端验证是发布条件，不阻塞当前开发。
