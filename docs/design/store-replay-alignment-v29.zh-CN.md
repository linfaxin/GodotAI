# GodotAI Store 回放对齐 1game · 第 29 版实施方案

**首批四项可以全部启动，只有两项可直接进入常规合入流程。** 先补 v1 身份预检和两个玩法测试。多级分支先做读端与受控写入验证，固定步滚动只在归档副本试验。暂不默认写出孙线档，也不扩大真实数据删除范围。

本版替代[第 28 版](store-replay-alignment-v28.zh-CN.md)的待办。评审基线为 GodotAI 本地 `eeaf188d`（含三入口修复 `b2cbc9a1`），旧控制器取自 [2bab0e02](https://github.com/linfaxin/GodotAI/tree/2bab0e02)，对照 [1game 8bc5fb5b](https://github.com/1GameEngine/1game-engine/tree/8bc5fb5b)。五个子会话分别检查兼容、玩法、分支、裁剪和范围，主会话组合验证。以下原型均在临时副本或内存中运行。本次提交只更新方案。

## 1. 首批交付与修订

[1game 的活动路径测试](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages/1gamerecord/test/writable-replay-live-capture.test.ts#L231-L433)覆盖按模拟时间回收、导出重开、保留旁支和分支单独指定录制窗口。GodotAI 已有严格固定步三笔滚动和一级分支。本轮优先补多级续玩和恢复正确性，仍有严格变步长滚动、子线独立回收和普通项目独立试玩三项差距。

| 项目 | 本版交付 | 相对第 28 版的关键修订 | 结束条件 |
| --- | --- | --- | --- |
| P0 恢复身份 | 一处 SDK 预检，扩展现有回归 | 区分缺少身份与没有历史，明确旧控制器错误变化 | 三入口错线零分片、零安装，正确重试成功 |
| D 续玩 | 一个测试文件、两个动作 | 分开输入时钟与模拟时钟，删去固定加分、固定进度 | 正常通过，注入回调时钟错误时两例均失败 |
| C 多级分支 | 归档读端先行，分开验证建支入口 | 只在建支时检查当前父线完成，重开允许中间线继续录制 | 旧档可读，新读端重开、接管、删除安全，读端已部署方可开放写入 |
| A 固定步滚动 | 仅验证显式按笔保留的原线副本 | 取消新增计数 SQL、256 帧阈值、放宽时间比较和额外索引 | 安全保留前缀，证明适用场景的空间收益后另评真实裁剪 |

共同目标是同一构建关库重开后，从选中帧做下一次操作，结果与直跑相同，原线仍可读。沿用现有帧 ID、修订、事务、历史回执和错误码。无需新增协议、表、服务或项目模板。

## 2. P0 · 旧控制器也要在上传历史前拦住错线

[现有三入口测试](../../packages/engine/test/playtest-retained-history.test.mjs)已覆盖严格 v2。剩余风险出现在 SDK 调用者把另一线的历史与选中帧混传，严格 v1 且 `compareCommits` 为 false 或省略。旧控制器会接受相同末值 4 的另一线，向前回看三笔得到 99，正确值为 1。当前控制器能拒绝，但大历史已传输，直接恢复失败后可能关闭会话。尚未发现工作台自行混传。

只改 [session.ts](../../packages/engine/src/playtest/session.ts) 的 `checkpointHistoryPayload`。保留现有逐笔分支。未启用逐笔、契约为 v1 且提供了历史时，复用 [checkpointHistoryError](../../packages/engine/src/playtest/game.ts)，把实际安装的检查点 ID 作为 `expectedFrameId`，它可能早于用户最终选中的目标帧。此分支不传 `strictInitial`，从而跳过未声明及诊断模式。只将身份错误提前转为 `PlaytestCommandRejected('invalid-checkpoint-history')`。无需强开逐笔比较或复制旧引擎。

| 严格 v1 输入 | 预期 |
| --- | --- |
| 两侧 ID 不同、只有一侧有 ID，或已有目标 ID 且可解析的历史缺整个 `coverage` | 身份错误，停止且不自动回退。最后一种在旧控制器上原会报历史不足 |
| 双侧均无 ID，历史有效 | 保留按位置恢复的旧档兼容。严格 v2 仍要求两个 ID 匹配 |
| 无历史、坏 JSON，或身份无冲突但步号不符 | 沿用历史不足处理及原有回退规则，不承诺安装失败后能在同一会话重试 |

新旧控制器各对照 270 组，简化预检与上版原型结果相同。正式用例只把 `[1,2,3,4]` 和 `[99,2,3,4]` 构造成需分片的大历史，在 `restore`、`restoreState`、`restoreInPlace` 各测逐笔关闭和省略。断言不发分片、安装或提交命令，Store 与已有停驻位置不变，重试正确历史后读回 1。单侧 ID、无 ID、缺覆盖和无历史用一个入口补边界即可。

## 3. D · 让两个玩法样例能发现真实差异

复用 [strict-history.mjs](../../packages/engine/test/fixtures/strict-history.mjs) 的驱动、SQLite 归档和检查点。使用 v2 dense 完整档，开启 `inputFrames`、`variableDelta` 与 `applyInput`。模拟时间从 0 开始，输入从 1,000 ms 开始。直跑写明时刻，重开恢复后以 `inputHandoff: 'script'` 接管，首条输入省略 `inputTimeMs`，验证继承的时刻和业务回调。首写建支，再次重开，比较共享帧 ID、独立后缀 ID、原线及分支状态。

- [持有触点](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/apps/cli-demos/breakout/test/gameplay.contract.spec.ts)。开启 `pointers: true`。触点 7 按下，推进 16 ms 后停驻，此时输入时间为 1,016 ms，模拟时间为 16 ms。分别松手和取消，均清空持有。松手生效一次，按回调时间算出的持有时长为 16 ms。取消时不触发发射。
- [打断动画](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/apps/cli-demos/game-2048/test/gameplay.contract.spec.ts)。四格从 `[2,2,2,2]` 合并到 `[4,4,0,0]`，第一次松键时停驻，输入时间为 1,096 ms，模拟时间为 96 ms。恢复后同刻再按，合并到 `[8,0,0,0]`，用两次 `applyInput` 收到的按下时刻相减得到 96 ms，分数 8→16，版本 1→2。再推进 96 ms 后松键。用 Store 模拟时间减动画起点，进度应为 0、96、96。

**区分力验证。** 临时把变步长接管的 `applyInput` 时间替换为模拟时间，保持归档回执正确。现有八个文件共 141 项及上版两个样例均通过。新版两例分别测得 −984 和 −904 ms，均按预期失败，撤掉故障后均通过。无需提交故障注入工具、另建游戏或增加跨端全组合测试。

## 4. C · 只扩展共享原线窗口的多级派生

严格滚动的子孙线继承原线的物理基线 P、独立恢复点 R 和首个可见帧 V，保留自身全部后续。GodotAI 的 `branchWindow=0` 表示不裁剪后续帧。1game 的 `captureWindowTickedMs=0` 表示后续帧不写入归档，两个参数不能照搬。沿用现有路径与后缀保护。[1game 的前缀回收](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages/1gamerecord/src/player/replay/prefix-detach.ts#L30-L42)也会在根共享时停止。没有实际容量证据前，暂缓子线独立裁剪。

1. **先改读端。** [archive.ts](../../packages/engine/src/playtest/archive.ts) 的打开校验允许合法多级父链。已有派生线时要求原线完成、切点可见、物理基线一致。只有原线时仍允许录制中和中断档重开。已建孙线后，中间线可继续写入。原型中将其从完成改为 `recording` 再到 `interrupted`，两次均能重开并通过 `validatePortable`。若强制所有祖先一直完成，这两份档都会被误拒。
2. **再改写端。** `requireForkParent` 要求当前父线已完成。同步调整 [CLI](../../scripts/playtest-run.mjs) 的 `branch --input` 和[工作台](../../apps/playground/src/workbench/playtest-panel.ts)的 `canBranch`。保留原线不可替换，面板对所有严格线禁用第 0 步手动建支。接管首写和显式建支沿用各自语义。`branches create`、`--compat` 已委托归档判断，无需重复校验。无需改驱动或 Worker。
3. **验证后才开放。** 老读端拒读孙线档，先部署可读版本。临时 CLI 已验证完成父线可手动派生，录制中和中断父线被拒。`branch --input` 仅验证进入脚本校验，仍需跑真实 CLI 和工作台接管。覆盖取消不建支、首写回执丢失后查证且仅一支、过期修订拒绝、重开读取。

写端启用时同步更新[严格滚动测试](../../packages/engine/test/playtest-strict-rolling.test.mjs)中的两条孙线拒绝断言。`createBranch` 与 `forkAndAppendFirst` 分用不同分支名，完成父线可派生，录制中或中断时拒绝。保留原线不可替换和子线不可滚动的断言，更新[手册](../playtest.zh-CN.md)的一级分支限制。

保留两项破坏性操作的回归。切点跨继承区与自有后缀，删旁支和中间线后逐帧 ID、Store、KV、反馈与原线摘要不变，允许所有者改变。若重挂会扩大私有反馈或诊断可见性，返回 `not_ready` 并回滚。共享后缀上的继续操作应派生，显式截断仍报 `E_PLAYTEST_SUFFIX_OCCUPIED`。

## 5. A · 固定步只验证能安全回收的部分

副本仅扩展 v2 dense、固定步、正 Store 保留时长、支持检查点接管与保留的 `{ commits: N, retain: true }`。保留现有合法 N 和原 `{ commits: 3 }` 语义。完整档的 `stepLimit` 必须维持旧判断。直接扩大 `supportsStrictPlaytestRetention` 会让原可读的 36,001 步完整档在重开时失败。此例由归档 API 构造，不改变录制端步数上限。

**保留现有选择算法。** 从 V 的严格历史回执取候选物理基线，整帧保留。由现有 `recoveryCheckpoint` 按固定步时间查找 R，维持时间相等、覆盖起点等于候选基线和 `strictCheckpoint` 完整校验。只在基线前移、新基线早于 R、R 不晚于 V 且原有安全条件全部满足时回收独占前缀。R 等于 V 时可直接安装 V，若需重演 V 本身的输入仍须更早的起点。证据不足、手势未闭合或共享依赖阻止回收时保留原有前缀，已裁剪过就沿用旧基线。不得把 V 直接当成 R。

**组合验证。** 60 Hz，Store 1 秒，可见窗口 64 步，按 64 步一批，第 320 步关库重开，录至 384 步再重开。V=320，提交值等于步号。在 V 接管按键创建子线，重开后在子线 321 步接管松键创建孙线。删除中间线前后均重开，核对三帧 ID、原线摘要、KV，并从 R 或开局重演到孙线 322。六组通过，绘制回执由测试驱动模拟。

| 写入分布 | N | 实际保留的 P | 重演起点 | 回看 N 笔的 KV |
| --- | ---: | ---: | ---: | ---: |
| 每步一笔 | 3 | 260 | 320 | 317 |
| 前 240 步每步一笔，之后在 21 的倍数步提交 | 3 | 196 | 256 | 252 |
| 每 21 步一笔 | 3 | 0 | 开局 | 252 |
| 每 98 步一笔 | 3 | 0 | 开局 | 0 |
| 每步一笔 | 61 | 0 | 开局 | 259 |
| 每步一笔 | 128 | 0 | 开局 | 192 |

在先密后疏的样本中，故意用目标帧 320 的 ID 安装恢复点 256，结果在分片前被拒绝。同一会话改用 256 的 ID 即可恢复，再重演至 320。将这一步合并到该用例，避免把目标帧 ID 与恢复点 ID 混用。

**明确代价。** 上版额外计数可使每 21 步一笔的样本裁到 P=252、R=315。本版保留开局，仍可读回 252。单独在归档层验证同帧 8+2 笔（步 256 和 319）仍可取 P=256、R=316，R 与 V 的基线下标为 4、6。N=8,191 每步写到 8,320 步，V=8,256 时历史 8,192 条完整，未裁剪。不能承诺文件大小有界，也不能假设超过 36,000 步时 `prepare` 总能从头重演。

**真实删除仍待验证。** 复用[严格滚动测试](../../packages/engine/test/playtest-strict-rolling.test.mjs)，正式保留密转疏和同帧多笔两个关键回归。用同一输入对比完整档与副本的占用页数、每批开销和恢复时间。补长档无可用起点、浏览器 Worker 重开、过期修订、磁盘满事务回滚和最后确认帧复核。若实际样档需要稳定回收稀疏历史，或不能安全恢复长档，维持原准入，单独评估候选搜索。

## 6. 首批之外与放行顺序

| 移出首批 | 现有能力和重启条件 |
| --- | --- |
| B 严格变步长滚动 | 非严格诊断档 384 步、窗口为 64 个 60 Hz 标准 tick（约 1,066.7 ms），步长 10、20、100 ms 实测 V 为 278、331、374。严格三笔均被拒。严格变步长项目继续使用完整档。出现真实长录需求后，再验证毫秒边界、同刻输入、检查点和重开续写 |
| E 独立播放器与通用试玩 | [1game 零录制窗口](https://github.com/1GameEngine/1game-engine/blob/8bc5fb5b/packages/1gamerecord/test/headless-player-kv.test.ts#L214-L270)允许派生，实时 KV 43，导出仍为 42。它只证明后续状态未写入归档。GodotAI 保留现有[项目核准](../../apps/playground/src/playtest-approval.ts)范围。明确独立分发需求后才做 Coin 匹配站点。扩大隔离试玩前须证明项目加载前就没有真实存档访问 |
| P2 兼容与诊断 | 嵌套写与模板点击已有测试，重复默认探针可用 `--check-render --render-props props.json` 指定唯一列表。遇实际项目阻塞再修，不加兼容层或通用追踪 |

先合 P0 和 D。C 的读端独立合入，随后在副本验证写端。A 与 C 同改归档文件，分别提交，合并验证至少保留密转疏一例。各自放行，互不要求同步发布。若出现错线、丢笔、重复首写或隐私范围扩大，停止对应写入，保留可读版本、源档及构建资产。已删除的前缀无法通过回退代码找回。

## 7. 复核命令与证据范围

以下命令在各自已构建的仓库根目录执行。GodotAI 759 项通过，1game 本轮选取的 29 项通过。原型和故障注入不计入基线。真实浏览器、OPFS、Web 与 Native 跨端及完整脚本建支尚未验收。以下基线不会启用原型能力。

```bash
# GodotAI
node --test --test-concurrency=2 packages/engine/test/*.test.mjs \
  apps/playground/scripts/*playtest*.test.mjs apps/playground/scripts/store-parity-plan.test.mjs

# 1game-engine
(cd packages/1gamerecord && node_modules/.bin/vitest run --minWorkers=1 --maxWorkers=1 \
  test/{writable-replay-live-capture,live-prune-index,headless-player-kv}.test.ts)
for demo in breakout game-2048; do
  (cd "apps/cli-demos/$demo" && node_modules/.bin/vitest run test/gameplay.contract.spec.ts)
done
```
