# GodotAI Store 回放对齐 1game · 第 31 版实施方案

**首批三项均可开工。** 先合入 v1 恢复预检（P0）和接管输入回归（D）。严格滚动多级分支（C）可以同时开发，先发布兼容读端，再开放新写入。扩大滚动裁剪、通用试玩等远期工作继续暂缓。

本版替代[第 30 版](store-replay-alignment-v30.zh-CN.md)的实施清单。基线为 GodotAI 本地 `ed34ab77`（已含 `b2cbc9a1` 的三入口修复）与 [1game 8bc5fb5b](https://github.com/1GameEngine/1game-engine/tree/8bc5fb5b)。五个子会话分别核查 SDK、输入、工作台、父链及删除后的历史。主会话将三项改动合到隔离副本，完成构建、类型检查、测试和 CLI 副本验证。仓库此次只提交方案。

## 1. 修订和实施边界

| 项目 | 本版关键修订 | 改动范围 |
| --- | --- | --- |
| P0 | 预检移到大小校验后。区分实际安装的恢复点、最终目标帧与历史自带的 ID | SDK 共用方法及原三入口测试。现有调用端无需改造 |
| D | 两个场景只新增一个测试，取消路径复用现有六种触点 ID，按键缩至四帧 | 改两个现有测试文件，不建夹具或游戏项目 |
| C | 共享帧也要保留所选父线。区分普通接管、即时建支和原地继续，修正中断子线的按钮资格 | 归档打开与建支检查、CLI 脚本入口、面板、对应测试和手册 |
| 暂缓项 | 第 30 版已验证按笔滚动的收益边界，本轮不再扩展试验 | 维持完整档和现有固定步三笔滚动，不新增协议、表、索引、开关或后台服务 |

验收围绕一次继续操作展开。恢复必须读到所选线的历史，第一条新输入应与直跑一致。派生后旧后续仍可读，删除中间线后存活线能重开并继续。

## 2. P0 · 从独立来源取得恢复点 ID

严格 v1 项目关闭或省略 `compareCommits` 时，当前 SDK 可能把错线历史传给控制器。当前控制器能拒绝，但已收到分片和安装请求。[旧控制器](https://github.com/linfaxin/GodotAI/tree/2bab0e02)可能直接接受。未发现工作台、CLI 或独立播放器主动混传。

**只改 [session.ts](../../packages/engine/src/playtest/session.ts) 的 `checkpointHistoryPayload`。** 保留原逐笔分支和无历史返回。在现有 8 MiB 校验后、内联或分片前，若未开启逐笔且契约为 v1，调用 [checkpointHistoryError](../../packages/engine/src/playtest/game.ts)。传入实际安装点的 `expectedFrameId`，省略 `strictInitial`，仅提前抛出 `invalid-checkpoint-history`。无需新校验器。

- 直接安装时从所选线的 `frameTarget` 取 ID。先安装较早的恢复点再重演时，从 `recoveryFor` 一起取帧、ID 和历史。例如从 128 重演到 202，安装用 128 的 ID。实测绕过归档，把另一线的 ID 和历史成对传入时，SDK 仍会接受。调用方须独立取 ID，禁止从待验证的历史反推。
- 两侧 ID 不同、只一侧有 ID，或目标有 ID 而历史对象缺少 `coverage`，均拒绝且不自动回退。有效 v1 旧档双侧无 ID 时仍可按位置恢复。严格 v2 仍要求两侧 ID 匹配。未声明与诊断模式不变。
- 无历史、坏 JSON、JSON `null` 和身份无冲突的步号错误仍走历史不足分流。超限沿用原大小错误。实测恰好 8 MiB 的正确历史可安装，等长错线零发送，ASCII 和多字节样本超限 1 字节均被拒绝。

**回归。** 扩展[现有错线测试](../../packages/engine/test/playtest-retained-history.test.mjs)。用需分片的 `[1,2,3,4]` 和 `[99,2,3,4]`，分别关闭和省略逐笔比较，覆盖 `restore`、`restoreState`、`restoreInPlace`。断言错线时零分片、零安装、零提交，原有 Store 与停驻位置不变。正确重试时确认历史确实分片，回看三笔为 1。其余兼容边界用单入口即可。旧引擎和完整试验矩阵不入库。

## 3. D · 两个现有文件覆盖三种错误

| 落点 | 最小场景 | 验收 |
| --- | --- | --- |
| [触点测试](../../packages/engine/test/playtest-touch.test.mjs) | 在现有六种 ID 的脚本接管循环内，保留松手路径。从同一个第 2 帧再恢复一次，沿用原交接参数，首条操作发 `cancel` | 松手点击一次。取消后 `pointers` 为空、`inside` 清空、取消一次、松手和点击均为零 |
| [严格历史测试](../../packages/engine/test/playtest-strict-history.test.mjs) | 复用 `driver`、`archiveOf`、`checkpoint`。v2 dense 变步长直跑四帧，按下于 1,000 ms、推进 96 ms、松开于 1,096 ms、同刻再按。从第 3 帧脚本接管，首按省略输入时间 | 回执继承 1,096 ms。用两次业务回调时间相减得到 96 ms。按下边沿和回调中的 `held` 都确认后才加分，8→16。用 Store 模拟时间计算的动画进度从 96 重置为 0。与直跑第 4 帧一致 |

分别注入取消变松手、首帧传旧 `held`、回调错用模拟时钟三种错误。改动前 24 个相关文件共 404 项每次均通过。改动后第一种使六个触点用例失败，后两种分别使按键用例测得分数 8 和间隔 −904 ms。移除故障后七项均通过。无需新增输入抽象、重复磁盘重开或提交故障注入工具。

## 4. C · 严格滚动档支持从已完成子线派生

[1game 孙线回归](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages/1gamerecord/test/delete-archive-branch.test.ts#L384-L411)覆盖删除中间线和保留孙线。GodotAI 普通档已有多级派生，本次只扩展严格滚动档。原线止于 192，子线从 160 写到 220，用户可从子线的 200 另试一次并保留原来的 201–220。沿用协议 9。子孙线共享原线物理基线、恢复点和可见起点，`branchWindow=0` 继续保留全部后续。

### 4.1 按用户选择保留父链

[archive.ts](../../packages/engine/src/playtest/archive.ts) 打开时允许合法多级链。已有派生线时要求原线完成、物理基线一致、切点可见。只有原线时仍可重开录制中或中断档。中间祖先后来恢复录制或中断，不影响存活线。新建分支时由 `requireForkParent` 检查直属父线已完成，保留原有首写回执识别顺序。

**不可按物理帧归属自动改挂原线。** 在子线 145 写入反馈，从子线和原线分别在 150 建支。两支的 145 帧 ID 与物理所有者完全相同，只有从子线派生的一支继承该反馈和后续补写。重挂后按新父链解释后续反馈。手工命名的分支的 `createdFrom` 仅记录历史出处，恢复使用当前时间线和帧 ID。

### 4.2 入口规则

| 入口 | 预期行为 |
| --- | --- |
| 工作台普通接管到新分支 | 直属父线完成且停点可用才允许。首次写入才建支，此前取消不留空支。可见且身份已确认的初始帧可接管 |
| 面板手工建支、从停帧立即建支并接管 | 选定的正步数帧通过校验后立即建支。取消后不套用普通接管的空支断言。面板第 0 步禁用手工空支，保留 CLI 和归档 API 的现有兼容行为 |
| 工作台“从这里继续” | 原线不可替换。子线录制中、切点之前或第 0 步不可原地继续。线头可追加，独占后缀可替换。后缀共享时需要派生，因此只有已完成的当前线可用 |
| [CLI](../../scripts/playtest-run.mjs) | `branch --input` 改为校验当前父线已完成，仍要求步号至少为 1。离线 `branches create` 及 `--compat` 沿用归档校验。显式截断共享后缀仍报 `E_PLAYTEST_SUFFIX_OCCUPIED` |

[面板](../../apps/playground/src/workbench/playtest-panel.ts)在刷新按钮时使用现有路径摘要。直属子线的切点**大于**所选步时才占用后缀。例中当前子线从 2 写到 4，孙线切在 3。当前线中断时，第 2 步禁用“从这里继续”，第 3 步可替换，第 4 步可追加。当前线完成时第 2 步可自动派生。原型验证三种状态、五个位置。归档在写入时仍做最终检查，无需新增查询。

### 4.3 最小验收与发布顺序

1. **先上读端。** 单独放宽打开检查，验证旧档、孙线档可重开，仍拒绝从子线新建支。旧端拒读孙线档，匹配读端部署后才发布写端。同步修订[严格滚动回归](../../packages/engine/test/playtest-strict-rolling.test.mjs)、[浏览器按钮断言](../../apps/playground/scripts/browser-playtest-continue-test.mjs)和[手册](../playtest.zh-CN.md)的一级限制。
2. **一份 SQLite 样本验证删线与恢复。** 沿用 192／220 步样本，孙线从 200 写到 225。子线、孙线第 201 步分别写 9001 和 201，第 202 步整帧相同。删子线重开，核对孙线 200、202、225 的历史和帧 ID，原线摘要、KV 及可见反馈保持一致。用孙线 202 的 ID 混入旧历史应拒绝，正确重试回看得到 201。原子线 165 和 200 的共享帧 ID 仍有效。用原子线独占的第 202 步 ID 查询孙线时报 `frame_unavailable`。此处只需一个恢复入口，三入口矩阵归 P0。
3. **保留现有事务边界。** 原线和活动线均不可删除。若重挂会扩大私有反馈或诊断的可见范围，返回 `not_ready` 并回滚。重挂后旧写计划失效，活动线不变，导出游标按时间线和帧 ID 保留，所指线或帧被删除时清空。带旧修订的读取拒绝，另一连接修改归档后的旧首写计划报 `E_PLAYTEST_HEAD_CHANGED`。不对同连接无关反馈另加写锁。
4. **分端验收。** 真实 `branch --input` 应输出可重开的副本，源档不变。工作台验证普通接管取消、首写回执丢失及重连。丢失确认时只查原请求，不重发输入。[Worker 历史回执](../../packages/engine/src/playtest/capture-ledger.ts)不代表当前线头或写权。两端须保留旧后续和唯一新支。出现错线、重复首写或反馈越界时暂停新写入，保留兼容读端、源档和构建资产。

## 5. 暂缓项与复核结果

- **固定步按笔滚动。** 维持 `{ commits: 3 }` 的现状，显式 `retain: true` 继续使用完整档。上轮 2,048 步样本每步一笔、保留三笔时仅余 125 帧，每 21 步一笔或保留 128 笔时仍有 2,048 帧。等实际项目出现空间压力再评估，不增加搜索或改变 36,000 步重演限制。
- **其余差距。** 严格变步长滚动及子线独立回收等待长录和容量需求。普通项目独立续玩等待分发需求和匹配站点。扩大试玩范围前须验证加载阶段的存档隔离。嵌套写、点击和渲染诊断沿用现有能力。
- **实测范围。** 隔离副本引擎构建、工作台类型检查通过，以下 GodotAI 测试 762 项通过。1game 对照 33 项通过。真实离线 CLI 的建支、兼容建支、删除副本和重开已通过。界面使用实际事件代码与模拟 DOM。真实浏览器 OPFS、`branch --input` 引擎运行和跨端交接尚未验收。故障注入与专项试验不计入上述总数。

分别在对应仓库根目录运行。GodotAI 项数对应实施副本，当前仓库尚未合入这些改动。

```bash
# GodotAI
(cd packages/engine && npm run build)
(cd apps/playground && npm run typecheck)
node --test --test-concurrency=2 packages/engine/test/*.test.mjs \
  apps/playground/scripts/*playtest*.test.mjs apps/playground/scripts/store-parity-plan.test.mjs

# 1game-engine
(cd packages/1gamerecord && node_modules/.bin/vitest run --minWorkers=1 --maxWorkers=1 \
  test/{delete-archive-branch,writable-replay-live-capture,live-prune-index}.test.ts)
```
