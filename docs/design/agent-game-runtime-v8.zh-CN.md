# GodotAI 对齐 1game · V8 实施方案

**A、B、C 已实施，12 组验收均通过。** Godot 4.8 Web、Native 和独立安装包均已实跑。第 8 节记录结果与构建身份。第 1–7 节保留原方案的估算、问题基线和复验方法。

**项目尚未发布，不需要兼容旧版。** 本轮只支持同一批源码构建的工具、站点、模板与测试录制。直接修改当前接口和用例，不做版本协商、字段别名、旧档迁移、降级执行或历史版本验收。不自动改写或删除已有文件。本文为本轮完整实施方案。

方案制定时核对的基线为 [GodotAI ce23dda8](https://github.com/linfaxin/GodotAI/tree/ce23dda8cda46356ab48304e54d5b955cffb98f9) 和 [1game c48133a8](https://github.com/1GameEngine/1game-engine/tree/c48133a83699891e2fe143f236e36e5a5c780257)。开发前的原型与实施后的结果分列于第 7、8 节。

## 1. 开工与合入

| 任务 | 首先写出能复现问题的用例 | 改动范围与合入顺序 | 人日 |
|---|---|---|---:|
| A 输入与断言 | A01、A02，含零断言误通过 | 校验脚本、项目测试与 Playground 原始请求。与条件无关的校验可先合入 | 2–3 |
| B 条件步进 | B01、B02，先跑 Counter 成败两组 | 负责统一条件、Live 和手动控制器、Session。字段改名、采集回执、C 的调用方和样例须一起合入 | 2–3 |
| C 录制与提交 | C01–C03，覆盖零步、首次试跑、并发反馈 | 负责 Web、Native 宿主及写入流程。并发保护可单独合入，其余与 B 联调 | 3–5 |
| 集成验收 | 并行准备 4.8 构建，重建模板、录制与独立包 | 执行第 6、7 节，留存失败与成功两类证据 | 1–2 |

A 维护现有入口的结构检查。B 统一修改 `game.ts`、`live.ts` 和 `session.ts`，向 A、C 提供同一条件校验和判断函数。C 统一修改 `scripts/playtest-run.mjs`，避免多人重写录制流程。并行开发直接采用第 3、4 节接口。预估含测试和文档，不含完整引擎编译及环境排队，双端 Counter 和首次试跑竞争用例跑通后复估。

## 2. 范围与修订依据

**本轮只解决三个问题。** 写错脚本要在执行前发现。等待不能吞掉本次输入。零步不能破坏历史，已有新帧的条件失败必须交付已确认的连续前缀。

| 具体场景 | 当前 GodotAI | 对齐目标 |
|---|---|---|
| 初态 `count=0`，纯等 `count=0` | Live 立即匹配，手动先走一帧 | 两边都走 0 帧 |
| 纯等起点不存在的字段，预算 3 帧 | Live 报缺失，手动跑满 3 帧 | 0 帧报缺失 |
| 先加一，再要求 `count=0` | Live 可能因初值匹配跳过加一 | 交付一次加一。单个输入帧结束后报告未匹配 |
| 动作创建目标字段，或使字段消失 | Live 可能提前报缺失，手动可能等到预算耗尽 | 先结算动作，再判断。创建后可立即命中，消失则保留动作帧并停止 |
| 在历史位置执行整批零步 | 当前手动路径要求产生帧 | 保留原线头、后续帧、反馈与持有输入，不开始接管 |

[1game 的执行顺序](https://github.com/1GameEngine/1game-engine/blob/c48133a83699891e2fe143f236e36e5a5c780257/packages-public/cli-1gameplay/src/runtime/step-runner.ts#L555-L655)是先完成动作，再追加必要的等待。实测点击后字段缺失保留 3 个动作帧，额外等待 0 帧。GodotAI 对齐动作次数、业务值和停止时机，保留 JSON Pointer、结构值比较、首帧计入总步数。另有两点有意不同。1game [旧帧零步命中会截断后续](https://github.com/1GameEngine/1game-engine/blob/c48133a83699891e2fe143f236e36e5a5c780257/packages-public/cli-1gameplay/test/step-until.integration.test.ts#L112-L142)，首次试跑零步也会建旁档。GodotAI 仅显式裁剪或实际替换时改变历史，首次 `step --dry-run` 有新帧才发布旁档。反馈编辑等无需推进的显式写操作不受此规则影响。

### 四个子会话复核后的取舍

| 复核方向 | V8 相对 V7 的修改 |
|---|---|
| 构建与版本 | 删除 `untilPrecheck` 设计、`ready/describe` 能力协商、Worker 版本分支和旧项目矩阵。用本次模板重录，让测试直接使用站点模板内的控制器 |
| 步进协议 | 三端统一 `until.path` 和 4 KiB 条件目标。取消底层 `capture-step` 回执中重复表达结果的 `matched`，宿主从真实末帧判断。Live 仍有 `matched` 业务状态 |
| 写入安全 | 当前模板的两类契约统一固定来源修订与起点帧 ID。零步不返回虚构的提交位置。首次试跑有帧才发布 |
| 集成验收 | 修正两帧试跑与建支起点。接管验证覆盖两类当前契约。沿用独立包现有两例，不增加第三例或历史发行依赖 |

保留现有 CLI、录制器、锁、事务、失败报告和测试入口。不增加公共 SDK、新执行器、服务、归档版本或引擎钩子。反向条件、毫秒等待预算、Live 指针、通用派发追踪、截图差异扩展、热更新、性能分析和跨项目续玩均不在本轮范围内。

## 3. A　校验原始请求

遵循三个次序。先查输入结构，再按项目声明检查整份脚本，最后在每项交付前检查动态状态。复用已有校验函数，字段限制只针对已定义的协议对象，不递归限制业务数据的键名。

| 入口 | 规则 |
|---|---|
| [脚本](../../scripts/playtest-action-script.mjs#L13-L35) | 根级非空 `steps` 或 `actions` 二选一。键盘项只允许 `key, holdSteps, waitSteps`。Web 在加载游戏前用 Playwright 检查每个不同的键名，拼写错误定位到 `/actions/下标/key`，退出 2 且不建档。手动项只允许 `steps, input, pointers, storage, inputOnly, inputTimeMs, deltaMs, until`。条件只允许 `path, equals` |
| [项目测试](../../scripts/playtest-project-tests.mjs#L8-L55) | 清单保留 `version, tests`，用例只允许 `name, project, entry, storage, input, steps, checks`，断言只允许 `at, field, equals`。在提取步骤前检查。清单结构、重名等全局错误整份拒绝。单例误写在原逐例错误处理内报告，合法邻例继续。内联允许 `click, expectHit`，含点击或 `until` 的内联用例可省略 `checks`，其他用例须有断言 |
| [Playground 写入](../../apps/playground/src/playground-api.ts#L806-L823) | 先检查原始对象，再提取字段。身份字段 `archiveId, runId, captureId`。输入帧另允许 `input, pointers, storage, inputTimeMs`，存档写入另允许 `changes`。KV 内容里的 `events`、`dryRun` 合法 |
| 程序入口 | 按 `kind` 核验 `preparedInput`，防止绕过文件检查。步骤、按键、触点、KV、断言等列表拒绝稀疏数组。保留 `--ms`、`--repeat`、`--dry-run` 和[直接选择旁档](../../scripts/playtest-dry-run.mjs#L43-L49)，写入选项不放在脚本体内 |

复用 [validPlaytestStep](../../packages/engine/src/playtest/game.ts#L115-L145)、按键、触点和 KV 检查。CLI 结构错误在构建、运行和创建输出前退出 2，沿用 [CLI_BAD_ARGS](../../scripts/playtest-archive.mjs#L870-L875)。例如第二项将 `input` 误写为 `events` 时，`diagnostics.path` 为 `/steps/1/events`，第一项也不得执行。项目测试可写失败报告。

取得项目声明后，在首项和输出发布前检查动作声明、预算、步长、输入帧、指针、KV、接管及后端能力。运行约束失败退出 1。动态检查时钟单调性、触点生命周期与输入容量，错误项不得交付部分边沿。按原请求判断是否有动作，然后对继承的按压去重。`inputOnly` 经去重仍要交付按键或触点（含默认接管释放和已排队的实体输入）时，缺少 `applyInput` 必须在排队前失败。保留[只改时钟、KV 或继承去重](../../packages/engine/test/playtest-script-handoff.test.mjs#L99-L117)的合法行为。

## 4. B　一个条件，按需推进

### 判定规则

Live、Web、Native 共用 `until: {path, equals}`。用 [Live 已有路径和有界 JSON 校验](../../packages/engine/src/playtest/live.ts#L51-L90)及[规范比较](../../packages/engine/src/playtest/live.ts#L199-L202)，在现有模块中提取共用函数。`path` 相对 Store，最长 512 字符，空串为根。目标 JSON 编码最多 4096 字节，沿用 Live 的节点限制。通信包的 16 层深度中，`advance.until.equals` 或 `command.until.equals` 占 3 层，目标值最多再嵌套 13 层。**这是一次明确的接口收紧**，手动条件原来的 `field` 改为 `path`，目标上限由 32 KiB 改为 4 KiB。超限目标在执行前拒绝，不改变帧或存档大小上限。

[读取目标值](../../packages/engine/src/playtest/store.ts#L14-L27)后只有三种结果。找不到为缺失，规范值相等为匹配，其余为未匹配。合法 `null` 可命中。实值存在但超出比较预算按未匹配处理。`checks[].field` 是对完整帧做断言，保留 `/store/count`，对应等待用 `/count`。

| 步骤 | 执行和停止条件 |
|---|---|
| 无条件 | 按现有批量方式走满指定步数 |
| 纯等待 | 先看当前已结算状态。匹配零步继续，缺失零步失败，否则发一个批次。逐帧判断，首次匹配或缺失立即停止 |
| 有动作和条件 | 先交付首帧，再检查条件。脚本动作只投递一次，后续可以延续按住状态或接收独立的实体释放事件 |
| `inputOnly:true` | 恰好 1 个逻辑帧，物理步增量为 0，交付后判断一次 |

每项 1–120 步，首帧计入预算，末步命中算成功。缺失或耗尽立即终止整份脚本。非空 `input`、`pointers`、`storage`，显式 `inputTimeMs`（包括 0）或 `inputOnly:true` 都表示有动作。单独指定 `deltaMs` 只改变物理步长，仅在声明 `variableDelta:true` 的 Web、Native 手动步骤中可用。`inputTimeMs` 和 `inputOnly` 都要求 `steps:1`。Live 允许空输入帧交付排队释放，手动独立输入帧须含实际内容。

### 接入现有执行路径

1. **Live**　在[控制器](../../packages/engine/src/playtest/game.ts#L1759-L1808)保存条件，仅对纯等待提前判断。保留 `matched`、`path_missing`、`condition_not_met`。同一运行与 owner 内同号同内容查原回执，同号换内容拒绝，新号交付新动作。失联时[按原号查询](../../apps/playground/scripts/browser-playtest-live.mjs#L90-L125)，不自动重发。
2. **手动脚本**　新录制读注入 KV 后的实际初态，严格重演读已核验的停帧，直接恢复读已核验的检查点。恢复回执不一定含帧。接管和发布前按原下标扫描前导纯等待，不用 `shift()`。需要推进才开启采集。此后每项用刚收到的最新连续帧判断，零步项不发命令，不从异步落盘结果或展示快照反推。
3. **控制器与 Session**　底层 `capture-step` 始终正向推进。每个需推进的步骤发一个批次，在[结算处](../../packages/engine/src/playtest/game.ts#L3002-L3010)遇匹配、缺失或预算到达即停。保留命令和请求身份，结果只回步号。[Session](../../packages/engine/src/playtest/session.ts#L463-L468)拒绝带失败 `reason` 的成功回执，不再读取 `matched`。不增加新的逐项协议。
4. **Web 与 Native**　复用 [Web](../../apps/playground/src/playtest-cli.ts#L145-L191) 和 [Native](../../scripts/playtest-native-driver.ts#L181-L224) 现有帧订阅，在发送前就绪。只需保留本次采集的当前帧及位置。回执步号须等于连续末帧，增量为正且不超过预算。无条件须走满，条件提前结束只能由末帧证明匹配或缺失。其余提前停止、错号、乱序、缺帧或空转录均为运行错误。首次命中即停由控制器用例验证。

## 5. C　零步、写入与故障

### 整批零步只允许在接管前返回

先核验项目、起点、原线头、共享后缀与写入权限，再执行第 4 节预判。[默认接管](../../packages/engine/src/playtest/game.ts#L2596-L2626)会清理输入。全部为起点已匹配的纯等待，或前导纯等待在起点即缺字段时，跳过接管、采集与发布。**纯等待推进后字段才消失，属于已有帧的条件失败。** 中途或末尾的零步不取消此前的有效帧。

| 命令 | 整批零步 | 已确认新帧 |
|---|---|---|
| `step`、`step --from` | 匹配退出 0，缺失退出 1。报告 `from, previousHead, replacedSteps:0`。省略 `acceptedThrough, committedThrough`、新提交 ID、修订及接管凭据 | 按原事务追加或替换独占后缀，回传真实提交位置 |
| `step --dry-run` | 与 step 同一退出规则。首次不建旁档，`swapCreated:false`，不返回不存在的路径。已有旁档不变 | 仅写旁档，首次成功发布时 `swapCreated:true` |
| `branch --out`、`record --out` | 不生成空文件或分支。要求交付产物，纯匹配也退出 1，报 `no-new-frames`。缺失优先报告条件失败 | 有连续前缀的条件失败仍交付该前缀，源档不变 |
| Web 手动 `step --check-render` | `renderCheck.status` 为 `skipped`。不传此选项也须跳过写入 | 含条件且无首绘证据时维持 `unavailable`，不撤销已确认写入 |

删除 [Web 仅在渲染检查时接收空采集](../../scripts/playtest-run.mjs#L530-L539)和[以渲染选项决定是否写入](../../scripts/playtest-run.mjs#L661-L668)的分支。建支在访问子线、写观察记录之前退出，复用 [stageOutput](../../scripts/playtest-record-output.mjs#L26-L39) 的跳过发布机制。[publishPlaytestCopy](../../scripts/playtest-record-output.mjs#L164-L172) 当前没有透传跳过信号，需在确认零步时让内部回调明确返回 `false` 给 `stageOutput`，并把业务结果交给调用方。不能把所有 `ok:false` 都当作零步。

[Native 新录制](../../scripts/playtest-native-run.mjs#L135-L141)和[续录](../../scripts/playtest-native-run.mjs#L195-L216)共用零步核验。驱动正常完成核验时返回 `ok:true` 并正常退出，条件缺失由宿主映射为业务失败。初态或目标须已核验，同一判定函数对该 Store 重算得到相同结果，且无 `capturedThrough` 和转录文件，才跳过消费、发布和接管推断。一旦采集启动，仍要求完整非空转录。

### 首次试跑延迟发布，复用原事务

1. **准备**　按[现有入口](../../scripts/playtest-run.mjs#L628-L689)选择来源，首次试跑用主档，已有旁档先查新鲜度与会话。在私有副本裁剪前记录原线头、所选线和起点。将 [prepareContinuationCapture](../../packages/engine/src/playtest/archive.ts#L3098-L3129) 中的 `expected.source = {revision, frameId}` 移出契约版本分支，缺身份拒写。保留契约 2 特有的逐帧审计。当前 [Counter](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-starter/Counter.ts#L13-L17) 仍用契约 1，这两类均属当前功能。
2. **采集**　只在副本上推进，零步绝不发布裁过的副本。有新帧且收尾已确认时再取得原写锁，复核目标、活动线、归档格式、来源修订、帧 ID、原线头和摘要。已有旁档复查会话及新鲜度。主档禁止绕过旁档写入。
3. **提交**　首次试跑若已有其他写者创建旁档则拒绝。复用 [publishPlaytestCopy](../../scripts/playtest-record-output.mjs#L140-L172) 在锁内复制当前主档，先 `markPlaytestDryRun` 标记未改基线，再由 [appendAtHead](../../packages/engine/src/playtest/archive.ts#L3131-L3195) 校验并追加，校验并关闭副本后发布。普通续录与已有旁档也复用同一追加逻辑。无需新增锁、日志系统或摘要算法。

### 失败处理

- **正常条件失败**　已有连续帧仍按正常完成请求停录。[Web 新录制](../../scripts/playtest-run.mjs#L310-L348)与续录都须让 [endRecording](../../apps/playground/src/playtest-cli.ts#L214-L232) 真正发出停录命令，核对已接收、已观察、已提交及档内末步一致。Native 核对停录位置与转录。确认后 CLI 返回 `reason: "state-condition-not-met"` 和退出码 1。缺失附 `diagnostics.code: "path_missing"`、从 0 开始的项下标及路径。
- **提交前运行故障**　停录未确认、取消、缺帧或竞争失败优先报告实际故障，丢弃续录私有副本。Web 新录制确认需推进后、首帧前建立原有 WAL 恢复日志，保留可恢复文件。Native 新录制核验转录后从临时文件发布。保留已有的新录制容量耗尽处理，`frame-capacity` 有已确认前缀时仍可交付该前缀。
- **发布后回执丢失**　只读重开实际目标，核对修订、帧和输入。无法证明提交结果时停止，不自动重发、覆盖或删除。

## 6. 可直接执行的验收设计

### Counter 对照

使用本次构建的原始 Counter，初态 `count=0`。下面是**实施后的失败组**。成功组只将第二项的 `equals` 改为 1。Live 从独立暂停预览发同一组步骤，逐项分配操作号，失败即停。

```json
{
  "steps": [
    {"steps":3,"until":{"path":"/count","equals":0}},
    {"steps":1,"inputOnly":true,"input":[
      {"action":"increment","pressed":true},
      {"action":"increment","pressed":false}
    ],"until":{"path":"/count","equals":0}},
    {"steps":3,"until":{"path":"/count","equals":1}}
  ]
}
```

失败组只执行前两项，新增帧依次为 0、1，最后报告未匹配，CLI 退出 1。成功组三项新增帧依次为 0、1、0，CLI 退出 0。两组均只加分一次、最终计数为 1、物理步增量为 0、按键已释放。核对实际执行项数与停止原因，不能只看计数。新录制从 0 开始。建支先录一个不加分的物理步，从第 1 帧建支，比较相对增量。

### 12 组验收

| 编号 | 用例 | 通过条件 |
|---|---|---|
| A01 | 第二项误写 `events`、根级 `dryRun`、项目 `check`、断言多余 `not`、各类稀疏列表 | 定位到错误项，错误脚本不执行、不建档。项目误写不得以 0 条断言通过，纯点击和合法邻例可执行 |
| A02 | `inputTimeMs:15` 夹带 `events`，`changes` 夹带 `dryRun`，业务值中含同名键。条件目标编码为 4096、4097 字节及 `until.field` | 错误请求不调用写方法。业务值通过。三端接受 4096，拒绝 4097 和错误拼法 |
| A03 | 未声明动作、缺 KV、无输入处理器、非法触点、时钟回退、Live 排队释放、继承按压 | 错误项无部分交付。时钟、KV、键盘、`--ms`、合法触点及去重正常 |
| B01 | 纯等待起点命中、缺失、`null`、转义路径、第 2 或 120 步命中、耗尽、推进一帧后缺失 | 起点命中或缺失不采集。正步只发一个批次，首次命中或缺失即停，已产生帧保留 |
| B02 | 三端 Counter 两组，显式时间 0 和 80。另用可变 Store 夹具测动作增删字段及动作后仍缺失，用变步长手动夹具测单独步长 | 只交付一次动作，按第 4 节决定是否推进。录制、续录、建支均按增量核对 |
| B03 | Live 丢回执、同号查回、同号冲突、新号动作、换 owner | 同号不重复执行，新号即使初值满足也执行动作。不同运行不串用回执 |
| B04 | 严格重演和直接恢复按住帧，混合中间及末尾零步。注入错误结果标记、矛盾失败原因、重复或虚增步号、缺帧、伪报零步 | 两条路径状态相同。结果以实帧为准，错误标记不能使未匹配变成功，矛盾回执和不完整证据拒绝 |
| C01 | 三帧档末帧加反馈，`step --from 1` 和 `branch --step 1` 零步。新录制初态零步。试跑覆盖首次、已有旁档。Web step 加减渲染选项 | 线头仍为 3，帧 ID、反馈及已有旁档不变。无空产物、假提交或输入清理 |
| C02 | 用现成两帧档试跑 `--from 4`、`--expect-head 1`、未知动作、不支持的 `--ms 16` | 各自首次失败无旁档，首次有效提交才建旁档，之后复用，过期拒写 |
| C03 | 从同一修订且无旁档的快照同时启动主档与试跑、两次首次试跑。另测起点或后缀加反馈、旁档被换、共享后缀、发布前抛错 | 竞争只有一个写者成功。当前两类契约都拒绝来源变化，主档反馈完整，不覆盖他人输出 |
| C04 | 一帧后条件失败，后有输入。另测停录失联、取消及发布后回执丢失 | 条件失败保留前缀，逐一重开实际产物并重演。提交前故障源档不变，无新产物，Web 新录制按 WAL 恢复。未确认结果不重发 |
| C05 | Jump、UI 正反例、首绘和独立包 | 第 12 帧分叉，第 13 帧得 6 分一次，第 14 帧松右位置不变。命中后业务失败无二次点击。缺首绘证据不报匹配。独立包两例通过 |

### 同步修改现有断言与手册

- 将 [Live](../playtest.zh-CN.md#L224)、[手动脚本](../playtest.zh-CN.md#L482-L485)及[试跑说明](../playtest.zh-CN.md#L529-L541)改为本方案。同步更换仓内手动条件示例及测试输入。更新 [Live 新操作号后的历史](../../packages/engine/test/live-store.test.mjs#L102-L120)与[浏览器步数断言](../../apps/playground/scripts/browser-playtest-live.mjs#L226-L245)，不再假定有条件就走零步。要强制先走一帧时，先发无条件步。
- [底层正向采集](../../packages/engine/test/playtest-capture-step.test.mjs#L106-L120)从第 3 帧直接发命令，缺字段应停在第 4 帧。脚本层起点缺失则不发命令。同步更新接管和首绘测试里的步进回执，保留检查点核验自身的 `matched`。
- [试跑断言](../../apps/playground/scripts/browser-playtest-cli-dry-run-test.mjs#L47-L64)改为错误线头后旁档不存在，首次有效提交 `swapCreated:true`。[竞争用例](../../apps/playground/scripts/browser-playtest-cli-dry-run-test.mjs#L168-L199)中主档获胜时不得留下旁档，另准备有效旁档测试采纳与丢弃互斥。核对修订和反馈，不能只比主文件字节。
- [并发测试](../../packages/engine/test/playtest-record-output.test.mjs#L870-L894)在预检后新增共享分支或同值重录，提交先报 `E_PLAYTEST_HEAD_CHANGED`。预检时已占用或已失效仍报原错误。[建支测试](../../apps/playground/scripts/browser-playtest-cli-branch-test.mjs#L194-L207)将未知动作改为预检失败无输出，另用[初态夹具](../../apps/playground/scripts/browser-playtest-initial-test.mjs#L16-L25)覆盖从 0 续录。
- [UI 用例](../../apps/playground/scripts/browser-playtest-ui-test.mjs#L77-L108)改用 `checks[].field = "/store/count"`。负例仅在夹具停掉松开加分，保留点击命中和回调，核对逐例 `test.ok`、计数、回调次数和失败反馈所在帧。

## 7. 复验记录与完成标准

### 开发前已执行

| 验证 | 结果和证据边界 |
|---|---|
| 仓库基线 | Node 24.15.0、pnpm 10.11.0，构建、类型检查通过，689 项现有测试通过，0 跳过。子会话复跑的子集不重复计数 |
| 1game 实际归档 API | 用 `stepArchive` 对 6 份独立档首次试跑。非法步长不建旁档，零步命中、缺失、耗尽、越界、点击后缺失都建旁档，主档均未变化 |
| 构建与模板 | 隔离前端构建的 9 份模板所含 `Playtest.ts` 均与当前 `game.ts` 一致，独立工具包构建成功。尚未完成 Full/debug 资产审批与真实引擎验收 |
| 条件和批量原型 | 10 对校验结果一致。严格重演和检查点恢复各 10 组通过，120 步命中只发 1 条步进命令。伪造匹配标记不能改变结果，两条路径都拒绝错误步号和夹带失败原因的回执 |
| Counter 复验 | 同一 JSON 的成功组和失败组分别在 Live 控制器、内存 Native 驱动原型通过，均只产生一帧、计数为 1、物理步增量为 0。使用模拟时钟与内存文件，非实际 Godot 进程 |
| SQLite 并发复验 | 两类当前契约 × 4 个反馈位置组合 × 是否统一固定来源，共 16 组。现有契约 1 在原线头追加及替换起点新增反馈时各有一组放过变化。统一固定来源后 8 组全部拒绝冲突，均未发布旁档。只验证指定写入交错，完整 CLI 竞争仍待验收 |

从 GodotAI 根目录复跑基线。实施后同一命令须包含新增回归用例。

```bash
set -euo pipefail
pnpm --filter '@godot-js/react-browser...' build
pnpm --filter @godot-js/playground typecheck
node --test --test-concurrency=4 \
  packages/engine/test/playtest*.test.mjs \
  packages/engine/test/live-store.test.mjs \
  packages/engine/test/worker-playtest.test.mjs \
  packages/engine/test/worker-*-probe.test.mjs \
  apps/playground/scripts/*playtest*.test.mjs \
  apps/playground/scripts/playground-api.test.mjs \
  apps/playground/scripts/store-parity-plan.test.mjs
```

### 实施后双端验收

开发前本机 GodotJS 为 4.6.1，系统 Godot 为 4.6.3。缺匹配的 Godot 4.8 会阻止双端验收，不阻止上述开发。按 [4.8 构建说明](../godot-4.8.zh-CN.md)准备同一引擎提交和同批 GodotJS 模块。Web 要求可核验 Git 来源，使用 [Full/debug 构建](../../scripts/test/build-browser-engine.mjs#L248-L258)参数 `--profile full-engine-v1 --target template_debug --execution-model window`，不使用线程模式或 2D 专用选项。

按当前源码构建 SDK 和[完整前端及模板](../../apps/playground/scripts/build-frontend.mjs#L30-L42)，生成 [Counter 与 Pointer 审批信息](../../apps/playground/scripts/build-playtest-approvals.mjs#L8-L25)，重新封装站点，用本次站点录制新测试档。[Full 校验](../../scripts/test/store-parity-plan.mjs#L5-L31)核对 Worker、Direct、GameProbe、Input Script 与 ABI。仅检查版本号或替换模板 JSON 都不足以验证本次构建。

| 入口 | 验证职责 |
|---|---|
| [Full release](../../scripts/test/store-parity-plan.mjs#L55-L75) | 已含 Live 与 Web 历史测试，扩充原用例，不重复运行 Live |
| [branch](../../apps/playground/scripts/browser-playtest-cli-branch-test.mjs#L223-L228) 与 [history](../../apps/playground/scripts/browser-playtest-store-history-test.mjs#L68-L168) | branch 的 Native 现只测大档，补双端 Counter 和零步。history 显式传 Native 可执行文件，验证录制、续录、建支条件失败与重开 |
| [handoff](../../apps/playground/scripts/browser-playtest-store-handoff-test.mjs#L23-L39)、trial、UI、hit | 删除 handoff 覆盖模板控制器的循环，只注入业务夹具。用默认 64、129、256 组覆盖按住接管、交叉重演及[两类契约](../../apps/playground/scripts/browser-playtest-store-handoff-test.mjs#L239-L254)。trial 测 Web 试跑，handoff 补 Native 零步与首次试跑。UI、hit 验证点击及首绘 |
| [packed](../../scripts/test/store-parity.mjs#L109-L138) | 复用同次 Full 的 `native/react` 两份 Counter，保留[现有名称及三条断言](../../scripts/test/store-parity-evidence.mjs#L307-L317)。这里的 native 指渲染模板，不能替代真实 Native GodotJS 进程 |

设置 `FULL` 为封装好的站点目录，`GODOT` 为匹配的 4.8 GodotJS 可执行文件绝对路径，`OUT` 为父目录已存在的新结果目录。以下命令从仓库根目录运行。

```bash
set -euo pipefail
test -d "$FULL"
test -x "$GODOT"
"$GODOT" --version | grep -E '^4\.8\.'
mkdir "$OUT"
pnpm test:store-parity full --site "$FULL" --out "$OUT/full" --suite release
node apps/playground/scripts/browser-playtest-cli-branch-test.mjs --site "$FULL" --godot "$GODOT" --out "$OUT/branch"
node apps/playground/scripts/browser-playtest-store-history-test.mjs --site "$FULL" --godot "$GODOT" --out "$OUT/native-history"
node apps/playground/scripts/browser-playtest-store-handoff-test.mjs --site "$FULL" --godot "$GODOT" --backend both --out "$OUT/handoff"
node apps/playground/scripts/browser-playtest-cli-dry-run-test.mjs --site "$FULL" --out "$OUT/trial"
node apps/playground/scripts/browser-playtest-ui-test.mjs --site "$FULL" --out "$OUT/ui"
node apps/playground/scripts/browser-playtest-cli-hit-test.mjs --site "$FULL" --godot "$GODOT" --out "$OUT/hit"
pnpm test:store-parity packed --site "$FULL" --full-results "$OUT/full" --out "$OUT/packed"
```

**完成标准。** 12 组用例、相关回归、真实双端录制与交叉重演、独立包均通过，手册和示例已更新。保留命令、构建身份、预期、实际值、重开证据与日志位置。跳过或缺环境保持未验收。范围限本次功能，不将历史发行片段或旧版本矩阵设为前提，发布工具仅按第 8 节修正真实构建所需的静态校验。

**停止与回退。** 出现吞输入、重复交付、错位提交或历史丢失时暂停相关写入。撤回有问题的代码变更，使用一致的源码重新构建工具、站点和模板。保留原档、旁档和恢复日志，结果不明时先只读核实。

## 8. 实施与验收记录

本轮在 GodotAI 工作区完成 A、B、C，保留原有命令、录制器、锁和事务。没有新增兼容层、独立执行服务或归档格式。项目级规则已写入根目录 `AGENTS.md`，实际用法见 [试玩手册](../playtest.zh-CN.md)。

| 验收组 | 实际结果 |
|---|---|
| A01–A03 | 结构错误在执行前拒绝。独立 CLI 将第二项的 `events` 定位到 `/steps/1/events`，退出 2。项目测试逐例报错。保留合法业务键和继承按压去重。 |
| B01–B04 | Live、Web、Native 统一使用 `until.path`。Counter 两组都只加一次，逻辑帧增量 1、物理步增量 0。失败组停止后续输入。两端各自录制、续录、建支，由另一端重演，12 个组合全部通过。120 步批次、丢回执和矛盾回执另由自动化用例覆盖。 |
| C01–C03 | 整批零步保留原线头、帧身份与反馈，不新建旁档。试跑线头实测 2 → 4 → 6。主档与首次试跑同时写入，只接受一个写者。两个首次试跑、采纳与丢弃分别互斥。 |
| C04 | Native 条件未满足时，新录制保留到第 3 步，分支和续录保留到第 6 步，重开后可推进到第 7 步。双端在 8,192 次写入边界通过，8,193 次超限保留前一帧。停录失联、取消与发布故障另用注入测试覆盖。 |
| C05 | Jump 第 12 帧分叉，第 13 帧仅加 6 分，第 14 帧松键。UI 五例按预期判定，命中但业务未生效时只调用一次，失败反馈落在第 2 帧。首绘、命中与独立包重演通过。 |

### 实跑后补充的修正

- Native 按 Godot 的稳定版格式识别省略的零补丁号，`4.8.stable` 匹配 `4.8.0`，拒绝 `4.8.1`。本机无窗口测试模板以 `disable_path_overrides=no` 构建，允许加载指定项目包和测试驱动。
- 按确认的范围更新发布校验器，识别 Emscripten 6.x 分开的声明和赋值、断言与三参数导出包装。仍检查初始化链、唯一绑定、JS/Wasm 配对、函数目标和签名。包装调用的参数个数必须与实际声明一致。错误绑定与断开初始化均被拒绝。
- 拖动回放时，旧定位在读取历史期间被新目标取代，只有确认回滚后才继续处理新目标。验证第 10 帧经第 9 帧改选第 8 帧时能保留原预览，并核对接管前后同一位置 ID。刷新恢复前等待启动预览就绪，核对归档可见起点、实际运行 ID 和滚动窗口。

### 初次验收依据

- 使用上文的 Godot 4.8-stable 提交、Emscripten 6.0.12 和 Chromium 154。Web 站点为 Full/debug、Worker、Direct，GameProbe 和 Input Script ABI 均为 1。Native 使用同一 Godot 提交与 QuickJS 的无窗口 2D 测试构建。截图和首绘由 Web 检查。
- 构建和类型检查通过。第 7 节回归 715 项、相关集成 148 项、发布工具 56 项均通过，无跳过。另跑真实 Native Counter 9 组。各子集复跑不重复计数。
- 最终站点的 8 个验收入口全部通过。Full 14 项检查通过，批次 `29aada1e-1f28-4315-847f-2c3177be1371`。Packed 15 项检查通过，复用该批次的 Native 渲染模板和 React 模板录制，各自的 3 条业务断言全部通过。另 6 个入口为 branch、native-history、handoff、trial、UI、hit。
- 引擎发行 ID 为 `fe2ebf18e297a2c23c7dc291bae3c9770dd0c6521302e6c3456290d26e9b869b`，站点 manifest 的 SHA-256 为 `506a8f6e006f4b458023e6ee56a54438db4b47ed9d58a1a115e31f0be856c164`。Native 可执行文件的 SHA-256 为 `740f87837b2e47eecd47fd23d5cb9ad2e850def75d96df2c18f8ab59ec0032f7`。

本次临时工作目录为 `/workspace/work/impl`。最终构建见 `env/full.json`、`env/site-b` 和 `env/counter-results.json`。回归日志见 `last-715.log`、`integration48.log` 和 `main-release.log`。独立入口的归档和结果在 `final-b/{branch,native-history,handoff,trial,ui,hit}`。调整接管断言时中止了该目录的早期 Full 进程，最终 Full 和 Packed 以同一站点重新完整执行，报告分别见 `release-ok/full/result.json`、`release-ok/packed/result.json`。独立安装后的错误用例见 `consumer-final/bad.err`。这些目录仅供本次环境复核，其他环境可按第 7 节重新生成，不依赖历史产物。

### 评审修复后的复验

引擎与 Playground 回归 717 项、Web 发布工具 27 项均通过，构建和类型检查通过。使用重新生成的站点复测下列场景，未重复执行初次验收的 Full 和 Packed 全套流程。

- 移除 Counter 的 `applyInput`，按住加分键后分别从 Web 和 Native 建支。只改时钟的首帧均报告 `input-frame-unavailable`，未生成分支文件。改用物理步后第 2 帧恰好松键一次，计数保持为 1。两份归档由另一端重演通过，原档摘要不变。
- 第二项键名拼错时，录制和建支都定位到 `/actions/1/key`，不建档。合法空格键录制和重演通过。仅推进一步的无断言用例定位到 `/tests/0/checks`，未录制。UI 五例均符合预期。
- Godot 4.8 实际导出通过静态检查。从三参数包装调用移除 Wasm 函数后，校验器拒绝发布。两种参数数量不匹配的方向均有回归测试。
