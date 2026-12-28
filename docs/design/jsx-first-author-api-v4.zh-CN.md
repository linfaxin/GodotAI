# GodotAI V4 · 唯一游戏作者 API 实施方案

> 此文记录 V4 的设计背景。当前实现与验收见 [V5](jsx-first-author-api-v5.zh-CN.md)。

**多会话评审结论，待实施。** 基线为 [GodotAI e993017a](https://github.com/linfaxin/GodotAI/tree/e993017a5ddeb51e82b9f75a1ee505146247c30f) 和 [1game 7b01f612](https://github.com/1GameEngine/1game-engine/tree/7b01f6122d5d94fef303608de6baa68d78a1f311)。当前可用的仍是 [V3 模板](jsx-first-author-api-v3.zh-CN.md) 的本地模块。本文的 SDK 路径和扩展接口是目标设计。第 7 节区分已有代码、临时原型和待验收项。

## 1. 从下一位 Agent 拿到工程开始

交付目录只含 `game/`、`tests/` 和 `AGENTS.md`。没有历史对话的 Agent 先从指南运行原版，再打开 `game/src/App.tsx`。它能找到状态、动作、玩法和画面，能按测试报告定位失败步骤，能在玩家页看到变化，也能把验证记录交给下个会话。创作者决定是否采用和发布。

**首个合并目标是让现有移动计分游戏真正从 `@godot-js/react/game` 启动。** 保留 [V3 的脚本入口](../../apps/playground/playtest-template-jsx/start.ts) 和录制协议。随后用 Counter 证明看帧与接管，用 Store Jump 和移动平台证明物理扩展。通过验收的游戏直接替换原实现，失败时暂缓对应入口切换。项目未发布，不维护两套作者 API、字段别名或旧包迁移分支。

| 评审问题 | 取舍 | 原因 |
|---|---|---|
| 继续复制模板、独立新包、现有 React 包子路径 | 选 `@godot-js/react/game`，唯一启动方式为 `export const start = renderGame(Game, options)` | 复用发行版的 React、类型与加载机制。一个游戏可拆多个文件，一次运行只有一个根 Store 和一个驱动 |
| 学习 1game 到什么程度 | 借鉴[分离模拟和画面](https://github.com/1GameEngine/1game-engine/tree/7b01f612/packages-public/skill/skills/1game-animation/assets/character)、作用域写回和[恢复后输入测试](https://github.com/1GameEngine/1game-engine/blob/c48133a8/packages-public/cli-1gameplay/test/p0-scene-reactive-update.integration.test.ts#L223) | Godot 的物理求解和 React 提交时机不同。玩法由控制器推进，React 只读已发布状态 |
| 所有游戏都塞进 tick，还是按玩法另开入口 | 固定 `renderGame`，按需提供 `world` 工厂，普通项目省略 | 运动查询、求解后写回、纯原生观测具有不同的执行时机 |
| 一次迁移、长期并行、逐项切换 | 分六个可验收的变更，先验证有风险的共用机制 | 允许分批交付，完成条件覆盖全部新建入口、模板、示例、离线包和说明 |

**边界。** 唯一性针对用户可创建和继续编辑的游戏。React 是 JSX 依赖，Godot 场景、资源和原生类型可用于实现 `world.ts`。平台 SDK、调试工具、原生绑定和引擎一致性测试保持独立。只要示例仍能作为游戏打开并续改，就必须使用统一入口，或明确移到开发者验证区。禁止把另一套作者路径藏在“高级模式”中。

## 2. 作者怎样写游戏

简单项目只编辑 App。复杂项目把规则和动作拆到 `rules.ts`，纯计算可继续拆到 `sim.ts`，原生查询放在 `world.ts`。展示组件不拥有时钟。两种规模的启动方式一致，工具维护 `src/start.ts` 的单行转发 `export { start } from './App'`，满足 [Kit 的入口要求](../../scripts/agent-kit/build.mjs#L49)。

以下两份代码已用临时 SDK 声明和生产模式打包原型联合验证。移动、分数与目标分属不同回调，改一个按键只改动作表。

### src/App.tsx

```tsx
import * as React from 'react'
import { createGameStore, renderGame, Rect, Text } from '@godot-js/react/game'

import { actions, rules, type State } from './rules'
const { useStore, bindStore } = createGameStore<State>({ x: 100, score: 0, won: false })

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
  actions,
  ...rules,
  assertions: {
    won: { kind: 'target', test: s => s.won },
    bounds: { kind: 'invariant', test: s => s.x >= 0 && s.x <= 900 },
  },
})
```

### src/rules.ts

```ts
import type { ActionMap, GameRules } from '@godot-js/react/game'
export type State = { x: number, score: number, won: boolean }
export const actions = { left: ['ArrowLeft', 'KeyA'], right: ['ArrowRight', 'KeyD'], add: ['Space', 'KeyJ'] } as const satisfies ActionMap
export const rules = {
  onInput({ input, commitChange }) {
    const n = input.edges.filter(e => e.action === 'add' && e.pressed).length
    if (n) commitChange('score', d => {
      d.score += n
      d.won = d.score >= 2
    })
  },
  tick({ input, delta, commitChange }) {
    const dir = Number(input.held('right')) - Number(input.held('left'))
    if (dir) commitChange('move', d => {
      d.x = Math.max(0, Math.min(900, d.x + dir * 300 * delta))
    })
  },
} satisfies GameRules<State, typeof actions>
```

### 首批冻结的接口

- **值导出**只承诺 `createGameStore`、`renderGame`、`Rect` 和 `Text`。类型导出 `ActionMap`、`GameRules`，供拆文件使用。不要另加 `defineGame`、全局写入口或第二个玩法帧钩子。首批组件用 [EngineNode](../../scripts/jsb.react/src/engine.ts) 把逻辑画布坐标转为原生属性。后续按实际项目补 Sprite、Group、Button，明确资源归属、坐标原点和命中顺序。
- **状态**由 `createGameStore<State>(initial)` 描述。模块只持有定义和 Context，每次启动校验并复制初值。对外仅返回只读选择器 `useStore(select)` 和不透明 `bindStore`。初值含布尔、空数组、联合类型时模板显式声明 State。状态结构或语义变化时更新 `stateVersion`。原生对象不得进入快照。
- **规则**通过 `read()` 读当步暂存状态，`commitChange(reason, recipe)` 更新可写字段。回调和 recipe 结束即撤销借出的能力。同步无返回值回调使用上下文类型 `() => undefined`，阻止隐式 Promise。独立的 `(): void` 函数要改为同步块体并保留实际异步返回检查。运行时继续执行 `requireSynchronous`，断言逐次检查布尔返回值，含第 0 步。错误报告源码、回调或断言名、可用的步号和最后已确认步。
- **输入表**同一份受支持键定义生成键码类型、原生映射和 Worker 映射。首批覆盖原六键、上下箭头、W、S、R、Enter，原生和浏览器逐项验证。非空键组、动作拼写和至少一个回调由 TS 检查。启动前复查重复键、非法值及 [输入表 32 项与动作 32 项两个独立上限](../../packages/engine/src/playtest/input-lifecycle.ts#L39)。无动作时 `held` 的形参类型为 `never`。
- **内置观测**不同于验收目标。首批沿用有动作、有断言的 V3 约束。第 3 个变更允许省略 `actions`、`assertions`，SDK 归一化成空目录并同步修改[契约校验](../../packages/engine/src/playtest/game.ts#L431)、Live、归档、回放及 CLI 测试。无目标可运行和录制，要求验证目标的 [candidate 命令](../../scripts/playtest-run.mjs#L793) 仍拒绝缺失的目标。禁止伪造动作或永真断言。

## 3. 让输入和开局在预览、录制与回放中一致

### 每个边沿只交给一个处理者

当前 [V3 模板](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-template-jsx/game.ts#L100) 即使只传 tick 也安装 `applyInput`。实测同一步按下并松开 jump，直接执行物理步命中 1 次，先执行纯输入帧再走物理步命中 0 次。两条路径均未报错。

| 声明 | 物理步 | 纯输入帧 |
|---|---|---|
| 只有 tick | tick 获取有序边沿、最终 held、step 和秒制 delta | SDK 不安装 applyInput，不宣告 inputFrames。显式请求应被拒绝，物理输入留到下一步 |
| 只有 onInput | 有边沿或指针事件时调用一次，保持状态不重复计分 | 只调用 onInput，模拟步不变 |
| 两者都有 | 先由 onInput 消费边沿，再由 tick 读最新暂存状态和 held。tick 不再收到同一批边沿 | 只运行 onInput。需要下一步施加的冲量或跳跃请求写入可重演的 Store 队列 |
| 两者皆无 | 类型和启动校验拒绝 | 不创建驱动 |

首个变更必须把上表变成控制器和 SDK 联合测试。为防止遗漏，同批两次按放必须计 2 次，按住方向再按同义键只移动一份。需要处理每个跳跃边沿的物理游戏优先用 tick-only。表中规则约束新的作者接口，底层无输入的时钟或 KV 帧保留原协议。

**来源归属。** 普通预览由原生驱动采集，录制由 Worker 独占已接管来源，脚本与回放直接消费逻辑边沿。沿用 [nativeKeyState](../../packages/engine/src/playtest/game.ts#L1590) 和 [输入生命周期](../../packages/engine/src/playtest/input-lifecycle.ts#L198)。首按才 down、末松才 up。验证失焦、暂停、手动与自动停录、隐藏、接管和恢复后换设备。没有来源证据不能继承虚假按压。

**指针与 GUI。** 先支持 `pointers: true` 的全画布归一化坐标和 `input.pointers`。按键为空时仍交付指针，区分 down、move、up、cancel。棋盘由规则按坐标算格子，避免每格占用一个动作。对手势使用已录制的输入时间，不能假设按键和指针之间有全局交错顺序。再验证触摸按钮与键盘同向、多指、移出、取消、恢复。一次点击只允许画布或 GUI 中的一方生产动作。未证明可归档、可去重前不开放直接 dispatch。

### 先确认第 0 步与运行归属，再推进

[连续录制](../../apps/playground/src/workbench/playtest-panel.ts#L1501) 在读取基线和保存资产后才发 record，而[控制器](../../packages/engine/src/playtest/game.ts#L2331) 要求此时仍为 idle、step=0。只删除“等待首次输入”的判断会破坏慢速建档。

1. 在 `renderGame` 增加 `startup?: 'first-input' | 'auto'`，默认 first-input。无可输入来源时要求显式 auto 和 tick。启动策略控制何时开始玩法，运行归属由宿主指定，作者不能抢占录制或回放。
2. 每局先挂载、初始化、记录初值并回报就绪，等待运行许可。普通预览由宿主在首屏基线后放行，连续录制在归档就绪、record 确认和[采样激活](../../packages/engine/src/browser/dedicated/worker-host.ts#L599)成功后放行。以本次运行和 captureId 关联确认，失败、取消和过期确认均不得推进。手动脚本与重演只听各自的步进命令。
3. **先测再切。** 故意延迟建档，自动模式无键也应产出第 1 步，首帧仍可读。手动模式等待时保持第 0 步。首屏短按、在就绪前取消、重开后迟到的旧消息均要有用例。无配套握手的宿主明确拒绝 auto，禁止以超时猜测放行。

## 4. 物理扩展要通过三个场景的考验

**先检查物理时钟。** 在模拟物体上使用实际控制器复现了另一种静默错误。若首次 `advance` 前没有合格的 `postStep`，[普通预览会直接结束该步](../../packages/engine/src/playtest/game.ts#L2771)。物体 x=1、Store x=0，写回零次。先确认时钟并在求解后结算，二者都为 1，写回一次。声明依赖求解后采样的项目必须先确认 60 Hz、单驱动、时间尺度和结算钩子。缺失时明确报能力不足，运行中失效则停止于最后确认步。不能让依赖写回的项目走普通预览的快速结束路径。

**最小接口草案。** `renderGame(Game, { bindStore, world: createWorld, ... })` 每局调用一次工厂。SDK 提供已装配场景与受限的 `bind(selector)`，工厂返回 `commands`、`observe` 和按需实现的生命周期方法。只向 tick 借出类型化的 `world` 命令，例如 `world.movePlayer(pose, velocity, delta)`。禁止在渲染、recipe、断言或过期回调里执行命令。绑定目标变更时校验代次和 expectedTarget，明确处理过期写回。以下顺序由 SDK 映射到 [PlaytestGame](../../packages/engine/src/playtest/game.ts#L371)，不另建循环。

| 时点 | 执行方式 | 必须保住的行为 |
|---|---|---|
| tick 内 | 执行同步原生查询，必要时立即采样并做作用域写回，规则用 commitChange 更新其余字段 | [Store Jump](https://github.com/linfaxin/GodotAI/blob/e993017a/examples/store-jump/game/src/Player.ts#L164) 的落体 move_and_slide 后立即进行区域查询。不能延到下一步 |
| 求解前 | `apply` 对应 staged.apply，仅把暂存状态投影给原生节点 | 纯输入也会调用。不得重复施加冲量、推进角色或计分 |
| 求解后 | `writeback` 对应 [writeAfterSolve](../../packages/engine/src/playtest/game.ts#L1268)，只许写入绑定子树。随后 observe、断言、确认快照 | [移动平台](https://github.com/linfaxin/GodotAI/blob/e993017a/apps/playground/playtest-template-platform/MovingPlatform.ts#L52) 同步平台与乘客，不能用平台当前速度替代上一接触速度 |
| 显示 | 规则和原生观测取自同一确认步。原生场景可在确认后只读刷新，React HUD 通过选择器订阅。需要绘制证据时另等呈现确认 | [Jolt](../../apps/playground/playtest-template-jolt/JoltRig.ts) 的 phase 不变时物体仍然移动，不能只依赖 Store 选择器触发画面更新 |
| 恢复 | `restore.validate` 验数据，`present` 展示历史帧，`rebuild` 重建模拟。纯 Store 项目由 SDK 提供展示逻辑，项目仍须提供状态校验 | 逐帧决定能否恢复。重建后回读 Store、native 和断言，失败后销毁被改动的实例，有完整可信前缀才从头重演。无前缀则明确拒绝 |
| 关闭 | 撤销规则和输入权限，解除绑定，按所有权释放场景、驱动和 React 根 | 启动失败、取消和重复关闭共用清理流程，保留首个错误，无重复释放 |

每个状态字段指定一个写入者。作用域写回字段不能再由普通规则或 React 覆盖。规则需要的种子、模拟步计时、原生事件和存档直接使用 [ControlledPlaytestStore](../../packages/engine/src/playtest/game.ts#L1366) 的受限能力。不得由墙钟、全局变量或浏览器存储决定可回放的胜负。

**恢复权限分开判定。** 从头重演、只读看帧、检查点接管、原地替换和裁剪各自验收。`kind: 'checkpoint'` 仅代表检查条件。批准试玩还要通过[宿主封存身份](../../apps/playground/src/playtest-approval.ts)，不能由作者声明权限。通用 world 契约在 Store Jump、平台和一个只有原生观测变化的项目通过后再冻结。

## 5. 实施顺序与改动清单

下表每一项都可以单独验收。编号表示依赖顺序，涉及多个模板的项可按模板拆成小 PR。每次更改都同步工程、测试、文档与失败诊断。

| 顺序 | 交付范围 | 合并或切换条件 |
|---|---|---|
| 1 · SDK 首个可运行版本 | 只切移动计分模板。打通公共模块、静态驱动、类型、回调与两种构建模式 | 第 2 节示例从真实发行版编译运行。两个模式均可延迟加载，纯输入负例通过，Native 和 Web 可交叉重演。保持默认工程不变 |
| 2 · 可恢复的基础游戏 | 用同一 SDK 实现 [Counter](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-starter/Counter.ts)。补齐手柄来源与键盘合并，保留计数语义、状态校验、历史保留和时钟控制。替换测试中改写旧源码的做法 | 同一输入下按一下加 1、持有不连加、看帧不改状态、恢复后再按可加分。批准模板和未批准副本均作正反测试 |
| 3 · 输入与启动 | 迁移 [SavePointer](../../apps/playground/playtest-template-pointer/SavePointer.ts)，补齐纯指针、无目标、自动启动、存储、触控混合输入。更新 [Playground 新建游戏](../../apps/playground/src/main.ts#L538) | 第 3 节矩阵与取消、存档、慢速建档、画面确认均通过。重建批准清单后，切换统一的新建入口。普通游戏只展示一个创建选项 |
| 4 · 物理与离线 Kit | 实现受限 world。先迁移基础跳跃和 Store Jump，再迁移 [交接工程](../../examples/store-jump/AGENTS.md)。同时改 [Kit 构建](../../scripts/agent-kit/build.mjs)、[starter 指南](../../scripts/agent-kit/starter/AGENTS.md) 与场景脚本绑定 | 新 Kit 解压后可直接运行原版，再覆盖交接工程，5 例 104 项全部通过。由两位无前文 Agent 完成续改和复验，核对玩家页 |
| 5 · 复杂物理 | 迁移移动平台、[滚动](../../apps/playground/playtest-template-scroll/ScrollDemo.ts)、[刚体](../../apps/playground/playtest-template-rigid-body/RigidPair.ts)、[关节](../../apps/playground/playtest-template-joints/JointRig.ts) 和 Jolt | 逐个验收覆盖求解后写回、解绑、恢复、损坏证据及求解器不可用。3D 仅在支持的构建中出现。冻结 world 接口 |
| 6 · 删除分叉 | 清点[项目目录和示例](../../apps/playground/src/project-templates.ts)、试玩面板、CLI、Kit、发布示例和所有 AI 指南。统一驱动产出，删除模板本地 game.ts、Playtest.ts 等副本及旧装配 | 对每个可编辑游戏做导出、重开、类型检查、启动、关闭和能力测试。只允许一个 start、一个渲染根、一个驱动。发布物检查也通过，方可宣布唯一入口完成 |

### 第一个 PR 的具体边界

1. 在 [React package.json](../../scripts/jsb.react/package.json) 注册 `./game`，增加到 engine 的单向构建依赖。在 [build.mjs](../../scripts/jsb.react/build.mjs) 用 esbuild 将引擎项目侧实现和同步检查打包成私有 CJS。只打包 Store、控制器及必要依赖，不引入归档 Worker、SQLite 和编辑器。保持 React、渲染器和 Store 各一份，注意[构造器身份检查](../../packages/engine/src/playtest/game.ts#L1520)。React 源码用内部结构类型，公开声明由构建生成，不能泄露私有路径。
2. 增加 `scripts/jsb.react/src/game.ts` 作为唯一公开模块，内部拆分状态绑定、规则、按键表和生命周期。使用 [start(ctx) 已传入的 godot](../../packages/project-tools/src/runtime-entry.ts#L89)，按局创建键表与组件 Context，加载模块时不读取 Key。只承诺已验证的 snake 配置。关联 [模块表](../../scripts/jsb.react/engine-modules.cjs)、[声明收集](../../apps/playground/scripts/build-shell.mjs#L29)、[vendor 成员及运行模块](../../apps/playground/scripts/full-engine-release.mjs#L62)、[发行身份](../../packages/engine/src/identities.ts#L65)。从真实发行描述解析运行模块，不能只测 shim 字符串。
3. 更新 [build-frontend.mjs](../../apps/playground/scripts/build-frontend.mjs#L43) 的 JSX 分支，去掉本地 game.ts 及 8 个运行时文件。保留一份 [Driver.ts](../../apps/playground/playtest-template-jsx/Driver.ts) 和 driver.tscn，由模板工具生成私有端口及组名。驱动只转交原生事件与结算，和 [Native 测试驱动](../../scripts/playtest-native-run.mjs) 分开。首批使用 Schema 4 script 和 project-tools，[独立组件构建链](../../scripts/jsb.react-build/src/core/imports.ts) 未支持该启动方式时给出诊断。
4. 先把临时探针变成正式测试，覆盖无原生环境导入、两个 vendor 模式、错键、错字段、异步写入、两种输入时序、启动失败与清理。将打包后的 App 和 Driver 作为测试对象。不得通过直接注入未发布模块来代替发行版验收。

### 后续切换容易遗漏的两处

- **批准和测试数据。** [批准脚本](../../apps/playground/scripts/build-playtest-approvals.mjs) 当前读取 native-template.json 和 pointer-template.json。此版本有 17 个 `browser-playtest*.mjs` 文件引用前者、8 个引用 `src/Counter.ts`、3 个引用 `src/Player.ts`，存在重叠。作者验收改用公开示例和真实操作，内部协议故障注入独立放入测试夹具。用同一导出项目生成 Counter 站点文件和新建工程。构建键、产物、发行身份及 pack 变体逐一核验，编辑后不继承批准。
- **移除可编辑驱动。** 最终在 [共享项目准备流程](../../packages/project-tools/src/engine-project.ts#L207) 对使用游戏入口的工程写入保留路径，脚本同时登记到 textFiles。不能只传 generatedJs。检查原文件、输出 JS、map、场景路径的同名、同字节和大小写冲突。[构建身份](../../packages/project-tools/src/build-plan.ts#L157) 纳入驱动字节及生成规则版本。浏览器、CLI 和 Kit 共用生成过程。对未使用游戏 SDK 的工程另测包体和冷启动。

## 6. 用真实交付工程决定能否切换

[Store Jump 交接版](../../examples/store-jump/AGENTS.md) 是在 Kit starter 上覆盖的工程，不能只测默认模板。更换入口时一起调整 starter、覆盖文件、main.tscn 和交接说明，避免旧 Player 脚本仍在场景里驱动第二条循环。按原版和迁移版分别组装，分别记录构建身份，使用同一份[输入和检查项](../../examples/store-jump/tests/jump.json)，不能要求不同源码拥有相同 artifactId。

| 必过场景 | 判定标准 |
|---|---|
| jump、ground、running-jump | 分别保留 5、22、16 项检查。地面向右每步 6 像素，向左 5 像素，空中水平速度每步 5 像素。左右同时按住抵消，松开一个后另一个生效 |
| restart、restart-timing | 分别保留 38、23 项检查。后者第 13 步 0 分，第 25 步 6 分，第 27 步 0 分，第 42 步 5 分，第 83 步仍 5 分，第 112 步落体失去原接触。额外检查 R 持有仍可移动、重开时按住空格须松开再按 |
| [移动平台](../../apps/playground/scripts/browser-playtest-platform-test.mjs#L30) | 第 81 步乘客接触速度大于 119，平台速度小于 −119。第 92 步跳离继承负速度。分别从 49、81、91 步恢复到 110 步，逐步比对。损坏接触观测不能直接接管 |
| [关节和 Jolt](../../apps/playground/scripts/browser-playtest-joints-test.mjs#L12) | 有求解器载荷时核验实际接触与关节，无载荷的 2D 构建用 `--without-solver` 验证前缀重演。3D 另用匹配补丁和 `--jolt`，不能从 phase 推断可恢复 |
| Agent 独立续改 | 会话 A 从交付目录跑原版、完成一项改速或加键任务并补正反例。会话 B 不读前文，先复验 A，再做指南未示范的修改。二者都须核对玩家画面、可定位的失败帧、报告与当前构建身份，交付目录能在新路径复跑 |

**局内重开不能重新启动 SDK。** [交接版实现](https://github.com/linfaxin/GodotAI/blob/e993017a/examples/store-jump/game/src/Player.ts#L164) 在同批按下 R 时优先重置，按最终 held 记住空格，清除原生落体接触后提交新局并结束该步。保留模拟步号及种子 27931 对应的随机流。命名计时器覆盖未来到期时间，不能撤销[本步已经取出的事件](../../packages/engine/src/playtest/game.ts#L1081)。沿用 `previous.jumps > 0 && timerDue('reward')` 判断，确认奖励有效才读取随机数。无需为该玩法增加全局 reset 或 cancel API。

**交接证据。** 记录 Kit 摘要、构建 ID、每例 capture/replay/checks、输入脚本、首次差异步、同帧 Store 和原生观测、玩家页截图、未验收范围。特别复查交接记录中尚未定位的首屏短按问题。验证者可在临时副本把奖励延后一拍，确认测试能定位第 25 步，再恢复实现复跑。把归档留在工程外。按[现有试点方法](../engine-next-stage.zh-CN.md)对照原包和候选包，保留失败任务，记录首个有效诊断、修复轮数、耗时和人工介入。一次成功不能证明普遍提效。

## 7. 证据和复跑命令

### 本次已完成

- **主线基线。** GodotAI 选定的 SDK、编译、模板、输入、录制、恢复及 Kit 测试分两组通过 34 和 128 项，无跳过。1game [角色动作集成测试](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/cli-1gameplay/test/character-motion.integration.test.ts) 通过 10 项。将其 sim、rig 的纯计算移入 GodotAI Store 试跑，240 次步进和两次输入的归档序列化值与普通对象一致，未验证两套物理引擎等价。
- **临时原型。** 初版 vendor 在导入时就请求 godot。改为从每局 ctx.godot 获取后，开发与生产 vendor 均可在拒绝原生 require 的环境加载。第 2 节的双文件示例在同一临时编译环境中经 compileProject 和 compileEngineProject 得到相同构建键、产物 ID 和 PCK 字节。错键、错动作、错字段、异步 tick 和异步 recipe 五种错误都定位到 rules.ts。
- **打包后的执行。** 在 Node 加载 PCK 内 JS 和生产模式 React，模拟原生节点并驱动刷新。右移 12 步到 160，按 D 松方向键后一步到 165，松 D 后三步不动。空格按下、J 按下、松空格、松 J、再按 J，画面标签与录制分数均为 1、1、1、1、2。最后一次达标，关闭无残留。
- **配置与体积。** 上轮直接复用 engine-components 时默认 core-ui-v1 拒绝 ColorRect，切到 showcase-v1 后模拟环境缺原生布局操作，故当前原型使用 EngineNode。上轮单文件示例的未压缩 vendor 从 1,064,490 增至 1,289,956 字节，PCK 从 2,257,868 降至 1,428,032 字节。来源和示例有差异，正式验收应对同一玩法和空工程重测，不推断加载提速。

### 从仓库根目录复跑基线

使用已构建的 workspace 依赖和匹配的原生声明。干净环境先按 [Kit 构建说明](../../scripts/agent-kit/README.md)准备依赖和构建产物。缺少生成声明时部分测试会跳过，跳过不能作为合并证据。

```bash
node --test scripts/jsb.react/tests/engine-modules.test.cjs \
  packages/project-tools/test/{compiler,environment}.test.mjs \
  apps/playground/scripts/full-engine-release.test.mjs

node --test apps/playground/scripts/{project-react-template,playtest-jsx,playtest-approval,playtest-template-projection}.test.mjs \
  packages/engine/test/{playtest-input-lifecycle,playtest-input-validation,playtest-capture-step,playtest-script-handoff,playtest-trial,live-store}.test.mjs \
  scripts/agent-kit/{play,build}.test.mjs
```

### 正式实现后必须补跑

以下命令使用匹配的 GodotJS 4.8 可执行文件 `GODOT`、Full/debug Direct 站点 `FULL` 和新的输出目录 `OUT`。按 [浏览器测试说明](../../scripts/agent-kit/README.md)设置 Chromium。收到新包时还须重跑 2D 目标编译、开发模式、缺模块负例及上述项目矩阵。

```bash
set -euo pipefail
mkdir -p "$OUT"
node apps/playground/scripts/browser-playtest-jsx-test.mjs --site "$FULL" --out "$OUT/browser"
cat > "$OUT/steps.json" <<'JSON'
{"steps":[
  {"steps":12,"input":[{"action":"right","pressed":true}]},
  {"steps":12,"input":[{"action":"right","pressed":false}]}
]}
JSON
CLI=scripts/playtest-archive.mjs
PROJECT="$FULL/playtest/jsx-template.json"
node "$CLI" record "$PROJECT" --site "$FULL" --input "$OUT/steps.json" --out "$OUT/web.godotrecord"
node "$CLI" verify "$OUT/web.godotrecord" --godot "$GODOT"
node "$CLI" record "$PROJECT" --site "$FULL" --input "$OUT/steps.json" --godot "$GODOT" --out "$OUT/native.godotrecord"
node "$CLI" verify "$OUT/native.godotrecord"
```

**尚无正式发布或迁移结论。** 临时原型使用手工声明和注入的 vendor，不能代替正式 SDK 构建、真实 Godot Native/WASM 测试或独立 Agent 交付。Store Jump 的 104 项是核对现有用例得到的验收基准，本次未在新 SDK 上通过这些用例。首个 PR 只承诺移动计分从公开入口完成上述闭环。
