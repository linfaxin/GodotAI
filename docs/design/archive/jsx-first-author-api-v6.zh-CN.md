# GodotAI V6 游戏作者 API 重构方案

> **已归档。** [V7](../jsx-first-author-api-v7.zh-CN.md) 已取代本提案。下文保留评审时的设计和实验，当前接口见 [React SDK](../../../scripts/jsb.react/src/game.ts)。

**建议保留 `createGameStore + renderGame`，分批收紧规则回调、补齐输入、简化场景接入。** 第一批可单独合入。较大的场景改动先在移动平台和刚体两个项目中做对照验证，再决定是否推广。全程使用一个 Store、一条受控物理循环和一套重演逻辑。

评审基线为 [GodotAI fe07dd51](https://github.com/linfaxin/GodotAI/tree/fe07dd51) 和 [1game 7b01f612](https://github.com/1GameEngine/1game-engine/tree/7b01f612)。读者包括维护 SDK 的工程师和接手游戏的 Agent。下文示例中新增的方法与选项均为设计目标。

| 快速查阅 | 对应章节 |
| --- | --- |
| 修改游戏 | [目标写法](#2-作者使用的目标-api) · [输入语义](#3-输入语义) · [改造示例](#5-降低常规改造成本) |
| 实施 SDK | [场景接入](#4-原生场景与物理接入) · [批次与回退](#6-实施批次依赖与退出条件) · [类型实验](#附录-a-可复验的-typescript-推导实验) |
| 验证与交接 | [测试矩阵和命令](#7-验收与交付) |

## 1. 从一次真实修改开始

给一位没有前文的 Agent 一份解压后的 Agent Kit 和 Store Jump 工程。要求增加 W 跳跃、保留空格和手柄、把目标线移高、改变分数颜色，验证首跳奖励和重开。Agent 应按以下路径完成工作。

1. 按工程内的 AGENTS.md 在新目录复跑原版，保存构建标识、测试结果和越线前后两帧。
2. 在 `game/src/App.tsx` 的动作表中加入 W。输入提示来自同一张表。为计分文字设置样式，保留现有物理逻辑。
3. 在 `game/main.tscn` 只改 Goal 的几何定义。标签位置、越线判定和断言都取同一条线。测试预期独立维护。
4. 编译后用实际键盘验证映射，以固定动作脚本核对精确步数。按修改版重新录制，从头重演，并从接地检查点恢复后推进一步。
5. 在交接记录中写明改动文件、玩家可见差异、复验命令、构建标识、未测平台。下一位 Agent 只需工程与 Kit 就能复验。

这项任务完成时，作者不改 Driver、启动协议、控制器、物理求解或归档格式。创作者仍负责判断手感和采纳版本。依据见[项目定位](../../product-strategy.zh-CN.md)和[引擎职责](../../engine-goals.zh-CN.md)。

### 1.1 问题和依据

| 任务 | V5 的实测结果及源码依据 | V6 目标 |
| --- | --- | --- |
| 加随机奖励、写存档 | [Step](../../../scripts/jsb.react/src/game.ts#L87-L129) 总是提供方法。缺少 seed、storage 均能编译，执行时失败且没有成功帧 | 编辑 App 时指出缺少的配置，动态调用也有明确报错 |
| 按一次，下一步奖励 | 只写 onInput 时，连续三步分数为 0、0、0，第 2 步记录了 timer。用 tick 处理为 0、1、1 | 按放回调不接收到期检测能力，延时工作由 tick 执行 |
| 支持上下左右、WASD | [键表](../../../scripts/jsb.react/src/game.ts#L55-L80) 有 8 个键盘码和 4 个手柄采样码。KeyW、ArrowUp 无法编译 | 同一张表生成类型、原生键映射和采样映射 |
| 方向键快速点按 | 移动计分收到按下和松开，x 仍为 100。[Store Jump](../../../examples/store-jump/game/src/App.tsx#L40-L57) 手写一次移动和强制释放过滤 | 保留两种手感，作者显式选用 |
| 写物理断言 | [刚体](../../../apps/playground/playtest-template-rigid-body/App.tsx#L38-L41)、二维关节、Jolt 需要转换 native 类型 | 由本局 observe 推导业务断言的只读参数，检查点仍校验外部数据 |
| 改目标线或 HUD | [目标线](../../../apps/playground/playtest-template-store/main.tscn#L19-L20) 和 [规则常量](../../../apps/playground/playtest-template-store/App.tsx#L6) 重复。Rect 不接受 color，现有 ColorRect 和 Label 支持样式 | 场景参数只改一处，示例展示现有组件的使用路径 |

**已验证的范围。** 第 7.2 节的 Node 测试在 GodotAI 基线上通过 116 项，无跳过，包含上轮评审的 61 项。1game 角色集成测试 10 项通过。另用项目编译器和模拟 Godot 节点验证了上表中的接口行为。第 5.2 节的样式片段已替换进原版移动计分模板并通过项目编译器检查。基线结果不代表 V6 已实施。附录单独列出类型实验。本轮没有用真实浏览器、原生求解器或实体手柄验证 V6。

### 1.2 参考 1game 的取舍

| 参考实现 | 应用到 GodotAI | 保留的边界 |
| --- | --- | --- |
| [多文件模板](https://github.com/1GameEngine/1game-engine/tree/7b01f612/packages-public/skill/skills/1game-create/assets/multi-file) 将纯计算和提交拆开 | 复杂玩法提取 sim.ts，App 组织输入、规则、断言与 HUD | 简单计数器保持单文件，无强制目录和模块注册 |
| [角色运动](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/skills/1game-animation/assets/character/game.tsx#L7-L13) 给部位绑定状态切片 | 用有类型的选择器把求解结果写回指定子树 | 不让 React 持有跨步写权限。Godot 接触、休眠和求解器状态仍由场景负责 |
| [移动模板](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/skills/1game-create/assets/new-game-template.tsx#L67-L109) 显式处理多来源按放和取消 | 动作层统一常用查询，捕获层保留来源和取消原因 | 保留现有同动作多键聚合，手柄能力按宿主区分 |
| [角色尺寸测试](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/cli-1gameplay/test/character-motion.integration.test.ts#L182) 改臂长和起点，检查命中与关节 | 每个示例给出单参数改造及应变化、应保持的结果 | 动作脚本、实际按键、画面证据分别验证，延用现有 CLI 和测试清单 |

暂不引入 Solid、组件级 useFrame 写入口、全局可写 Store、场景 DSL、通用求解器快照或另一套测试框架。自动开局、无输入模拟和可变步长会改变首帧及录制语义，另立需求。项目尚未发布，改动时直接更新实现、全部调用方、测试与文档，不留旧字段别名或双入口。

## 2. 作者使用的目标 API

下面是移动计分的完整目标写法。保持由 `src/start.ts` 转发 start，组件只订阅已发布快照。输入触发时立即计分，移动只看持续按住状态。目标接口依然只有一次 renderGame 调用。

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
    const n = input.pressCount('add')
    if (n) commitChange('score', d => { d.score += n })
  },
  tick({ input, delta, commitChange }) {
    const dir = input.axis('left', 'right')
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

### 2.1 回调能力矩阵

| 能力 | 仅 onInput | 同时写时的 onInput | 同时写时的 tick | 仅 tick |
| --- | --- | --- | --- | --- |
| read、commitChange、input.held、双参数 axis | 有 | 有 | 有 | 有 |
| edges、justPressed、pressCount、含短按的 axis | 有 | 有 | 无 | 有 |
| step、delta、schedule、timerDue | 无 | 无 | 有 | 有 |
| external、enqueueNative、规则内 writeback | 无 | 无 | 有 | 有 |
| random | 配置 seed 后 | 同左 | 同左 | 同左 |
| readStorage、writeStorage | 配置 storage 后 | 同左 | 同左 | 同左 |
| pointerEvents | 不允许启用指针 | 无 | 开启 pointers 后 | 开启 pointers 后 |

**定时器取舍。** V6 将安排和检查一起放到 tick。onInput 没有稳定的“当前物理步”参数，纯输入帧也不会推进物理时间。这比仅在缺少 tick 时禁用 schedule 多一条限制，可以消除回调组合变化导致的行为漂移。只需物理步处理的游戏优先仅写 tick。确实需要即时响应时，由 onInput 把请求写入 Store，tick 读取并清除。多次请求若都要生效，使用计数或有序队列，不能压成单个布尔值。

```ts
// 片段。actions 含 jump，状态含 jumps 和 score，游戏配置 seed: 27931。
tick({ input, step, read, schedule, timerDue, random, commitChange }) {
  const pressed = input.justPressed('jump')
  if (pressed && read().jumps === 0) schedule('reward', step + 12)
  const reward = timerDue('reward') ? 1 + random('reward') % 7 : 0
  if (pressed || reward) commitChange('reward', d => {
    if (pressed) d.jumps++
    d.score += reward
  })
}
```

片段只演示按键计数和延时奖励。实际跳跃仍检查接地和重开优先级。同名 schedule 覆盖未来到期时间，已经进入当前步的事件仍在。保留[交接版](../../../examples/store-jump/game/src/App.tsx)的旧局奖励过滤、随机流和重开时按住空格的处理。禁止为了唤醒定时器伪造输入。

### 2.2 类型与运行时一致

1. 维持 onInput 和 tick 两个重载。状态仅从 bindStore 推导，动作仅从 actions 推导，原生观测仅从 scene.observe 推导。回调参数用 NoInfer，防止错误拼写反向拓宽允许值。规则和 recipe 继续要求同步且返回 undefined，断言返回 boolean。
2. 将 Step 分成共用能力、按放能力、物理步能力和配置能力的交集。seed、storage、pointers 各自独立推导，使用附录的存在性判断。动态配置无法证明时，作者先缩窄再构造 options。禁用能力在声明中无属性，避免 `method?: never` 仍出现在补全中。保留 storage 初始化函数和只读未知值，读取后由游戏校验。
3. 在 [game.ts](../../../scripts/jsb.react/src/game.ts#L222-L262) 的规则调用处按相同条件构建上下文。可用方法每次检查回调是否仍活跃。动态 JS 非法调用必须产生可定位错误，可使用不可枚举的拒绝访问器，避免对象展开误触。只在最终上下文安装访问器，原有 `'edges' in input` 检查仍须为假。不要让未启用指针悄悄变成始终为空。
4. 运行时先校验配置再创建 Driver 和 React 根。沿用 [引擎合同](../../../packages/engine/src/playtest/game.ts#L431-L460) 与[输入映射](../../../packages/engine/src/playtest/input-lifecycle.ts#L39-L56) 的规则。若要提取字段诊断，使原布尔校验复用同一实现。不要在 React 包复制正则和数量上限。尽量在 SDK 内生成提示，若共用校验函数需进入私有包，同步更新[打包清单](../../../scripts/jsb.react/scripts/build-game-runtime.mjs)和字节校验。
5. 失败时返回回调名、配置路径、修复动作。沿用 reportDiagnostic 和现有失败流程，不增加线协议。例子为 `tick.random 需要在 renderGame 中配置有效 seed`、`actions 为空时需开启 pointers 并提供 tick`、`assertions 至少需要一项检查`。拒绝空绑定、重复物理键、未知键、非法 seed、非法状态版本和不完整的恢复配置。启动失败只清理一次，规则失败不发布成功帧。

配置对象保持扁平，不引入 feature 列表。若泛型方案让有效项目无法推导，或错误只剩整段重载信息，先交付字段诊断和阶段限制，暂缓对应泛型收紧。禁止用 any 或整体断言放宽模板来通过测试。

## 3. 输入语义

### 3.1 从物理来源到动作

继续由 [Driver](../../../apps/playground/playtest-template-jsx/Driver.ts)、[浏览器采样器](../../../packages/engine/src/browser/dedicated/worker-input-samples.ts) 和控制器合并输入。SDK 只查询已经交付的动作序列和最终 held 集合。首批增补 ArrowUp、KeyW、KeyS、Enter，分别对应 KEY_UP、KEY_W、KEY_S、KEY_ENTER。保持现有绑定和手柄采样范围。不要把键盘码和手柄采样码混为原生按键。

| API | 精确定义 |
| --- | --- |
| `input.held(a)` | 本批结束时仍按住。多个来源映射同一动作，直到最后一个来源释放才解除 |
| `input.pressCount(a)` | 本批有序动作中 a 的 pressed 为真的次数。重复查询无副作用 |
| `input.justPressed(a)` | pressCount 大于零。多次短按只需一次响应时选用。取消不会回溯删除已发生的按下 |
| `input.axis(negative, positive)` | 正方向 held 转数字减负方向 held 转数字，结果为 −1、0 或 1 |
| `input.axis(negative, positive, 'includeTap')` | 每一侧按 held 或“本批有按下且该动作本批无强制释放”判定，再相减。与现有 Store Jump 一致，完整短按最多移动一步 |
| `input.edges` | 仍提供只读有序序列。关节先锁定后施力、重开优先等需要顺序的规则直接使用 |

同一动作的强制释放只影响该动作的短按补偿，原因包括 focus-lost 和 takeover。若随后重新按住，以最终 held 为准。只写 tick 时可使用含短按的 axis。两个回调并存时，tick 对键盘和手柄只读最终 held，短按意图须由 onInput 写入状态。不要把原始按放重复交给 tick。纯输入帧仅在有 onInput 且无 pointers 时开放。指针始终在 tick 交付，继续过滤模拟鼠标和触摸重复事件。

### 3.2 关键用例

| 输入 | 预期 |
| --- | --- |
| 同批右键按下再松开 | 普通 axis 为 0，含短按为 1，下一步均为 0 |
| 同批连续两次完整按放 | pressCount 为 2，justPressed 为真，含短按只补一步 |
| 左右同按，先松右 | 两键抵消，随后向左。仅强制释放右键不能清除左键 |
| 空格按下、J 按下、松空格、松 J、再按 J，都绑定 add | 分数依次为 1、1、1、1、2。按键重复消息不加分 |
| 按下后失焦或接管 | 最终未按住时不补移，恢复后的首步不能沿用残留按键 |
| 同一步含按键和一次点击 | 按键边沿仅交付一次，指针仅进入一次 tick，拒绝纯输入帧请求 |

先以纯函数和模板测试固定语义，再放入 SDK 的 input 对象。键位提示来自同一动作表。动作绑定改成 W 后，必须验证真实 W 能触发、移除的键不再触发、提示同步变化。脚本直接发送 jump 不能覆盖此项。

## 4. 原生场景与物理接入

### 4.1 把观测类型传给断言

现状是 App 先构造游戏，start.ts 随后传入 `ctx.scene`。类型系统无法从后一次调用推断前面断言的参数。建议把场景描述提前到同一次 `renderGame` 调用，作为可选的 `options.scene`。模板内用 `bindLevel(level)` 组织原生能力，放在相应关卡脚本旁。该函数是项目代码，只新增一个可选的 SDK 类型导出 `GameScene<S, N>`，不再增加启动函数。

```ts
// 目标片段，放在 MovingPlatform.ts，复用该文件的 State、validState、checkPose。
import type { GameScene } from '@godot-js/react/game'

export function bindLevel(level: MovingPlatform) {
  return {
    writeback(write) {
      const pose = level.sample()
      write(s => s.platform, pose.platform)
      write(s => s.rider, pose.rider)
    },
    observe: () => level.sample(),
    validate: validState,
    takeover: 'rebuild',
    rebuild: state => level.rebuild(state),
    present: checkPose,
  } satisfies GameScene<State, ReturnType<MovingPlatform['sample']>>
}
```

App 在现有 `createGame(level)` 内传 `scene: bindLevel(level)`。下面以刚体展示类型传递后的断言，取代手写 `as { vx: number }`。

```ts
// renderGame 选项片段，bindLevel 在刚体示例中返回对应的场景描述。
scene: bindLevel(level),
assertions: {
  collision: { kind: 'target', test: (s, native) =>
    s.phase === 'moving' && native.right.vx > 1 },
},
```

- **启动职责。** start.ts 只负责 mountLevel、查找根节点或 Player、调用 `createGame(level)(ctx)` 及现有清理。根和 Driver 仍由 SDK 创建。无原生关卡的计数器、移动计分继续直接导出 start。不要让绑定在模块加载时访问 Godot 或缓存上一局实例。
- **推导方向。** S 来自 bindStore，N 来自 observe 的结构化返回值。断言接收深只读的本次观测。不得从断言反向推导 N。无场景时使用无可读字段的空对象类型。禁止 Promise、函数、原生实例进入快照。带可选字段的关节样本也要通过正式编译器。
- **恢复边界。** present 和 rebuild 面对来自归档的数据，继续接收未知字段并执行现有校验。保留 validate 与 present 成对、takeover 要求 rebuild、仅 Store 的 validateStoreCheckpoint 与原生场景互斥等检查。允许关节具备 rebuild 方法但当前平台不开放接管。不得因类型通过跳过恢复读回。
- **范围门槛。** 先在临时分支对照两个原生项目。必须同时证明断言无需类型转换、拼错字段可定位、修改玩法不再动 start.ts、没有增加物理回调次数。若只搬运了胶水代码且未取得这些收益，保留现有私有场景接入，先在模板用类型守卫验证 native。通过后一次性迁移全部原生模板，删除 `ctx.scene` 传参，禁止保留两套入口。

### 4.2 严格区分写回的时机

| 时点 | 允许做的事 | 禁止的简化 |
| --- | --- | --- |
| 启动与第 0 步 | 初始化 Store、连接信号、投影初态，需要时等待 warmup，捕获初始观测 | 在首次输入前偷跑规则，挂第二个物理循环 |
| 输入、tick | 读取本步暂存值，提交规则，运动查询得到同步结果 | 在 React 渲染时改变模拟，跨回调保存提交函数 |
| 规则内 writeback | Store Jump 对已完成的 move_and_slide 结果使用选择器和 expected 校验身份 | 写回已经被替换的子树，提前读取未结算的刚体 |
| apply 与求解 | 准备状态并应用到原生世界，等待匹配的结算钩子 | 用渲染帧或另一个定时器模拟物理结算 |
| 求解后 writeback | 移动平台、刚体在已准备的事务内同步写回，右侧解除跟踪时不写右侧 | 将未跟踪物体的原生值重新覆盖到 Store，缺少结算能力时继续运行 |
| 观测和发布 | 执行 observe、断言、检查点和帧校验，结算后发布，React 读取已提交快照 | 失败步发布成功帧，或把项目自报的观测当作独立引擎探针 |

保持[控制器结算顺序](../../../packages/engine/src/playtest/game.ts#L2986-L3018)和 [SDK 写回保护](../../../scripts/jsb.react/src/game.ts#L264-L275)。不默认合并 writeback 和 observe 的采样，观测还可能在初态、恢复或非物理帧触发。不得以缓存旧姿态换取少一次读取。规则提交失败要中止未发布事务。原生世界已发生的副作用不能靠回滚 JS 草稿恢复，失败后按现有流程停止并从已验证的帧重建。

### 4.3 十个模板及交接工程

| 项目 | 代码改动 | 必须保留的行为 |
| --- | --- | --- |
| [Counter](../../../apps/playground/playtest-starter/App.tsx) | 用 pressCount 计数，保留检查点校验 | 按住不连加，多来源只计一次，继续原地恢复 |
| [移动计分](../../../apps/playground/playtest-template-jsx/App.tsx) | 采用第 2 节写法 | 纯输入不推进物理，短按方向不补移，速度和达标条件可单独修改 |
| [双跳](../../../apps/playground/playtest-template/App.tsx) | 保留有序跳跃边沿、warmup、区域信号和原生 probes | 落地释放二跳资格，累计跳数和首跳奖励不重置 |
| [Store Jump](../../../apps/playground/playtest-template-store/App.tsx) | 采用含短按的 axis，目标线改成单一来源，提取纯规则 | 角色查询、落体立即写回、接地恢复及下一步区域事件 |
| [交接版覆盖文件](../../../examples/store-jump/game/src/App.tsx) | 同步更新 App 和交接说明，继续覆盖 starter | 地面向右每步 6 像素，向左及空中 5 像素，保留重开及旧奖励过滤 |
| [移动平台](../../../apps/playground/playtest-template-platform/start.ts) | 首个绑定样例，保留平台和乘客两次切片写回 | 反向接触、离台速度、冷恢复后第一步 |
| [指针存档](../../../apps/playground/playtest-template-pointer/start.ts) | 空动作表、pointers、storage、原地接管和 marker 校验一起迁移 | 初态从存档加载，触点取消不计分，模拟鼠标事件不重复 |
| [滚动](../../../apps/playground/playtest-template-scroll/start.ts) | 改为每局创建场景配置，保留 viewport 的订阅和释放 | 两面板互不干扰，切换停止拖动，看帧期间忽略滚轮 |
| [刚体](../../../apps/playground/playtest-template-rigid-body/start.ts) | 第二个绑定样例，断言读取有类型的速度 | 可解除跟踪，碰撞中拒绝不可靠恢复，允许按输入前缀重演 |
| [二维关节](../../../apps/playground/playtest-template-joints/start.ts) | 由 sample 推导断言，保留条件接管 | 同批先锁定再施力，只执行一次，缺少求解器快照时按平台能力处理 |
| [Jolt 3D](../../../apps/playground/playtest-template-jolt/start.ts) | 保留按 phase 采样、settled 和 solverAvailable | 仅适用的 Full 构建提供，普通构建不能冒充具备求解器恢复能力 |

## 5. 降低常规改造成本

### 5.1 Store Jump 用一份几何定义

以 main.tscn 的 Goal 为准。挂载后由 Player 或关卡适配器读取 Line2D 的两个端点，将其变换到与玩家位置相同的坐标系，确认是本模板支持的水平线、坐标有限。缺失或形状不合法时报告节点名和原因。只在本局创建时读取，模板不支持运行中移动目标线。把 targetY 作为只读参数传给 HUD 和规则，移除两个 App 中的重复数字。保持严格 `pose.y < targetY` 和首次越线锁存。保留模拟坐标与原生 Vector2 精度差异的校验。

将“计算水平速度、重力、越线与奖励资格”等纯计算放入 `src/sim.ts`，显式传入状态和参数。App 仍负责抽随机数、定时、调用 Player、顺序和一次提交。Player 处理 Godot 查询、采样与接触恢复。普通版和交接版的速度差异以局部参数表达，不把重开强行塞进普通版。若新增 sim.ts，必须在 [build-frontend.mjs](../../../apps/playground/scripts/build-frontend.mjs#L43-L62) 的 store-template 参数中显式收录。Kit 从生成的模板复制文件，交接版只覆盖实际不同的文件。

**成对实验。** 用同一段 running-jump 输入，原版 y = 184，第 11 步未越线，第 12 步越线，最高点 y = 175。候选版只把两端点高度改成 160，普通单跳预期不越线。核对人物全程轨迹、奖励、落地步和区域事件不变，画面中的线和提示同步上移 24 像素。测试按两份固定期望独立判断，不能从生产函数计算预期。候选用独立清单和新录制，保留原版 104 项检查。

### 5.2 JSX 样式与组件选择

简单场景继续用 Rect、Text。自定义颜色、字号、对齐、旋转等优先演示 [engine-components](../../../scripts/jsb.react/src/engine-components.ts) 的现有能力。将下例写入移动计分 README 作为可复制的替换片段，保持默认模板和像素基线不变。

```tsx
import { ColorRect, Label } from '@godot-js/react/engine-components'

// Game 内，x 和 score 仍由 useStore 获取。
return <>
  <ColorRect position={{ x, y: 160 }} size={{ x: 24, y: 24 }}
    color={{ r: 0.15, g: 0.65, b: 0.95, a: 1 }} />
  <Label position={{ x: 24, y: 24 }} fontSize={20}
    fontColor={{ r: 1, g: 0.8, b: 0.3, a: 1 }} text={`Score ${score}`} />
</>
```

在正式声明、Full 和 2D 站点上分别验证颜色、字号、分数更新和卸载。用截图分区检查文字和方块，不能只看 Store。原生触发器如需改变玩法，继续走受控输入或场景信号队列。避免并行接入另一个输入 Hook 或音画组件的帧循环改变规则。

## 6. 实施批次、依赖与退出条件

建议每批一个可审阅的 PR。批次 0 固定基线。批次 1 与 2 顺序修改相同的 SDK 入口。批次 3 可在 0 后独立验证，合入时使用 2 的最新上下文。批次 4 在场景方案确定后收尾。

| 批次 | 主要交付和代码位置 | 合入条件 |
| --- | --- | --- |
| 0 · 基线 | [编译](../../../apps/playground/scripts/project-react-template.test.mjs)、[回调](../../../apps/playground/scripts/playtest-jsx.test.mjs)、[投影](../../../apps/playground/scripts/playtest-template-projection.test.mjs) 增加对照样本，保存同平台原版输入、状态和画面 | 当前行为可重现，正反例都能检出差异。记录环境与构建标识，不提交归档 |
| 1 · 类型与诊断 | 修改 [SDK](../../../scripts/jsb.react/src/game.ts)，必要时提取控制器共用验证。拆分调用上下文、收紧时钟能力、补充缺配置诊断 | 三种回调组合都可用，非法调用定位到具体规则或配置，失败步不发布。此批可独立交付 |
| 2 · 输入 | 键表、input 查询、模板和浏览器采样测试。同步修改模拟键枚举与实际绑定测试 | 第 3 节所有用例通过，普通预览与录制的共同键位一致，原始动作流无变化 |
| 3 · 场景 | 先用平台与刚体验证 GameScene。达标后在同一变更中切换全部原生模板、启动测试、投影测试、导出清单 | 第 4 节门槛全部满足。若不满足，仅保留验证结论和局部类型守卫，不合入实验接口 |
| 4 · 示例与交付 | 完成目标线和 sim.ts，补齐样式示例、[SDK 说明](../../../scripts/jsb.react/README.md)、[试玩指南](../../playtest.zh-CN.md)、[Starter 指南](../../../scripts/agent-kit/starter/AGENTS.md)与[交接记录](../../../examples/store-jump/AGENTS.md) | 重新生成站点与 Kit。无前文 Agent 只用交付物完成第 1 节任务，交付清单可复跑 |

**容易遗漏的调用方。** 多处测试通过字符串替换 App 源码构造变体。改模板时每次替换都要断言旧片段唯一存在且结果确实变化。纯行为测试尽量使用小型独立夹具，同时保留真实模板编译和编辑测试。同步修改 [game-start.test.cjs](../../../scripts/jsb.react/tests/game-start.test.cjs) 的场景注入、投影测试里的伪 SDK 和浏览器脚本内的源码变体。不得因模板改写删除失败路径。

**发行边界。** 核查 [SDK 模块表](../../../scripts/jsb.react/engine-modules.cjs)、[构建脚本](../../../scripts/jsb.react/build.mjs)、[Worker 产物证明](../../../apps/playground/scripts/worker-sdk-proof.mjs)、[发行验证](../../../apps/playground/scripts/full-engine-release.mjs) 和 [Kit 打包](../../../scripts/agent-kit/build.mjs)。不增加游戏侧运行模块或第二份 Store 构造器。新增内部声明文件必须出现在正式类型快照。更新模板后重新生成[隔离试玩批准清单](../../../apps/playground/scripts/build-playtest-approvals.mjs)，编辑后的副本不得继承内置模板批准。

**回退方式。** 每批保存变更前提交、站点、Kit 摘要、同平台输入和测试结果。回归时整体回退该批及依赖它的后续批次，重新构建一套匹配产物。不要混用新声明和旧 vendor。保持行为的重构不改 stateVersion。若主动改变持久状态结构或语义，显式更新游戏的 stateVersion、校验器、测试与交接记录，重新录制。旧归档由其匹配构建核验。

## 7. 验收与交付

### 7.1 测试矩阵

| 检查层 | 正例 | 必须被检出的反例或异常 |
| --- | --- | --- |
| 编辑器与项目编译器 | 三种规则组合、纯指针、确定 seed、带 storage、原生样本嵌套字段、带可选字段的样本 | 错动作、空键组、缺能力、未缩窄的可选配置、错观测字段、修改快照、异步 recipe 或回调 |
| 规则与事务 | onInput 后 tick 读取最新暂存值，纯输入模拟步不变，奖励在指定步恰好一次 | 同批重复消费、越期回调、失效目标写回、异步写回、非布尔断言、错误后继续发布 |
| 真实玩家输入 | W、上键、Enter、两键同动作、点击、拖动、切换窗口、暂停和恢复 | 失焦后卡键、接管时幽灵输入、触摸和模拟鼠标双计、原生与采样路径重复 |
| 场景和恢复 | 第 0 步、接地恢复、求解后速度、只读浏览、原地与重建接管 | 失配地面法线、无求解钩子仍宣称支持、恢复后首步漂移、把旧场景引用带到新局 |
| 发行与 Kit | Full/debug Direct 10 项、2D/release 9 项编译，导出后重开，未开启试玩的普通预览按原能力运行 | 缺文件、开发机源码依赖、错误声明、旧 vendor、双 Driver、修改版继承隔离试玩批准 |

**精确比较。** 原版与改造版分别在各自匹配构建上录制并核验，同一平台使用相同输入。对比初态、模拟步号、按放、held、Store、native、断言、效果、存档、指针和检查点。排除构建身份、运行 ID 和墙钟。新增物理键时单独核对输入表及来源证据。每项主动改变的行为列出允许差异，其余字段若出现首次分歧，记录帧号、字段路径、前后值和最近一次输入。不要依靠放宽浮点比较掩盖平台差异。

**关键验收数字。**

- 移动计分从 x = 100 开始，右移 12 步再松开 12 步。速度 300 时第 12、24 步均为 160，改成 360 后均为 172。两次按下的纯输入帧只加两分，不推进模拟步。
- [交接版](../../../examples/store-jump/tests/jump.json) 原有 5 例 104 项全部保留。running-jump 在第 13 步得 6 分，第 19、20 步原生 y 为 175，第 39 步着地。restart-timing 第 25 步为 6 分，第 27 步清零，第 42 步为 5 分。第 111 步恢复后检查第 112 步接触。
- [移动平台](../../../apps/playground/scripts/browser-playtest-platform-test.mjs) 第 81 步平台与接触速度反向，第 92 步跳离继承约 −120 的水平速度。核对从头运行和第 81 步恢复后第 82 步及后续轨迹。
- 保留双跳第二次腾空、刚体解除跟踪、关节反序输入、滚动切换、触点分支取消和存档恢复测试。普通构建使用真实支持的恢复方式。启用求解器补丁时另跑匹配套件并单列证据。

### 7.2 从仓库执行

使用 Bash、Node 24 和仓库指定的 pnpm。在仓库根执行。下列命令是现有入口，实施时将本方案新增的用例加入对应测试文件。编译器夹具通过不等同于真实站点验证。

```bash
set -euo pipefail
pnpm install --frozen-lockfile
pnpm run build:packages
node --test --test-concurrency=1 \
  scripts/jsb.react/tests/{engine-modules,game-start}.test.cjs \
  apps/playground/scripts/{project-react-template,playtest-jsx,playtest-template-projection,playtest-approval,worker-sdk-proof,full-engine-release,store-parity-plan}.test.mjs \
  scripts/agent-kit/*.test.mjs
```

若本批触及底层控制器，再运行 `node --test --test-concurrency=1 packages/engine/test/{playtest,playtest-rigid-body}.test.mjs` 和项目的引擎验证。正式发行前按 [Kit 构建说明](../../../scripts/agent-kit/README.md) 重建全部依赖和同修订站点。准备 Full/debug Direct、开启试玩的 2D/release 和普通 2D/release，各路径均为绝对路径。准备 Chromium 以及匹配的原生 GodotJS 4.8 运行时。以下为普通、未装求解器补丁的 Web 站点和交接版复验。

```bash
set -euo pipefail
: "${FULL:?Full/debug Direct}" "${PLAY_2D:?2D/release 试玩站点}"
: "${PLAIN_2D:?2D/release 普通站点}" "${BROWSER_EXECUTABLE:?Chromium 可执行文件}"
OUT=$(mktemp -d)
echo "$OUT"
TOOLS=apps/playground/scripts
for name in jsx react store platform pointer scroll rigid-body trial continuation; do
  node "$TOOLS/browser-playtest-$name-test.mjs" --site "$FULL" --out "$OUT/$name"
done
node "$TOOLS/browser-playtest-test.mjs" --site "$FULL" --out "$OUT/jump"
node "$TOOLS/browser-playtest-joints-test.mjs" --site "$FULL" --out "$OUT/joints" --without-solver
node "$TOOLS/browser-playtest-joints-test.mjs" --site "$FULL" --out "$OUT/jolt" --jolt --without-solver
node "$TOOLS/browser-playtest-pointer-test.mjs" --site "$PLAY_2D" --out "$OUT/pointer-2d"
node "$TOOLS/browser-playtest-pointer-test.mjs" --site "$PLAIN_2D" --expect-unavailable --out "$OUT/ordinary"

export KIT="$OUT/kit"
node scripts/agent-kit/build.mjs --site "$FULL" --out "$KIT"
cp -R "$KIT/starter" "$OUT/Store-Jump"
cp -R examples/store-jump/. "$OUT/Store-Jump/"
(
  cd "$OUT/Store-Jump"
  CLI="$KIT/tools/node_modules/.bin/godotai-playtest"
  "$CLI" test tests/jump.json --site "$KIT/site" --out "$OUT/test"
  "$CLI" extract "$OUT/test/restart-timing.godotrecord" --from 111 --to 112 --out "$OUT/restart.godotrecord"
  "$CLI" verify "$OUT/restart.godotrecord"
)
```

按 [V5 复验步骤](../jsx-first-author-api-v5.zh-CN.md) 补齐原生录制与 verify、2D 全量项目编译、浏览与接管、Live 和隔离试玩。普通预览、录制、原生、带求解器补丁和实体手柄要分开报告，未执行的项目写明原因。在交接工程里执行 `node "$KIT/tools/play.mjs"`，使用关闭录制的玩家页手动检查首屏、方向短按、跳跃、分数和重开，并核对 result.json 中的 capture、replay、checks。

### 7.3 完成条件

- [ ] 新 Agent 仅凭项目与 Kit 完成第 1 节任务，无需修改启动代码、驱动或打开引擎源码。
- [ ] 配置与阶段错误在 App 或明确配置路径上可定位。增补的反例测试确实能拒绝错误实现。
- [ ] 10 个 Full 及 9 个 2D 模板通过匹配发行环境编译。原有输入与重演结果满足对应基线。
- [ ] 场景方案通过两个独立样例后统一迁移，或记录未通过原因并从本轮交付移除实验接口。
- [ ] 交接版原有检查通过。额外提交 W、目标线和样式的对照结果。产物标识、Kit 摘要、截图与未测项可追溯。
- [ ] 更新随包文档和示例，清理过时指导，不向外部工程引入仓库路径。归档、存档与调试输出留在工程外。

## 附录 A 可复验的 TypeScript 推导实验

直接使用 `seed?: R` 时，在本次精简实验中 `number | undefined` 可被推导为 number，从而错误开放 random。以下用“字段必有值或字段缺席”分别建模，并使用非分发条件判断整个类型。在 TypeScript 6.0.3 严格模式下，正例通过，四处预期错误都能被触发。storage 可沿用同一方法。实验只验证推导方向，不包含真实 Store、两个重载、运行时校验或完整场景生命周期。

复制下段为独立的 infer.ts，使用 `node scripts/jsb.react/node_modules/typescript/bin/tsc --ignoreConfig --strict --noEmit --target ES2022 infer.ts`。删除任意一条预期错误指令，应在对应行出现类型错误。

```ts
// 精简为 seed、指针、动作和原生断言。真实 SDK 仍从 Binding<S> 推导状态。
type Slot<K extends string, T> = Record<K, T> | { [P in K]?: never }
type Opt<R, P, A extends string, N> =
  Slot<'seed', R> & Slot<'pointers', P> & {
    actions: Record<A, readonly [string, ...string[]]>
    scene?: { observe(): N }
    test(native: NoInfer<N>): boolean
    tick(ctx: NoInfer<Step<R, P, A>>): undefined
  }
type Step<R, P, A> = { held(a: A): boolean }
  & ([R] extends [number] ? { random(name: string): number } : {})
  & ([P] extends [true] ? { pointerEvents(): readonly unknown[] } : {})

declare function check<A extends string, R extends number | undefined = undefined,
  P extends true | undefined = undefined, N extends object = {}>(
  options: Opt<R, P, A, N>
): void

const actions = { jump: ['Space'] } as const
check({
  actions, seed: 27, pointers: true,
  scene: { observe: () => ({ right: { vx: 1 } }) },
  test(native) {
    // @ts-expect-error 拼错观测字段
    native.right.vxx
    return native.right.vx > 0
  },
  tick(ctx) {
    ctx.random('reward')
    ctx.pointerEvents()
    // @ts-expect-error 动作名必须存在
    ctx.held('jupm')
  },
})
declare const maybeSeed: number | undefined
check({
  actions, seed: maybeSeed, test: () => true,
  tick(ctx) {
    // @ts-expect-error 不能保证 seed 已配置
    ctx.random('reward')
    // @ts-expect-error 未开启指针
    ctx.pointerEvents()
  },
})
```
