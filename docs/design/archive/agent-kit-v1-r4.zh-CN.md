# GodotAI Agent Kit V1 实施与验收方案

> 历史评审稿。当前实现范围见 [R5](../agent-kit-v1-r5.zh-CN.md)，构建与试玩见[使用指南](../../../scripts/agent-kit/README.md)。

**R4　多会话验证修订版**　基线 [GodotAI 主分支 dee3a763](https://github.com/linfaxin/GodotAI/tree/dee3a763863f48dbea1d6b106e4a5fa87697c3f7)　目标平台 Linux x86_64

**建议批准四条工作线的首批开发任务。** 第一批交付要让开发会话拿到一个可搬迁的工具包，能找到正确 API、生成两种工程、看见运行结果，并把可继续修改的工程交给另一个会话。主会话负责集成，三个子会话可立即并行承担分发、工程和评测。主会话同时负责开发指南与 API。

当前只能批准开发开工。正式运行依赖 Godot 4.8 Full/debug 站点，正式创作和交接依赖独立环境。两项均未通过验收。优先获得匹配站点，同时完成不依赖它的工作。等首次创作与交接的数据出来，再决定 V2–V4 的投入。

## 决策摘要

| R3 留下的问题 | R4 的修改 | 负责人和完成条件 |
|---|---|---|
| 工具能安装，仍可能缺少某种工程才需要的文件 | 对照发行清单装配隐藏资源，在无仓库、无外网环境中实际构建两个工程 | A · G1 必须识别缺失的 `.playground/vendor.js` |
| 相同构建键下的两个包可能只有一个能运行 | 建立站点、工具和 PCK 的版本检查。禁止仅凭 `buildKey` 或 `generation` 选取产物 | B · G1 拒绝错包，G2 验证原预览不受影响 |
| 脚本转发了一个类型，查询仍可能找到函数签名 | 加入虚拟导入检查，同时验证是否有运行时实现。未确定的结果交给受控启动 | C 与 B · G2 要覆盖正常重导出、仅类型转发、声明和错误返回值 |
| 计数正确，但回执可能来自不同运行 | 绑定建档、输入、逐帧、截图和重演回执。检查 PNG 本体和按下、松开的状态变化 | D · G2 用合成反例检验校验器，再用真实 4.8 归档验证 |
| 「可以开始」与「已具备交付条件」界线不清 | 逐条列出首批任务、依赖、关口及失败后如何处理 | 主会话 · 第 7 节可直接拆分任务，第 8 节负责最终验收 |

`godotai` 是拟开发的统一命令。`godotjs`、`godotai-playtest` 和下文引用的 SDK 已存在。本文可以独立用于立项、开发和验收。实验结论仅适用于第 2 节写明的环境。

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

## 2. 评审发现与证据边界

三个子会话分别从分发、开发者体验、验收误判三个角度验证 R3。主会话用浏览器实际加载两份 PCK，并复核文件、日志、截图和退出回执。实验使用独立的临时目录，未改动仓库产品代码。所有会话都看过仓库，不能据此计算零上下文创作成功率。

### 2.1 最重要的发现　构建键相同，实际运行结果不同

使用同一份原创 Godot 节点场景和同一个 4.6.1 站点。场景在按下鼠标左键时更新原生 Label 的计数。实验固定当前浏览器 SDK、控制页、预览页及输入，分别使用当前和该站点对应提交的 Project Tools 构建代码。旧版仅作为独立对照，产品不维护旧版兼容分支。

| 项目 | 当前打包代码 `dee3a763` | 站点同版打包代码 `7b1fde32` |
|---|---|---|
| 源码摘要、构建键前八位 | `6a674868`、`241b700f` | 相同 |
| PCK 格式与大小 | v3，5,892 字节 | 相同 |
| 清单中的 generation | 由相同构建键生成 | 相同 |
| 包头目标版本 | 4.8.0 | 4.6.1 |
| 产物 ID、PCK SHA-256 前八位 | `8c1076a4`、`6d023c47` | `763f2e4e`、`2916941f` |
| 浏览器准备 | 成功 | 成功 |
| 4.6.1 实际运行 | 引擎提示包版本过新，随后出现 `E_ARTIFACT_SET_MOUNT` 和 `E_RUN_ENDED: crashed` | 两次独立启动，各完成两次真实鼠标点击和正常退出 |

两份 PCK 只有第 13 和 17 字节不同。当前[打包代码](../../../packages/project-tools/src/pck.ts)默认写入 `[4,8,0]`，可用[现有 PCK 索引读取器](../../../packages/engine/src/pck-index.ts)读取实际包头。这个结果说明仅用输入身份做跨工具版本的缓存命中会选错产物。无需修改既有 `buildKey` 语义，Kit 增加发行身份和最终文件核验即可。

对照组在 Chromium 使用两个回环端口和 `WorkerPreviewRunner`。同源配置被 `E_PREVIEW_REQUIRES_SEPARATE_ORIGIN` 拒绝。两轮运行 ID 不同，画面和日志均为 **HITS 0 → 1 → 2**。六张截图在相同计数位置跨轮逐字节一致。每轮仅一次退出，原生退出码为 0，宿主清理完成，未强制终止，脚本诊断采集从 open 变为 sealed。这里只验证了旧站点的普通预览、点击、停止与重新启动。没有用旧版代替 4.8，也没有验证 Store 录制。

### 2.2 三个子会话的独立验证

| 会话 | 实验与结果 | 仍需验证 |
|---|---|---|
| A 分发 | Linux x64、Node 24.19.0，在隔离网络和文件系统的进程中清空环境，不挂载仓库。工具、站点、工程和 HOME 只读。原生场景和 Store Jump 的 `check`、`build` 都成功，默认缓存与显式缓存的产物一致。两份 PCK 分别为 4,468 和 2,257,308 字节，清单、回执、PCK 均与上轮逐字节一致 | 实验为安装好的依赖树和 4.6.1 站点，未覆盖完整 Kit、4.8 和需要资源转换的缓存写入 |
| A 缺件对照 | 原生场景检查没有读取隐藏目录。Store Jump 读取其中 13 个文件。隐藏 `.playground/` 后，后者退出 1，报缺少 `vendor.js`。首次跟踪的包装脚本出错，两份检查均独立复跑成功且 JSON 一致 | 13 是此站点的实测数，正式清单按实际发行生成 |
| C 入口和查询 | 使用 TypeScript 6.0.3、工具的虚拟类型环境和旧站点已核验声明。两种命名各测 19 个固定入口文件。4 类仅类型转发与 1 个纯声明都能追到调用签名，转译后却无运行值。对 snake 组增加虚拟值读取后，6 个缺少运行值的导出报 TS2339。纯声明仍需单独判断 | 自有夹具在 Node VM 里验证，不执行用户工程。4.8 声明、真实异步启动另验 |
| C 方法定位 | 两种命名下，自有方法定位到 `CharacterBody2D`，继承方法定位到 `PhysicsBody2D`，写错命名报 TS2551 | 随包指南的冷启动纠错仍需全新会话 |
| D 验收反例 | 将 R3 附录 C 原样用于合成回执。原有计数错误与截图帧错误被拒，另外 12 组错配均被误收。修订版接收 1 组正常回执，拒绝全部 19 组反例，其中新增 5 组。用真实 Chromium 解码正常和截断的 PNG | 这是对校验器的测试。未在 4.8 上录制这些回执，PNG 可解码也无法证明画面内容正确 |

主会话另外复核了两个入口同名的情况。临时项目同时放入可用的 `start.ts` 与仅导出类型的 `start.tsx`。省略扩展名会命中前者，显式指定后者时，实际类型环境正确报告 TS2339。第 4.3 节据此要求检查完整解析路径。

### 2.3 保留的既有结论

- R2 阶段从当前提交快照重建工具，10 个定向测试文件共 169 项通过、0 失败、0 跳过。它们覆盖既有 SDK、CLI 和 API 合同。三个原始包在空缓存环境仍缺依赖，补齐测试依赖后才可独立使用。
- 相同 Store Jump 源码使用主场景或脚本入口，源码摘要相同而构建键不同。干净目录搬家能重建一致产物。误放的模拟 `.env` 和录制文件会进入普通 PCK，试玩准备仅跳过录制。故第 4 节在打包前统一冻结文件。
- 单看点击命中会漏掉未计数的问题。反馈只选一步仍可能携带全部源码。4 份合成归档都能提取资产，其中一份的工程数据无法解析。故第 6 节将反馈摘要、运行归档和可编辑工程分开交付。
- 现有上游源码为 4.6.1，默认编辑器为 4.6.3，预检时 PATH 未找到 scons、emcc。两套现有 2D 站点均无目标 Full/debug 能力。取得可追溯的同批站点可以跳过自建，正式验收仍要执行。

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
- 交付验证在独立路径运行，移走生产目录，清空 `NODE_PATH`，不可访问引擎仓库或生产缓存。G1 验证工具导入、esbuild 实际转译、SQLite 写读、Chromium 测试页启停以及两个模板的 `check/build`。G2 重新构建并验证浏览器里的预览、交互和受控试玩。出现缺件应报告具体文件和阶段。

### 3.2 安装完整性

按站点发行清单和 SDK 描述列出所需文件，保留点号开头的目录。禁止用 `site/*` 生成文件表。根据[编译环境的 SDK 选择逻辑](../../../packages/project-tools/src/environment.ts)，验证当前命名声明、production vendor、每项运行模块及其声明。把缺项按模板报告。隐藏目录缺失时，即使原生模板可用，依赖 HUD 的平台模板仍应拒绝。

A 为每个条目记录相对路径、类型和必要权限。普通文件记大小和内容摘要，链接记相对目标、解析后位置。拒绝外指、悬空、循环链接和缺失执行位。消费端解压后将目录设为只读再验证，缓存与临时目录定位到包外。先校验来自发布者的外层摘要，再调用真实入口和依赖的本机二进制。仅在同一目录里重算一份摘要无法确认来源。

G1 的正常用例使用含空格、中文和 `#` 的新路径，从工程目录调用包内命令。负例分别移除执行位、断开一条链接、删除平台依赖、替换不配对的站点文件。若入口自身无法执行，外层验收脚本记录系统错误和路径，避免依赖已失效的 doctor 给出结果。

另做一个需要转换资源的最小样例。指定包外可写缓存，测试冷构建、第二次命中、源文件变更后的失效和只读缓存路径的明确诊断。无资源样例不产生缓存写入，不能用于验证该行为。此项按目标引擎支持的资源能力执行。

### 3.3 分层预检

| 检查 | 通过条件 | 失败时 |
|---|---|---|
| 机器 | Node 24、支持的平台、浏览器可执行、系统库、临时目录和端口可用 | 报告缺失项、影响的命令和处理方式 |
| 包与站点 | 复核清单、文件摘要、版本锁，调用 `prepareWorkerRelease`。上游标签 `4.8-stable` 对应 `engine.version` 为 `4.8.stable`。核对 `full-engine-v1 / template_debug / window` 和单线程 Worker Direct。`artifactReceiptVersion` 为 2，`gameProbe` 和 `inputScript` 都为 1 | 停止使用不匹配的目标，不静默回落到机器上的别版引擎 |
| 工程 | 入口和源文件存在、依赖能解析、命名配置与声明一致，模板要求与可用能力匹配 | 给出冲突的实际值和预期值。未启动前，运行能力标记为待验证 |
| 浏览器 | `doctor --smoke` 实际启动随包基准，核对首屏、输入后的业务变化、关闭结果。另核对一次受控握手、建档和重演 | 分别报告运行、观察和归档结果，超时与未知状态保留原始证据 |

Full/debug 的规则按 [validateStoreTarget](../../../scripts/test/store-parity-plan.mjs) 复用。Full/debug 要求 `runtime.abi.playtest` 字段缺省。值为 1 只用于启用该开关的 2D release。浏览器启动后再从项目握手检查受控录制资格，检查点回看和接管也分别判定。

### 3.4 产物发布前的身份检查

1. **先选目标。** 以 Kit 外层校验值和项目锁确定工具及站点。规范化比较上游标签、站点描述与数值版本。V1 只接受同批 4.8 Full/debug 的开发产物。可编辑项目不能单方面改锁后自动获得采纳。
2. **再核实实际产物。** 以 `readPckIndex(pack, {verifyContent:true})` 读取单 PCK。V1 生成的项目包要求格式 3、引擎版本 `[4,8,0]`。另用编译回执和 `prepareBrowserArtifact` 复核字节摘要、产物身份及 generation。版本不符时报预期、实际和来源，禁止篡改包头、降级运行或更新当前预览指针。
3. **缓存按发行隔离。** 查找候选至少使用 Kit 清单摘要、站点候选 ID、实际启动配置和构建键。命中后再验 `artifactId`、`packSha256` 与包头，失配时隔离候选并重新构建。构建前和发布前各检查一次目标，禁止用旧运行的回执为新产物验收。
4. **保留反例。** 同一份源码用两份合法但目标版本不同的测试包，确保同键、同大小也能拒绝错配。真实 4.8 运行再测同版本但 PCK 字节被改、清单错配和错误 generation。三种失败均不得破坏原可玩版本。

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

**脚本入口按三种结论报告。** 在[启动路径解析](../../../packages/project-tools/src/build-plan.ts)后，使用与编译相同的[虚拟类型环境](../../../packages/project-tools/src/type-environment.ts)。针对指定入口生成只存在于内存的检查模块，例如 `import * as candidate from './src/start.ts'`，在值位置读取 `candidate.start`。保留配置中实际指定的文件扩展名，核对虚拟模块解析结果与启动文件的规范路径完全一致。该检查模块不保存、不进入项目快照或 PCK，不改变源码摘要。严禁为探测导出而在工具进程加载用户脚本。

| 结论 | 判据 | 下一步 |
|---|---|---|
| 明确无效 | 缺文件、只有 default、仅类型转发、项目内只有无实现的声明、数字常量或只有构造签名的类 | 定位到入口文件和导出链，提示正确修复方式，停止构建候选 |
| 静态通过 | 真实值导出，跟随别名或重导出后有实现和可调用签名 | 继续构建并进入浏览器验证，保留普通别名、重导出、星号导出正例 |
| 待运行确认 | `any`、`unknown` 或无法证明全部可调用的混合类型 | 可生成待测候选，禁止仅凭静态结果认定可玩。用实际宿主启动验证 |

类型签名不能确保运行返回值正确。`export const start: () => void = () => 42` 可以合法编译。浏览器须验证真实调用及异步完成，结果只允许 void 或清理函数。异常须归到启动阶段。场景项目检查主场景与资源，不硬套脚本导出规则。

[底层 CLI](../../../packages/project-tools/src/node/cli.ts)的标准输出和标准错误都可能承载结构化失败。包装器分别捕获两路，按操作解析结果，记录原始退出码、信号和诊断位置。进程异常、结果缺失或自相矛盾时给出明确失败。原始日志保留在本机，公开报告只摘取允许分享的字段。

拟定 JSON 协议使用 `--json`。短命令标准输出只含一份结果，诊断写入标准错误。`dev` 使用逐行 JSON 事件。结果带 `schemaVersion、ok、phase、code、artifacts、diagnostics`，按阶段附 `sourceHash、buildKey、artifactId、releaseId、runId`。没有产生的身份不得补造。退出码 0 表示请求范围成功，1 表示执行或验收未通过，2 表示参数或前置配置错误。保留底层原始错误码和证据文件。已提交输入遇超时先查原操作或已提交帧，不自动重发。

## 5. 开发预览和知识查询

### 5.1 普通预览先于受控试玩

`dev` 复用[独立 SDK 消费者](../../../packages/project-tools/test/fixtures/packed-browser-consumer.mjs)和 [WorkerPreviewRunner](../../../packages/engine/src/browser/dedicated/worker-runner.ts)。首版用手动重建、显式重启，不要求浏览器里打开完整 Playground。

1. Node 对固定快照输出单 PCK 与其 `.manifest.json`、`.receipt.json`。先把构建写入独立候选目录，按第 3.4 节核对包头与完整性再发布引用。失败时保留上次可玩的产物，并告诉 Agent 当前预览仍属旧版。
2. 在两个独立的本机源上提供控制页和 `preview.html`。可以使用同一回环地址的两个端口。校验允许的来源、请求路径、跨源响应和资源范围。控制页只提供运行界面、指定 PCK 与清单。预览源按站点清单映射实际需要的脚本、引擎、描述和资源。禁止直接挂载工作区、存档目录、工程根或工具目录。同源必须明确失败。
3. 控制页调用 `prepareWorkerRelease` 取得事实。调用 `prepareBrowserArtifact` 时复用 PCK 清单中的 generation，校验产物和运行目标，共用同一份 releaseContext。若改用内存编译，按 SDK 规则赋值。不得替换已有的 generation。
4. 先用 `subscribe()` 订阅状态、日志和退出，再启动 Worker。运行中用 `readScriptDiagnostics(runId)` 查询脚本诊断，退出后再读一次。缺少诊断 ABI 或采集中断时标记为证据不足。按 runId 与实际构建归属收集结果。已启动、已绘制、已接受操作、业务确实改变是四个不同事实。超时、取消与旧运行回执单独记录。
5. 两轮启动必须使用不同 runId。每轮收集一次退出、原生退出码、宿主资源释放和诊断封存状态。重启先验证新候选。启动后若发生错误，显式重启已知可玩产物并标明恢复结果。退出须关闭 Worker、浏览器上下文与本次启动的本地服务。测试重复启动和中途取消，记录强制清理，不能当作正常退出。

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

**进程隔离和会话隔离分别取证。** A 的隔离进程只能证明特定命令在限定挂载下可运行。若主会话仍能把仓库内容和私有答案传给开发者，不能算独立创作。 同机共享权限的子会话可以做内部演练。正式独立接入用只挂载 Kit、工程和本轮允许材料的独立环境，隔离仓库、其他会话文件、模型历史、答案、测试输入和全局安装。用不可见的标记文件验证隔离，分目录或口头要求不能替代隔离。若环境无法做到，报告里标为内部演练。可信的项目测试模块才允许在 Node 中执行，外来反馈只按数据读取。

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

**本轮批准建议为四条线的首批任务全部启动。** 不建议同时启动所有后续能力。主会话先约定 `manifest.json` 与工程锁、`godotai.config.json` 与输入快照、模板目录、命令结果和验收材料五项接口。首个合并请求连同成功与失败样例提交。涉及跨线的接口变化，由负责方同步修改消费方和样例。

### 7.1 第一批任务

| 工作线 | 可以今天开始的工作 | 第一份可审查结果 | 后续依赖 |
|---|---|---|---|
| A 分发与环境 | 在 `scripts/agent-kit/` 组装目录，生成文件清单和静态 doctor。同时查找同批 4.8 站点，无可用站点则按附录 B 自建 | 独立安装验证，在只读目录检查两种工程，漏隐藏目录、损坏链接、执行位丢失和错站点均报明细 | 合格站点与浏览器到位后执行实机预检 |
| B 工程与预览 | 在 `packages/agent-kit/` 实现统一入口、快照、模板和 PCK 发布检查。搭建本地双源预览 | 入口变化、误放录制、同键错包、失效启动均不替换上个可玩版本。干净工程可导出并重建 | C 提供入口判定。A 提供 4.8 站点。两者未就绪时用固定夹具开发 |
| C 开发指南与 API | 主会话维护指南、虚拟导入检查、声明查询及命名测试 | 19 文件入口夹具、两套命名和继承查询，覆盖 TS2339 与 TS2551 的纠错路径 | B 的 CLI 就绪后执行指南，A 的 4.8 声明到位后重验 |
| D 独立评测 | 建立回执检查、正反例、隔离环境、任务卡与接手清单。公开和私有用例分开存放 | 正常样本放行，19 个反例拒绝。验收材料泄漏、缺锁和错版工程分别有负例 | A 提供冻结包，B 提供导出物，C 提供公开指南。正式评测须全新会话 |

在主会话加三个子会话的安排中，A、B、D 各使用一个子会话。主会话承担 C 和集成。正式创作、试玩、修复和接手依次复用空出的并发名额，角色仍遵循第 6 节。

### 7.2 放行关口

| 关口 | 何时通过 | 本轮结论 |
|---|---|---|
| G0 开工 | 已明确目标平台、边界、分工、首批依赖和验收定义 | **可开工**。本文件给出默认决策 |
| G1 独立消费 | 同一完整候选在无仓库、空缓存、无外网环境中通过安装、静态 doctor、SDK 和浏览器基础检查。两个模板能检查和构建。缺件、错站点、错误包头均被拒 | **部分验证**。既有工具的两个样例通过隔离编译，完整入口、正式分发和匹配站点待交付 |
| G2 真实运行 | 同批 4.8 Full/debug 通过附录 B、C 及 `doctor --smoke`。两模板通过 init、context、api、check、build、dev、首次操作、正常退出、重启和导出。受控模板另跑 play、test、截图、归档、重演。验证错误候选不破坏旧预览 | **未通过放行条件**。4.6.1 只覆盖普通预览的对照实验。正式站点及新增命令待完成 |
| G3 自主创作 | G1、G2 后隔离环境通过材料检查。新会话独立完成首关，测试方复现失败，拒绝假修复并确认真修复 | **未测**。可先开发验收器和安排内部演练 |
| G4 跨会话交接 | G3 的完整工程在另一隔离环境恢复。旧版通过后再揭晓需求，续改通过新旧用例，能恢复原版并拒绝错版 | **未测**。以此作为 V1 最低完成条件 |

### 7.3 首次集成怎么排

1. **先排除环境问题。** A 用真实安装目录跑两个模板的 `check/build` 和缺件反例。B 用真实编译产物复核包头、清单和启动约定。任何一项与锁不一致，停止发布候选。
2. **先跑小场景，再跑游戏。** 拿到目标站点后，用现有试玩 CLI 跑附录 C 的受控 Counter。同时用普通场景做两轮点击、重启和退出测试。之后将平台关卡及其 HUD、录制和回放接入统一命令。普通点击样例与受控 Counter 验证不同路径，均需通过。
3. **最后评价 Agent。** 由 D 从冻结包开始独立创作和交接。若环境、工具或验收器本身失败，先定位责任线，禁止将此类故障直接算作模型能力问题。修复工具后使用新候选身份，保留之前的失败记录。

站点未就绪期间，A 的装配检查、B 的输入与发布规则、C 的声明与示例、D 的离线评测均可合并。禁止用旧站点签发 4.8 运行通过记录，也不以等待站点为由引入额外平台或兼容实现。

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

| 方向 | V1 验收落点 | 后续投入的触发条件 |
|---|---|---|
| 子会话编程 | 现有会话负责实现和接手，G3、G4 | 若同类任务反复在信息交接处失败，先改善工程资料与任务交接 |
| 本地分发 | 可搬迁、可验证的离线目录，G1 | 不同机器出现稳定复现的安装成本后，再扩展分发渠道和平台 |
| 工程模板 | 普通场景与受控平台关卡，G2 | 第二品类复用了相同接入方式时再抽取通用模块 |
| 命令和产物 | 单一输入、分阶段诊断、可核实的单 PCK，G1、G2 | 根据实际重复操作决定是否增加常驻服务或 MCP |
| 浏览器预览 | 手动重启、可见操作与完整退出，G2 | V2 在重启和观察耗时占主要成本时优先实现连续试玩和 Live |
| 开发知识 | 本地声明、入口检查和错误恢复，G2、G3 | 根据真实错误记录补高频 API 和运行样例 |
| 独立评测 | 公开自测、独立验收、反例与行为保持，G2、G3 | V4 在平台关卡外增加第二品类，比较固定输入和等待就绪两种结果 |
| 工程交接 | 完整源码、锁、历史版本恢复，G4 | V3 在多轮反馈成为瓶颈时接入在线采纳、计划重建和可靠回退 |

首版不投入独立推理模型、通用玩法语言、热更新、公开玩家发行页或 Native 全矩阵。单次成功只能证明流程可行。稳定性目标依据固定任务、模型和预算下的重复试验确定。

## 附录　复核与后续运行命令

### A. 复核既有源码构建与定向测试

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

以下命令从 GodotAI 仓库根运行。`RUN_BASE` 默认为仓库的同级 work 目录。需要时指定另一条独立路径。先排除常见的目录和版本错误。**4.8 引擎自建及 4.8 实机验证尚未执行。**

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

这是新候选的公开检查，验证从初态到第 2 步的受控 Counter。使用随包 `counter.json`。先将 `FULL` 设为同批站点目录，`PLAY` 指向安装后的 `godotai-playtest` 实际脚本或指向它的符号链接，`EX` 为对应示例目录，`BROWSER_EXECUTABLE` 为 Chromium 可执行路径。截图解码从 `PLAY` 的安装位置加载 Playwright，不能传入无法定位包依赖的外部包装脚本。

以下脚本的回执校验逻辑已用合成样本测试。真实命令链须在匹配 4.8 站点重跑。保留结果目录和失败阶段，任何缺失字段都应先与当前源代码核对。

回归集共 20 组。1 组正常对照。旧脚本能拒绝错误计数和错误截图帧。新增的 12 个纠错点覆盖时间线、查询字段、截图来源与步号、写入阶段、两段摘要、原始运行、发行身份、缺失标识、图片缺失和图片损坏。再补 5 个反例，分别为摘要匹配但无法解码的截断图片、按下状态错误、松开后仍按住、逐帧证据 ID 不符和查询 ID 不符。

```bash
set -euo pipefail
: "${FULL:?}" "${PLAY:?}" "${EX:?}" "${BROWSER_EXECUTABLE:?}"
export BROWSER_EXECUTABLE PLAY
mkdir -p work
R=$(mktemp -d work/agent-kit-smoke.XXXXXX)
A="$R/counter.godotrecord"
"$PLAY" create "$FULL/playtest/native-template.json" --site "$FULL" --out "$A" > "$R/create.json"
read_receipt_field() { node -p 'JSON.parse(require("fs").readFileSync(process.argv[1]))[process.argv[2]]' "$1" "$2"; }
F0=$(read_receipt_field "$R/create.json" frameId)
query_counter_frame() { "$PLAY" frame query "$A" --timeline original --frame-id "$1" --field /count; }
query_counter_frame "$F0" > "$R/initial.json"
"$PLAY" frame screenshot "$A" --frame-id "$F0" --out "$R/initial.png" > "$R/image.json"
"$PLAY" step "$A" --expect-head 0 --input "$EX/counter.json" > "$R/step.json"
F2=$(read_receipt_field "$R/step.json" committedFrameId)
query_counter_frame "$F2" > "$R/after.json"
query_counter_frame "$F0" > "$R/history.json"
for n in 1 2; do "$PLAY" frame evidence "$A" --step "$n" > "$R/frame$n.json"; done
"$PLAY" verify "$A" --frame-id "$F2" > "$R/verify.json"
node --input-type=module - "$R" <<'NODE'
import assert from 'node:assert/strict'
import {readFileSync, realpathSync} from 'node:fs'
import {resolve} from 'node:path'
import {createRequire} from 'node:module'
import {createHash} from 'node:crypto'
const dir = process.argv[2], eq = assert.deepEqual
function read(name) {
  const r = JSON.parse(readFileSync(resolve(dir, name+'.json')))
  if (!name.startsWith('frame')) assert.equal(r.ok, true, name)
  assert.equal(r.timeline, 'original', name)
  return r
}
const c = read('create'), s = read('step'), v = read('verify'), p = read('image')
const digest = x => { assert.match(x, /^[0-9a-f]{64}$/); return x }
for (const key of ['buildKey','artifactId','releaseId']) eq(digest(c[key]),v.source[key])
eq(digest(c.sourceTimelineSha256),s.sourceTimelineSha256)
eq(digest(s.timelineSha256),v.sourceTimelineSha256)
eq(v.source.sha256,s.timelineSha256)
eq([v.source.path,v.source.digestThrough,v.through],['original',2,2])
assert.match(c.frameId,/^initial:[A-Za-z0-9_-]{1,80}$/)
eq(c.frameId,'initial:'+v.source.recordingRun.runId)
assert.match(s.committedFrameId,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
eq(v.frameId,s.committedFrameId)
eq([c.step,s.previousHead,s.acceptedThrough,s.committedThrough,s.reason],[0,0,2,2,'complete'])
for (const [name,n,value] of [['initial',0,0],['after',2,1],['history',0,0]]) {
  const r = read(name)
  eq([r.step,r.frameId,r.field,r.found,r.value],[n,n?s.committedFrameId:c.frameId,'/count',true,value])
}
for (const n of [1,2]) {
  const r = read('frame'+n), f = r.frame
  eq([r.step,f.step,f.store.count,f.held],[n,n,1,n===1?['increment']:[]])
  eq(f.input.map(e=>[e.action,e.pressed]),[['increment',n===1]])
  if (n===2) eq(r.frameId,s.committedFrameId)
}
const path = resolve(dir,'initial.png'), bytes = readFileSync(path)
eq([p.out,p.step,p.frameId,p.backend,p.source],[path,0,c.frameId,'web','rendered'])
eq(createHash('sha256').update(bytes).digest('hex'),p.sha256)
eq(bytes.subarray(0,8).toString('hex'),'89504e470d0a1a0a')
const {chromium} = createRequire(realpathSync(process.env.PLAY))('playwright')
const browser = await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE,headless:true})
try {
  const page = await browser.newPage()
  const size = await page.evaluate(async data => {
    const img = new Image()
    img.src = 'data:image/png;base64,'+data
    await img.decode()
    return [img.naturalWidth,img.naturalHeight]
  },bytes.toString('base64'))
  eq(size,[p.width,p.height])
  assert.ok(size.every(n=>n>0))
} finally { await browser.close() }
NODE
sha256sum "$A" > "$R/before.txt"
rc=0
"$PLAY" step "$A" --expect-head 0 --input "$EX/counter.json" >"$R/conflict.log" 2>&1 || rc=$?
test "$rc" -eq 1
grep -q 'E_PLAYTEST_HEAD_CHANGED' "$R/conflict.log"
sha256sum -c "$R/before.txt"
```

通过时还须审阅实际截图是否为预期初态，确认一次按下只增加一次，释放后按键不再保持。输入前后回查初态均应为 0，末帧为 1，重演属于同一原始时间线，过期写入应被拒且归档保持不变。若检查脚本报错，先用原始回执区分应用错误、工具字段变化和证据缺失。不得通过删断言获得通过。

配套依据见[首次输入前的观察](../initial-frame-observation-v3.zh-CN.md)、[试玩命令](../../playtest.zh-CN.md)、[归档查询与截图](../../../scripts/playtest-archive.mjs)、[输入与重演](../../../scripts/playtest-run.mjs)和 [V9 回归](../agent-game-runtime-v9.zh-CN.md)。本检查只支持 G2。真实关卡、独立创作及接手仍须执行第 8 节。
