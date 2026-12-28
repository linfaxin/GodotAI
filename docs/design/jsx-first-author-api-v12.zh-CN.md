# GodotAI 作者 API V12 · 按住移动

**已实施并通过本地验收。** 本轮唯一新增的作者 API 是 `tick` 中的 `activePointers()`。从[移动与计分模板](../../apps/playground/playtest-template-jsx/README.md#按住画面左右移动)开始，按说明只改 `src/App.tsx` 中的两行，保留已调整的速度、边界和计分规则。默认模板仍使用键盘。

## 为什么需要这个方法

玩家按住画面右侧，再按下并松开右方向键。即使下一步没有新的触摸事件，角色也应继续右移，直到手指松开或滑向左侧。这一行为参考了 1game 的[移动示例](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/skills/1game-create/assets/new-game-template.tsx#L68-L138)和[释放顺序测试](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/skills/1game-e2e/assets/movement.example.ts)。

启用 `pointers: true` 后，在同步 `tick` 中按需要选择读法。

| 玩法 | 读取方式 |
| --- | --- |
| 按住移动、滑过中线换向 | `activePointers()` 读取本步处理完输入后仍按住的指针，按 `device` 和 `id` 区分来源，用归一化的 `x`、`y` 判断位置 |
| 点按、拖动轨迹、取消 | `pointerEvents()` 按顺序返回变化。同一步按下又松开的触点只出现在事件中 |

两个方法均可重复读取。是否锁定拖动物件、何时判定长按由游戏决定。启用指针会改变输入交付时机，保存后重启预览并重新录制。示例的状态字段不变，沿用 `runner-v1`。

## 实现取舍

[控制器](../../packages/engine/src/playtest/game.ts)在进入玩法前已计算活动指针，录制、重演和恢复也使用这份状态。[SDK](../../scripts/jsb.react/src/game.ts)检查回调是否有效，再读取已有快照。未配置指针时报错，已启用但无人按住时返回空数组。

每次读取只复制四个公开字段，避免把内部表示活动状态的 `phase: 'down'` 误当成本步新按下。控制器最多保留 8 个来源。沿用现有 Driver、Store、物理时钟和录制格式，无需另存触点、增加手势组件或修改引擎。

## 验收与维护

- [导出工程编译测试](../../apps/playground/scripts/project-react-template.test.mjs)直接编译模板说明中的片段，确认速度 360 得到保留。回调归属、只读字段和返回类型用独立代码检查。
- [行为测试](../../apps/playground/scripts/playtest-jsx.test.mjs)在录制与重演中核对键盘、双指、鼠标、滑动、取消和短按。八步位置依次为 105、110、115、110、110、115、115、115，最终分数为 1。测试从回调参数读取快照，不依赖示例的局部变量名。
- 从按住右侧的 x = 105 恢复后，脚本接管继续到 110，松开后保持 110。默认手动接管清除旧触点，两步均为 105。检查点仅用于测试。漏配或跨步调用时，本步暂存的分数不会发布。
- Godot 4.8 原生端和 Web 从 x = 100 以速度 360 按住右侧 12 步，再松开 12 步，逐步状态与指针一致，第 12、24 步均为 172。Playground 已验证工程导出再导入、录制重演及关闭录制后的预览。触控由 Chromium 模拟，未测实体触屏。

在已按 [Godot 4.8 构建说明](../godot-4.8.zh-CN.md)准备好依赖和原生声明的仓库中，使用 Bash 和 Node 24 复跑。此次 138 项通过，0 跳过。

```bash
set -euo pipefail
pnpm run build
node --test --test-concurrency=1 \
  scripts/jsb.react/tests/{engine-modules,game-start}.test.cjs \
  packages/engine/test/{playtest,playtest-input-lifecycle}.test.mjs \
  apps/playground/scripts/{project-react-template,playtest-jsx,playtest-template-projection,playtest-approval,worker-sdk-proof}.test.mjs
```

浏览器验收使用匹配的 4.8 Full/debug Direct 站点。运行 [JSX 回归](../../apps/playground/scripts/browser-playtest-jsx-test.mjs)和[指针回归](../../apps/playground/scripts/browser-playtest-pointer-test.mjs)，两个脚本分别传入 `--site` 和独立的 `--out` 目录。另按模板说明改动调速后的工程，核对松键后继续移动、滑动换向、松手停止和空格计分，导出归档后重新打开并重演。
