# GodotAI 作者 API V19 实施方案

**A、B、C 可以全部开工，分别验收。** B 可先独立合入。A 的工具参数和判定要一起切换。C 只为控制器已确认的三类超限附明细。宿主写入失败保留现有错误和进度，暂不扩大诊断范围。

本文取代 V18 的实施建议，可独立使用。基线为 [GodotAI 43fdb680](https://github.com/linfaxin/GodotAI/tree/43fdb680ba492b14c20a79856566e6fddc361d88)，实现仍为 V16。下文新增参数、示例与判定均为拟议行为。本次仅评审和设计，未改运行代码。

| 工作 | 解决的实际问题 | 最小改动 | 合入条件 |
| --- | --- | --- | --- |
| A　候选验证 | 改断言也可能被判修好，下一轮还可能撤销上一轮成果 | 现有候选计划增加一组固定的 `checks` | 四个入口同判，错误候选不能借旧结果被采纳 |
| B　启动诊断 | 无效配置可能先运行初始化，错误消息有时指错位置 | 在启动入口补少量类型与值校验，保留一条致命诊断 | 初始化前拒绝错误配置，清理后能在新运行中启动 |
| C　录制超限 | 收到步进确认时，玩法可能已生效而归档仍为空 | 现有终止消息可选附带 `budget`，分清提交与归档 | 手动步进不丢已知原因，失败后不重复发放奖励 |

## 1. 复审改变了哪些决策

三个子会话交换评审主题，分别从调用方、SDK 使用者和录制链路检查 V18。主会话复验了多轮、存档、V2 末帧和 SQLite 批次边界。

| V18 中容易误解的地方 | 本轮验证 | V19 决定 |
| --- | --- | --- |
| 本轮通过可以说明前几轮成果仍有效 | 只查 x 时，分数从 2 退回 1 仍通过 | 每轮显式列出要保留的条件，不自动继承 |
| 计数正确足以证明已存档 | 计数 3、存档 2 能通过计数检查 | 允许用同一读取函数检查 `/storage/slot`，另验真实玩家存档 |
| 工具采纳要服从当前表单 | 在线用例直接验证并采纳，没有先填面板 | 按钮核对表单，工具绑定自己的运行和计划 |
| 一次报错等于日志只出现一次，失败后可原地重启 | 同一错误可同时显示消息和栈，致命错误后旧绑定已关闭 | 每次运行只产生一个启动致命错误，同一宿主开启新运行 |
| 帧刚好到上限就能录制成功 | Worker 补时钟后仍可能在入队或写库时失败 | 限额只对当次测量成立，恢复点以已确认写入为准 |

沿用 [1game 的独立玩法测试思路](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/test/README.md)和 GodotAI [已有项目用例](../../examples/store-jump/tests/jump.json)。保留 `@godot-js/react/game` 的四个公开值、单 Store、输入回调、物理写回顺序、帧和归档格式。无需单独的条件文件协议、第二套摘要、诊断总线和跨模式恢复系统。无新增游戏节点、类型重载、预算、数据库迁移或旧版分支。

## 2. A　固定期望，验证候选

### 2.1 接手工程与复现实例

从[模板说明](../../apps/playground/playtest-template-jsx/README.md)和 [App.tsx](../../apps/playground/playtest-template-jsx/App.tsx) 找到输入、计分和 HUD。录制原版从初态到一次空格结算，确认分数从 0 变为 1，x 为 100。保存原档为 `original.godotrecord`。原版 `scored` 表示大于零，已为真。需求改为一次加 2 分，结算时位置不变。保留原版和输入，把期望写在候选工程之外。

拟议单次验证命令如下。`SITE` 指向匹配的 Full/debug Direct 站点。

```bash
node scripts/playtest-archive.mjs verify original.godotrecord \
  --candidate candidate.project.json --site "$SITE" \
  --assertion scored --candidate-mode repair --preserve-through 0 \
  --checks '[{"at":"last","field":"/store/score","equals":2},{"at":"last","field":"/store/x","equals":100}]'
```

在同一目录保存下面的 `space.json`。脚本直接给出一次 `add` 按下和松开。真实按键绑定仍需在预览中验证。

```json
{"steps":[{"steps":1,"input":[{"action":"add","pressed":true}]},{"steps":1,"input":[{"action":"add","pressed":false}]}]}
```

如果第二轮要求把 x 改为 110 且仍加 2 分，使用下列 `suite.json`。把原版和两个候选工程按清单中的文件名分别导出。示例路径相对清单，`space.json` 为同一份输入脚本，两个候选分别包含前一轮成果和本轮修改。第二轮必须重列分数，直接继承上一轮的 x 则会引入矛盾。

```json
{
  "version": 1,
  "project": "original.project.json",
  "input": "space.json",
  "rounds": [
    {
      "id": "score",
      "candidate": "candidate.project.json",
      "assertion": "scored",
      "mode": "repair",
      "preserveThrough": 0,
      "feedback": "空格一次应得 2 分，结算时 x 保持 100。",
      "checks": [
        {"at":"last","field":"/store/score","equals":2},
        {"at":"last","field":"/store/x","equals":100}
      ]
    },
    {
      "id": "move",
      "candidate": "moved.project.json",
      "assertion": "scored",
      "mode": "repair",
      "preserveThrough": 0,
      "feedback": "空格后 x 应为 110，仍得 2 分。",
      "checks": [
        {"at":"last","field":"/store/score","equals":2},
        {"at":"last","field":"/store/x","equals":110}
      ]
    }
  ]
}
```

报告只能证明指定状态。末步位置相同不能证明中途没动。实际打开候选构建，按相同输入在目标步核对 HUD 显示 `Score 2`、位置和遮挡。若涉及存档，同时检查帧中 `/store/count` 与 `/storage/slot`，再从玩家端读取保存结果。帧内存储快照不能证明跨运行持久化。截图与人工结论随交接记录保存，创作者决定采纳和发布。

### 2.2 共用输入与比较规则

1. [归档 CLI](../../scripts/playtest-archive.mjs#L360) 增加内联 JSON 参数 `--checks`，套件每轮和 [Agent 工具](../../apps/playground/src/playground-api.ts#L889) 接收 `checks`，工作台候选区只需一个 JSON 输入框。在 `repair` 中必填，在 `regression` 或非候选命令中拒绝。保留 CLI 默认回归、套件默认修复。调用成功仅表示工具返回了结果。
2. 沿用[项目检查](../../scripts/playtest-project-tests.mjs#L34)的 `at / field / equals`，每组 1–100 项，拒绝未知键。`at` 为 0 到目标末步的安全整数或 `"last"`，0 表示初态，包括纯输入帧在内按归档步计数。last 固定为计划末步。验证较早目标先导出截至该步的完整前缀。
3. `field` 是最长 512 个 UTF-16 代码单元的 JSON Pointer，仅允许 `/store/`、`/native/`、`/storage/` 下的字段。沿用 [selectStoreValue](../../packages/engine/src/playtest/store.ts#L14) 的转义和自有属性规则。禁止引用游戏断言、执行表达式或自动寻找替代字段。`equals` 限字符串、布尔值、有限数字或 `null`，严格比较。项目测试既有复合值支持不变。
4. 入口在首次异步调用前复制并冻结各项，取得目标步后解析 last，拒绝越界及重复的步号和路径组合。非法输入在候选启动前返回位置，如 `/checks/1/field`。套件在首轮前检查全清单静态结构，每轮写反馈前检查已知的路径范围和冲突。验证期望随计划保存，避免填入机密数据。

先在原构建重演同一输入，核对完整路径、末步、构建和合同。再按下表自上而下判定。仅 `verified` 对应 `passed=true`。

| 条件 | 结果 |
| --- | --- |
| 重演不全，修复未比较初态，原帧重复、缺失，候选步不连续，未停在指定步，目标布尔值不可用，或任一检查在任一侧缺字段 | `insufficient-evidence`，指出具体缺口。缺字段与显式 null 分开 |
| 初态或 `preserveThrough` 以内出现差异，任一步非目标断言改变，或候选末步目标为假 | `mismatch`，保留首处差异及原因 |
| `repair` 原版至少一项不符，候选全部符合 | `verified`，原版游戏目标可以已为真 |
| `repair` 原版整组已符合，或候选仍有未满足项 | `mismatch`，说明原版已满足或候选未达标 |
| `regression` 两版末步目标都为真 | `verified`，只确认既有目标及保护范围 |
| `regression` 原版末步目标为假 | `mismatch`，提示需要验证修复时提供独立条件 |

与当前实现相比，回归不再接受原版目标为假、候选变真的情形。这样可以明确“保持既有目标”的含义，仍无法发现未列出的行为变化。报告标注模式，修复时在 `checks.original` 和 `checks.candidate` 各给出 `missing`、`mismatched` 的零基索引。未到达的步号不伪装成字段不存在。证据缺失时不要笼统提示“候选回执不连续”。

### 2.3 实现与采纳

- **共用一份计划。** 在 [candidatePlan](../../apps/playground/src/playtest-candidate.ts#L87) 显式加入归一化数组，沿用 `planSha256`。入口修改值、顺序或来源均须重新验证。[运行脚本](../../scripts/playtest-run.mjs#L933) 手工构造的跨端参数、[浏览器 CLI](../../apps/playground/src/playtest-cli.ts#L287)、[面板比较](../../apps/playground/src/workbench/playtest-panel.ts#L3360)和[采纳重建](../../apps/playground/src/workbench/playtest-panel.ts#L1832)均传入该计划的检查项。
- **逐步比较。** 在[现有比较器](../../packages/engine/src/playtest/session.ts#L98)的初态与配对帧中读取指定标量，只保留索引。拒绝原帧重复覆盖。产品入口均比较初态，直接调用时保留只传结算帧的回归用法。V2 末帧沿用 Session 在 parked 前分发的帧，消费一次。重复取报告结果不变。
- **分开判断验证和采纳。** 面板按钮核对当前表单、来源及反馈，编辑后按钮失效。工具可直接按本次运行、构建、来源和已验证计划采纳，无须先填表。沿用已有 `verifiedCandidate` 和修订核对，调用方若传 `planSha256` 必须匹配。保存前后核对工程、源档、目标帧、反馈与计划，期间变化、证据未保存或身份不符均禁用当次采纳。历史追溯记录不授予新资格。
- **控制写入。** 先校验计划大小，再对完整报告使用 [64 KiB 单条观测限制](../../packages/engine/src/playtest/archive.ts#L407)。实验中 65,530 字节的计划加上最小结果外层即达 65,574 字节，超过 65,536 字节上限。复用已有的大值省略规则，仍超限则保留比较结论并标记未保存。CLI 比较不通过或承诺的归档输出失败均非零退出。[套件](../../scripts/playtest-suite.mjs#L63)使用临时候选，独立重演、核对构建与末步、复查源档和反馈后才发布候选归档。失败保留原反馈和最后成功的 `accepted`。

## 3. B　配置错误在初始化前指出

改动集中在 [renderGame 返回的 start](../../scripts/jsb.react/src/game.ts#L213) 和 [keyboard](../../scripts/jsb.react/src/game.ts#L89)。先检查能直接从普通作者配置判断的错误，第一处失败即停止。

| 顺序 | 最小检查 |
| --- | --- |
| 1　结构与依赖 | 解构前检查 options。actions、assertions、单条断言和显式传入的 storage 均须为对象，拒绝 null 和数组。允许空存储对象。pointers 只能省略或为 true。保留 bindStore、回调、场景和 tick 的现有依赖 |
| 2　数量与 ID | actions 为 1–32 项，开启指针时可为 0。assertions 为 1–32 项。先查数量再查键冲突。stateVersion 先验字符串再验格式。与动作、断言 ID 共用 `^[A-Za-z0-9_.-]{1,80}$`，界面文字不限中文 |
| 3　断言与键 | kind 限 target、checkpoint、invariant，test 必须可调用。绑定数组非空，先验键名类型再检查已知映射。只在需要键盘时查原生枚举，手柄不依赖该枚举。重复键或原生键别名冲突显示两处来源 |
| 4　开始运行 | 复用 [Store 已有检查](../../packages/engine/src/playtest/game.ts#L646) 处理种子和存储容量。随后执行一次初始化并挂载。同步返回、随机和存储能力等运行时错误继续由现有规则边界处理 |

用短标识、JSON Pointer 路径和一条建议组成错误文本。转义斜杠、波浪号和控制字符，不调用无效对象的 `toString`，不输出整份状态。例如下列三条各对应一次独立失败。

```text
GAME_ID /actions/跳跃 请用 jump 作为动作 ID，按钮仍可显示“跳跃”。
GAME_KEY /actions/fire/0 Space 已绑定到 /actions/jump/0，请更换按键。
GAME_ASSERTION /assertions/scored/test 请提供同步返回布尔值的函数。
```

- 启动时只抛一次普通 Error。由[现有启动入口](../../packages/project-tools/src/runtime-entry.ts#L42)处理，避免手动上报后再次抛出。按运行统计致命诊断，消息和栈可以同时显示。[CLI](../../apps/playground/src/playtest-cli.ts#L143) 若因截断丢失首因，优先展示现有诊断的消息。共享底层检查时走[私有构建](../../scripts/jsb.react/scripts/build-game-runtime.mjs)，保留合同校验。
- 上述静态错误发生时，用户初始化、游戏 React 根和 Driver 创建次数均为 0。外层关卡可能已加载，验证失败后卸载、无残留。修正后在同一宿主开启新运行并使用新绑定。旧绑定保持关闭。不提前调用玩法或场景探针，不承诺预判用户回调的返回值。

## 4. C　区分玩法提交与录制结果

### 4.1 只有三个位置产生明细

范围限浏览器受控普通录制和手动步进。失败时保留原 `reason`。以下三处能直接确认超限时才在现有消息和录制结果里附 `budget`。无须改变 Live、原生录制、续录、接管或回放。

| 检测点 | 能证明的结论 | 处理方式 |
| --- | --- | --- |
| [prepare](../../packages/engine/src/playtest/game.ts#L1301) 的效果数超过 64 | `effects`，Store 草稿取消 | 使用内部专用错误，仅失败时分类计数。检查随机调用和同时到期的计时器 |
| [纯输入帧](../../packages/engine/src/playtest/game.ts#L2886) 在 finish 前编码超限 | `frameBytes`，本步 Store 未提交 | 保留 `controlled-input-invalid`，减少非必要帧数据 |
| [publishFrame](../../packages/engine/src/playtest/game.ts#L3034) 在 finish 后编码超限 | `frameBytes`，本步 Store 已提交 | 保留原终止原因，停止本次录制，避免在当前局重复发送计分输入 |

拟议明细示例。一次纯输入后进入第二个物理步，尝试归档的是第 3 步。使用待处理帧的实际步号，拒绝消息的 `step` 和结束消息的 `through` 都可能仍为 2。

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

`frameBytes` 省去 counts，使用已有完整编码的 UTF-8 字节数和 [playtestFrameBudget(contract)](../../packages/engine/src/playtest/game.ts#L36)。归档协议 9 为 1 MiB，其余为 32 KiB，不能只看 Store 版本。`storeCommit` 仅指本步 Store 的 `aborted` 或 `committed`。接收端仅采信已知类型、有效步号、非负安全整数、实际大于上限且效果分类和正确的明细。非法明细丢弃，保留原错误。不为补数字再次编码。

### 4.2 传递与恢复

1. [控制器](../../packages/engine/src/playtest/game.ts#L2943) 给 `capture-ended` 带上明细。手动录制先发 `rejected(capture-step)`，该消息也附同一明细。实测结束事件晚一个事件循环，外层就可能先把原因固定为 `recording-failed`。保留消息顺序，不引入等待窗口。
2. [Worker](../../packages/engine/src/browser/dedicated/worker-playtest.ts#L262) 沿用现有转发。结束事件匹配 captureId。拒绝事件可能无此字段，由 [Session](../../packages/engine/src/playtest/session.ts#L369) 把匹配请求的明细附在 `PlaytestCommandRejected` 上。[CLI 步进](../../apps/playground/src/playtest-cli.ts#L213) 仅在同一录制、同一待处理步进且有可信终止明细时先以原原因结束，再将异常交给外层。普通拒绝沿用原处理。
3. [CLI 订阅](../../apps/playground/src/playtest-cli.ts#L192)和[面板](../../apps/playground/src/workbench/playtest-panel.ts#L847)传入 `recording.end(reason, error, budget)`。沿用[首次终止生效](../../packages/engine/src/playtest/recording.ts#L109)，后续写入失败重建结果时保留明细、sourceReason 以及发布和收尾错误。[CLI 报告](../../scripts/playtest-run.mjs#L410)显式透传明细和录制器已有的 confirmedThrough、publishedThrough，面板复用证据视图。
4. 密集历史未组装、[宿主分片](../../packages/engine/src/playtest/capture-frame-parts.ts#L10)提前中止、[入队](../../packages/engine/src/playtest/recording.ts#L81)或[归档写入](../../packages/engine/src/playtest/archive.ts#L2562)失败，均沿用现有原因和错误。没有控制器测量时不推断完整字节数、Store 回滚或出错帧。不得根据 `frame-capacity` 字符串合成明细。

**恢复规则。** 步进确认、录制器接收、落盘确认和发布是不同事实。CLI 顶层 `committedThrough` 读取归档头，`firstMissing` 由 CLI 计算。录制器 `confirmedThrough` 代表本次已确认的写入，`publishedThrough` 代表发布位置。不可用其他写入者的 `observedHead` 替代本次确认。缺失或矛盾时，保留原档，重开并核对运行、路径和帧身份，从最后可复现的确认点另开录制。保留原有写入确认重试，禁止自动重放玩法输入。

### 4.3 实测边界对照

| 实验 | 观测结果 | 对验收的影响 |
| --- | --- | --- |
| 控制器帧 32,750 / 32,751 字节 | Worker 补时钟后为 32,768 / 32,769，第一种写入成功，第二种 SQLite 写失败 | 两种均可收到步进确认，时钟开销随数据变化，不能写死 18 |
| 协议 9 控制器帧 1,048,559 字节 | 到达录制器为 1,048,577，入队失败，Store 已生效，确认步仍为 0 | 边界检查须注明测量位置。无完整历史也可能得到相同错误 |
| 两帧中第二帧写库超限 | 同批写入时确认到 0，先确认第一帧再写时确认到 1。录制器均已收到两帧 | 不能将失败步减一当成恢复点 |

## 5. 开工与合入清单

三项可以并行先写失败用例。B 先独立合入。A、C 都会修改 Session、CLI 和工作台，按函数拆开提交。B、C 若需共改 game.ts，分开处理合同校验与录制失败路径。每项的实现、使用方、文档和测试同批提交。合并后对同一输入核对 Store、原生状态、随机序列、效果、断言和物理步，确保正常路径不变。

| 编号 | 必测场景 | 合入判据 |
| --- | --- | --- |
| A1 | 原目标大于零或至少两分，分别测试正确修改、只放宽目标、移动、破坏非目标断言与 HUD 错分 | 正确加分可过，错误状态失败，错分画面由玩家验收拦截。回归仅真到真可过 |
| A2 | 缺条件、超长、重复 last 和具体步、缺路径、null、类型不同、初态、漏帧、V2 大末帧 | 定位参数或证据缺口，纯输入按归档步读取，末帧只处理一次 |
| A3 | 两轮示例第二轮撤销加分，在线存档 3/2，正确版本 3/3 | 撤销版失败且保留第一轮。错存档不能通过双字段验证，正确版本另核对真实玩家存档 |
| A4 | 工具不填表单、保存中改工程或反馈、错摘要、超大报告 | 正常工具流程可采纳，过期结果或保存失败不可采纳，面板不套用其他计划 |
| B1 | 缺失或 null 版本、数组配置、字符串指针开关、null 存储、非法断言、33 个动作含重复键 | 未执行初始化，首因指向具体配置。数量优先。中文显示正常 |
| B2 | 原生键冲突、手柄独用、启动失败后修正、运行期无种子随机 | 冲突指出两处，手柄能启动。失败无残留，新运行只初始化一次。规则错误仍在调用处报告 |
| C1 | 63 次随机加计时器、64 次随机、64 次随机加计时器 | 前两组成功，第三组为 65/64，草稿取消，归档步和物理步正确 |
| C2 | 中文及 emoji 编码，纯输入和物理步在控制器检测点刚好达限与多一字节 | 达限通过该点。超限分别未提交、已提交。无额外序列化 |
| C3 | Worker 增补时钟后超限、密集历史缺失、两帧批写和分写 | 保留实际入队或写库错误，无虚构数值，恢复后不重复加分 |
| C4 | 手动拒绝后同轮或延迟终止、旧请求、普通拒绝、写入冲突、发布和收尾同时失败 | 只终止一次，不串录制，保留已知原因和各阶段错误，未确认不得宣称成功 |

**同步更新。** [双跳](../../apps/playground/scripts/browser-playtest-test.mjs#L301)在第二次按下时检查 `/store/jumps = 2`，保护至前一步，覆盖面板、CLI 和工具。[在线](../../apps/playground/scripts/browser-playtest-online-test.mjs#L243)两处验证都传计数和存储条件。[播放器](../../apps/playground/scripts/browser-playtest-player-test.mjs#L308)从 `evidence.plan.checks` 复验。修改[套件测试](../../packages/engine/test/playtest-record-output.test.mjs#L120)、[大字段用例](../../packages/engine/test/playtest-archive-storage.test.mjs#L1658)、[启动错误断言](../../apps/playground/scripts/playtest-jsx.test.mjs#L478)及[操作手册](../playtest.zh-CN.md#L551)。大字段用例保留原负载，用小标量判断修复。

### 已完成与待完成的验证

在已构建的基线运行以下 Node 测试，**767 项通过，0 失败，0 跳过**。新增实验另计。使用真实 SDK、控制器、Worker 转发逻辑、Session 和内存 SQLite，按场景模拟 Godot 节点、浏览器页面或写入端。候选新规则用基线比较器和额外字段检查组合验证。直接读取第 2 节的输入和两轮条件运行 JSX 模板，第一轮通过，第二轮撤销加分时精确报出 `/store/score`，保留两分时通过。尚未跑 V19 完整套件、真实浏览器及原生端。

实施时按[构建指南](../../CONTRIBUTING.md)准备 Node 24、pnpm 和原生声明，运行 `pnpm run build`。先确认新增负例能复现，再在修改后运行以下 Bash 命令。

```bash
set -euo pipefail
node --test --test-concurrency=1 \
  packages/engine/test/{playtest*,worker-playtest,runtime-host,worker-script-diagnostics}.test.mjs \
  scripts/jsb.react/tests/game-start.test.cjs \
  apps/playground/scripts/{playtest*,project-react-template,worker-sdk-proof}.test.mjs
```

实机验收使用[对应站点](../godot-4.8.zh-CN.md)与 Chromium。`SUITE` 指向第 2 节准备好的两轮清单，`OUT` 为新目录。下列命令在实现并更新脚本后执行。

```bash
set -euo pipefail
: "${SITE:?需要 Full/debug Direct 站点路径}"
: "${OUT:?需要新的输出目录}"
: "${SUITE:?需要两轮套件清单路径}"
mkdir -p "$OUT"
node scripts/playtest-archive.mjs suite "$SUITE" --site "$SITE" --out "$OUT/suite"
node apps/playground/scripts/browser-playtest-jsx-test.mjs --site "$SITE" --out "$OUT/jsx"
node apps/playground/scripts/browser-playtest-test.mjs --site "$SITE" --out "$OUT/candidate"
node apps/playground/scripts/browser-playtest-online-test.mjs --site "$SITE" --out "$OUT/online" --project-versions
node apps/playground/scripts/browser-playtest-player-test.mjs --site "$SITE" --out "$OUT/player" \
  --archive "$OUT/candidate/original.godotrecord" --suite-result "$OUT/suite/result.json"
```

另在真实预览和原生启动中验证 B 的错误、清理与重启，浏览器普通录制和手动步进分别验证 C。未通过的工作项单独暂缓或回退对应代码及调用方，不自动降级验证模式。交接记录保留项目入口、构建与源档、输入和目标步、固定计划与结果、玩家画面及存档证据。若中断，附最后确认和发布位置、恢复后分数。写明未验项和创作者的采纳决定。
