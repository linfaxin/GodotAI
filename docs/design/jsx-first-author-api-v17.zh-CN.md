# GodotAI 作者 API V17 方案 · 候选验证与故障诊断

**状态**　待评审，尚未实施。基线为 [GodotAI 43fdb680](https://github.com/linfaxin/GodotAI/tree/43fdb680ba492b14c20a79856566e6fddc361d88) 的 V16。适用对象为维护游戏的 Agent、引擎与工具开发者、验收人员。下文标为“拟议”的参数、字段、行为和用例属于实施目标。

**建议决策**　保持 `@godot-js/react/game` 的四个公开值、回调与物理时序不变。本轮只改候选验收、配置错误和运行预算的反馈。优先让接手工程的 Agent 能判断修改是否满足原需求、失败应改哪里、上一步能否安全重试。

| 工作 | 交付结果 | 完成判据 |
| --- | --- | --- |
| A　候选验证 | 同一段录制使用预先固定的外部条件检查原版和候选 | 只放宽断言无法通过修复验证，报告区分游戏自报、字段检查和画面 |
| B　配置诊断 | 错误带稳定代码、配置路径和修复提示 | 中文动作名能定位到具体属性，缺少随机种子能定位到调用阶段 |
| C　预算诊断 | 可区分本步取消、状态已生效、归档未确认 | 64 次随机调用遇到一个到期计时器时能解释失败，超大帧不会引导重复加分 |

**需要评审确认的产品变化**　建议 `repair` 必须有独立目标，缺少时返回证据不足并禁止通过该验证结果采纳。`regression` 仍可只比较游戏断言，界面明确标注覆盖范围。两种模式都不自动认定画面正确，也不自动发布。该变化会影响现有双跳示例、命令行套件和工作台，须一并更新。它是本方案的设计选择，V16 仍允许只凭游戏断言完成修复比较。

## 1. 从一次实际修改开始

创作者要求“初始分数为 0，按一次空格加两分，角色保持不动，左上角显示 Score 2”。接手者先读 [JSX 模板](../../apps/playground/playtest-template-jsx/README.md) 和 [App.tsx](../../apps/playground/playtest-template-jsx/App.tsx)，将原版目标设为 `s.score >= 2`，保持原版每次加一分。录制一次空格，使第 1 步结算为 `score=1, x=100`。目标变化应发生在这次输入之后，因此只保护第 0 步。

在基线 SDK、真实控制器和模拟 Godot 节点上，使用这份录制重放五个候选。下表的固定检查列来自单独读取候选帧，最后一列是拟议验收结果。HUD 列读取测试节点文字，未做浏览器像素验证。

| 候选改动 | V16 repair | 末步分数 / x | HUD | 固定检查分数等于 2 | V17 判定 |
| --- | --- | --- | --- | --- | --- |
| 原样运行 | 未通过 | 1 / 100 | Score 1 | 失败 | 未修复 |
| 仅改为 `score >= 1` | 通过 | 1 / 100 | Score 1 | 失败 | 独立目标失败 |
| 每次加两分 | 通过 | 2 / 100 | Score 2 | 通过 | 状态通过，画面待核对 |
| 放宽断言并将角色右移 10 | 通过 | 1 / 110 | Score 1 | 失败 | 目标和位置均失败 |
| 加两分，标签仍显示一分 | 通过 | 2 / 100 | Score 1 | 通过 | 状态通过，画面核对时应失败 |

当前[比较器](../../packages/engine/src/playtest/session.ts#L98-L177)检查目标布尔值变化、非目标断言及受保护前缀。[兼容性检查](../../packages/engine/src/playtest/game.ts#L484-L490)比较断言名称和种类，不能判断实现语义。第四个候选说明“只要 Store 发生变化就算修好”仍会误判。第五个候选说明同一份状态可以呈现错误画面。

允许合理地修改测试。已有[交接试点](../engine-next-stage.zh-CN.md)出现过接地时刻的预期写错。改验收标准时应产生新计划，保留旧计划和变更理由，分别展示两次判断。

## 2. 范围和约束

- 以[产品定位](../product-strategy.zh-CN.md)和[引擎职责](../engine-goals.zh-CN.md)为准。引擎报告观测事实、证据来源和缺口。创作者决定验收标准、是否采纳及发布。参考 [1game 的独立玩法测试](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/test/README.md)，复用 GodotAI 现有检查格式。
- 保留单一 Driver、每局一个 Store、同步规则、物理求解后写回、失败步的发布边界。诊断不得成为玩法事件，不计入帧效果数，不改变原始输入、随机序列、帧内容或重演比较字段。
- 保留归档数据库结构与现有帧协议。更新当前工具之间的验证计划和诊断消息，调用方、类型、测试、文档一起改。遵循仓库约定，不加旧字段别名或协议迁移。旧计划不能凭缺失字段获准按新标准采纳。
- 暂缓 Group、Sprite、输入便捷方法、通用多实体物理绑定、条件类型重构、独立随机流及扩大预算。新增需求先用项目级代码验证，记录多个游戏中反复出现的失败，再决定公共接口。
- 本轮不增加任意表达式求值、脚本化验收插件或截图自动评分。不尝试凭项目自报值证明项目诚实。字段检查独立于候选代码，但 `store` 和 `native` 的内容仍由游戏或场景适配代码提供。

## 3. A · 用固定条件验证候选

### 3.1 作者操作和输入格式（拟议）

沿用 [项目测试清单](../../examples/store-jump/tests/jump.json)的 `at / field / equals`。增加一份纯 JSON 条件文件，保存在候选游戏目录之外，例如 `tests/score.criteria.json`。可以从原用例复制检查项，不执行候选中的 JS，验证期间不重新加载候选工程的测试文件。

```json
{
  "version": 1,
  "goal": { "at": "last", "field": "/store/score", "equals": 2 },
  "keep": [
    { "at": 0, "field": "/store/score", "equals": 0 },
    { "at": "last", "field": "/store/x", "equals": 100 }
  ]
}
```

| 字段 | 约束和含义 |
| --- | --- |
| `goal` | 一项独立行为目标。修复时原版有值且不满足，候选必须满足。允许使用中间帧，例如第二次起跳那一步。游戏目标断言仍在末步判断 |
| `keep` | 需要保留的已有行为，数组可为空。原版与候选都应满足。只检查列出的帧，不能据末步位置相同宣称全程没动 |
| `at` | 非负安全整数或 `"last"`。按归档步号计，含纯输入帧。0 读取初态，last 解析为计划末步，不随候选提前退出缩短。修复目标步必须大于 `preserveThrough` |
| `field` | 从完整帧读取的 JSON Pointer，仅允许 `/store/…` 或 `/native/…`，至少指定一个字段。禁止读取 `/assertions` 当作外部目标。沿用 [selectStoreValue](../../packages/engine/src/playtest/store.ts#L14-L26) 的转义、数组下标和自有属性规则 |
| `equals` | 首版限有限数字、布尔值、字符串或 null，按 JSON 值精确比较，禁止类型转换。路径不存在与值为 null 有区别。浮点容差、范围和跨帧关系留给现有项目专项测试 |

**拟议上限**　每份文件含 1 个 goal 和最多 15 个 keep，单路径最多 512 个 UTF-16 代码单元，文件及规范化结果各不超过 8 KiB UTF-8。只接受已知字段，拒绝重复的“解析后步号＋路径”、越界步号和非法转义。限制仅作用于候选条件，原有 `test` 清单的类型和数量限制不变。解析错误返回条件文件内的 JSON Pointer，例如 `/keep/0/field`，不启动候选。

**CLI 拟议调用**　下列命令须在实施后使用。工作目录包含原归档、候选工程和条件文件，`SITE` 指向配套 Full/debug Direct 站点。

```bash
node scripts/playtest-archive.mjs verify original.godotrecord \
  --candidate candidate --entry src/start.ts --site "$SITE" \
  --assertion scored --candidate-mode repair --preserve-through 0 \
  --criteria tests/score.criteria.json
```

- `verify --candidate` 新增 `--criteria FILE`，仅与候选一起使用。`suite` 每轮增加 `criteria` 相对文件路径，按清单目录解析。套件默认修复模式也要提供条件。文件不存在、路径错误和格式错误按 CLI 参数错误处理。
- 工作台在候选区域导入同一 JSON，显示目标、保持项、原版值和作用步号。编辑、替换或清空条件立即作废已有采纳资格。无独立目标时给出修复模式的补齐指引。
- `verify_playtest_candidate` 新增 `criteria` 对象，传内容而非本地文件路径。浏览器、CLI 和套件共用同一规范化与比较函数。API 调用成功仅表示已返回报告，Agent 读取 `outcome / passed` 及覆盖范围。

### 3.2 固定验证计划

1. **修改前确定预期。** 在可信的原版副本或平台中保存条件、创作者需求和原输入，记录条件摘要。把已确认的副本交给验证工具。文件与游戏代码分开存放本身不能防止同时被改，接入平台需要用批准的快照或摘要复核。工具只证明本次运行用了哪些条件。
2. **开始时冻结。** 解析后将 last 转为确定步号，按输入次序保留 keep，深拷贝并冻结。用现有 `playtestJSON` 与 `playtestDigest` 计算 `criteriaSha256`。将完整的规范化条件和摘要写入 [candidatePlan](../../apps/playground/src/playtest-candidate.ts#L87)，无条件的回归明确写 null。更新计划为 `godotai.playtest.candidate-plan/2`，使用现有计算方式覆盖整个计划。不要把路径、时间戳或候选提供的摘要当作条件内容。
3. **绑定来源。** 继续绑定录制身份、版本、源时间线及其摘要、反馈、目标帧、模式、保护范围。候选实际构建和 runId 随结果保存。原版完整重演成功后才运行候选，保持当前契约兼容和原版前缀要求。新增动作或更换输入时序导致不兼容时，用既有 `test` 用例重新录制两个构建，分别报告，不能声称原档候选重演通过。
4. **重验和采纳。** 保存及采纳前重算条件和计划摘要，核对当前选择、源版本、反馈、候选构建与运行身份。变化、取消、过期或保存失败均撤销采纳资格。工作台保存 `candidate-result`，候选副本沿用 `saved-candidate` 或 `accepted-version`，重开时验证摘要及报告一致性。套件仅在最终比较通过并确认完整写入后推进基线。普通 CLI 验证只输出报告，不代表已采纳。

### 3.3 比较算法和结果

在 [PlaytestCandidateComparison](../../packages/engine/src/playtest/session.ts) 中按步号预先索引检查项。`compareInitial` 比较第 0 步，`expect` 继续接收原版窗口，`receive` 在释放原帧前比较对应候选帧。末帧通过现有 session 事件路径处理一次。检查索引只保存命中结果、首个差异和计数，禁止为了检查保留整局帧。报告函数可重复调用，不能重复计数。

按下列顺序判定。已有比较器失败原因和首处差异应保留，即使多项同时失败。

| 条件 | 判定及影响 |
| --- | --- |
| 文件格式、步号、模式非法 | 调用前拒绝，`invalid_input` 或 `CLI_BAD_ARGS`。不生成可采纳结果 |
| repair 未提供条件、原版未完整验证、帧缺失或重复、未停在目标步、任一指定路径不存在 | `insufficient-evidence`，报告缺口和发生在哪一方。缺字段不能当作原版目标失败 |
| 原版已满足修复目标、原版未满足保持项、候选未满足目标或保持项 | `mismatch`，分别说明需求未复现、基线预期不成立、修复失败或回归 |
| 现有目标、非目标断言或受保护前缀不满足 | 保留原有 `mismatch`。修复仍要求游戏目标从 false 变为 true，不能仅凭外部字段通过 |
| 完整且全部要求满足 | `verified`。repair 标为“修复的状态检查通过”。regression 有条件时两版均须满足 goal 和 keep，无条件时仅标为“游戏断言回归通过” |

`passed` 只在 `verified` 为真。`regression` 无外部条件时维持原有比较规则和人工采纳入口，不能将其标记为已完成独立修复验收。现有非目标断言比较检查两版是否相同，不能据此推断每个 invariant 都为真。重要不变量须用独立保持项或专项测试覆盖。

**拟议报告节选**　下例为仅放宽断言的候选，省略现有构建、计划和原帧信息。

```json
{
  "outcome": "mismatch",
  "passed": false,
  "mode": "repair",
  "failure": "independent-goal-not-met",
  "assertionValues": { "step": 1, "original": false, "candidate": true },
  "checks": {
    "status": "failed",
    "evaluated": 3,
    "failed": 1,
    "firstFailure": {
      "side": "candidate", "rule": "/goal", "step": 1,
      "field": "/store/score", "expected": 2, "actual": 1
    }
  },
  "visual": { "status": "not-checked" }
}
```

`checks.status` 取 `passed / failed / unavailable / not-requested`。按步号、goal 优先、keep 输入顺序选择首处失败，先原版后候选。`evaluated` 按已取得双方值的检查项计数，`failed` 按不满足的完整检查项计数。缺失项另报侧别和路径，缺失优先决定证据不足。大值只保留路径、值类型及 `valuesOmitted`。写入前用 `playtestObservationJSON` 核对整份观察记录，不能静默截掉条件或伪造保存成功。

**保存与退出语义**　完成比较且已请求保存时，保存失败不得改变已观测的字段值，另标 `evidenceSaved=false`，禁用采纳。仅请求验证时按比较结果决定 CLI 退出码，若请求同时交付候选归档，还须归档成功才返回 0。命令行套件失败保留旧基线和本轮失败报告。工作台在保存期间保持不可采纳，保存后再次核对当前运行与计划身份。所有入口均不得用项目报告或日志中的 `passed` 代替宿主判断。

### 3.4 玩家画面和交接

本轮自动比较器固定返回 `visual.status = "not-checked"`。浏览器用相同构建、输入和目标步取得画面，记录构建标识、运行标识、步号及可用的渲染序号。若只能在另一局复现，标为独立运行。截图只证明已取样。核对者另记“符合 / 不符合 / 未核对”和依据。游戏返回的 `native`、节点文字或带截图的报告均不能自动提升为画面已通过。

对计分需求，交接记录分别列出“原版 1 分、候选 2 分、x 为 100”“左上角实际显示内容”“是否还需创作者试玩”。HUD 仍为 Score 1 时，状态检查可以通过，整项需求标记未完成。若改动仅涉及美术或手感，不要编造 Store 目标，直接走原版重演、候选试玩和画面对照流程。

## 4. B · 配置诊断

### 4.1 在最早能确定错误的位置报告

[作者入口](../../scripts/jsb.react/src/game.ts#L203-L246)在启动时得到完整配置，能检查字段、动作和绑定。[引擎合同校验](../../packages/engine/src/playtest/game.ts#L426-L455)同时用于读取不可信归档，仍需独立校验。配置缺失与错误使用要区分，未用随机数的游戏允许省略 seed。

| 发生阶段 | 检查内容 | 拟议错误码与示例路径 |
| --- | --- | --- |
| 启动前 | stateVersion、动作名、断言名沿用 `^[A-Za-z0-9_.-]{1,80}$` | `invalid_identifier`，`/actions/加分` |
| 启动前 | 动作最多 32 项，无指针时至少 1 项。断言 1 至 32 项 | `invalid_count`，`/assertions` |
| 启动前 | 按键组非空，键受当前入口支持，同一键只绑定一次 | `invalid_binding` 或 `duplicate_binding`，`/actions/fire/0`，重复时附原路径 |
| 启动前 | seed 为 1 至 4294967295 的整数，storage 满足既有数据和容量约束 | `invalid_seed` 或 `invalid_storage`，`/seed` 或 `/storage` |
| 启动前 | bindStore 来源、回调组合、pointers 需要 tick、断言 kind 与 test、检查点装配 | `invalid_configuration`，例如 `/assertions/scored/test` |
| 规则执行中 | 首次调用 random、存档或指针方法时缺少对应能力 | `missing_option`，`/seed`、`/storage`、`/pointers`，附调用名和实际回调 |
| 规则执行中 | 计时器名称、到期步、随机标签、存档键、同步返回值错误 | `invalid_rule_argument` 或 `invalid_rule_result`，附调用名，不能误报为配置缺失 |

路径基于作者配置对象，按 JSON Pointer 转义 `~` 和 `/`。例如动作名 `a/b` 报 `/actions/a~1b`。仅在收到真实源映射时附文件、行、列。无源映射时提供路径和规则名，避免推测源码位置。中文 HUD 文案仍可使用，标识符约束只针对已有受限字段。

**拟议配置错误示例**

```json
{
  "code": "invalid_identifier",
  "phase": "startup",
  "path": "/actions/加分",
  "message": "动作名不符合标识符规则",
  "hint": "请用 add 作为动作名，显示文案仍可使用“加分”。同步修改动作引用。",
  "expected": "^[A-Za-z0-9_.-]{1,80}$"
}
```

### 4.2 实施细节

1. 在引擎内提取现有标识符、种子和上限校验的单一实现。布尔校验与详细错误使用同一规则。作者层只增加作者对象才具备的信息，例如按键数组下标和重复绑定来源。保留底层对传输、归档、外部调用的防御性校验。
2. 先验证必填项和类型，再按声明顺序验证各项，最后验证跨字段约束。先检查合法性再访问 `Object.entries` 等方法。第一处确定错误即停止。纯配置检查应先于创建根、挂载 Driver 和执行可能有副作用的初始化器。不得为了检查而提前跑 tick 或两次执行初始化器。
3. 规则执行阶段复用原有能力检查和异常边界，保留同步限制、已结束回调保护和异常清理顺序。底层已有具体错误码时向上传递，避免通用错误覆盖根因。无 seed 时提示固定种子要求，不自动设置种子。
4. 保留 `renderGame` 两个重载和现有类型负例。启动校验是运行时保证，`godotjs check` 通过不等于运行时配置已验证。不为所有能力组合新增重载，不在源码里搜索方法名猜测配置。
5. 私有校验帮助函数若跨 ESM 与 CJS 边界，要同步更新 [游戏运行时打包清单](../../scripts/jsb.react/scripts/build-game-runtime.mjs)和 SDK 内部声明。不要把控制器或校验函数重新导出到 `@godot-js/react/game`。

## 5. C · 解释容量失败和提交状态

### 5.1 保留现有预算，区分触发点

[受控 Store](../../packages/engine/src/playtest/game.ts#L1091-L1115)将到期计时器、原生通知、外部事件和随机取值合并到本步事件列表。`prepare` 在列表超过 64 条时拒绝提交。[发布路径](../../packages/engine/src/playtest/game.ts#L3034-L3061)还要校验帧结构、历史和字节数。这两处失败对应不同的恢复动作。

| 基线实验 | 观察到的现象 | 拟议处理 |
| --- | --- | --- |
| 同一步 63 次随机调用＋1 次到期计时器 | 共 64 项，成功 | 正常提交，无额外提示 |
| 同一步 64 次随机调用，无其他效果 | 成功 | 同上 |
| 第 1 步安排第 2 步到期，每步 64 次随机调用 | 第 2 步失败，x 停在 105，只收到 `controlled-step-invalid` | 报 65/64、来源 64+1、本步 Store 未提交 |
| 普通 V1 录制的物理步将分数加一并写入 33,000 个 ASCII 字符 | HUD 变为 Score 1，录制以 `frame-capacity` 结束 | 报完整帧实际字节数、本步已生效、归档缺少该步 |
| 纯输入帧在提交前超过预算 | [输入帧路径](../../packages/engine/src/playtest/game.ts#L2871-L2906)在 `finishStep` 之前检查 | 报本次 Store 未提交。与上一行区分，补回归用例 |

当前默认 JSX 帧限 32 KiB。其他合同继续调用 `playtestFrameBudget(contract)`，不得统一写死 32768。此前将 1game Breakout 初态与 Battle City 自动模拟 3,600 步中的最大状态分别放入 JSX 测试帧，结果为 4,475 和 16,411 字节。两组数据只用于评估状态样本，未覆盖完整移植、原生观测、历史和检查点。现有证据支持先改善诊断，暂不调整上限。

### 5.2 一份报告同时说明“游戏走到哪里”和“归档写到哪里”

**拟议合并回执示例**　假定第 1 步已收到持久写入确认，第 2 步超出效果数量。运行时先产生故障明细，宿主收到写入回执后再补充归档事实。

```json
{
  "reason": "controlled-step-invalid",
  "diagnostic": {
    "code": "effect_budget_exceeded",
    "phase": "prepare",
    "step": 2,
    "simulationStep": 2,
    "frameKind": "tick",
    "limit": 64,
    "actual": 65,
    "unit": "events",
    "counts": { "random": 64, "timer": 1, "native": 0, "external": 0 },
    "storeCommit": "aborted",
    "lastSettledStep": 1,
    "message": "第 2 步有 65 个效果，超过 64 个的上限。",
    "hint": "检查本步随机调用和到期计时器，调整后从已确认位置重演。"
  },
  "recording": {
    "committedThrough": 1,
    "publishedThrough": 1,
    "firstMissing": 2
  }
}
```

- `step` 是尝试中的归档步，`simulationStep` 是物理步。两者可因纯输入帧而不同。预先从 pending 获取，避免 abort 后按当前步倒推。没有可靠值时省略并说明未知。
- `storeCommit` 取 `aborted / committed / unknown`，只描述本步 Store。`lastSettledStep` 来自实际结算点。失败前 Godot 物体可能已经移动，Store 取消不能证明原生世界已回退。
- `committedThrough`、`publishedThrough`、`firstMissing` 复用 [PlaytestRecordingResult](../../packages/engine/src/playtest/recording.ts#L7-L23)，由录制端填写。示例省略其余原有字段。引擎 `capture-ended.through` 只说明可发送前缀。未获确认时保留未知，不把内存步号或其他写入者的归档头当作本次持久化成功。
- `reason` 保留当前控制流原因。`diagnostic.code` 给出已证实的原因。原始失败、最终保存失败和写入确认丢失可同时发生，分别保留，后一个不能覆盖前一个。

| 可确认的故障 | 拟议明细字段 | 恢复动作 |
| --- | --- | --- |
| `effect_budget_exceeded` | limit、actual、counts，四类之和必须等于 actual | 缩减本步操作，或在不改变玩法意图的前提下分步。重新启动并重演确认过的输入 |
| `frame_budget_exceeded` | unit=bytes、limit、actual、frameKind、storeCommit | 检查状态与原生观测是否重复存储。已提交时禁止再次发送同一加分、购买或存档操作 |
| `invalid_frame` 或 `frame_encoding_failed` | 失败阶段、可定位的字段及脱敏摘要 | 修正字段类型、非有限数值、深度等错误。无法编码时不填伪造字节数 |
| 传输拒绝、写入未确认或收尾失败 | 原有 reason、已确认前缀、写入回执状态 | 优先按原操作身份查询确认结果。无法确认则停止自动重试，保留原归档与运行标识 |

**实现规则**

1. 在 `ControlledPlaytestStore.prepare` 的失败分支统计已生成的效果。保持现有定时器、重演注入及原生事件顺序。待处理队列、活动计时器和本步效果是不同上限，队列入队失败不能包装为本步 65 项。
2. 纯输入帧、物理帧、候选重演分别在现有检查位置采集失败事实。保留 `failStep`、`interruptCapture` 和 `fail` 的状态机职责。仅在有确定证据时报告字节超限。按 `playtestBytes(playtestJSON(frame))` 计算最终待发送帧，保留现有可选历史处理，不能用字符串长度或 Store 大小代替。密集历史缺失仍报告原来的历史原因。
3. 失败发生时先捕获明细，再按原顺序取消或结束。不得把超过预算的帧重新塞入错误事件，也不得为了返回诊断再试一次提交。Live、手动录制、分支和重演分别保留现有终止行为，不能一概恢复运行或强制暂停。
4. 正常帧复用已有判断和序列化结果，不额外遍历 Store、统计分项或分配诊断对象。仅在失败时生成有界的明细。随机调用名是记录标签，同一局共用随机序列，不推荐通过改标签隔离随机流。

## 6. B、C 共用的诊断传递

[React 宿主接口](../../scripts/jsb.react/src/engine.ts#L49)、[运行时过滤器](../../packages/engine/src/runtime-host.ts#L136-L146)和 [Worker 脚本诊断](../../packages/engine/src/browser/dedicated/worker-script-diagnostics.ts)各有字段限制。只给 Error 追加属性，结构化字段可能在传输时丢失。

| 位置 | 改动与约束 |
| --- | --- |
| 引擎和 React SDK | 增加内部可序列化诊断类型。启动失败发送带明细的现有诊断并抛出可读 Error，规则失败交给现有异常边界。无宿主时保留简短消息、代码和路径 |
| Runtime Host 与 Worker | 给现有诊断增加可选 `diagnostic`。同步更新类型、白名单复制、Worker 消息校验、缓存和查询返回。校验失败时丢弃非法明细，保留原错误与终止动作 |
| PlaytestController 与 Session | 终止及拒绝事件携带可选故障明细，沿用当前 `reason`。控制器负责报告预算根因，宿主按运行身份与操作关联录制端回执，避免同一故障重复弹窗 |
| CLI、工具 API、工作台 | 在现有结果中展示代码、位置、可修复信息、提交状态和录制前缀。CLI 标准输出维持机器可读 JSON。UI 首行先说明操作结果，再提供展开明细 |
| 原生与非受控路径 | 支持结构化通道的路径传递相同字段。仅提供日志的路径输出同一代码和简短文本，报告中标明通道限制。无录制时不生成归档字段 |

运行身份、写入结果、序号由宿主附加。项目传来的诊断只作定位线索，不能改变采纳、回滚或重试决策。结构化部分建议每条最多 2 KiB UTF-8，正常消息仍服从现有更小的通道上限。先省略大值和可选提示，再保留错误码、阶段、完整可用路径及提交状态。无法完整容纳的路径只提供标记过的显示摘要，禁止作为可执行指针。不得输出原始存档、完整 Store、纹理数据、用户输入全文或未经筛选的异常对象。

**工作台提示示例**

> 第 2 步未提交。64 次随机取值和 1 个到期计时器合计 65 项，上限 64。归档已确认至第 1 步。

> 第 1 步已加分，但该帧超出录制容量。归档只保留初态。请勿再次加分，修正后从初态重新录制。

第二条只适用于宿主确认第 1 步确实生效且初态已经保存的示例。通用实现使用“本步状态已提交”，不得根据错误代码猜测业务行为。

## 7. 开发任务与合入顺序

建议分四个可单独评审的变更。先建立能暴露错误的对照用例，再接入工具。第 1 批先提供独立比较逻辑和测试，第 2 批同步切换工具入口。第 3 批的诊断通道可独立交付，第 4 批依赖该通道。

| 批次 | 修改位置 | 交付和退出条件 |
| --- | --- | --- |
| 1　比较器与条件 | [session.ts](../../packages/engine/src/playtest/session.ts)、[store.ts](../../packages/engine/src/playtest/store.ts)、[项目测试执行器](../../scripts/playtest-project-tests.mjs) | 抽取纯数据检查逻辑，新增候选条件规范化与按步比较。保留项目测试原有对象和数组相等语义。跑通 A01–A06 |
| 2　候选验证接入 | [候选计划](../../apps/playground/src/playtest-candidate.ts)、[面板](../../apps/playground/src/workbench/playtest-panel.ts)、[Agent 工具](../../apps/playground/src/playground-api.ts)、[浏览器 CLI](../../apps/playground/src/playtest-cli.ts)、[命令入口](../../scripts/playtest-archive.mjs)、[重演执行器](../../scripts/playtest-run.mjs)、[套件](../../scripts/playtest-suite.mjs) | 浏览器与命令行传递同一份条件。最终结果控制保存和采纳。同步切换所有 repair 调用点，完成 A07–A10 和真实浏览器对照 |
| 3　配置与诊断通道 | [作者 API](../../scripts/jsb.react/src/game.ts)、[React 宿主](../../scripts/jsb.react/src/engine.ts)、[引擎运行时](../../packages/engine/src/runtime-host.ts)、[Worker](../../packages/engine/src/browser/dedicated/worker-runtime.ts)、[Worker 诊断](../../packages/engine/src/browser/dedicated/worker-script-diagnostics.ts) | 诊断在真实宿主中保留路径和错误码，清理后能重启。完成 B01–B06 |
| 4　预算与恢复 | [控制器](../../packages/engine/src/playtest/game.ts)、[录制器](../../packages/engine/src/playtest/recording.ts)、Session、CLI 和工作台 | 复用第 3 批通道，区分运行、写入和提交事实。完成 C01–C08，复跑三组交叉回归 |

**调用点核对**

- `scripts/playtest-run.mjs` 已创建完整计划，但候选执行另传 assertion、preserveThrough 和 mode。必须将冻结条件传入真正创建比较器的 `apps/playground/src/playtest-cli.ts`。面板也会直接创建比较器，应从冻结计划取值。所有调用共用同一个最终判定，禁止候选归档先发布、外部检查后补做。
- `scripts/playtest-suite.mjs` 的默认模式为 repair。更新示例清单、每轮输入、失败时保留上轮基线和反馈变化测试。检查双跳、播放器、在线、剪辑、调试 API、画面证据脚本里的修复调用。双跳可在第二次跳跃实际触发步检查 `/store/jumps` 等于 2，并把保护范围设到前一步，使用实测步号。
- 核对 [归档写入](../../packages/engine/src/playtest/archive-worker.ts)和重开校验。当前 `playtestObservationJSON` 限制每笔观察为 64 KiB。条件、摘要、回执和已有差异合并计算。优先省略大值，计划本身仍超限时报告未保存，禁止采纳。
- 同步更新 [试玩指南](../playtest.zh-CN.md)、[React SDK 指南](../../scripts/jsb.react/README.md)、[工具包](../../scripts/playtest-kit/README.md)、[交接说明](../../scripts/agent-kit/starter/AGENTS.md)。提供一份两分计分条件文件、一个失败回执和一条恢复示例。作者应能仅凭导出工程和配套工具完成复验。

## 8. 验收矩阵

### A　候选与证据

| 编号 | 输入或故障注入 | 必须观察到的结果 |
| --- | --- | --- |
| A01 | 第 1 节五个候选与同一条原录制 | 只有正确加分和 HUD 错误两版能通过状态目标。后者的画面对照失败 |
| A02 | 正确加两分，同时角色右移 10 | 独立目标通过，`/keep/1` 失败，原值 100、候选 110，禁止采纳 |
| A03 | repair 缺条件、回归缺条件、条件 JSON 错误 | 分别得到证据不足、限定范围的回归报告、带参数路径的输入错误 |
| A04 | 转义路径、数组下标、null、布尔值、数值字符串、缺字段 | 精确比较，无宽松转换。缺字段报告侧别，不当作 null |
| A05 | 纯输入帧、0 步、末步、跨读取窗口；缺帧、重复帧或提前停止 | 完整路径每项仅计算一次。缺口和提前停止不能改变 last 或获得通过 |
| A06 | 目标在保护区、原版已达标、非目标断言短暂变化、保护区状态变化 | 分别拒绝非法计划，或沿用已有失败原因。末步恢复正常也不能掩盖中间变化 |
| A07 | 验证期间切换条件、反馈、帧、时间线、构建或取消 | 旧报告不能采纳。重做产生新计划，旧证据仍指向原运行 |
| A08 | 证据保存失败、回执超限、篡改计划摘要再导入 | 不显示可采纳，CLI 不发布失败候选，套件保留上一版 |
| A09 | 真实双跳工程从原档验证，再保存、重开、回退 | CLI 和工作台对相同条件得出相同判定、首差异与目标值，重开能核对条件及来源 |
| A10 | 仅修改颜色或手感，未定义字段目标 | 显示状态验证的覆盖边界，允许独立试玩和人工评审，不宣称修复通过 |

### B　配置和传递

| 编号 | 输入或故障注入 | 必须观察到的结果 |
| --- | --- | --- |
| B01 | 中文动作、中文断言、含斜线或波浪号的非法 ID、81 字符 ID | 路径和受限字符规则正确。相同中文显示文本仍可用 |
| B02 | 0 或 33 项动作、0 或 33 项断言、空绑定、重复按键、未知键 | 定位出错项，纯指针游戏允许空动作。重复绑定指出冲突双方 |
| B03 | 省略 seed、storage、pointers，分别调用和不调用对应能力 | 合法省略成功。调用时准确提示缺失项，失败步无部分分数发布 |
| B04 | 错误的断言返回值、异步规则、保存后跨回调调用方法 | 保留现有同步与生命周期保护，不混淆为预算错误 |
| B05 | 非法配置启动后改正并重启 | 无残留 Driver、根节点或旧运行诊断，启动后只有一个物理驱动 |
| B06 | Worker 和命令行传递超长明细、无效字段、源码位置缺失 | 主错误与可用代码保留，丢弃非法数据，无未脱敏内容和伪造行号 |

### C　预算与恢复

| 编号 | 输入或故障注入 | 必须观察到的结果 |
| --- | --- | --- |
| C01 | 效果总量 63、64、65，另测 63+1 和 64+1 | 边界准确，失败时计数之和正确，未发布草稿，最后结算步正确 |
| C02 | 混合触点、原生通知、计时器和随机数 | 区分待处理队列与当前步预算，重演不重复统计已注入事件 |
| C03 | 最终有效帧大小恰为 limit、limit+1，含中文和多字节字符 | 按 UTF-8 字节判断，记录的是完整帧大小。分别覆盖 V1 默认和当前支持的其他帧预算 |
| C04 | 物理步提交后发布失败，纯输入帧提交前失败 | 前者 Store 已变，后者 Store 未变。都不能误报有完整录制 |
| C05 | 非法帧、编码失败、历史缺失和传输队列拥塞 | 各保留真实原因，不能统称超字节上限 |
| C06 | 写入确认丢失、发布滞后、收尾失败 | 区分 accepted、committed、published。不得重放已生效的输入或重复写档 |
| C07 | 录制、分支、手动步进、Live、重演分别触发失败 | 保持原有暂停和退出语义，重演失败不写入原档，无录制时不编造归档回执 |
| C08 | 原生物体已动、随后规则或预算检查失败 | 标明 Store 未提交和原生状态未确认，恢复从干净运行或已验证检查点开始 |

**交叉回归**　对相同构建和输入核对正常路径的输入、Store、native、effects、断言和计时序列。检查诊断不消耗事件名额，不污染归档帧。对每组异常，先查最后已确认帧，再做一次恢复和重演，确认没有重复奖励、丢失输入或错误覆盖原档。

## 9. 复验命令与交付

### 9.1 代码与模板

仓库根目录使用 Bash、项目配套 Node 24 和 pnpm。按 [构建说明](../../CONTRIBUTING.md)准备依赖及 Godot 4.8 声明。以下命令覆盖现有相关测试文件，新增用例应加入对应文件或显式补入命令。

```bash
set -euo pipefail
pnpm run build
node --test --test-concurrency=1 \
  packages/engine/test/{playtest,playtest-recording,playtest-capture-ack,playtest-contract-v2,runtime-host,worker-script-diagnostics}.test.mjs \
  scripts/jsb.react/tests/game-start.test.cjs \
  apps/playground/scripts/{playtest-jsx,playtest-template-projection,playtest-candidate,project-react-template,worker-sdk-proof}.test.mjs
```

**本次基线复核**　在 43fdb680 已构建的工作区运行上述 Node 测试，207 项通过，0 项失败，0 项跳过。第 1 节和第 5 节的边界实验为另外运行的对照，未计入这 207 项。未在本轮执行新方案的浏览器或原生端验收。

基线通过只能说明这批既有测试在当前环境中通过。提交实现时应先在基线上跑新增负例，确认能暴露放宽断言和预算错误信息丢失，再用候选代码跑到全部通过。检查跳过项，缺失真实声明时不得宣称导出工程已经过原生类型验证。

### 9.2 浏览器与真实玩家结果

使用匹配构建的 Chromium、Full/debug Direct 站点，按 [Godot 4.8 指南](../godot-4.8.zh-CN.md)准备。`SITE` 为站点绝对路径，`OUT` 是本次验收未使用过的输出目录。先更新两份脚本所需的测试输入，再运行。

```bash
set -euo pipefail
node apps/playground/scripts/browser-playtest-jsx-test.mjs \
  --site "$SITE" --out "$OUT/jsx"
node apps/playground/scripts/browser-playtest-test.mjs \
  --site "$SITE" --out "$OUT/candidate"
```

额外运行修改到的 suite、剪辑、在线和播放器场景。记录浏览器版本、引擎 release、构建身份、用例、帧号、运行标识和截图。另用原生启动路径验证非法配置和修正后重启，未支持的结构化显示单列。模拟节点的文字断言不能替代真实画面核对。

### 9.3 完成与回退

- **完成**　A、B、C 的验收表逐行记录结果和证据位置。工作台、Agent 工具及 CLI 对相同输入没有相互矛盾的结论。正常回放、导入导出、恢复和旧项目测试清单在当前工具链上通过。实际修改范围和未测项写入交接记录。
- **暂停交付**　出现误报修复成功、错误采纳、状态重复提交、跨运行混用证据或正常玩法结果漂移时，停止交付受影响批次，保留原工程和失败归档。
- **回退**　验证计划、比较器与工具调用方按匹配版本整体回退。诊断通道和消费者同步回退。保留原始输入、工程快照和验证证据，使用对应版本重新验证。不得自动放宽验收条件或把缺失证据改成通过。
- **后续评估**　让新会话仅持工程和 Kit 复现计分问题、修复一条非法配置、定位一次预算失败。记录首次定位正确率、额外运行次数、错误重试次数和漏检项。只有新的真实任务反复显示公共能力不足时，再评审 API 扩展。

**交接记录模板**

```text
原版与候选提交、引擎版本、运行环境
原始归档、时间线、输入范围、目标帧及保护范围
验收条件文件、批准依据、条件摘要、计划摘要、变更理由
游戏目标变化、独立字段结果、首个差异
实际玩家画面、核对者、取样步骤与未覆盖场景
失败码、最后结算步、归档确认前缀、已采取的恢复动作
复验命令、证据位置、尚未解决的问题及采纳决定
```
