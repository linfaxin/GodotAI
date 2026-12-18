# GodotAI Store 回放对齐 1game · v34 实施方案

**A、B、C 均已实现，正式验证结果见第 7 节。** 本文取代 [v33 的排期](store-replay-alignment-v33.zh-CN.md)。v34 是方案编号，归档格式与公开接口不变。评审基线为 [GodotAI 93cdeb7a](https://github.com/linfaxin/GodotAI/tree/93cdeb7a) 与 [1game f6d7e90b](https://github.com/1GameEngine/1game-engine/tree/f6d7e90b)。

本轮沿用 1game [续玩测试](https://github.com/1GameEngine/1game-engine/blob/f6d7e90b/apps/cli-demos/game-2048/test/gameplay.contract.spec.ts)的验证方法，比较连续运行与恢复后的第一笔业务结果。目标是拒绝有证据的错线历史、解释接管失败，并证明用户重选帧后能继续游戏。

## 1. 范围与分工

| 项目 | 改动位置 | 交付条件 |
| --- | --- | --- |
| A · 恢复身份 | 引擎现有读档、发送、安装逻辑 | 新载荷携带已有帧 ID，配合新版 SDK 或控制器拒绝已知冲突，保留旧档读取 |
| B · 失败提示 | 工作台两个按钮共用的接管路径 | 只解释已确认的历史不足，保留宿主、立即建支和未知结果的原语义 |
| C · 续玩回归 | 既有严格历史测试与试玩手册 | 11 步复现拒绝、重试、真实写入、独享 KV 和 SQLite 重开 |

三项可独立验收。无需增加公开接口、命令、存储字段、缓存或通用测试框架。不改历史裁剪、存档初始化顺序、写入授权和播放器核准范围。

**相对 v33 的修订。** 四个独立评审分别核对新旧组合、面板调用链、测试长度与 KV 边界。A 区分拒绝发生在发送前还是安装前，补上超限错误优先级。B 把提示限定到面板来源，避免改变另外两个调用方。C 从 605 步缩至 11 步，合并私有绑定正例。旧的 600 步边界实验保留在 [v32 附录](store-replay-alignment-v32.zh-CN.md)，不重复入库。

## 2. A · 恢复点与历史身份

### 2.1 读取、发送与安装

1. [archive.ts](../../packages/engine/src/playtest/archive.ts) 的 `checkpointHistoryPages` 使用 `idAt(ownerPath, at.step)` 获取物理帧 ID。诊断或未声明模式有 ID 时，在历史 JSON 内只带 `coverage: { toFrameId }`，无 ID 保留原形。严格模式保留完整覆盖信息。沿用当前 UTF-8 预算循环，禁止算完长度后再拼接字段。诊断模式不补 `fromStep`，避免误触发初始历史安装逻辑。
2. [session.ts](../../packages/engine/src/playtest/session.ts) 的 `checkpointHistoryPayload` 在大小检查后、内联或首片发送前复用 `checkpointHistoryError`。覆盖 v1、v2 省略或关闭逐笔比较的路径。`restore`、`restoreState`、`restoreInPlace` 共用此处。显式逐笔比较继续执行原有完整校验。
3. [game.ts](../../packages/engine/src/playtest/game.ts) 的 `checkpointHistoryError` 在非严格早退前核对身份。独立目标 ID 和载荷 ID 均存在且不同才报 `invalid-checkpoint-history`。直达控制器的命令也须先限制长度与实际字节数，再解析。分片沿用原有组装和完整性检查。超限、坏 JSON 和空值保持原分流，不能抢先改报身份错误。

[store-history.ts](../../packages/engine/src/playtest/store-history.ts) 统一检查历史的 UTF-8 大小并解析 JSON。SDK 和控制器各自校验，单条消息在每端最多解析一次。控制器将解析结果直接交给 Store 安装，不跨请求缓存。仅当 UTF-16 长度和字符范围不足以证明载荷在预算内时才计算完整的 UTF-8 字节数。

`expectedFrameId` 必须来自所选归档同一修订的 `frameTarget` 或 `recoveryFor`。从第 128 步重演至第 202 步时，安装核对 128，停帧核对 202。共享前缀按物理帧判断，路径成员和父链写权仍由归档判断。禁止从待安装历史反推目标 ID。

### 2.2 混合版本的保证范围

下表仅针对非严格、目标 ID 独立且所给历史来自另一条线的情况。新旧指是否包含 A 的相应改动。读端指生成本次历史载荷的代码，旧磁盘归档有帧 ID 时，新读端也能附带该 ID。

| 历史载荷 | SDK | 控制器 | 实测预期 |
| --- | --- | --- | --- |
| 有 ID | 新 | 新或旧 | 发送前拒绝，零历史分片、零安装命令 |
| 有 ID | 旧 | 新 | 命令可能已发送，安装前拒绝，Store 与停帧不动 |
| 有 ID | 旧 | 旧 | 无冲突保护 |
| 缺 ID | 任意 | 任意 | 沿用诊断兼容，无法证明身份 |

缺少独立目标 ID、没有历史参数、两侧同时取错时，不承诺识别错线。严格 v1 的既有双侧无 ID 例外与严格 v2 的双侧匹配要求不变。诊断载荷显式开启 `compareCommits` 时，仅有相同 ID 不能证明完整历史，仍应报历史不足。若 ID 冲突，报身份错误并停止，禁止自动回退掩盖冲突。

### 2.3 必要回归

- 扩展[错线测试](../../packages/engine/test/playtest-retained-history.test.mjs)。两条线分别写 `[1,2,3,4]` 和 `[99,2,3,4]`。从实际归档读取，禁止在测试内手填要验证的 ID。参数化覆盖 v1/v2、诊断/未声明、内联/分片及三个入口。用 `restoreState` 验证显式关闭逐笔比较，其余入口验证省略该选项。拒绝后原状态不变，正确重试回看三笔为 1。
- 加一个控制器直接命令用例，验证合法大小的错线被拒。另在 v1 诊断模式给合法 JSON 追加空白至超过 8 MiB 并传错误目标 ID，沿用旧控制器的 `checkpoint-failed`，不能先解析成 `invalid-checkpoint-history`。
- 复用[归档容量测试](../../packages/engine/test/playtest-archive-storage.test.mjs)。多字节载荷恰好 8 MiB 仍可用，多 1 字节按原规则裁剪。回执字节数准确，目标 ID 和末态保留。旧无 ID、合法共享前缀与显式逐笔比较保留代表用例。混合版本用发版抽查，不把旧引擎副本纳入测试仓库。

## 3. B · 只改面板显示

[playtest-panel.ts](../../apps/playground/src/workbench/playtest-panel.ts) 的 `startTakeover` 也服务于宿主续玩和已经落盘的立即建支。直接替换共用错误文案会改变宿主的 `error.message` 与已建支的 `ready: false, reason`。

**实现。** 在现有局部选项中加一个可选的 `fromPanel?: true`，只由 `takeOver` 对应的“接管”和“从这里继续”传入。保持已有运行所有者、未取得捕获 ID、未收新帧等检查。等 `current.end('takeover-rejected')` 和 `target.finished` 完成后，仅当来自面板、步号大于零且明确收到 `checkpoint-history-insufficient` 时，替换中文提示前缀，保留 `not_ready` 和原始原因。

> 当前帧的历史不足，无法接管。请重新选帧。 · checkpoint-history-insufficient

不要解析已经拼接的错误字符串。第 0 步、恢复安装失败、取消、超时、写入结果未知以及其他调用方保持原流程。不增加按钮预检，不把 `verify-parked-fork` 复用为接管授权。待处理触点和完整录制步数上限均存在建支检查与接管结论相反的场景。

**验收。** 在[面板控制脚本](../../apps/playground/scripts/browser-playtest-panel-control-test.mjs)的严格测试中独立录制第 4 节短场景，保留原每步写入的夹具和断言。以 v1 从开局重演至第 7 步，确认未从检查点快跳。分别触发两个按钮，测试“从这里继续”时接受替换确认。每次等待本次提示出现且停帧按钮恢复可用，再检查无首写、分支数与原线尾帧 ID 不变。第二次操作前重新定位清除旧提示。用同一归档通过宿主请求接管，核对原错误码和原始消息。重选第 10 步接管成功，旧提示消失。定位可能记录观测，不比较整个数据库文件。

## 4. C · 用 11 步验证续玩

在[严格历史测试](../../packages/engine/test/playtest-strict-history.test.mjs)复用[现有夹具](../../packages/engine/test/fixtures/strict-history.mjs)的 `record`、`driver` 和临时 SQLite 文件。选择 v2 dense，固定 60 Hz，`maxHistoryDuration: 100` 毫秒，`historyRequirement: { commits: 3 }`，`storage: true`。第 3 节面板用 v1 严格模式复现同一时序，按模拟步推进，避免插入仅有输入的额外步。两端沿用各自的测试设施。

先连续录制原线至第 11 步，记下末帧、帧 ID 和 `timelineDigest('original', 11)`。分别用新实例从头重演至第 7、10 步，等到 `parked` 后发送真实的手动 `takeover`，开启逐笔比较。每次运行都新建私有 `storageBinding`，从 `{ score: 0 }` 开始。

| 模拟步 | 玩法动作 | 必须观察到的结果 |
| --- | --- | --- |
| 1 | 从 0 写入 `count = 4` | 一次有效提交即可 |
| 2–7 | 空闲，不写 Store | 第 7 步到达窗口边界，只保留基线 `[4]`。可停帧，接管报 `checkpoint-history-insufficient`。没有首写，归档只有原线 |
| 8–10 | 依次写入 8、9、10 | 第 10 步保留 `[4,8,9,10]`，接管通过。此时原线 KV 为 4，重演实例仍为 0 |
| 11 | 先回看三笔得到 `x`，再写 `count = 1000 + x` 和 KV `score = x` | 原线与接管后首帧均为 `count = 1004`、`score = 4`，两份 Store 和 KV 分别深比较一致。原线绑定未受分支写入影响 |

`x` 必须取自 `history.getFrameInfoAt(history.getCurrentFrameIndex() - 3).state.count`。缺帧直接判失败。第一步写入 4 与最后一步读到 4 分属两次操作，不能用常量代替回看。评审另试过把首值改为 1，结果相应变成 1001 和 1。首值改为 8 时，第 8 步写相同值不产生提交，第 10 步只剩三项，实际接管仍被拒。保留主例即可。

将实际捕获的首帧交给 `forkAndAppendFirst`，父线为 `original`，父步为 10，传入原线第 10 步的帧 ID。完成子线、关闭数据库并从同一文件重开。检查原线摘要未变，子线第 11 步帧 ID 与原线不同，读出的 Store 和 KV 仍与上表一致。区分两条线要靠帧 ID，业务数值在此例中理应相同。

[试玩手册](../playtest.zh-CN.md)只补充一处说明。每个运行独享绑定，`seed-storage` 不会重跑构造器。依赖归档值的派生状态应在注入后计算或从恢复状态重建。沿用已有玩家存档隔离测试，不另建 KV 场景，不调整启动顺序。

## 5. 实施前的四个子会话评审

| 评审方向 | 复核结果 | 对本版的影响 |
| --- | --- | --- |
| 新旧兼容 | 32 个组合中，旧读端的 16 个缺少 ID。新读端配旧 SDK 和旧控制器的 4 个未拦截，其余 8 个发送前拒绝、4 个安装前拒绝 | 以载荷和实际校验路径声明保护范围，补共享前缀与显式比较用例 |
| 工作台 | 同一失败处理还会返回宿主异常或建支后的未就绪原因。建支预检与真实接管可能给出相反结论 | 保留真实命令，只限定两处界面入口。评审阶段尚未验证真实页面 |
| 测试规模 | v1、v2 均能在 11 步复现历史不足及重选成功。长场景里同刻多笔、空闲边界已有独立测试 | 入库一个 v2 引擎主例，面板沿用 v1。取消 605 步常规用例 |
| 私有存档 | 现有 6 项相关回归通过。独享绑定可与 SQLite 首写重开合测 | 合并 KV 正例，保留现有独立播放器对玩家存档的验证 |

**主评审复核。** 在临时源码副本验证 A、B，完成引擎构建和工作台类型检查。下节第一组已有测试 **770 项通过，0 失败**。另有 **21 组临时测试通过**，覆盖三种恢复入口、内联和分片、版本组合、多级共享前缀、显式比较、容量与短场景。容量样本在 8,388,608 字节时保留 321 条，多 1 字节裁至 320 条。另行直发超限命令时，初版原型误报身份冲突，加入解析前大小限制后恢复原来的 `checkpoint-failed`。

这些结果验证了实现可行性。混用检查在模块级进行，未运行新旧发布包组合。评审时缓存站点缺少相应试玩模板与核准文件，后续已从源码构建。临时探针无需整体入库，各节列出的验收用例随正式改动提交。

## 6. 执行与放行

从 GodotAI 根目录执行。新增断言已收录在原有测试文件中。

```bash
set -eu
(cd packages/engine && npm run build)
(cd apps/playground && npm run typecheck)
node --test --test-concurrency=2 packages/engine/test/*.test.mjs \
  apps/playground/scripts/*playtest*.test.mjs apps/playground/scripts/store-parity-plan.test.mjs
```

真实入口需要与提交匹配的 Full/debug 站点和独立输出目录。面板脚本在严格模式下执行第 3 节断言。短场景录制使用单独的临时目录，结束后清理。复用主录制时可在原面板命令添加 `--archive "$OUT/panel/parent.godotrecord"`。独立播放器脚本检查受支持的 pointer 续玩，核对存档槽 8 → 13 → 15、IndexedDB 900、localStorage 800 和原档未变。该脚本只验证正常路径，错线拒绝由 A 的测试负责。

```bash
set -eu
: "${SITE:?需要 Full/debug 站点}" "${OUT:?需要新证据目录}"
node apps/playground/scripts/browser-playtest-panel-control-test.mjs \
  --refresh --strict --site "$SITE" --out "$OUT/panel"
node apps/playground/scripts/browser-playtest-continuation-test.mjs \
  --site "$SITE" --out "$OUT/player"
```

- **发布兼容性。** 沿用 [v31 多级分支读端顺序](store-replay-alignment-v31.zh-CN.md)。按第 2 节核对实际分发的新旧构建组合，独立验证受支持的播放器。Web/Native 严格交接沿用既有发布流程。
- **暂停与回退。** 若承诺保护的组合仍能安装冲突历史、旧档误拒、严格校验放宽、玩家存档污染或原线改写，阻止受影响版本发布，保留样本，必要时暂停相应写入并退回已验证且可读现有归档的组合。仅界面异常则单独撤回 B。无需迁移归档或新设开关。

## 7. 正式实现与验收结果

本次从当前源码构建引擎和 React SDK，完成工作台类型检查，并用 Full/debug Web 站点、Chromium 154 和本地 GodotJS 4.6.1 验证。合并 27 个重复子用例后，第 6 节 Node 测试共 **803 项通过，0 失败，0 跳过**。下表中的专项验收与这组测试分别记录。

| 范围 | 实测结果 |
| --- | --- |
| A · 身份校验 | 正确历史可重试，错线拒绝发生在发送前或安装前。8 MiB 与多 1 字节分别保留 321、320 条。使用基线 93cdeb7a 编译旧模块，与当前源码组合验证第 2 节的 32 种情况 |
| B · 工作台 | 严格面板脚本在真实页面验证两个按钮第 7 步均被拒绝，没有首写或新分支，原线末帧 ID 不变。宿主仍返回原始消息与 `not_ready`，重选第 10 步成功接管。同目录复用主录制重跑通过，主录制和已有短场景文件的 SHA-256 均未变化，临时目录已清理 |
| C · 续玩 | 11 步 SQLite 回归通过。回看三笔得到 4，首写为 1004，KV 为 4，重开后原线摘要不变且两条线末帧身份不同 |
| 独立播放器 | pointer 续玩存档槽写至 15，IndexedDB 保留 900，localStorage 保留 800，源文件摘要不变 |
| Web 与 Native | 129 笔提交双向交接结果均为 126。以任一端为起点，v2 检查点恢复和输入前缀重演共四组往返均通过，Store 和 KV 同步为 1 → 127 → 1 → 127。浏览器 OPFS 导入导出后再次核对分支和源档 |

复跑交接测试时，`GODOT` 指向启用 GodotJS 的原生可执行文件。此次仅验证本地构建和新旧模块组合，未分发版本或执行线上升级。

```bash
node apps/playground/scripts/browser-playtest-store-handoff-test.mjs \
  --site "$SITE" --godot "$GODOT" --backend both --commits 129 --out "$OUT/handoff"
```
