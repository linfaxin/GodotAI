# GodotAI JSX-first 游戏作者 API 实施方案

> **历史方案 V1，已归档。** 实施范围见 [V3](jsx-first-author-api-v3.zh-CN.md)，当前用法见 [JSX 模板说明](../../apps/playground/playtest-template-jsx/README.md)。文中的 `@godot-js/react/game` 仅为早期提议。

评审基线为 [GodotAI 822624b6](https://github.com/linfaxin/GodotAI/tree/822624b636f7febea9fa2ee971c232489c8959ad) 与 [1game c48133a8](https://github.com/1GameEngine/1game-engine/tree/c48133a83699891e2fe143f236e36e5a5c780257)。

## 1. 决策与交付标准

**默认用 React JSX 写场景，用一份 Store 保存可重演的状态，由引擎负责驱动、录制和恢复。** 新建游戏只需编辑一个 TSX 文件。玩法复杂后可以把组件、规则、原生场景和资源拆开，入口保持一致。

| 决策 | 作者能观察到的结果 |
| --- | --- |
| 公开两个新运行时函数 `createGameStore`、`renderGame` | 作者从 Store 取得类型化的 `useStore` 和 `bindStore`，在 TSX 中导出 `start`。暂不开放 `defineGame`，不提供同义入口、全局注册或另一套游戏描述语言 |
| 场景使用已有 React 组件和 Godot 类 | 可以用 `Label`、`Sprite2D`、`Node3D`，也能通过 `EngineNode`、原生 ref 和已有场景访问 Godot。保留不需要录制的轻量 Native 与 React 入口 |
| 每次启动独立创建可写状态 | 同一模块启动两次互不影响。React 读取已发布快照，只有受控玩法回调能提交游戏变更 |
| 动作只声明一次 | 加一个同义键只改一处。预览、录制和恢复后，对同一组按放操作得到相同的逻辑边沿与位移 |
| 玩法时钟属于控制器 | 输入帧可以不推进时间。物理步按 Godot 实际求解顺序结算。重渲染、暂停、拖动历史不会偷偷推进玩法 |
| 普通项目默认从起点重演 | 不根据组件名称、初值形状或可序列化程度承诺安全接管。保留已有模板经验证的更强能力 |
| 本轮只改作者接入 | 沿用现有项目启动、Store、归档、CLI、宿主协议和原生求解器。平台的 Agent 工具接口不在本次改动范围内 |

**首批交付判据。** 新作者能在一个文件里完成「左右移动、空格加分、显示分数、录制并重演」，不需要操作 `PlaytestController`、驱动节点或归档字段。合入默认模板前，再用 Counter、Store Jump、移动平台分别验证 React 提交、混合场景、原生物理恢复。任一项有行为退化，就保留对应模板当前入口并修复该层问题。

## 2. 为什么现在改

[1game 的新游戏模板](https://github.com/1GameEngine/1game-engine/blob/c48133a8/packages-public/skill/skills/1game-create/assets/new-game-template.tsx)把 Store、帧更新和 JSX 放在同一文件，通过 [renderGame](https://github.com/1GameEngine/1game-engine/blob/c48133a8/packages/engine-worker/src/worker/shim.ts#L96) 绑定。它的[持续移动测试](https://github.com/1GameEngine/1game-engine/blob/c48133a8/packages-public/cli-1gameplay/test/p0-scene-reactive-update.integration.test.ts)还会恢复到同时按住键盘和触点的帧，再改变松开顺序。这两点值得借鉴。GodotAI 需要额外处理 React 提交和原生求解器状态。

- **共用代码进入了游戏工程。** [模板构建](../../apps/playground/scripts/build-frontend.mjs#L30)把 8 个运行时文件共 4,838 行 TypeScript 放入多个模板的 `src`。这是基线源码行数，不代表运行开销。9 个试玩驱动都实现了输入、失焦、物理步、预算、结算五类回调。[Counter](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-starter/Counter.ts) 加一个动作就要顾及输入映射、契约目录和原生转发。
- **相同意图可得到不同结果。** 在基线控制器的录制模式下，每步持有 right 就将 x 加 1。依次按下 ArrowRight、KeyD，再逐一松开。[直接按动作转发](../../packages/engine/src/playtest/game.ts#L1589)得到 1、2、2、2，[保留物理来源](../../packages/engine/src/playtest/input-lifecycle.ts#L205)得到 1、2、3、3。交换松键顺序结果相同。前者丢失了来源，第二次按下还会多报一次。直接传入拼错的 `rigth` 也能通过类型检查。这是 Node 接口实验，浏览器和原生窗口仍需分别验收。
- **展示和玩法的生命周期不同。** [React Counter](https://github.com/linfaxin/GodotAI/blob/e993017a/apps/playground/playtest-starter/start-react.ts) 等待首个可见提交，[跳跃关卡](https://github.com/linfaxin/GodotAI/blob/e993017a/apps/playground/playtest-template-store/Player.ts#L119)还需要物理基线。[移动平台](https://github.com/linfaxin/GodotAI/blob/e993017a/apps/playground/playtest-template-platform/MovingPlatform.ts#L132)要恢复角色缓存的接触速度。封装公共调度时要保留这些差异。

## 3. 作者实际怎么写

### 3.1 一个可录制的 TSX 文件

新建项目默认选中 `src/App.tsx`。下面用无外部素材的文字角色演示，初始 x 为 100，按住方向键移动，按空格加分。速度按像素每秒计算。

```tsx
import * as React from 'react'
import { createGameStore, renderGame } from '@godot-js/react/game'
import { Label } from '@godot-js/react/engine-components'

const { useStore, bindStore } = createGameStore({ x: 100, score: 0 })

function Player() {
  const x = useStore(s => s.x)
  return <Label text="◆" position={{ x, y: 160 }} />
}

function Score() {
  const score = useStore(s => s.score)
  return <Label text={`Score ${score}`} position={{ x: 24, y: 24 }} />
}

function Game() {
  return <><Player /><Score /></>
}

export const start = renderGame(Game, {
  bindStore,
  stateVersion: 'runner-v1',
  actions: {
    left: ['ArrowLeft', 'KeyA'],
    right: ['ArrowRight', 'KeyD'],
    add: ['Space', 'Gamepad0.Button0'],
  },
  onInput({ input, commitChange }) {
    const n = input.edges.filter(e => e.action === 'add' && e.pressed).length
    if (n) commitChange('score', draft => { draft.score += n })
  },
  tick({ input, delta, commitChange }) {
    const dir = Number(input.held('right')) - Number(input.held('left'))
    if (dir) commitChange('move', draft => {
      draft.x = Math.max(0, Math.min(900, draft.x + dir * 300 * delta))
    })
  },
  assertions: {
    scored: { kind: 'target', test: s => s.score > 0 },
    inBounds: { kind: 'invariant', test: s => s.x >= 0 && s.x <= 900 },
  },
})
```

项目仍以 `res://src/start.ts` 的 `start` 启动。生成的入口只含 `export { start } from './App'`。保留这层转发可让现有 CLI、Playground 与离线工具沿用相同入口。项目设置、资源和测试清单各有自己的文件。「单文件」指作者新增普通玩法只需编辑一个文件。

**三次常见修改。** 把 300 改成 360 只碰 `tick`。让 J 键也能加分只在 `add` 数组增加 `KeyJ`。换角色外观只改 `Player`。在 60 Hz 下从 x=100 向右走 12 步，速度 300 到达 160，速度 360 到达 172。松开后再走 12 步，x 保持不变。

### 3.2 扩展到真实项目

| 文件 | 内容 | 依赖约束 |
| --- | --- | --- |
| `src/start.ts` | 转发入口 | 不创建第二个 root |
| `src/App.tsx` | 组合关卡、HUD、视图组件与 `renderGame` | 一次绑定一个根 Store |
| `src/state.ts` | 初值、状态类型、导出的 `useStore` 和 `bindStore` | 不保存当前局的可变对象 |
| `src/rules.ts` | 移动、碰撞判定、得分的同步函数 | 接受显式参数，可在 Node 中独立测试 |
| `src/level.ts`、`main.tscn` | 按需加载原生关卡、物理体与信号 | 有原生求解时走第 7 节的受控阶段 |
| `tests/` | 输入脚本、目标、回归断言 | 测量实际玩法结果，避免依赖源文件字符串 |

组件按职责拆分。对象列表用稳定实体 ID 作为 React key。纯展示的闪烁、光照和摄像机平滑可使用现有 `useFrame('process', ...)`。影响命中、计分或分支的状态进入 Store。物理体位置由引擎写入时，JSX 不再持续控制同一属性。3D 节点、资源和 Shader 沿用当前 Godot 接口，物理恢复能力逐场景验证。

## 4. 第一版公开接口

以下是 `@godot-js/react/game` 的目标声明。省略内部实现。类型名只用于描述签名，两个函数是全部新增值导出。已有 `@godot-js/react/engine` 和 `@godot-js/react/engine-components` 继续提供组件、hook 和原生访问。

```ts
import type { ComponentType } from 'react'
import type { EngineEntryCapability, EngineRuntimeHost } from '@godot-js/react/engine'

type Value = null | boolean | number | string | Value[] | { [key: string]: Value }
type State = { [key: string]: Value }
type Snapshot<S> = { readonly [K in keyof S]: Snapshot<S[K]> }
declare const brand: unique symbol
type Binding<S> = { readonly [brand]: (state: S) => S }
type Actions = Record<string, readonly string[]>
type Edge<A> = Readonly<{
  action: A
  pressed: boolean
  cause?: 'focus-lost' | 'takeover'
}>
type Step<S, A> = {
  readonly input: {
    readonly edges: readonly Edge<A>[]
    held(action: A): boolean
  }
  read(): Snapshot<S>
  commitChange(reason: string, recipe: (draft: S) => void): void
}
type Check<S> = {
  kind: 'target' | 'checkpoint' | 'invariant'
  test(state: Snapshot<S>): boolean
}
type Entry = (ctx: {
  mount: object
  entry?: EngineEntryCapability
  host?: EngineRuntimeHost
}) => Promise<() => Promise<void>>

export declare function createGameStore<S extends State>(initial: S): {
  readonly bindStore: Binding<S>
  useStore<T>(select: (state: Snapshot<S>) => T): T
}

export declare function renderGame<S extends State, const M extends Actions>(
  Scene: ComponentType,
  options: {
    bindStore: Binding<S>
    stateVersion: string
    actions: M
    onInput?(step: Step<NoInfer<S>, NoInfer<keyof M & string>>): void
    tick?(step: Step<NoInfer<S>, NoInfer<keyof M & string>> & {
      readonly step: number
      readonly delta: number
    }): void
    assertions: Record<string, Check<NoInfer<S>>>
  }
): Entry
```

### 4.1 语义和错误处理

| 调用 | 约定 |
| --- | --- |
| `createGameStore(initial)` | 复制并校验初值，生成绑定标识和选择器 hook。模块加载时不启动引擎。每次 `start(ctx)` 创建独立的 `ControlledPlaytestStore`。复杂联合类型或空数组可显式给出状态类型 |
| `useStore(select)` | 在匹配的 React 上下文中复用 [useGameStore](../../scripts/jsb.react/src/engine.ts#L459) 和已发布的 reader。按 `Object.is` 比较选择结果。推荐选标量或稳定切片。跨 root 错绑、缺失绑定均给出明确错误 |
| `renderGame(Scene, options)` | 返回函数供[项目启动器](../../packages/project-tools/src/runtime-entry.ts#L90)调用。不得在 import 时读取全局宿主或挂载。启动前固定配置，拒绝无回调、空动作、空断言、重复键映射和无效版本 |
| `read()` | 返回当前受控事务内最新只读快照，包含本步已完成的提交。不要用组件闭包里的旧值计算下一步 |
| `commitChange(reason, recipe)` | 复用 Store 的命名提交。只在当前同步回调有效，禁止重入、保存草稿、异步提交或跨实例调用。同一步的有效提交保留次序，只在结算后对外发布 |
| `onInput` | 接收当前批次有序动作边沿，同批次可以有多次按放。没有逻辑边沿时不调用。可处理点击、计数和菜单选择 |
| `tick` | 每个实际模拟步调用一次，`delta` 单位为秒，`step` 为模拟步号。可读本步边沿与最终 held。纯输入帧的边沿不会在下一步重发。需要延迟到物理步的意图须在 `onInput` 中写入 Store 并由 `tick` 消费 |
| `assertions` | 在第 0 步和每个结算点同步求值，一处定义同时生成断言目录和布尔结果。返回 false 是玩法事实，抛错、异步或非布尔返回是执行错误。按现有目标、检查点和不变量规则验证 |

`NoInfer` 使状态由绑定决定、动作名由字面量映射决定。把动作表先注解成宽泛的 `Record<string, ...>` 会丢失字面量，拆文件时使用 `as const` 或 `satisfies`。物理键码仍是字符串，启动时按适配器的支持表校验。其他初值、标识、数量和深度限制复用 [playtest-data](../../packages/engine/src/playtest/playtest-data.ts)、[契约校验](../../packages/engine/src/playtest/game.ts#L431) 和 [输入映射校验](../../packages/engine/src/playtest/input-lifecycle.ts#L39)。没有可录制动作和断言的展示场景可继续使用 `createRoot`，不生成占位动作或永真断言。

TypeScript 的 `void` 允许调用方传入某些返回 Promise 的函数。适配层必须检查实际返回值，透传给同步校验或主动拒绝，不能先用空返回包装吞掉 Promise。回调退出即撤销写入权限。诊断包含出错阶段、动作或断言名称、可用的步号和源码定位，沿用现有宿主诊断通道。

### 4.2 与早期 JSX 草图的区别

- React 中直接读取普通对象的 `store.x` 不会建立订阅。采用 `useStore(s => s.x)`，避免 Proxy 依赖追踪或强制整个根组件每帧渲染。
- 已有 [useFrame](../../scripts/jsb.react/src/engine.ts#L439) 订阅原生 process / physics 阶段。受控玩法只在 `onInput` 和 `tick` 中推进。React 的重新挂载、Suspense、丢弃的渲染尝试不能增减玩法系统或改变它们的执行顺序。
- `commitChange` 随当前步注入。JSX 事件不能在受控步外直接写 Store。首版按钮和触控需求使用第 6 节的已有受控路径，避免承诺未实现的通用事件录制。
- 复用组件现有的 `position`、资源类型和原生属性，暂不增加 `x/y`、字符串纹理路径等平行写法。

## 5. 运行时如何接入

### 5.1 所有权

```text
App.tsx   createGameStore(initial) + renderGame(Game, options)
                                     │
生成入口  start(ctx) ─────────────────┘
             ├─ 本局的 Store、输入状态、控制器和唯一 Godot 驱动
             ├─ React root → Store 上下文 → 可见 JSX → Godot 节点
             └─ 试玩绑定 → 现有宿主 → 录制、回放、分支、验证
```

**内部边界。** 在 `packages/engine/src/playtest/` 提取与渲染器无关的配置转换、动作归并和步调度。复用 [ControlledPlaytestStore 和 PlaytestController](../../packages/engine/src/playtest/game.ts)，不在 React 包再实现事务、输入录制或历史。React 包持有 JSX 入口、Context、提交确认和挂载适配。Native 入口可以复用同一套调度，不依赖 React。引擎 SDK 保持可以脱离 React 装载。

**实例隔离。** `bindStore` 只描述初值和身份，不持有活动实例。由启动上下文在本 root 内将它解析到 reader。禁止模块级 currentStore、currentRoot 或全局最后一次启动覆盖前一局。同一场景树只能有一个试玩驱动。隔离测试的两个活跃实例使用独立运行环境，同树重复启动应在开始推进前失败并释放新申请的资源。

### 5.2 启动、就绪和清理

1. **装配。** 校验配置和入口权限，建立本局 Store、控制器、输入路由、驱动及清理栈。先注册清理，再进行可能失败的下一步。使用 `ctx.mount`、`ctx.host`、`ctx.entry`，不回退到全局对象。
2. **绑定。** React 使用 [root.bindPlaytest](../../scripts/jsb.react/src/engine.ts#L650)。把命令转给控制器，将发布回执返回原通道。Native 独立入口沿用 `entry.bindPlaytest`。同一局只绑定一次。普通无通道预览仍能运行，不能宣称已录制。
3. **首帧。** 在真实游戏视图内部放置 `usePlaytestPresentation`，等绑定的视图完成首次提交。首版根视图必须同步提供可显示的初始场景。异步素材先加载，不能用 loading、空壳或 Suspense fallback 的提交冒充就绪。需物理基线的场景同时等待首次有效结算。等待期间不接收玩法输入，不能因暂停整个树阻塞首个结算。
4. **第 0 步。** 初始状态、断言和原生观测可读后调用一次控制器 `ready`。React 的挂载确认和玩法基线是两个条件，宿主暴露可操作状态前须同时满足。普通预览按当前入口策略解除暂停，录制等待首个操作；显式单步允许无按键推进。沿用控制器对空闲开局的限制，首版不承诺无输入自动开局。检查点浏览必须等待对应快照的 React 提交，要求画面证据时再等待 Worker 绘制回执。
5. **关闭。** 先阻止新输入和新步，注销回调、取消未完成展示、解除绑定、断开原生信号、销毁驱动，再等待 root 关闭，按所有权清理原生场景。启动异常、关卡卸载和窗口关闭共用幂等的清理流程。保留原始错误，报告清理失败与未确认状态。旧局的延迟回调不得修改新局。

### 5.3 帧顺序

| 事件 | 受控路径 | 不允许发生的行为 |
| --- | --- | --- |
| 首次展示 | 求初值、挂载、确认、观测第 0 步 | 赠送一次 tick 或消费准备期按键 |
| 带输入的物理步 | 归并输入 → 开事务 → `onInput` → `tick` → 准备快照 → 原生应用 → 求解 → 作用域写回 → 观测与校验 → 发布 | 由 React 帧回调再次推进，或在求解前通知订阅者 |
| 无边沿物理步 | 沿用 held，直接进入 `tick` 与后续阶段 | 因 Store 等值而跳过时间与物理步 |
| 独立输入帧 | 归并输入 → `onInput` → 必要的投影 → 观测与发布 | 运行 tick、到期计时器或物理求解 |
| 仅存档写入 | 沿用现有 storage-only 路径 | 调用玩法输入或物理更新 |
| 历史浏览 | 只投影选中快照，确认视图版本 | 将重建信号重新加入玩法、推进历史或执行新操作 |
| 重演、接管 | 从可信初值或合格检查点恢复，按原记录的帧种类执行 | 直接用墙钟替换模拟时间，或把只读投影视作已恢复模拟现场 |

普通 JSX 模板采用现有 v1、固定 60 Hz、`staged` 路径，允许独立输入帧，内部同时实现 `advance` 和 `applyInput`。仅有 `tick` 的游戏也要维护输入持有状态。物理专用模板保持原来的帧种类和能力声明。v2 同步历史可见性、dense 预算和归档协议成组保留给已有显式采用者，不因迁移 API 自动切换。

一批输入可以同时包含一次按下和松开。两条边沿按序进入同一次 `onInput`，随后 `tick` 看到最终 held 为 false。作者应为同一规则选择一个消费点。引擎提供一次事件投递，不推断两段作者代码是否重复加分。

## 6. 输入只有一份声明

把 `actions` 的键编译为逻辑动作目录，值编译为浏览器 `inputMap.keys` 和 Godot 原生映射。同一个物理控件只绑定一个动作，跨动作冲突报告两个配置路径。首版支持可在两端明确对应的键盘物理码和手柄按钮。映射表须覆盖示例按键，核对浏览器 code、Godot physical_keycode、手柄设备与按钮编号；未知码或当前平台缺少映射时给出具体诊断。设备暂未连接不算配置错误。

| 来源 | 谁负责 | 规则 |
| --- | --- | --- |
| 普通预览、原生窗口 | Godot 驱动 | 保留设备、控件和本次按压身份，过滤 echo 与重复释放，再生成逻辑边沿 |
| 开启物理采样的浏览器录制 | [Worker 输入采样器](../../packages/engine/src/browser/dedicated/worker-input-samples.ts) 和 [输入生命周期](../../packages/engine/src/playtest/input-lifecycle.ts) | 通过交接确认切换来源。已接管的控件停止原生重复转发。丢弃旧代次事件 |
| 脚本与回放 | 控制器 | 直接使用逻辑动作、原有指针和效果流。保留脚本持有、接管释放和原始次序。物理证据用于核验，不能再次生成输入 |
| 触摸、鼠标和 GUI | 已有指针模板、GUI 命中和原生绑定 | 保留 down、move、up、cancel、移出释放和多触点语义。首版不把画布任意点击映射成按键，不把命中查询当成事件已送达 |

**归并算法。** 每个动作维护活动来源集合。首次由空变为非空时发 down，最后一次变为空时发 up。离开窗口、设备断开和取消只清除实际丢失的来源。重复 down 不增加计数，旧 press 的 up 不能松掉新 press。输入交接沿用既有证据校验，证据不足时按既有接管规则释放，不虚构设备身份。普通路径复用相同的转换规则，不伪造录制证据。

**触控扩展顺序。** 多来源键盘和手柄先过关。再以 SavePointer 和一个 JSX 虚拟方向键验证按下目标、触点身份、移出松开、取消和恢复。需要持有的虚拟按键按触点记录在可恢复状态中，与键盘方向做逻辑或。新增通用 JSX 动作发送接口前，必须证明事件能记录、重演、去重且不会和原生 GUI 双投。首版不公开绕过输入队列的 `dispatch` 或组件写 Store 的入口。

## 7. 原生物理、回放和高级模板

### 7.1 共享调度，分别验证恢复能力

| 场景 | 实现边界 | 验收重点 |
| --- | --- | --- |
| 新建 JSX 项目 | 普通 Store 和 JSX 订阅。默认无检查点接管声明 | 录制、从起点重演、手动步进、分支，展示不影响规则 |
| [Counter](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-starter/Counter.ts) | 共用计数函数、动作和断言。React 与 Native 各有展示适配，显式保留原有检查点校验和恢复能力 | 首次按下恰加 1，保持不连加，恢复后提交确认。原生批准模板单独验证 |
| [Store Jump](../../apps/playground/playtest-template-store/Player.ts) | 保留 CharacterBody2D、运动查询、种子、奖励计时器、区域效果和原生验证。JSX 订阅 HUD | 对齐跳跃次数、落体、接触、区域、奖励及断言，核对恢复后的地面法线 |
| [移动平台](../../apps/playground/playtest-template-platform/MovingPlatform.ts) | 保留求解后两次 scope 写回及接触缓存重建。维持 Native 场景，按需叠加 JSX HUD | 平台掉头前后对齐速度、接触体、法线和跳离速度。检查点接管与起点重演得到相同后续 |
| 刚体、滚动、关节和 3D | 沿用 [刚体写回](../../packages/engine/src/playtest/rigid-body.ts)、[滚动绑定](../../packages/engine/src/playtest/scroll.ts)及各自场景策略 | 解绑或换目标时拒绝过期采样。活动接触、关节等无法完整恢复时走原有重演路径 |

首版两个公开函数面向普通 JSX 游戏。高级模板通过引擎内部的共用装配函数复用调度，允许保留当前项目侧原生脚本和低层控制器能力。内部传入原生初始化、求解前应用、求解后写回、观测、验证、投影、重建和清理回调；这些回调不进入新公开签名。实现可将内部配置与公开配置分别转换为同一种 `PlaytestGame`，不得以模板名或 `stateVersion` 字符串触发特殊行为。

### 7.2 必须守住的边界

- 原生 `staged.apply` 只应用预备快照。求解后 `staged.writeback` 只能通过合法作用域回写，核对采样目标及最终回执。原生副作用不会随 Store 回滚自动撤销。失败时中止该步，保留上一条已确认记录，原生现场无法验证时丢弃实例并从可信状态重建。
- `restore.present` 只负责可见投影。`restore.rebuild` 负责重建模拟现场，必须回读 Store、原生观测与断言。接管、原地替换和独立裁剪分别验证，不能由提供了 present 或 rebuild 自动推导。重建失败且无可执行前缀时明确报告无法恢复。
- 受控时间、随机和外部结果继续用现有 `schedule`、有种子的 `random`、`enqueue`、`bindEffect`。不把 Godot 对象、Promise、Set、计时器句柄或 React ref 放入 Store。普通首版不增加随机和存档的第二套包装。
- 基线 [候选兼容判断](../../packages/engine/src/playtest/game.ts#L483) 比较动作、断言、时钟等契约。仅增加同义键不改变动作目录。新增动作或改变断言种类要重新检查候选资格。保留运行资产和构建身份校验，历史归档仍使用匹配构建执行。
- `trial` 权限继续由[站点批准清单](../../apps/playground/scripts/build-playtest-approvals.mjs)和[实际构建校验](../../apps/playground/src/playtest-approval.ts)决定。首版批准对象仍是现有 Native Counter 与 SavePointer。不能让新建 JSX 项目通过声明同名字段获取临时试玩资格。

## 8. 实现位置与分发

| 改动位置 | 要交付的内容 | 必做检查 |
| --- | --- | --- |
| [engine/playtest](../../packages/engine/src/playtest/game.ts) | 新增无 React 依赖的输入转换、单步执行和契约构造模块，复用已有顺序与验证函数 | 直接传逻辑动作的脚本行为不变，受控事务只提交一次 |
| [React 包](../../scripts/jsb.react/package.json)、[构建](../../scripts/jsb.react/build.mjs) | 增加 `src/game.ts`、私有实例上下文与 JSX 装配，导出 `./game` 的 JS 和声明 | 类型不能引用游戏项目里不存在的私有文件，根包不新增同名值导出 |
| [模块目录](../../scripts/jsb.react/engine-modules.cjs)、[发行包](../../apps/playground/scripts/full-engine-release.mjs)、[类型采集](../../apps/playground/scripts/build-shell.mjs) | 以 engine 范围登记 `@godot-js/react/game`、`engineGame` 和 `/engine-sdk/game.d.ts`，在 vendor 中同时提供模块 | 开发和生产模式都验证模块、类型、导出名、资源摘要以及实际装载。Monaco、Web 编译器、Node 检查器看到相同声明 |
| [项目编译](../../packages/project-tools/src/engine-project.ts)、[启动脚本](../../packages/project-tools/src/runtime-entry.ts) | 生成可被 Godot 识别的独立脚本驱动，登记为构建产物。支持 TSX 转发和源码映射 | Web 与原生 CLI 都能找到一个真实 Godot Node 和两个驱动方法。脚本路径冲突在构建时拒绝 |
| [Playground](../../apps/playground/src/project-templates.ts)、[模板打包](../../apps/playground/scripts/build-frontend.mjs) | 更新 React 新建工程、计数示例、说明和编辑器选中文件。已迁移模板移除重复运行时源码 | 新建项目清单可直接导出、导入、构建、运行和回放，不需作者装包 |
| [Agent Kit](../../scripts/agent-kit/build.mjs)、[起步指南](../../scripts/agent-kit/starter/AGENTS.md) | 更新 Store Jump 入口说明、改动示例和交付测试，检查离线包真实内容 | 在空目录解压后直接改速度、增按键和运行测试，不依赖仓库 node_modules |
| [React 指南](../react-tsx.zh-CN.md)、[试玩手册](../playtest.zh-CN.md)、[Playground 手册](../../apps/playground/README.md) | 提供运行通过的 TSX 起步示例、阶段规则和排错路径。将底层协议放在高级接入章节 | 每个示例由可编译的工程夹具产生或做一致性校验 |

### 8.1 四个需要提前验证的实现细节

**Godot 驱动的可见性。** [Web 主循环补丁](../../scripts/release/patch-web-playtest.mjs) 和 [原生 CLI](../../scripts/playtest-native-driver.ts#L79)使用场景树分组与方法查找。纯 JS 对象或 React hook 无法满足这个要求。先做最小实机样例，验证由构建工具产出的脚本能以匹配 GodotJS 的方式挂到 Node 上，进入 `PLAYTEST_GROUP`，响应 `_godotai_playtest_budget` 与 `_godotai_playtest_settled`，并遵守原来的物理处理优先级。脚本只转发回调，不再创建 Store。组件树和驱动节点使用不同的父级所有权，避免 React 删除驱动。不能在一个场景同时保留原 Player 驱动和通用驱动。

**启动不互等。** [React 首次提交](../../scripts/jsb.react/src/engine.ts#L681)会调用通道 ready，原生验证器看到通道 ready 才会转发结算。不要把通道 ready 延后到首次物理结算之后。分开判断「通道已连接」与「控制器已发布第 0 步」。宿主拿到第 0 步前不能执行玩法命令，原生侧仍须能转发首次结算。测试应覆盖先挂载、先收到结算、启动期间关闭三种顺序。

**依赖与单例。** 由 React 构建流程将 engine 的项目侧模块打包成私有实现，构建依赖和工作区先后顺序显式声明，避免 CommonJS 直接加载未分发的 ESM 源文件。React、渲染器 Context 和调度器由同一 vendor 提供，`godot` 继续由运行时解析。控制器和 Store 必须来自同一份实现，防止构造器身份检查失败。检查不使用新入口时的 vendor 增量。不要将 SQLite、归档 Worker 或浏览器 SDK 整包带进游戏。

**分发与运行身份。** 先在匹配发行版中验证 SDK 子路径和生成脚本，再从已迁移的工程移除 `Playtest.ts` 等源码。生成文件纳入打包索引、构建键与来源标识。项目源码保持可编辑，驱动可以由匹配工具链重新生成。未迁移的原生工程继续使用其现有装配。检查所有新建项目使用的模块白名单，区分默认 Worker 编译链与独立的 [React 构建链](../../scripts/jsb.react-build/src/core/imports.ts)。仅在有完整运行支持的链路提供新入口，不给不支持的环境发放孤立类型声明。

### 8.2 发布范围

首轮录制验收环境采用与[现有试玩手册](../playtest.zh-CN.md)一致的 Chromium、Full/debug、Direct。其他配置按当前能力发现结果运行。普通预览能显示 JSX 不代表当前宿主具备物理结算或归档能力。缺少必要能力时报告具体缺项，严禁用展示帧模拟求解后回执。已有 2D、Full、Native 路径都需做最小加载和关闭回归。

## 9. 实施顺序与退出条件

| 批次 | 改动 | 完成条件 |
| --- | --- | --- |
| A　固定对照 | 保存 Counter、Store Jump、移动平台的输入脚本、逐步期望和匹配构建。将双键实验写成测试，记录当前失败路径 | 可区分第二次 down 和提前 up。能从第 0 步重建基线，区分构建差异与玩法差异 |
| B　最小实机闭环 | 跑通 SDK 两个值导出、真实驱动、单文件示例、启动与释放。暂不替换默认项目 | Web 与原生各找到一个驱动。站点实际编译运行，能得到初值、首个输入、首次结算和关闭回执，无启动死锁 |
| C　统一输入与规则 | 实现来源归并、候选配置校验、独立输入帧、同步提交以及 React 选择器 | 第 10 节的类型、输入、时钟、展示和异常用例全部通过。脚本输入与物理输入未双投 |
| D　迁移样例 | 先对照 React / Native Counter，再迁移 Store Jump 的公共调度与 HUD，最后验证移动平台的原生边界 | 旧实现与新实现按同一操作序列对照。保留计数检查点能力、跳跃奖励与移动平台接管结果。无须统一关卡内部实现 |
| E　切换默认创作路径 | 更新新建项目、生成文件、离线 Kit、测试夹具和指南。完成同一发行版全链路回归 | 空白工作区的 Agent 可独立完成改键、调速和新增断言。工程中不出现复制的公共运行时源码，导出后不用仓库也可运行 |
| 后续 | 评估触控组件、更多物理模板、对外高级能力 | 至少两个真实项目出现同样接入需求，能写出确定的重演和恢复测试后再讨论新增导出 |

**迁移原则。** 遵循[项目约定](../../AGENTS.md)，同批更新当前实现、调用方、测试与文档。不提供旧写法别名和双版本运行分支。切换前保留基线工程与录制证据用于离线对照；若阻塞验收，取消该批切换，继续使用上一版已验证的模板和匹配发行资产。不要给归档静默换运行时。

[React 浏览器测试](../../apps/playground/scripts/browser-playtest-react-test.mjs)、[控制面板测试](../../apps/playground/scripts/browser-playtest-panel-control-test.mjs)和 [Live 夹具](../../apps/playground/scripts/browser-playtest-live.mjs)中有按路径、源码字符串替换的测试。迁移时逐项列出测试原来制造的异常。普通行为改为更改作者声明、输入或断言；必须模拟内部失败时使用专用测试工程，不能删掉失败断言或在生产 API 增加测试开关。

## 10. 验收清单

### 10.1 必过用例

| 编号 | 操作 | 预期结果 |
| --- | --- | --- |
| T1 类型 | 编译第 3 节示例，再分别拼错动作、访问不存在的字段、修改快照、导入未开放的入口 | 正例通过。四个负例均有精确类型错误，编辑器与 CLI 一致 |
| T2 配置 | 同一个键分给两个动作、未知键码、空断言、非法初值、无回调 | 启动前拒绝，消息能定位到具体字段或路径，没有残留驱动和监听器 |
| I1 多来源 | 从 x=100 开始，右、D 依次按下，再依次松开，每次推进 1 步，交换松键顺序重试 | 两次均为 105、110、115、115，只有一次逻辑按下和一次松开。双向同时按住速度为 0 |
| I2 中断 | 空格和手柄 0 号键同按，键盘失焦，再断开手柄，重新连接 | 只加 1 分。失焦后仍持有，断开后释放，重连不自行触发。原生与 Worker 不重复投递 |
| I3 输入帧 | 空格按下、松开、按下、松开在一批纯输入帧内送达，再推进 1 步 | 分数加 2，时间和位置在输入帧内不变，下一步不重复加分 |
| I4 恢复 | 录制双键按住状态，再尝试交换松开顺序。分别验证原输入重演、具备有效证据的连续接管、无证据的新设备接管 | 原输入重演匹配。可证明延续时保留其余来源。新设备执行既有释放策略，不继承虚假按压 |
| R1 订阅 | 单独修改 x，再改分数。对同一步连续提交，强制重渲染或重挂载 HUD | 已发布值正确。稳定父组件下，未变化的选择器不因 Store 通知触发额外提交。不会重复注册玩法步 |
| R2 生命周期 | 启动两局、重复启动同树、首屏前关闭、展示时换快照、关停后调用旧回调 | 独立环境互不串局。同树拒绝第二个驱动。已过期展示不得确认，关闭后无活动订阅或原生驱动 |
| R3 故障 | 异步 recipe、断言抛错、投影失败、求解后采样失效、保存的 commitChange 延迟调用 | 不发布无效快照，不伪造归档成功。按失败阶段恢复或停止，能定位最后确认步 |
| P1 Counter | 原生和 React 使用同一逻辑，按、保持、放、恢复、再按 | 计数序列一致，Label 与对应快照一致，未批准的构建不能获得临时试玩权限 |
| P2 Store Jump | 同一输入分别单步、批量执行、重演、从合格检查点续跑 | 逐步比较 Store、原生观测、输入、效果和断言。奖励次数、随机值、接触信息与 HUD 一致 |
| P3 移动平台 | 在接触和掉头两侧分别恢复，然后执行同一跳跃脚本。故意破坏接触观测 | 首次续步及跳离速度匹配可信重演。损坏观测不获接管，按前缀可用性重跑或报告阻塞 |
| D1 分发 | 新建、导出、重开、离线检查、打包、录制、导入、分支。删除一个必需模块再执行检查 | 完整包独立可用。缺模块时有明确错误，不要求作者补装 SDK。未使用 JSX 的原生项目仍可加载 |
| D2 创作 | 在干净 Kit 里只给 Agent 三项改动要求，记录文件差异 | 新增同义键只改映射，调速只改规则，新增断言只改声明和测试。无需修改引擎源码、归档或驱动 |

I1 的 x 来自示例中每步移动 5 像素。第 2 节的独立实验每步移动 1 像素。两组测试分别比较自己的基线。对比不同构建时使用相同输入和业务断言，记录构建身份，不比较墙钟、对象引用或不同运行的帧 ID。

### 10.2 执行方式与证据

在仓库根目录使用项目锁定的工具链。先构建依赖，避免旧的 project-tools 产物污染原生打包版本。以下为实施后的回归命令，具体引擎资产准备见 [Playground](../../apps/playground/README.md) 和 [Agent Kit](../../scripts/agent-kit/README.md)。

```sh
pnpm build
pnpm test:engine
pnpm test:react
pnpm test:agent-kit
node --test apps/playground/scripts/project-react-template.test.mjs \
  apps/playground/scripts/full-engine-release.test.mjs \
  apps/playground/scripts/playtest-approval.test.mjs
```

用本轮新构建的 Full/debug 站点绝对路径设置 `FULL`，然后在同一环境执行下列浏览器回归。新 API 专项用例须并入对应测试套件，不能只验证现有模板。

```sh
set -eu
: "${FULL:?请设置匹配的 Full/debug 站点绝对路径}"
for suite in react native store platform panel-control; do
  pnpm --filter @godot-js/playground run "test:browser:playtest-$suite" --site "$FULL"
done
```

交付记录包含引擎与 SDK 身份、浏览器版本、测试工程、输入脚本、失败时的首个差异步、原始与分支归档、关键步骤的显示确认。对照同一设备和配置下的 vendor 大小、首个可操作画面耗时、连续移动时的 React 提交次数及关闭后残留节点。对明显退化做归因，按项目既有预算判断，不从减少源文件数量推断速度提升。

### 10.3 本次评审已验证的范围

- 用第 4 节声明作为临时类型模块，加载基线 React、engine 与 engine-components 的真实类型。TypeScript 严格模式、不开启 skipLibCheck 时，第 3 节 TSX 和转发入口通过。T1 的四项负例均触发预期的类型错误。新模块尚未实现，未用它启动游戏。
- 重跑第 2 节的 Node 双键实验，两种松键顺序均能复现。上述三个 Node 测试文件共 21 项通过，覆盖当前模板编译、发行描述和批准逻辑。
- 以上结果不计作新 API 实施验收。真实驱动、浏览器输入、可恢复物理和离线发行仍需按本节逐项验证。
