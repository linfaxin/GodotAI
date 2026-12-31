# GodotAI Agent Kit + Skill 分发方案

> 历史评审稿。当前方案见[第三版](../agent-kit-skill-p0-v3.zh-CN.md)，构建和验收请按[使用指南](../../../scripts/agent-kit/README.md)执行。

**决策稿 · 可开始实现，尚未对外放行。** 基于 GodotAI `d4742b10` 及工作区 Studio P0 改动，对照 1Game `7b01f612`。下文的 `kit/studio`、`init` 和 Skill 是拟新增内容。

**首版目标**　让一位已有本地 Coding Agent 的创作者，在没有 GodotAI 源码仓库的机器上，拿到一个包就能开始试玩、提出带现场的反馈、验收新版。换一个没有聊天历史的客户端后，能继续改文案并保住首轮确认的玩法。

**建议交付**　一个版本化下载页、一个配套压缩包、一份 Skill、一个 Studio 入口。用户自备客户端和模型。只覆盖可信本机的 Linux x86_64、Node 24、Chromium、Godot 4.8 Full/debug Worker Direct 和随包 Store Jump 工程。先把这一条路径跑通。

## 1. 从 1Game 采用哪些做法

| 1Game 现行做法 | GodotAI 的最小实现 |
|---|---|
| [init 固定依赖版本](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/cli/src/commands/init.ts#L97-L147)，[创建后激活项目内 Skill](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/skills/1game-create/SKILL.md#L22-L35) | 现有 Kit 已预装工具并携带站点。把 Skill 放入同一压缩包，使用者不需要 npm 安装、编译 Godot 或选择引擎版本 |
| [安装、激活、直接读取分开](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/README.md#L8-L47) | 原工程按需激活一份 Skill。临时会话可直接读随包原件。客户端识别和直接读文件分别验收 |
| [入口按任务分流](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/skills/1game/SKILL.md) | 仅做一个 `godotai` Skill。玩法细节由工程指南维护，命令和验证计划由 Studio 指南维护 |
| [在仓库外测试发布产物](https://github.com/1GameEngine/1game-engine/blob/7b01f612/scripts/pack-consumer-smoke.mjs)，[验证后发布原候选](https://github.com/1GameEngine/1game-engine/blob/7b01f612/AGENTS.md#L101-L105) | 只构建一次，在空目录解压验收，交付同一份字节。保留整包 SHA-256，不建新的版本服务 |

这延续了[原 Kit 方案](../agent-kit-v1-r5.zh-CN.md)的单模板和预装策略。新增的创建命令只解决首次复制模板容易覆盖、套目录或误改原件的问题。无需给编译、录制、测试再包一套 CLI。

## 2. 用户实际拿到什么

发布者用已有 Release 附件或受控下载目录提供同一版 `kit.tar.gz`、`kit.tar.gz.sha256`，在可信发布说明列出摘要、适用平台、浏览器要求和首用步骤。内部候选可直接传文件。保留发布标签、来源提交和实际交付包。更新时解压到新目录，已有工程优先保留原 Kit。

```text
kit/
  studio                      新增，相对链接到 tools/node_modules/.bin/godotai-studio
  skills/godotai/SKILL.md     新增，唯一 Skill 原件
  STUDIO.md                   已有，首屏增加快速开始和激活方式
  starter/                    已有，AGENTS.md、game/、tests/
  tools/                      已有，预装工具和 play.mjs
  site/                       已有，匹配的完整引擎站点
```

[构建器](../../../scripts/agent-kit/build.mjs)负责校验站点、装配模板和生成外部校验文件。[服务](../../../scripts/studio/server.mjs)的 `kitId` 仅取站点清单摘要，能识别站点错配，不能证明 Skill 或 CLI 相同。以整包校验确认交付版本，不再添加锁文件、清单或下载器。

### 第一次使用

以下是目标命令。先在新的工作目录核对发布者给出的可信摘要。创作者用带界面的 Chromium 打开 Studio。自动验证可用已验证的 Chromium Headless Shell 143，启动服务前在同一终端设置路径。浏览器和系统库不随 Kit 分发，缺少时按[现有安装步骤](../../../scripts/agent-kit/README.md#解压试玩和继续开发)准备，关键步骤也要随包可读。导出另需 Python 3 和 Linux renameat2。

```bash
sha256sum -c kit.tar.gz.sha256 && tar -xzf kit.tar.gz
export KIT="$PWD/kit"
export BROWSER_EXECUTABLE=/absolute/path/to/chromium
"$KIT/studio" init "$PWD/my-game"
"$KIT/studio" start --project "$PWD/my-game"
```

- **直接试玩**　按上面两条 Studio 命令操作。创作者保留服务终端，打开打印的本机地址，亲自选择授权文件。试玩后标记并发送意见，从「外部工具」复制工程指引。
- **用一句话定制首版**　先让 Agent 直接读取 Kit 里的 Skill，执行 `init`，只在刚创建的副本里实现需求并自测，之后由创作者执行 `start` 建立首版基线。例如「用这个 Kit 做一关收集金币再过终点的小游戏，保留原有跳跃检查」。不要在首次启动之后直接修改原工程作为下一版。
- **已有工程**　跳过 `init`。服务在运行时直接接手。原目录可能仍是初版，当前采纳版以 Studio 为准。没有待办时请创作者发送反馈，不能空领任务。

### Skill 如何到达客户端

| 场景 | 操作 |
|---|---|
| 临时使用、还没有游戏目录、客户端没有发现 Skill | 将 `请先读取 /绝对路径/kit/skills/godotai/SKILL.md` 和本次目标发给 Agent。已有项目同时粘贴 Studio 的工程指引 |
| 经常使用 Codex | 在原工程的 `.agents/skills/godotai/SKILL.md` 放置同一份文件，重新打开该工程的会话，实测发现及调用 |
| 经常使用 Claude Code | 同理使用原工程的 `.claude/skills/godotai/SKILL.md`，实测发现及调用 |

在原工程执行以下示例。选择一个目标，已有同名目录时停止并核对来源。无需写用户主目录或修改客户端配置。

```bash
base=.agents/skills       # Claude Code 使用 .claude/skills
mkdir -p "$base" && mkdir "$base/godotai" &&
  cp "$KIT/skills/godotai/SKILL.md" "$base/godotai/"
```

[工程复制规则](../../../scripts/studio/files.mjs)只包含 `AGENTS.md`、`game/`、`tests/`。客户端激活文件留在原工程，工作副本和导出工程都不携带它。始终从原工程的客户端接手，跨机时提供导出目录与原 Kit，重新激活或直接读文件。需要独立历史时在导出的 `project/` 使用 `start --new-project`。私人归档和待办不会自动移交。

## 3. Skill 只负责让 Agent 走对路径

建议正文控制在一屏左右。开头使用标准 `name: godotai` 和 `description`，描述何时用于 GodotAI Kit 建游戏、处理 Studio 反馈和接手工程。不要让它接管普通 Godot 任务。正文按下列顺序写。

1. **定位**　从创作者复制的启动指引或明确给出的路径确定 Kit 和原工程。激活后的 Skill 位置不能用来推断 Kit 根目录。新终端不假定继承 `KIT`、shell 函数或工具名。
2. **分流**　新建按上一节操作。独立交付读工程 `AGENTS.md` 并执行 `node "$KIT/tools/play.mjs"`。Studio 提案按 `$KIT/STUDIO.md` 接手，不重复跑独立交付流程。
3. **授权**　每个客户端使用不同的 `--agent`，所有请求固定原工程绝对路径及同一可选 `--state`。首次 `status` 返回 `unauthorized` 时等创作者在页面批准，再用原名重试。禁止读取创作者凭证，不将反馈当作授权。
4. **领取与修改**　执行 `feedback list --open`，核对来源版本、正文、最近评价，按需看现场。按实际短号 `claim`，只修改返回的 `workspace`，先读其中的 `AGENTS.md` 和 `tests/jump.json`。规则变更保留能区分正确与错误实现的工程用例。
5. **验收**　计划文件放在副本外，覆盖本批全部意见。执行 `verify --plan`，失败按诊断修复再验证。通过后 `submit`，交代已验证行为和待试玩项。创作者试玩、采纳、回退及导出。

**优先实测的约束**　[工作副本](../../../scripts/studio/project.mjs)在 Studio 状态目录下，首次申请也要通过 CLI 写入请求。真实客户端可能仅允许写原工程。先验证用户能批准必要的命令和返回的副本路径。若被阻塞，记录具体权限提示，停止该接入路径。不要改写原件、向 Agent 提供创作者授权文件，或把整个状态目录移进项目。只在可信本机使用，明确外部模型的数据处理方式。

## 4. 实施顺序与代码范围

| 阶段 | 具体动作 | 完成标准 | 估算 |
|---|---|---|---|
| 0　先测接手 | 用现有 Kit 和临时 Skill 文本，在目标客户端尝试原工程发现、首次授权、领取和编辑副本。记录客户端版本与必要权限 | 两端均能访问实际副本，或明确哪一端受阻。实际阻塞优先于安装体验优化 | 0.5 人日 |
| 1　做出候选包 | 修改 [build.mjs](../../../scripts/agent-kit/build.mjs)，复制新增的 `scripts/agent-kit/skills/godotai/SKILL.md` 并创建相对链接。修改 [cli.mjs](../../../scripts/studio/cli.mjs) 的帮助与 `init NEW_DIR` | 从解压目录运行短入口，能创建含空格的路径。目标已存在时失败且内容不变。已有子命令保持原行为 | 0.5–1 人日 |
| 2　打通首用和接手 | 更新[随包指南](../../../scripts/studio/README.md)、[工程指南](../../../scripts/agent-kit/starter/AGENTS.md)与[发布者说明](../../../scripts/agent-kit/README.md)。让页面复制的指引能定位实际 Kit 和原工程 | 新终端无环境变量也能申请授权。未激活时直接读取，已激活时按任务分流。开发仓库原启动路径仍可用 | 0.5–1 人日 |
| 3　验收同一份产物 | 复用 [handoff-live.mjs](../../../scripts/studio/handoff-live.mjs)，再由两种真实客户端交换先后顺序，各做一次两轮交接 | 下节证据齐全，记录候选摘要、实际结果、阻塞点和需人工代办步骤 | 1–1.5 人日 |

合计约 **2.5–4 人日**，假设有可用的匹配站点、浏览器、客户端和账号，不含等待试点、补齐既有放行项或解决新发现的平台限制。阶段 0 和打包可并行，阶段 1、2 合并后再冻结候选。

**实现约束**

- `init` 只接收一个尚不存在的目录，父目录已存在。沿用 CLI 定位随包 `site` 的方式找到同级 `starter`，在访问现有项目状态前调用 [copyProject](../../../scripts/studio/files.mjs)。只创建工程，不启动服务、不激活 Skill、不联网。缺少随包模板时说明需要完整 Kit。
- 复用[现有复制工程指引](../../../scripts/studio/ui/reviews.mjs)和 CLI 已生成的带引号命令。完整 Kit 下可让命令直接以绝对路径 `'/…/kit/studio'` 开头，保留原工程和可选状态路径，指引说明同目录的 `skills/godotai/SKILL.md`。源码开发模式保留原命令。无需改变服务协议或解析客户端类型。
- 发布者文档只写分发和构建。使用者读 `STUDIO.md`，Agent 按 Skill 找到它。测试计划格式和诊断例子只在原指南维护。无需新建脚手架包、Skill 安装器或常驻进程。

## 5. 怎么判断可以交给别人

**产物验收**　按[构建指南](../../../scripts/agent-kit/README.md)准备同版站点与依赖。用已有命令构建一次，在研发仓库之外、无源码依赖的新目录验收。以下命令由维护者从仓库根目录执行，已设置 `FULL` 和 `BROWSER_EXECUTABLE`。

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
node scripts/studio/handoff-live.mjs "$KIT"
```

现有联测开头用 `kit/studio init` 替代直接复制模板，再试一次重复创建并核对原内容。从同一个短入口启动和接手，保留原有错误候选、重启、导出重建与回退检查。另用只读 Kit、空目录、已准备浏览器的本机离线试一次首局录制。客户端模型联网需求单列。

**真实接手**　每次从新工程开始。沿用[前轮计分场景](../studio-p0-v3.zh-CN.md)，不再设计一套游戏题。

| 轮次 | 先手 | 无聊天历史的后手 | 要看到的结果 |
|---|---|---|---|
| A | Codex 原生发现 Skill | Claude Code 原生发现 Skill | 首轮实现左跳首奖翻倍，起跳后转向不改变奖励，创作者采纳。后手只改 Score 为 Points，旧规则仍通过 |
| B | Claude Code 用随包原件直接接手 | Codex 用随包原件直接接手 | 反向完成同一任务。后手能读到原评价和实际采纳版，导出后可独立复跑 |

每个客户端分别记录是否主动发现、是否能调起、是否需要手动指定文件、是否能写副本、是否需要研发人员代跑。直接读取成功不能算原生发现成功。客户端发现失败时仅说明支持已测通的直接读取路径。权限、误改原件、错误版本或无法保留已采纳规则等问题必须先解决。

**放行**　复用[Studio G0–G3 和 T12](../studio-feedback-v3.zh-CN.md#5-全链路验收表)已有证据，补齐缺项。核对随包许可证和第三方声明。通过后先邀请 5 位首次使用者，建议至少 4 人无需研发代操作完成「启动、发送反馈、试玩并采纳」。记录首次可玩耗时和卡住的步骤。该指标是试点目标。对外提供通过验证的原包，任何重打包都要重新核对。

## 6. 本次评估的证据与停止线

现有约 42 MiB 的候选包已校验并在独立临时目录解压。本次临时建立相对链接，实测能运行帮助、启动服务、收到首次未授权响应。单独调用现有 `copyProject` 成功复制含中文及空格的目录，重复复制被拒绝。放入两个客户端的占位文件后，工程摘要不变，副本未带入这两个目录。

以上验证了现有实现可复用。新命令、正式 Skill、真实客户端发现及双向换手仍待实施和验收。以前的双 CLI 身份联测只能证明服务流程。

首版到这里结束。只有用户反复卡在激活时才考虑 `activate`，下载和解压成为主要流失点再考虑 npm 引导器，实际试点被操作系统限制再扩平台。MCP、云端托管、全局安装、自动更新、多模板和独立 Skill 版本管理均留到有明确需求时。
