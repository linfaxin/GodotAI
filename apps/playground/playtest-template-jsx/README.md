# JSX 移动与计分

运行原版，打开 `src/App.tsx`。先看左上角的 `Score 0` 和 x = 100 的方块。按左右方向键或 A/D 移动，按空格加一分。预览和工作台录制都会等到首次按下已绑定的键才从第 0 步开始推进，此后每秒走 60 个物理步。

## 只改 App.tsx

1. 在 `tick` 把速度 300 改为 360。
2. 在 `actions` 把 `add` 改为 `['Space', 'KeyJ']`。两个键都松开后，再按才算下一次。
3. 在 `assertions` 把 `scored` 的条件改成 `s.score >= 2`。

在 Chromium 的 Full/debug Direct 工作台打开「试玩归档」，重新运行，先开始录制再按键。核对画面和录制中同一步的 Store 与断言。

- 按住右方向键 12 个物理步，再松开 12 步。修改后第 12 和第 24 步的 x 都应为 172，原版均为 160。`inBounds` 应始终为真。
- 依次按下空格、按下 J、松开空格、松开 J、再按下 J。分数依次为 1、1、1、1、2，只有最后一次 `scored` 为真。

停止录制，导出 `.godotrecord`，在匹配的站点重新打开并从起点重演。本模板不提供检查点接管和任意帧只读浏览。交接时附上导出的工程和归档，记录修改位置、复验命令、构建标识和未测项。

## 画面和规则

从 `@godot-js/react/game` 导入 `createGameStore`、`renderGame`、`Rect` 和 `Text`。`createGameStore<State>` 提供只读的 `useStore` 和传给 `renderGame` 的 `bindStore`。每个游戏调用一次 `renderGame`，每次启动都会创建独立的 Store。组件读取已发布的状态，用 `Rect` 画方块，`Text` 显示分数。初始状态使用普通数据，状态结构改变时更新 `stateVersion`。

| 规则 | 按放事件与按住状态 |
| --- | --- |
| 同时写两个回调 | 有按放事件时先由 `onInput` 处理 `input.edges`。`tick` 用 `input.held(action)` 和 `delta` 更新持续移动，可读到本步已暂存的变更。 |
| 只写 `onInput` | 按顺序处理 `input.edges`，也能读 `input.held(action)`。 |
| 只写 `tick` | 在物理步中读取 `input.edges` 和 `input.held(action)`，不支持纯输入帧。 |

提供 `onInput` 且未开启指针时，纯输入帧只交付输入，不推进物理时间。开启 `pointers: true` 后必须提供 `tick`，所有输入都随物理步交付，不支持纯输入帧。只有 `tick` 能读取 `pointerEvents()`，也只有它能用 `schedule(name, step + 12)` 安排计时、用 `timerDue(name)` 判断到期。回调内用 `read()` 读本步暂存状态，用 `commitChange('score', d => { d.score++ })` 提交变更。两种回调及修改函数都要同步执行，不返回值。断言要返回布尔值。

至少提供一项断言。每个动作至少绑定一个键，同一个键只能绑定一次。键盘支持 ArrowLeft、ArrowRight、ArrowUp、ArrowDown、KeyA、KeyD、KeyW、KeyS、KeyJ、KeyR、Space 和 Enter。录制采样还支持 Gamepad0.Button0、Gamepad0.Button13、Gamepad0.Button14 和 Gamepad0.Button15。纯指针项目可设置 `actions: {}`。计算复杂时可把纯函数提取到 `src/sim.ts`，由 App 调用。保留 `src/start.ts` 的单行转发和现有驱动。

## 修改分数样式

在 `src/App.tsx` 顶部增加以下代码，从原导入中移除 `Text`。用原生 Label 的主题覆盖设置字号和颜色。

```tsx
import { EngineNode } from '@godot-js/react/engine'
import { Color, Label, Vector2 } from 'godot'

function styleScore(label: Label | null) {
  label?.add_theme_font_size_override('font_size', 20)
  label?.add_theme_color_override('font_color', new Color(1, 0.8, 0.3, 1))
}
```

在 `Game` 中把原来的计分 `<Text ... />` 换成下面的组件，沿用已有的 `score`。确认左上角显示 20 号橙黄色文字，按空格后从 Score 0 变成 Score 1。

```tsx
<EngineNode ctor={Label} ref={styleScore}
  native={{ position: new Vector2(24, 24), text: `Score ${score}` }} />
```

## 精确复验移动步数

用脚本控制按住和松开的步数。准备好已构建的 SDK 和 Chromium，在 GodotAI 仓库根目录运行。将 `SITE` 设为匹配的 Full/debug Direct 本地站点目录，`PROJECT` 设为导出的工程 JSON 路径。

```sh
OUT=$(mktemp -d)
cat > "$OUT/steps.json" <<'JSON'
{"steps":[{"steps":12,"input":[{"action":"right","pressed":true}]},
          {"steps":12,"input":[{"action":"right","pressed":false}]}]}
JSON
CLI=scripts/playtest-archive.mjs
node "$CLI" record "$PROJECT" --site "$SITE" --input "$OUT/steps.json" --out "$OUT/move.godotrecord"
node "$CLI" frame query "$OUT/move.godotrecord" --step 12 --field /x
node "$CLI" frame query "$OUT/move.godotrecord" --step 24 --field /x
node "$CLI" verify "$OUT/move.godotrecord"
```

脚本直接投递 `right` 动作。空格和 J 的组合仍需用实际按键检查。
