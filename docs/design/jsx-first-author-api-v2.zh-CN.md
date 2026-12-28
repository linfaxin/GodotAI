# GodotAI JSX-first 作者 API V2 方案与开工评审

> **历史方案 V2，已归档。** 实施范围见 [V3](jsx-first-author-api-v3.zh-CN.md)，当前用法见 [JSX 模板说明](../../apps/playground/playtest-template-jsx/README.md)。

本文汇总作者接口、输入与重演、运行时与分发三个独立评审及一次交叉验证，替代第一版的实施范围。基线为 [GodotAI 822624b6](https://github.com/linfaxin/GodotAI/tree/822624b636f7febea9fa2ee971c232489c8959ad) 和 [1game c48133a8](https://github.com/1GameEngine/1game-engine/tree/c48133a83699891e2fe143f236e36e5a5c780257)。本版验证使用仓库外临时原型，实测范围见第 6 节。

## 1. 首批做什么

作者在 Playground 的「试玩归档」打开「JSX 移动与计分」模板。默认选中 `src/App.tsx`。左右移动、空格加分、显示 HUD、定义通关目标都在这个文件中完成。把速度从 300 改为 360，或为加分增加 J 键，无须跟进修改驱动、输入协议或回放工具。需要拆文件时可以抽出组件和纯函数，启动方式不变。

| 第一版的设想 | V2 取舍 | 理由 |
| --- | --- | --- |
| 把两个函数立即发布到 SDK | 先从模板内 `./game` 导入，保留 `createGameStore`、`renderGame`。不开放 `defineGame` | 同一工程用本地模块已能打包。拟议 SDK 子路径当前报 TS2307。先验证是否值得长期维护 |
| 编译器生成通用驱动 | 随模板放一份静态 `driver.tscn` 和一个 `Driver.ts` | 现有脚本节点能参与真实物理结算，无须增加构建阶段和生成文件协议 |
| 重做状态订阅和游戏循环 | 一个稳定的 React Context 传 reader。现有控制器调两个同步回调 | React 已提供选择器，控制器已区分物理步和纯输入帧 |
| 同时统一键盘、手柄、触摸和 GUI | 新模板只提供键盘和已有的逻辑操作脚本。其他模板的能力照旧 | 键盘有可用的独占采样路径。手柄双投、GUI 命中与录制需要分别证明 |
| 默认替换 Counter，推广到所有物理模板 | 保留原入口。新模板首先验证从起点重演 | 直接替换会失去现有检查点和只读浏览能力。移动平台还要恢复接触缓存 |
| 发行版统一承载全部运行时 | 沿用模板生成时现有的 `playtestFiles`，不新增第二份源码清单 | 代价是导出工程依然包含底层文件。本轮减少作者必须编辑的文件，暂不承诺缩小分发体积 |

借鉴 [1game 模板](https://github.com/1GameEngine/1game-engine/blob/c48133a8/packages-public/skill/skills/1game-create/assets/new-game-template.tsx)的单文件玩法和 [多来源松键测试](https://github.com/1GameEngine/1game-engine/blob/c48133a8/packages-public/cli-1gameplay/test/p0-scene-reactive-update.integration.test.ts)。在 GodotAI 中，React 订阅已发布状态，Godot 驱动控制逻辑时间。组件挂载、卸载、重渲染都不注册新的玩法循环。

## 2. 作者只需要看的示例

以下 TSX 使用已验证的本地原型接口。模板附带 `game.ts` 和驱动文件，单独把示例粘到当前空工程还不能运行。角色和分数均使用现有 Godot 原生 Label，不需要贴图。

```tsx
import * as React from 'react'
import { createGameStore, renderGame } from './game'
import { EngineNode } from '@godot-js/react/engine'
import { Label, Vector2 } from 'godot'

const { useStore, bindStore } = createGameStore({ x: 100, score: 0 })

function Player() {
  const x = useStore(s => s.x)
  return <EngineNode ctor={Label} native={{ text: '◆', position: new Vector2(x, 160) }} />
}

function Score() {
  const score = useStore(s => s.score)
  return <EngineNode ctor={Label} native={{ text: `Score ${score}`, position: new Vector2(24, 24) }} />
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
    add: ['Space'],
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

**作者可以直接检查的结果。** 按住右方向键 12 个物理步，x 从 100 到 160。松开再走 12 步，x 保持 160。速度改为 360 后，终点应为 172。把 `add` 改为 `['Space', 'KeyJ']`，按住空格再按 J 只加一次，全部松开后再按 J 才加第二次。

**为什么换掉旧示例。** 原来的 `<Label position={{ x, y }} />` 在 [组件声明](../../scripts/jsb.react/src/components.ts#L10)中能通过类型检查，[默认 core-ui-v1](../../scripts/jsb.react/src/schema/validation.ts#L29) 的[运行时属性表](../../scripts/jsb.react/src/schema/core.ts)却会拒绝它，报 `E_PROPERTY_UNSUPPORTED`。评审在渲染夹具和原生运行中均复现了这个问题。直接使用 [EngineNode](../../scripts/jsb.react/src/engine.ts#L426) 与 `Vector2` 已跑通。组件声明和运行时属性表的差异单独修复，不作为本次开工前置条件。

## 3. 两个函数的最小约定

### 3.1 状态与视图

`createGameStore(initial)` 返回 `{ useStore, bindStore }`。前者是只读选择器 hook，后者将该初值与当前视图配对。模块加载时不创建活动游戏。每次调用 `start(ctx)` 都从初值建立独立的 [ControlledPlaytestStore](../../packages/engine/src/playtest/game.ts#L644)。先复制并校验初值，不在模块变量中保存当前局、按键或可写 Store。

- `useStore(s => s.x)` 通过稳定的 reader 复用 [useGameStore](../../scripts/jsb.react/src/engine.ts#L459)。Context 不传每帧变化的整个快照。优先选择标量或已有切片。绑定缺失时报错，不能自动读另一局。
- 初值沿用 [PlaytestObject](../../packages/engine/src/playtest/playtest-data.ts) 的普通数据约束。直接复用现有 `StoreSnapshot` 和 `StoreRecipe` 类型。带布尔状态、联合类型或空数组时，推荐显式写 `type State = { done: boolean, items: number[] }` 和 `createGameStore<State>({ done: false, items: [] })`。原签名会把部分初值推成 `false` 或 `never[]`，普通 interface 也可能缺少索引签名。首批用明确的类型示例和测试处理，不引入递归类型转换。
- 渲染只决定可见场景。影响分数、碰撞或后续操作的状态必须能从 Store 和受控输入重建。已有 `useFrame` 可做纯展示动画，不用于提交玩法状态。

### 3.2 启动与规则

`renderGame(Game, options)` 返回现有[脚本启动函数](../../packages/project-tools/src/runtime-entry.ts#L90)。`src/start.ts` 只写 `export { start } from './App'`。沿用项目启动器的挂载点、entry、host 和清理约定。

| 字段或回调 | 必须满足的行为 |
| --- | --- |
| `bindStore`、`stateVersion` | 绑定一个根状态，状态版本由作者声明。内部复用固定 60 Hz、契约 v1、staged、inputFrames。不开启检查点和 trial |
| `actions` | 动作名从对象键推导。一次生成契约动作目录、Worker 键表和原生映射。控制键至少覆盖 ArrowLeft、ArrowRight、KeyA、KeyD、KeyJ、Space。未知码、重复绑定、空目录在启动时指出具体字段 |
| `onInput` | 仅在有逻辑边沿时运行一次，按序接收 `input.edges` 和本批最终的 `input.held(name)`。按放次数取自边沿，持续移动取自 held |
| `tick` | 每个实际模拟步一次，额外拿到 `step` 和以秒计的 `delta`。同一步先处理输入再更新玩法。独立输入帧不调 tick，下一步不补发旧边沿 |
| `read()`、`commitChange(reason, recipe)` | 仅在当前同步玩法回调有效。前者读本步已暂存状态，后者复用现有命名提交。失效后调用必须失败。组件只能看到结算后发布的值 |
| `assertions` | 从同一份定义生成目录和结果。kind 为 target、checkpoint 或 invariant，test 只读状态并返回布尔值。断言种类 checkpoint 不授予检查点恢复能力 |

至少提供一个玩法回调。状态类型从 `bindStore` 推导，动作名从 `actions` 字面量推导，回调消费这些类型，不可反向扩宽。动作表拆文件时保留字面量。只需一份实际 TS 实现作为项目类型来源，不维护平行的手写 SDK 声明。

`onInput` 和 `tick` 必须逐个校验同步返回，复用 [requireSynchronous](../../packages/engine/src/playtest/store.ts)。只检查最后一个回调会漏掉前一个返回的 Promise。断言在初值和每次观测都检查布尔类型，返回 false 属于合法玩法结果。异常交回控制器，不能把失败步报告为已结算。

## 4. 运行时只接三处

### 4.1 入口与首帧

复用 [Counter 的挂载方式](https://github.com/linfaxin/GodotAI/blob/e993017a/apps/playground/playtest-starter/start-react.ts)。在 `start` 中创建本局 Store、控制器和一个脚本节点，先给驱动设置回调再挂到树上。使用现有 `root.bindPlaytest` 与 `usePlaytestPresentation`。不要增加第二个 root、全局注册表或新的就绪协议。

| 此时已发生 | 实测能确认的事 | 实施要求 |
| --- | --- | --- |
| React 首次提交 | 通道可为 ready，此时 describe 仍可能返回 baseline-unavailable | 允许宿主转发结算。不能把 ready 当有效画面 |
| 控制器 `ready({ pause: false })` | 可读取初始 Store，controlled 仍可能为 false | 纯 Store 模板在首次提交后立即准备第 0 步，不先推进玩法 |
| 首次有效 `postStep` | describe 返回 controlled=true、step=0 | 只有此时才能开始受控操作。驱动数、物理时钟或时间倍率不合格时沿用原错误 |

这是现有信号的观察顺序，无须再做状态机。[原生验证器](../../scripts/playtest-native-driver.ts#L74)先等通道 ready，再同步调用 settled，随即 describe。不能让通道等待第一次物理结算。若首次结算到达时基线尚未准备，驱动须在该次回调内同步补齐一次 ready 再 postStep，防止异步竞态。先后两条路径只建立一次基线。

启动期捕获实际渲染失败，让等待中的启动明确失败并清理。沿用 [root 的关闭机制](../../scripts/jsb.react/src/engine.ts#L1244)，解除绑定，移除本局驱动，检查关闭结果。启动中取消和正常退出共用一次清理。首版示例同步返回可见节点，不把 Suspense 空回退当作首帧。验收还要读取角色与分数节点并核对实际画面。

### 4.2 键盘与步进

- 普通 Godot 输入只增加一份每局私有的按键集合。按 `physical_keycode` 识别控件，按当前绑定声明处理。第一个来源按下才送 down，最后一个来源松开才送 up。过滤 echo、重复按下和无匹配释放。注意生成声明中的键码可能为 int64，查枚举表时要统一表示。
- 录制中沿用 [Worker 独占转发](../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L98)和[输入生命周期](../../packages/engine/src/playtest/input-lifecycle.ts#L205)。采样器已接管的键不再经原生路径投递。失焦、停止和切换来源时清理过期的本地按键集合，交接时保留控制器确认的持有状态。不从按帧布尔值推回同帧多次按放。
- `applyInput` 只调用输入处理。`advance` 先调用输入处理，再调用 tick。存档专用帧沿用原路径。开局、暂停、等待首次输入、限速、计时和事务结算继续由 [PlaytestController](../../packages/engine/src/playtest/game.ts#L2699)管理，不加定时器或自己的轮询。
- 脚本和重演直接使用逻辑动作。原始采样用于核验，不能再次合成动作。真实按键归并需要另外测试，单纯投递逻辑动作证明不了键盘映射正确。

### 4.3 录制与重演

首批只承诺从初始状态按原输入重演，复用现有分支和核验流程。验证时比较每一帧的 Store、逻辑输入、断言与模拟步。恢复后重新操作需要已有可执行前缀。对没有检查点与展示器的新模板，[view-frame](../../packages/engine/src/playtest/game.ts#L2110) 应返回 view-unavailable。不得宣称可任意只读拖帧、检查点直接接管或第 0 步 CLI 截图。

现有 Counter 的检查点、SavePointer 的指针与存档、Store Jump 的落体和移动平台的接触速度保持原有实现。观察到模板存在重复代码不足以证明适合共用同一种恢复机制。

## 5. 可以全部开工的工作与顺序

首批分三项。以第 2 节为共同用例，A、B、C 今天都可开始。联调顺序为 A 和 B 的临时工程先通过 C 中的类型与行为检查，再接入 Playground 进行实机验收。无需等待 SDK 发布或先改其他模板。

| 工作 | 实施位置与边界 | 何时完成 |
| --- | --- | --- |
| A　模板与 React | 在 `apps/playground/playtest-template-jsx/` 增加 `App.tsx`、`game.ts`、`start.ts`。game.ts 负责两函数、配置转换、控制器和绑定生命周期。参考 [start-react](https://github.com/linfaxin/GodotAI/blob/e993017a/apps/playground/playtest-starter/start-react.ts) 与 [start-level](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-starter/start-level.ts) | 示例能编译，状态互相隔离，首屏真实可见。启动异常可以退出和重试，关闭后没有持续推进 |
| B　驱动与按键 | 同目录增加 `driver.tscn`、`Driver.ts`，参考 [counter.tscn](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-starter/counter.tscn) 与 [Counter](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-starter/Counter.ts)。先用假控制器单测，再接 A。只负责 Godot 事件、按键集合、驱动分组、预算和结算转发 | 双键、失焦、重复按放、停止和重新启动都不残留输入。一个场景树内正好一个试玩驱动 |
| C　接入与测试 | 复用 [build-frontend](../../apps/playground/scripts/build-frontend.mjs#L30) 的文件装配生成 `playtest/jsx-template.json`，沿用当前 React 工程依赖。通过 [已有按钮区](../../apps/playground/web/index.html#L191)和 [openTemplate](../../apps/playground/src/workbench/playtest-panel.ts#L1436) 打开。先写断言、录制脚本和故障用例，再接真实模板，更新 [Playground 手册](../../apps/playground/README.md) | 作者可独立完成打开、修改、检查、录制、导出、重开与重演。交付样例和测试使用同一份 App.tsx |

按模板构建约定将脚本放到工程的 `/src`，将场景放到 `/driver.tscn`。在加入场景树前给驱动注入控制器和键表，避免 `_ready` 看到半初始化状态。沿用现有的 `_godotai_playtest_budget` 与 `_godotai_playtest_settled`，保留单一驱动检查。项目加载失败时不影响原来模板，无需持久化开关或兼容分支。

**不在本批开工的内容和重新评估条件**

| 事项 | 重新评估条件 |
| --- | --- |
| 替换「新建 React 项目」 | 通过第 7 节实机检查，补齐或明确保留 Counter 现有恢复和浏览路径，验证现有工作台测试不退化 |
| 发布 SDK 子路径、把公共源码移出项目 | 第二个实际项目确认要共享接口，或项目复制产生可量化的交付成本。届时核对运行模块、声明、构建身份和离线重开 |
| 手柄、虚拟按钮和通用 GUI 事件 | 先证明只有一方投递同一操作，覆盖设备断开、失焦、触点取消和恢复。现有手柄路径不动 |
| 迁移物理项目、Agent Kit 或增加自动检查点 | 项目逐个提供迁移收益和恢复对照。移动平台至少应核对掉头、接触缓存和跳离速度。不能只按状态能否 JSON 序列化来决定 |

## 6. 三组独立评审和交叉验证

| 评审 | 复核结果 | 对方案的影响 |
| --- | --- | --- |
| 作者 API 与 React | 真实 React 渲染器配模拟原生节点运行两个 root。只更新第一局 x 后两局分别为 105、100，Player 总渲染次数从 2 到 3，Score 保持 2。空 Suspense 回退可在 0 个节点时报告 ready | 沿用选择器，首帧另查节点和可见画面。修正 Label 写法，不扩展组件属性系统 |
| 输入与重演 | 控制器收到一帧内两次按放，得分 2、模拟步 0。下一物理步不重复计分。从起点重演到归档步 2 后手动接管，右移至 105。手柄采样后模拟再投递一次原生 down，得分由 1 变 2 | 保留有序边沿。手柄结果是模拟双投风险，不能据此声称现有游戏有此故障。见 [Worker 手柄同步](../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L315) |
| 运行时与分发 | 真实绑定分别返回基线未就绪、已就绪但未受控、已受控三种结果。静态驱动的 Counter 原生录制按、持、放、再按得到 1、1、1、2。修正后的移动模板在第 13 帧插入独立计分，模拟步仍为 12 | 保留现有通道和结算顺序。静态脚本即可验证，不改项目编译器 |

**主会话独立复核。** 临时实现两个函数与脚本驱动，使用第 2 节的 TSX，得到以下结果。

1. 通过[现有项目测试](../../apps/playground/scripts/project-react-template.test.mjs)使用的真实生成声明、engine-2d-v1 编译环境和当前 vendor，在 Node 进程分别调用 `compileProject` 与 Playground 的 `compileEngineProject`。同一目标下构建键、产物 ID、PCK 字节一致，PCK 为 2,239,692 字节。拼错 `rigth`、改只读字段、写不存在的字段及导入未开放的函数都被拒绝。显式状态类型的布尔赋值与数组写入通过。
2. React 加模拟原生节点，逐次调用临时驱动的按键入口。按右、按 D、松右、松 D 得到 x 为 105、110、115、115。两次空格按放后 HUD 显示 Score 2。关闭结果为 complete，容器剩余子节点 0。这里没有真实键盘或浏览器窗口。
3. 单独按本机 **GodotJS 4.6.1 自编译版** 打包，通过[原生驱动](../../scripts/playtest-native-run.mjs)无头录制 25 帧。在新进程从初值重演同一帧序列，准确停到第 25 帧。另取副本，仅将第 8 帧的预期 x 加 1，重演在第 8 帧返回 diverged。这次核对的是原生脚本、逻辑输入和帧记录，未走工作台完整归档导入导出。
4. 现有引擎输入生命周期、捕获步进、脚本交接、React 入口、工程模板、发行描述和试玩批准共 7 个测试文件，67 项通过。这是基线回归，新增模板尚无已合入的测试。

| 主会话原生实验 | 归档步 | 模拟步 | x | score |
| --- | ---: | ---: | ---: | ---: |
| 初始 | 0 | 0 | 100 | 0 |
| 纯输入帧，两次按放 add | 1 | 0 | 100 | 2 |
| 按住 right 12 步 | 13 | 12 | 160 | 2 |
| 松开 right 后再推进 12 步 | 25 | 24 | 160 | 2 |

主会话先计分再移动，独立评审先移动再计分，两者在相同终点核对。编译一致性和无头原生验证使用不同目标，不能比较两组 PCK 身份。仓库正式目标是 [Godot 4.8-stable](../godot-4.8.zh-CN.md)。本机 4.6.1 实验只用于判断可行性，不能代替目标版本的实机结论。

## 7. 怎样验收并决定是否切换

实施时将以下场景固化为模板测试。复用现有测试工具，保留正例、失败现场和第一次差异位置。无需新增测试框架。

| 用例 | 通过条件 |
| --- | --- |
| 类型与工程 | 第 2 节单文件直接构建，四个类型负例都拒绝。重复键、未知码、非法初值、异步玩法与非布尔断言有可定位错误 |
| 作者修改 | 调速后 12 步 x=172，添加 KeyJ 后与空格共用一次按放语义。两次修改都只编辑 App.tsx |
| 真实按键 | 普通预览与录制中分别测试两种松开顺序、左右抵消、按键重复、失焦、重新聚焦。对齐实际受控步数再比位移和边沿，避免按墙钟猜测步数 |
| 时钟与回放 | 复现第 6 节的 25 帧对照与第 8 帧负例。原生和浏览器各自从起点重演。工作台导出后重新打开核对同一输入、状态、断言和目标步 |
| 启动与关闭 | 第 0 步能看见角色和 0 分，无额外 tick。首个渲染抛错、启动中关闭、连续重开都可恢复。只有一个驱动，旧局回调不能影响新局 |
| 现有能力 | 原生与 React Counter 仍能浏览和恢复。新模板不误报检查点能力。已有项目和新建入口行为保持不变 |

**开工和交付分开判断。** 首批 A、B、C 没有未决的接口选择，可以启动开发和测试准备。正式交付需要用匹配的 4.8 GodotJS 原生构建和 Chromium Full/debug Direct 站点完成上表，记录版本、输入、关键帧及失败诊断。若站点或原生构建暂缺，可以完成其余开发与测试，但不能把实机项标为通过。首批完成后，依据真实作者改动和回归结果逐项决定后续投入，不自动启动第一版的剩余工作。
