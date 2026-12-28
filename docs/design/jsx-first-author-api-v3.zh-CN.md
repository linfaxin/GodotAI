# GodotAI JSX-first 作者 API V3 实施方案与验收记录

> 此文记录 V3 的设计背景。当前实现与验收见 [V5](jsx-first-author-api-v5.zh-CN.md)。

**首批已实现。** Playground「试玩归档」提供独立的「JSX 移动与计分」模板。作者从 [模板说明](../../apps/playground/playtest-template-jsx/README.md) 和 [App.tsx](../../apps/playground/playtest-template-jsx/App.tsx) 开始。默认工程、SDK 公开接口和其他玩法保持原样。

评审基线为 [GodotAI 822624b6](https://github.com/linfaxin/GodotAI/tree/822624b636f7febea9fa2ee971c232489c8959ad) 与 [1game c48133a8](https://github.com/1GameEngine/1game-engine/tree/c48133a83699891e2fe143f236e36e5a5c780257)。第 5 节保留 V2 原型的评审记录，第 6 节记录 [Godot 4.8](../godot-4.8.zh-CN.md) 的实施与验收结果。

## 1. 为什么值得做，改到哪里

现在给 [Counter](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-starter/Counter.ts) 加一个动作，作者要同时理解契约、原生按键和录制映射。React 入口还要协调 Store、挂载和试玩通道。值得重构的是作者写玩法的这段流程。[1game 的示例](https://github.com/1GameEngine/1game-engine/blob/c48133a8/packages-public/skill/skills/1game-create/assets/new-game-template.tsx)把状态、规则和 JSX 放在一起，[多来源输入测试](https://github.com/1GameEngine/1game-engine/blob/c48133a8/packages-public/cli-1gameplay/test/p0-scene-reactive-update.integration.test.ts)也覆盖了同一动作的不同松开顺序。GodotAI 可以沿用这两个做法，保留 React 订阅、Godot 物理步和现有归档。

**作者路径**　在 Playground「试玩归档」打开新模板，默认编辑 `/src/App.tsx`。运行后可见方块和分数，方向键或 A/D 移动，空格加分。只改这个文件就能调速、为加分绑定 J、改目标或拆出 JSX 组件。用同一个工程开始录制，导出后重新打开，从起点重演并核对结果。

**实现边界**　模板内的 `./game` 只导出 `createGameStore`、`renderGame` 两个函数。`defineGame` 不对作者开放。新增一份静态脚本驱动和场景，复用已有 Store、控制器、React 绑定及构建流程。共享控制器只增加一处供驱动使用的只读查询。无需新 SDK 入口、代码生成、全局注册表、第二套时钟、输入协议或兼容分支。

## 2. 交付给作者的完整 App.tsx

以下示例依赖模板附带的 `game.ts`、驱动和试玩文件。使用原生 `ColorRect` 画角色，避免字体缺字。`Label` 用于分数，位置使用原生 `Vector2`。

```tsx
import * as React from 'react'
import { createGameStore, renderGame } from './game'
import { EngineNode } from '@godot-js/react/engine'
import { ColorRect, Label, Vector2 } from 'godot'

const { useStore, bindStore } = createGameStore({ x: 100, score: 0 })

function Player() {
  const x = useStore(s => s.x)
  return <EngineNode ctor={ColorRect} native={{ size: new Vector2(24, 24), position: new Vector2(x, 160) }} />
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

| 只改 App.tsx 的任务 | 验收结果 |
| --- | --- |
| 把速度 300 改成 360 | 60 Hz 下按右 12 步，x 从 100 到 172，松开后再走 12 步仍为 172。原版终点为 160 |
| 把 `add` 改为 `['Space', 'KeyJ']` | 依次按空格、按 J、松空格、松 J、再按 J，分数依次为 1、1、1、1、2 |
| 把 `scored` 改为 `s.score >= 2` | 初始和第一分均未达标，第二分达标，重演时结果相同 |

## 3. 作者接口的最小约定

- `createGameStore(initial)` 返回 `{ useStore, bindStore }`。模块中只保留初值和 React Context。每次 `start(ctx)` 用独立的 [ControlledPlaytestStore](../../packages/engine/src/playtest/game.ts#L644) 校验并复制初值。Context 提供稳定的 reader，`useStore(select)` 复用 [useGameStore](../../scripts/jsb.react/src/engine.ts#L459) 订阅已发布切片。绑定缺失或错配时明确报错。渲染期间不能提交玩法变更。
- 初值沿用 [PlaytestObject](../../packages/engine/src/playtest/playtest-data.ts) 的普通数据约束。涉及布尔、联合类型和空数组时显式标注，例如 `type State = { done: boolean, items: number[] }` 配合 `createGameStore<State>({ done: false, items: [] })`。这样避免把可写字段推断成 `false` 或 `never[]`。
- `renderGame(Game, options)` 返回项目已有的 [start 函数](../../packages/project-tools/src/runtime-entry.ts#L90)。`bindStore` 决定状态类型，`actions` 的键决定动作联合类型。回调只能消费这些类型，不能反向扩宽。直接使用模板内实现推导类型。
- 必填 `bindStore`、`stateVersion`、`actions`、`assertions`。至少有一个 `onInput` 或 `tick`。动作与断言目录沿用[已有契约校验](../../packages/engine/src/playtest/game.ts#L431)，各 1 至 32 项。内部固定契约 v1、60 Hz、分步提交和 `inputFrames`。断言种类为 `target`、`checkpoint` 或 `invariant`，从同一份配置产生目录和结果。每次观测含初值都要求返回布尔值，`false` 是正常结果。
- `onInput` 仅在有边沿时调用一次。`input.edges` 保留整批按放的先后顺序，`input.held(name)` 反映本批最终持有状态。物理步先处理输入再执行 `tick`，后者额外获得模拟步 `step` 和秒数 `delta`。纯输入帧只处理输入，下一步不重复发送边沿。React 重渲染不推进时间。
- 两个回调均可用 `read()` 读当步暂存状态，用 `commitChange(reason, recipe)` 提交。每次回调结束即撤销这两个函数的访问权。分别用 [requireSynchronous](../../packages/engine/src/playtest/store.ts) 检查两个回调的返回值，TypeScript 的 `void` 仍会接受异步函数。草稿撤销和 recipe 的同步检查复用 Store。异常走现有失败路径，失败步不得发布为已结算。

## 4. 三处容易出错的实现

### 4.1 首屏与关闭只走一条路径

1. 分配原生节点前完成配置和键表校验。在 `start` 中创建本局 root、控制器及单个 `Driver`，使用 [现有入口](https://github.com/linfaxin/GodotAI/blob/e993017a/apps/playground/playtest-starter/start-react.ts) 的 mount、entry、host 和 `root.bindPlaytest`。驱动入树前注入控制器及键表。一个场景树只能有一个试玩驱动。
2. 在同一个 Screen 组件里先调用 [usePlaytestPresentation(binding)](../../scripts/jsb.react/src/engine.ts#L474)，紧接着在 `useLayoutEffect` 中调用 `playtest.ready({ pause: false })`。首次提交同步建立基线，`start` 在 `binding.ready` 完成后返回清理函数。驱动的结算回调只转发 `postStep`，无需再补一次 ready。[原生验证器](../../scripts/playtest-native-driver.ts#L74) 能在通道就绪后立即结算并读取 `controlled=true, step=0`。单看 ready 仍不能证明画面可见。
3. 首次渲染出现未捕获错误或运行时错误时，保留原始错误并调用 `root.requestShutdown()`，让启动等待明确结束。取消、异常、重复关闭共用一个清理 Promise。驱动先离树，再调用一次 `queue_free()`。即使移除失败也要执行 [root.close()](../../scripts/jsb.react/src/engine.ts#L1246) 并检查 `complete`。绑定随 root 释放，清理错误不能覆盖最初的失败原因。

### 4.2 键盘以控制器的输入状态为准

一张支持表覆盖 `ArrowLeft`、`ArrowRight`、`KeyA`、`KeyD`、`KeyJ`、`Space`，统一 Godot `physical_keycode` 的数值表示。以作者的 `actions` 同时派生契约动作名、Worker 的 `inputMap.keys` 和原生驱动映射。拒绝未知码、空键组与重复绑定，错误指向具体动作和键。保留每局一个物理按键集合，忽略 echo 和重复事件，第一个来源按下才发 down，最后一个来源松开才发 up。

| 场景 | 处理方式 |
| --- | --- |
| 普通预览、暂停中及脚本接管后 | 在 [PlaytestController](../../packages/engine/src/playtest/game.ts#L1584) 加一个内部 `nativeKeyState(action)` 查询。新按下前复用 `admitsInput()`、当前采样归属和 `physicalHeld`。不可接收或采样器仍独占时忽略，动作仍由物理键持有时保留同义键，已无物理持有时只清掉该动作的旧键再处理新键。已配对的松键仍走释放路径。单查 `tree.paused` 会漏掉暂停请求尚未结算和暂停中单步 |
| 录制、失焦及回放 | 复用 [Worker 采样](../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L98)和[输入生命周期](../../packages/engine/src/playtest/input-lifecycle.ts#L205)。被接管的键不再由原生重复投递。失焦清理本地集合并沿用 `releaseInput('native-focus')`。脚本和重演直接用逻辑边沿，不从采样证据再生成一次 |
| 录制结束 | 仅在本键盘模板中处理。普通 `end-recording` 成功返回 Live，或 [capture-ended 终止采样](../../packages/engine/src/browser/dedicated/worker-host.ts#L621)后，清理驱动按键并用已有 `releaseInput()` 释放物理持有。判断采样归属要排除已退回 Live 或流已失效的情形，不能仅凭采样对象还存在就一直忽略新按键。拒绝停录、`captureSeek` 历史定位和停驻重演沿用原语义，失败后不得擅自恢复运行 |

### 4.3 回放只承诺从初值重演

保留已有录制、归档和回放核验。逐帧比较输入、Store、断言与模拟步。`checkpoint` 断言只表示检查条件，不启用状态恢复。新模板没有恢复器和展示器，`view-frame` 应返回 `view-unavailable`，不加入 [trial 批准清单](../../apps/playground/src/playtest-approval.ts)。Counter 的浏览与恢复、指针存档和物理项目继续使用各自的实现。

## 5. 三个子会话的评审与复核

| 独立评审 | 在 V2 临时原型中复现 | V3 的处理与复测 |
| --- | --- | --- |
| 作者体验与类型 | 只在 App 中加入 J，原生映射没有它，五次操作都停在 1 分。初值断言返回 0 仍能开始录制。异步回调能通过类型检查 | 共用支持表后得到 1、1、1、1、2。改速后的终点为 172。将同步返回、断言布尔值及过期回调纳入运行时检查 |
| 输入与重演 | 按右至 105，手动停录后松开，位置仍增至 110、115。只检查场景树暂停状态的方案通过 5/8，增加输入准入判断后通过 7/8，仍会被脚本接管前的旧键阻塞 | 查询控制器实际持有状态后 8/8 通过。脚本释放右键再按 D，松开旧右键时仍能继续移动。无需新增暂停状态机 |
| 运行时与清理 | 首屏抛错或提前关闭可能让启动一直等待。曾出现 root 已关闭但仍有驱动，以及同一节点重复释放。延后建基线时首次同步结算可能读不到初值 | 首次提交直接建基线，统一清理。相同 host 和挂载点连续 9 次启动，6 次正常关闭、3 次提前取消，每次释放驱动一次、残留子节点为 0。重复挂载被拒绝 |

**合并原型交叉验证**

- 用 [React 工程测试](../../apps/playground/scripts/project-react-template.test.mjs) 的声明和 vendor，在 Node 中分别调用 `compileProject` 和 `compileEngineProject`。同一 `engine-2d-v1` 目标的构建键、产物 ID 和 PCK 字节一致。拼错 `rigth`、改只读状态、写不存在的字段和导入 `defineGame` 均被拒绝。显式布尔与数组类型通过。
- 只修改示例的速度、按键和目标，12 步和 24 步的位置均为 172，得分序列为 1、1、1、1、2，只有最后一次达标。过期的 `commitChange` 与草稿均拒绝写入。分别将 `onInput`、`tick` 和 recipe 改为异步，均得到 `controlled-step-invalid`，未产生成功帧。
- 真实 React、控制器和 Worker 采样器配合模拟原生节点，复跑手动停录、Live 暂停前后两种交接、录制暂停、失焦、暂停请求待结算、暂停中单步、脚本接管共 8 组。再把录制上限压到 1 步，复现[自动结束](../../packages/engine/src/playtest/game.ts#L2728)后旧键持续移动。补上自动结束处理，9 组均通过。第 9 组按右一步、自动停录、松右、按 D、松 D，每步 x 依次为 105、105、105、110、110。另复跑了上述 9 次启动与清理。
- Chromium 154 加 GodotJS 4.6.1 独立 WebGL 预览中，原来的菱形字符显示为缺字框。改用 `ColorRect` 后可见方块。浏览器键盘事件使分数从 0 到 1，按右、按 D、松右后继续移动，松 D 后连续两次截图位置相同。此处未经过工作台 Worker 录制。
- GodotJS 4.6.1 原生无头运行通过 [现有录制驱动](../../scripts/playtest-native-run.mjs) 得到下表。新进程从初值重演到第 25 帧。只把第 8 帧的预期 x 增加 1，首次差异准确落在第 8 帧并返回 `diverged`。这里核对的是录制帧序列，未验证归档文件导入导出。
- 仓库现有的输入生命周期、捕获步进、脚本交接、React 入口、工程模板、发行描述与试玩批准共 7 个测试文件，67 项通过。这组结果只覆盖原有代码。

| 复现操作 | 归档步 | 模拟步 | x | score |
| --- | ---: | ---: | ---: | ---: |
| 初始 | 0 | 0 | 100 | 0 |
| 一个纯输入帧中两次按放 add | 1 | 0 | 100 | 2 |
| 持有 right 12 个物理步 | 13 | 12 | 160 | 2 |
| 松开 right 后再走 12 步 | 25 | 24 | 160 | 2 |

## 6. 实施与验收结果

| 工作 | 实现与验证 |
| --- | --- |
| A　作者接口与 React | [game.ts](https://github.com/linfaxin/GodotAI/blob/e993017a5ddeb51e82b9f75a1ee505146247c30f/apps/playground/playtest-template-jsx/game.ts) 实现模板内的两个函数。[工程测试](../../apps/playground/scripts/project-react-template.test.mjs) 检查交付文件和入口。独立子测试检查作者类型、错误示例和两条编译路径的一致性，缺少生成的原生声明时明确标记跳过。 |
| B　驱动与输入 | [Driver.ts](../../apps/playground/playtest-template-jsx/Driver.ts) 复用现有控制器。[模板测试](../../apps/playground/scripts/playtest-jsx.test.mjs) 覆盖改速、加键、改目标、双键松开顺序、暂停与停录交接、失焦、异常和重开。 |
| C　工作台与录制 | [构建脚本](../../apps/playground/scripts/build-frontend.mjs) 生成独立工程。模板的 [project.godot](../../apps/playground/playtest-template-jsx/project.godot) 使用 960×640 逻辑画布和 `canvas_items` 缩放。[浏览器测试](../../apps/playground/scripts/browser-playtest-jsx-test.mjs) 通过真实按键移动和计分，检查方块在 x=900 时仍可见，并验证导出、重新打开及从起点重演。 |

GodotJS 4.8 原生与 Web 归档均按第 5 节的输入重演到第 25 帧，终点为 x=160、分数 2。只把第 8 帧的预期 x 增加 1，两端均在第 8 帧首次报告 `diverged`。Chromium Full/debug Direct 工作台另行验证了真实键盘录制与归档重演。

**后续范围**　待第二个真实项目需要复用同一接口时再评估 SDK。切换默认工程前需确认浏览与恢复能力。手柄、触控、GUI、物理项目迁移和 Agent Kit 仍在本次范围之外。
