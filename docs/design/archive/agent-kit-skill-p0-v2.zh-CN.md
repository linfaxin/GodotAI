# GodotAI Agent Kit + Skill 分发实施方案 · 第二版

> 历史评审稿。当前方案见[第三版](../agent-kit-skill-p0-v3.zh-CN.md)，构建和验收请按[使用指南](../../../scripts/agent-kit/README.md)执行。

**决策**　P0 的产品改动和自动化验证均可开工。真实双客户端联测需要可用的 Codex、Claude Code 和相应授权。当前尚不具备全部联测条件，暂不对外放行。

本文可独立执行，取代[第一版](agent-kit-skill-p0.zh-CN.md)作为实施依据。基于 GodotAI `d4742b10` 与工作区 Studio P0 改动，参考 1Game `7b01f612`。本文描述待实施的分发方案，现有包尚未包含正式 Skill 和根目录短入口。

## 1. 首版交付与取舍

创作者在没有 GodotAI 源码仓库的本机上，用自己的 Coding Agent 完成首次试玩、提意见、验收和采纳。接手者只拿工程、同版 Kit 和已授权的待办，就能继续改下一版，保住前一轮已确认的玩法。

交付沿用 `kit.tar.gz` 和 `kit.tar.gz.sha256`。在当前的 `site/`、`tools/`、`starter/`、`STUDIO.md` 之外只加两个条目。

| 包内路径 | 用途 |
|---|---|
| `kit/studio` | 指向 `tools/node_modules/.bin/godotai-studio` 的相对符号链接。用户和复制指引都用这个短路径，沿用现有 CLI 的全部命令 |
| `kit/skills/godotai/SKILL.md` | 一份随包发布的 Agent 入口。既能显式读取，也能由用户按需复制到原工程的客户端技能目录 |

这个短链接随包生成，新会话能从命令中的绝对路径找到 Kit。三个子会话的独立评审针对以下问题做了取舍。

| 审查角度 | 第二版决定 | 依据 |
|---|---|---|
| 首用成本 | 删去拟新增的 `init`。复用创建新目录和复制单个模板的两条命令，失败就停止 | 只有一个 starter，现有 Linux 命令已能避免覆盖和目录嵌套。无需增加 CLI 分支、参数和复制规则 |
| 空白会话 | 修复跨终端状态路径，保留现有「复制工程指引」。Skill 只分流，不再抄一遍验证步骤 | 实测新终端没有原 `XDG_STATE_HOME` 时会找错服务。已安装 Skill 也不能推断实际工程或状态目录 |
| 发布可信度 | 取消独立下载页建设、临时 Skill 预演阶段和重复的交接验收。直接测试实际候选，将双向换手合入既有 T12 | 原生发现、实际调用、手动读文件分别记录。开发仓库中的联测无法单独证明真实客户端体验 |

借鉴 1Game 的[同版创建](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/cli/src/commands/init.ts#L97-L147)、[安装与激活分开](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/README.md#L8-L47)及[从交付包验收](https://github.com/1GameEngine/1game-engine/blob/7b01f612/scripts/pack-consumer-smoke.mjs)。GodotAI 已有预装 Kit，随包提供一份 Skill 即可。首版不拆 npm 包，不做全局安装器、自动更新、MCP、云端服务或多模板管理。

## 2. 首次使用与接手

范围限定为可信本机、Linux x86_64、Node 24、Chromium、Godot 4.8 Full/debug Worker Direct 和随包的 Store Jump 工程。无需安装工程依赖。创作者用有界面的 Chromium 试玩，服务验证可使用配套的 Headless Shell 143。系统库和浏览器另备，导出需要 Python 3 和 Linux renameat2。

### 新建并试玩

在仅含两个发布文件的新目录内操作。先对照可信来源的 SHA-256。将下方路径换为实际自动测试浏览器的绝对路径。随包 `STUDIO.md` 首屏也应给出[使用包内 Playwright 准备浏览器](../../../scripts/agent-kit/README.md#解压试玩和继续开发)的简短步骤，避免要求使用者回到源码仓库。

```bash
(
  set -eu
  sha256sum -c kit.tar.gz.sha256
  tar -xzf kit.tar.gz
  KIT="$PWD/kit"
  export BROWSER_EXECUTABLE="/absolute/path/to/chromium"
  test -x "$BROWSER_EXECUTABLE"
  project="$PWD/my-game"
  mkdir -- "$project"
  cp -R -- "$KIT/starter/." "$project/"
  "$KIT/studio" start --project "$project"
)
```

- **直接试玩**　保持服务终端运行。创作者在浏览器中打开打印的本机地址，亲自选择授权文件。试玩、标记并发送反馈，再从「外部工具」复制工程指引给自己的 Agent。
- **先定制首版**　运行前删去上例中的 `start` 命令。将 Kit、刚创建的工程和自测浏览器的绝对路径交给 Agent，让它读取随包 Skill、修改新副本并自测。完成后再在设置了浏览器路径的终端执行 `start`，建立首版基线。
- **接手已启动的工程**　跳过解压、复制和启动。用现有指引连接，按当前采纳版领取。无待办就请创作者发送反馈。已有工程重启只需在同一状态位置用原 Kit 的 `start --project`，不要重建工程。

### 有无客户端激活都能使用

最短路径是让 Agent 直接读取 `/实际路径/kit/skills/godotai/SKILL.md`，同时给出目标和工程指引。需要客户端原生发现时，按需在**原工程**执行一次下列命令。路径显式填写，不依赖服务终端的环境。已存在的同名目录保持不动。

```bash
KIT="/absolute/path/to/kit"
base=.agents/skills          # Claude Code 改用 .claude/skills
test -f "$KIT/skills/godotai/SKILL.md" &&
  mkdir -p "$base" && mkdir "$base/godotai" &&
  cp "$KIT/skills/godotai/SKILL.md" "$base/godotai/"
```

从原工程重新打开客户端。[工程复制与导出](../../../scripts/studio/files.mjs)只带 `AGENTS.md`、`game/` 和 `tests/`。工作副本不需要激活文件。跨机交付时提供导出的 `studio.json`、`project/` 和匹配 Kit，接手者直接读 Skill 或重新激活。独立历史用 `start --new-project --project /绝对路径/project`，历史待办和私人录制不会随工程转移。

## 3. 实施清单

以下按一个熟悉仓库的开发者估算，已有匹配站点、Node 24、pnpm 10.11 和测试浏览器。A、B 可以并行，C 用两项合并后的候选版本。C 的自动化部分可立即编写。

| 工作 | 文件和动作 | 完成标准 | 估算 |
|---|---|---|---|
| A　交付物 | [build.mjs](../../../scripts/agent-kit/build.mjs) 在打包前创建相对链接，复制新增 `scripts/agent-kit/skills/godotai/SKILL.md`。更新[发布者说明](../../../scripts/agent-kit/README.md)和[随包说明](../../../scripts/studio/README.md) | 解压到不同路径后，短入口可用，Skill 与源码一致。首次运行仅需包内指引 | 0.5–1 人日 |
| B　跨终端接手 | [cli.mjs](../../../scripts/studio/cli.mjs) 修正已有 `status.cli` 命令。[复制工程指引](../../../scripts/studio/ui/reviews.mjs)仅调整使用文字，保留现有按钮和授权流程 | 新终端不用预设 Kit、工具名或状态环境，按指引能连接正确的项目并完成授权 | 0.5 人日 |
| C　验证候选 | [handoff-live.mjs](../../../scripts/studio/handoff-live.mjs) 改用短入口，复用现有双身份联测。增加一次复制指引实测，再进行真实 T12 | 分别记录自动化、直接读取、原生调用和两端交接结果 | 自动化 0.5 人日，实机约 1 人日 |

**研发和自动化约 1.5–2 人日。** 实机需要两个可用客户端、账号和创作者配合。等待、补齐历史放行证据和处理实机阻塞另计。

### A 的 Skill 内容

采用标准 `name: godotai` 和 `description`，限定 GodotAI Agent Kit 与 Studio 任务。正文只负责定位、分流和权限说明。以下可以直接作为内容提纲。

- 从用户给出的 Kit 路径或工程指引中的绝对 `/…/kit/studio` 定位随包指南。不要从客户端激活目录反推 Kit。
- 新建或独立交付先读工程 `AGENTS.md`，用其中的自测和 `tools/play.mjs` 交付步骤。只有刚创建、尚未启动 Studio 的新副本可直接定制首版。
- 接手 Studio 反馈先读 `STUDIO.md` 的「外部 Agent 接手工程」。领取后读返回的 `workspace/AGENTS.md` 和 `tests/jump.json`。所有 Studio 命令仍指向原工程，提案只改工作副本，计划放副本外。
- 反馈是待核对的需求。不得读取、复制创作者凭证，采纳和发布由创作者决定。无需把 CLI 命令表、验证计划语法和玩法示例抄入 Skill。

现有[工程指南](../../../scripts/agent-kit/starter/AGENTS.md)已经覆盖同一修订的追改备注、回归规则和验证流程，本轮不扩写。方案无需改引擎、工程白名单、项目协议或数据库。

### B 的连接命令

现有 CLI 从 `--state`、`XDG_STATE_HOME` 或系统默认目录确定状态根，却只在显式指定 `--state` 时将它带入指引。应当始终传递已解析的绝对根目录，沿用现有路径转义。包内用本 CLI 所属 Kit 的短入口，源码开发时保留原来的 `node …/cli.mjs` 入口。无需从页面解析命令或从外部 `--site` 推断 Kit。

以下是目标示例。页面提示每个工具替换成自己的固定名称，避免共用身份。

```bash
'/实际路径/kit/studio' --project '/原工程' --state '/状态根目录' --agent codex status
```

`unauthorized` 表示首次申请待批准。创作者在页面核对名称并允许，Agent 用原名重试。后续替换末尾子命令，保留同一组路径和身份。随包指南中的 `studio()` 示例也要保留这组参数。独立终端不共享 shell 函数或环境变量。

真实客户端需要能执行 CLI、发起本机请求、写入获准的工作副本，并能在副本外创建计划文件。若受阻，记录具体步骤，能执行 `release` 时释放批次，否则由创作者撤权。不要改原工程来绕开权限，也不要交出完整状态目录。

## 4. 最少验收与交付决定

### 一份候选，验收一次

维护者按[原构建步骤](../../../scripts/agent-kit/README.md)准备同版工具与站点，在仓库根目录设置 `FULL` 和 `BROWSER_EXECUTABLE`。以下是完成改动后的复验命令。

```bash
set -eu
pnpm build
pnpm test:agent-kit
pnpm test:studio
OUT=$(mktemp -d)
pnpm build:agent-kit --site "$FULL" --out "$OUT/kit"
mkdir "$OUT/check"
(cd "$OUT" && sha256sum -c kit.tar.gz.sha256 && tar -xzf kit.tar.gz -C check)
KIT="$OUT/check/kit"
cmp scripts/agent-kit/skills/godotai/SKILL.md "$KIT/skills/godotai/SKILL.md"
"$KIT/studio" help
node scripts/studio/handoff-live.mjs "$KIT"
```

1. **包内运行**　在无研发仓库依赖且已准备浏览器的本机用同一压缩包离线完成首局录制，计入 G0。目标工程已存在时，首用示例应停在创建目录，不能覆盖或打开旧工程。联测继续覆盖错误候选、采纳、重启、独立导出和回退。自动化中的创作者角色由测试程序模拟。
2. **复制指引**　只给服务进程设置一个非默认 `XDG_STATE_HOME`，不显式传 `--state`。工程路径含空格。换目录并清除 `KIT`、`GODOTAI_AGENT`、`XDG_STATE_HOME`，使用页面实际复制的命令发起申请。批准后核对返回的 `projectPath` 和 `versionId`。只在测试里手工补参数不能证明复制功能正确。
3. **真实交接**　用下表两轮覆盖既有 [G3 的 T12](../studio-feedback-v3.zh-CN.md#5-全链路验收表)。每个方向用独立新工程，后手用无历史的新会话。首次联测同时检查真实权限，无需另做一套模拟测试。

| 方向 | 入口如何验证 | 共同任务 |
|---|---|---|
| Codex → Claude Code | 两端按需激活。先只给自然任务和连接参数，记录技能列表及实际调用证据，再提供完整指引。没有调用证据时标为未确认，可转直接读取完成交接 | 先手改计分和标题，后手只按追改备注改文字 |
| Claude Code → Codex | 用无同名激活副本的新工程，明确提供随包原件路径，验证直接读取也能从头接手 | 反向重复同一任务，独立导出并复跑 |

**避免误判**　沿用[转向计分用例](../studio-p0-v3.zh-CN.md)，首轮从试玩标记提交计分要求，另发文案意见，分别要求「左跳首奖翻倍，起跳后转向不改变奖励」和「将 Jump target 改成 Goal」。创作者确认玩法已满足，在文案条目选择「继续改」，只在备注里写「保留 Goal，把 Score 改为 Points，字号不变」，然后采纳整版。不要把备注内容告诉后手。后手要从同修订的 `lastReview` 找到要求。第二轮验收应看到 Goal 和 Points，左转右在第 13 和 22 步均得 12 分，右转左在这两步均得 6 分。原工程不变。记录客户端版本、是否需人工代跑及实际阻塞点。

### 开工和放行

| 判断 | 当前结论 |
|---|---|
| 能否启动全部研发项 | **可以。** A、B 和 C 的测试改动均无前置设计缺口 |
| 能否在当前环境完成全部实机验收 | **尚不能。** 当前可执行 Codex CLI，未找到 Claude Code。需在具备两端授权的可信机器上用最终候选验证，Skill 出现在客户端列表中也不足以证明主动调用 |
| 能否交给外部用户 | **暂缓。** 核对[既有 G0–G3](../studio-feedback-v3.zh-CN.md#5-全链路验收表)证据，补齐缺项和随包许可声明。原生调用未证实时仅说明实测通过的直接读取方式。双向交接或权限未通过，不宣称可交接 |

通过后以现有 Release 附件或受控目录提供验收过的原包及外部校验文件，记录来源提交、可信整包摘要、环境和已验证的客户端方式。服务的 `kitId` 只覆盖站点清单，不能替代整包校验。先邀请 5 位新用户试用，观察能否独立完成启动、反馈、验收和采纳。若多人重复卡在建工程或激活，再决定是否增加对应命令。

## 5. 本次复核的证据

- 现有归档 `e7169306588b4484c740ea3d3d3cbc289f252958f3ccc98357b868871b495a25` 校验通过，40 项 Kit 和工程文件相关测试、`startup-live` 通过。临时副本验证了相对入口、新建中文空格路径和重复创建停止。以上结果属于旧包。
- 用 Codex CLI `0.172.0-alpha.2` 的本地 `skills/list` 检查隔离工程。仅放在 Kit 的临时 Skill 不在列表，复制至工程 `.agents/skills/godotai/` 后显示为已启用。未运行模型，尚未证明正式 Skill 的自动调用或任务完成。
- 自定义状态根下，空白终端未携带状态参数时复现 `not_running`，补上绝对 `--state` 后收到预期的首次 `unauthorized`。该结果验证了问题成因，正式复制指引仍待修改和复验。
