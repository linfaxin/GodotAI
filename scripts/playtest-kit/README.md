# GodotAI Playtest · Agent 试玩指南

使用 Node.js 24 或更高版本，在已安装 `@godot-js/playtest` 的 npm 项目根目录运行。准备匹配工具包的本地 Full/debug 站点（Worker Direct，GameProbe 与 Input Script ABI 均为 1）和 Playwright Chromium。可用 `npx playwright install chromium` 安装浏览器，或设置 `BROWSER_EXECUTABLE` 指向已有 Chromium。

以下在同一个 POSIX shell 中运行。修改站点目录，保留本次新建的结果目录。Web 录制使用站点内的三个模板。

```sh
FULL=/absolute/path/to/full-debug-site
export PATH="$PWD/node_modules/.bin:$PATH"
EX="$PWD/node_modules/@godot-js/playtest/examples"
OUT=$(mktemp -d)
echo "$OUT"
godotai-playtest help
```

## 批量回归

在游戏工程根目录运行 `godotai-playtest test tests/jump.json --site "$FULL" --out "$OUT/tests"`。命令会新建输出目录，每个用例生成独立归档，汇总结果见 `result.json`。同一次命令中，连续使用相同工程和入口的用例共用编译结果。运行期间保持源码和站点不变，改完后用新目录再次执行。

每次录制与重演都有独立的浏览器上下文和游戏实例。输入和初始存档按用例读取。普通断言失败后继续下一例，中断命令则保留已提交的结果并停止后续用例。

## 复用同一版本的运行资产

默认创建可独立转交的压缩归档。重复录制可在 `create` 或 `record` 上加 `--shared-engine`。缓存根目录由 `GODOTAI_ENGINE_CACHE` 指定，默认是用户主目录的 `.cache/godotai/engine`。以下例子在同一个终端创建共享归档并导出可移交的完整副本。

```sh
godotai-playtest record "$FULL/playtest/counter-template.json" --site "$FULL" --input "$EX/counter.json" --shared-engine --out "$OUT/local.godotrecord"
godotai-playtest repack "$OUT/local.godotrecord" --mode portable --out "$OUT/deliver.godotrecord"
godotai-playtest verify "$OUT/deliver.godotrecord"
```

反向转换用 `--mode shared` 并指定新的输出文件。缓存缺失时用同一构建的完整副本重新填充。分支、推进和迁移保留原存储模式。跨机交付时使用完整档。异常退出后保留源档和同名 WAL，在缓存可用时运行 `godotai-playtest recover run.godotrecord --out recovered.godotrecord`。它会保留已提交的帧并补齐运行资产。项目发布仅接受已停止写入且无需本地缓存或日志的完整源档。

## 首次输入前观察

`create` 只保存受控初态，目标文件必须是新文件。以下命令创建独立归档，读取第 0 步，再从该位置提交示例输入。计数从 0 变为 1，输入包含按下和松开两步。

```sh
START="$OUT/start.godotrecord"
godotai-playtest create "$FULL/playtest/counter-template.json" --site "$FULL" --out "$START"
godotai-playtest frame query "$START" --step 0 --field /count
godotai-playtest frame screenshot "$START" --step 0 --out "$OUT/start.png"
godotai-playtest frame hit "$START" --step 0 --point 0.02,0.02
godotai-playtest step "$START" --expect-head 0 --input "$EX/counter.json"
godotai-playtest frame query "$START" --step 2 --field /count
```

截图和命中默认取当前分支末帧。回查时显式指定 `--step 0` 或创建回执的 `--frame-id`。实时观察初态要求项目实现只读呈现，Jump 模板只支持离线查询初态。命中需要 GameProbe，空白处返回 `target: null`。缺少能力时命令会失败。观察不发送输入，建档成功后首次写入仍会检查运行状态。

## 1. 计数、条件等待与失败定位

`counter.json` 按下 `increment`，最多等三步，直到 `/count` 离开 0，再松开。动作先执行一次，首步命中，松开后 `committedThrough` 为 2。再次执行后第 4 步的计数为 2。

```sh
C="$OUT/counter.godotrecord"
godotai-playtest record "$FULL/playtest/counter-template.json" --site "$FULL" --input "$EX/counter.json" --out "$C"
godotai-playtest step "$C" --expect-head 2 --input "$EX/counter.json"
godotai-playtest frame query "$C" --step 4 --field /count
```

故意等一个不会发生的变化。预期退出码为 1，`reason` 为 `state-condition-not-met`。没有新按键，计数仍为 2。两步已写入，先用 `committedFrameId` 查询第 6 步，再重演整份归档。不要因失败重复发送动作。

```sh
echo '{"steps":[{"steps":2,"until":{"path":"/count","equals":99}}]}' > "$OUT/miss.json"
godotai-playtest step "$C" --expect-head 4 --input "$OUT/miss.json" > "$OUT/miss-result.json" || test "$?" -eq 1
cat "$OUT/miss-result.json"
ID=$(node -p 'require(process.argv[1]).committedFrameId' "$OUT/miss-result.json")
godotai-playtest frame query "$C" --frame-id "$ID" --field /count
godotai-playtest verify "$C"
```

## 2. 跳跃按住与释放

```sh
J="$OUT/jump.godotrecord"
godotai-playtest record "$FULL/playtest/template.json" --site "$FULL" --input "$EX/jump.json" --out "$J"
godotai-playtest frame query "$J" --step 4 --field /jumpHeld
godotai-playtest frame query "$J" --step 5 --field /jumpHeld
godotai-playtest verify "$J"
```

第 4 步仍按住，`value` 为 `true`。第 5 步松开后为 `false`。把释放断言放在第 4 步会失败。延长按住时间只需增加第一段的 `steps`，避免重复发送按下事件。

## 3. 双指拖动、取消与点击

```sh
P="$OUT/pointer.godotrecord"
godotai-playtest record "$FULL/playtest/pointer-template.json" --site "$FULL" --input "$EX/pointer.json" --out "$P"
godotai-playtest frame query "$P" --step 3 --field /x
godotai-playtest frame query "$P" --step 3 --field /count
godotai-playtest frame query "$P" --step 4 --field /count
godotai-playtest verify "$P"
```

模板声明 `pointers:true`。坐标是视口比例，拖动时沿用同一设备和指针 ID。第 2 步最后移动的是触点 2，标记停在 x = 0.7。第 3 步先取消触点 2，再取消触点 1。查询 `/x` 应得到 `found: true` 和 `value: 0.7`，计数仍为 0。若 x 变为 0.3，说明取消事件错误地移动了标记，即使计数正确也应检查取消分支。第 4 步鼠标在右半区按下并松开，计数为 1。

## 换成自己的项目

- 用 `inspect` 核对项目声明的动作与能力。`inputOnly` 需要 `inputFrames`，变步长需要 `variableDelta`，手动写 KV 需要 `scopedStorage`。只有 `storage:true` 时不能注入 KV。
- `until` 与 `frame query` 从 Store 根读取 `/count`，查询要核对 `found` 和 `value`。`test` 的 `checks` 从整帧读取 `/store/count`。
- 普通 `step` 使用输入脚本，不能按控件 ID 点击。`test` 的内联 `steps` 支持 `{"click":"counter.plus"}`，项目须提供 `native.uiTargets` 和 `native.uiHit`。核对业务字段和最终 `test.ok`，单次上报的接收 ID 无法证明业务已生效。
