# GodotAI Studio P0 实施方案 · 第三版

**目标**　创作者提出玩法调整，第一位 Agent 验证修改并把需要长期保留的规则写进工程。第二位 Agent 只改文案，即使没有上一轮的聊天记录，误改玩法也会被拦住。是否采纳由创作者试玩后决定。

参考 1Game 的[能力取舍方法](https://github.com/1GameEngine/1game-engine/blob/e99d20de/docs/engine-capability-decisions.md)和[同一次按住后分别松手与取消的用例](https://github.com/1GameEngine/1game-engine/blob/e99d20de/apps/cli-demos/breakout/test/gameplay.contract.spec.ts#L65-L88)。用相邻输入区分正确与错误实现。玩法规则由工程测试保存，Studio 负责报告已有的失败位置。沿用现有命令、反馈批次和整版采纳流程。

## 交付与验收

| 方向 | 实现位置 | 通过条件 |
|---|---|---|
| A　跨会话保留规则 | [双身份交接联测](../../scripts/studio/handoff-live.mjs) | 首轮采纳后换手。只领文案的 Agent 改坏计分会被拒绝，恢复规则后可以提交。导出可复跑，回退后另行导出，内容摘要与初始工程一致 |
| B　跳跃手感示例 | [随包指南](../../scripts/studio/README.md#范例--落地前短按跳跃) | 默认 starter 可以复现三种输入，区分没有缓冲、三步缓冲和过宽窗口 |
| C　首个变化位置 | [错误摘要](../../scripts/studio/engine.mjs)、[单测](../../scripts/studio/project.test.mjs)、[接口说明](../../scripts/studio/contract.md) | 非目标断言变化时返回步号及最多五个名称，省略断言值。首次错误与操作回执相符，其他错误保持原有优先级 |

### A 与 C 共用一次交接

在隔离的 Kit starter 中演练。首轮把左跳首奖改为双倍，起跳时决定奖励。两局都在第 1 步跳、第 2 步松跳、第 6 步转向。在第 13 步和末步，左转右应得 12 分，右转左应得 6 分。具体输入以联测的 `turn` 函数为准。

1. 首轮先故意让 `checkpoint` 只在按跳时变化。即使松跳后恢复，仍应报告第 1 步的变化，不能提交。修复后验证并采纳，把两条转向用例随工程保留。
2. 重新启动，用另一身份领取文字修改。故意按发奖时的方向计算奖励，确认两条工程用例都能拒错。恢复后仅将 Score 改成 Points，验证并采纳。
3. 从新目录独立运行导出工程。回退后核对版本 ID 和再次导出的内容摘要。原目录始终保留初始文件，无法证明回退成功。

### B 用默认模板单独试验

在另一份干净副本中按指南确定正常起跳步 G。每局只改变第二次短按的时刻，比较 G−4、G−3 和 G。控制输入一致，先确认录制、重演均成功。只在副本试验缓冲，不改变模板的默认手感。项目有额外规则时再按实际问题补用例。

## 复验入口

在 Linux x86_64 仓库根目录使用 Node 24、pnpm 10.11，按 [Agent Kit 构建指南](../../scripts/agent-kit/README.md) 准备同版本的 Godot 4.8 Full/debug Worker Direct 站点及工具。校验压缩包后在新目录解压，设置 KIT 和 BROWSER_EXECUTABLE。

```sh
pnpm run build
node --test scripts/studio/*.test.mjs scripts/agent-kit/*.test.mjs packages/engine/test/playtest.test.mjs
node scripts/studio/handoff-live.mjs "$KIT"
```

首轮诊断、跨轮回归、独立导出和回退都在交接联测中执行。涉及启动、保护前缀或浏览器回放的改动，分别使用 [startup-live](../../scripts/studio/startup-live.mjs)、[verify-live](../../scripts/studio/verify-live.mjs) 和 [browser-live](../../scripts/studio/browser-live.mjs)。

自动化使用两个 CLI 身份模拟换手。外部试点仍按 [Studio 放行条件](studio-feedback-v3.zh-CN.md) 单独验证真人体验与实际客户端交接。

## 本轮复验结果

Godot 4.8.stable、Node 24、Chromium Headless Shell 143。解压后的 Kit 校验通过，154 项自动化测试通过，无跳过。

- 交接联测定位到第 1 步的 `checkpoint` 变化。第二轮故意改错计分，两条转向用例都在第 13 和 22 步检出错误。修复后，导出工程的四个用例录制和重演均通过，回退再导出的摘要与初始工程相同。
- 在默认 starter 的独立副本中实测 L=39、G=40。第 36、37、40 步各短按一次，分三局验证。原版只在第 37 步输入时未达到预期，三步缓冲版全部通过，四步缓冲版在第 36 步输入时错误触发。
