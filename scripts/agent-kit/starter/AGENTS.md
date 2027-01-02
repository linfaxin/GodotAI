# 游戏工程开发与交接

在 Linux x86_64 上使用 Node 24。将 `KIT` 设为解压后的 Agent Kit 绝对路径，默认自动准备 Chromium。工程内无需安装依赖。以工作副本的玩法说明、`game/src/App.tsx` 和 `tests/jump.json` 为准。文末的 Store Jump 示例只适用于起始模板。

## Studio 提案

按 `$KIT/STUDIO.md` 的「外部 Agent 接手工程」设置 `studio` 命令。

1. 在原工程目录给每个工具设置独立的 `GODOTAI_AGENT`。用 `studio status` 申请授权，获准后重试。不要读取或分享创作者的授权文件。
   - 返回 `workspace` 时，按 `batch.members` 核对原任务，跳过第 3 步。
   - 其他工具已领取或有待验收提案时，告知用户并停止。
   - 无批次和提案时，用 `studio feedback list --open` 查看待办。
2. 核对采纳版、意见来源和被评版。比较当前 `revisionId` 与 `lastReview.revisionId`。相同要读备注，追改可能只写在备注里。不同以新正文为准。按需用 `studio feedback show N --evidence` 查现场，用 `studio feedback list` 查已解决的保持项。
3. 按实际短号领取（如 `studio claim 3 4`）。
4. 只修改 `status` 或 `claim` 返回的 `workspace`。Studio 命令仍指向原工程，计划与临时文件放在工作副本外。按改动选择下方自测，再用 `studio verify --plan /绝对路径/plan.json` 覆盖全部成员。即使全是 `manual`，Studio 也会跑完整候选回归。核对报告后 `studio submit`，由创作者试玩和采纳。无需为提案另跑独立交付脚本。

提交时说明验证结果、预期变化和待试玩项。人工验收写清入口、首次操作、可见效果和保持项。逐步检查从「录制新版」开始，注明回放位置。构建信息见验证报告。修改已验证的副本后要重新验证再提交。

## 按改动选择自测

- 文字、配色和布局先对照现场与代码。需要看实际渲染时，在工作副本运行 `node "$KIT/tools/play.mjs" --quick`。它用内置 jump 输入录制 5 步，跳过重演与断言。状态检查无法证明画面正确。
- 输入、数值或规则改动先复现相关行为，再补有针对性的用例。新增按键保留原操作检查，覆盖按下、保持和松开。物理键支持 KeyA 至 KeyZ 和 Digit0 至 Digit9，键盘和手柄合计最多 32 个绑定。
- 大范围改动、基线不明或排查回归时，可先跑原版完整回归留作对照。小改无需固定在修改前后各跑一遍全套。

在工作副本根目录定位类型错误。Godot 绑定采用 snake_case，可查 `$KIT/site/api/declarations/godot/index.d.ts`。

```bash
"$KIT/tools/node_modules/.bin/godotjs" check --project game \
  --release "$KIT/site/engine-release.json" --entry src/start.ts
```

### 按需运行自动回归

保留 `tests/jump.json` 中的 jump 用例。新用例名称唯一，沿用 `../game` 与 `src/start.ts`。第 0 步是初始状态。清单的 checks 从完整帧读取，如 `/store/player/grounded`，`frame query --field` 从 Store 读取时用 `/player/grounded`。

以下命令自动复用 Studio 配套的 Chromium，录制、重演和检查完成后退出。每次使用工程外的新目录。

```bash
PLAYTEST="$KIT/tools/node_modules/.bin/godotai-playtest"
RUN=$(mktemp -d)
echo "$RUN"
"$PLAYTEST" test tests/jump.json --site "$KIT/site" --out "$RUN/test"
```

先读 `$RUN/test/result.json` 的 `ok` 和每个用例的 `capture`、`replay`、`checks`。若无报告，先看命令错误。检查失败时按用例的 `archive` 和检查项的 `frameId` 查原帧。若未生成归档或对应帧，先处理录制或定位错误。

```bash
"$PLAYTEST" frame evidence "$RUN/test/jump.godotrecord" --step 0
"$PLAYTEST" frame evidence "$RUN/test/jump.godotrecord" --step 1
```

可用 `--frame-id` 加实际帧 ID 替换 `--step 1`。

## 独立交付与接手

交付独立可试玩工程时，在工程根目录运行完整脚本。它会跑全部用例，检查站点和构建一致性，生成玩家包并启动本机玩家页。单独的自动回归和 `--quick` 都不包含这些完整检查。

```bash
node "$KIT/tools/play.mjs"
```

用新隐身窗口打开打印的玩家页，选「关闭录制」并点击「开始试玩」。点击画面后按当前游戏说明验证关键操作。业务断言失败时页面仍可能打开，核对本轮 `test/result.json`，用 Ctrl+C 停止服务。若提示用例来自不同构建，等代码保存完再重跑。

交付 `game/`、`tests/` 和本文件，另配匹配的 Kit。记录 Kit 压缩包 SHA-256、`capture.artifactId`、当前玩法与操作、保持项、用例变动、复现步骤、验证结果和未测项。接手者保留收到的工程，在新副本复跑并核对记录。录制可能含源码和初始存档，勿随工程交付录制、存档、密钥或临时文件。

## Store Jump 模板示例

改成其他游戏后，用实际玩法与验证方法替换本节。起始模板用左右键移动、空格跳跃，核对起跳、落地和左上角的 Jumps 与 Score。原版 jump 只检查次数和按键状态。核对起跳还要看 `frame.store.player.grounded` 和 `frame.native.player.y`，离地时纵坐标应小于起点。落地、水平移动和延迟奖励需另加足够长的用例。把已验证和未覆盖的行为分开报告。

- 打开 `game/src/App.tsx`，通过 `@godot-js/react/game` 的 `renderGame` 修改动作、tick、断言和 HUD。按住右键走 4 步应从 x = 64 到 84。把 `direction * 300` 改为 `direction * 360` 后应到 88。分别验证左右、同时按下、松开和短按。
- 修改目标线高度只需改 `game/main.tscn` 里 Goal 的 `position.y`，保持与 Player 同父且静止、两端局部 y 为 0。重新启动后核对提示和越线判定。
- `game/src/Player.ts` 保存初态和校验，提供运动、区域查询、原生观测与接触恢复。碰撞体在 `game/main.tscn`。保留 `game/src/start.ts` 的场景装配和唯一的 Driver，勿添加第二个物理循环。
- 在 `tick` 里用 `read()` 取快照。落体激活后每步调用一次 `drop(previous.body, delta)`，引擎自动暂存实测姿态。用返回值判断是否入区，在 `commitChange` 中更新 `zoneInside`。下一物理步从 `checkpointEntries()` 读取入区次数，停留不重复计数。不要把这些操作带出回调。只在 `tick` 里用 `schedule` 和 `timerDue` 按物理步计时，随机数来自本局种子。第 1 步起跳，第 13 步应得 6 分。
