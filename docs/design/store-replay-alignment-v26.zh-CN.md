# GodotAI Store 回放对齐 1game · 第 26 版实施方案

**首批实施范围。** 完整档按笔保留、普通项目接管和容量、位置、嵌套写回归已落地。按笔保留默认关闭。严格滚动只在副本验证，未扩大真实文件的删除范围。实施结果和复跑命令见第 6 节。

本版接续[第 22 版交付记录](store-replay-alignment-v22.zh-CN.md)，汇总第 23 至 25 版的评审结论。重新拉取并核对的主线为 [GodotAI 7b1fde32](https://github.com/linfaxin/GodotAI/tree/7b1fde32) 和 [1game 77a00bbe](https://github.com/1GameEngine/1game-engine/tree/77a00bbe)。现行能力见[试玩手册](../playtest.zh-CN.md)。新增声明沿用 v2 与 v9，无需迁移旧档。

**关键修订。** 第 23 至 25 版逐步将首批范围收敛到完整档和普通项目接管，保留现有协议、容量限制与诊断机制。第 26 版补上同终值错线、零时长和片段恢复的判定，改用副本验证滚动裁剪，纠正低频写入不能裁剪的归因。容量新增用例由三个缩为一个。普通项目同时验证工作台按键和双向跨端交接。

## 1. 交付目标与分工

玩家回到一局游戏的旧帧，空闲一段时间后仍能按玩法要求回看过去 N 笔。接管后的下一次操作应与相同构建直跑一致。第一次新输入成功提交才建支。取消不留空支。重开后两条线各自保留正确的输入、分数、KV、随机状态、定时器和帧反馈。

| 首批工作 | 开工范围 | 完成条件 |
|---|---|---|
| A · 引擎与归档 | 完整档显式保留 N 笔，补时长与目标帧校验 | 第 2 节边界、错线拒绝、片段、旧档回归通过 |
| D/E · 工作台与普通项目 | 先用已有 v2 跑短局，接入独立项目入口，准备匹配的 Web 站点。与 A 并行 | 用 A 跑第 3 节长空闲样例，双端双向交接后重开复核 |
| F/G/I · 回归 | F 增一个容量用例，I 补普通重入负例，G 复跑已有测试 | 不改上限、界面、播放位置或提交语义 |

**B1 已完成副本验证。** 不单独发布新增滚动读端。J1 移出首批，只有容器断言确实难定位时才改一处反馈文字。

**对标边界。** 对照 1game 的[按提交裁剪](https://github.com/1GameEngine/1game-engine/blob/77a00bbe/packages/game-store/src/create-game-store.ts#L367-L425)、[从完整快照恢复](https://github.com/1GameEngine/1game-engine/blob/77a00bbe/packages/1gamerecord/src/archive/shared/journal-restore.ts#L161-L187)和[当前线分支](https://github.com/1GameEngine/1game-engine/blob/77a00bbe/packages/1gamerecord/src/player/replay/session-branches.ts#L74-L125)，验收以可执行的下一步为准。1game 空闲时可能保留旧提交，下一笔写入后冷开也可能只剩一条。持续保留 N 笔是 GodotAI 给明确依赖历史查询的项目提供的保证。仅需要一个旧分数的玩法可继续把它存在状态中，无需升级。

## 2. A · 完整档历史恢复

### 2.1 最小实现

沿用 v2、v9、dense 和现有写事务。仅为完整档增加下列历史声明，原有单键声明 `{ commits: 3 }` 仍只检查接管资格。旧读端会拒绝新双键声明。保留旧版、durationMs、full 和 diagnostic 的行为。

```ts
// 新增的可选契约片段，其他项目字段照旧
{
  version: 2,
  archiveProtocol: 9,
  storeHistoryMode: 'dense',
  historyRequirement: { commits: 3, retain: true }
}
```

| 改动位置 | 实施规则 |
|---|---|
| [game.ts](../../packages/engine/src/playtest/game.ts) | 共用一个识别函数，检查恰有 commits 和 retain 两个自有、可序列化字段，retain 严格为 true，N 为 1–8,191 的整数。继承字段不能激活新策略。沿用现有检查点能力校验。拒绝所有新增 retain 与滚动的组合，包括 N=3 |
| [archive.ts](../../packages/engine/src/playtest/archive.ts) 和 [session.ts](../../packages/engine/src/playtest/session.ts) | 新录制从 describe 取得 storeHistoryDurationMs。新声明建档和打开都要求有限非负数，已有档续写前驱动声明及时长必须一致，在注入 KV 前拒绝不匹配。允许完整档时长为 0。旧档缺省时长沿用旧规则 |
| [store-history.ts](../../packages/engine/src/playtest/store-history.ts) | 复用 firstRetainedHistoryIndex。时间规则的基线与 `max(0, cursor - N)` 取更早者，再将起点限制在最近 8,192 条内。在线结算、直装预检、安装及再次结算共用这个规则 |
| 归档反向读取 | 复用 checkpointHistoryPages，从目标回扫到同时满足时间基线和 N+1 条真实历史，或抵达真实初值。按提交计数，空帧、仅 KV 和同帧多笔分别处理。新策略中保留期等于当前模拟时长时，截止点为 0，沿用固定步取整。旧策略不动 |

**为何要处理等号。** 模拟时间停在 0，状态带 24,000 个字符，400 个纯输入帧各写一笔，N=3、保留期 0。第 25 版原型返回 347 条、8,385,900 字节并报告字节不足。修正后返回 4 条、120,672 字节，两者安装后都是 397–400。只改反扫边界，无需缓存或索引。

### 2.2 在安装前判定是否可以恢复

1. **成对读取。** 在同一归档修订上，按同一时间线、步号和稳定帧 ID 取得目标与历史。恢复起点早于用户所选帧时，一次读取恢复起点的帧和 ID。复用 frameTarget、checkpointStoreHistoryReceipt 和现有修订校验。将已有目标 ID 传入检查点预检，在解析历史时核对 coverage.toFrameId，直装和原地恢复共用。新策略的归档调用方须传入已验证的身份，无法确认时不得直装。无需为裸帧另造 ID。
2. **按实际可读窗口判断。** 真实开局以来不足 N 笔时可接管，越界查询返回 undefined。回执为 partial 时，检查裁去的部分是否仍在玩法需要的窗口内。仅因 entry_limit 丢掉自然窗口外的旧笔，可在完整性检查通过后安装。缺少必要基线、笔序、提交或所需字节时不得安装。保留已有缺口、合成基线和严格提交比较。
3. **失败分流。** 已知没有安装、仅历史不足且有可信前缀时，可以从头重演。身份错误、发现重演差异或写入状态未知时立即停止，先查证原目标与提交结果。不能自动重复发送输入。执行证据不足时保留可安全查看的数据。
4. **片段沿用现有接口。** 可见区历史不足时，带前缀的片段可以从隐藏前缀重演。前缀不自动赋予直装资格。缺少必要历史又未选择前缀的可执行片段应拒绝导出。保留原帧 ID、时长与策略，不扩大独立播放器的片段接管权限。

**错线反例。** 同一步两支分别提交 [1,2,3,4] 和 [99,2,3,4]，末值都是 4。直接调用 SDK，故意把第一支的目标和第二支的历史交给恢复接口，第 25 版原型会让下一次得分和 KV 变为 99。加入 ID 核对后在发送安装命令前拒绝，正确配对得到 1。该反例验证 SDK 的调用风险，未发现工作台实际混传。

### 2.3 合入前的最小验收集

| 输入 | 必须得到的结果 |
|---|---|
| N=3，开局写 0、1、2、3、4、129 笔，无额外替换 | 前三例回看三笔为 undefined，后三例为 0、1、126。直装、原地退回和前缀重演后都验下一次输入、KV、首写与重开 |
| 60 Hz 空闲 59、60、61 tick，变步长空闲 999、1,000、1,001 ms | 以同构建直跑为准。加入同刻多笔、空闲后再写、只改 KV 和零时长。比安装后的可读历史，不要求未安装的回执长度相同 |
| N=8,191，累计 8,190 至 8,193 笔 | 依次查到 undefined、0、1、2。初始状态仍为 0，最多保留 8,192 条 |
| 缺时长、策略不符、同终值错线、旧端打开新档、旧档重开 | 按上述阶段拒绝错误组合。旧档仍能按旧规则录制和恢复 |
| 前 4 步各写一笔，录到 68，片段始于 1、17、65，保留期 0 或 1,000 ms | 本样例从 1 开始可直装。17、65 开始且有前缀时重演到 65 可回读 1，无前缀时拒绝。源档未变 |

## 3. D/E · 用一局普通项目验收

**入口。** 复用[工作台接管](../../apps/playground/src/workbench/playtest-panel.ts)、[运行前校验](../../apps/playground/src/playtest-preview-context.ts)和 [Native 脚本](../../scripts/playtest-native-run.mjs)。选支持受控步进的 Direct 预览，使用同一份已核验的运行资产。异版运行时需匹配的可信预览资源。保留资产、构建、初始状态、停驻帧、写权和修订校验。普通接管不需要另加试玩白名单。仅使用内存 KV、无外部写入的样例。独立播放器与只试玩继续执行原核准。

**项目。** 独立项目 coin-v7，KeyZ 对应 toss，固定种子 17，含一个定时器和内存计分。复用当前项目打包、启动和结算流程。[现有交接脚本](../../apps/playground/scripts/browser-playtest-store-handoff-test.mjs)固定替换 Counter，保留作模板回归。普通项目由同一测试工具直接载入独立项目文件，运行真实按键和物理步。无需新增测试框架。

1. **短局可先做。** 原 v2 在第 1 步按下并写 129 笔，第 2 步松开，第 3 步触发定时器。回到第 1 步，以检查点和前缀重演分别做脚本接管，继承按压，松开一次。两条子线的 KV 均为 126。
2. **长空闲联测 A。** 保留期 1,000 ms，第 1 步写入后空闲 60 步，第 61 步停驻。第 62 步松开，第 63 步触发定时器，回看三笔。直装和重演各建一支。第 61 步应看到 126、127、128、129 四条，计分 KV 为 126，第二次随机状态为 1150042706，定时器清空。关库重开复核所有线，各线的末帧 ID 应互不相同，原线摘要与末帧 ID 不变。
3. **工作台手动接管。** 取消一次，确认没有空支。重试时若按键已松开，取消无实体证据的旧按压，重新按松只生效一次。核对失焦、共享后缀、写权过期和首帧确认丢失。将反馈写在不同线同一步，切线重开仍指向正确帧。
4. **双向交接。** Web 录制、Native 接管、Web 重开，再反向执行。核对构建身份、逻辑摘要、稳定帧 ID、输入、KV 与下一次操作。原有模板夹具另含一次等值替换，保留其 `1 → 127 → 1 → 127` 断言，不与普通项目的 126 混用。

**联测环境。** 旧站点缺失原生模板且 SDK 导出不匹配。已重新构建 Full/debug Web 引擎、SDK 和站点，通过[构建校验](../../apps/playground/scripts/worker-sdk-proof.mjs)。[独立项目](../../apps/playground/scripts/fixtures/coin-v7/project.mjs)只复用站点的 SDK 和运行配置。浏览器以 Chromium 154 运行，原生端使用 GodotJS 4.6.1 无界面进程和 Dummy 物理。结果覆盖受控 Store 逻辑，不涵盖活动刚体、首绘像素一致性或真实存档写入。

**双向交接结果。** 短局和长局分别跑通 Web → Native → Web、Native → Web → Native。两种方向均重开归档并校验原线、检查点分支和前缀重演分支。第 61 步保留 126、127、128、129，三条线的终值与计分 KV 均为 126。构建身份、摘要、随机状态、定时器、按键和末帧 ID 校验通过。同一步的三条反馈各自指向正确分支。

**片段验收。** 从长局导出第 1 至 63 步。Native 和工作台均从第 1 步恢复，末帧 ID 与时间线摘要一致。工作台回执为 `suffix-verified`，逐笔核验范围为第 2 至 63 步。

**按键验收。** [普通项目测试](../../apps/playground/scripts/browser-playtest-coin-test.mjs)在工作台从第 61 步发起接管，取消后只有原线。再次接管时浏览器发送一次 Z 按下和松开。导出重开后核对分支末步与停录回执一致，检查从接管到末步的全部输入。先看到一次 takeover 释放，再看到这对新输入，计数 258，计分和 KV 都是 255，定时器清空。脚本交接继承按压，预期仍为 126。失焦、共享后缀、写权变更和首写回执丢失由输入、归档与录制测试分别覆盖。

## 4. B/C · 保留验证，延后新滚动写入

现有固定步三笔滚动和普通多代分支保持不变。新增严格滚动先用固定步、正时长、原线副本验证。完整档允许的零时长不能直接照搬。只有决定支持这种写入后，才把验证过的读端随功能交付，先保证读端可恢复，再允许新写入。

**最小算法。** V 为首个可见帧，P 为须保留的最早物理基线帧，R 为可独立恢复的检查点。由 V 所需历史取得 P，保留 P 整帧。沿现有分页从 P 数真实提交，达到 N+1 条的首帧与满足时间条件的首帧取较晚者，作为 R 候选。核对 `P ≤ R ≤ V`、真实笔序、持有输入、时钟、KV、身份及完整历史。R=V 只证明直装。超预算、缺证据或存在共享引用时保留前缀。V 可继续推进，不能承诺物理文件始终有界。

固定 60 Hz、保留 1 秒、显示 64 步、N=3。以下 256 帧是试验预算，包含两端，不是新产品常量。

| 输入 | 观察结果 | 要求 |
|---|---|---|
| 每 21 步写一笔，V=320 | P=252、R=315 | 重开后能重算并从 315 到达 320 |
| 每 98 步写一笔，V=320 | 仅有 98、196、294 三笔 | 仍需要真实初值。纠正第 25 版将此归为超预算的结论 |
| 每 85 或 86 步写一笔，V=384 | 前者 P=85、R=340，跨度 256 帧。后者需 259 帧 | 后者保留开局。写端不能依赖读端无法重算的搜索范围 |
| 第 256 步写 8 笔，319 步写 2 笔，V=320 | P=256、R=316。R 的基线下标为 4，值为 5。V 的下标为 6，值为 7 | 分别对照未裁剪副本的帧 ID、笔序和值。不得按 V 的下标删掉同帧前半段 |

**扩大删除范围前**，在副本实际裁剪、关库重开、再追加，逐一核对 R、V、V 后一帧和 HEAD。覆盖同刻多笔、稀疏写入、N=61 与 128、输入按住、损坏帧 ID、并发写、磁盘不足、提交后通知丢失及最坏读取成本。开档成功或 validatePortable 通过不足以放行。使用既有事务和修订，回收失败与新帧提交结果分开判定。到文件硬上限时停止新增写入，保留已确认前缀。

**副本实测。** 11 组写入与输入分布各取 4 个末帧，44 次 SQLite 关库重开、166 个位置与未裁剪档比对。另在控制器下验证 15 次接管，含 13 次前缀重演和 2 次直接恢复，绘制回执由测试模拟。8 组故障覆盖裁剪中断、锁冲突、磁盘满、提交确认丢失和关键帧身份缺失。单独查找 R 不能发现所有后段损坏，重开仍须完整校验。256 帧搜索预算在多次读取中最多解码了 593 帧次。每帧带 64 KiB 原生数据的 5 次恢复点查找耗时约 317–489 ms。该样本不能证明真机最坏延迟或全量删除安全，现有产品路径不变。

- **B2 变步长。** 先用完整档。日后按实际模拟毫秒定位，测重复时间、跨越截止点、暂停和无写入。full 不删所需历史。
- **C 严格多级。** 当前严格滚动只允许原线派生一级非滚动子线。若要独立滚动，先测两支与孙线轮流越过切点、删旁支和中间线后重开。按实际归属核对各线帧、KV、反馈和恢复点，复用 timelineCoverage、removeUnreferenced 与已有事务。遵守[共享根保护](https://github.com/1GameEngine/1game-engine/blob/77a00bbe/packages/1gamerecord/src/player/replay/prefix-detach.ts#L30-L42)，无需新的回收服务。

## 5. 其余差异与删减决定

| 项目 | 第 26 版处理 |
|---|---|
| F 容量 | [现有测试](../../packages/engine/test/playtest-dense-history.test.mjs)已覆盖展开超限与失败帧不发布。只补一例 v2 集成回归，见下文。保留 8,192 笔、8,192 条含基线历史、1 MiB 编码帧及各 8 MiB 的展开和检查点限制。实际业务样档证明不足后再评估扩容 |
| G 位置 | 复跑[归档存储](../../packages/engine/test/playtest-archive-storage.test.mjs)和[浏览器回看](../../apps/playground/scripts/browser-playtest-archive-review-test.mjs)。显式定位优先、文件位置首次生效、重开遵守查看器原规则，浏览不改 HEAD，失效链接不跳线。无需本地表 |
| H 首绘 | 保留显式 `--check-render`。合法的重复探针可能导致查询失败，仅有 global_position 时没有可比属性。缺证据不报一致，暂不自动启用 |
| I 嵌套写 | 复用外层 commitChangeCompat，保留含外层 1,024 次调用上限。仅补普通 commitChange 内层重入被捕获后仍拒绝结算、abort 后状态及历史不变的负例 |
| J1 断言 | 四个故意失败的断言已能定位正确帧。优先写叶字段断言。容器定位若确有需求，保留 deepStrictEqual，仅在失败后复用 [diffStoreValues](../../packages/engine/src/playtest/frame-selection.ts) 并限制为一条，只显示路径。实际独有键、非 Store、过深或过长路径回退原字段。不加分类、值预览或报告格式。现有报告可能含原值 |
| J2 点击 | 几何命中不证明处理器执行。等有真实回调证据再做派发追踪，不补点、不拆输入 |
| D/E 后续 | 独立播放器和只试玩仍需核准。扩展前先证实加载前无真实 KV 绑定且外部副作用可控。新项目默认启用 v2 前逐模板比对初值、恢复和首写，旧项目不隐式升级 |

**F 的单个新增用例。** 初值 `{v: 0, name: '静'.repeat(21650)}`，一步用 inc 将 v 写到 128。SQLite 重开后应报告 partial 和 byte_limit，所需窗口缺失，直装在安装前拒绝。从可信前缀重演并接管后回看三笔得 125。上版 1,024 笔、2,698 字符的用例只改提交原因长度就会提前拒录。新样例使用短原因和 128 字节原因均命中目标阶段，断言行为即可。

## 6. 验证、放行和回退

**设计阶段。** 六个子会话分别复核了 历史窗口、声明与错线反例、滚动边界、普通项目、容量与兼容、诊断反馈。合并结论后在独立 TypeScript 副本重新编译，75 项回归与声明检查、35 项专项检查均通过。专项覆盖 40 个历史位置、错线、容量上界和片段导出与重演。两仓未修改引擎的基线回归也通过，GodotAI 9 个文件共 173 项，1game 8 个文件共 104 项。各组覆盖有交叉，按组报告。

**实施阶段。** 引擎和 SDK 构建、工作台类型检查通过。GodotAI 相关测试 551 项全部通过，无跳过。1game 的 8 个文件、104 项测试复跑通过。新增[保留契约与错线测试](../../packages/engine/test/playtest-retained-history.test.mjs)、[时间与笔数边界测试](../../packages/engine/test/playtest-strict-history.test.mjs)、[容量回归](../../packages/engine/test/playtest-contract-v2.test.mjs)与[重入回归](../../packages/engine/test/playtest-store-v2.test.mjs)。实测基线版本的读端拒绝新声明，旧档仍可不带时长。浏览器归档回看通过。旧模板的 Web 和 Native 双向检查点接管、前缀重演、浏览器文件交换通过，等值替换仍得到 `1 → 127 → 1 → 127`。在 [React 模板](../../apps/playground/scripts/browser-playtest-react-test.mjs)中丢弃首次建支回执，仍能找回已提交的首帧。

**复跑入口。** 在各自仓库根目录用 Bash 执行，需安装依赖并构建当前版本。

```bash
# GodotAI
node --test --test-concurrency=2 packages/engine/test/playtest*.test.mjs packages/engine/test/live-store.test.mjs \
  apps/playground/scripts/*playtest*.test.mjs apps/playground/scripts/store-parity-plan.test.mjs

# 1game-engine
(cd packages/1gamerecord && node_modules/.bin/vitest run \
  test/{writable-replay-fork-defaults,live-prune-index,capture-prune-dependencies,writable-replay-live-capture,writable-replay-session-state,writable-replay-export-snapshot,start-playhead,journal-restore}.test.ts)
```

站点就绪后，在 GodotAI 根目录以 SITE 指向匹配站点，GODOT 指向原生可执行文件，OUT 指向新结果目录。模板基线与独立项目分别运行。普通项目命令已包含工作台按键接管测试。

```bash
node apps/playground/scripts/browser-playtest-store-handoff-test.mjs \
  --site "$SITE" --godot "$GODOT" --backend both --commits 129 --out "$OUT/handoff"
node apps/playground/scripts/browser-playtest-coin-test.mjs \
  --site "$SITE" --godot "$GODOT" --backend both --out "$OUT/coin"
node apps/playground/scripts/browser-playtest-archive-review-test.mjs --site "$SITE" --out "$OUT/review"
node apps/playground/scripts/browser-playtest-react-test.mjs --site "$SITE" --out "$OUT/receipts" --drop-branch-receipt
```

**放行。** 首批验证通过，可进入合并评审。部署时先更新读端，确认能识别新声明并拒绝不支持的组合，再在试点项目显式写入。F/G/I 可独立合并。B/C 的新增删除、通用授权和扩容分别按自己的证据决定，不随首批启用。

**回退。** 遇错线、丢笔、重复输入或污染真实存档，停用受影响入口的新写入。保留原始文件、已确认前缀、匹配读端和运行资产。查明提交结果后再继续。不得删除 retain 字段伪装成旧档。

**适用范围。** 首批可按显式声明试点。新增滚动删除、独立播放器授权扩展、自动首绘、提高容量上限及新增诊断系统均未启用。
