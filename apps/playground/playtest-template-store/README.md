# Store 驱动的跳跃试玩

方向键移动，空格跳跃。角色中心越过目标线后，`reachedTarget` 保持为真。第一次跳跃会放开落体并安排奖励。打开试玩归档可直接查看任意已提交步的原场景，或从指定步恢复后继续原输入、接管成新分支。

落体激活后，每个物理步调用一次 `drop(previous.body, delta)`，引擎自动暂存落体姿态。用返回值调用 `player.inZone(body)`，把结果写入 `zoneInside`。下一步在 `tick` 中读取本工程的 `checkpointEntries()`，停留在区域内不会重复计数。

角色、落体和区域占用由 Store 保存。角色使用 Godot 运动查询，落体使用 `CharacterBody2D.move_and_slide()`，并记录实际速度、接地标记和地面法线。恢复到静态地面上的检查点时，模板在暂停的新运行中用 `apply_floor_snap()` 重建接触。回读的位置、速度和接地观测与归档一致后，即可继续该步之后的输入。

修改 `src/App.tsx` 中的动作、tick、HUD 和断言。修改 `actions` 的首个按键后，画面提示会同步更新。初始状态、运动查询与接触恢复在 `src/Player.ts`。保留 `src/start.ts` 的关卡装配和唯一的 Driver。修改后重新录制匹配构建。

抬高目标线只需将 `main.tscn` 里 Goal 的 `position` 从 `Vector2(0, 184)` 改成 `Vector2(0, 160)`。保持水平线的两端局部 y 为 0、与 Player 同父且静止。启动时读取高度，提示和越线判定共用它。原版首跳最高点 y 为 175，改后无法越线，第 13 步仍应得 6 分。

要增加 W 跳跃，把 `jump` 改为 `['KeyW', 'Space', 'Gamepad0.Button0']`。提示显示 W，空格仍能跳，录制时保留手柄采样。计时器只在 `tick` 中安排和检查。
