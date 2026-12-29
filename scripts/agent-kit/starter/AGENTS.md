# Store Jump 开发与交接

这是可直接修改的游戏工程，使用 TypeScript、GodotJS 和 Godot 4.8 Full/debug。只需要配套的 Linux x86_64 Agent Kit、Node 24 和 Chromium。不要在游戏目录安装依赖。保留一份修改前的工程副本。

## Studio 连续反馈

在工程根目录运行 `"$KIT/tools/node_modules/.bin/godotai-studio" start --project .`。按终端说明连接创作者页，可在录制中连续打点、补字、批量发送和逐项验收。每个外部客户端设置独立名称，例如 `export GODOTAI_AGENT=codex`。用 `"$KIT/tools/node_modules/.bin/godotai-studio" status` 发起授权，再用 `feedback list --open` 查阅、按实际短号领取（如 `claim 1 2`）。只修改返回的工作目录，验证通过后提交。查看 Kit 根目录的 `STUDIO.md` 了解授权、回放、验证计划和交接。不要把授权文件放进工程。

## 先验证原版

从含有本文件的工程根目录运行。将环境变量 `KIT` 指向已解压的 Kit 绝对路径，`BROWSER_EXECUTABLE` 指向浏览器可执行文件。推荐使用 Kit 配套的 Playwright Chromium Headless Shell，单独安装时请显式指定 `chrome-headless-shell` 的绝对路径。

Agent 只跑自动回归时，在可信的工程副本中使用下面的命令。它会用浏览器录制、重演和检查，完成后退出。每次使用工程以外的新目录，保留原版结果供对照。

```bash
PLAYTEST="$KIT/tools/node_modules/.bin/godotai-playtest"
RUN=$(mktemp -d)
echo "$RUN"
"$PLAYTEST" test tests/jump.json --site "$KIT/site" --out "$RUN/test"
```

先读 `$RUN/test/result.json` 的 `ok` 和每个用例的 `capture`、`replay`、`checks`。若无报告，先看命令错误。检查失败时按用例的 `archive` 和检查项的 `frameId` 查原帧。若未生成归档或对应帧，先处理录制或定位错误。

```bash
"$PLAYTEST" frame evidence "$RUN/test/jump.godotrecord" --step 0
"$PLAYTEST" frame evidence "$RUN/test/jump.godotrecord" --step 1
```

可用 `--frame-id` 加实际帧 ID 替换 `--step 1`。原版 jump 只检查次数和按键状态。核对起跳还要看 `frame.store.player.grounded` 和 `frame.native.player.y`，离地时纵坐标应小于起点。落地、水平移动和延迟奖励需另加足够长的用例。把已验证和未覆盖的行为分开报告。

## 打开玩家页试玩

交接前用完整脚本检查工程目录、站点和各用例的构建一致性，生成玩家页并验证实际操作。单独运行上面的测试命令不会执行这些交付检查。

```bash
node "$KIT/tools/play.mjs"
```

脚本会保持服务运行。在新的浏览器上下文打开打印的玩家页，选择「关闭录制」并开始。点击游戏区域获取焦点，左右键移动，空格跳跃。观察人物实际移动、起跳和落地，核对左上角的 Jumps 和 Score。业务断言失败时也可能打开玩家页，核对本轮报告。Ctrl+C 停止服务。

调画面或手感时可运行 `node "$KIT/tools/play.mjs" --quick`。只录制内置的 5 步跳跃，无需 `tests/`，跳过重演与断言。交接前去掉 `--quick` 跑完整测试。若提示用例来自不同构建，等代码保存完再重跑。

## 从哪里改

- 打开 `game/src/App.tsx`，通过 `@godot-js/react/game` 的 `renderGame` 修改动作、tick、断言和 HUD。按住右键走 4 步应从 x = 64 到 84。把 `direction * 300` 改为 `direction * 360` 后应到 88。分别验证左右、同时按下、松开和短按。
- 修改目标线高度只需改 `game/main.tscn` 里 Goal 的 `position.y`，保持与 Player 同父且静止、两端局部 y 为 0。重新启动后核对提示和越线判定。
- `game/src/Player.ts` 保存初态和校验，提供运动、区域查询、原生观测与接触恢复。碰撞体在 `game/main.tscn`。保留 `game/src/start.ts` 的场景装配和唯一的 Driver，勿添加第二个物理循环。
- 在 `tick` 里用 `read()` 取快照。落体激活后每步调用一次 `drop(previous.body, delta)`，引擎自动暂存实测姿态。用返回值判断是否入区，在 `commitChange` 中更新 `zoneInside`。下一物理步从 `checkpointEntries()` 读取入区次数，停留不重复计数。不要把这些操作带出回调。只在 `tick` 里用 `schedule` 和 `timerDue` 按物理步计时，随机数来自本局种子。第 1 步起跳，第 13 步应得 6 分。
- Godot 绑定采用 snake_case。查看 `$KIT/site/api/declarations/godot/index.d.ts` 核对方法。用下面的命令定位类型错误。类型通过后仍要试玩。

```bash
"$KIT/tools/node_modules/.bin/godotjs" check --project game \
  --release "$KIT/site/engine-release.json" --entry src/start.ts
```

## 验证和交接

保留 `tests/jump.json` 中的 jump 用例。把新规则作为同一清单中另一个有唯一名称的用例，沿用 `../game` 与 `src/start.ts`。第 0 步是初始状态。按下、保持和松开要分开验证。清单的 `checks` 从完整帧读取，如 `/store/player/grounded`。命令 `frame query --field` 从 Store 读取同一值时用 `/player/grounded`。验证成功路径和一条应被拒绝的路径。

若浏览器未找到，先检查 `BROWSER_EXECUTABLE`。若整包或引擎不匹配，重新核对压缩包的 SHA-256 并使用配套站点。录制或重演失败时保留本轮错误，修复后重新运行。避免在 `game/` 中写入录制、构建产物、符号链接或本机配置。

只交付 `game/`、`tests/` 和本文件。排除密钥、存档和临时文件。录制可能含完整源码和初始存档，反馈默认只写操作、预期及实际结果。

## 交接记录

交付时在此补充所用 Kit 压缩包的 SHA-256、所交版本的 `capture.artifactId`、新增玩法和操作、需保留的行为、增删或调整的用例及理由、最近一次测试与试玩结果、复现方法和未验证项。接手时在新目录先复跑，对照交接记录核对构建与用例是否一致。遇到差异先查明原因，再修改工程。
