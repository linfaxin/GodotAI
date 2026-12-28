# GodotAI V5 · 统一游戏作者 API 的最小实施方案

**V5 的全部试玩作者模板和 Agent Kit 已统一使用 `@godot-js/react/game`。** 改计数器见[第 5 节](#5-默认-react-计数器)，改跳跃游戏和复验交接包见[第 6 节](#6-agent-kit-与-store-jump)，涉及求解后速度时见[第 7 节](#7-移动平台)。[第 8 节](#8-其余模板与最终验收)列出最终范围、回归结果和平台限制。

这是三路独立评审和交叉验证后的新方案，取代 V4 的实施顺序。评审基线为 [GodotAI e993017a](https://github.com/linfaxin/GodotAI/tree/e993017a5ddeb51e82b9f75a1ee505146247c30f) 和 [1game 7b01f612](https://github.com/1GameEngine/1game-engine/tree/7b01f6122d5d94fef303608de6baa68d78a1f311)。[模板](../../apps/playground/playtest-template-jsx/App.tsx) 现已接入 [React SDK](../../scripts/jsb.react/src/game.ts)。从[项目说明](../../apps/playground/playtest-template-jsx/README.md)开始修改和复验。

## 1. 一位新 Agent 如何完成一次修改

从项目指南运行原版，打开 `src/App.tsx`。把速度 300 改为 360，为加分绑定 J，再把达标条件改成 2 分。只改这个文件。按住右键 12 个物理步，x 应从 100 到 172，松开后 12 步仍为 172。依次按空格、按 J、松空格、松 J、再按 J，画面和录制中的分数应为 1、1、1、1、2，只有最后一次达标。重开归档从头重演，核对同一步的画面、Store 和断言。交接时记录修改位置、复验命令、构建标识和未测项。

**唯一入口**是 `@godot-js/react/game`，首批公开四个值。每个游戏用一次 `renderGame`，每局一个根 Store、一个驱动。保留 [src/start.ts 的单行转发](../../apps/playground/playtest-template-jsx/start.ts) 满足工具约定。规则多时像 [1game 的角色示例](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/skills/1game-animation/assets/character/game.tsx) 一样，将纯计算提取到 `sim.ts`，由 App 调用。拆文件无需增加注册机制或让作者声明第二套规则类型。

下面是保持现有玩法和归档字段的默认示例，以上改动作为验收变体。

```tsx
import * as React from 'react'
import { createGameStore, renderGame, Rect, Text } from '@godot-js/react/game'

type State = { x: number, score: number }
const { useStore, bindStore } = createGameStore<State>({ x: 100, score: 0 })

function Game() {
  const x = useStore(s => s.x)
  const score = useStore(s => s.score)
  return <>
    <Rect x={x} y={160} width={24} height={24} />
    <Text x={24} y={24} text={`Score ${score}`} />
  </>
}

export const start = renderGame(Game, {
  bindStore,
  stateVersion: 'runner-v1',
  actions: { left: ['ArrowLeft', 'KeyA'], right: ['ArrowRight', 'KeyD'], add: ['Space'] },
  onInput({ input, commitChange }) {
    const n = input.edges.filter(e => e.action === 'add' && e.pressed).length
    if (n) commitChange('score', d => { d.score += n })
  },
  tick({ input, delta, commitChange }) {
    const dir = Number(input.held('right')) - Number(input.held('left'))
    if (dir) commitChange('move', d => {
      d.x = Math.max(0, Math.min(900, d.x + dir * 300 * delta))
    })
  },
  assertions: {
    scored: { kind: 'target', test: s => s.score > 0 },
    inBounds: { kind: 'invariant', test: s => s.x >= 0 && s.x <= 900 },
  },
})
```

## 2. 首批只解决三个问题

### 让玩法代码看不到底层装配

把 [V3 的 game.ts](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-template-jsx/game.ts) 移入 React 包。复用已有的 Store、控制器、React 订阅、启动与清理。模块只保存初始定义，启动时为每局创建独立实例。`bindStore` 只传给 renderGame，组件通过 `useStore` 读取已发布快照。规则用 `read()` 读本步暂存状态，经同步 `commitChange` 写入。回调退出撤销访问权。Rect、Text 直接包装 [EngineNode](../../scripts/jsb.react/src/engine.ts)，由当前局提供原生构造器。

### 让每一次按放只处理一次

[V3](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-template-jsx/game.ts#L100) 对只有 tick 的游戏也开放了纯输入帧。同批按下再松开可能被空处理器消费，下一步收不到按键。V5 用同一个 renderGame 的两个 TypeScript 重载约束它，键盘和手柄按下表分配按放序列。

| 作者写法 | 谁能读按放序列 edges | 纯输入帧 |
|---|---|---|
| 只写 tick | tick 读 edges 和 held | 不设置 inputFrames 和 applyInput。拒绝纯输入请求，按物理步交付 |
| 只写 onInput | onInput 读 edges 和 held | 处理一次，模拟步不变 |
| 两者都写 | 有按放时先调用 onInput。tick 只读 held、最新暂存状态、step 和 delta | 仅执行 onInput。要在下一步执行的跳跃请求写入 Store |

启用 `pointers: true` 后必须提供 `tick`。指针事件只交给 `tick`，即使同一步还有按键变化。此时所有输入都按物理步交付，拒绝纯输入帧，避免点击被提前消费。

首批沿用六个键盘按键、现有动作和断言目录、60 Hz、首个输入后推进。键名类型从运行时键表推导，每组至少一个键。启动前仍检查重复绑定。两种回调和 recipe 用同步块体，类型约束返回 `undefined`，保留运行时同步校验。任何失败不得发布成功帧。

### 让 SDK 能随现有发行版交付

| 可并行开工的工作 | 文件和改法 | 完成证据 |
|---|---|---|
| A · 作者接口 | 新增 `scripts/jsb.react/src/game.ts`，迁入现有实现。通过 [start(ctx).godot](../../packages/project-tools/src/runtime-entry.ts#L89) 按局取 Key、节点和资源。公开声明由 tsc 生成，只引用可解析类型 | 三种写法通过。未知键、空键组、错动作、缺回调、双回调的 tick 读取 edges、异步 tick 和异步 recipe 均在 App 报错 |
| B · 构建与发行 | 在 [React 包](../../scripts/jsb.react/package.json) 注册 `./game` 和对 engine 的构建依赖，在[模块表](../../scripts/jsb.react/engine-modules.cjs) 登记 game 和 `/engine-sdk/game.d.ts`，在 [vendor](../../apps/playground/scripts/full-engine-release.mjs#L62) 加同名成员。按下述方法处理 CJS | 开发及生产模式无 Godot 环境也能导入。对私有产物改一个字节，构建校验必须失败。正式发布描述能解析声明和运行模块 |
| C · 模板与验收 | 只改 [JSX 项目打包分支](../../apps/playground/scripts/build-frontend.mjs#L43)，去掉本地 game.ts 和 8 个引擎源码文件。保留 [Driver.ts](../../apps/playground/playtest-template-jsx/Driver.ts) 和 driver.tscn。同步项目、输入、浏览器测试及模板说明，准备 4.8 环境 | 模板默认选中 App。包内实际从 SDK 加载。启动、重开、错误、提前取消均只释放一次驱动。默认游戏和其他模板仍通过原测试 |

**合并方式。** A 负责 game.ts，B 负责包、构建及发行文件，C 负责模板和验收。先固定第 1 节示例、驱动字段及模块名。A、B、C 可以并行准备，B 依赖 A 的实际导出，C 的最终验收依赖 A 和 B。合并为一个可运行的 PR，避免只发布声明或给模板留下无法解析的导入。

**只新增一个私有构建产物。** React 是 CJS，engine 的 playtest/game 提供 ESM。直接静态导入在当前 Node16 配置下触发 TS1479。用 [现有 esbuild](../../scripts/jsb.react/build.mjs) 一次打包游戏侧 Store、控制器、组名和同步检查到 `dist/internal/game-runtime.js`。仅内部用 import 类型查询，运行时加载该私有文件。保持单一 Store 构造器，不打入浏览器 SDK 或 SQLite。公开的 `dist/game.js` 仍由 tsc 产出。构建与 [worker-sdk-proof](../../apps/playground/scripts/worker-sdk-proof.mjs#L46) 共用同一打包函数，后者在内存重建并逐字节比较。复用[现有声明收集](../../apps/playground/scripts/build-shell.mjs#L29)和[发布校验](../../packages/project-tools/src/environment.ts#L133)。

**保留静态驱动。** SDK 在挂树前一次注入 group、keys、playtest。Driver 只声明它需要的几个方法，入组和结算计数都读取同一个 group。无需新模块路径、驱动生成器、保留目录、编译器分支或第二套时钟。新模板不再暴露 `./game` 别名。

## 3. 什么时候才能扩大范围

| 决策 | 放行条件 | 现在可做的准备 |
|---|---|---|
| 合入首批 | 通过第 4 节的正式发行与双端验证，匹配版本的工程可导出重开，交接者只改 App 完成第 1 节任务 | A、B、C 全部可启动 |
| 替换默认入口（已完成） | [Counter](../../apps/playground/playtest-starter/App.tsx) 按一下计一次，保持不连加。保留现有输入、历史、只读看帧、接管和原地恢复。更新[批准清单](../../apps/playground/scripts/build-playtest-approvals.mjs)，验证编辑后的副本不会继承原批准 | 新建 React 工程和导出的 counter-template.json 使用同一份文件。原生示例和 Store Jump 继续独立验收 |
| 切换 Agent Kit（已完成） | 用新的 Kit starter 叠加[真实交接工程](../../examples/store-jump/AGENTS.md)，重跑 [5 例 104 项检查](../../examples/store-jump/tests/jump.json)，另核对玩家页 HUD、首屏短按及恢复后第一步。无前文的下一位 Agent 能在新目录复验 | 固定原输入、预期和画面，验证场景脚本移除旧驱动后只有一个结算者 |
| 移动平台（已完成） | 检查第 0 步、单驱动、60 Hz、结算钩子、反向接触和跳离。恢复后第一步必须与从头重演一致 | 复用既有求解后写回，保留场景内的接触重建 |
| 完成统一（已完成） | 双跳、指针存档、滚动、刚体、关节和 3D 均从 App 开始。Full 10 项、2D 9 项通过导出、重开和编译 | 旧控制器示例移入测试目录，工作台和发行清单移除原生计数器，教程只保留作者入口 |

**物理先做两个项目。** [Store Jump](../../examples/store-jump/game/src/App.tsx) 在 tick 内移动并立即查询区域，重开需要清原生接触，保留按键与随机流。奖励验证第 25 步 6 分、第 27 步归零、第 42 步 5 分，第 112 步清除旧接触。先让场景保留自己的运动方法，用现有作用域写回与 [PlaytestGame](../../packages/engine/src/playtest/game.ts#L371) 做内部装配。不能把控制器或可长期写入的 Store 暴露给作者。

[移动平台](../../apps/playground/scripts/browser-playtest-platform-test.mjs#L30) 必须在求解后写回。首先确认第 0 步、单驱动、60 Hz 和结算钩子，缺失时不得绕过写回。第 81 步平台与接触速度方向相反，第 92 步跳离继承负速度，恢复后也要一致。只有两个场景在实机上确实重复使用同一种能力，才把它提到公共 API。暂不公开 `world` 工厂、命令层、绑定层或新生命周期协议。

[纯指针项目](../../apps/playground/playtest-template-pointer/App.tsx)设置 `pointers: true` 和 `actions: {}`，在 `tick` 中读取 `pointerEvents()`。未启用指针时，至少声明一个动作。

**移出必做清单。** 空断言、自动开局、全套 UI 组件、通用触控分发及独立测试框架都等具体玩法提出需求。自动开局必须解决[录制前先保存资产](../../apps/playground/src/workbench/playtest-panel.ts#L1501)与第 0 步的冲突，不能简单删除等待首次输入的判断。已有项目必需的手柄、触摸、存档和恢复行为随项目保留。

## 4. 首批验收与复验命令

### 实施结果

- [正式 SDK](../../scripts/jsb.react/src/game.ts) 公开四个值。三种回调组合编译通过，未知按键、空绑定、拼错的动作、缺少规则、重复读取按放序列、异步 tick 和异步修改函数都在 App 位置报错。启动、取消、移除驱动时抛错均有清理测试。
- [构建校验](../../apps/playground/scripts/worker-sdk-proof.mjs) 重新生成并逐字节检查私有运行时。5 个包共 963 个产物通过冻结校验。独立用例修改一个字节后验证失败。开发和生产模式均可在没有 Godot 全局对象时加载 SDK。
- React、工程编译、发行、模板、输入和 Agent Kit 等相关回归串行通过 464 项，无跳过。并发编译引擎时曾有一项既有纹理刷新测试失败，该文件独立复跑及完整串行复跑均通过。另有 96 项 React 构建测试通过，原生 CLI 测试用官方 4.8 编辑器导入临时工程并生成脚本缓存，再交由 4.8 QuickJS 运行。
- 用 Godot 4.8-stable 源码构建 2D 原生 QuickJS 调试模板，实测原版与修改版第 12 和 24 步分别保持在 160、172。追加一次包含两次短按的纯输入帧后均为 2 分，模拟步保持 24。

### 发行与交接

GodotJS 4.8 Full/debug Direct 站点的发行标识为 `fc60a35ddb04532a1a4727292e34ab2dd5a707fcf79e1df781676c93c6083789`。从这份站点的真实引擎采集 API，分别生成开发和生产包。两种模式均编译成功，将导入改成未注册的模块会在 `App.tsx` 第 2 行触发 TS2307。

- 在 Chromium 154 从工作台导出工程，修改版只改 `/src/App.tsx`。Node 按相同发行描述重编的构建键、产物 ID 和各分包摘要逐项匹配浏览器记录。工作台使用分包，下面的命令行用单个 PCK，分别在同一打包方式内比对。
- [浏览器测试](../../apps/playground/scripts/browser-playtest-jsx-test.mjs) 检查了真实按键样本、分数标签、方块和右侧边界。原版录制 283 帧，终点 x = 900、1 分。修改版录制 95 帧，终点 x = 118、2 分。两份归档重开后均从头重演成功。真实按键持续时间会影响帧数和终点，精确步数以脚本为准。
- 原版与修改版分别完成 Web 录制 → Native 核验、Native 录制 → Web 核验，共 4 次。固定脚本的第 12 和 24 步位置均符合预期。独立会话读取导出工程内说明后，仅修改 App 的三行，重新录制并核验了原版和修改版。该会话也重新录制了键盘组合，136 帧全部重演通过。
- 现有默认 Counter 的浏览器录制、看帧、恢复、接管、分支与延迟绑定回归通过。原 Agent Kit 的 starter 叠加 Store Jump 通过 5 例 104 项检查。移动平台第 81 步平台速度与接触速度方向相反，第 92 步跳离时水平速度约为 −120，恢复后的分支与从头重演一致。这些是原有项目的回归基线，后续切换仍须在迁移版上重复验收。
- [2D 发布模板](../playtest.zh-CN.md#用-2d-发布模板验收) 也完成了生产与开发模式编译、缺模块反例及原版 24 步录制重演。第 12 和 24 步位置均为 160。本次 2D 发行标识为 `0d7d62e6f08fba540f24247d691f25b957e3a991f4685872c0ee4dc14e5ed0f0`。

### 工程体积和启动开销

用同一 2D 编译测试配置，对照 e993017a 和本次实现。空工程只保留空的启动函数，移动计分使用各自模板。下表用未压缩的单个 PCK 计量。启动测量交替运行两个版本，记录原生 4.8 调试程序从创建进程到 `--headless --fixed-fps 60 --quit-after 6` 退出的耗时，每组预热一次后取 9 次中位数。表中为引擎编译完成后的复测值，包含进程创建与退出时间。耗时波动大于两组中位数的差值。

| 工程 | 之前的 PCK | 现在的 PCK | 之前耗时 | 现在耗时 |
|---|---:|---:|---:|---:|
| 空工程 | 1,183,316 B | 1,352,856 B | 164 ms | 165 ms |
| 移动计分 | 2,258,076 B | 1,374,144 B | 552 ms | 542 ms |

移动计分工程从 16 个文件减到 7 个，导出的 JSON 从 272,239 B 降到 8,380 B。共享 vendor 包含经 esbuild 压缩的 SDK 私有运行时，空工程仍多出约 170 KB。保留当前单个 vendor 的交付方式，后续可按实际下载与启动数据决定是否拆包。

### 如何复验

按[构建指南](../../scripts/agent-kit/README.md)准备匹配的 4.8 Full/debug Direct 站点和 Chromium。原生端使用对应版本的 GodotJS。若按[原生构建说明](../godot-4.8.zh-CN.md)使用 `target=template_debug`，需增加 `disable_path_overrides=no` 以允许测试工具传入 `--main-pack` 与 `--script`。

完成构建后，在仓库根目录用 Bash 执行首批核心回归。`FULL` 指向匹配的站点，`GODOT` 是配套 GodotJS 可执行文件，`OUT` 是本轮新的输出目录。

```bash
set -euo pipefail
node --test --test-concurrency=1 scripts/jsb.react/tests/{engine-modules,game-start}.test.cjs \
  packages/project-tools/test/{compiler,environment}.test.mjs \
  apps/playground/scripts/{worker-sdk-proof,full-engine-release,project-react-template,playtest-jsx}.test.mjs
mkdir -p "$OUT"
node apps/playground/scripts/browser-playtest-jsx-test.mjs --site "$FULL" --out "$OUT/browser"
cat > "$OUT/steps.json" <<'JSON'
{"steps":[{"steps":12,"input":[{"action":"right","pressed":true}]},
          {"steps":12,"input":[{"action":"right","pressed":false}]}]}
JSON
CLI=scripts/playtest-archive.mjs
for NAME in jsx edited; do
  PROJECT="$OUT/browser/$NAME.json"
  WEB="$OUT/$NAME-web.godotrecord"
  NATIVE="$OUT/$NAME-native.godotrecord"
  node "$CLI" record "$PROJECT" --site "$FULL" --input "$OUT/steps.json" --out "$WEB"
  node "$CLI" verify "$WEB" --godot "$GODOT"
  node "$CLI" record "$PROJECT" --site "$FULL" --input "$OUT/steps.json" --godot "$GODOT" --out "$NATIVE"
  node "$CLI" verify "$NATIVE"
  for FILE in "$WEB" "$NATIVE"; do
    node "$CLI" frame query "$FILE" --step 12 --field /x
    node "$CLI" frame query "$FILE" --step 24 --field /x
  done
done
```

原版第 12 和 24 步的 x 都应为 160，修改版都应为 172。浏览器验收还要确认方块和标签确实可见、右边界未裁切、归档重开后从起点重演成功。任一端失败时保留首个差异步、输入与构建标识，修复首批实现后复测，不切换下一批入口。

## 5. 默认 React 计数器

### 作者只改 App.tsx

选择「新建 React 项目」，或导入发行站点的 `playtest/counter-template.json`。打开 [src/App.tsx](../../apps/playground/playtest-starter/App.tsx)，在预览里按住空格只加 1，松开再按变为 2。把 `draft.count += presses` 改成 `draft.count += 2 * presses`，重新录制三次短按，计数应为 2、4、6。重开归档后从起点核验，检查画面以及 `counted`、`validCount`。

- 计数器只实现 `onInput`，同一批输入中有几次按下就加几次。键盘走原有驱动，录制采样还接受 `Gamepad0.Button0`。两种来源同时按下只算一次，全部松开后才能再计数。浏览器测了真实键盘，手柄用采样器注入按钮状态，未连接实体设备。
- 计数器只有一个非负安全整数。可选的同步函数 `validateStoreCheckpoint` 检查完整快照，返回 `true` 后 SDK 才能用 Store 恢复并等到 React 完成画面提交。仅当全部模拟状态都能从 Store 重建时才提供它。移动计分模板仍省略此项。物理项目另行验证原生接触与写回。
- 宿主按发行标识、项目构建、产物与打包方式决定隔离试玩资格。同样的 `counter-v1` 契约和合法快照本身不能授权。修改版仍然可以浏览、恢复和接管。
- 默认工程与移动计分共用启动转发和驱动。Live 测试中刻意让读取器显示 99、实际模拟为 0 的用例使用[仅用于测试的原生工程](../../apps/playground/scripts/fixtures/native-store/project.mjs)。站点只发布一个计数器。

### 本轮验收

对比迁移前后的浏览器工程快照，文件数从 16 降到 7，JSON 从 264,255 B 降到 5,141 B。两次录制的契约、初始 Store、计数变化和断言一致。以下结果来自 GodotJS 4.8、Chromium 154 和 Node 24。Full/debug Direct 发行标识为 `6e143e7ee5ff5fb86d2bfcda653f6934787cb3f2e453cb19c7e6ba553a7b14e0`。

| 验证 | 结果 |
|---|---|
| 编辑与运行 | UI 新建与站点模板的文件逐项相同。原版录制 37 帧，计数到 2。接管后第一个分支帧可写入，原轨迹能从头重演。延迟绑定、导入后编辑与关闭清理均通过 |
| 只读浏览和原地恢复 | 另一次录制中，前后跳帧浏览没有新建 Worker。恢复第 1 步后切到第 25 步，再回到第 1 步。运行 ID 不变，历史长度依次为 2、3、2，每次画面均与浏览对应帧一致 |
| 隔离试玩 | React 与原生原版从第 0 步和第 3 步进入试玩，返回后帧、修订号与分支不变。修改版三次短按得到 6，归档可重演，能看帧和接管，工作台隐藏隔离试玩按钮 |
| 跨端 | Web 录制在原生端核验，原生录制在 Web 核验。第 0、1、12、24、25 步的计数均为 0、1、1、1、3。2D 发布版也完成生产与开发编译、缺模块反例及 25 步录制重演 |

SDK、引擎、工程编译、发行清单与 Agent Kit 相关回归串行通过 485 项，无跳过。Live 浏览器验证覆盖计数、跳跃、指针以及原生与 React 两套底层测试。默认计数器和独立原生示例均通过看帧、接管分支、从头核验与延迟绑定测试。

### 复验

沿用第 4 节的环境变量，浏览器测试使用新的输出目录。键盘测试的实测帧号取决于按键时长。脚本测试固定空格按住 12 步、松开 12 步，再同一步短按两次。

```bash
set -euo pipefail
mkdir -p "$OUT"
node --test --test-concurrency=1 apps/playground/scripts/{project-react-template,playtest-jsx,playtest-approval,store-parity-plan}.test.mjs
for TEST in react view trial; do
  node "apps/playground/scripts/browser-playtest-$TEST-test.mjs" --site "$FULL" --out "$OUT/$TEST"
done
node apps/playground/scripts/browser-playtest-react-test.mjs --native --site "$FULL" --out "$OUT/native"
node apps/playground/scripts/browser-playtest-live.mjs --site "$FULL" --out "$OUT/live"
PLAYGROUND_CONTRACT_GROUP=entry PLAYGROUND_TEST_DIRECTORY="$FULL" PLAYGROUND_RUNTIME_HOST_REPORT="$OUT/host.json" \
  node apps/playground/scripts/browser-runtime-host-test.mjs

cat > "$OUT/input.json" <<'JSON'
{"steps":[{"steps":12,"input":[{"action":"increment","pressed":true}]},
          {"steps":12,"input":[{"action":"increment","pressed":false}]},
          {"steps":1,"input":[{"action":"increment","pressed":true},{"action":"increment","pressed":false},
                              {"action":"increment","pressed":true},{"action":"increment","pressed":false}]}]}
JSON
CLI=scripts/playtest-archive.mjs
COUNTER="$FULL/playtest/counter-template.json"
node "$CLI" record "$COUNTER" --site "$FULL" --input "$OUT/input.json" --out "$OUT/web.godotrecord"
node "$CLI" verify "$OUT/web.godotrecord" --godot "$GODOT"
node "$CLI" record "$COUNTER" --site "$FULL" --input "$OUT/input.json" --godot "$GODOT" --out "$OUT/native.godotrecord"
node "$CLI" verify "$OUT/native.godotrecord"
for FILE in "$OUT/web.godotrecord" "$OUT/native.godotrecord"; do
  for STEP in 0 1 12 24 25; do
    node "$CLI" frame query "$FILE" --step "$STEP" --field /count
  done
done
```

## 6. Agent Kit 与 Store Jump

拿到完整工程后，先读 [AGENTS.md](../../examples/store-jump/AGENTS.md)。在 [game/src/App.tsx](../../examples/store-jump/game/src/App.tsx) 修改动作、规则、断言和 HUD。模板平地向左右各走 5 像素，交接版向右走 6 像素，向左及空中仍走 5 像素。交接版支持 R 重开。改动后重新录制，保留上一版结果供比较。

### 实现与边界

- [模板 App](../../apps/playground/playtest-template-store/App.tsx) 和交接版均只写 `tick`。同一步内方向键按下又松开时，原先只看 `held` 会漏掉短按。现在两版都用按下事件补一次移动，同时按左右互相抵消，失焦或接管时的强制释放不会补走。
- [Player.ts](../../apps/playground/playtest-template-store/Player.ts) 保存初态、检查点校验和原生运动方法。[start.ts](../../apps/playground/playtest-template-store/start.ts) 每局加载和释放关卡，并把投影、观测与接触恢复接到 SDK。共享 [Driver](../../apps/playground/playtest-template-jsx/Driver.ts) 负责输入、60 Hz 推进和结算。Player 没有第二个物理循环。站点的 `store-template.json` 从 274,053 B 降为 17,545 B，含 9 个工程文件。
- 在本步调用 `move_and_slide()` 后，立即用落体位置查询区域。通过 `writeback(s => s.body, previous.body, body)` 写回本步采样，目标已更换时拒绝提交。入区信号经 `enqueueNative` 入队，下一步通过 `external` 读取。同步回调退出后方法失效。React 只读已发布的跳数和分数。
- 重开优先于同批跳跃，按最终按键状态记录空格，清原生接触。首跳时 `schedule` 设置 12 步后的奖励。只在本局已起跳且 `timerDue` 成立时调用 `random`，保留种子 27931 的既有序列。SDK 没有新增顶层导出，玩法不持有控制器。

### 本轮验收

使用 Linux x86_64、GodotJS 4.8、Node 24.15.0、Playwright 1.57 和 Chromium 154。Full/debug Direct 发行标识为 `e85ab7392ad9e470595a106d23a3bb0e60cba29b5aa7983dd4e79352d075e1f3`。Kit 摘要与交接版构建标识见[交接记录](../../examples/store-jump/AGENTS.md#当前版本)。

| 验证 | 结果 |
|---|---|
| 模板与交接 | 原版 starter 的 5 项检查通过。交接版保留原有 5 例 104 项检查。与迁移前归档逐步对比，契约、初态以及 256 步的输入、按住状态、Store、原生观测、效果、断言和检查点均一致。无前文的独立会话在带空格的新路径中复验通过 |
| 玩家页 | 关闭录制后首屏短按右键有位移，长按可继续移动。空格起跳，落地后 HUD 为 Jumps 1 · Score 6，按 R 后为 Jumps 0 · Score 0，截图与初态逐字节一致。实体手柄未测 |
| 重开 | 第 25 步 6 分，第 27 步清零，第 42 步 5 分。单独截取第 111 到 112 步，冷恢复从 111 开始，无需重放前缀。第 112 步落体 `grounded` 为 false，`floorNormal` 为 null。114 步的重开用例通过 Web 和原生 QuickJS 双向录制、核验 |
| 模板浏览与接管 | 真实键盘录制 624 步。第 41 步接地后冷恢复，核验至 63。跳到倒数第二步后续播一步，与原轨迹一致。地面法线不符时拒绝发布冷恢复片段。Live 验证第 12 步无奖励、第 13 步 6 分，方向短按只移动一步 |
| 相关回归 | SDK、引擎、工程编译、模板、发行和 Kit 共 488 项通过，无跳过。覆盖失效写回、跨回调写入和原生信号下一步交付 |

### 从仓库复验

先按 [Kit 说明](../../scripts/agent-kit/README.md#生成开发包)准备对应版本的 Full/debug 站点和 Chromium。把 `FULL`、`BROWSER_EXECUTABLE` 设置为绝对路径。在仓库根目录执行下列命令。已有解压包和完整工程时，直接按交接记录运行即可。

```bash
set -euo pipefail
OUT=$(mktemp -d)
export KIT="$OUT/kit"
node scripts/agent-kit/build.mjs --site "$FULL" --out "$KIT"
node apps/playground/scripts/browser-playtest-store-test.mjs --site "$FULL" --out "$OUT/browser"
cp -R "$KIT/starter" "$OUT/Store-Jump"
cp -R examples/store-jump/. "$OUT/Store-Jump/"
cd "$OUT/Store-Jump"
CLI="$KIT/tools/node_modules/.bin/godotai-playtest"
"$CLI" test tests/jump.json --site "$KIT/site" --out "$OUT/test"
"$CLI" extract "$OUT/test/restart-timing.godotrecord" --from 111 --to 112 --out "$OUT/restart.godotrecord"
"$CLI" verify "$OUT/restart.godotrecord"
```

Store Jump 验证了当步查询与写回。移动平台要等物理求解完成后再读速度，两者的区别见[第 7 节](#7-移动平台)。

## 7. 移动平台

工作台打开「移动平台 Store 模板」。第一次按空格开始，落上平台后再按一次空格跳离。打开 [App.tsx](../../apps/playground/playtest-template-platform/App.tsx)，只把跳跃速度从 `-240` 改为 `-300`，重新录制。固定输入在第 92 步跳离。两版此前 91 步应完全相同，第 92 步只改变跳跃相关的纵向运动，第 110 步修改版应高出 19 像素。

### 写回时机

[移动平台](../../apps/playground/playtest-template-platform/MovingPlatform.ts) 和 Store Jump 共用一个游戏入口、驱动和 Store 实现。两种玩法从 Godot 获得有效数据的时机不同。

| 场景 | tick 中做什么 | 何时提交 |
|---|---|---|
| Store Jump | 移动落体、查询区域、读取本步运动结果 | 当步按作用域写回。入区信号下一步可读 |
| 移动平台 | 从已确认的角色状态计算速度，移动角色，再设置平台目标位置 | Godot 求解后，[场景入口](../../apps/playground/playtest-template-platform/start.ts) 在现有 `staged.writeback` 阶段取得两者的实际位置、速度和接触信息，分两个作用域写回。随后核对原生观测、计算断言并一次发布 |

[共享 SDK](../../scripts/jsb.react/src/game.ts) 只向场景入口临时提供同步写回函数，回调结束即失效。组件通过 `useStore` 取已发布的姿态并请求原生绘制。玩法不持有控制器、可写 Store 或求解器回调，公共模块仍只导出四个值。站点工程从 269,253 B 降到 14,558 B，含 9 个文件。小画布使用 `canvas_items` 等比缩放，CLI 的 300×150 截图也能同时看到提示、平台和角色。

[控制器](../../packages/engine/src/playtest/game.ts) 在依赖求解后写回时，要求第 0 步已收到合格的物理时钟。缺少驱动结算方法时 SDK 拒绝启动。时钟缺失、频率非 60 Hz、驱动数不为 1 或时间尺度异常时，不能走普通预览的提前提交路径。推进后丢失结算钩子或写回失败时保留最后确认步。没有求解后写回需求的预览沿用原行为。

### 验收与交接

使用 GodotJS 4.8、Node 24.15.0 和 Chromium 154。Full/debug Direct 发行标识为 `0e64d844cd68a2e94451a6264f0651877f2f7ee6cd9324b651b9d3d4dd32fe46`，原版产物标识为 `87696e0e5209174c14e81449c28b5057775dc138d1318c5822dad1441a8cda2b`。

- **物理基线**　迁移前后的契约、初态、110 步的输入、按住状态、Store、原生观测、效果、断言和检查点逐项相同。第 27 步落地。第 81 步平台速度约 −120，角色接触速度仍约 +120。第 82 步角色向左移动 2 像素。第 92 步跳离，水平速度约 −120，纵向速度为 −240。
- **恢复与接管**　分别在第 49、81、91 步冷恢复到 110，无需重放输入前缀。在第 81 步接管再按跳跃，第 82 步立即离地，继承向左的速度。从头重演得到相同分支。拒绝接触体身份不符的片段。场景主动拒绝重建时，完整归档可以从头核验。工作台真实键盘录制后，恢复第 35 步并在第 36 步跳离，原线保留。另用 176 步输入验证 0.5 倍、2 倍和中途变速的回放结果。
- **独立续改**　另一位 Agent 仅按[工程说明](../../apps/playground/playtest-template-platform/README.md)修改跳跃速度，复验两版的三个恢复点、各自下一步和第 110 步，共 12 组对照。调整画布缩放和收紧检查点校验后，以同一份 App 重新生成最终修改版并复验。实体手柄未测。
- **跨端**　原版通过 Web 和原生 QuickJS 双向录制、重演。原生端可从 Web 的第 81 步检查点执行第 82 步。修改版 Web 录制在原生端重演 110 步。2D 发布版也从第 81 步恢复并核验到 110。相关程序测试串行通过 564 项，最终模板与投影测试另行复跑通过。

### 从仓库复验

准备与工作区匹配的 Full/debug 站点，设置 `FULL` 和 `BROWSER_EXECUTABLE`。在仓库根运行[浏览器验收](../../apps/playground/scripts/browser-playtest-platform-test.mjs)。原输入脚本和归档会写入新目录。

```bash
set -euo pipefail
OUT=$(mktemp -d)
CLI=scripts/playtest-archive.mjs
node apps/playground/scripts/browser-playtest-platform-test.mjs --site "$FULL" --out "$OUT/run"
node "$CLI" verify "$OUT/run/from-81.godotrecord" --step 82
node "$CLI" frame screenshot "$OUT/run/platform.godotrecord" --step 81 --out "$OUT/turn.png"
node "$CLI" frame query "$OUT/run/platform.godotrecord" --step 92 --field /rider/vx
```

## 8. 其余模板与最终验收

### 交付边界

[工作台](../../apps/playground/scripts/build-frontend.mjs)和 Agent Kit 都把 `src/App.tsx` 作为改玩法的起点。公开的值仍为 `createGameStore`、`renderGame`、`Rect`、`Text`。带场景的项目复用一个[关卡加载函数](../../apps/playground/playtest-template-jsx/mount.ts)，在 `src/start.ts` 连接已有的投影、采样和重建逻辑。每个工程只有一个 [Driver](../../apps/playground/playtest-template-jsx/Driver.ts)。SDK 在关卡稳定后发布第 0 步。支持受控步进的运行环境会等到首次输入再推进场景。普通预览直接运行，需要在物理解算后写回的场景会在缺少对应回调时报告启动错误。

- 改玩法、按键、奖励、断言和 HUD 时只需改 App。纯指针项目使用 `pointers: true` 和 `actions: {}`，需要存档时再提供 `storage` 初值。在 `tick` 中用 `pointerEvents()`、`readStorage(key)`、`writeStorage(key, value)`，退出回调后写入失效。断言可以读取当前步的原生观测。
- 改碰撞体、场景投影或恢复条件时才需要读关卡脚本。滚动继续使用引擎原有的绑定。刚体采样读取求解前暂存的跟踪开关，在求解后选择写回对象。没有引入第二个物理时钟或新的状态系统。
- [测试用原生计数器](../../apps/playground/scripts/fixtures/native-store/Counter.ts)保留直接修改控制器的能力。发行站点不再提供该模板，刷新会移除旧 JSON 及其压缩文件。隔离试玩仅批准与发行时构建逐项匹配的计数器和指针存档。作者使用说明见[试玩项目接入](../playtest.zh-CN.md#项目接入)。

### 固定输入与浏览器验证

对照上一阶段相同运行环境的录制，检查契约、初态及逐步输入、按住状态、Store、原生观测、效果、断言和检查点。运行标识、构建摘要及墙钟不参与比较。以下为最终批次的实测。

| 项目 | 对照结果 | 验证要点 |
| --- | --- | --- |
| [双跳候选关卡](../../apps/playground/playtest-template/README.md) | 原版与开启双跳版各 72 步一致 | 仅改 App 开关，第 15 步跳数从 1 变成 2，第 20 步越线。Web 和原生端都等待首次接地 |
| [指针与存档](../../apps/playground/playtest-template-pointer/README.md) | 10 步一致，从第 4 步恢复至第 10 步 | 多点触摸只交付一次，分支先取消旧触点，再接受新操作，存档为 4。只改 App 让左侧加 3，原生端计数与存档同步为 0、3、3、4 |
| [滚动](../../apps/playground/playtest-template-scroll/README.md) | 22 步一致 | 滚轮启动、两面板独立、切换中止拖动、看帧忽略滚轮，分支纵坐标从 207 到 98 |
| [刚体](../../apps/playground/playtest-template-rigid-body/README.md) | Web 和原生各自新旧 60 步一致 | 冻结和分离时恢复，碰撞时重演，解除跟踪后按原生位置看帧，再次绑定恢复写回 |
| [二维关节](../../apps/playground/playtest-template-joints/README.md) | Web 和原生各自新旧 100 步一致 | 冻结时恢复，运动中重演。只改 App 冲量，首次传导从第 37 步提前到第 33 步 |
| [Jolt 3D](../../apps/playground/playtest-template-jolt/README.md) | Web 新旧 100 步一致 | 只改 App 冲量，首次传导从第 20 步提前到第 19 步。普通 Full 构建在冻结和运动中都通过重演前缀恢复 |
| 先前项目回归 | 计数 12 步、Store Jump 50 步、移动平台 110 步一致 | 新驱动未改变这三条既有轨迹 |

[正式工程回归](../../apps/playground/scripts/project-react-template.test.mjs)检查统一入口、唯一驱动、移除旧文件和导入导出。Full/debug Direct 的 10 个项目、2D/release 的 9 个项目全部通过实际发行版编译。与移动平台阶段相比，Full 站点的所有试玩工程 JSON 合计从 1,932,627 B（11 个）降至 145,128 B（10 个）。数字不含引擎与共享 SDK。

最终代码相关回归串行通过 **636 项**，没有跳过。用本批构建重新生成 [Agent Kit 并叠加交接工程](../../examples/store-jump/AGENTS.md)，5 例录制与重演的 104 项检查全部通过。与旧版共 256 步逐项一致。工程内的交接说明已更新 Kit 摘要和产物标识。

在 Chromium 154 中，原版指针与计数器均能从第 0 步和第 3 步进入并退出隔离试玩，返回后原档未改变。修改版未获得试玩授权。玩家从指针归档第 6 步接管，导出并核验分支，第 28 步存档为 15。UI 的 10 个命中和拒绝场景、Live 的 5 种场景及独立原生测试工程均通过。低负载下重跑了并发时导出超时的续玩测试。另用本地反馈服务验证指针计分修复，第 2 步首次变化在 `/store/count`，原版目标为假、候选为真。采纳、独立核验和回滚均通过。

刚体的方向符号在引擎默认字体下显示为方框，已改用键名。重新生成两套前端后，刚体再跑 60 步仍逐步一致，其余模板逐字节未变。重新编译相关工程并复跑 39 项模板与 SDK 测试，全数通过。交接包在空目录解压，校验文件、录制指针输入、从第 4 步恢复并核验至第 10 步均成功。

双跳关卡在最终 Full 站点连续通过 32 项浏览器检查，错误列表为空。实键输入录制 72 步，工作台与 CLI 均在第 14 步发现候选版的首次变化。该帧由实际按键时间决定，与表中固定输入的第 15 步分开统计。覆盖保存候选后回溯原档、编辑期间证据一致、初态与中间步骤回归拦截、1,000 步归档定位、缺失资产、证据写入失败后的接管和延迟启动。

### 可复验范围

使用 Node 24、Chromium 和同一修订的 Full/debug Direct 站点。先设置 `FULL` 和 `BROWSER_EXECUTABLE`，在仓库根目录运行。各脚本按顺序启动，避免软件渲染争抢 CPU。

```bash
set -euo pipefail
OUT=$(mktemp -d)
TOOLS=apps/playground/scripts
node --test --test-concurrency=1 "$TOOLS"/{project-react-template,playtest-jsx,playtest-template-projection,store-parity-plan}.test.mjs
for case_name in pointer scroll rigid-body trial continuation online; do
  node "$TOOLS/browser-playtest-$case_name-test.mjs" --site "$FULL" --out "$OUT/$case_name"
done
node "$TOOLS/browser-playtest-joints-test.mjs" --site "$FULL" --out "$OUT/joint" --without-solver
node "$TOOLS/browser-playtest-joints-test.mjs" --site "$FULL" --out "$OUT/jolt" --jolt --without-solver
node "$TOOLS/browser-playtest-test.mjs" --site "$FULL" --out "$OUT/jump"
```

- 初次验收使用的 Full/debug Direct 发行标识为 `cb79bf3ee166fc2a133c0858f8f68cca934e1f8758406c40e269400f24867ed3`。2D/release 为 `072fb74a65df76f70a0c617c9f2756f30322119bc7a3216e01067f61d1b10294`。前几节的标识和样本量对应各自阶段。
- 普通构建未启用实验性求解器补丁。本轮验证了冻结恢复，以及缺少快照时用完整输入重演。没有验证带补丁的运动中求解器快照恢复。3D 只在 Full Web 验证。手柄使用采样测试，未接实体设备。
- 跨平台严格逐位一致性有限。二维关节在旧版和新版中均从第 16 步出现角度差异，Web 为 0.06848535686731339，原生为 0.06848536431789398。刚体第 29 步角度也相差约 7.45×10⁻⁹。保留严格核验，涉及这些轨迹时用录制所在的引擎和平台重演。

### 评审修复复验

在仓库根目录运行测试。`pnpm test:react` 的原生检查使用带 GodotJS 的编辑器，`pnpm test:engine` 的 PCK 检查使用匹配打包版本的 GodotJS 4.8 运行时。用 `GODOT` 分别指定可执行文件。验证普通预览时，将 `PLAIN_2D` 指向未指定 `--playtest` 的 2D/release 站点。

```bash
node apps/playground/scripts/browser-playtest-pointer-test.mjs --site "$PLAIN_2D" --expect-unavailable --out "$OUT/ordinary"
```

- 普通 2D 预览拒绝录制，仍能直接游玩。点击左侧再点右侧，圆点随输入移动，计数依次为 0、2、3。
- Full/debug 的指针项目通过触摸录制、恢复和分支验证。启用试玩的 2D/release 从第 4 步恢复到第 10 步。初始存档为 8 时，两端最终计数均为 14。
- 原生端复跑计数器、滚动、Store Jump、刚体和移动平台，共 254 步。输入、状态、原生观测、断言和检查点与修复前逐步一致。

### 第二轮评审修复

- 共享 Driver 过滤 Godot 标记为模拟的鼠标和触摸事件。默认设置下，在 Chromium 触摸模拟中给触摸松开计 1 分，鼠标松开计 10 分。一次轻触后为 1，再点击一次为 11。纯指针模板使用空动作表，Full 和 2D 均可从第 4 步恢复至第 10 步。
- 计数、跳跃、滚动、平台、刚体与关节示例的按键提示均读取 App 中的动作绑定。将 Store Jump 的跳跃键改为 J 后，空格无效，J 起跳，提示与分数各显示一份。
- Store Jump 删除原生重复分数标签和对应的 `rewardExists` 观测。原有 5 例保留，移除 3 项标签存在性检查，奖励仍逐项检查 Store 分数。该轮 101 项检查通过。与上一版对比，除删除的观测外，256 步的输入、状态、物理观测、效果、断言和检查点一致。

### 跳跃示例复验

- 双跳示例用 `airJumpUsed` 记录本次腾空是否已经使用第二跳，落地清除。累计跳数继续用于 HUD 和首次奖励。开启双跳后，第 1、11、81、91 步按跳跃键，跳数依次为 1、2、3、4。首跳奖励到账后保持 6 分。
- Store Jump 模板与交接版把目标线同步移到 `y = 184`。交接版补上越线前、越线后和重开的断言，5 例共 104 项通过。与上一版逐步对比，256 步中仅 `reachedTarget` 的状态和断言变化，跳跃轨迹、奖励和接地时机保持一致。
