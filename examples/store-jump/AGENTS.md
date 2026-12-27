# Store Jump 开发与交接

在 Linux x86_64 上用 Node 24。将 `KIT` 设为解压后的 Agent Kit 绝对路径，`BROWSER_EXECUTABLE` 指向 Chromium 可执行文件。验收使用 Playwright 1.57 配套的 Chromium 143.0.7499.4。工程内无需安装依赖。

收到完整工程时，备份后在本文件所在目录运行。只有从 GodotAI 仓库开始时才需要在仓库根目录执行以下命令。

```bash
WORK=$(mktemp -d)
cp -R "${KIT:?请先设置 KIT}/starter" "$WORK/Store-Jump"
cp -R examples/store-jump/. "$WORK/Store-Jump/"
cd "$WORK/Store-Jump"
```

## 验证交付版

交接前执行 `node "$KIT/tools/play.mjs"`，它会运行全部测试并启动玩家页。选择「关闭录制」，等页面提示已关闭录制后点击游戏区域。核对移动、跳跃、重开和左上角的 Jumps、Score。断言失败时页面也可能打开，须核对本轮报告。按 Ctrl+C 停止。

只跑自动回归时用以下命令，完成后会自行退出。

```bash
PLAYTEST="$KIT/tools/node_modules/.bin/godotai-playtest"
RUN=$(mktemp -d)
echo "$RUN"
"$PLAYTEST" test tests/jump.json --site "$KIT/site" --out "$RUN/test"
```

查看 `$RUN/test/result.json` 中各例的 `capture`、`replay`、`checks`。失败时按用例的 `archive` 和检查项的 `frameId` 回查原帧。例如 `"$PLAYTEST" frame evidence "$RUN/test/restart-timing.godotrecord" --step 25` 可核对首笔奖励。

## 玩法与修改入口

- `game/src/start.ts` 装配场景与计分显示，碰撞体在 `game/main.tscn`。`game/src/Player.ts` 的 `advance` 处理输入与规则，`newRound` 定义初态。
- 60 Hz 下，平地向右每步 6 像素，向左 5 像素。双键抵消，松一键后另一键生效。空格跳跃，空中水平速度保持每步 5 像素。
- 每局仅首跳在 12 步后奖励 1–7 分。按 R 回到起点，清零跳数和分数，旧奖励作废。按住 R 仍可移动和起跳。重开时按着空格需松开再按。
- 保留 `tests/jump.json` 的已有用例。交接时更新下方记录，只交付 `game/`、`tests/` 和本文件。录制可能含源码和存档，留在工程外。

## 当前版本

- Kit 压缩包 SHA-256 为 `ab09b1bfb23332eb16bcb4e22caadd64c7be25830cb786ef0bbd554b6927b8c3`。
- 5 个用例共 104 项断言，交付版各例的 `capture.artifactId` 均为 `618d6402040ae63124c7512b480922e09e260a261ac0329df7d0478d3bb09bf3`。
- `restart` 第 53 步检查重开复位，第 54 步检查再次起跳。第 52 步玩家是否刚好落地不影响重开，落地时机由 `running-jump` 验证。
- `restart-timing` 第 25 步得 6 分，第 26 步保持，第 27 步按 R 清零。后续一局第 42 步得 5 分，第 83 步应为 2 跳、5 分。
- 开局画面刚出现时曾有短按方向键未见位移的情况，原因未确认。手柄和存档接管未测。
