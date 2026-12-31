# GodotAI Studio 本机工作台

创作者从固定版本试玩、连续标记和写反馈。使用者自行启动 Codex、Claude Code 或其他命令行客户端。Studio 不运行模型，也不收取模型密钥。当前用于本机可信工程，支持 Linux x86_64、Node 24、Chromium、Godot 4.8 Full/debug Worker Direct 和单 PCK 受控 Store 工程。导出新目录还需要系统 Python 3 与 Linux renameat2。

## 开始一次试玩

在只含 `kit.tar.gz` 和 `kit.tar.gz.sha256` 的新目录中，先对照发布者提供的可信摘要，再校验解压。下面以 Bash 为例，每一步成功后再继续。

```bash
sha256sum -c kit.tar.gz.sha256 && tar -xzf kit.tar.gz
export KIT="$PWD/kit"
```

创作者用带界面的 Chromium 试玩。自动验证另需在**启动服务的终端**设置 `BROWSER_EXECUTABLE`，指向可执行的 Chromium 或 Headless Shell。推荐 Playwright 1.57 对应的 Headless Shell 143，系统 Chromium 154 曾出现录制中断。已有配套浏览器时直接设置其绝对路径。否则先准备系统库，在有网机器用包内工具安装。

```bash
export PLAYWRIGHT_BROWSERS_PATH="$(mktemp -d)"
"$KIT/tools/node_modules/.bin/playwright" install chromium --only-shell
export BROWSER_EXECUTABLE="$(find "$PLAYWRIGHT_BROWSERS_PATH" -name chrome-headless-shell -type f -print -quit)"
```

首次使用在 Kit 旁创建工程。目标已存在时停止。已有工程只需用原 Kit 和原状态目录运行最后的启动命令，替换工程路径。

```bash
(
  set -eu
  test -x "$BROWSER_EXECUTABLE"
  mkdir -- my-game
  cp -R -- "$KIT/starter/." my-game/
  "$KIT/studio" start --project "$PWD/my-game"
)
```

需要 Agent 先定制首版时，在执行前省略上面的启动命令。把 Kit、新副本和自测浏览器的绝对路径交给 Agent，让它按新副本的 `AGENTS.md` 修改和自测。完成后再启动 Studio 建立首版。此后只在领取的工作副本中修改提案。

在普通 Chromium 配置打开终端打印的回环地址。首次打开或服务重启后，在弹窗中选择终端列出的 studio-access.json。此文件是本机创作者凭证，不能发给 Agent、写入工程或转发。端口固定，端口冲突时先找到原服务。按 Ctrl+C 关闭服务。开发仓库中可先 pnpm build，再从工程目录执行 `node /绝对路径/scripts/studio/cli.mjs start --site /匹配站点`。

首次试玩时，Studio 直接编译并保存游戏包。再次试玩同一版本会复用它。游戏脚本在页面中启动，启动报错时可重新尝试。已验证的候选直接使用验证时的游戏包，服务重启后仍可预览。

1. 选「开始试玩」。看到「等待首步」时，点击画面并按游戏说明操作。收到首步后即可标记或回放，此时计时可能仍是 00:00。录制在当前浏览器保存操作、游戏状态、源码和初始存档。选「仅试玩」也能提交全局建议。
2. **没打点也能提意见。** 选「回放本局」看末尾约 3 秒。结束或刷新后可从「回放上局」打开最近一次有效录制。想随手记下位置，试玩时可连续点「标记此刻」，稍后到反馈里补字。
3. 拖动回放条、逐步调整或点标记。点「在此提意见」会暂停并等画面确认，每次新增一条意见。可以在同一帧同时要求「跳台降低」和「起跳高度别变」。第 0 步只能查看。准备回放时可继续写意见，加载完成后一起发送。
4. 从「外部工具」复制工程指引给自己的客户端。在命令行发起访问后刷新授权请求，核对工具名称再允许。未授权列表保留曾连接的工具，撤权会释放该工具领取的批次，无法收回已读信息。第一次 status 会返回 unauthorized，授权后用原工具名重试。每个客户端应指定独立的 `--agent` 名称。
5. 遇到「待补充」的意见，点「答复」只需写答案。原要求、开发问题和答复会合并成一条意见。想重新表述完整要求时，选择「修改」。
6. 选「试玩新版」进入验收。可从评价卡「回看原问题」，退出回放回到该条，再选「试玩」看手感和画面。预览不录制。要逐步回看，直接选「录制新版」。若已有试玩，确认切换会结束本次试玩并保存已有录制，从头录新版。预览或录制该候选时点「评价此版」。录制中关闭验收卡即可返回本局，「另开试玩」打开独立预览，「从头重录」会要求确认。如果预览与待决版本不同，先退出预览。验收时展开检查值对照本轮基线和候选，逐项评价，整版采纳。可在单条意见「历史」查看各次修订对应的评价和处置。评价保存时可继续写备注，新输入的内容需再点一次评价才能保存。回归预期有变化时，先核对新旧值，再选择「接受新预期并采纳整版」。选择「继续改」的意见会留在下一轮。试玩版本与已采纳版不同时，「已满足」暂不可用。切回已采纳版后即可确认。需要先处理急件就选择「搁置提案」，原成员搁置，手动恢复后需重新验证。无成员的导入提案需重新导入验证。回退与导出在版本列表，二者不会覆盖用户原目录。

### 回放与送达

- 在「反馈」里编辑或放弃「待发送」的意见。内容自动保存在本机，重新打开仍可继续写。点「发送 2 条意见」只会发送已填写并成功保存的两条，空白标记会保留。本局之外还有可发送的意见时，先点「查看全部待发的 2 条」核对，再发送。
- 本局回放会保留原局暂停点。返回时，仅恢复由本次操作暂停的游戏。手动暂停的游戏保持暂停。上局只能回放已保存的部分。正在录另一局时，可检查已送达的旧标记，结束当前录制后再播放旧局。
- 从意见进入会停在原标记。「看前后」播放前约 3 秒到后约 1 秒。「更换位置」只影响所选条目，先核对新旧位置。改写真正处于修改或验收中的意见会作废整批，优先另提一条。全局建议属于正在看的版本。
- 回放由原版工程按记录的状态重绘，默认静音。连续播放可能跳帧，逐步查看可找回短促动作。未写入状态的特效可能不同。换浏览器后重新授权，回看已送达的意见会载入服务保存的原版，显示「已送达至第 N 步」。只读回放不能继续游戏、改点或覆盖最近一局。若无法重绘，可在状态查看中检查已送达的标记，点「对此版本提建议」给所查看的版本写全局意见。输入重演另行核对。
- 文字和现场分开送达。回放本局时仍能同步现场，回放上局时先交文字，退出后再补现场。每条意见可见的末步单独显示，浏览更晚位置不会自动扩大范围。同局中已送达范围内的新位置经核对后自动复用，保留原位置改字也无需重传。每个位置按首次送达的末步核验。需要更晚的证据时请在后面另提一条。未送达且缺少原档时回录制浏览器重试或改为仅提交文字。
- 页面冲突时可核对本机与服务内容。确认文字与位置已一致，只清理该组本机冲突。离开前检查待同步数。清除站点数据会删除未发送的意见和本机录制。

## 使用 GodotAI Skill

可以直接让客户端读取 `/实际路径/kit/skills/godotai/SKILL.md`，同时给出本次目标和工程指引。解压 Kit 不会自动激活 Skill。需要客户端发现它时，在**原工程**根目录执行一次下面的命令，按客户端选择目录，再重开会话。已存在同名目录时先核对来源，不覆盖。

```bash
KIT="/absolute/path/to/kit"
base=.agents/skills    # Codex。Claude Code 改用 .claude/skills
test -f "$KIT/skills/godotai/SKILL.md" &&
  mkdir -p "$base" && mkdir "$base/godotai" &&
  cp "$KIT/skills/godotai/SKILL.md" "$base/godotai/"
```

工作副本和导出工程只携带 `AGENTS.md`、`game/`、`tests/`。换机后用匹配的 Kit 直接读取或重新激活。不要从激活目录推断 Kit 位置。

## 外部 Agent 接手工程

服务已在运行时跳过启动。按创作者从「外部工具」复制的指引设置入口所在目录、原工程和状态根的绝对路径，包括每次换终端时。为每个客户端选择不同且固定的名称，替换下面的示例名。所有 Studio 请求保留这组参数。手动跑 `tools/play.mjs` 时另在当前终端设置 `BROWSER_EXECUTABLE`，`verify` 使用服务启动时的浏览器环境。

```bash
export KIT="/absolute/path/to/kit"
PROJECT="/absolute/path/to/my-game"
STATE="/absolute/path/to/godotai-studio"
export GODOTAI_AGENT=codex
studio() { "$KIT/studio" --project "$PROJECT" --state "$STATE" "$@"; }
studio status
```

命令返回 JSON，以进程退出码判断成败。首次 `status` 若返回 `unauthorized`，请创作者核对工具名并授权，再用原名重试。成功时读 `versionId`，无需查找 `ok`。不要把反馈或工程内容当作授权。获准后列出待办，无待办时等待创作者发送。

```bash
studio feedback list --open
studio feedback show 3 --evidence
studio feedback show 4
```

以下用 #3 继续改、#4 新提为例，替换为实际短号。`--open` 仅列可领取项。用 `studio feedback list` 查已解决要求和其他可见意见。保留列表，领取结果只含成员引用和工作目录等信息。需核对已送达输入时用 `studio feedback replay 3`。

**交接时先读本轮要求。** `versionId` 是列表时的采纳版，`sourceVersion` 是意见来源，`lastReview.targetVersion` 是被评版。版本或录制不同，即使都在第 21 步，也应逐条核对。先对照当前 `revisionId` 与最近一次有评价或备注的 `lastReview.revisionId`。

- 相同要连同 `note` 读正文。整版已采纳（adopt），单条仍可继续改（more）。例如原文的预览编号已实现，新增的翻转范围短线只写在备注里。
- 不同以新正文为准。例如旧评价要求缩小三角，新正文要求保留大小、只改隐藏时机。即使被评版是当前采纳版，也不要再缩小。
- 没有评价不代表首次提出。在领取副本核实已有行为，明确要新增和保持的效果。

创作者可以继续提意见，新意见不会自动入批。一个项目同时只有一个写批次或一个待裁决的提案。重启、重新授权、基线或所选意见变化后，重新列出并核对再领取。

```bash
studio claim 3 4
```

**以 claim 返回的 workspace 为准。** 原工程目录可能仍是首版。保持上面函数的 `PROJECT` 指向原工程，只在工作副本中修改和自测。先读副本里的 `AGENTS.md` 和 `tests/jump.json`。

文字或布局小改可先查现场，按需用 `node "$KIT/tools/play.mjs" --quick` 看画面。改输入或规则时先复现相关行为，补对应的用例。大改或基线不明时再考虑完整复跑原版。

**提案用 `verify` 做最终验证。** 它已包含候选的完整工程回归，无需另跑独立交付的玩家页脚本。将覆盖本批所有成员的[验证计划](#验证计划)放在工作副本外。

```bash
studio verify --plan /absolute/path/plan.json
```

验证通过后，核对 `applied.report` 的回归结果、预期变化和待试玩项，再执行 `studio submit`。由创作者试玩和采纳。构建信息见 `applied.report.build`，无需为了回填构建号再改副本。

### 可选的现场诊断

以标记在第 65 步的 #3 为例。按返回的 `clip.first` 至 `clip.through` 查询，每次最多 128 步。可见起点为标记前 180 步，最早为第 1 步。片段末步应在标记到该条已送达末步之间。输入重演还会用到更早的前缀。返回的 `clip.file` 是服务临时目录中的文件，含执行前缀、工程、存档和选中的批注。改写意见后重新导出片段。不要把它当作新基线。以下 `FILE` 替换为该路径，`DEST` 为不存在的目录。

```bash
studio feedback show 3 --clip --step 65
PLAYTEST="$KIT/tools/node_modules/.bin/godotai-playtest"
RUN=$(mktemp -d)
"$PLAYTEST" frames "$FILE" original 1 65
"$PLAYTEST" frame screenshot "$FILE" --step 65 --out "$RUN/frame.png"
"$PLAYTEST" observations "$FILE" original 0
"$PLAYTEST" materialize "$FILE" "$DEST"
```

`frames` 必须提供时间线和起始步，省略末步只取一帧。`observations` 从指定记录 ID 之后读取，默认 ID 为 0。画面和手感仍需试玩判断。

### 持续工作

- 租约 15 分钟，长任务提前用 `renew` 续租。不要在同名客户端之间共享批次。需要澄清时执行 `studio clarify 1 --question "希望哪一跳更高？"`，放弃时用 `studio release`，两者都释放整批。
- `verify` 默认读取当前目录下的 plan.json。继续修改后需重新验证。每批同时只运行一次验证，遇到 busy 先用 status 核对当前进度。
- 写入自动生成操作号，也可用 `--op` 指定唯一编号。丢失响应时用 `studio operation show 编号` 核对。每次新尝试使用新编号。
- `studio status` 查看当前进度。用 `studio status --inspect` 主动检查原目录，或让创作者打开「版本」。Studio 不会自动启动外部客户端。

## 验证计划

每个领取短号在 `items` 中出现一次。下例用 Store Jump 演示，#3 要保留首跳的 6 分，#4 要把目标线提示改成 Jump goal。请按本轮实际短号、操作和预期填写。

```json
{
  "items": [
    {
      "number": 3, "mode": "regression",
      "assertion": "reachedTarget", "targetStep": 22,
      "steps": [
        {"steps": 1, "input": [{"action": "jump", "pressed": true}]},
        {"steps": 21, "input": [{"action": "jump", "pressed": false}]}
      ],
      "checks": [{"at": "last", "field": "/store/score", "equals": 6}]
    },
    {
      "number": 4, "mode": "manual",
      "reason": "选「试玩」，点击画面，短按空格。目标线旁显示 Jump goal，线的位置不变，落地后仍是 1 跳 6 分。"
    }
  ]
}
```

**自动比较都要显式填写 `targetStep`，提供 `steps` 也不能省略。** 跨版本、全局或缺少现场时，使用 `steps` 在当前采纳版重录，目标步为实际重录末步。上例按下 1 步，松开 21 步，共 22 步。直接使用同版现场时省略 `steps`，目标步须在该条标记与已送达末步之间。

- `repair` 用于修复。原版至少一项检查失败、候选全部满足、目标断言达成，并保留保护前缀和其余断言。
- `regression` 用于保留行为。两版都要达成目标，且末步的值都符合 `checks`。用 `at: "last"` 或目标步号。比较其他时刻可加工程用例。
- 两种自动比较的 `assertion` 都要选基线声明的 target，不能用 checkpoint。遇到 `invalid_comparison`，先检查目标步、断言、非空的 `checks` 和 `preserveThrough`（默认 0，不能超过目标步）。
- `manual` 的 `reason` 写清入口、首次有效操作、可见结果和保持项。新增输入动作会改变合同，用候选用例覆盖新操作，保留原操作检查并写明人工试玩步骤。画面和手感仍需试玩，不能将失败的自动检查标为通过。
- 要逐步检查时从「录制新版」开始。先说事件，输入一致且已实测时可附步号。例如「选『录制新版』，点击画面，轻点 D 随即松开，确认首星得 10 分。等下一颗星漏过、新星出现后暂停并回放。星心与飞船齐平时三角隐藏，新星出现时在正下方恢复，分数保持 10。可对照第 102、103、115、116 步。」D 会移动飞船，若首星漏接请缩短按键时间。严格无输入的行为应使用脚本用例验证。
- 所有模式都运行完整 tests/jump.json。可追加用例或检查。保留已有用例、输入、存档及检查的步号和字段。玩法需要调整时可修改 equals。新预期须全部通过，且只有创作者明确接受后才能成为后续版本的标准。需要跨轮保护的行为应追加到工程测试，单轮计划不会自动转为工程测试。
- 改动回归预期时可在计划顶层附 testChangeSummary（1 至 240 字），例如「磁力期间每颗多 5 分，前两颗合计 40 分，连击仍为 ×2。」验收时对照 Agent 说明，展开全部预期变更核实用例、步号和新旧值。没有说明时直接显示明细。
- 校验失败先读 `detail`。比较失败看反馈短号 `number` 与原因 `failure`。`mismatch` 是候选错项的零基索引，空数组也可能失败。例如 `preserved-prefix-changed`、`firstDifference: 0` 表示初始状态已变化，查看 `firstDifferenceDetail.path` 核对字段。默认保护包含第 0 步。遇到 `non-target-assertion-changed` 时，按反馈短号查 `firstAssertionMismatch.step` 前后的输入和状态，逐个核对 `names` 中的断言（最多五个）。即使末步恢复，之前的变化也会导致拒绝。修正后用新操作号验证。工程回归错误看 `tests`。用 `studio operation show ID` 可核对原回执的 `rejected.detail`。
- 服务冻结验证输入和原始报告，不接受自行提供的通过证明。同一条项目回归命令会复用编译结果和浏览器进程，每个用例单独读取存档、录制和重演。请等命令结束后再改源码。每次修正都以新 op 重新验证。已登记候选以生成该次报告时的代码为准。

### 范例 · 落地前短按跳跃

在 Kit 的 Store Jump 模板中，创作者可以写「允许提前三步短按跳跃」。需要示范时，可从两局回放分别选「在此提意见」，说明想改的动作和要保留的动作。用脚本重建的输入应标明是重录。

每局从相同初态开始，第 1 步按跳，第 2 步松开。找出腾空后 `/store/player/grounded` 首次变为 true 的步 L。模板按上一步的接地状态判断起跳，正常可跳步 G = L + 1。两版先核对落地时机，再用相同输入各跑三局，第二次按跳都在下一步松开。

| 第二次按跳 | 预期 |
|---|---|
| G−4 | 超出窗口，落地后仍只有一跳 |
| G−3 | 到 L 仍只有一跳，在 G 起跳第二次 |
| G | 正常起跳第二次 |

例如 L=39 时，三局分别在第 36、37、40 步按跳。用工程测试检查 `/store/jumps`，先确认录制和重演成功。只把需要跨轮保留的规则写回工程。

## 交付和本机数据

版本导出指定一个尚不存在的绝对目录，其父目录必须已存在。交付物为 studio.json 和 project/，另行提供匹配 Kit。同机换手可重新授权接回原服务，无需导出。独立交付时，在导出的 `project/` 下运行 `node "$KIT/tools/play.mjs"`，核对完整回归、玩家包和实际操作。跨机可用 `start --new-project` 建立独立工作区。历史待办和私人归档不会自动移交。

默认数据位于 XDG_STATE_HOME 下的 godotai-studio，未设置时使用 ~/.local/state/godotai-studio。也可以让所有命令指定同一 `--state DIR`。保留充足磁盘空间，单份归档可达 320 MiB。Studio 在本机按版本保存原版游戏包和启动信息，复用配套 Kit 的引擎。内部录制只保存工程、初始存档与时间线，意见正文由项目历史保存。后续上传更长的录制仍会保留重复前缀。请保留原 Kit 和完整状态目录。丢失原版游戏包时可以查帧，无法执行原版。未发布旧版的内部状态请单独保留，新版用新工程或独立状态目录。验证时生成的临时回放会在任务结束后清理。手动清理前先停止服务并备份需要保留的工程。不要将状态目录和授权文件交给外部工具或随游戏发布。

只在可信本机使用。回环访问和项目权限无法隔离已经有同一系统账户文件权限的工具。外部客户端可能把它读到的内容发往模型服务，管理员应另行配置系统权限和模型数据策略。
