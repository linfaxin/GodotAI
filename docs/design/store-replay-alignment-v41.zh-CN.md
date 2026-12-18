# GodotAI Store 对齐 1game · v41 实施与验收结果

**已完成。** 工作台存档恢复和 CLI 跳跃接管用例均已实现。804 项相关 Node 测试全部通过，真实 Web 分支脚本与独立归档重演均通过。

**当前项目还没发布，不需要考虑向上兼容。** 本轮只验当前构建。无需适配旧 SDK、模板和归档，不安排分批升级。保留现有身份、契约、写入权限及存档隔离检查。无需改生产代码、公共接口、归档格式或 CI。

验收基线为 [GodotAI 4c0aa7b6](https://github.com/linfaxin/GodotAI/tree/4c0aa7b6) 和 [1game f6d7e90b](https://github.com/1GameEngine/1game-engine/tree/f6d7e90b)。

## 1. 评审结论与实施范围

| 方向 | 验证发现 | 本轮修订 |
| --- | --- | --- |
| 存档时序 | 提前缓存存档，或恢复后仍对外显示旧 Store，原检查都能通过 | 分别在首帧前和恢复后检查，沿用同一条四帧用例 |
| 跳跃接管 | 角色没有起跳仍可得 6 分。只查分支后缀还会漏掉提前分叉 | 检查角色上升，并核对第 12–14 步的归属 |
| 启动依赖 | CLI [直接加载 project-tools](../../scripts/playtest-run.mjs#L13-L15)，单编引擎可能缺文件 | 复用站点构建的依赖命令，避免重复构建 |
| 测试范围 | 普通 `capture(n)` 不传接管信息。工作台 [tsconfig](../../apps/playground/tsconfig.json) 不检查这两个脚本 | 写明接管后的调用顺序，以 Node 和真实 CLI 运行验收 |

[1game 热重载](https://github.com/1GameEngine/1game-engine/blob/f6d7e90b/packages-public/engine-bundle/src/runtime/worker-bootstrap.ts#L161-L168)会继承旧引擎状态。GodotAI 的[候选核验](../../apps/playground/src/workbench/playtest-panel.ts#L3386-L3402)和[归档接管](../../scripts/playtest-run.mjs#L430-L496)走初态核验、输入重演或检查点恢复。本轮不新增自动历史迁移。本地 `mergeFrom` 只凭快照合并仍可能覆盖数组属性，限制见[试玩手册](../playtest.zh-CN.md#L252-L256)。

## 2. 存档恢复后，缓冲操作只结算一次

在[工作台基线测试](../../apps/playground/scripts/playtest-baseline.test.mjs)加一个用例。复用 [readPlaytestBaseline](../../apps/playground/src/playtest-preview-context.ts#L26-L68) 和[引擎夹具](../../packages/engine/test/fixtures/strict-history.mjs)的 `driver`、`denseProject`、`archiveOf`、`checkpoint`。连续运行和恢复运行各有独立内存 KV，均声明 `storage: true`。

**连续运行。** 以 `{slot:2}`、`capture=true`、`{mode:'write'}` 调用宿主初始化函数。确认 Store 保持构造初态，使用返回的 `compareCommits: true` 录制，使用返回的 `contract`、`initial`、`storeHistoryDurationMs` 建档。原始输入和归档头的初始 KV 都应保持 `{slot:2}`。

首个模拟步读 `slot` 设置倒计时，消费后写回 0，倒计时减一。纯输入帧只缓冲交换。下一模拟步归零时交换末两格，消除前三格加 3 分，仅在分数变化时写分。

| 帧 | 模拟步 | 类型与输入 | 持键 | 棋盘 | 倒计时 | 待交换 | 分数 | 完整 KV | 提交数 |
| --- | ---: | --- | --- | --- | ---: | --- | ---: | --- | ---: |
| 1 | 1 | `tick`，无 | 无 | [1,1,2,1] | 1 | 否 | 0 | `{slot:0}` | 1 |
| 2 | 1 | `input-only`，按右 | 右 | [1,1,2,1] | 1 | 是 | 0 | `{slot:0}` | 1 |
| 3 | 2 | `tick`，无 | 右 | [0,0,0,2] | 0 | 否 | 3 | `{slot:0,score:3}` | 1 |
| 4 | 3 | `tick`，无 | 右 | [0,0,0,2] | 0 | 否 | 3 | `{slot:0,score:3}` | 0 |

**恢复运行。** 依照[现有宿主顺序](../../apps/playground/src/playtest-cli.ts#L117-L125)传入 `header.initial.storage` 和 `{mode:'write',header,inputHandoff:'script'}`。核对初始化结果与归档初态一致，KV 为 `{slot:2}`。使用 `session.restore(...checkpoint(archive,'original',2))`。返回后、接管前立即断言 KV 为 `{slot:0}`，且 `store.reader.getSnapshot()` 等于第 2 帧的 `store`。[对外展示的快照](../../packages/engine/src/playtest/game.ts#L953-L958)可以与内部状态分开变化。

在第 2 帧发起脚本接管，沿用同一个请求号。第 3、4 帧各先调用 `session.captureStep({steps:1},{fromStep:n-1,takeoverRequest:request})`，再调用 `tick(n)`，最后等待该步回执。逐列比对上表末两行，包括空输入，避免遗漏额外松开又按下。

用 `t.mock.method` 透传观察 `readStorage` 和 `writeStorage`。连续线录制确认后、首帧前读取次数为 0，首帧后为 1，最终只读过一次 `slot`。写入顺序为 `slot=0`、`score=3`，各一次。恢复线不再读档，只写一次 `score=3`。本用例不承诺在构造阶段即可读取归档值。

## 3. 跳跃途中接管，奖励只发一次

在 [CLI 分支脚本](../../apps/playground/scripts/browser-playtest-cli-branch-test.mjs)写出报告前加一个用例，复用 `script`、`check` 和 `readPlaytestArchive`。用站点的 `playtest/store-template.json`，沿用[跳跃模板](../../apps/playground/playtest-template-store/Player.ts#L162-L181)的 60 Hz 和种子 27931。

```json
{"steps":[
  {"steps":1,"input":[{"action":"right","pressed":true},{"action":"jump","pressed":true}]},
  {"steps":1,"input":[{"action":"jump","pressed":false}]},
  {"steps":10},
  {"steps":1},
  {"steps":1,"input":[{"action":"right","pressed":false}]}
]}
```

录制 `jump-source.godotrecord`，先取原线第 12–14 步并关闭源档。独立验证连续线，防止两条线同时出错。纵坐标只比变化方向。

| 步 | 连续线预期 | 副本中 `jump` 的 `ownerPath` |
| --- | --- | --- |
| 12 | 持右，0 分，计时器包含 `['reward',13]` | `original` |
| 13 | 无新输入，仍持右。相对上一步，`store.player.x` 增大、`store.player.y` 减小、`native.body.y` 增大。`reward` 计时器和随机事件各一次，得 6 分 | `jump` |
| 14 | 只有脚本松右，持键为空，横坐标不变，仍为 6 分，无重复奖励 | `jump` |

取最后两项写成后续脚本。执行 `branch <源档> --name jump --step 12 --input-handoff script --input <后续脚本> --out jump-branch.godotrecord`。两次命令均提交到 14。检查[分支回执](../../scripts/playtest-run.mjs#L541-L546)中的 `timeline === 'jump'`、`restoredFrom === 12`、`recoveryEvidence.targetReadback` 等于 `{kind:'checkpoint',step:12}`、`recoveryEvidence.replayed === null`。将这些值输出到现有脚本日志，不改报告格式。

重开副本，对三步调用 `archive.frameTarget(report.timeline, step)` 核对上表归属。对第 13、14 步直接取同次返回的 `frame`，断言步号正确，与源档对应帧的 [playtestDifferences](../../packages/engine/src/playtest/game.ts#L1398-L1401) 为空，并单独深比较 `checkpoint`。关闭副本。独立运行的物理时钟可以不同。回退重演无法证明检查点直达。

## 4. 验收结果与复跑命令

**工作台验收。** 使用 Node 24.15.0 运行仓库中的用例。基线及严格历史两个文件共 37 项通过。扩大到引擎和工作台相关测试共 804 项通过，包含上述 37 项，无失败或跳过。临时注入提前读档、恢复后仍显示旧快照、重复写分和额外松按键四种错误，新用例均能检出。故障变体未入库。

**真实 Web 验收。** 在 Godot 4.6.1 Full/debug Worker Direct 和 Chromium 154.0.8037.57 中运行完整 CLI 分支脚本。引擎报告为 `built`、`sourceCertified: true`，包含 `godotjs-web-playtest-v1`。发布元数据与引擎报告、站点清单与两个模板的 SHA-256 分别一致。

分支回执显示 `restoredFrom: 12`、`targetReadback: {kind: 'checkpoint', step: 12}`、`replayed: null`、`takeover: 'eligible'`。下表数值来自重开的分支归档，纵坐标四舍五入到两位，仅用于记录本次实测。

| 步 | 归属 | 角色坐标 | 下落体 Y | 持键 | 分数 |
| --- | --- | --- | ---: | --- | ---: |
| 12 | original | (124, 183.40) | 71.23 | 右 | 0 |
| 13 | jump | (129, 181.30) | 74.77 | 右 | 6 |
| 14 | jump | (129, 179.50) | 78.58 | 无 | 6 |

副本原线 1–14 步与源档一致。分支第 13 步只触发一次奖励计时器和一次随机事件，第 14 步按脚本松键。两步业务状态和检查点与连续线相同。另用 `verify --timeline jump` 从起点独立重演至第 14 步，`ok: true`，无差异。

**执行方式。** 从 GodotAI 根目录用已安装依赖的 Node 24 环境运行。站点构建已执行同一依赖构建时可省略第一行。`node --check` 仅用于站点就绪前的语法检查。

```bash
pnpm --filter '@godot-js/react-browser...' build
node --test apps/playground/scripts/playtest-baseline.test.mjs \
  packages/engine/test/playtest-strict-history.test.mjs
node --check apps/playground/scripts/browser-playtest-cli-branch-test.mjs
```

使用 Chromium 和[匹配的 Full/debug Direct 站点](store-replay-parity.zh-CN.md#L61-L79)，核对构建包含 `godotjs-web-playtest-v1`。将 `SITE` 指向站点目录，使用新的输出目录保留日志、源档和分支副本。

```bash
set -eu -o pipefail
: "${SITE:?需要匹配的 Full/debug 站点目录}"
test -s "$SITE/playtest/native-template.json"
test -s "$SITE/playtest/store-template.json"
OUT=$(mktemp -d)
echo "$OUT"
node apps/playground/scripts/browser-playtest-cli-branch-test.mjs \
  --site "$SITE" --out "$OUT/cli-branch" 2>&1 | tee "$OUT/cli-branch.log"
node scripts/playtest-archive.mjs verify "$OUT/cli-branch/jump-branch.godotrecord" \
  --timeline jump > "$OUT/verify-jump.json"
```

**完成标准。** 两个用例入库，定向 Node 测试和真实 Web 分支脚本通过。刚体仍按[独立物理套件](../../scripts/test/store-parity-plan.mjs#L35-L49)运行。无需执行[要求其他发布版本归档的完整扩展套件](../../scripts/test/store-parity.mjs#L237-L244)。
