# GodotAI Store 回放对齐 1game · 第 30 版实施方案

**首批三项可以开工。** P0 补 v1 恢复预检，D 补两个输入回归，C 支持严格滚动档从已完成子线再次派生。先合 P0 和 D。C 先交付读端，写端在匹配版本和真实入口验收前保持关闭。A 的副本试验已经完成，本轮不扩大裁剪范围。其余差距暂缓。

本版替代[第 29 版](store-replay-alignment-v29.zh-CN.md)的待办。基于 GodotAI `20a04849`（含 `b2cbc9a1` 的三入口修复）与 [1game 8bc5fb5b](https://github.com/1GameEngine/1game-engine/tree/8bc5fb5b)。五个子会话分别核查恢复调用链、输入回归、分支一致性、长档和实际需求。主会话复测空间成本、事务回滚及 Worker 回执。本次只提交方案，文中的原型均未合入产品。

## 1. 范围与取舍

| 事项 | 对第 29 版的修订 | 最小交付 |
| --- | --- | --- |
| P0 身份 | 复核工作台、Web 与 Native CLI、独立播放器，未发现内置调用点混传恢复点或在身份错误后回退 | 仅改 SDK 共用预检及现有三入口回归 |
| D 续玩 | 去掉棋盘合并、版本计数、重复磁盘重开和逐帧 ID 检查 | 用同一内存 SQLite 夹具分别抓取消误发和按键持有状态错误 |
| C 多级分支 | 补上遗漏的浏览器反向断言，区分读修订、写入冲突、回执和写权限 | 复用严格滚动原线窗口，放宽父线限制，不给子线增加裁剪 |
| A 显式按笔滚动 | 从待试验改为已评估。高频小 N 有收益，稀疏和大 N 样本未回收任何帧 | 不改准入、恢复点搜索、步数限制和文件格式 |

**保留 C 的理由。** [1game 孙线删除测试](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages/1gamerecord/test/delete-archive-branch.test.ts#L384-L411)验证了保留孙线和重挂父线。GodotAI 普通档已有此能力，严格滚动档只允许一级分支。若原线止于 192，子线从 160 写到 220，想从子线的 200 再试一次并保留 201–220，从原线另建旁支无法满足。这个场景可独立交付，不依赖 A。只涉及共享前缀时可沿用现有旁支。

## 2. P0 · 在发出历史前拒绝错线

已有修复覆盖严格 v2。剩余反例是严格 v1 调用方混用目标帧和同末值的另一线历史，且 `compareCommits` 为 false 或省略。配 [旧控制器](https://github.com/linfaxin/GodotAI/tree/2bab0e02)时会装入错误历史。当前控制器能拒绝，但大历史可能已发送，直装失败还会结束会话。

在 [session.ts](../../packages/engine/src/playtest/session.ts) 的 `checkpointHistoryPayload` 保留逐笔分支。其余请求只在 v1 且已提供历史时调用现有 [checkpointHistoryError](../../packages/engine/src/playtest/game.ts)。传入实际安装的检查点 ID，省略 `strictInitial`，只把 `invalid-checkpoint-history` 提前转成 `PlaytestCommandRejected`。例如从隐藏帧 256 恢复到 320，校验用 256 的 ID。诊断和未声明历史沿用现状。

- 两侧 ID 不同、仅一侧有 ID，或目标有 ID 而可解析历史缺整个 `coverage`，均停止且不得自动回退。最后一种在旧控制器上曾报历史不足。
- 双侧无 ID 的有效 v1 旧档仍可按位置恢复。无历史、坏 JSON、身份不冲突但步号不符，沿用历史不足分流。严格 v2 仍须两侧 ID 匹配。
- 扩展[现有用例](../../packages/engine/test/playtest-retained-history.test.mjs)。用需分片的 `[1,2,3,4]` 与 `[99,2,3,4]`，对 `restore`、`restoreState`、`restoreInPlace` 分别测试关闭和省略逐笔比较。错线时零分片、零安装、零提交，Store 与已有停驻位置不变。正确重试后回看三笔得到 1。单侧 ID、无 ID、缺覆盖及无历史只需单入口覆盖。

## 3. D · 验证接管后的第一条输入

复用 [strict-history.mjs](../../packages/engine/test/fixtures/strict-history.mjs) 的 `driver`、`archiveOf`、`checkpoint`。一份测试文件，v2 dense 完整档，开启 `inputFrames`、`variableDelta` 和 `applyInput`。直跑写明输入时刻。换新驱动恢复并用 `inputHandoff: 'script'` 接管，首条操作省略 `inputTimeMs`，比较业务回调结果与直跑。输入从 1,000 ms 开始，模拟从 0 开始。

| 用例 | 操作与验收 | 临时注入故障后的结果 |
| --- | --- | --- |
| 持有触点 | 开启 `pointers`，触点 7 按下，推进 16 ms 后停驻。同一停点分别松手和取消。两者清空持有，松手发射一次、按压时长 16 ms，取消零次 | 把取消转成松手，仅此例失败 |
| 打断动画 | 按下、推进 96 ms、松键后停驻。同刻再按，推进 96 ms 后松键。按下边沿和回调的 `held` 均确认按下才计分并重置动画。得分 8→16，两次回调按下间隔 96 ms。按 Store 模拟时间减去动画起点，进度为 0、96、96 | 首帧交给回调旧的 `held`，仅此例失败，得分停在 8 |

若只把回调时钟换成模拟时间而归档字段正确，两例分别得到 −984 和 −904 ms。三次故障注入中，既有八个文件的 141 项每次都通过。移除故障后新两例均通过。两例覆盖不同缺陷，保留两例即可。磁盘重开和分支身份交由 C 验证，无需把故障注入工具或小游戏代码加入仓库。

## 4. C · 从子线再次派生，保留原有后续

沿用协议 9，子孙线共享原线的物理基线、恢复点和可见起点。GodotAI 的 `branchWindow=0` 表示完整保留分支后续。[1game 的零录制窗口](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages/1gamerecord/test/writable-replay-live-capture.test.ts#L396-L433)会停止写入后续帧。两个参数不能直接映射。

1. **读端先行。** [archive.ts](../../packages/engine/src/playtest/archive.ts) 的打开校验允许合法多级父链。已有派生线时仍要求原线完成、基线一致、切点可见。只有原线时允许录制中或中断档。中间祖先后来恢复录制或中断，不影响既有孙线。实测仅放宽打开校验即能重开孙线、读取回执，仍拒绝从子线新建支。旧端拒读孙线档。
2. **写端单独提交。** 在 `requireForkParent` 检查直属父线已完成。保留已有首写回执识别顺序。同步调整 [CLI](../../scripts/playtest-run.mjs) 的 `branch --input` 和[面板](../../apps/playground/src/workbench/playtest-panel.ts)的 `canBranch`、第 0 步保护。`branches create` 与 `--compat` 沿用归档检查。原线不可替换，子线不可滚动。无需新开关或第二套回执。
3. **更新原有拒绝用例。** 改[严格滚动测试](../../packages/engine/test/playtest-strict-rolling.test.mjs)中两条拒绝孙线的断言，分别测试手工派生和接管首写。更新[浏览器续玩测试](../../apps/playground/scripts/browser-playtest-continue-test.mjs)中按 `timeline === 'original'` 判断按钮的断言。已完成子线切点为 2 时，第 1、2 步恢复后均可新建支，只有第 2 步开放“从这里继续”。在线头可追加，后缀独占时可替换，共享时自动派生。严格线第 0 步禁用手工空分支，未完成父线拒绝新派生。写端放行时同步修订[手册](../playtest.zh-CN.md)。

**验收只覆盖以下边界。**

- **身份与写入冲突。** 带旧修订的 `recoveryFor` 读请求报 `not_ready`。另一 SQLite 连接在 `prepareFork` 后改动归档，携带旧计划首写报 `E_PLAYTEST_HEAD_CHANGED`，不留空支。同连接新增反馈且锚点仍有效时，建支可以成功。无需加全局修订写锁。
- **回执不授予写权。** 用上述 192／220 步样本，从 200 首写到 201。确认丢失时只查原请求，内容变化报冲突。未确认就停止，不重发输入。实测孙线在 202 完成后，[Worker 回执表](../../packages/engine/src/playtest/capture-ledger.ts)仍保留 201 的首写结果，查询不改变持有者，重连后需重新取得写权才能续写。归档层 `recoverFirstContinuation` 则只在目的线仍处于首帧录制状态时确认该首写。不要把历史回执当成当前线头。
- **删除与截断。** 在 v9 严格档删中间线后重开，比较存活帧 ID、Store、KV、反馈及原线摘要，允许所有者变化。重挂会扩大私有反馈或诊断可见性时应以 `not_ready` 回滚。显式截断共享后缀仍报 `E_PLAYTEST_SUFFIX_OCCUPIED`。
- **放行。** 真实 CLI 的 `branch --input` 从已完成子线输出可重开的副本，源档不变。工作台接管后首次输入前取消不建支，首写确认丢失只生成一支。两端重开后子线旧后续及孙线都可读。可读版本覆盖目标读端前不发布写端。发现错线或重复首写时停止新写入，保留读端、源档和构建资产。

## 5. A · 结束本轮副本试验，维持现有准入

当前固定步严格滚动继续支持原 `{ commits: 3 }`，显式 `retain: true` 继续使用完整档。仓库内的 [Coin 夹具](../../apps/playground/scripts/fixtures/coin-v7/Coin.ts)未声明 `checkpointRetention`，本轮未找到需要同时启用两者的实际项目。以下试验只在副本放宽准入，保持旧完整档的 `stepLimit` 和既有时间候选判断。只有能用既有检查点和历史回执验证恢复点时，才在副本上裁去独占前缀。

**实测成本。** 同一批 2,048 个固定步，60 Hz，Store 保留 1 秒，窗口 64 步，每批 64 步。对照产品完整档与滚动原型，分别运行三次。表中为中位数。文件大小按关闭后的 SQLite 文件计算，每批耗时取各次 32 批的平均值再取中位数。小型合成状态和本机耗时只用于取舍。

| 提交分布 | N | 副本保留帧数 | 文件 KiB，完整→滚动 | 每批 ms，完整→滚动 |
| --- | ---: | ---: | ---: | ---: |
| 每步一笔 | 3 | 125 | 1,180→196 | 7.00→8.13 |
| 每 21 步一笔 | 3 | 2,048 | 1,032→1,028 | 6.96→9.94 |
| 前 512 步每步一笔，之后在 21 的倍数步写 | 3 | 1,537 | 1,064→800 | 6.29→9.00 |
| 每步一笔 | 128 | 2,048 | 1,176→1,176 | 5.59→13.54 |

四组可见起点均为 1,984。稀疏组和 N=128 组实际没有删除帧。旧读端拒开全部新组合。高频小 N 的收益不足以支持全面放开。不要为此新增扫描、索引或恢复点表。

- **长档。** 按 64 步分批写入无 Store 提交的 36,001 步滚动副本。未裁前缀，可见起点 35,937。关库重开后 `restore` 与 `restoreState` 均可直装末帧，子线首写 36,002 后重开通过。人工移除历史则报历史不足，从头重演超限，仍停在初始状态。此时禁止接管，不提高步数上限。直装成功不能证明已重演目标输入。
- **磁盘满。** 在追加 257–320 和裁剪后提交前分别用 SQLite 页数上限触发 `SQLITE_FULL`。两次重开均回到已确认的 256，物理基线 132、可见起点 192、修订和帧 ID 不变。解除限制后重试到 320，基线 196、可见起点 256。
- **重启条件。** 有真实项目需要同时按笔保留和长录，且完整档有空间压力时，用该录制复测文件大小、写入成本、恢复耗时与浏览器重开。保留 36,001 步旧完整档兼容，确认冷开可还原恢复点再考虑真实裁剪。不可用回退代码找回已删除数据。

## 6. 其余差距与验证范围

严格变步长滚动等待实际长录需求，继续使用完整档。子线独立回收等待容量样档。普通项目独立续玩等待明确的分发需求及匹配站点。通用试玩还须证明加载前没有真实存档访问，保留现有项目核准范围。嵌套写、点击与渲染诊断沿用现有测试和显式参数。

本轮定向基线为 GodotAI 113 项、1game 36 项，均通过。故障注入和临时原型不重复计数。Worker 试验使用真实消息处理和 SQLite，模拟浏览器文件接口。长档试验模拟绘制回执。尚未验收真实浏览器 OPFS、完整脚本建支或 Web 与 Native 跨端交接。下列命令分别从已构建仓库根目录执行，只运行产品基线。

```bash
# GodotAI
node --test --test-concurrency=2 packages/engine/test/playtest-{retained-history,cli-handoff,strict-rolling,branch-deletion,capture-ledger,recording,script-handoff,touch,store-continuation}.test.mjs

# 1game-engine
(cd packages/1gamerecord && node_modules/.bin/vitest run --minWorkers=1 --maxWorkers=1 \
  test/{delete-archive-branch,writable-replay-live-capture,live-prune-index,headless-player-kv}.test.ts)
```
