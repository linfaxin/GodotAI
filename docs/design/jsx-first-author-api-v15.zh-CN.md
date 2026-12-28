# GodotAI 作者 API V15 · 实施方案与验收

**A、B 已完成。** 本文保留设计阶段的范围取舍和原型证据。第 6 节记录正式实现及复验结果。

| 工作 | 作者能完成的修改 | 生产代码边界 | 实施状态 |
| --- | --- | --- | --- |
| A · 文字与矩形样式 | 在 JSX 里改分数颜色、字号或方块颜色 | React SDK 的 `game.ts`，附四条配置注释 | 已实现 |
| B · 原生跳跃目标线 | 在场景中改一个高度，线、提示和达标判定一起变化 | 原生跳跃模板的 `main.tscn`、`start.ts`、`App.tsx` | 已实现 |

基线为 [GodotAI 11526bc3](https://github.com/linfaxin/GodotAI/tree/11526bc3) 和 [1game-engine 7b01f612](https://github.com/1GameEngine/1game-engine/tree/7b01f612)。V15 是设计轮次。三个独立子会话换领域复核了 V14，再用隔离副本组合验证。第 4 节记录当时的隔离原型。

## 1. 本轮删减与修正

- **删掉独立的拆文件任务。** [移动模板说明](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/playtest-template-jsx/README.md#画面和规则)已告诉作者可将规则提取至 `sim.ts`。上轮证明可行，但把一行边界计算移到第二个文件不会减少本例的修改点。保留已有提示，取消新示例、专用打包用例、模板菜单和构建映射。
- **保留三个样式属性。** [1game 移动示例](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/skills/1game-create/assets/new-game-template.tsx#L140-L155)的计分和角色颜色都可在 JSX 直接调整。三个属性复用同一条原生写入路径。矩形颜色只需复用颜色校验和一个原生字段。宽度、对齐、透明度暂缓。上轮移除宽度后短文本曾残留 56 像素宽度，自然最小宽度只有 10 像素。
- **保留原跳跃入口的组件调用形式。** V14 用匿名组件传递高度，导致浏览器测试无法注入中间帧错误。本轮用闭包传值，已用原测试语句复核，不改测试脚本的注入规则。
- **不扩展系统。** 沿用 `createGameStore`、`renderGame`、现有 Driver、输入与物理时序、存档和录制协议。没有新的 AST 检查器、样式管理器、通用关卡读取函数或物理 API。保留 [V9 的原生装配](https://github.com/linfaxin/GodotAI/blob/11526bc3/docs/design/jsx-first-author-api-v9.zh-CN.md)与 [V12 的指针语义](https://github.com/linfaxin/GodotAI/blob/11526bc3/docs/design/jsx-first-author-api-v12.zh-CN.md)。

## 2. A · 在原组件上增加三个可选属性

### 作者改法

在 [移动计分工程](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/playtest-template-jsx/App.tsx) 中，保留原导入、选择器、计分和移动逻辑。分数样式只替换一个标签。

```tsx
<Text x={24} y={24} text={`Score ${score}`} fontSize={20} color="#ffcc55" />
```

单独给角色改色时用下面的矩形。默认工程保持白色方块，主计分回归仍检查白色方块。

```tsx
<Rect x={x} y={160} width={24} height={24} color="#38bdf8" />
```

### SDK 实现

只改 [game.ts 的 Text 和 Rect](https://github.com/linfaxin/GodotAI/blob/11526bc3/scripts/jsb.react/src/game.ts#L37-L54)，保留现有必填参数，不增加导出。通过当前根的 `useGodot()` 取得构造器。

| 参数 | 接受值 | `EngineNode.native` 的键 |
| --- | --- | --- |
| `Text.color?: string` | `#RRGGBB`，十六进制大小写均可 | `'theme_override_colors/font_color'` |
| `Text.fontSize?: number` | 正整数，限原生 int32 可表示的 1 至 2147483647 | `'theme_override_font_sizes/font_size'` |
| `Rect.color?: string` | 同 Text | `color` |

1. 两个组件共用一个文件内的颜色转换函数。省略或 `undefined` 返回 `undefined`。其余先检查类型与 `/^#[0-9a-fA-F]{6}$/`，再调用 `new Color(value)`。拒绝 null、短写、八位、非法字符和额外空白。错误包含组件名与格式，例如 `Rect.color expects #RRGGBB`。
2. 字号使用 `Number.isInteger` 和范围判断，拒绝 null、非有限值、小数、零与越界值。错误包含 `Text.fontSize` 及合法范围。上限用于防止整数转换溢出，边界用 JS 校验测试，不让引擎栅格化极大字号。
3. 可选属性直接作为原生字段传入。现有[属性发现](https://github.com/linfaxin/GodotAI/blob/11526bc3/scripts/jsb.react/src/engine-native.ts#L54-L64)和[属性协调逻辑](https://github.com/linfaxin/GodotAI/blob/11526bc3/scripts/jsb.react/src/engine.ts#L818-L844)负责应用与移除。删除颜色时字号不变，删除字号时颜色不变。两者都删后重新继承当前主题，矩形恢复初值。避免手写 ref、effect、缓存或重建节点。显示错误走 React 根诊断。
4. 只给 [Step、Tick](https://github.com/linfaxin/GodotAI/blob/11526bc3/scripts/jsb.react/src/game.ts#L89-L110) 的 `random`、`readStorage`、`writeStorage`、`pointerEvents` 各加一句 JSDoc。保留 `activePointers` 现有提示。模板 README 写明随机调用可用 `seed: 1`，存档可用 `storage: {}`，指针要在 `tick` 且 `pointers: true` 时读取。现有运行时拒绝种子 0，合法种子为 1 到 4294967295。提示并不提供编译期配置保证。

### 示例与回归同步

- [模板 README](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/playtest-template-jsx/README.md#修改分数样式) 给出可复制的分数标签。 [styledScore](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/scripts/playtest-acceptance.mjs#L20-L28) 按分数绑定从 TSX 示例和源码中各定位一处计分标签，支持跨行排版和其他文字。浏览器以原工程可见标签数为对照。
- [JSX 测试](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/scripts/playtest-jsx.test.mjs#L219-L231) 在夹具暴露两个主题键和矩形颜色初值，检查原生属性、节点身份及文字变化。覆盖单项删除、全部删除、关闭重启和非法值。颜色蓝通道为 `85/255`，沿用旧断言的 `0.3` 会出错。
- [浏览器计分用例](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/scripts/browser-playtest-jsx-test.mjs#L138-L187) 保持静态橙色和原坐标。不要让样式表达式包含与计分断言相同的 `score > 0`，否则测试对阈值的字符串替换可能改错位置。把动态更新和删属性放进独立检查，无需新测试框架。

## 3. B · 让关卡高度只有一个来源

[原生跳跃](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/playtest-template/App.tsx#L22-L72) 的默认高度是 160，[Store Jump](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/playtest-template-store/start.ts) 为 184。保持各自难度。本次只改原生跳跃。

**场景。** 在 [main.tscn](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/playtest-template/main.tscn#L19-L22) 保留宽度、颜色、父节点和 x 范围。端点局部 y 归零，以下仅列受影响片段。

```ini
[node name="Goal" type="Line2D" parent="."]
position = Vector2(0, 160)
points = PackedVector2Array(24, 0, 616, 0)
```

**入口。** 在 [start.ts](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/playtest-template/start.ts) 从 `godot` 多导入 `Line2D`。在 `mountLevel` 回调内读取一次目标。保留 Player 查找、预热、区域订阅和两项观测。

```ts
const goal = level.get_node_or_null(new NodePath('Goal'))
if (!(goal instanceof Line2D) || !Number.isFinite(goal.position.y)) {
  throw Error('Expected Goal to be a Line2D with a finite position.y')
}
```

最后调用 `createGame(player, goal.position.y, checkpointEntries)({ ...ctx, scene })`。节点缺失时 `get_node_or_null` 可避免额外的原生找不到节点报错。沿用 [mountLevel](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/playtest-template-jsx/mount.ts) 的失败清理，不追加捕获或吞掉错误。

**玩法。** `createGame` 接收 `(player: Player, targetY: number, checkpointEntries: () => number)`。把现有 `Score` 函数移进 `createGame`，从闭包读取高度。组件在每次创建游戏时定义一次，保持 `return renderGame(Score, {` 原样。提示改为 `y={targetY - 29}`，判定改为 `reachedTarget ||= player.position.y < targetY`。等于线高时尚未达标，越线后本局保持。不要改 `allowDoubleJump = false`、奖励、计时与状态结构。

**边界与交接。** 当前只支持静止水平线，玩家与目标同父且坐标系一致。在 [关卡说明](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/playtest-template/README.md) 写明变更高度只改 Goal 的 `position.y`，重启预览并重新录制。在 [投影测试](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/scripts/playtest-template-projection.test.mjs#L21-L32) 中分别验证关卡加载与释放、严格越线与达标保持、提示位置。两种跳跃模板共用提示位置检查。

## 4. 设计阶段的原型复核

三个子会话分别验证 SDK 入参和主题恢复、原生关卡异常与编译、作者交接和浏览器脚本。随后在同一个隔离副本中复核 A、B 的组合。临时项目只用于验证，交付时不需要这些脚本。

### A · 样式与参数

- **参数检查。** 40 个非法输入全部拒绝，均未进入 Color 构造。12 个合法或省略参数的用例通过。另用 Godot 4.8 的五个独立 React 根验证非法参数，五次都报告错误且没有挂载子节点。
- **自定义主题。** 原生对照实验连续渲染七次，节点 ID 不变。移除颜色后恢复主题色 `#224466`，字号保持 20。移除字号后恢复主题字号 18，颜色仍为 `#aa12bb`。因此恢复不能硬编码为白色和 16。
- **Web 像素。** 使用 Godot 4.8 debug Web 模板、实际 React SDK 与 Chromium WebGL 2，依次渲染、更新分数和移除属性。在同一画布比较五组控件，全部移除后的取样区域与默认组逐像素相同。下列读数用于记录本轮结果，跨浏览器测试应在同一环境对照。

| 最终状态 | 字形占用像素行 | 橙色像素 | 矩形中心 RGB |
| --- | ---: | ---: | --- |
| 默认 | 12 | 0 | 255, 255, 255 |
| 颜色与字号 20 | 14 | 251 | 56, 189, 248 |
| 移除全部新增属性 | 12 | 0 | 255, 255, 255 |
| 仅保留文字和矩形颜色 | 12 | 155 | 56, 189, 248 |
| 仅保留字号 20 | 14 | 0 | 255, 255, 255 |

### B · 测试兼容、画面与恢复

**发现并排除了一项确定的测试中断。** [浏览器脚本第 670 至 675 行](https://github.com/linfaxin/GodotAI/blob/11526bc3/apps/playground/scripts/browser-playtest-test.mjs#L670-L675) 依赖 `return renderGame(Score,` 注入检查点错误。将原脚本片段作用于 V14 匿名组件原型，断言直接失败。V15 改用闭包后，同一段未改动的脚本可执行，模拟第 10 至 12 步检查点结果为真、假、真。该实验验证注入语句，不代表整个候选验证已经通过。

| 目标高度 | Schema 4 编译诊断 | 实测提示 y | Web 注入一次跳跃后的 HUD | 单跳首次达标 | 允许二段跳首次达标 |
| --- | ---: | ---: | --- | --- | --- |
| 160 | 0 | 131 | 1 跳、6 分 | 未达标 | 第 16 步 |
| 184 | 0 | 155 | 1 跳、6 分 | 第 12 步 | 第 11 步 |

前四列为本轮实测。用同一份 SDK、Driver、Player 和真实 Web 物理运行两档关卡，向 Driver 注入跳跃按下与松开。截取 640 × 360 画面，目标线与提示区域下移 24 像素后对齐，分数与角色所在区域均相同。后两列沿用上轮两次独立物理实验的对照值，固定 60 Hz，第 1、11 步按下，第 2、12 步松开。真实键盘输入时按归档实际步号比对。

**剩余风险。** 在同一个原生容器中依次测试缺失 Goal、错误节点类型、非有限高度。三次拒绝后子节点均为 0，之后能成功启动合法关卡，关闭后回到 0。独立 JSB 宿主同时记录了 `unhandled promise rejection`，即使调用方已捕获错误。合入 B 前应在正式宿主核对是否重复向作者报错、是否影响下一次预览。若复现，先定位该启动路径，不在本轮修改全局 Promise 行为。

### 组合验证的边界

隔离副本中重新构建 React SDK 并运行 [V12 的 Node 回归集合](https://github.com/linfaxin/GodotAI/blob/11526bc3/docs/design/jsx-first-author-api-v12.zh-CN.md)，**138 通过、0 失败、0 跳过**。该组使用适配新属性读取的样式夹具。上述 Web 实验通过独立 PCK 运行，直接向 Driver 注入动作。尚未跑完整 Playground 的物理按键采样、归档重演与候选采纳流程。正式代码仍应补入本轮独立验证中的关键回归。

## 5. 合入清单与复验命令

| 工作 | 合入前必须通过 | 若失败 |
| --- | --- | --- |
| A | SDK 构建及类型声明、默认外观、非法值、主题单项恢复、实际按键计分、归档重演。修改前后移动序列一致 | 暂缓 A，保留原标签和原文档，B 可继续 |
| B | 默认难度不变、两档高度、压线与越线、坏关卡恢复、双跳候选和中间帧检查点回归。入区、奖励与落地恢复一致 | 暂缓 B，场景和入口一起回退，A 可继续 |

使用 Node 24、仓库指定的 pnpm 和匹配的 [Godot 4.8 构建与声明](https://github.com/linfaxin/GodotAI/blob/11526bc3/docs/godot-4.8.zh-CN.md)。维护者在仓库根目录用 Bash 执行。将新增用例放在现有测试文件中，最终按实际结果统计。

```bash
set -euo pipefail
pnpm run build
node --test --test-concurrency=1 \
  scripts/jsb.react/tests/{engine-modules,game-start}.test.cjs \
  packages/engine/test/{playtest,playtest-input-lifecycle}.test.mjs \
  apps/playground/scripts/{project-react-template,playtest-jsx,playtest-template-projection,playtest-approval,worker-sdk-proof}.test.mjs
```

按[站点构建说明](https://github.com/linfaxin/GodotAI/blob/11526bc3/scripts/agent-kit/README.md)准备与候选 SDK 匹配的 Full/debug Direct 站点。`SITE` 指向站点，`OUT` 为本轮新证据目录。以下为现有入口。两档高度及异常恢复需另行验证，见第 6 节。

```bash
set -euo pipefail
: "${SITE:?需要候选站点目录}"
: "${OUT:?需要独立证据目录}"
node apps/playground/scripts/browser-playtest-jsx-test.mjs --site "$SITE" --out "$OUT/jsx"
node apps/playground/scripts/browser-playtest-test.mjs --site "$SITE" --out "$OUT/jump"
```

交付给下一位 Agent 时保留匹配的工程、工具版本、构建 ID、输入序列、相关帧截图及重演结果。移动模板需能按 README 修改并重演，跳跃模板只改高度后即可复验。两组均不改变 Store 结构，沿用现有 `stateVersion`。构建身份变化时重新录制，跨构建实验用候选验证。未完成项单列，不沿用基线结果代替验收。

## 6. 正式实现与实测

本次使用 Node 24.15.0、pnpm 10.11.0、Godot 4.8、Emscripten 6.0.12 和 Chromium 154.0.8037.57。在源码认证的 Full/debug Direct 站点验证，引擎发布 ID 为 `def086311c07cce7f626380749b8b87e28c92d7af6b98cb928b4448af0c10758`。

- **SDK 与类型。** 构建及声明检查通过。第 5 节的 145 项测试全部通过。React 与构建工具另跑 296 和 96 项，含指定 `GODOT_REACT_BIN` 后补跑的原生 SceneState 用例。测试集有重叠。
- **样式。** 评审后复跑真实按键，覆盖六种计分绑定，默认及编辑工程均可重演。另在临时副本中把计分标签改成多行，在它前面添加提示文字，56 项 JSX 用例均通过。仅改文字与矩形样式，按住向右 12 步再松开 12 步，两次录制的逐步输入、状态、效果与断言一致，最终 x 均为 160。另在自定义主题和 Web 画布验证独立撤销及全部移除。
- **入口修正。** 正式站点声明要求 `get_node_or_null` 传入 `NodePath`，原型传字符串会触发 TS2345。已改用 `new NodePath('Goal')`，测试夹具同步检查类型。缺失 Goal、节点类型错误和非有限高度均触发错误，随后重新导入合法工程都能恢复。Web 宿主对同一次退出显示堆栈和摘要，未出现原生 JSB 的额外 Promise 拒绝日志。保留全局诊断行为。
- **两档高度。** 每档分别录制默认规则与双跳候选，共四份 65 步归档。第 1、11 步各投递一次按下与松开，四份全部重演通过。单跳在 y = 160 未达标，在 184 第 12 步达标。双跳分别在第 16、11 步达标。每组只改变目标高度时，除达标标记和对应断言外，逐帧状态、物理观测、输入、效果和其余断言一致。四组都在第 13 步获得 6 分，入区一次。线和提示在截图中均移动了 24 个游戏像素。
- **候选。** 真实按键录制中，双跳候选在第二次起跳的第 15 步首次产生差异，浏览器与命令行验证一致。落地后再次双跳、保存候选和关联原归档均通过。单独注入第 15 步检查点错误，即使结尾已恢复，候选也被正确拒绝。
- **整套浏览器回归。** 两个验收脚本均以 0 退出。跳跃报告记录 33 项检查、0 个页面错误。独立运行原始归档核对至第 72 步，包含不同 React 启动时序的物理重演用例也已通过。
