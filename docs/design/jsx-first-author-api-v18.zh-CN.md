# GodotAI 作者 API V18 实施方案

**评审结论　缩小后的 A、B、C 都可以开工，按各自验收结果合入。** 本文替代 V17 的实施建议。基线为 [GodotAI 43fdb680](https://github.com/linfaxin/GodotAI/tree/43fdb680ba492b14c20a79856566e6fddc361d88)，当前实现仍为 V16。下文的参数、字段与判定规则均为拟议改动。此次交付限于方案和验证记录。

| 工作 | 首批交付 | 开工前置 | 合入前必须证明 |
| --- | --- | --- | --- |
| A　候选验证 | 用一组固定的 `checks` 核验指定状态变化 | 先写“真修复被拒、假修复通过”两个反例 | CLI、套件、工作台和 Agent 工具同判，旧结果无法误采纳 |
| B　启动诊断 | 在创建游戏状态前定位静态配置错误 | 可独立开工 | 错误路径准确，只报一次，修正后能启动 |
| C　录制超限 | 对浏览器受控录制解释超限与 Store 提交情况 | 可独立开工，先锁定终止事件顺序 | 普通和手动录制均不丢已知明细，写入失败不误报进度 |

保持 `@godot-js/react/game` 的四个公开值、输入回调、单 Store、原生物理写回顺序与帧格式。工具的 `repair` 和 `regression` 判定会变，需同步修改调用方。无数据库迁移、旧协议分支、独立诊断服务或新运行预算。

## 1. 三个子会话如何改变了方案

| 独立评审 | 复现与反例 | V17 → V18 |
| --- | --- | --- |
| 候选验证 | 默认模板得 1 分时 `scored` 已为真，改成得 2 分仍被旧门槛拒绝。把原目标设成至少 2 分后，只放宽目标也能通过 V16 | 删除“原目标必须为假”、条件文件版本、`goal/keep`、第二份摘要。复用一组外部检查和已有计划摘要 |
| 配置诊断 | 非法中文动作名仍执行一次初始化，33 个动作先报重复键。实测主动上报再抛错会产生两条诊断 | 删除通用结构化故障协议。启动前抛一次可定位的错误，保留运行中规则的现有处理 |
| 预算与恢复 | 同为 32,769 字节，纯输入步未提交，物理步已加分。V2 有时在完整帧形成前即丢失历史 | 删除跨模式统一回执和强制精确值。只在现有录制事件上附能证明的事实 |

交叉复核发现两个易漏点。候选计划手工选取字段，单把 `checks` 塞进选项不会改变摘要。手动录制先拒绝命令，再发录制结束消息，只改后者会让先结束的 CLI 丢失明细。两处都纳入首批。

取舍依据是让没有前文的开发 Agent 能验证改动、定位错误并判断能否继续。沿用 [1game 独立玩法测试](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/test/README.md)中把期望写在玩法之外的做法。GodotAI 已有[项目检查](../../examples/store-jump/tests/jump.json)、[比较器](../../packages/engine/src/playtest/session.ts#L98)和[录制回执](../../packages/engine/src/playtest/recording.ts#L109)，无需再建测试框架。暂缓新增节点封装、输入别名、多实体绑定、随机流和类型系统重构。只有出现可复现且现有接口无法覆盖的项目需求时再单独评估。

## 2. A　让一次修复可以被独立复验

### 2.1 接手者的操作

从 [模板说明](../../apps/playground/playtest-template-jsx/README.md) 和 [App.tsx](../../apps/playground/playtest-template-jsx/App.tsx) 找到计分输入与 HUD。需求为“初始 0 分，空格一次后显示 Score 2，结算时 x 仍为 100”。先对原版录一次空格，截到计分步，确认初态与原版末步，再把期望固定在候选工程之外。保持原版 `scored = score > 0` 即可。

```json
[
  {"at":0,"field":"/store/score","equals":0},
  {"at":"last","field":"/store/score","equals":2},
  {"at":"last","field":"/store/x","equals":100}
]
```

拟议 CLI 调用如下。`SITE` 指向匹配的 Full/debug Direct 站点，`candidate` 为修改后的工程。输入用内联 JSON 数组，套件可以直接保存同一数组。

```bash
node scripts/playtest-archive.mjs verify original.godotrecord \
  --candidate candidate --site "$SITE" \
  --assertion scored --candidate-mode repair --preserve-through 0 \
  --checks '[{"at":0,"field":"/store/score","equals":0},{"at":"last","field":"/store/score","equals":2},{"at":"last","field":"/store/x","equals":100}]'
```

核对报告时先看 `outcome`、`passed` 和原版、候选各自未满足的检查项，再打开同一候选构建，在目标帧核对实际标签、位置和遮挡。末步 x 相等只能说明该步的位置。要求全程不动时要增加过程证据。状态通过的提示固定写成“指定状态检查通过，画面待核对”。涉及画面时将截图和人工结论随交接记录保存，创作者决定采纳和发布。

### 2.2 最小输入契约

- `verify --candidate` 增加 `--checks`，`suite` 每轮和 `verify_playtest_candidate` 增加 `checks`，工作台候选区提供一处 JSON 输入和解析错误定位。沿用 CLI 默认 `regression`、套件默认 `repair`。修复模式必须给数组，回归模式拒绝传入检查，避免静默忽略。非候选命令拒绝该选项。
- 沿用[项目用例](../../scripts/playtest-project-tests.mjs#L34)的写法，每组 1–100 项，每项仅有 `at / field / equals`。`at` 为 0 到目标步的安全整数或 `"last"`。0 是初态，步号包括纯输入帧，last 固定为原路径末步，不能随重放中止而缩短。验证中间目标时沿用现有片段导出。
- `field` 仅接受以 `/store/` 或 `/native/` 开头、长度不超过 512 个 UTF-16 代码单元的 JSON Pointer，校验 `~0` 和 `~1` 转义。复用 `readPlaytestStoreField` 读取两个快照。拒绝直接检查 `/assertions`、脚本、通配符和归一化后重复的步号与路径组合。
- `equals` 限字符串、有限数值、布尔值和 `null`，按类型和值精确相等，不做转换。存在但类型不符算不匹配，路径不存在算证据不足。仅收窄候选输入，已有项目测试仍按原规则支持复合值。
- 所有入口共用规范化函数。格式错误在运行候选前返回字段位置，如 `/checks/1/at`，沿用工具参数错误和 CLI 非零退出。套件在启动首轮前检查所有轮次的静态输入，每轮拿到真实路径后再检查范围、重复项和计划大小，在写入反馈前拒绝已知无效的输入。

### 2.3 比较规则与报告

先用原构建独立重演，确认输入、路径和构建身份。候选沿用同一输入和合同兼容性检查。下表从上到下判定，只有 `verified` 对应 `passed=true`。

| 条件 | 结论 |
| --- | --- |
| 重演不完整、原帧重复或缺失、候选步号不连续、未停在目标步、目标布尔值不可用，或修复检查任一侧缺字段 | `insufficient-evidence`，标出缺口 |
| 初态或 `preserveThrough` 以内有差异，或任一步非目标断言改变 | `mismatch`，保留首处差异和断言名 |
| 候选末步目标不为真 | `mismatch` |
| `repair` 原版已满足整组，或候选仍有未满足项 | `mismatch`，分别说明原版无需此修复或候选未达标 |
| `repair` 原版至少一项未满足，候选全部满足 | `verified`，仅确认整组状态从未满足变为满足 |
| `regression` 原版和候选末步目标都为真 | `verified`，仅确认既有断言与保护范围 |
| `regression` 原版末步目标为假 | `mismatch`，提示用 `repair` 并提供检查 |

**两项有意的行为变化。** 允许原游戏目标已经为真的修复。收紧过去可把假变真判为回归通过的路径，避免用默认回归命令绕过修复条件。仍可在两端自报都为真时通过回归，所以界面和报告必须保留模式。不得将一次回归通过表述为某项修复已证实。

数组内各项地位相同。如果原版分数已正确、仅位置有误，候选只改回位置就能满足整组。报告展示原版和候选各自不匹配及缺失的零基索引（`original.mismatched`、`original.missing`、`candidate.mismatched`、`candidate.missing`，置于比较结果的 `checks` 下），便于辨认实际修了什么。没有独立证据证明项目上报的状态真实，也不能据此断言未列出的行为正确。修改期望后按新计划重新验证。

### 2.4 实施边界和调用点

1. **计划只生成一次快照。** 在入口第一次异步操作前复制数组及每个标量项，固定顺序并冻结。取得目标步后把 last 换成具体步号。在 [candidatePlan](../../apps/playground/src/playtest-candidate.ts#L87) 构造的现有计划中显式放入归一化数组，再计算 `planSha256`。复用 `candidate-plan/1`。改值、改路径、改顺序均需重验。禁止从待测工程重新取期望。
2. **只增加逐步比对。** 在 [PlaytestCandidateComparison](../../packages/engine/src/playtest/session.ts#L98) 中按步分组，在 `compareInitial` 和每个配对成功的 `receive` 中取值，仅记失败与缺失索引，不缓存整段帧。`expect` 不得覆盖重复的原帧。所有产品入口比初态，直接调用比较器时仅修复模式新增初态硬要求，保留现有只比较结算帧的回归测试。V2 在停驻前合成的末帧只消费一次。`report` 可重复读取，不改变结果。
3. **各入口读同一计划。** [归档命令](../../scripts/playtest-archive.mjs#L361)、[运行脚本](../../scripts/playtest-run.mjs#L879)、[浏览器 CLI](../../apps/playground/src/playtest-cli.ts#L287)、[工具](../../apps/playground/src/playground-api.ts#L889)和[工作台](../../apps/playground/src/workbench/playtest-panel.ts#L3369)统一传 `plan.checks`。尤其检查脚本跨浏览器边界手工构造的选项。工具调用成功只代表拿到报告。比较未通过或承诺输出的归档保存失败时 CLI 非零退出。
4. **采纳绑定当前修订。** 编辑条件、工程、反馈或切换来源立即失效。工作台保存期间不可采纳，保存后重建当前计划并核对摘要、候选修订、运行身份及结果。工具返回与当前表单不同的结果时禁止直接采纳。历史 `readCandidateAdoption` 供回退和追溯使用，旧报告不授予本次资格，无需批量重写历史。
5. **写入保持现有限制。** 用 [playtestObservationJSON](../../packages/engine/src/playtest/archive.ts#L407) 在重放前校验计划大小，保存时校验最终单条观测的 64 KiB 上限。避免重复存放期望与大字段。超限先省略可选差异值，仍超限则报告未保存、禁用采纳。保留实际比较结论。
6. **套件保住上次成功结果。** [每轮](../../scripts/playtest-suite.mjs#L63)先验证临时候选，独立重演核对构建和末步，复查源时间线与反馈后再发布候选归档。任何一步失败都不得推进 `accepted`。已写的反馈可留在原档。该流程不发布游戏。

## 3. B　让静态错误在初始化前可修复

改动集中在 [renderGame 返回的 start](../../scripts/jsb.react/src/game.ts#L213) 与 [keyboard](../../scripts/jsb.react/src/game.ts#L89)。按下列顺序返回第一条确定错误。启动前置校验不运行用户回调。

| 顺序 | 检查与修复提示 |
| --- | --- |
| 1　现有依赖 | 保留 `bindStore`、回调类型、指针和场景依赖检查。在解构或枚举前检查必要对象，拒绝 null 和数组 |
| 2　数量与 ID | `actions` 允许 1–32 项，启用指针时可为 0。`assertions` 允许 1–32 项。动作、断言和状态版本沿用 `^[A-Za-z0-9_.-]{1,80}$`，不限制玩家可见的中文文本 |
| 3　断言与绑定 | 每个断言的 `kind` 为 `target`、`checkpoint` 或 `invariant` 且 `test` 可调用。现有按键映射检查空列表、未知键、重复键和原生键冲突，重复时给出两处绑定 |
| 4　启动 | 复用 Store 在初始化前已有的种子和存储检查。再按现有顺序初始化、挂载与启动，保留异常清理 |

拟议错误文本采用短标识、配置路径和一个能执行的修改建议。路径使用 JSON Pointer 转义，显示时转义控制字符，截短过长的用户输入。不回显整份状态。例子如下。

```text
GAME_ID /actions/跳跃 请改用 jump 作为动作 ID，界面仍可显示“跳跃”。
GAME_KEY /actions/fire/0 Space 已绑定到 /actions/jump/0，请更换按键。
GAME_ASSERTION /assertions/scored/test 请提供同步返回布尔值的函数。
```

- 复用[引擎合同](../../packages/engine/src/playtest/game.ts#L426)的规则与常量，必要时通过[私有运行时构建](../../scripts/jsb.react/scripts/build-game-runtime.mjs)共享。保留底层对外来合同的校验。无需为每种能力组合增加重载。
- 启动失败只抛一次 `Error`，让[启动入口](../../packages/project-tools/src/runtime-entry.ts#L42)沿已有通道处理。不能先 `reportDiagnostic` 再抛。验证浏览器和 CLI 实际收到的文本。若某入口丢失首因，仅补该入口已有错误信息的转发。
- 未配种子却调用随机、未启用存储却写入、断言返回非布尔值等问题只能运行时确认。保留 `ruleError` 上下文、同步限制和失败步的中止语义。不开第二条日志通道，不扫描源码猜测配置，不自动补种子。

## 4. C　超限后说明游戏与归档各走到了哪里

### 4.1 仅报告可直接观测的事实

首批只覆盖浏览器受控的普通录制和手动步进录制。保留现有 `reason`。在原终止消息和录制结果中增加可选的 `budget`，仅在明确命中下列检测点时填充。无明细时沿用原错误并标为原因细节未确认。不要根据错误字符串反推超限数量。

| 检测点 | 能确认的事实 | 给开发者的动作 |
| --- | --- | --- |
| [Store.prepare](../../packages/engine/src/playtest/game.ts#L1301) 效果数超过 64 | `effects`，草稿取消。只在失败时按 random、timer、native、external 统计 | 查本步同时到期的计时器和规则调用，减少非必要效果，重放验证 |
| [纯输入帧](../../packages/engine/src/playtest/game.ts#L2886) 在 finish 前编码超限 | `frameBytes`，本次 Store 未提交。保留 `controlled-input-invalid` | 缩小帧内数据，从已确认状态重新录制 |
| [发布帧](../../packages/engine/src/playtest/game.ts#L3034) 在 finish 后编码超限 | `frameBytes`，本步 Store 已提交，当前帧无法归档 | 停止追加，核对最后确认步。切勿在当前局原样重发计分输入 |
| 帧无效、密集历史未生成、写入冲突或传输中断 | 可能同为 `frame-capacity`，无完整编码时不提供精确字节数 | 先核对已有回执及原档，保留失败证据，再决定恢复点 |

拟议明细如下。此例先有一个纯输入帧，再到第二个物理步。按实际待处理的帧取 `step` 和 `simulationStep`。本例拒绝消息中的 `step` 仍为 2，不能直接当成出错步。

```json
{
  "budget": {
    "kind": "effects",
    "step": 3,
    "simulationStep": 2,
    "storeCommit": "aborted",
    "actual": 65,
    "limit": 64,
    "counts": {"random":64,"timer":1,"native":0,"external":0}
  }
}
```

`frameBytes` 使用同样的公共字段，省去 `counts`，单位为 UTF-8 字节。只复用现有完整编码的测量值和 `playtestFrameBudget(contract)`，不重复序列化。`storeCommit` 仅指本步 Store 的 `aborted` 或 `committed`，不保证原生场景、外部副作用或归档已回滚。效果超限由内部专用错误携带计数，控制器附上尝试步号。跨边界仅接受已知形状，整数非负且安全、步号有效、实际大于上限、分类和等于总数。无效明细丢弃并保留原错误。

### 4.2 保住最早的终止事实

1. 在 [控制器](../../packages/engine/src/playtest/game.ts#L2943) 的现有失败路径把明细带给 `capture-ended`。手动录制还要把同一份明细带给在前的 `rejected(capture-step)`，保持原顺序。普通命令拒绝不终止录制。
2. 复用 [Worker](../../packages/engine/src/browser/dedicated/worker-playtest.ts#L262) 和 [Session](../../packages/engine/src/playtest/session.ts#L369) 的转发与请求关联。结束事件核对 `captureId`。手动拒绝可能没有该字段，只从匹配的待处理请求取明细，附在 `PlaytestCommandRejected` 上。CLI 捕获本次请求时确认仍是同一录制，先以原原因和明细结束，再把异常交给外层。禁止按最近一条拒绝消息配对。
3. [CLI](../../apps/playground/src/playtest-cli.ts#L192) 与[面板](../../apps/playground/src/workbench/playtest-panel.ts#L847) 调用 `recording.end(reason, error, budget)`。保持[首次终止生效](../../packages/engine/src/playtest/recording.ts#L109)。后续 `failWrite` 重建结果时保留独立的 `budget`、`sourceReason` 和已有写入、发布、收尾错误。更新 [CLI 输出字段](../../scripts/playtest-run.mjs#L418)，面板沿用现有证据视图。无需新增轮询、等待窗口或事件总线。
4. 恢复时分别看 `committedThrough` / `confirmedThrough` 所示的本次已确认的持久化进度，以及 `publishedThrough` 所示的发布进度。保留 `acceptedThrough`、`firstMissing` 的现有含义。写入冲突看到的 `observedHead` 不能充当本次确认。例如，若在发布阶段中断，已写到 2、只发布到 1，`firstMissing` 仍可能为空。先重新打开并核验身份与确认记录，必要时从最近可复现点另开录制。不得自动重放玩法输入或覆盖原档。

不扩展到独立 Live、原生录制、续录、接管或重放。保留既有写入确认重试。诊断不占玩法效果名额，不写入帧，不改变随机序列、物理时序或成功路径的编码次数。

## 5. 开工顺序、验收与回退

**可以并行开工。** A 先写比较器及计划测试，B 在启动入口补负例，C 先写提交边界和终止竞态测试。B 可优先独立合入。A 与 C 都会改动 `session.ts`、面板和 CLI，B 与 C 都可能改动 `game.ts`，按函数拆分提交，合并后统一回归。A 必须把默认值、工具参数、示例、文档与比较判定一次切换。C 必须同时覆盖手动拒绝与终止回执。不得仅合入新增字段而遗漏使用方。

### 5.1 必须补齐的测试

| 编号 | 输入或故障 | 合入判据 |
| --- | --- | --- |
| A01 | 默认 `score > 0` 和变体 `score >= 2`，各自重演七种候选 | 原样、只放宽目标、正确加分但移动、放宽并移动、破坏非目标断言均失败。正确加分和 HUD 错误两项状态通过，后者画面验收失败 |
| A02 | 原版全部满足、候选目标假、回归假变真 | 均不通过。回归真到真且保护范围完整才通过 |
| A03 | 缺数组、空数组、101 项、非法路径、重复步号含 last、越界、非标量 | 所有入口在候选启动前报参数位置，套件静态错误不产生反馈 |
| A04 | 路径缺失、实际 null、数字与字符串、纯输入帧、含转义的字段 | 缺失为证据不足，null 与缺失分开，类型不同不通过，步号和路径解析一致 |
| A05 | 漏初态、重复原帧、缺帧、错停驻、V2 合成末帧、重复读取报告 | 证据不全不能通过，末帧只比较一次。保护前缀被改即失败 |
| A06 | 异步期间改数组、保存时改工程或反馈、历史无检查、超大观测、发布前替换源档 | 原计划不被篡改，当前采纳资格失效，套件不推进，历史仍可追溯 |
| B01 | 中文、斜杠、波浪号、81 字符 ID，33 项含重复键，空动作含指针开关 | 路径转义正确，数量先报，合法纯指针项目能启动 |
| B02 | `test:null`、非法 kind、未知或重复键、错误种子 | 初始化、根挂载与 Driver 创建均为 0。预览和 CLI 各能读到一次首因。修正后同一环境只初始化一次 |
| B03 | 运行时无种子随机、异步规则、断言返回非布尔值 | 仍在相应调用处失败，保留规则名和清理行为，无额外启动副作用 |
| C01 | 63 随机加 1 到期计时器、64 随机、64 随机加 1 计时器 | 前两项成功，最后一项报告 65/64 与分类，Store 未提交，区分归档步与物理步 |
| C02 | V1 中文及 emoji 填充到 32,768 和 32,769 字节，分别走纯输入与物理步 | 等于上限成功，多一字节时前者分数为 0、后者为 1，重开录制没有双重加分 |
| C03 | V2 密集历史恰好 1 MiB、历史无法组装、8,193 次提交、Live 大字段 | 边界成功，历史不全时不虚报字节，Live 行为不变 |
| C04 | 手动拒绝先到、结束先被处理、迟到旧请求、普通拒绝、畸形明细 | 同一录制只终止一次，明细留存，不串录制，普通拒绝不误终止 |
| C05 | 注入落盘未确认、冲突、发布与收尾同时失败 | 保留各阶段原因。冲突时对方头部为 4，本次确认仍可为 0。发布失败可为已写 2、已发布 1 |

**必须同步的样例。** [双跳脚本](../../apps/playground/scripts/browser-playtest-test.mjs#L301)以第二次按下的实际步号检查 `/store/jumps = 2`，保护至前一步，更新工作台、CLI 和工具调用。[在线场景](../../apps/playground/scripts/browser-playtest-online-test.mjs#L244)检查 `/store/count = 3`。[播放器复验](../../apps/playground/scripts/browser-playtest-player-test.mjs#L308)使用已固定的计划。更新 [套件样例](../../packages/engine/test/playtest-record-output.test.mjs#L120)、[大字段归档](../../packages/engine/test/playtest-archive-storage.test.mjs#L1658) 和 [操作手册](../playtest.zh-CN.md#L551)。大字段用例保留原有超大值并用小字段判断修复，避免把测试改成只测参数超限。

### 5.2 已验证范围与复验方法

复核使用真实 SDK、控制器、模板和模拟 Godot 节点。主会话对两个原版各重演七种候选，用现有前缀、非目标比较与独立字段判断组合验证 A01。14 组状态结果符合预期。HUD 反例读取模拟节点文字。子会话另用启动入口、内存归档、Worker 与 Session 消息、写入故障注入核对 B、C。明细透传实验使用注入字段。以上验证了取舍和失败边界，尚未实现 V18。

以下 Node 测试在基线已构建工作区通过 **323 项，失败 0，跳过 0**。独立反例不计入该数字。实施时用仓库根目录、Bash、Node 24 和匹配的 Godot 声明，按[构建说明](../../CONTRIBUTING.md)先运行 `pnpm run build`。先确认新增反例能在旧代码上暴露问题，再在新实现上运行同组测试。

```bash
set -euo pipefail
node --test --test-concurrency=1 \
  packages/engine/test/{playtest,playtest-recording,playtest-capture-ack,playtest-contract-v2,runtime-host,worker-script-diagnostics,worker-playtest,playtest-record-output,playtest-capture-step,playtest-archive-storage,playtest-dense-history}.test.mjs \
  scripts/jsb.react/tests/game-start.test.cjs \
  apps/playground/scripts/{playtest-jsx,playtest-template-projection,playtest-candidate,project-react-template,worker-sdk-proof}.test.mjs
```

**实施后再做实机验收。** 按 [Godot 4.8 指南](../godot-4.8.zh-CN.md)准备匹配构建和 Chromium。将 A、B、C 的浏览器反例加入对应脚本，使用新的输出目录，并复核真实 CLI 输出。将已更新的双跳套件清单路径设为 `SUITE`，确保首轮使用播放器可导入的候选工程文件。额外跑一次原生启动错误与修正重启，确认共享启动校验无副作用。本轮未执行这些实机验收。

```bash
set -euo pipefail
: "${SITE:?请指定 Full/debug Direct 站点绝对路径}"
: "${OUT:?请指定新的验收输出目录}"
: "${SUITE:?请指定双跳套件清单}"
node scripts/playtest-archive.mjs suite "$SUITE" --site "$SITE" --out "$OUT/suite"
for scenario in jsx candidate online; do
  script="browser-playtest-${scenario}-test.mjs"
  if [[ "$scenario" == candidate ]]; then script=browser-playtest-test.mjs; fi
  node "apps/playground/scripts/$script" --site "$SITE" --out "$OUT/$scenario"
done
node apps/playground/scripts/browser-playtest-player-test.mjs \
  --site "$SITE" --out "$OUT/player" --archive "$OUT/candidate/original.godotrecord" \
  --suite-result "$OUT/suite/result.json"
```

### 5.3 放行、回退与交接

- **功能合入**　各项对应的负例、正例与真实入口全部通过。共同核对成功路径的输入、Store、native、effects、断言及物理步序列未变。诊断不得改变原档内容或旧回执计数。
- **失败处置**　按 A、B、C 分批回退对应改动及调用方，保留最后可复现的构建和原档。不得为让旧命令通过而自动把修复降级为回归。若验证结果或归档身份无法确认，撤销当次采纳资格，重新核验。
- **交给下一会话**　记录工程入口、原档与候选构建、输入、目标步、检查数组与计划摘要，分别写明状态结果、画面截图和人工结论。遇到超限时补充尝试步、Store 是否提交、确认与发布位置、恢复后分数。明确尚未验证的入口，以及创作者是否已决定采纳。
