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
| 只写 `tick` | 在物理步中读取 `input.edges` 和 `input.held(action)`。 |

只有提供 `onInput` 且未开启指针时，才能单独交付输入而不推进物理时间。只有 `tick` 能用 `schedule(name, step + 12)` 安排计时、用 `timerDue(name)` 判断到期。回调内用 `read()` 读本步暂存状态，用 `commitChange('score', d => { d.score++ })` 提交变更。两种回调及修改函数都要同步执行，不返回值。断言要返回布尔值。

在 `renderGame` 中为 `random(name)` 配置固定种子，如 `seed: 1`，取值为 1 到 4294967295 的整数。使用 `readStorage` 和 `writeStorage` 前传入初始存档，如 `storage: {}`。

提供 1–32 项断言和 1–32 个动作。每个动作至少绑定一个键，同一个键只能绑定一次。键盘支持 ArrowLeft、ArrowRight、ArrowUp、ArrowDown、KeyA、KeyD、KeyW、KeyS、KeyJ、KeyR、Space 和 Enter。录制采样还支持 Gamepad0.Button0、Gamepad0.Button13、Gamepad0.Button14 和 Gamepad0.Button15。纯指针项目可设置 `actions: {}`。计算复杂时可把纯函数提取到 `src/sim.ts`，由 App 调用。保留 `src/start.ts` 的单行转发和现有驱动。

## 定位启动错误

`stateVersion`、动作名和断言名只用英文字母、数字、下划线、点和连字符，长度为 1–80。界面文字仍可用中文。断言的 `kind` 取 `target`、`checkpoint` 或 `invariant`，并提供同步返回布尔值的 `test` 函数。

启动失败时，在预览或 CLI 查看首个错误码和路径。遇到 `GAME_ID /actions/加分` 时，把动作名改为 `add`，同步修改 `onInput` 中的动作引用。遇到 `GAME_KEY /actions/right/1` 时，检查 `right` 绑定的第二个键。若键冲突，提示还会指出原绑定的位置。

配置校验在执行 Store 初始化函数、挂载 React 根和创建 Driver 之前完成。改正后重新运行。指针开关只可省略或写成 `pointers: true`，开启后须提供 `tick`，可把 `actions` 留空。存档用对象，空存档写成 `storage: {}`。未声明随机种子就调用 `random` 等问题会在规则执行时报告。

## 按住画面左右移动

在 `src/App.tsx` 中，只替换 `tick({ input, delta, commitChange }) {` 和下一行 `const dir = …`。从 `if (dir)` 起保留原代码，沿用已调整的速度和边界。`pointers: true` 只写一次。

```tsx
  pointers: true,
  tick({ input, delta, commitChange, activePointers }) {
    const points = activePointers()
    const left = input.held('left') || points.some(p => p.x < 0.5)
    const right = input.held('right') || points.some(p => p.x >= 0.5)
    const dir = Number(right) - Number(left)
```

鼠标主键或手指按住左半边向左走，按住中线或右半边向右走，滑过中线就换向。同向的多个来源不会加速，同时按住相反方向会停止。要忽略鼠标，在两个 `some` 的判断中都加上 `p.device === 'touch' &&`。

启用指针后必须提供 `tick`。两个方法都只能在 `tick` 中调用。

- `activePointers()` 返回本步输入处理后仍按住的指针，即使本步没有新事件。用 `device` 和 `id` 一起区分来源，顺序不固定。`x`、`y` 是归一化到 0 至 1 的画布坐标。
- `pointerEvents()` 按顺序返回本步事件。同一步按下又松开的触点只在这里出现，适合处理短按、轨迹或取消。

保持 `runner-v1`，保存后重启预览并重新录制。按住右侧，再按下并松开右方向键，角色应继续右移。全部松开后应停止，空格仍可计分。触控与键盘按住相同步数时，位移应一致。

## 修改分数样式

在 `src/App.tsx` 中只替换分数标签，保留原导入。按空格确认左上角的 20 号橙色文字从 `Score 0` 变成 `Score 1`。

```tsx
<Text x={24} y={24} text={`Score ${score}`} fontSize={20} color="#ffcc55" />
```

`Text` 和 `Rect` 的 `color` 接受 `#RRGGBB` 格式的颜色，例如给方块加上 `color="#38bdf8"`。`Text` 的 `fontSize` 使用 32 位有符号整数范围内的正整数。去掉属性或传入 `undefined` 可恢复主题或节点初值。

## 给角色换图并保持状态条水平

在默认模板副本中导入一张有方向的 `hero.png`，确认路径为 `res://assets/hero.png`。本例要求宽高各不超过 32 像素。只改 `src/App.tsx`，完成以下四处修改后再启动。

**1. 在原导入后追加**

```tsx
import { EngineNode } from '@godot-js/react/engine'
import { Node2D, Sprite2D, Vector2, ResourceLoader, Texture2D } from 'godot'
```

**2. 用下面的内容替换 `function Game() {` 这一行，保留原函数体**

```tsx
export function start(ctx: Parameters<ReturnType<typeof createGame>>[0]) {
  const texture = ResourceLoader.load('res://assets/hero.png')
  if (!(texture instanceof Texture2D) || texture.get_width() > 32 || texture.get_height() > 32)
    throw Error('Expected a PNG no larger than 32×32 at res://assets/hero.png')
  return createGame(texture)(ctx)
}

function Game({ texture }: { texture: Texture2D }) {
```

**3. 替换原来的单个白色 `Rect`**

```tsx
<EngineNode ctor={Node2D} native={{ position: new Vector2(x + 20, 172) }}>
  <EngineNode ctor={Sprite2D} native={{ texture, rotation: Math.PI / 2 }} />
  <Rect x={-20} y={-26} width={40} height={4} color="#22c55e" />
</EngineNode>
```

**4. 替换 `export const start = renderGame(Game, {` 这一行，保留后面的全部配置**

```tsx
const createGame = (texture: Texture2D) => renderGame(() => <Game texture={texture} />, {
```

启动时加载一次图片。贴图旋转 90°，上方绿条保持水平。移动到左右边界时，两者都应完整可见。按空格确认显示 `Score 1`，导出工程再导入，确认贴图仍可见。

按下节脚本复验。默认速度 300 时，x 从 100 起步，第 12、24 步均为 160。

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
