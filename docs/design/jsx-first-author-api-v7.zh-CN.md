# GodotAI V7 游戏作者 API 精简重构方案

**A 和 B 已实施。** 计时器只属于 `tick`，配置错误在启动或使用时报告，键表增加四个键。Store Jump 从场景读取目标线高度，移动计分文档给出可直接替换的样式示例。默认跳跃键仍为空格。实际构建和验收见第 7 节。

本文件取代 [V6](archive/jsx-first-author-api-v6.zh-CN.md) 的实施范围，在 [V5](jsx-first-author-api-v5.zh-CN.md) 基础上改动。V7 只表示方案轮次。评审基线为 [GodotAI fe07dd51](https://github.com/linfaxin/GodotAI/tree/fe07dd51) 和 [1game 7b01f612](https://github.com/1GameEngine/1game-engine/tree/7b01f612)。

## 1. 交付目标与边界

接手工程的 Agent 能完成三次局部修改，并给下一位 Agent 留下可复跑的结果。

| 玩家需求 | 作者修改 | 结果如何判断 |
| --- | --- | --- |
| 增加 W 跳跃，保留空格和手柄 | App.tsx 的 jump 绑定 | W 和空格均能跳，两键重叠只产生一次按下，录制可查真实键码 |
| 首跳 12 步后发奖励 | 在 tick 里安排和处理计时器 | 不再按键也能到账。第 1 步起跳，第 12 步未到账，第 13 步得 6 分 |
| 抬高目标线，改变分数样式 | main.tscn 改一个高度，App.tsx 改计分组件 | 线、提示和判定同步，角色轨迹与奖励保持不变，画面可见样式变化 |

保留 `@godot-js/react/game`、两个 renderGame 重载、每局一个 Store、唯一 Driver、原生求解后写回和原有恢复路径。不新增公开函数、组件库、包、协议字段、全局状态或第二条物理循环。除计时器的回调归属外，保留其他规则能力的归属。项目尚未发布，直接更新调用方和文档，不维护兼容分支。

## 2. 两轮评审后删掉了什么

第一轮由三个独立子会话分别核查类型与回调、输入与测试、原生场景与模板。第二轮交叉检查同一个隔离原型，复核组合行为、测试误报和交付依赖。以下为最终取舍。

| V6 建议 | 复核结果 | 本轮决定 |
| --- | --- | --- |
| 用 Slot、条件泛型和拒绝访问器控制所有能力 | V6 附录的精简模型中，显式指定泛型能在缺少配置时开放 random 和 pointerEvents。展开可选 seed 的对象，即使只调用 held 也会误报 | 删除这套推导和访问器。计时器按固定阶段划分，配置问题直接在使用点报错 |
| 同时移动 external、enqueueNative、writeback | 定时器能复现无按键时奖励漏发。其他三个接口没有相同的失败证据 | 只移动 schedule、timerDue。原生事件和两种写回保持现状 |
| 新增 axis、justPressed、pressCount 和短按模式 | 原版移动计分只看 held，Store Jump 需要快速点按移动一步。两份 Store Jump 是同一玩法的不同版本 | 保留 held 和有序 edges。短按补偿、重开优先和失焦取消留在玩法中 |
| 公开 GameScene，把 ctx.scene 移到 options.scene | 影响 8 个场景入口。只有刚体、二维关节和 Jolt 三个 App 对原生样本做类型转换。移动平台的业务断言只读 Store | 删除新接口和全量迁移。保留现有启动、采样、读回和恢复校验 |
| 给三处断言增加完整姿态校验 | 实验表明现有类型守卫可复用，也会使只提供 y 的测试样本失效。改变了损坏观测的处理方式，超出本次目标 | 暂缓。若实际发现误判，先在对应模板复现并做局部检查，不与本次改动绑定 |
| 增加几何转换、强制拆 sim.ts、封装样式组件 | 当前目标线静态、水平，与玩家同父。Godot 原生 Label 支持主题覆盖 | 只保留一个场景高度和现有组件示例。复杂玩法按需拆文件 |

参考 [1game 的移动模板](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/skills/1game-create/assets/new-game-template.tsx#L45-L52) 保留直观的方向差计算。借鉴[角色尺寸测试](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/cli-1gameplay/test/character-motion.integration.test.ts#L182)的方法，改一个参数，同时核对应该改变和必须保持的结果。只有新的独立玩法重复同一问题，且局部代码已有可复现的错误或维护成本，才重评公共抽象。

## 3. 工作 A · 收紧计时器并补齐输入

**主要文件**为 [SDK game.ts](../../scripts/jsb.react/src/game.ts)、[项目编译测试](../../apps/playground/scripts/project-react-template.test.mjs)、[规则及输入测试](../../apps/playground/scripts/playtest-jsx.test.mjs)、[浏览器按键测试](../../apps/playground/scripts/browser-playtest-jsx-test.mjs) 和 [SDK 说明](../../scripts/jsb.react/README.md)。这些改动共用 SDK 入口和测试夹具，建议由一人负责。

### A1. 计时器只属于 tick

从 Step 移走 `schedule(name, dueStep)` 和 `timerDue(name)`，加入 Tick。在 run 中把两项实现从共用 scope 移到已有的 clock，保留调用前的 check()。不要在 onInput 上保留空函数或别名。保持回调同步、暂存状态可读和失败步不发布的约束。

| 作者写法 | 谁处理按放 | 谁处理计时器 |
| --- | --- | --- |
| 仅 onInput | onInput，可单独处理纯输入帧 | 无。需要延时规则时加 tick |
| 仅 tick | tick 在物理步接收 edges 和 held | tick |
| 同时提供 | 有按放时先执行 onInput，tick 只看 held 和本步暂存状态 | tick，纯输入帧不推进物理时间 |

启用指针仍要求 tick，禁用纯输入帧。双回调游戏需要延迟响应时，可由 onInput 将意图提交到 Store，tick 消费意图并按实际步号安排奖励。只需要按物理步响应的游戏直接写 tick。以下片段使用既有规则名，假设已配置 seed 和 jump，状态含 jumps、score。

```ts
tick({ input, step, read, schedule, timerDue, random, commitChange }) {
  const pressed = input.edges.some(e => e.action === 'jump' && e.pressed)
  if (pressed && read().jumps === 0) schedule('reward', step + 12)
  const reward = timerDue('reward') ? 1 + random('reward') % 7 : 0
  if (pressed || reward) commitChange('update', d => {
    if (pressed) d.jumps++
    d.score += reward
  })
}
```

片段演示计时，不替换 Store Jump 的接地、重开和旧奖励过滤。保留[已有控制器的到期语义](../../packages/engine/src/playtest/game.ts#L1091-L1106)，不为到期事件生成输入。

**验收。** 两种包含 onInput 的写法都应在 App.tsx 拒绝访问计时器，两种含 tick 的写法都能使用。原有越期测试从 onInput 保存 schedule，改为保存 read 并明确匹配 `onInput has ended`，避免“方法不存在”也算通过。另测 tick 保存的计时函数在离开回调后失效。

新增四帧用例，使用测试专用奖励 100 分。首次按下 add 得 1 分，物理步 1 安排物理步 2 到期。新实例按同一帧序列重演。

| 归档帧 | 类型 | 模拟步 | 分数 | 到期次数 |
| --- | --- | --- | --- | --- |
| 1 | 纯输入，按下 | 0 | 1 | 0 |
| 2 | 物理步 | 1 | 1 | 0 |
| 3 | 纯输入，释放 | 1 | 1 | 0 |
| 4 | 物理步 | 2 | 101 | 1 |

### A2. 在错误发生处给出可操作的提示

| 触发条件 | 处理位置与预期 |
| --- | --- |
| 未启用指针且 actions 为空，或 assertions 为空 | 启动时在创建 Store 和 Driver 前指出字段。纯指针仍允许空 actions |
| 未提供 storage 却调用 readStorage 或 writeStorage | 在 SDK 方法先执行生命周期检查，再指出方法名和缺少 storage。配置空对象仍合法 |
| 未启用 pointers 却调用 pointerEvents | 同样检查生命周期，提示需设置 `pointers: true`。已启用且没有事件时仍返回空数组 |
| 未提供 seed 却调用 random | [引擎已有明确报错](../../packages/engine/src/playtest/game.ts#L1392-L1404)，保留并加回归，不重复实现 |

继续用现有 ruleError 和宿主诊断。缺少配置的调用在本版仍可能通过 TypeScript，文档应明确运行时限制。禁止让错误步提交分数或发布成功帧。未知键、空绑定、重复键、状态版本、键数量和断言数量仍由已有校验负责，不在 SDK 复制协议限制。

### A3. 只扩现有键表

在 [keyNames](../../scripts/jsb.react/src/game.ts#L55-L80) 加 `ArrowUp → KEY_UP`、`KeyW → KEY_W`、`KeyS → KEY_S`、`Enter → KEY_ENTER`。同步测试夹具的物理键码与 Godot 枚举、[模板键位清单](../../apps/playground/playtest-template-jsx/README.md)。继续从同一张表生成类型和映射。无需修改 Driver、手柄采样、录制格式或工作台的 [key_tap](../../packages/engine/src/browser/dedicated/worker-interaction.ts#L17) 命令。

- 新增 W 的验收变体写成 `jump: ['KeyW', 'Space', 'Gamepad0.Button0']`。现有 HUD 只显示首键，预期提示为 W。保留空格和手柄。独立的替换键测试才要求旧键无效。默认工程绑定保持不变。
- 每个新键和 Space 同绑 add，依次按空格、按新键、松空格、松新键、再按新键，预期 1、1、1、1、2。分别跑普通 Driver 与录制采样。未知 `KeyWW` 仍应编译失败。
- 用现有浏览器脚本聚焦画布后通过 `page.keyboard` 验证物理码、HUD、录制来源和重演。直接发送动作名不能证明键位生效。保留短按、失焦、接管和同批有序输入的既有结果。

## 4. 工作 B · 目标线只改一处，样式沿用已有组件

**主要文件**为 [Store Jump 场景](../../apps/playground/playtest-template-store/main.tscn)、[启动装配](../../apps/playground/playtest-template-store/start.ts)、[模板 App](../../apps/playground/playtest-template-store/App.tsx)、[交接版 App](../../examples/store-jump/game/src/App.tsx)、[投影测试](../../apps/playground/scripts/playtest-template-projection.test.mjs) 和[目标线浏览器测试](../../apps/playground/scripts/browser-playtest-store-test.mjs)。本项按原有键位开发，无需等待 A。

**目标线。** 保留 Goal 节点、颜色、宽度和两端 x，将高度放到一个属性。下列两行替换原场景中 Goal 的 points 定义。

```ini
position = Vector2(0, 184)
points = PackedVector2Array(24, 0, 616, 0)
```

挂载后在 start.ts 中查找同父级的 Goal，确认它是 Line2D 且 position.y 有限。查找失败直接指出 Goal，沿用 mountLevel 的清理。将高度传给 `createGame(player, goal.position.y)`，两版 App 都通过参数给 HUD 与 `pose.y < targetY` 使用。删除两处 184 常量，保留提示位置 `targetY - 29`、越线锁存及重开清零。无默认高度兜底，不增 Store 字段。

用现有场景解析器检查 Goal 与 Player 同属根节点、目标线高度和两端局部坐标。投影测试核对渲染出的按键提示、计分和目标标签位置。默认版和交接版都用相同的角色高度 y = 175 验证越线判定，目标线为 184 时越线，改为 160 后未越线。这里只支持这份模板的水平线。变换、斜线和运行中移动目标另按玩法处理。

**成对验收。** 使用[交接版 running-jump](../../examples/store-jump/tests/jump.json#L57-L82) 的相同输入分别录制。保持原清单独立，候选用独立预期，不能由被测代码计算测试答案。

| 项目 | 原版 y = 184 | 仅将 Goal 改为 y = 160 |
| --- | --- | --- |
| 目标提示 y | 155 | 131 |
| 越线 | 第 11 步为假，第 12 步为真 | 最高点 y = 175，全程为假 |
| 其他行为 | 第 13 步 6 分，第 19、20 步 y = 175，第 39 步接地 | 逐步运动、接触、区域事件和奖励与原版相同 |

对比画面，线与提示一起上移 24 像素。保留原版 184 的独立预期，单独处理候选，不能简单替换测试里的全部 184。更新[交接指南](../../examples/store-jump/AGENTS.md#L39-L41)中过时的两处改线说明。

**样式。** 修改[移动计分说明](../../apps/playground/playtest-template-jsx/README.md#修改分数样式)，保留默认画面和 `Text` 接口。原提案使用 `@godot-js/react/engine-components` 的 Label。4.8 真实试玩中该写法通过编译，但默认组件配置拒绝 `position`，报 `E_PROPERTY_UNSUPPORTED`。改用已有的 `EngineNode` 与 Godot 原生 Label，挂载时用主题覆盖设置 20 号橙黄色文字。浏览器测试直接提取说明中的两段代码，编译、运行并验证标签可见性、字形高度、颜色和计分后的图像变化。观察接口只读可见性，不假设原生控件已导出 `text`。

## 5. 开工前的验证记录

### 5.1 验证结果

在 fe07dd51 的隔离源码副本中，按 A、B 修改 SDK 和模板并构建。探索阶段还试过三个原生姿态守卫，随后移除并复跑精简版本。下表只记录当时的评审实验，正式实现和验证结果见第 7 节。

| 验证 | 结果 | 适用边界 |
| --- | --- | --- |
| TypeScript 6.0.3 | 复现 V6 附录的漏报和误报。直接移动两个计时器声明后，5 个合法样例通过，2 个误用样例在 App.tsx 指出具体方法名 | 验证了现有重载，无需扩展泛型 |
| 精简原型 Node 回归 | **130 项通过，0 失败，0 跳过**。原 116 项上补 8 组键位、1 组四帧重演、4 组缺配置、1 组空映射测试 | 使用真实 SDK、控制器和采样器，Godot 节点由夹具模拟。基线未包含新增的 14 项 |
| 回调与重演 | 四帧分数 1、1、1、101，新实例重演停在第 4 帧。另测跨步调用 schedule 和 timerDue 均报 tick has ended，失败步无成功帧 | 内存重演，不等同于磁盘归档和实机验收 |
| 模板编译 | 用项目编译器和缓存的 Godot 4.6.1 Web 声明，Full 模板 10 项及 W 交接版、160 高度、Label 样式三个变体均通过 | 使用旧版声明做静态对照，未运行该版本的游戏 |
| 环境对照 | 本机编辑器为 4.6.1。使用本地原生声明时，基线和候选均在二维关节与 Jolt 遇到 PhysicsServer 方法等类型错误 | 不能据此判定为本轮回归。也不能宣称已通过 4.8，须在同修订的 4.8 环境复核 |

### 5.2 评审当时的开工判断

| 工作 | 决策 | 依赖和结束条件 |
| --- | --- | --- |
| A · SDK、键位、类型和规则测试 | **立即开工** | 在一个改动中同步类型、运行时和夹具。第 3 节正反例通过 |
| B · 目标线、两版 App、样式文档 | **立即开工，可与 A 并行** | 先用现有 Space 和动作脚本验收。新 start.ts 与两版 App 必须同批更新 |
| 准备 Godot 4.8 环境和基线 | **现在开始准备** | 按[构建说明](../godot-4.8.zh-CN.md)准备正式声明、匹配的原生运行时、Full 和 2D 站点。原版和候选各自留存构建身份 |
| 合并后的真实试玩、Kit 交接 | **等待 A、B 和匹配的 4.8 构建** | 检查真实键位、画面、归档重演、接管、重开和新 Kit。未通过前不能宣告可交付 |
| V6 删除或暂缓项 | **本轮不开工** | 不预留空接口，不为这些方向安排前置重构 |

## 6. 复验与交付

在仓库根目录使用 Bash、Node 24、pnpm 10.11。干净检出先执行完整构建。使用带 GodotJS 的 4.8 编辑器设置 `GODOT`，在 `tests/project` 安装依赖后运行 `pnpm -C tests/project gen:types` 生成原生声明。实测单独运行 build:packages 会因缺少 `scripts/out/jsb.runtime.bundle.d.ts` 失败。完整构建先生成运行时产物。

```bash
set -euo pipefail
pnpm install --frozen-lockfile
pnpm run build
node --test --test-concurrency=1 \
  scripts/jsb.react/tests/{engine-modules,game-start}.test.cjs \
  packages/project-tools/test/{compiler,environment}.test.mjs \
  packages/engine/test/{playtest,playtest-rigid-body}.test.mjs \
  apps/playground/scripts/{project-react-template,playtest-jsx,playtest-template-projection,playtest-approval,worker-sdk-proof,full-engine-release,store-parity-plan}.test.mjs \
  scripts/agent-kit/*.test.mjs
```

新增案例在现有测试文件中。检查原生声明相关测试是否跳过，不能仅凭测试总数判断。字符串替换构造的候选必须确认确实替换了目标片段。原版、新版分别在匹配环境重新录制，按同一平台相同输入比较。

完成 [4.8 Full/debug Direct 站点和 Agent Kit 准备](../../scripts/agent-kit/README.md) 后，将 FULL 和 BROWSER_EXECUTABLE 设为绝对路径。在同一版本站点先验证默认 starter，再验证覆盖了交接文件的游戏。

```bash
set -euo pipefail
: "${FULL:?Full/debug Direct 站点}" "${BROWSER_EXECUTABLE:?Chromium 路径}"
OUT=$(mktemp -d)
echo "$OUT"
export KIT="$OUT/kit"
node apps/playground/scripts/browser-playtest-jsx-test.mjs --site "$FULL" --out "$OUT/jsx"
node apps/playground/scripts/browser-playtest-store-test.mjs --site "$FULL" --out "$OUT/store"
node scripts/agent-kit/build.mjs --site "$FULL" --out "$KIT"
CLI="$KIT/tools/node_modules/.bin/godotai-playtest"
cp -R "$KIT/starter" "$OUT/game-project"
(
  cd "$OUT/game-project"
  "$CLI" test tests/jump.json --site "$KIT/site" --out "$OUT/starter-test"
)
cp -R examples/store-jump/. "$OUT/game-project/"
(
  cd "$OUT/game-project"
  "$CLI" test tests/jump.json --site "$KIT/site" --out "$OUT/handoff-test"
  "$CLI" extract "$OUT/handoff-test/restart-timing.godotrecord" --from 111 --to 112 --out "$OUT/restart.godotrecord"
  "$CLI" verify "$OUT/restart.godotrecord"
)
```

上述浏览器脚本同时覆盖新增键位、样式和目标线对照。复验时还要核对以下事项。

- 核对两份 result.json 的 capture、replay、checks 和构建身份。starter 原有 5 项检查与交接版原有 5 例 104 项检查均保留。重开第 25 步为 6 分，第 27 步为 0，第 42 步为 5 分。核对第 111 步恢复后的首步。
- 在覆盖后的工程目录运行 `node "$KIT/tools/play.mjs"`，关闭录制，验证短按、跳跃、奖励、重开及 HUD。另在候选副本试 W、目标线和样式。分别记录实际键盘、采样手柄和实体手柄的覆盖情况。
- 在同修订的 4.8 Full 与 2D 验证相应 10 和 9 个项目编译。以 [V5 复验步骤](jsx-first-author-api-v5.zh-CN.md) 核对受影响的原生与 Web 路径。若关节错误在匹配的 4.8 环境仍存在，先复跑基线并定位差异，不通过放宽类型或改求解器来消除报错。
- 重新生成站点、批准清单与 Kit，交接时更新 Kit 摘要、游戏构建标识、测试结果及未测项。交接工程只覆盖部分 starter 文件，严禁用旧 Kit 混测新版 App。失败时整项回退相应改动及其调用方，重新生成匹配产物。无需增加兼容代码。

## 7. 实施与交接结果

**本轮范围已完成。** 使用 Godot 4.8-stable `6b1d9928`、Emscripten 6.0.12、Linux x86_64 和 Chromium 154。原生编辑器启用 QuickJS-NG，Web 使用 Direct。Full/debug 与启用试玩的 2D/release 分别构建，均通过引擎源码校验。验证结果对应本地生成的版本。

| 复验 | 结果 |
| --- | --- |
| 第 6 节自动测试 | 4.8 重新生成原生声明后，192 项通过，0 失败，0 跳过。纯输入与物理步交错时分数为 1、1、1、101，重演停在第 4 帧 |
| 项目编译 | Full 的 10 个、2D 的 9 个项目都通过。二维关节和 Jolt 在对应 Web 声明下正常。2D 另录制并重演 24 步，移动计分第 12、24 步的 x 均为 160 |
| 移动计分 | Chromium 按键逐帧核对键码、按放与计分。J、上方向键、W、S、回车分别和空格组合，累计 10 分，导出重演通过。默认和修改版的 Web、原生归档双向核验均通过，第 12、24 步的 x 分别为 160 和 172 |
| 样式 | README 的两段代码直接用于测试。原生标签收到 20 号和指定颜色，画面上分数字形高度从 10 增至 14 像素，橙黄色分数随按键更新。将示例中的 `font_size` 改用双引号，浏览器录制和重演也通过 |
| Store Jump | 原有 26 项浏览器检查通过。W 变体显示 W，依次用 W、空格、模拟手柄按钮起跳，最终 3 跳 6 分，归档重演通过。目标线对照中线与提示均上移 24 像素，第 4 节表中 44 步判定与不变量符合预期 |
| 与 fe07dd51 对照 | 用同一修订引擎分别构建基线和本版。在 Web 内、原生内各比较 5 例 256 步，输入、按住状态、Store、效果、原生观测、断言和检查点逐步一致 |
| Kit | 重新生成批准清单并打包，校验摘要后在新目录解压。默认工程 5 项通过，覆盖交接文件后 5 例 104 项通过。第 25、27、42 步的分数为 6、0、5。从第 111 步检查点恢复，只重演第 112 步，核验一致 |
| 关闭录制 | 在新浏览器上下文用玩家页实测。向右短按从 x = 64 到 70，空格起跳后得 6 分，落地，再按 R 回到初始位置和计分画面 |

Godot 4.8 重存的场景和加了无关 `AnimationPlayer` 的副本都通过了投影测试。后者与原场景逐步对比，44 步的输入、游戏状态、物理观测和断言一致。浏览器用交接版的 `README.md` 和 `src/App.tsx` 覆盖默认工程后，目标线为 184 的基线工程与交付包的 10 个游戏文件逐一相同，`artifactId` 也一致。

### 构建标识

| 对象 | 标识 |
| --- | --- |
| 基线 Full releaseId | `1abd908c54e8dad80101abb56eecf9396f1bd88c862cafd71d0ae25881a56292` |
| 本版 Full releaseId | `18d8baf0a93091d7394f452c1081640cd1a1e5bc8644fab5e16417e482d7beee` |
| 本版 2D releaseId | `0a87dbb82cb268cf15f7c5fef0ce13b091f4920fe4b8c450d7fb29aa24d34d98` |
| Kit SHA-256 | `9c3c40db2fae19d1d9a2993fc2f4451046429f58d5c06671843805c2da2b284d` |
| 默认工程 artifactId | `b325811f94ac7a6a36c57ff9e0c3c5880dea809b54ba80f7d0436a6a39f6ffc4` |
| 交接版 artifactId | `48e9ccfd2cfe902e05aa0553862c69479c6c847b84b63670d7da49287a9c091d` |

本地交付目录为 `work/author-api-v7/`，包括 Kit、完整 Store Jump 工程、摘要与 `evidence/` 中的报告和截图。归档留在工程外。独立使用仓库内的 [examples/store-jump](../../examples/store-jump/AGENTS.md) 时，仍需先复制匹配的 starter。

**边界与复验注意事项。** 手柄验证采用浏览器采样模拟，未连接实体手柄。首次导出 2D 站点时编辑器退出报告 `singleton` 为空，复用同一份已导入资源重新导出后通过。浏览器检查约 38 MB 归档导出时，首次超过 35 秒，单独将该下载的测试等待上限改为 90 秒，未调整运行时超时或断言。
