# Store Jump

方向键移动，空格跳跃。平地向右加速，空中向左右等速移动。角色中心越过目标线后，`reachedTarget` 保持为真，直到按 R 重开。只在当局首跳时放开落体，12 步后奖励 1 至 7 分。R 重开会清零跳数、分数和旧奖励，保留随机流。重开时若按着空格，需松开再按。

落体激活后，每个物理步调用一次 `drop(previous.body, delta)`，引擎自动暂存落体姿态。用返回值调用 `player.inZone(body)`，把结果写入 `zoneInside`。下一步在 `tick` 中读取本工程的 `checkpointEntries()`，停留在区域内不会重复计数。

## 修改与验证

- 在 `src/App.tsx` 的 `renderGame` 配置中修改动作、tick、HUD 和断言。移动速度用像素每秒表示。方向键在同一步内按下又松开仍移动一步。左右同时按住互相抵消。
- 目标线高度只改 `main.tscn` 中 Goal 的 `position.y`。保持与 Player 同父、静止且水平，两端局部 y 为 0。重启后提示和判定同步更新。
- 增加 W 跳跃时可用 `jump: ['KeyW', 'Space', 'Gamepad0.Button0']`。提示显示首键 W，空格和录制手柄仍可用。
- 初态和校验在 `src/Player.ts`。角色使用 Godot 运动查询，落体用 `move_and_slide()`，同一步检查区域后写回 Store。接地恢复用 `apply_floor_snap()`，重开清除旧接触。
- 保留 `src/start.ts` 的场景装配和单个 Driver。修改后在工程根按 `AGENTS.md` 重新录制和核验。玩家页显示初值 Jumps 0 · Score 0，首跳奖励到账后显示 Jumps 1 · Score 6。重开应回到初始画面。
