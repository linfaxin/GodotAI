# Summer 风格运行中脚本诊断实施方案

首期已实现并通过本地 Chromium 验收。GodotAI 基线为 `9631da8`，Summer 参考版本为 CLI/MCP 4.9.2（`5d0bc70`）。

首期让 Agent 在游戏仍运行时通过 Playground 的 `engine.get_debugger_errors` 读到普通 GodotJS 脚本同步回调的结构化异常。引擎负责采集与验证，工作区负责修复源码。原生桥、Worker/SDK、Playground 与浏览器测试均可启动，合入依赖新候选的端到端证据。 [引擎与平台边界](../engine-goals.zh-CN.md) · [Summer 调试契约](https://github.com/SummerEngine/summer/blob/5d0bc70c6228a2f718485913449f20482434b47b/src/mcp/tools/debug-tools.ts#L177-L225)

## 已验证的基线

在当前 SDK 与历史原生模板组装的 2D/debug Chromium 154 候选上，普通 TypeScript 节点的 `_process` 抛错后，同一运行继续推进并正常退出。日志包含 `res://src/Main.ts:6:35`。二次探针在故障后读取相同节点实例的原生位置，x 从 23 变为 39，两个样本归属同一运行和 release。既有运行查询仍为 `pending`，退出后既有致命错误采集返回 `no_reported_error`。启动故障、控制台同文日志、目标停止和宿主失联四项既有浏览器用例也已通过。新结构化通道仍需用重建的候选验证。React 的探索用例覆盖 Schema 3 的 ErrorBoundary，当前 Schema 4 新建模板的报告接线单独评估。 [现有诊断契约](summer-runtime-recovery-and-sdk-roundtrip.zh-CN.md#playground-接口) · [Schema 4 React 模板](../../apps/playground/src/project-templates.ts)

## 共享契约

### 原生采集和消息

- 首期覆盖 Worker 已确认进入运行状态后，经 `GodotJSScriptInstance` 调用的同步脚本回调。由 `call_script_method` 显式标记入口，共用的 `_call` 按该上下文采集。Web 的 `TryCatch::get_message` 会消费异常槽，单次提取消息与栈，再复用现有源码映射和日志行为。仅返回能关联到该构建项目文件的位置。错误文本和栈按项目输入处理。 [异常捕获](../../bridge/jsb_environment.cpp#L2043) · [Web 异常槽](../../impl/web/jsb_web_catch.cpp#L12) · [源码映射](../../internal/jsb_source_map_cache.cpp#L100)
- 通过专用 Web bridge 通道送出消息，保留原来的调用错误与退出行为。专用消息包含来源、运行内单调序号、消息、可选位置及栈。Worker 和宿主使用现有信封关联七字段运行身份，SDK 再关联验证过的 release。普通 stdout/stderr、项目自报、宿主故障与旧致命退出走各自现有来源。 [Web bridge 构建](../../SCsub#L587) · [运行身份](../../packages/engine/src/browser/dedicated/worker-protocol.ts#L19)
- Worker 保留发送计数和当次执行中超额时最新的一条错误。Runner 每次运行最多保留最近 200 条，并设总字节上限。消息上限为 1 KiB，栈上限为 4 KiB。`omitted` 统计发送丢弃和存储淘汰，`truncated` 统计本次查询少返回的留存条目。最终发送计数随既有退出回执结算。缺少最终计数时，Runner 保留已确认的数据并标记采集中断。新采集窗口从运行握手成功开始，到停止准入或原生封印中较早者结束。遥测失败不影响游戏或退出。

### 查询和兼容性

Summer 入口保留默认的编辑项目、版本和关联构建范围。SDK 和 Playground 的本地精确查询按 `runId` 读取同一存储，既有公共事件联合保持原有类型集合。沿用 `godotai-typed-v1`，保持旧致命条目的 `{source, diagnostic}` 形状，新原生来源使用独立条目类型。能力缺席时保留现有回执形状和状态；覆盖信息随支持新能力的会话返回。将现有 `max_errors` 真正传入查询，默认 50，范围 1–200。返回最新的有界结果并报告裁剪。 `include_stack` 默认关闭，关闭时移除全部嵌套栈字段。 [当前查询范围](../../apps/playground/src/playground-api.ts#L334) · [参数校验](../../apps/playground/src/summer-adapter.ts#L202)

| 条件 | 查询结果 |
| --- | --- |
| 没有留存构建，或构建已结算且未建会话 | `no_session` |
| 已有会话，查询范围内尚无报告且采集未结算 | `pending`，附采集阶段和已确认的覆盖范围 |
| 已读到符合范围的记录 | `observed`。之后失联仍可返回已留存记录，并说明覆盖不完整 |
| 观察到干净退出，相关采集已封口，覆盖范围内的空结果已确认 | `no_reported_error`，附对应覆盖范围。旧模板只能确认原有致命采集范围 |
| 会话记录被淘汰，或失联且无足够证据 | `unavailable` |

现有发布契约要求站点、SDK 与原生产物声明一致。新增能力只在声明、实际 bridge 版本及当前运行的握手均成立后开放。现有发布与浏览器适配器的 ABI 字段是封闭白名单，相邻能力还有 Full/debug 限制。这是首个实机门槛。先打通单独允许 2D/debug 的版本标记，自构建器经候选清单、发布验证到 Chromium Worker 握手。实际 JS/WASM、源码证明和构建报告绑定到同一候选。旧候选缺字段时继续运行，宣称新能力却使用旧字节时拒绝该候选。 [发布契约](../../packages/engine/src/browser/release-adapter.ts#L113) · [模板检查](../../scripts/test/build-browser-engine.mjs#L98)

## 并行分工与合入依赖

| 任务 | 可立即开工的内容 | 合入前置 |
| --- | --- | --- |
| 原生桥及候选构建 | 最小异常接线、版本标记、2D/debug 构建证明和匹配模板 | 实际 Chromium 从原生捕获点收到一条结构化记录，后续脚本与现有退出行为通过 |
| Worker/SDK | 以同一消息契约实现校验、保存、显式运行查询、预算和终态摘要。使用合成消息覆盖异常时序 | 与实际 bridge 完成能力握手，验证错身份、旧模板、洪泛和传输丢失 |
| Playground 适配、样例及验收 | 用契约夹具实现查询与示例，编写实际运行断言。沿用现有工作区编辑与重跑入口 | 同一匹配候选的真实浏览器执行通过，并保存绑定构建与运行身份的报告 |

开工时共同确认消息和覆盖范围即可并行。原生构建不依赖完成整个 UI，浏览器测试也可先写再接候选。发布按同一候选合验。使用新的输出目录完整组装站点及 SDK。已有 Godot 4.6.1、Emscripten 4.0.11、SCons 4.10.0、pnpm 10.11.0 和 Chromium 路径已核对。 [候选构建说明](../../apps/playground/README.md#build-and-run)

## 实机合入标准

1. 通过正常入口启动普通 Schema 4 TS 示例。使一次性同步回调异常可复现，在 Stop 前读到错误、同一次运行的身份和可确认的源码位置。通过 `get_runtime_tree` 找到一个在后续帧按脚本移动的 Node2D，再用 `inspect_runtime_node` 连续两次读取原生 position。断言样本序号递增，运行身份和节点实例相同，第二次位置确实改变。结束时保留干净退出和资源清理回执。
2. 同文 `console.error` 仍是日志。模拟无效身份与旧 Worker 迟到包，确认当前运行不接收。工作区修复后重新启动并执行同一触发步骤，查询新旧运行的证据分别归属各自的构建和 Worker。
3. 在匹配的新 2D/debug Dedicated Worker Direct 候选上运行专项和四项既有诊断回归。用旧候选验证能力缺席与终态回执兼容。报告绑定实际 Chromium、候选、release、源码版本和运行身份。覆盖末尾报告全被丢弃、强停缺少最终水位、旧 Worker 迟到等边界。2D 专项使用通用预检并显式检查运行方式和能力，`seal --begin` 仅初始化验收上下文。 [浏览器诊断入口](../../apps/playground/scripts/browser-debug-api-test.mjs#L13) · [候选预检](../../apps/playground/scripts/browser-contract-report.mjs#L13)

通过本地验收后，可声明支持 Summer 4.9.2 风格的本地实时查询子集。对外声明行为对齐前，需要固定 Summer Desktop 0.8.8 和 CLI/MCP 4.9.2 做双端对照，核对运行中错误、查询对象、可选堆栈与误报。 `script.error`、React Schema 4 报告、警告正文及 Summer 原生传输互操作各自需要专项验证。Full/debug 的 Probe、精确输入和同帧 PNG 继续使用原有专项候选。

## 实施验收

Chromium 154 在 2D/debug Dedicated Worker Direct 候选 `859c649eaf8b` 上，在运行中读到 `res://src/LiveDiagnostics.ts:11:32` 的结构化异常。同一 Node2D 实例的 x 坐标由 113 变为约 118.24。较新编辑版本构建失败时，Summer 查询返回该版本无会话，精确查询仍能读到旧运行的异常。修复并重跑后，同文控制台日志出现，诊断列表为空，两次运行都取得干净退出与宿主清理回执。

新候选通过四项既有浏览器诊断回归。历史模板重新组装后也通过，实时诊断明确返回不可用，原有终态回执与运行观察仍可使用。配套原生模板归档通过校验，声明新能力却提供旧 JS/WASM 的组合被拒绝。站点、浏览器报告及原生模板保存在工作区的 `work/playground/live-script-diagnostics/859c649eaf8b/`。

评审修正后的候选 `7dbd5e105e4e` 重新通过实时诊断专项与四项 Chromium 回归，历史模板重新组装后的兼容用例也已通过。标准 Web 发布流程使用同一份原生模板生成并读回诊断证明。站点、浏览器报告和本地发布产物位于 `work/playground/live-script-diagnostics/7dbd5e105e4e/`。
