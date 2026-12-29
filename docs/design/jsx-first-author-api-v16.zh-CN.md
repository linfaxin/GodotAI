# GodotAI 作者 API V16 · 换图与双指取消

**已完成并验收。** 本轮沿用现有 SDK、默认游戏逻辑和归档格式。作者可从移动模板直接学会换图，也能用试玩工具检查取消操作是否意外移动了标记。

## 设计取舍

参考 1game 的[组合绘制](https://github.com/1GameEngine/1game-engine/tree/7b01f612/packages-public/skill/skills/1game-animation/assets/character)和[交互测试](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/test/README.md)，三组评审分别复核了画面、输入和测试成本。最终只保留两项能在现有工程内复现、验证的改动。

- [移动模板换图](../../apps/playground/playtest-template-jsx/README.md#给角色换图并保持状态条水平)只改作者副本的四处代码。启动时加载一次纹理，父节点负责平移，贴图单独旋转，绿条保持水平。32 像素上限仅适用于示例布局。
- [双指取消示例](../../scripts/playtest-kit/README.md#3-双指拖动取消与点击)只调整[第 3 步的取消顺序](../../scripts/playtest-kit/examples/pointer.json)，并查询 `/x`。若取消时错误地写回最后一个触点的位置，坐标会变成 0.3，计数和存档仍可能正确。

## 验收与复跑

| 检查 | 实测结果 |
| --- | --- |
| 换图与计分 | 两份工程分别导出、重导。贴图和绿条在左右边界均完整可见，按空格显示 `Score 1`。 |
| [精确步数](../../apps/playground/playtest-template-jsx/README.md#精确复验移动步数) | 默认速度下，向右 12 步再释放 12 步，两份工程第 12、24 步均为 x = 160，重演通过。 |
| 路径与打包 | [模板测试](../../apps/playground/scripts/project-react-template.test.mjs)核对加载路径与导入路径。替换为 `missing.png` 后断言失败。有原生声明时还会编译重导的工程并检查纹理打包。 |
| 双指取消 | 第 3 步的 Store 和画面标记均停在 x = 0.7，活动指针清空，计数和存档均为 0。第 4 步两项均为 1。移除取消保护后，重演仍能通过，位置查询可暴露错误。 |

在仓库根目录运行模板回归。浏览器复验使用匹配的 Full/debug Direct 站点和 Chromium，按上方链接中的命令录制并核对结果。

```bash
node --test apps/playground/scripts/{project-react-template,playtest-jsx,playtest-template-projection}.test.mjs
```

本轮到此结束。若多个独立游戏重复遇到相同问题，再用具体案例评估公共 API。
