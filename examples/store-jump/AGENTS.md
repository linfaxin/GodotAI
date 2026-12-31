# Store Jump 开发与交接

在 Linux x86_64 上用 Node 24。将 `KIT` 设为解压后的 Agent Kit 绝对路径，`BROWSER_EXECUTABLE` 指向 Chromium 可执行文件。本次使用 Playwright 1.57 和 Chromium 154。工程内无需安装依赖。

收到完整工程时，备份后在本文件所在目录运行。只有从 GodotAI 仓库开始时才需要在仓库根目录执行以下命令。

```bash
WORK=$(mktemp -d)
cp -R "${KIT:?请先设置 KIT}/starter" "$WORK/Store-Jump"
cp -R examples/store-jump/. "$WORK/Store-Jump/"
cd "$WORK/Store-Jump"
```

## Studio 提案

按 `$KIT/STUDIO.md` 读取反馈并领取，只改返回的 `workspace`。按改动做针对性自测，`verify --plan` 已包含完整候选回归。核对报告后 `submit` 交给创作者试玩，无需另跑下方独立交付脚本。

## 验证独立交付版

独立交付前执行 `node "$KIT/tools/play.mjs"`，它会运行全部测试并启动玩家页。选择「关闭录制」，等页面提示已关闭录制后点击游戏区域。立即短按右键一次，玩家应从起点向右移动。按住左键直到角色贴墙，再向右移动，确认能折返。按 R 回到起点，空格起跳。核对角色越过目标线、左上角 Jumps 1 · Score 6 和落地，按 R 后应为 Jumps 0 · Score 0。断言失败时页面也可能打开，须核对本轮报告。按 Ctrl+C 停止。

只跑自动回归时用以下命令，完成后会自行退出。

```bash
PLAYTEST="$KIT/tools/node_modules/.bin/godotai-playtest"
RUN=$(mktemp -d)
echo "$RUN"
"$PLAYTEST" test tests/jump.json --site "$KIT/site" --out "$RUN/test"
```

查看 `$RUN/test/result.json` 中各例的 `capture`、`replay`、`checks`。失败时按用例的 `archive` 和检查项的 `frameId` 回查原帧。例如 `"$PLAYTEST" frame evidence "$RUN/test/restart-timing.godotrecord" --step 25` 可核对首笔奖励。

## 玩法与修改入口

- 从 `game/src/App.tsx` 开始。`@godot-js/react/game` 的 `renderGame` 统一定义动作、tick、HUD 和断言。修改规则后，用新目录重新录制。
- `game/src/Player.ts` 的 `newRound` 定义初态，`validState` 校验检查点。原生运动、接触恢复与观测在同一文件。地板和左右墙的碰撞体在 `game/main.tscn`。保留新版 Kit 的 `game/src/start.ts`、`game/src/scene.ts` 和唯一的 Driver。
- 落体激活后每步调用一次 `drop(previous.body, delta)`，引擎自动暂存姿态。用返回值查询区域并更新 `zoneInside`。下一步从 `checkpointEntries()` 读入区次数。重开优先，本步旧通知不计入新局。
- 60 Hz 下，平地向右每步 6 像素，向左 5 像素。双键抵消，松一键后另一键生效。空格跳跃，空中水平速度保持每步 5 像素。
- 每局仅首跳在 12 步后奖励 1–7 分。按 R 回到起点，清零跳数和分数，旧奖励作废。按住 R 仍可移动和起跳。重开时按着空格需松开再按。
- 保留 `tests/jump.json` 的已有用例。独立交付时更新下方记录，只交付 `game/`、`tests/` 和本文件。录制可能含源码和存档，留在工程外。

## 当前版本

- Kit 压缩包 SHA-256 为 `9fc49eb97fd934106462653c38ee7cd9b69e18badec0ea760b0ade229efd1081`。
- 5 个用例共 104 项断言，交付版各例的 `capture.artifactId` 均为 `690040675b1aae6a95c95212386e9399edee28600be7475524aff25d966d067d`。
- `running-jump` 第 11 步仍在目标线下方，第 12 步角色中心越过目标线，`reachedTarget` 变为真。改线高只调 `game/main.tscn` 中 Goal 的 `position.y`，保留水平线的局部 y 为 0。提示和判定在启动时读取该高度。
- `restart` 第 53 步检查重开复位，第 54 步检查再次起跳。第 52 步玩家是否刚好落地不影响重开，落地时机由 `running-jump` 验证。
- `restart-timing` 第 25 步得 6 分，第 26 步保持，第 27 步按 R 清零。后续一局第 42 步得 5 分，第 83 步应为 2 跳、5 分。
- 同一步内按下并松开方向键，仍按一次移动处理。失焦或接管导致的强制释放不算短按。
- 默认键位保持不变。首轮验收的候选将 `jump` 设为 `['KeyW', 'Space', 'Gamepad0.Button0']` 后，提示显示 W。Chromium 实测 W、空格和模拟手柄按钮依次起跳，最终为 3 跳、6 分，录制重演通过。实体手柄未测。
