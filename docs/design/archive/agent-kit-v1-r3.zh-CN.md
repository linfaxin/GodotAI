# GodotAI Agent Kit V1 开发与验收方案

> 历史评审稿。当前实现范围见 [R5](../agent-kit-v1-r5.zh-CN.md)，构建与试玩见[使用指南](../../../scripts/agent-kit/README.md)。

**R3 独立评审修订版**　工程基线 [dee3a763](https://github.com/linfaxin/GodotAI/tree/dee3a763863f48dbea1d6b106e4a5fa87697c3f7)　首发目标 Linux x86_64

**建议批准 V1 四条线并行开工。** 分发、工程与预览、开发指南与 API、独立评测均有可独立交付的第一项任务。先冻结第 4 节的工程输入和第 6 节的交接规则。第一个联调目标是在隔离消费目录里启动并重演 Counter。当前缺匹配的 Godot 4.8 Full/debug 站点，真实游戏验收尚未开始。V2–V4 按 V1 的实测瓶颈再立项。

## 本轮修订与开工条件

| 优先级 | R2 中的风险 | R3 的处理与负责人 | 最晚验证点 |
|---|---|---|---|
| P0 | 从仓库根执行附录会被引擎构建器拒绝 | A 把构建树移到两份源码之外，先核上游提交、工具和版本。也可直接验证合格的预构建站点 | A 自建前 |
| P0 | 误放在游戏目录的本地文件可能进入 PCK，构建和试玩的文件集还会不同 | B 在打包前检查内容，冻结同一份输入，脏目录不得发布新产物 | G2 |
| P0 | 单条反馈片段仍可能携带整个项目 | D 按角色生成反馈摘要，私有原档和隐藏测试由验收方保管。用标记文件检查泄漏 | G3 |
| P1 | 摘要正确的工具也可能无法执行 | A 核对文件类型、链接目标和执行位，在只读的新路径直接调用 | G1 |
| P1 | 脚本缺少 `start` 仍能打包，底层失败结果分散在不同输出流 | B 检查入口并归一化诊断。C 用真实错误验证纠错指南 | G2 |
| P1 | 能提取归档和恢复可编辑工程容易混为一谈 | B 导出完整工程，D 独立保留清单和锁，接手人先复建再修改 | G4 |

P0 在对应步骤执行前必须解决，P1 列入该关口的必要检查。表中是新方案规定的工作，相关实现仍待开发。文中 `godotai` 为拟新增入口，`godotjs`、`godotai-playtest` 及所引用的 SDK 为现有能力。第 2 节区分本轮和前次证据，第 7 节给出开工任务，第 8 节给出验收任务。

## 1. 产品承诺和首版边界

**用一次交接定义成功。** 给一个没有引擎仓库的全新 Codex 子会话一份本地开发包和一段需求，它能做出一关可操作的 2D 游戏。原开发会话先根据独立反馈修复一处问题。再将工程交给另一个没有聊天记录的子会话，后者能在新路径重建、扩展玩法，保住原有行为，并交回可继续编辑的工程。开发者无需手改游戏代码。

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

三个子会话分别复核了分发、游戏工程和独立验收。主会话检查源码版本、工具链、工程输入差异和两个 CLI 的输出。所有评审会话均可访问仓库。这些实验可验证设计假设，不能用来计算隔离环境下的创作成功率。

### 2.1 本轮新增实验

| 验证对象 | 实际操作和结果 | 证据边界 |
|---|---|---|
| A · 构建前置 | 用本机上游源码调用[引擎构建器](../../../scripts/test/build-browser-engine.mjs)。仓库内的构建目录触发 `E_BROWSER_BUILD_DIR`，换到仓库外后才暴露上游为 `4.6.1.stable` | 在版本检查处停止，未编译引擎。默认 Godot 编辑器为 4.6.3，当前 PATH 未找到 scons、emcc |
| A · 开发包搬迁 | 把安装好的依赖树移到含中文、空格及 `#` 的只读路径，清空环境。7 个链接均指向包内。SDK 导入、esbuild、Node SQLite 写读、Chromium 测试页、离线读取归档均成功。去掉入口执行位后摘要未变，直接启动退出 126 | 对照对象为实验依赖树。仅离线归档读取另有限制文件访问范围，整机隔离未验证 |
| A · 防止重复提交 | 迁移后的 CLI 对第 2 步的样本使用过期的 `--expect-head 0`。退出 1，返回 `E_PLAYTEST_HEAD_CHANGED`，文件摘要未改变 | 用已有样本验证冲突拒绝，未在浏览器中重新录制 |
| B · 干净工程 | Store Jump 在两个新目录重建，其中一个含中文与空格。另从同一份文件按 Schema 4 生成 JSON 后重建。三组 PCK、清单和回执与原件逐字节相同。PCK SHA-256 前八位为 `30225e62` | 同机、同工具、同一 4.6.1 对照站点。JSON 由快照模拟，无跨机或实机结论 |
| B · 误放文件 | 把两份无敏感内容的标记写入 `game/.env` 和 `game/probe.godotrecord`。两者均出现在 PCK。正常构建源码摘要为 `e936c2c9`，试玩准备跳过录制却仍保留 `.env`，摘要为 `a27cc427` | 在工程副本中检查文件，不涉及用户密钥。见[目录读取](../../../packages/project-tools/src/node/compiler.ts)和[试玩准备](../../../scripts/playtest-run.mjs) |
| D · 可编辑性 | 用真实 CLI 对 4 份合成归档执行 `validatePortable` 和 `materialize`。均提取 7 项资产，均无 `game/`、工程锁或测试。空对象在项目解析时触发 `E_PROJECT_SCHEMA`。两份合法项目的模拟构建头相同，源码摘要却不同 | 验证归档结构和项目解析的边界，不代表正常录制会生成错误头。见[提取逻辑](../../../scripts/playtest-record-output.mjs) |
| D · 片段可见性 | 选用 `feedbackScope: "single"`，保留重演前缀，只取一步。片段仍含完整项目标记，源码摘要与原档一致 | [片段导出](../../../packages/engine/src/playtest/archive.ts)会复制项目，反馈条数不能约束源码可见性 |

主会话另用原生样例调用 `prepareNodeProject`，对照普通编译和试玩的文件选择。目录干净或录制在工程外时，两条路径的源码摘要都为 `6b1d721c`。把同一份测试录制移入 `game/` 后，普通编译变为 `82dde572`，试玩仍为 `6b1d721c`。两种模板复现了同类差异。

### 2.2 主会话对入口和报错的复核

调用安装后的 `godotjs` 对六个目录各执行一次 `check` 与 `build`，共 12 次。下表记录底层实际退出码，采用同一旧站点。这里刻意加入错误，不能把 12 次调用计作 12 项成功验收。

| 输入 | check / build | 可复核现象 |
|---|---|---|
| 原生样例、完整的 Store Jump | 各 0 / 0 | 同一输入检查与构建的源码摘要一致 |
| 给 number 赋字符串 | 1 / 1 | check 从标准输出返回 TS2322，build 在标准错误返回 `E_COMPILE` 和 TS2322 |
| 指定不存在的入口文件 | 1 / 1 | 两者都从标准错误返回 `E_PROJECT_LAUNCH` |
| 入口文件只导出 `empty` | 0 / 0 | 生成了 1,183,424 字节的 PCK，未发现缺少 `start` |
| 原生工程内多一份模拟录制 | 0 / 0 | 底层命令接受了该文件。Kit 必须在此之前检查 |

另在 Node VM 中执行[实际生成的启动代码](../../../packages/project-tools/src/runtime-entry.ts)，替换 Godot 节点和宿主。正常入口进入 ready，缺少 `start` 和导出数字各触发一次入口错误，返回 42 触发清理函数约定错误。该验证覆盖启动代码的判断分支，未启动 Godot。

附录 C 的 JSON 检查脚本用合成回执单独复测，1 组正常回执通过，7 组分别包含计数不变、字段缺失、历史变化、步数错误、截图错帧、产物不符或重演失败的回执均被拒绝。末尾的过期写入检查另用迁移后的实际 CLI 和已有测试归档复跑通过。完整的 Counter 浏览器流程仍待匹配站点。

### 2.3 前次评审的基础证据

| 检查 | 前次结果 | 对方案的影响 |
|---|---|---|
| A · 本地分发 | 从当前源码打包 Engine、Project Tools 和 Playtest。空 npm 缓存离线只装三个包，因 `@sqlite.org/sqlite-wasm` 报 `ENOTCACHED`。人工重包依赖还出现过两个 CLI 帮助能用、Playwright 动态加载缺文件的情况 | 完整交付必须检查平台依赖、真实导入、浏览器启动和业务操作 |
| A · 站点交叉配对 | 两套 `engine-release.json` 与 `manifest.json` 做四种组合。两组原配通过 `prepareWorkerRelease`，两组错配均报 `E_WORKER_RELEASE_SITE`。原配仍是 4.6.1、`engine-2d-v1`，缺少 GameProbe、Input Script | 配对通过只说明文件一致。还要核对版本、配置、ABI 和运行结果 |
| B · 目录与预览 | 当前源码转译后的工具在旧站点上构建原生目录成功。React 默认示例不指定入口报 `E_PROJECT_LAUNCH`，显式指定 `src/start.ts` 成功。沿用 PCK 清单的 generation 时，两份产物身份均匹配。改 generation 报 `E_ARTIFACT_GENERATION`，改一个 PCK 字节均报 `E_ARTIFACT_PACK_HASH` | 启动方式纳入工程配置，预览读取真实构建清单。旧站点上能打包无法证明 4.8 可运行 |
| C · 开发知识 | 用旧站点的两套已校验声明查询 `CharacterBody2D`，同一原生方法的公开名分别为 `move_and_slide`、`moveAndSlide`。`test_move` 在父类 `PhysicsBody2D`。snake 包的其他模块中也出现 camel 拼写 | 索引按模块和继承解析，禁止全文搜索后直接推荐。4.8 需重新验证 |
| D · 测试反例 | 用真实录制脚本、项目测试、SQLite 和候选计划，模拟浏览器派发与重演成功。连续点击，错误实现沿用旧命中 ID，计数为 1、1。只查命中仍成功，加入末帧计数应为 2 后失败。正常实现 1、2 两项都通过 | 测试必须覆盖业务效果，留出用例独立保管。模拟结果不能替代浏览器实测 |
| D · 反馈交接 | 固定反馈和时间线，仅变更本地 archiveId，计划摘要改变。反馈早于验收末步且未显式指定目标步时，计划被拒 | 跨机器重新定位、核验与生成计划。旧计划号和旧回退状态都不能直接继承 |

### 2.4 前次源码构建与定向测试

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

### 3.2 安装完整性

A 为每个条目记录相对路径、类型和必要权限。普通文件记大小和内容摘要，链接记相对目标、解析后位置。拒绝外指、悬空、循环链接和缺失执行位。消费端解压后将目录设为只读再验证，缓存与临时目录定位到包外。先校验来自发布者的外层摘要，再调用真实入口和依赖的本机二进制。仅在同一目录里重算一份摘要无法确认来源。

G1 的正常用例使用含空格、中文和 `#` 的新路径，从工程目录调用包内命令。负例分别移除执行位、断开一条链接、删除平台依赖、替换不配对的站点文件。若入口自身无法执行，外层验收脚本记录系统错误和路径，避免依赖已失效的 doctor 给出结果。

### 3.3 分层预检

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

### 4.2 一次操作只使用一份输入

B 在所有读取工程的命令前执行同一套规则。输出和临时快照都放在 `game/` 外。用户可从报告看到具体文件和处理建议，工具不自动删除或挪动用户文件。

1. 解析工程根、配置和实际入口，列出游戏文件。检查路径越界、符号链接、录制及其伴随目录、`.godotai/`、已生成的 PCK 和已知本机配置，如 `.env`、`.env.*`、`.npmrc`。遇到这些文件，停止本次发布并给出相对路径，禁止打印内容。保留编译器对导入缓存、资源和声明的选择语义。
2. 对通过检查的文件按相对路径与字节冻结到本次独立快照。快照封闭后，复核源目录相对路径列表和每个文件的内容摘要，覆盖捕获期间同名文件被原地改写的情况。发现变化则丢弃本轮候选并重新捕获。对已有 JSON 工程检查 `files` 和启动信息，禁止额外叠加目录入口。
3. 同轮检查、构建、预览、受控录制和测试均指向该快照。测试清单的输入和存档路径按第 4.1 节换算，项目指向冻结副本。不同命令或不同轮次重新计算输入身份，先核对各阶段真实返回的 `sourceHash` 和启动配置，再复用先前结果。底层操作没有返回某个身份时，用实际构建清单或归档关联，关联失败标为证据不足。
4. 工程导出另有一份明确的文件清单，包含对应版本的游戏快照、配置、锁、公开测试、所需的输入样本、项目说明和设计资料。历史录制与反馈只在需要时单独交付。导出前审查额外文件、历史数据和意外敏感内容，路径检查无法识别写进任意源码的秘密。

验收用一组固定对照。干净目录全部通过，录制位于 `game/` 外时构建身份保持不变，误放标记文件时 Kit 在调用编译器前失败。移走标记后恢复原身份。检查缓存、产物和公开报告均未写入标记值。多次操作交错时只发布通过检查的快照，并保留上一个可玩版本。

### 4.3 拟新增的最小操作面

| 命令 | 成功应交付的结果 | 对接方式 |
|---|---|---|
| `doctor [--smoke]` | 机器、包、站点和实机分项结果 | 第 3 节。未执行的检查显示未测 |
| `init DIR --template NAME` | 完整工程、锁和本项目指南 | 仅向新目录发布，失败不覆盖用户文件 |
| `context` | 真实入口、主要源码、规则、测试、发行身份与已知能力 | 标注配置声明和实测结果的区别 |
| `api search / describe` | 当前目标的可用符号、签名、定义类和来源 | 第 5 节。最少支持单类、方法和继承查找 |
| `check` | 类型诊断和源码摘要 | `godotjs check`。底层检查路径和类型。Kit 另报脚本导出核验结果 |
| `build` | PCK、清单、回执和构建身份 | `godotjs build`。资源、打包、启动分别报告 |
| `dev` | 本机预览地址、构建与运行标识、诊断、关闭回执 | 第 5 节。进程前台运行，支持显式重建与重启 |
| `play create / record / verify` | 归档、目标时间线、已提交步和核验结果 | 包装现有试玩 CLI。步进、分支、截图等先保留原入口 |
| `test` | 每项业务检查、失败帧、归档和重演结论 | 复用 `godotai-playtest test` 和 `suite` |
| `export --target project` | 可编辑目录或压缩包、文件清单、版本锁与重建说明 | 排除缓存、密钥、历史存档和录制，另按授权分享测试材料。另附单 PCK 可选 |

对脚本项目按[工程启动约定](../../../packages/project-tools/src/build-plan.ts)核对路径，再用与工程一致的 TypeScript 程序解析模块导出，跟随别名与重新导出。对明确缺失、仅有类型或不可调用的 `start` 报错。静态类型不足以证明可调用时报告待运行验证。场景入口不套用脚本规则。启动代码还需验证返回值为 void 或清理函数，异步入口检查其最终结果。首次调用失败时归属启动阶段，保留诊断，禁止把生成 PCK 记成游戏可用。

[底层 CLI](../../../packages/project-tools/src/node/cli.ts)的标准输出和标准错误都可能承载结构化失败。包装器分别捕获两路，按操作解析结果，记录原始退出码、信号和诊断位置。进程异常、结果缺失或自相矛盾时给出明确失败。原始日志保留在本机，公开报告只摘取允许分享的字段。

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
| 接手 | 另一个全新会话 | 先只给完整工程和匹配 Kit，重建、验证旧版并冻结结果后再给新需求 | 重新构建的版本、旧行为结果、新行为结果 |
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

### 6.3 反馈与可见范围

记录原始反馈文本、构建身份、时间线、反馈 ID、帧 ID、反馈步和验收末步。若反馈在第 40 步、到第 60 步才知道是否落地，明确指定验收末步。只有截至第 40 步的片段时，后续操作标明为补充测试。保留原始选段，禁止改写历史输入后宣称已复现。

**开发方默认接收反馈摘要。** D 从原档独立生成一份数据文件，字段限于问题描述、公开构建标识、获准公开的复现动作、观察步、期望与实际结果。针对隐藏输入只发送可公开的最小复现。原始时间线、可回放前缀、私有断言和评分结果由 D 保管。若为排错确需提供归档，应先检查源码、初始存档、画面和历史操作的可见范围。含有已公开答案的关卡不再用作同一轮的隐藏评测。

交付前将仅供验收方读取的标记置于独立试验材料中，扫描开发方能拿到的工程、包、报告、日志和归档。对容器格式实际解析后检查，禁止仅搜索压缩文件的表层字节。以一份能从片段中读回标记的样本校验扫描是否有效。泄漏则停止分发、替换测试并重新建轮。

### 6.4 可编辑交接和恢复

| 材料 | 能证明什么 | G4 的处理 |
|---|---|---|
| 可查看的回放、截图或单 PCK | 有历史证据或可供匹配宿主加载的产物 | 只能用于复核，不能作为工程交付 |
| `materialize` 得到的 `project.json` | 可尝试解析项目快照，未必有配套规则、配置、锁或测试 | 可单独重建复核，记录结果 |
| B 导出的完整工程和 D 独立冻结的清单 | 可检查文件、启动配置、版本锁及旧行为 | 作为交接的正式输入，仍须重建、运行与续改 |

1. **先保留旧版。** B 在采纳前导出完整工程。D 在开发者不可修改的位置保留文件清单、版本锁、入口、输入和对应构建回执。导出包缺锁、版本不符、文件缺失或多出未选中材料时，拒绝交接。
2. **先还原再改动。** 新会话在无仓库的新目录中解包。对固定工具链和同一输入，核对 `sourceHash`、启动方式、`buildKey`、`artifactId`、PCK 摘要及对应 `generation`。差异须解释并重验，不能覆盖原基线。跨环境另记运行 ID、本地归档 ID 和计划摘要。不得拿旧运行的回执给新运行签字。
3. **续改和恢复分别测试。** 原版玩法通过后冻结重建结果，再揭晓新需求。修改后复跑新旧用例。在另一目录恢复旧版并运行旧用例，记录可查看、可运行、可继续编辑和可恢复四项结果。缺源码、错版本及缺锁分别作为反例。
4. **归档恢复是补充路径。** `godotai-playtest materialize sample.godotrecord ./restored` 提取到新目录。用 `godotjs build --project ./restored/project.json --release "$FULL/engine-release.json" --output ./restored-check.pck` 做独立复建，按 JSON 内置启动方式运行。不得把整个提取目录当作工程根，也不加 `--entry`。要回到可编辑目录，另行校验和还原文件、启动配置、锁与公开测试，并通过相同检查。仅凭归档头和提取成功不能判定可恢复。

V1 不提供在线采纳和数据库回退。V3 接入 Playground 时，使用新环境的归档 ID 重新生成[候选计划](../../../apps/playground/src/playtest-candidate.ts)。要求可靠回退时，调用 `adopt_playtest_candidate` 并传 `requireRollback: true`，提供匹配的完整原档或受控来源。

## 7. 四条工作线与开工判定

**四条线都能开始独立开发，正式联调有依赖顺序。** A 负责打通 4.8 站点，D 同期准备隔离环境。下表的新增目录为建议归属，保留现有库边界。

| 线别 | 立即开工 | 等待条件 | 首份可审查交付 |
|---|---|---|---|
| A 分发与环境 | 取得或构建 4.8 站点、`scripts/agent-kit/` 组装器、版本清单、静态 doctor、离线依赖验证 | 真实运行检查要有完整站点与浏览器 | 解压可运行的本地候选、依赖清单、配对与错配报告 |
| B 工程与预览 | `packages/agent-kit/` 薄入口、统一配置、目录模板、check/build、双源 dev 骨架 | 受控握手与可玩验收等待 A。模板与项目锁遵循同一解析结果 | 同源不同入口对照、两个模板、重启与故障演示 |
| C Skill 与 API | 短指南、按模块查询、继承和命名测试、可运行示例 | 随包示例最终定稿依赖 B 的命令，4.8 符号需用 A 的声明复验 | 两种命名查询和一条自行纠错示例 |
| D 独立评测 | 首关任务、冻结用例、错误候选、交接清单、运行预算和证据格式 | 内部演练需 A+B+C 可运行。正式评分另需真隔离 | 正常样例通过、假修复失败的评测器与任务卡 |

主会话先冻结发行清单身份、工程启动配置、模板输出、命令结果与退出码、验收材料边界这五项约定。A 写包和站点，B 写工程和预览，C 写查询与指南，D 保管独立验收用例。共用接口的变更须同步消费方和样例。在主会话加三个子会话的安排下，主会话先负责 C 与集成协调，三个子会话分别负责 A、B、D。正式首创和接手另开不继承历史的新会话。

**首批合并顺序。** 先合并共享配置、命令结果和最小正反样例。A 与 B 分别交付能独立执行的安装验证和输入检查。C 基于已确定的字段编写最短示例，D 把公开对照样本接入验证脚本。随后合并双模板与浏览器运行，最后用冻结的同一版 Kit 做独立交接。工具或模板发生变化时，重新生成包身份，只复用能证明不受影响的历史证据。

### 7.1 首轮并行任务

每条线提交一个能重复运行的最小验证。先用固定样例对接，真实依赖到位后再跑同样的断言。

1. **A 把安装和引擎构建分开推进。** 先查是否有同一批次、来源可核的现成站点。没有则按附录 B 准备独立的构建机。同步交付离线依赖清单、解压后入口验证和旧站点被拒的报告。拿到合格站点后，发布同一份只读候选给 B、C、D。
2. **B 先固定文件集和入口。** 加入误放文件、入口不存在、缺导出和无效导出四个反例。 用一份既有主场景又有脚本入口的目录，要求所有命令在配置不变时选中相同入口。切换入口必须改变构建身份。再换目录重跑，覆盖测试清单的相对路径。
3. **C 先完成一次错误恢复。** 从一个按错误命名方式写成的调用开始，仅依靠随包指南找出目标类和正确签名，修改后通过类型检查。切换命名方式并清空缓存后再做一次。
4. **D 先验证验收器自身。** 将第 2 节连续点击的正确与错误样本固化为一对回归测试，要求即使命中 ID 相同也能拒绝漏计。提前准备独立环境，用片段泄漏反例和不可见标记验证隔离。正式任务按第 8 节另行封存。

**首次联调按 Counter、双模板、独立创作的次序进行。** Counter 只需 A 的合格站点、已装配的试玩 CLI 和浏览器。B、C 不必等它通过才开发。若站点迟迟未就绪，继续合并不依赖浏览器的工作，保留待测项，不扩大 V1 的功能范围。

### 7.2 合并和放行次序

| 关口 | 必须通过的检查 | 当前判定 |
|---|---|---|
| G0 设计开工 | 目标平台、现有复用点、工作归属、首批模板、验收定义清楚 | **可启动**。本文给出首版默认值 |
| G1 工具独立运行 | 新目录、空缓存、仓库不可见。完成安装与静态 doctor，核对锁、文件类型、摘要、执行位及链接，在搬迁后的只读包中实调入口。两个底层 CLI 帮助、SDK 导入、转译、SQLite 写读、Chromium 测试页通过。错站点、断依赖和损坏文件被拒 | **部分验证**。现有三包组合成立，统一入口和最终分发物待实现 |
| G2 匹配站点运行 | 4.8 Full/debug 通过 `doctor --smoke`。误放文件和失效入口被拦截，诊断能准确定位。两模板分别通过 init、context、API 查询、check、build、dev 和工程导出，首个真实操作可见，关闭和重启正常。受控项目另过 play 和 test，从第 0 步建档、截图、输入和重演 | **待匹配站点和实现**。旧 2D 站点不能放行 |
| G3 自主创作 | 独立环境通过隔离检查，角色材料通过泄漏检查，新开发会话完成关卡，独立测试方能复现失败、拒绝假修复并验证真正修复 | **待 G1、G2、随包指南和隔离环境** |
| G4 独立交接 | 另一隔离环境中无仓库与前文，接手会话用 B 的导出包重建、续改并通过新旧行为检查。D 复核旧版恢复并验证缺锁、错版、仅有片段均被拒 | **待 G3 与可重建交付物**。V1 完成以此为准 |

如果核心能力尚未通过，保留已通过的局部结论，返回负责该能力的工作线。开发工具自测失败时先排除站点、入口、依赖和评测器缺陷，再归因给模型。不得用近似环境、未执行的步骤或人工修补后的结果填充正式通过记录。

## 8. 首次实战验收

### 8.1 一关游戏和两轮变化

| 任务 | 给子会话的需求 | 独立验收依据 |
|---|---|---|
| 首创 | 做一关可左右移动、跳跃、收集金币、触碰陷阱死亡、重开和抵达终点的平台游戏 | 新浏览器从正式入口按键后实际位移，收集仅计一次，死亡后可继续，抵达终点才结算。检查显示、实际节点变化和业务结果 |
| 修复 | 首版冻结后提交一条可复现的反馈。若暂无自然缺陷，使用明确标注的故障副本，例如重开后本局金币未清零 | 在旧构建复现，修复后重跑，检查金币可重新收集且通关仍可用。真实发现与故障注入分别统计。未声明旧目标时按共同玩法测试处理 |
| 换人续改 | 旧版重建通过且证据冻结后，揭晓续改需求。新增二段跳和隐藏奖励区，普通跳跃高度不变，普通路线保留 | 独立重建。核对第一跳轨迹、必须实际落在奖励平台、每次离地只允许再跳一次、落地后恢复次数。至少连续做两轮起跳，重跑旧关的收集、死亡和重开 |
| 交还 | 将修改后的工程交给验收方，在另一目录重新运行，说明能恢复到哪一版 | 比对版本锁、启动入口和行为，分别记录能否查看、重跑、编辑与回退。保留失败用例、候选和上次通过的版本 |

以上是公开的评审样例。**正式盲测另选同等复杂度的变体**，在发任务前固定可见需求、原始输入、留出输入、断言容差、模型配置、时间与工具预算。不能把本文的完整验收答案放进参与评测的模板、Skill、示例或聊天历史。验收器要能拒绝至少两种已知的错误实现，且让正常实现通过。若验收器本身出错，标记该轮无效，修复后新建轮次。

### 8.2 每次任务的结果

对单轮任务冻结最大用时、允许的重试次数与可用工具。首次试跑先记录实际用时，正式轮开始前由主会话根据试跑数据写入预算。预算耗尽则本次失败，保留当前证据。环境故障与验收器失效单列原因，按预先约定统计，不用成功补跑覆盖失败。

每次尝试有独立记录。记录任务、环境和 Kit 身份、是否真正隔离、角色、开始与结束时间、工具失败与重试、人工干预、源码及构建身份、各关口结果和证据相对路径。模型用量不可得时留空。首个可玩时间从发出需求到第一次确认有效交互，环境准备耗时单列。启动失败也计入尝试总数，未到达的阶段标为未测。

V1 的最低实证是一组完整、可重建、无人工改代码的创作、修复和换人续改记录，以及配套正反例。独立验收完成前禁止自动采纳。采纳前冻结上一个可回退的工程版本，采纳后另存新版本。单次成功只证明过程可行。后续固定任务、模型和预算做配对复测，记录失败阶段、首次可玩耗时、主动修复次数和旧行为保留情况，再确定成功率目标。

## 9. 八个方向与后续投入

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

### A. 前次执行过的源码构建与定向测试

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

这组命令编译并测试现有模块。生成的 `$OUT/kit` 仍需安装依赖。三个包的独立消费可参考[现有打包测试](../../../packages/project-tools/test/fixtures/packed-consumer.mjs)与[试玩包验证](../../../scripts/test/store-parity.mjs)。前次安装对照使用 Linux x64 下的 esbuild 及平台包、SQLite WASM、fflate、jpeg-js、Playwright、playwright-core、spark-md5 和 TypeScript。九个依赖的数量是本次版本的事实，后续依赖按锁文件解析。

### B. 4.8 站点的取得与验证

优先取得与工具链匹配、来源可核且包含受控样例的封装站点。此时跳过下方第一段，在仓库根运行第二段，把 `FULL` 设为站点绝对路径，`RUN` 设为站点外的新结果目录。使用 Node 24、pnpm 10.11.0 及已安装的工作区依赖。两种路径均先从当前提交执行 `pnpm build`，取得站点后核对其身份，避免使用过期的 dist。

需要自建时，按 [Godot 4.8 构建说明](../../godot-4.8.zh-CN.md)准备上游 Git 仓库、SCons 4.10、Emscripten 6.0.12、Python zstandard、带 glTF 的官方 4.8 编辑器和 Chromium，按该说明准备好工作区及测试工程依赖。`SOURCE` 指向该上游仓库根，`GODOT_IMPORTER` 为编辑器的完整可执行路径。GodotAI 与上游都需有可记录的 Git 提交。用 `git archive` 做第 A 节的工具测试可行，用无 Git 身份的源码构建无法满足本方案的 Input Script 要求。

以下命令从 GodotAI 仓库根运行。`RUN_BASE` 默认为仓库的同级 work 目录。需要时指定另一条独立路径。先排除常见的目录和版本错误。**本轮仅做前置核查，未执行 4.8 编译及后续实机验收。**

```bash
set -euo pipefail
: "${SOURCE:?Godot 4.8 source}" "${GODOT_IMPORTER:?Godot 4.8 editor}"
REPO=$(pwd -P)
SOURCE=$(realpath "$SOURCE")
BASE=$(realpath -m "${RUN_BASE:-$REPO/../work}")
test "$(git rev-parse --show-toplevel)" = "$REPO"
test "$(git -C "$SOURCE" rev-parse --show-toplevel)" = "$SOURCE"
UPSTREAM=$(git -C "$SOURCE" rev-parse HEAD)
if [[ "$UPSTREAM" != 6b1d9928daae3867beddb1110a99468b4b09cf34 ]]; then
  echo "Expected Godot 4.8-stable, got $UPSTREAM" >&2
  exit 2
fi
test -z "$(git -C "$SOURCE" status --porcelain)"
git rev-parse --verify HEAD
for tree in "$REPO" "$SOURCE"; do
  case "$BASE/" in
    "$tree/"*) echo "Build base inside a source tree: $BASE" >&2; exit 2 ;;
  esac
done
test -x "$GODOT_IMPORTER"
"$GODOT_IMPORTER" --version | grep -E '^4[.]8[.]stable([.]|$)'
command -v scons
command -v emcc
python3 -c 'import zstandard'
node scripts/test/check-godot-48.mjs "$SOURCE"
mkdir -p "$BASE"
RUN=$(mktemp -d "$BASE/agent-kit-full.XXXXXX")
node scripts/test/build-browser-engine.mjs --godot-source "$SOURCE" \
  --build-dir "$RUN/engine" --out "$RUN/full.json" --target template_debug \
  --profile full-engine-v1 --execution-model window --jobs 4
GODOT_SOURCE="$SOURCE" GODOT="$GODOT_IMPORTER" GODOT_IMPORTER="$GODOT_IMPORTER" \
  node apps/playground/scripts/build.mjs --engine-report "$RUN/full.json" \
  --profile full-engine-v1 --target template_debug --execution-model window \
  --work-dir "$RUN/build" --out "$RUN/site"
FULL="$RUN/site"
```

发布侧运行此段。`packed` 会安装依赖，在允许取依赖的环境中执行。G1 的外网隔离验证另做。`full` 与 `packed` 使用同一个封装站点，先创建 `RUN`，其下的 `full` 与 `packed` 两个结果子目录须尚不存在。

```bash
set -euo pipefail
: "${FULL:?}" "${RUN:?}"
mkdir -p "$RUN"
pnpm test:store-parity full --site "$FULL" --out "$RUN/full" --suite release
pnpm test:store-parity packed --site "$FULL" --full-results "$RUN/full" --out "$RUN/packed"
```

### C. 隔离消费端的首次联调

在隔离的消费目录中把 `FULL`、`PLAY`、`EX` 和 `BROWSER_EXECUTABLE` 分别设为匹配站点、已安装的 godotai-playtest 可执行文件、包内 examples 目录和 Chromium 路径。执行下列流程并解析 JSON 对照，单凭进程退出不足以完成验收。

```bash
set -euo pipefail
: "${FULL:?}" "${PLAY:?}" "${EX:?}" "${BROWSER_EXECUTABLE:?}"
export BROWSER_EXECUTABLE
mkdir -p work
R=$(mktemp -d work/agent-kit-smoke.XXXXXX)
A="$R/counter.godotrecord"
"$PLAY" create "$FULL/playtest/native-template.json" --site "$FULL" --out "$A" > "$R/create.json"
"$PLAY" frame query "$A" --step 0 --field /count > "$R/initial.json"
"$PLAY" frame screenshot "$A" --step 0 --out "$R/initial.png" > "$R/image.json"
"$PLAY" step "$A" --expect-head 0 --input "$EX/counter.json" > "$R/step.json"
"$PLAY" frame query "$A" --step 2 --field /count > "$R/after.json"
"$PLAY" frame query "$A" --step 0 --field /count > "$R/history.json"
"$PLAY" verify "$A" > "$R/verify.json"
node --input-type=module - "$R" <<'NODE'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
const read = name => {
  const obj = JSON.parse(readFileSync(process.argv[2] + '/' + name + '.json','utf8'))
  assert.equal(obj.ok, true, name)
  return obj
}
const create = read('create'), image = read('image')
assert.equal(create.step, 0)
assert.ok(create.frameId)
assert.equal(image.frameId, create.frameId)
for (const [name, step, count] of [['initial',0,0],['after',2,1],['history',0,0]]) {
  const row = read(name)
  assert.equal(row.step, step)
  assert.equal(row.found, true)
  assert.equal(row.value, count)
}
assert.equal(read('step').committedThrough, 2)
const replay = read('verify')
assert.equal(replay.through, 2)
assert.equal(replay.source.artifactId, create.artifactId)
NODE

sha256sum "$A" > "$R/before.txt"
rc=0
"$PLAY" step "$A" --expect-head 0 --input "$EX/counter.json" \
  > "$R/conflict.log" 2>&1 || rc=$?
test "$rc" -eq 1
grep -q 'E_PLAYTEST_HEAD_CHANGED' "$R/conflict.log"
sha256sum -c "$R/before.txt"
```

要求查询顺序为 **0 → 1 → 0**，每次字段均存在，截图可解码、对应初态帧，随包 `counter.json` 的按下动作在第 1 步达到条件，松开动作提交至第 2 步，重演通过。最后一次写入故意使用过期的 `--expect-head 0`，必须被拒且归档不变。另按[初态观察](../initial-frame-observation-v3.zh-CN.md)、[试玩手册](../../playtest.zh-CN.md)和 [V9 回归](../agent-game-runtime-v9.zh-CN.md)复核受影响路径。最后执行第 8 节创作与交接验收。浏览器自测、仓库打包测试和独立 Agent 验收的结果分开归档。
