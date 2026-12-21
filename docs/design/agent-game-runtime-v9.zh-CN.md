# GodotAI 对齐 1game · V9 收尾实施方案

**实施结论　V9 精简版四项已完成，A1–D2 验收通过，可以合入。** 本文替代此前讨论中的 V9.1–V9.4 草案。第 1、2 节记录交付范围和取舍，第 6 节记录实际产物、验证结果和失败样例。

评审基线为 [GodotAI b2c7d844](https://github.com/linfaxin/GodotAI/tree/b2c7d84475dde69b3e67354f8b3b1e90c317496d) 与 [1game c48133a8](https://github.com/1GameEngine/1game-engine/tree/c48133a83699891e2fe143f236e36e5a5c780257)。沿用 [V8](agent-game-runtime-v8.zh-CN.md) 的提交、重演和输入规则。按[项目约定](../../AGENTS.md)同步修改当前调用方、测试和文档，不引入兼容分支。

## 1. 交付清单

本轮以一条日常操作验收。Agent 从已安装工具的说明出发，在受控预览中点击一次，等待状态变化，能从归档步进回执找回实际结果帧，也能解释一次点击为何未达到预期。Live 与归档分开执行，普通预览不会自动生成录制。

| 交付 | 验证的用户操作 | 代码归属 |
|---|---|---|
| A　普通 step 返回提交位置 | 关闭渲染检查，条件耗尽后按回执找回实际写入的末帧 | 归档与 CLI |
| B　Store 条件取反 | 计数从 0 变为 1 时停止，同操作 ID 改正反条件报冲突 | 运行控制 |
| C　Live 单步点击和轻触 | 真人按住时拒绝注入，切换绑定后不带入未执行的手势 | 运行控制 |
| D　点击诊断和独立包指南 | 识别第二次点击残留上次的 ID，核实接收次数和业务结果 | 项目测试与工具包 |

## 2. 六个子会话的验证与取舍

| 评审方向 | 复核结果 | 对原方案的修改 |
|---|---|---|
| Live 输入 | 解析器拒绝指针、KV 和变步长，手动脚本可接受。Live 仍靠空 `inputOnly` 消费已排队的释放 | 保留两种入口的差异，只加常用指针输入 |
| 等待 | 1game 延迟按钮按 16 ms 步进，预算 15、47、48 ms 分别推进 0、2、3 步。否定缺失字段仍失败 | 保留取反。沿用步数上限，不叠加第二套时间预算 |
| 点击诊断 | 真实录制脚本配模拟宿主，旧 `uiHit` 可让无效点击的 ID 检查通过。缺失与显式空值也会合并 | 复用现有观察和业务检查，取消通用回调追踪 |
| 帧与提交 | SQLite 实测正常完成和条件失败都能提交新帧。第 0 步可收到 `view-frame` 绘制回执，但确认停帧先后返回 `not-parked`、`view-only` | 回执单独交付。推迟第 0 帧渲染查询 |
| 执行成本与构建 | 1game 同帧八点拆开恢复 8 次，合并恢复 1 次。GodotAI 计划调用了 8 次模拟核验函数，未测真实加速 | 维持现有计划和单点联合查询，暂缓批量优化 |
| 独立接入 | 在新目录安装现有 tarball，能读第 0 步 Store。帮助使用仓库相对路径，包内缺示例，普通 step 拒绝两种 click 写法 | 改安装指引，给可直接运行的输入文件，暂不扩充动作语法 |

交叉评审补测了两种相反的输入冲突。放开跨请求按压后，真人按下可被脚本释放，脚本按下也可被真人释放。仅限定 `steps: 1` 仍有这个问题。C 采用同一请求内结束手势的规则，避免维护两套触点所有权。

**证据边界。** 本轮重跑 GodotAI 基线 719 项，全部通过，无跳过。1game 等待及追踪集成测试通过 18 项。对 GodotAI 编译产物的隔离副本做了两轮验证。第一轮的 4 项覆盖取反、混合输入、幂等与推进顺序，第二轮的 3 项覆盖收紧后的指针规则。另在内存 SQLite 事务中核对成功、条件耗尽两次提交的 ID 与修订。原型未合入仓库，以上不计作 V9 实机通过。

## 3. 实施约定

### A　有新提交就返回结果帧

修改 [appendAtHead](../../packages/engine/src/playtest/archive.ts) 和 [stepPlaytest](../../scripts/playtest-run.mjs)。原先只有 `--check-render` 会带出结果帧 ID 和修订。现将这两个字段移到普通写入结果中，不为查询身份额外启动运行时。

- 在现有追加事务中，写完末帧、裁剪窗口并更新修订后，用已有 `idAt(id, through)` 和 `revision` 取本次末帧身份，避免为回执反序列化整帧。缺少任一身份就回滚。仅在 COMMIT 成功后返回，首次旁档还须等发布成功。沿用原锁和来源校验。
- `frameId` 继续表示调用方指定的起点。结果用 `timeline`、`committedThrough`、`committedFrameId`、`committedRevision` 定位。渲染检查直接消费同一份结果。Live 保留 `owner + operationId`，无需归档 ID。
- 条件耗尽或动作后路径缺失，只要已提交连续前缀，即使 `ok:false`，也返回这两个字段。渲染核对失败同理。不得因退出码为 1 自动重发动作。
- 整批零步沿用 V8 行为，保留历史和反馈，首次试跑不建旁档。没有新提交时省略两个字段。冲突或回滚不报告成功。写入结果无法确认时先重开核对。
- `--dry-run` 的新身份只用于有效旁档，主档不变。原有 `record`、`branch`、归档格式和终态命名不变。

### B　只增加一种条件写法

在 [live.ts](../../packages/engine/src/playtest/live.ts) 的条件类型、允许字段和校验中加入可选 `not?: true`，沿用 `path` 和 `equals`。示例表示最多等待 60 步，直到阶段离开 loading。

```json
{"steps":60,"until":{"path":"/phase","equals":"loading","not":true}}
```

1. 省略 `not` 保持相等判断。只接受字面量 `true`，拒绝 `false`、字符串、未知键。业务对象内部仍可拥有同名字段。`checks` 不新增操作符。
2. 在 [prepareCondition 与 checkCondition](../../packages/engine/src/playtest/game.ts) 规范化时保留正反语义，让操作去重也能区分。只反转成功取得的比较结果。路径缺失照常报错，显式 `null` 参与比较。目标仍限 4096 字节，观察值超出比较预算时沿用未匹配，不能因取反自动成功。
3. [Session 预检和结算](../../packages/engine/src/playtest/session.ts)、Live、Web 和 Native 共用同一判断。纯等待在起点已满足或缺失时走零步。有动作时先交付一次再判定，动作帧计入现有步数上限。失败保留实际提交的前缀。
4. 保留 `steps` 作为唯一推进预算。固定 60 Hz 下，纯等待最多 250 ms 可写 15 步。小于一帧时仅查询初态，不能强行走一步。`timeoutMs` 仍为宿主等待超时，`inputTimeMs` 仍为输入时钟。

### C　Live 接受单步内完成的指针序列

在暂停的 `control_live_playtest` 步进请求里增加可选 `pointers`，复用 [PlaytestPointer](../../packages/engine/src/playtest/live.ts)。下例省略运行、绑定和操作身份，实际调用需带回当前 `runId`、`owner` 和新的 `operationId`。

```json
{
  "kind": "step",
  "steps": 1,
  "pointers": [
    {"device":"touch","id":1,"phase":"down","x":0.75,"y":0.5},
    {"device":"touch","id":1,"phase":"up","x":0.75,"y":0.5}
  ]
}
```

- 仅在项目声明 `pointers` 且可受控步进时开放，用 `capabilities.pointers` 表示。同步更新 Live 快照能力和读回校验。沿用原步进字段白名单、坐标、触点 ID 和契约规则。把现有指针类型与形状校验放在 `live.ts`，由 `game.ts` 保留对外导出和按项目契约校验的职责，避免 `live.ts` 反向运行时导入 `game.ts`。
- 非空指针要求 `steps:1`。允许同一步混合按键、多个触点、移动和取消。用既有 `applyPointers` 从空集合演算，要求结束时无活动触点。沿用每批 24 条、最多 8 个活动触点及原效果总量限制。空数组等同未给指针。
- [操作去重](../../packages/engine/src/playtest/game.ts)先于重新入队。同 ID 同请求取原回执，改内容返回 `operation_conflict`。项目不支持时报 `unsupported`，有活动或排队指针时报 `busy`，无效序列报 `invalid_input`。先完成整批检查，再一次调用 [queuePointers](../../packages/engine/src/playtest/game.ts)，拒绝时不得留下半次按键或触摸。
- 首步开始时才交付脚本按键。首步前切换绑定或恢复运行失败时，丢弃这次未执行的脚本输入，保留实体输入的松开和失焦取消。保留空 `inputOnly`。独立输入帧仍要求项目支持，普通物理步可直接完成轻触。跨步长按或拖拽继续使用手动录制。这里交给游戏的是指针事件，GUI 接收情况另按 D 核实。

### D　让已安装的工具说明一次点击的结果

沿用 [test 内联步骤](../../scripts/playtest-project-tests.mjs) 的 `{click:'counter.plus'}`、[test-ui-click](../../scripts/playtest-run.mjs) 和现有 `checks`。保持一次按下和松开。检查失败不补点。

| 观察事实 | 给调用方的解释 |
|---|---|
| 找不到 `native.uiTargets` 中的目标 | 未发送点击，定位到操作前一帧 |
| 已发送，缺少有效 `uiHit` 字段 | 项目未提供接收证据，目标验证不通过 |
| 已发送，`uiHit` 为显式 `null` | 项目报告无接收者，目标验证不通过 |
| 上报其他 ID | 保留期望和实际上报的 ID |
| ID 相同，回调或业务检查失败 | 单独指出失败的字段和帧，不重复执行 |

保持现有外层失败码。观察中保留定位前帧 ID，结果帧复用观察本身的绑定。缺失或格式非法时省略 `actual`，显式空时保留 `actual:null`。明确标注接收信息由项目提供。`passed` 只说明 ID 核对结果，整个用例读 `test.ok`。若项目没有提供接收次数或业务断言，同 ID 只能证明项目上报值相同。使用 [UI 夹具](../../apps/playground/scripts/browser-playtest-ui-test.mjs) 的 `hits` 和计数检查连续两次点击，防止上次 ID 残留或两个控件同时响应。夹具先走一步，再连点两次，按第 2、3 步分别对 `/native/hits/plus`、`/native/hits/overlay` 和 `/store/count` 做现有等值检查。普通游戏无需新增计数器。

[工具包构建](../../scripts/build-playtest-kit.mjs)随包提供一份简短 README 和三个小输入示例。帮助中的命令用安装后的 `godotai-playtest`，注明 Node 24、匹配站点、浏览器和能力要求。复用站点中的 `playtest/native-template.json`、`template.json`、`pointer-template.json`，不复制整套工程。分别演示计数与条件、跳跃按住和释放、双指取消后再点击。每例给出命令、预期字段和一个失败对照。说明普通 `step` 不解析稳定 ID 点击，只有声明了 UI 目标的项目测试可用。区分 Store 路径 `/count` 与整帧检查路径 `/store/count`。

## 4. 原清单中不作为 V9 交付的部分

| 范围 | 当前做法 | 重新评估的条件 |
|---|---|---|
| Live 的 KV、可变 `deltaMs` | 对已声明 `scopedStorage`、`variableDelta` 的项目用已有手动步骤。SavePointer 的 `storage:true` 不等于可注入 KV | 出现必须在普通预览修改存档或控制变步长的用例。需先证明失败、提前停止和切换绑定后可恢复物理倍率 |
| 跨帧指针持有、六种动作宏 | 用现有按键、指针序列和项目测试的稳定 ID 点击，长按和拖拽给示例写法 | 真实项目反复手写同一序列且产生错误，或必须让真人接管脚本按住的手势 |
| `untilMs`、等待 GUI 命中或消失 | 已有业务就绪字段时用 Store 等待。用 `frame hit` 核对指定已录制帧的根视口 Control。Live 几何探针只检查候选范围 | 纯 GUI 延迟无法用业务状态表达，且能在同一运行中逐步取得可靠命中。没有证据时不能判为“已消失” |
| 通用 `trace-input`、事件传播及回调链 | 分开看宿主派发、GUI 取点、项目上报和业务结果 | 有无法用上述证据定位的重复故障，能从实际分发路径取到回调证据再做 |
| 第 0 步截图与命中 | 保留初态 Store 查询和现有回看。禁止偷偷走到第 1 步 | 真实项目要求首次输入前取图或取点，先在支持 `view-frame` 的 Web 模板证明初态、运行和绘制可绑定，模拟步数不变。裁去初态或无呈现能力时明确不可用 |
| 同帧多点批处理、常驻进程和缓存 | 沿用 `frame plan` 和单点 `hit-render` | 实际记录显示多点查询频繁且重演占用主要耗时，再比较合并前后的正确性和总耗时 |

不新增 SDK、服务、归档版本、通用断言语言或引擎分发钩子。对照依据见 1game 的[输入和等待](https://github.com/1GameEngine/1game-engine/blob/c48133a83699891e2fe143f236e36e5a5c780257/packages-public/cli-1gameplay/README.md#输入与落稳)、[动作展开](https://github.com/1GameEngine/1game-engine/blob/c48133a83699891e2fe143f236e36e5a5c780257/packages-public/cli-1gameplay/src/runtime/action-macro-expander.ts)和[实际事件分发](https://github.com/1GameEngine/1game-engine/blob/c48133a83699891e2fe143f236e36e5a5c780257/packages/solid-runtime/src/event/event-dispatcher.ts)。GodotAI 的 [GUI 取点](../../bridge/jsb_runtime_observation.cpp)只能说明查询时的命中。

## 5. 合入验收

新增断言直接放进现有测试。表中列出 V9 验收要求。原十项验收中的初始截图、命中等待和 Live 存档注入随范围调整移出。存档、分支、回放与试跑沿用 V8 回归。

| 编号 | 场景 | 通过条件 |
|---|---|---|
| A1 | 普通追加、指定旧帧替换、条件耗尽 | 新 ID 和修订与重开后实际提交一致。替换后同一步号有新身份，失败前缀仍能定位 |
| A2 | 首次及重复试跑、历史位置零步、竞争写入 | 旁档身份与主档隔离。零步保留后缀和反馈，冲突不发布新身份。渲染失败不能触发第二次输入 |
| B1 | Counter 初始 0，按下一次 increment，等 `/count != 0` | Live、Web 录制和 Native 录制各只加一次。独立输入帧的物理步增量为 0。相同条件再次纯等为零步 |
| B2 | 缺失、null、无序对象键、超限值、非法 not、同操作 ID 改义 | 缺失和不可比较值均不能误通过。非法请求无副作用。对象仍按原有规范比较。冲突可查 |
| C1 | SavePointer 空存档，右侧轻触一次，再重复同一请求 | `/count` 从 0 到 1，重复调用不再增加。普通物理步与相同归档手动输入的结果一致 |
| C2 | 双指按下，一指取消、另一指松开，同时带按键 | 事件顺序正确，无残留触点。半套手势、无效第二指、容量超限均整包拒绝。真人按住或释放待处理时不能注入 |
| D1 | 保留原有 UI 五例，新增连续点击、第二次残留旧 ID、重叠双收和无上报 | 正常两次接收次数为 1、2，业务计数为 2、4，遮挡层计数均为 0。反例至少一项明确失败，失败反馈能找到对应帧 |
| D2 | 隔离安装包，只提供匹配站点、浏览器和指南 | 三个示例都能运行。Agent 独立完成录制、步进、按 ID 查询、识别一次故意失败和重演，不依赖仓库相对路径 |

**同步更新的测试。** [录制写入](../../packages/engine/test/playtest-record-output.test.mjs)已扩展原先对 `{through}` 的严格比对。原 [Live](../../packages/engine/test/live-store.test.mjs)、[手动步进](../../packages/engine/test/playtest-capture-step.test.mjs)、[脚本校验](../../packages/engine/test/playtest-input-validation.test.mjs) 曾把 `not:true` 当非法输入。现已换成新的正反例，保留未知字段拒绝、空输入帧、失焦取消与身份冲突的覆盖。快照精确断言已覆盖新增的指针能力。

### 构建和回归命令

在 GodotAI 根目录使用 Node 24 和仓库指定的 pnpm，先构建再测试。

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

### 实机和独立包验收

按 [4.8 构建说明](../godot-4.8.zh-CN.md)准备匹配的 GodotJS Native 和 Web。Web 使用 `full-engine-v1 / template_debug / window` 构建，运行目标为 Chromium、Worker Direct，GameProbe 和 Input Script ABI 均为 1。

可复用匹配的引擎二进制。改动项目控制器后须重建 [SDK 与前端模板](../../apps/playground/scripts/build-frontend.mjs)、[Counter 与 Pointer 审批](../../apps/playground/scripts/build-playtest-approvals.mjs)、封装站点和独立包，使用新模板录制。注意模板只复制固定文件。优先修改已有模块。

用扩充后的现有入口执行下列命令。`FULL` 指向封装站点，`GODOT` 指向同批 Native GodotJS 可执行文件，`OUT` 为尚不存在的结果目录。Full 已包含 Live。[Packed](../../scripts/test/store-parity.mjs) 复用本次 Full 的结果。保留原有 native、react 两个 Counter 用例和三条断言，D2 在同一隔离安装目录独立运行，另存示例结果。这里的 native 指浏览器渲染模板，真实 Native 由带 `--godot` 的命令验收。

```bash
set -euo pipefail
test -d "$FULL"
test -x "$GODOT"
mkdir "$OUT"
pnpm test:store-parity full --site "$FULL" --out "$OUT/full" --suite release
node apps/playground/scripts/browser-playtest-cli-branch-test.mjs --site "$FULL" --godot "$GODOT" --out "$OUT/branch"
node apps/playground/scripts/browser-playtest-store-history-test.mjs --site "$FULL" --godot "$GODOT" --out "$OUT/history"
node apps/playground/scripts/browser-playtest-store-handoff-test.mjs --site "$FULL" --godot "$GODOT" --backend both --out "$OUT/handoff"
node apps/playground/scripts/browser-playtest-cli-dry-run-test.mjs --site "$FULL" --out "$OUT/trial"
node apps/playground/scripts/browser-playtest-ui-test.mjs --site "$FULL" --out "$OUT/ui"
pnpm test:store-parity packed --site "$FULL" --full-results "$OUT/full" --out "$OUT/packed"
```

**收尾标准。** A1–D2 与受影响的原有回归通过，更新[试玩手册](../playtest.zh-CN.md)，记录引擎和站点身份、测试命令、结果及一份可重开的失败录制。出现重复派发、提交身份错位、失焦后残留输入或错误成功时，阻断对应改动合入，保留原档与旁档。未运行的实机项标为待验收。满足上述标准即可结束 V9，第 4 节不作为追加门槛。

## 6. 本轮实施与验收记录

本轮以第 1 节为交付边界。代码变更沿用现有 Live 命令、Store 条件、SQLite 追加事务和 `test` 检查。没有新增进程、数据库表、归档版本或引擎补丁。

### 首轮验收环境与产物

| 项目 | 本次取值 |
|---|---|
| 上游引擎 | Godot 4.8-stable，`6b1d9928daae3867beddb1110a99468b4b09cf34`，官方 4.8 编辑器导入和导出 |
| Native | Linux x86_64，QuickJS-NG，2D 无头 `template_debug`。可执行文件 SHA-256 为 `82cc9a4b73cb42df4ad753f0676c050521c29f27199f6108cbefd65c799b45cd` |
| Web | `full-engine-v1 / template_debug / window`，Worker Direct，GameProbe 和 Input Script ABI 均为 1。模板 SHA-256 为 `4e9ffa273a3c704287c07f282e39e9b635284b3d523db87a4a877cb33c18678e` |
| 站点 | `releaseId` 为 `386a6e36b2c4a67ffc8173054f21038e75aa549c5a8eaf00a30a6df0c961ff05`，`candidateId` 为 `b48faf18ff53d8270b0d14576157c1c64e54dd2b6eae5f45458bbf4f39750155` |
| 验收环境 | Node 24.15，Chromium 154.0.8037.57。SDK 与 Playground 类型检查通过，按第 5 节执行 Node 回归，729 项全部通过，无跳过 |

### 首轮验收结果

- 第 5 节的 Full 共 14 项检查通过，含浏览器版本和 13 个场景。Packed 复用同一批 Full 记录，16 项检查通过。两份报告的 `siteHash` 都是 `b2c6bef7a419e0632488b0ed7af166d878a1fb6e4854ecf54ab0e1fb677fcac5`。
- 分支与试跑检查通过。普通步进条件耗尽后可定位并重演到第 14 步，随后续写到第 16 步。两名并发写入者仅一名成功。试跑从第 2 步推进到第 4、6 步时主档不变。零步、旁档采纳与丢弃、历史替换后的新旧帧 ID 均经核对。
- Store 历史回归通过，Web 录制可在 Native 上从第 3 步恢复并核验到第 4 步。Counter 在 Web 和 Native 的录制、分支、步进共 12 个组合中验证了条件命中与耗尽。两种结果都只加分一次。
- Web 与 Native 双向交接通过。64、129、256 次提交均能通过检查点和完整前缀重演。双端的 Store 和 KV 往返结果一致。8,192 次写入成功，8,193 次写入在第 2 步触发 `frame-capacity`，保留第 1 步。两端均未将失败帧标为已提交。
- Live 的 Counter 在独立输入帧上从 0 到 1，重等 `/count != 0` 不新增帧。SavePointer 的计数为 0 → 1 → 2，轻触按原操作号重发没有重复计数。与相同输入的独立手动录制对照了两帧的 Store、存档槽、触点和事件顺序。五个场景的八个 Worker 均正常退出。
- UI 的 10 个用例均符合预期。正常点击、穿透和连续两次点击通过。遮挡、隐藏、无业务效果、旧 ID 残留、重叠双收、无上报、显式空接收者均能识别。10 份录制均经独立重演。
- 隔离安装的 `@godot-js/playtest@0.1.0` 通过原有 native、react 项目测试和三个[随包示例](../../scripts/playtest-kit/README.md)。Counter 故意等不到 99，退出 1，按回执 ID 查到第 6 步仍为 2。跳跃的第 4、5 步依次为按住、松开。双指取消和右侧点击后的计数依次为 0、1。三份归档均已重演并重开核查。安装包 SHA-256 为 `49e6b4a041eec845133d3d0b905b6818498320c83feb5ee7f3e296ee1752ccb0`。

首轮的引擎报告为 `/workspace/work/v9/full.json`，站点为 `/workspace/work/v9/site`，验收根目录为 `/workspace/work/v9/res`。各项输出和同名日志均保留在验收根目录下，安装包在 `packed/godot-js-playtest-0.1.0.tgz`。这些构建和录制产物仅保留在本工作区。重新执行第 5 节时使用新目录。

### 重开首轮失败样例

第 5 节的 UI 命令将失败样例保存在 `$OUT/ui/stale.godotrecord`，本次 SHA-256 为 `e6893f5ff9b989d72229be7d8ebaaeb6ef8db58907d52b015c39d87374e0af73`。第 2 步后项目留着上次上报的 `counter.plus`。第 3 步的 `passed` 仍为真，实际接收次数为 1、业务计数为 2，期望分别为 2 和 4。两条失败反馈都绑定到第 3 步，整个用例失败。按下列命令重开已查得 `found:true`、`value:2`。复跑后帧 ID 会重新生成。

```bash
OUT=/workspace/work/v9/res
ID=$(node -p 'require(process.argv[1]).results.find(t => t.name === "stale").frameId' "$OUT/ui/result.json")
node scripts/playtest-archive.mjs frame query "$OUT/ui/stale.godotrecord" --frame-id "$ID" --field /count
```

### 代码复审后的复验

发现 Live 轻触已受理、尚未推进时，如果切换绑定或项目恢复运行抛错，下一次空步可能收到旧点击和按键。已用同一条回归覆盖两种中断。脚本按键到首步才交付，未执行的手势随原操作清除，实体松键保留。删除与真实 UI 夹具重复的模拟套件，将 Live 对照录制纳入已有文件校验。

复用首轮的 4.8 引擎，重建 SDK、站点和独立包。类型检查通过，Node 729 项全部通过，Full 14 项、Packed 16 项及 UI 10 例均符合预期。复验重开了两组验收归档和旧 ID 残留样例。独立的 Native 交接、CLI 分支、试跑和带 Native 的历史专项沿用首轮结果。

复验站点为 `/workspace/work/v9/review/site`，结果在 `/workspace/work/v9/review/res`。Full 与 Packed 的 `candidateId` 均为 `cfab2eb493e8914c4c97c3debf84b061220544b7daef29435c903a96c2c8b5c1`。新包位于 `packed/godot-js-playtest-0.1.0.tgz`，SHA-256 为 `e0bbd6116a4b5812bc2f1607c54c2445fa87ae02bcad730188ad66cf625e7efd`。
