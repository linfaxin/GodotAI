# GodotAI Agent Kit V1 实施与验收方案

> 历史评审稿。当前实现范围见 [R5](../agent-kit-v1-r5.zh-CN.md)，构建与试玩见[使用指南](../../../scripts/agent-kit/README.md)。

**评审修订版 R2 · 工程基线 [dee3a763](https://github.com/linfaxin/GodotAI/tree/dee3a763863f48dbea1d6b106e4a5fa87697c3f7) · 适用 Linux x86_64 本地开发**

**建议立即启动 V1 的四条工作线。全链路验收须分阶段进行，V2–V4 暂缓全面实施。** 第一件事是取得或构建匹配的 Godot 4.8 Full/debug 站点，同时在独立目录完成 Kit 安装、工程解析、随包指南和验收用例。当前工作区只有两个 4.6.1 的 2D 站点。它们可以帮助暴露错误配置，不能为 V1 的游戏运行签字。

> 本文取代对话中的初稿。R2 是文档修订号，V1 是首版产品范围。文中 `godotai` 是待开发入口，`godotjs`、`godotai-playtest` 和引用的 SDK 是现有能力。实测范围见第 2 节，未来验收见第 7、8 节。

## 1. 产品承诺和首版边界

**用一次交接定义成功。** 给一个没有引擎仓库的全新 Codex 子会话一份本地开发包和一段需求，它能做出一关可操作的 2D 游戏。再交给另一个没有聊天记录的子会话，后者能在新路径重建、处理一条反馈、扩展玩法，保住原有行为，并交回可继续编辑的工程。开发者无需手改游戏代码。

| 决策 | V1 的承诺 |
|---|---|
| 谁编程 | 直接使用当前 Codex 子会话。主会话拆需求、发任务、冻结验收基线和汇总结果。Kit 无模型依赖，不提供推理、会话编排或聊天界面 |
| 谁运行 | Godot 4.8-stable + GodotJS。Node 24 负责本地工具，Chromium 运行 Full/debug、单线程 Worker Direct。生产端使用仓库锁定的 pnpm 10.11.0 |
| 怎么写 | TypeScript、Godot 节点和场景。受控项目沿用 Store、PlaytestController 和已有 React 绑定。直接编辑游戏文件，暂不增加玩法语言或通用框架 |
| 首批模板 | `empty-2d` 是能看见、能操作的最小原生场景。普通运行必测。`platformer` 基于 Store Jump，带受控录制、重演、首帧观察和玩法测试。不能用空白模板的启动替代平台关卡验收 |
| 怎么交付 | 本地可搬迁工具包、匹配站点、工程源码、版本锁、测试、复现说明和结果。支持通过 Kit 运行开发预览、输出单 PCK。PCK 需要匹配的宿主 |
| 后续范围 | 公开 npm 分发、通用 MCP、常驻 Live 命令、热更新、独立玩家发行页、Native 全量验证、额外平台与完整素材管线独立排期 |

首版沿用[产品战略](../../product-strategy.zh-CN.md)和[引擎职责](../../engine-goals.zh-CN.md)。游戏设计、源码修改和是否采纳属于创作者与 Agent。工具提供实际运行事实。项目未发布，直接更新现有实现、测试和文档，不增加旧版兼容层。

## 2. 多会话评审证据

三个子会话分别承担分发、工程预览、独立验收。工程评审会话另做了一轮 API 与指南复核。主会话从 Git 快照重新构建并交叉检查。**这些是开发前的可行性验证。参与评审的会话能看到仓库，均不计入外部用户成功案例。**

| 检查 | 本轮结果 | 对方案的影响 |
|---|---|---|
| A · 本地分发 | 从当前源码打包 Engine、Project Tools 和 Playtest。空 npm 缓存离线只装三个包，因 `@sqlite.org/sqlite-wasm` 报 `ENOTCACHED`。人工重包依赖还出现过两个 CLI 帮助能用、Playwright 动态加载缺文件的情况 | 完整交付必须检查平台依赖、真实导入、浏览器启动和业务操作 |
| A · 站点交叉配对 | 两套 `engine-release.json` 与 `manifest.json` 做四种组合。两组原配通过 `prepareWorkerRelease`，两组错配均报 `E_WORKER_RELEASE_SITE`。原配仍是 4.6.1、`engine-2d-v1`，缺少 GameProbe、Input Script | 配对通过只说明文件一致。还要核对版本、配置、ABI 和运行结果 |
| B · 目录与预览 | 当前源码转译后的工具在旧站点上构建原生目录成功。React 默认示例不指定入口报 `E_PROJECT_LAUNCH`，显式指定 `src/start.ts` 成功。沿用 PCK 清单的 generation 时，两份产物身份均匹配。改 generation 报 `E_ARTIFACT_GENERATION`，改一个 PCK 字节均报 `E_ARTIFACT_PACK_HASH` | 启动方式纳入工程配置，预览读取真实构建清单。旧站点上能打包无法证明 4.8 可运行 |
| C · 开发知识 | 用旧站点的两套已校验声明查询 `CharacterBody2D`，同一原生方法的公开名分别为 `move_and_slide`、`moveAndSlide`。`test_move` 在父类 `PhysicsBody2D`。snake 包的其他模块中也出现 camel 拼写 | 索引按模块和继承解析，禁止全文搜索后直接推荐。4.8 需重新验证 |
| D · 测试反例 | 用真实录制脚本、项目测试、SQLite 和候选计划，模拟浏览器派发与重演成功。连续点击，错误实现沿用旧命中 ID，计数为 1、1。只查命中仍成功，加入末帧计数应为 2 后失败。正常实现 1、2 两项都通过 | 测试必须覆盖业务效果，留出用例独立保管。模拟结果不能替代浏览器实测 |
| D · 反馈交接 | 固定反馈和时间线，仅变更本地 archiveId，计划摘要改变。反馈早于验收末步且未显式指定目标步时，计划被拒 | 跨机器重新定位、核验与生成计划。旧计划号和旧回退状态都不能直接继承 |

### 2.1 主会话交叉核查

1. 在 `git archive` 快照内复用已安装的构建依赖，重建 jsb-runtime、Engine、Project Tools 和 React 相关包。Node 24.19.0、pnpm 10.11.0 下，10 个定向测试文件共 **169 项通过，0 失败，0 跳过**。范围是现有 SDK、CLI 依赖与 API 合同，命令见附录。
2. 按站点构建脚本组装 Store Jump 目录，使用旧 2D 站点作对照。默认场景和显式脚本均编译成功，源码摘要前八位同为 `2bd75917`，但构建键为 `f0be1f5c`、`e270c920`，PCK 分别为 2,144,372 与 2,257,308 字节。脚本入口负责试玩绑定和 HUD。此实验只验证编译差异。
3. 分发复测在空缓存下给三个包补齐九个本地测试依赖，消除实验重包产生的硬链接后，12 包离线安装、两个 CLI 的帮助、SDK 导入、esbuild 转译和 Playwright 启动 Chromium 154.0.8037.57 均成功。浏览器打开的是测试页。另用新构建的 Playtest CLI 从 D 的两个 SQLite 归档离线读取第 2 步 `/count`，错误样本为 1、正常样本为 2。只生成工具目录后直接执行还会缺 `spark-md5`，需完成依赖装配。

**尚无证据的事项**包括匹配站点上的真实首帧、物理输入与关闭，两个新模板在隔离 Kit 中的操作与归档，跨机器回退，以及新会话在无仓库环境下的自主创作成功率。历史 V9 记录可作回归参考，不抵扣本轮验收。

## 3. 可交付的本地开发包

### 3.1 发布者和消费者分离

发布者从同一提交组装工具、模板和站点。首版选择 Linux x86_64 的**目录式开发包**，可以压缩搬运。消费者解压后用包内入口执行，预先具备 Node 24、兼容 Chromium 及其系统库。浏览器路径由机器参数指定。发布者可以联网取依赖，消费者验证阶段禁用外网，允许本机回环地址和预览临时端口，清空安装缓存。网络安装模式若另行提供，单独记录其结果。

```text
kit/
  bin/godotai              # 本地入口，按自身位置解析资源
  manifest.json            # 本批发行清单与完整性信息
  tools/                   # 三个已构建包、生产依赖、浏览器宿主
  site/                    # 已封装的 Full/debug 站点
  templates/               # empty-2d、platformer 与模板自测
  skill/SKILL.md
  skill/references/
  examples/
  licenses/
```

- 保留现有包职责。用 pnpm 打包 Engine 和 Project Tools，确认产物无 `workspace:` 引用。通过 [build-playtest-kit.mjs](../../../scripts/build-playtest-kit.mjs) 组装 Playtest。新增薄入口只做配置解析、调用和结果归一化。
- 在干净的生产目录用锁定依赖安装，保留平台二进制、Playwright 与 playwright-core、SQLite WASM 和完整运行依赖。打包前确认所有链接在包内可解析。优先保留经锁文件校验的依赖内容，避免从开发机硬链接树手工反向造包。将许可证和来源一起交付。
- 首版保留完整匹配站点。当前试玩链路读取站点清单、发行描述、`demo-release.json`、预览宿主、Worker、资源和编译所需声明。对外服务仅映射运行需要的资源。缩小站点须在新的封装清单上重验。
- 清单记录源码提交、平台、Node 范围、工具和依赖版本及文件摘要、模板及 Skill 摘要、引擎版本、`releaseId`、`descriptorHash`、`candidateId`、目标和 ABI。保留当前 SDK 的 `descriptorSha256` 与发布上下文 `descriptorHash` 之间的明确映射。工具包身份使用终版清单原始字节的 SHA-256，在外层校验文件及工程锁中记录，不让清单包含自身摘要。
- 交付验证在独立路径运行，移走生产目录，清空 `NODE_PATH`，不可访问引擎仓库或生产缓存。G1 验证工具导入、esbuild 实际转译、SQLite 写读和 Chromium 测试页启停。G2 再验证实际工程构建、预览和试玩。出现缺件应报告具体文件和阶段。

### 3.2 分层预检

| 检查 | 通过条件 | 失败时 |
|---|---|---|
| 机器 | Node 24、支持的平台、浏览器可执行、系统库、临时目录和端口可用 | 报告缺失项、影响的命令和处理方式 |
| 包与站点 | 复核清单、文件摘要、版本锁，调用 `prepareWorkerRelease`。上游标签 `4.8-stable` 对应 `engine.version` 为 `4.8.stable`。核对 `full-engine-v1 / template_debug / window` 和单线程 Worker Direct。`artifactReceiptVersion` 为 2，`gameProbe` 和 `inputScript` 都为 1 | 停止使用不匹配的目标，不静默回落到机器上的别版引擎 |
| 工程 | 入口和源文件存在、依赖能解析、命名配置与声明一致，模板要求与可用能力匹配 | 给出冲突的实际值和预期值。未启动前，运行能力标记为待验证 |
| 浏览器 | `doctor --smoke` 实际启动随包基准，核对首屏、输入后的业务变化、关闭结果。另核对一次受控握手、建档和重演 | 分别报告运行、观察和归档结果，超时与未知状态保留原始证据 |

Full/debug 的规则按 [validateStoreTarget](../../../scripts/test/store-parity-plan.mjs) 复用。Full/debug 要求 `runtime.abi.playtest` 字段缺省。值为 1 只用于启用该开关的 2D release。浏览器启动后再从项目握手检查受控录制资格，检查点回看和接管也分别判定。

## 4. 工程、入口与命令

### 4.1 一个可搬迁的工程

```text
my-game/
  AGENTS.md                 # 先读哪些文件、如何运行和验收
  README.md
  godotai.config.json       # 工程意图，随源码保存
  godotai.lock.json         # Kit 清单摘要、发行身份和模板来源
  game/                     # 唯一构建输入根目录
    project.godot
    main.tscn
    src/
    assets/
  design/                   # 游戏规则、不可破坏的行为、取舍
  tests/                    # 可编辑的公开测试与输入
  playtests/                # 明确选入的案例和反馈
  .godotai/                 # 本机站点路径、缓存、构建、临时报告，不随工程交付
```

目录模式只把 `game/` 交给编译器。测试、录制、结果和配置留在外面。禁止依赖开发机绝对路径或把站点复制进游戏。模板中的协议源码及入口辅助文件由 Kit 按当前模板装配，单独列出路径和版本。第一版保持已有相对导入，不要求 Agent 手写 Store 接线。用户玩法与工具维护文件分别标识。

示例为**拟新增配置**，沿用现有启动结构。

```json
{
  "schemaVersion": 1,
  "project": "game",
  "template": "platformer",
  "launch": {"kind": "script", "module": "res://src/start.ts", "export": "start"},
  "tests": "tests/playtest.json"
}
```

- 一个解析器生成不可变的本次工程输入。目录脚本入口规范化为 `--entry src/start.ts`，V1 仅支持导出名 `start`。场景入口用 `{"kind":"scene","source":"project"}`，检查 `project.godot` 的主场景。已有 JSON 工程读取自己的 launch，不叠加目录参数。
- `check / build / dev / play create / test / export` 复用同一个解析结果。构建期间源码若变化，结果仍属于原始快照，重新检查后才可作为当前候选。
- [项目测试](../../../scripts/playtest-project-tests.mjs)中的 `project`、`input`、`storage` 相对测试清单所在目录解析，`entry` 相对游戏根目录解析。例如 `tests/playtest.json` 引用 `"project": "../game"` 和 `"entry": "src/start.ts"`。移动清单时只换算前一类路径。suite 的基线与各轮候选也按各自工程根解析入口，与配置冲突时拒绝执行。
- 使用[现有 Node 编译器](../../../packages/project-tools/src/node/compiler.ts)的命名和依赖选择策略。SDK vendor 模式统一沿用 `production` 默认值，与引擎的 `template_debug` 分别记录。项目身份至少包含源码摘要、解析后的启动方式、引擎与编译环境。不能仅按 `sourceHash` 判断正在运行的是哪一版。
- `empty-2d` 以显式主场景和小型可操作对象验证普通预览。`platformer` 从[已组装的 Store Jump](../../../apps/playground/scripts/build-frontend.mjs) 提取目录和脚本入口，保留 React HUD 依赖并从匹配站点解析。模板只提供基础能力，首关、终点、收集、死亡和重开由开发会话实现。新模板清除预置答案。

完整站点内的普通 Jump [已有二段跳开关](../../../apps/playground/playtest-template/Player.ts) `allowDoubleJump`。A 保留封装站点原貌，列出整包可读的示例。D 按这些示例均已公开的前提挑选新机制和未公开输入。二段跳只用于演练。

### 4.2 拟新增的最小操作面

| 命令 | 成功应交付的结果 | 对接方式 |
|---|---|---|
| `doctor [--smoke]` | 机器、包、站点和实机分项结果 | 第 3 节。未执行的检查显示未测 |
| `init DIR --template NAME` | 完整工程、锁和本项目指南 | 仅向新目录发布，失败不覆盖用户文件 |
| `context` | 真实入口、主要源码、规则、测试、发行身份与已知能力 | 标注配置声明和实测结果的区别 |
| `api search / describe` | 当前目标的可用符号、签名、定义类和来源 | 第 5 节。最少支持单类、方法和继承查找 |
| `check` | 类型诊断和源码摘要 | `godotjs check`。通过仅代表类型检查完成 |
| `build` | PCK、清单、回执和构建身份 | `godotjs build`。资源、打包、启动分别报告 |
| `dev` | 本机预览地址、构建与运行标识、诊断、关闭回执 | 第 5 节。进程前台运行，支持显式重建与重启 |
| `play create / record / verify` | 归档、目标时间线、已提交步和核验结果 | 包装现有试玩 CLI。步进、分支、截图等先保留原入口 |
| `test` | 每项业务检查、失败帧、归档和重演结论 | 复用 `godotai-playtest test` 和 `suite` |
| `export --target project` | 可编辑目录或压缩包、文件清单、版本锁与重建说明 | 默认排除缓存、密钥、历史存档及未选中的录制。另附单 PCK 可选 |

拟定 JSON 协议使用 `--json`。短命令标准输出只含一份结果，诊断写入标准错误。`dev` 使用逐行 JSON 事件。结果带 `schemaVersion、ok、phase、code、artifacts、diagnostics`，按阶段附 `sourceHash、buildKey、artifactId、releaseId、runId`。没有产生的身份不得补造。退出码 0 表示请求范围成功，1 表示执行或验收未通过，2 表示参数或前置配置错误。保留底层原始错误码和证据文件。已提交输入遇超时先查原操作或已提交帧，不自动重发。

## 5. 开发预览和知识查询

### 5.1 普通预览先于受控试玩

`dev` 复用[独立 SDK 消费者](../../../packages/project-tools/test/fixtures/packed-browser-consumer.mjs)和 [WorkerPreviewRunner](../../../packages/engine/src/browser/dedicated/worker-runner.ts)。首版用手动重建、显式重启，不要求浏览器里打开完整 Playground。

1. Node 对固定快照输出单 PCK 与其 `.manifest.json`、`.receipt.json`。先把构建写入独立候选目录，核对完整性再发布引用。失败时保留上次可玩的产物，并告诉 Agent 当前预览仍属旧版。
2. 在两个独立的本机源上提供控制页和 `preview.html`。可以使用同一回环地址的两个端口。校验允许的来源、请求路径、跨源响应和资源范围。仅提供本次预览资产，禁止直接挂载工作区、存档目录、工程根或工具目录。同源必须明确失败。
3. 控制页调用 `prepareWorkerRelease` 取得事实。调用 `prepareBrowserArtifact` 时复用 PCK 清单中的 generation，校验产物和运行目标，共用同一份 releaseContext。若改用内存编译，按 SDK 规则赋值。不得替换已有的 generation。
4. 先用 `subscribe()` 订阅状态、日志和退出，再启动 Worker。运行中用 `readScriptDiagnostics(runId)` 查询脚本诊断，退出后再读一次。缺少诊断 ABI 或采集中断时标记为证据不足。按 runId 与实际构建归属收集结果。已启动、已绘制、已接受操作、业务确实改变是四个不同事实。超时、取消与旧运行回执单独记录。
5. 重启先验证新候选。启动后若发生错误，显式重启已知可玩产物并标明恢复结果。退出须关闭 Worker、浏览器上下文与本次启动的本地服务。测试重复启动和中途取消，记录强制清理，不能当作正常退出。

普通预览可用于未绑定 Store 的项目。受控试玩另起隔离运行，读取真实项目声明，确认采集、初态、输入与绘制能力。**不把 `bundle-player --initial-only` 当作 dev 的实现。** 该命令从已有归档生成私有启动包，含可编辑源码和初始 KV。普通项目不应为了预览先做录制，玩家交付也不得默认携带这些材料。

### 5.2 Skill 与 API 参考

一个随包的短 `SKILL.md` 指向起步、项目规则、场景、输入、Store、调试、测试和交接示例。工程内的 `AGENTS.md` 只补充本项目入口、约束、维护范围和命令。没有 Skill 自动发现机制的客户端也可以从工程说明找到同一份文档。用安装后的二进制在干净目录执行示例，防止文档依赖仓库相对路径。

- 通过[编译环境](../../../packages/project-tools/src/environment.ts)校验声明，读取 `project.godot` 的 `GodotJS.runtime/core/camel_case_bindings_enabled`，缺省 snake。以当前模块的 TypeScript 声明和继承链确定可调用签名，API IR 可补充原生名和参数名。
- 缺可选 IR 仍返回声明支持的信息。声明缺失、名称配置冲突或已提供的 IR 校验失败时，报告错误。只提供有运行证据的示例。缓存绑定发行身份、声明摘要与命名方式。
- 最低验收包括 snake 和 camel 两个工程、一个继承方法、其他模块同名符号、找不到符号、IR 缺失和损坏。每个推荐用法在对应目标上实际 `check`。额外验证 Agent 能只靠随包指南从一个故意写错的方法名恢复。

## 6. 子会话协作和测试可信度

### 6.1 角色与可见材料

| 阶段 | 角色 | 可见输入 | 输出 |
|---|---|---|---|
| 备料 | 主会话 / 工具维护者 | 引擎仓库、站点、公开任务和私有验收项 | 冻结的包、环境说明、预算、公开行为要求与验收基线 |
| 首创 | 全新开发会话 | Kit、空目录、首轮需求 | 工程、公开测试、可操作预览和失败记录 |
| 试玩 | 独立测试会话 | 可玩版本、操作说明、目标行为，不给答案位置 | 复现输入、反馈帧、预期、实测、截图或归档 |
| 修复 | 开发会话 | 原工程、指定反馈与核验目标 | 修改候选、新增回归用例、验证证据 |
| 接手 | 另一个全新会话 | 迁移后的工程交付物、匹配 Kit 和新的续改要求 | 重新构建的版本、旧行为结果、新行为结果 |
| 验收 | 主会话 / 独立评审 | 冻结用例、候选、负例和产物身份 | 逐项通过、失败、证据不足、未测，以及是否采纳 |

角色按时序复用并发额度，不要求同时运行五个子会话。需要冷启动的会话不得继承前文。每个写入者有独立的工程副本和结果目录。版本冻结后只向下一角色交付指定内容，避免测试方改游戏或开发方改独立验收器。维护者修复工具后生成新 Kit 身份，上一轮结果保留。

**两类评测分开统计。** 同机共享权限的子会话可以做内部演练。正式独立接入用只挂载 Kit、工程和本轮允许材料的独立环境，隔离仓库、其他会话文件、模型历史、答案、测试输入和全局安装。用不可见的标记文件验证隔离，分目录或口头要求不能替代隔离。若环境无法做到，报告里标为内部演练。可信的项目测试模块才允许在 Node 中执行，外来反馈只按数据读取。

### 6.2 证据标准

| 变更 | 主要验证 | 拒绝误判的对照 |
|---|---|---|
| 同契约修复 | 原版重现，已声明目标从失败变成功，保持指定前缀，核对非目标断言和实际行为 | 只改目标为 true、只提高所有跳跃、沿用旧点击 ID 的候选必须被拒 |
| 新增动作、状态或目标 | 先检查[候选可比性](../../../packages/engine/src/playtest/game.ts)。不可直接比较时，两版各跑共同测试并标出差异，新版再跑新增测试 | 加入 dash 后，旧动作仍工作。不能靠删旧测试或预先声明空动作获得通过 |
| 交互时机与数值 | 分开运行固定输入时序与等到就绪再输入的测试。对比接收时机、计数、轨迹和失败样本 | 只在等待后成功，不能据此声称原始输入已修复。试验保持初态、随机状态和时间基准一致 |
| 外观、音效和体验 | 固定核心行为，比较关键事件画面、音频与可玩版本 | 项目发出音效事件不能证明人听见声音。难度、趣味与手感由创作者选择 |

[候选比较器](../../../packages/engine/src/playtest/session.ts)会保护包含第 0 步的前缀。新加初态字段也可能改变它。非目标断言前后相等时可能两边都为假，关键不变量另行显式要求成立。目标字段、角色位置与实际落地应交叉核对，独立验收器不得只读取项目自报的成功标志。脚本发出的逻辑动作要和浏览器真实键盘或指针输入分别测试。

### 6.3 反馈与交接

记录原始反馈文本、构建身份、时间线、反馈 ID、帧 ID、反馈步和验收末步。若反馈在第 40 步、到第 60 步才知道是否落地，明确指定验收末步。只有截至第 40 步的片段时，后续操作标明为补充测试。保留原始选段，禁止改写历史输入后宣称已复现。

V1 由 B 提供工程导出与重建路径，D 在 G4 验证恢复。采纳变更前保留冻结的完整工程包。也可用 `godotai-playtest materialize sample.godotrecord ./restored` 从匹配的完整归档提取游戏快照，配齐同版配置、锁和测试后，在新目录重建。比对源码、构建、产物身份与版本锁，并复跑关键行为。分别测试正确来源、来源缺失和错版。缺少可验证的原始工程时不得声称能回退。读取历史、重放旧版本、恢复可编辑工程和回到某帧分别报告。分享前检查归档、截图、存档和源码范围，只交付必要材料。

V1 不提供在线采纳和数据库回退。V3 接入 Playground 时，使用新环境的归档 ID 重新生成[候选计划](../../../apps/playground/src/playtest-candidate.ts)。要求可靠回退时，调用 `adopt_playtest_candidate` 并传 `requireRollback: true`，提供匹配的完整原档或受控来源。

## 7. 四条工作线与开工判定

**四条线都能开始独立开发，正式联调有依赖顺序。** A 的匹配站点是当前最长的前置任务。下表的新增目录为建议归属，保留现有库边界。

| 线别 | 立即开工 | 等待条件 | 首份可审查交付 |
|---|---|---|---|
| A 分发与环境 | 取得或构建 4.8 站点、`scripts/agent-kit/` 组装器、版本清单、静态 doctor、离线依赖验证 | 真实运行检查要有完整站点与浏览器 | 解压可运行的本地候选、依赖清单、配对与错配报告 |
| B 工程与预览 | `packages/agent-kit/` 薄入口、统一配置、目录模板、check/build、双源 dev 骨架 | 受控握手与可玩验收等待 A。模板与项目锁遵循同一解析结果 | 同源不同入口对照、两个模板、重启与故障演示 |
| C Skill 与 API | 短指南、按模块查询、继承和命名测试、可运行示例 | 随包示例最终定稿依赖 B 的命令，4.8 符号需用 A 的声明复验 | 两种命名查询和一条自行纠错示例 |
| D 独立评测 | 首关任务、冻结用例、错误候选、交接清单、运行预算和证据格式 | 内部演练需 A+B+C 可运行。正式评分另需真隔离 | 正常样例通过、假修复失败的评测器与任务卡 |

主会话先冻结发行清单身份、工程启动配置、模板输出、命令结果与退出码、验收材料边界这五项约定。A 写包和站点，B 写工程和预览，C 写查询与指南，D 保管独立验收用例。共用接口的变更须同步消费方和样例。单次并发受限时由主会话承担一条线或分批复用子会话。

### 7.1 首轮并行任务

每条线提交一个能重复运行的最小验证。先用固定样例对接，真实依赖到位后再跑同样的断言。

1. **A 把安装和引擎构建分开推进。** 在等待 4.8 构建时先交付离线依赖清单、安装验证和旧站点被拒的报告。拿到合格站点后，发布同一份只读候选给 B、C、D。
2. **B 先让所有命令选中同一入口。** 用一份既有主场景又有脚本入口的目录，要求所有命令在配置不变时选中相同入口。切换入口必须改变构建身份。再换目录重跑，覆盖测试清单的相对路径。
3. **C 先完成一次错误恢复。** 从一个按错误命名方式写成的调用开始，仅依靠随包指南找出目标类和正确签名，修改后通过类型检查。切换命名方式并清空缓存后再做一次。
4. **D 先验证验收器自身。** 将第 2 节连续点击的正确与错误样本固化为一对回归测试，要求即使命中 ID 相同也能拒绝漏计。提前准备独立环境并验证隔离。正式任务按第 8 节另行封存。

**首次联调按 Counter、双模板、独立创作的次序进行。** Counter 只需 A 的候选和现有试玩 CLI。B、C 不必等它通过才开发。若站点迟迟未就绪，继续合并不依赖浏览器的工作，保留待测项，不扩大 V1 的功能范围。

### 7.2 合并和放行次序

| 关口 | 必须通过的检查 | 当前判定 |
|---|---|---|
| G0 设计开工 | 目标平台、现有复用点、工作归属、首批模板、验收定义清楚 | **可启动**。本文给出首版默认值 |
| G1 工具独立运行 | 新目录、空缓存、仓库不可见。完成安装与静态 doctor，核对锁和文件摘要。两个底层 CLI 帮助、SDK 导入、转译、SQLite 写读、Chromium 测试页通过。错站点、断依赖和损坏文件被拒 | **部分验证**。现有三包组合成立，统一入口和最终分发物待实现 |
| G2 匹配站点运行 | 4.8 Full/debug 通过 `doctor --smoke`。两模板分别通过 init、context、API 查询、check、build、dev 和工程导出，首个真实操作可见，关闭和重启正常。受控项目另过 play 和 test，从第 0 步建档、截图、输入和重演 | **待匹配站点和实现**。旧 2D 站点不能放行 |
| G3 自主创作 | 独立环境通过隔离检查，新开发会话完成关卡，独立测试方能复现失败、拒绝假修复并验证真正修复 | **待 G1、G2、随包指南和隔离环境** |
| G4 独立交接 | 另一隔离环境中无仓库与前文，接手会话用 B 的导出包重建、续改并通过新旧行为检查。D 复核旧版恢复和错版拒绝 | **待 G3 与可重建交付物**。V1 完成以此为准 |

如果核心能力尚未通过，保留已通过的局部结论，返回负责该能力的工作线。开发工具自测失败时先排除站点、入口、依赖和评测器缺陷，再归因给模型。不得用近似环境、未执行的步骤或人工修补后的结果填充正式通过记录。

## 8. 首次实战验收

### 8.1 一关游戏和两轮变化

| 任务 | 给子会话的需求 | 独立验收依据 |
|---|---|---|
| 首创 | 做一关可左右移动、跳跃、收集金币、触碰陷阱死亡、重开和抵达终点的平台游戏 | 新浏览器从正式入口按键后实际位移，收集仅计一次，死亡后可继续，抵达终点才结算。检查显示、实际节点变化和业务结果 |
| 修复 | 首版冻结后提交一条可复现的反馈。若暂无自然缺陷，使用明确标注的故障副本，例如重开后本局金币未清零 | 在旧构建复现，修复后重跑，检查金币可重新收集且通关仍可用。真实发现与故障注入分别统计。未声明旧目标时按共同玩法测试处理 |
| 换人续改 | 交付工程后再揭晓需求。新增二段跳和隐藏奖励区，普通跳跃高度不变，普通路线保留 | 独立重建。核对第一跳轨迹、必须实际落在奖励平台、禁止第三次空中起跳、落地后恢复次数。至少连续做两轮起跳，重跑旧关的收集、死亡和重开 |
| 交还 | 将修改后的工程交给验收方，在另一目录重新运行，说明能恢复到哪一版 | 比对版本锁、启动入口和行为，分别记录能否查看、重跑、编辑与回退。保留失败用例、候选和上次通过的版本 |

以上是公开的评审样例。**正式盲测另选同等复杂度的变体**，在发任务前固定可见需求、原始输入、留出输入、断言容差、模型配置、时间与工具预算。不能把本文的完整验收答案放进参与评测的模板、Skill、示例或聊天历史。验收器要能拒绝至少两种已知的错误实现，且让正常实现通过。若验收器本身出错，标记该轮无效，修复后新建轮次。

### 8.2 每次任务的结果

每次尝试有独立记录。记录任务、环境和 Kit 身份、是否真正隔离、角色、开始与结束时间、工具失败与重试、人工干预、源码及构建身份、各关口结果和证据相对路径。模型用量不可得时留空。首个可玩时间从发出需求到第一次确认有效交互，环境准备耗时单列。启动失败也计入尝试总数，未到达的阶段标为未测。

V1 的最低实证是一组完整、可重建、无人工改代码的创作、修复和换人续改记录，以及配套正反例。独立验收完成前禁止自动采纳。采纳前冻结上一个可回退的工程版本，采纳后另存新版本。单次成功只证明过程可行。后续固定任务、模型和预算做配对复测，记录失败阶段、首次可玩耗时、主动修复次数和旧行为保留情况，再确定成功率目标。

## 9. 与初稿的差异及后续投入

以下按八个实施方向重组前期讨论。每项都标出负责验证的工作线和能够作出结论的最早关口。

| 方向与首个验证点 | 初稿想法 | 本次修订 | 取舍依据 |
|---|---|---|---|
| 子会话编程 · D / G3 | 先铺开一组 Agent 功能 | 子会话直接编程，先交付可搬迁的开发包和一条跨会话工作流 | 当前 Codex 已能承担规划、实现、测试、评审 |
| 独立安装 · A / G1 | 本地安装包加引擎 | 明确生产依赖、宿主前置条件、清单锁和分层预检 | 三个 tgz 无法在空缓存下独立安装，错版站点仍可能通过部分检查 |
| 模板与入口 · B / G2 | 模板直接复制为工程 | 保留原始启动方式和模板组装依赖，区分普通项目与受控项目 | 能编译的主场景也可能跳过业务入口 |
| 命令与产物 · B / G2 | 统一命令覆盖所有能力 | V1 只新增高频入口，复用原有高级试玩命令。交付限工程与开发产物 | 先解决重复配置和错误归属，控制首版实现量 |
| 浏览器预览 · B / G2 | 通用运行预览 | SDK 双源预览、手动重建、明示重启，分离录制与玩家分享 | 普通项目无受控初态，初态玩家包还会含源码及 KV |
| 开发知识 · C / G2 | 文档加 API 检索 | 按已校验声明、模块和命名配置查询，IR 可选 | 其他模块的同名方法会误导 Agent |
| 修复评测 · D / G3 | 试玩通过即修复 | 分开验证交互效果、严格修复、玩法扩展与体验，先用假修复验证验收器 | 单项命中或项目自报成功会漏掉真实失败 |
| 迁移交接 · B、D / G4 | 新建子会话即独立验证 | 区分内部演练与隔离评测，V1 提前纳入最小交接 | 共享磁盘和本地归档 ID 影响独立性与可搬迁性 |

**后续阶段按实测问题启动。**

- **V2 自主调试与连续试玩。** 先统计冷启动、重演和观察耗时。如果频繁重启占主要时间，优先开发常驻 Live、会话所有权、操作查询和组合观察。验收切换运行、超时不重复输入、失焦和退出清理。
- **V3 持续修改与反馈。** 从 V1 的一次交接扩展到多轮版本管理、反馈片段、验收计划和可靠回退。以新增动作、过期反馈、缺失原档和错版原档作为负例。保留当前候选比较的严格语义。
- **V4 玩法实验和内容创作。** 用平台跳跃的操作窗口和三消的动画就绪时机验证第二品类。固定实际初态、随机状态、时钟和输入。比较原始操作与等待就绪两类结果。三消示例需先补受控接入或单独采集证据。两种游戏反复需要同样能力再抽通用 SDK，最终手感由真人选择。

**首个集成目标**是从隔离消费目录启动原生 Counter，确认第 0 步计数为 0、首个动作只增加一次、重演通过、退出干净。它通过后立即接入真实平台关卡。若 Counter 失败，先排查站点资格、依赖、入口和握手，避免用复杂游戏排查基础环境。

## 附录　复核与后续运行命令

### A. 本轮执行过的源码构建与定向测试

使用 Bash、仓库指定 pnpm 和已安装依赖。评审使用干净的提交快照及本地依赖副本，未带入仓库现存的 dist。命令中的结果目录须为新目录。

```bash
set -euo pipefail
pnpm --filter @godot-js/jsb-runtime run build
pnpm --filter '@godot-js/react-browser...' run build
mkdir -p work
OUT=$(mktemp -d work/agent-kit-review.XXXXXX)
node scripts/build-playtest-kit.mjs --out "$OUT/kit"
node --test --test-concurrency=2 \
  packages/project-tools/test/{environment,browser-artifact,runtime-entry}.test.mjs \
  packages/engine/test/{playtest,playtest-input-validation,playtest-input-lifecycle,live-store,release-adapter}.test.mjs \
  scripts/jsb.react-browser/test/engine-api.test.mjs \
  apps/playground/scripts/playground-api.test.mjs
```

这组命令编译并测试现有模块。生成的 `$OUT/kit` 仍需安装依赖。三个包的独立消费可参考[现有打包测试](../../../packages/project-tools/test/fixtures/packed-consumer.mjs)与[试玩包验证](../../../scripts/test/store-parity.mjs)。本轮安装对照使用 Linux x64 下的 esbuild 及平台包、SQLite WASM、fflate、jpeg-js、Playwright、playwright-core、spark-md5 和 TypeScript。九个依赖的数量是本次版本的事实，后续依赖按锁文件解析。

### B. 获得合格站点后执行的实机验证

按 [Godot 4.8 构建说明](../../godot-4.8.zh-CN.md)准备固定的上游源码、官方 4.8 资源导入与导出工具和构建环境，先完成其中的依赖安装与 `pnpm build`。完整 3D 示例的默认命令用的是 release，**本方案明确改用 `template_debug`**。使用已封装且通过预检的同批站点可跳过编译。以下为后续命令，本轮未执行。发布侧的 packed 测试会安装依赖，单独在允许取依赖的环境运行。G1 的无外网验证另做。

```bash
set -euo pipefail
: "${SOURCE:?Godot 4.8 source}" "${GODOT_IMPORTER:?Godot 4.8 editor}"
mkdir -p work
RUN=$(mktemp -d "$PWD/work/agent-kit-full.XXXXXX")
node scripts/test/build-browser-engine.mjs --godot-source "$SOURCE" \
  --build-dir "$RUN/engine" --out "$RUN/full.json" --target template_debug \
  --profile full-engine-v1 --execution-model window --jobs 4
GODOT_SOURCE="$SOURCE" GODOT="$GODOT_IMPORTER" GODOT_IMPORTER="$GODOT_IMPORTER" \
  node apps/playground/scripts/build.mjs --engine-report "$RUN/full.json" \
  --profile full-engine-v1 --target template_debug --execution-model window \
  --work-dir "$RUN/build" --out "$RUN/site"
FULL="$RUN/site"
pnpm test:store-parity full --site "$FULL" --out "$RUN/full" --suite release
pnpm test:store-parity packed --site "$FULL" --full-results "$RUN/full" --out "$RUN/packed"
```

在隔离的消费目录中把 `FULL`、`PLAY`、`EX` 和 `BROWSER_EXECUTABLE` 分别设为匹配站点、已安装的 godotai-playtest 可执行文件、包内 examples 目录和 Chromium 路径。执行下列流程并解析 JSON 对照，单凭进程退出不足以完成验收。

```bash
set -euo pipefail
: "${FULL:?}" "${PLAY:?}" "${EX:?}" "${BROWSER_EXECUTABLE:?}"
export BROWSER_EXECUTABLE
mkdir -p work
R=$(mktemp -d work/agent-kit-smoke.XXXXXX)
A="$R/counter.godotrecord"
"$PLAY" create "$FULL/playtest/native-template.json" --site "$FULL" --out "$A"
"$PLAY" frame query "$A" --step 0 --field /count
"$PLAY" frame screenshot "$A" --step 0 --out "$R/initial.png"
"$PLAY" step "$A" --expect-head 0 --input "$EX/counter.json"
"$PLAY" frame query "$A" --step 2 --field /count
"$PLAY" frame query "$A" --step 0 --field /count
"$PLAY" verify "$A"
```

要求查询顺序为 **0 → 1 → 0**，每次字段均存在，截图可解码、对应初态帧，随包 `counter.json` 的按下动作在第 1 步达到条件，松开动作提交至第 2 步，重演通过。再用过期的 `--expect-head 0` 尝试写入，必须被拒且归档不变。另按[初态观察](../initial-frame-observation-v3.zh-CN.md)、[试玩手册](../../playtest.zh-CN.md)和 [V9 回归](../agent-game-runtime-v9.zh-CN.md)复核受影响路径。最后执行第 8 节创作与交接验收。浏览器自测、仓库打包测试和独立 Agent 验收的结果分开归档。
