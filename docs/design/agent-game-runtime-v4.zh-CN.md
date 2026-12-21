# Agent 可编程游戏运行环境 V4

Agent 在自己创建的普通预览里读玩法状态，决定下一次逻辑输入，再核对游戏结果。使用现有的 [Playground Live API](../../apps/playground/src/playground-api.ts) 和[浏览器脚本](../../apps/playground/scripts/browser-playtest-live.mjs)。调用示例及环境要求见[试玩手册](../playtest.zh-CN.md#用独立预览验证计数和跳跃)。

## 对齐哪些能力

参考 1game 的[条件等待](https://github.com/1GameEngine/1game-engine/blob/c48133a8/packages-public/cli-1gameplay/test/step-until.integration.test.ts)和[持续移动与松键](https://github.com/1GameEngine/1game-engine/blob/c48133a8/packages-public/cli-1gameplay/test/p0-scene-reactive-update.integration.test.ts)。先用两份不改源码的模板检验实际价值。

| 任务 | Agent 决策 | 可观察的结果 |
|---|---|---|
| Counter | 暂停读数，未达目标时按下并松开一次，再读数 | 每次只加一，物理步不变。达到目标后停止输入。已满足和路径缺失两种条件都不消耗步数 |
| Jump | 向右起跳，松开跳跃后继续向右，得分后松开方向键 | 跳跃次数、位置、按键和分数与物理步对应。松开后水平位移为零 |

这两个示例只验证玩法状态。屏幕命中、像素、录制和回放沿用各自的验收。示例不增加 SDK、服务、通用动作语言或跨会话状态。

## 必须保留的约束

- 每例创建独立浏览器上下文，原版模板屏蔽手柄。暂停前排队的输入仍会生效，不能接管已有玩家会话。
- 导入会自动构建。新项目选中时旧预览仍可能在运行，写入前核对项目、版本、构建尝试和运行 ID。用首次读取得到的 owner 约束后续请求。
- 每次操作只提交一次。首次请求限时两秒。遇到 pending、Runner 超时或取消，只按原键查询。未确认的提交最多等待五秒。收到 pending 后，结算截止时间固定为首次提交后十五秒，每次查询最多五秒。宿主失联或无法确认时记录操作键并关闭上下文。
- 回执描述操作结算时的状态。以同一 owner 的暂停快照复核步骤和玩法字段。历史回执不能证明当前仍暂停。

## 验收

单场景用于独立调用和定位问题。命令行固定跑原版 counter、jump 和带观测代码的 native、react。每次停止都要确认对应运行正常退出（`clean-exit`），包括 native、react 重启后的预览。只有完整通过才写四例成功报告。完整发布还需同一批次的 [Full/release](../../scripts/test/store-parity-plan.mjs) 通过，单场景报告不能替代发布证据。
