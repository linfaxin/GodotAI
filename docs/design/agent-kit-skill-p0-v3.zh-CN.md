# GodotAI Agent Kit + Skill 分发实施方案 · 第三版

**状态　候选包已构建，自动化验收通过。真实客户端交接尚待验证，外部试点暂缓。** 首版让创作者用已有的本地 Coding Agent 完成试玩、反馈和采纳。另一客户端无需聊天历史，也能找到已采纳版、读到追改备注并保留原玩法。

本版为当前实施依据。[第一版](archive/agent-kit-skill-p0.zh-CN.md)和[第二版](archive/agent-kit-skill-p0-v2.zh-CN.md)已归档。基线为 GodotAI `d4742b10` 加工作区已有 Studio 改动。短入口、随包 Skill 和跨终端复制指引已实现。

## 1. 只交付一个配套包

沿用 `kit.tar.gz` 和外部 `kit.tar.gz.sha256`。借鉴 1Game 的[同版依赖](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/cli/src/commands/init.ts#L97-L147)、[激活与直接读取分开](https://github.com/1GameEngine/1game-engine/blob/7b01f612/packages-public/skill/README.md#L8-L47)、[从真实产物验收](https://github.com/1GameEngine/1game-engine/blob/7b01f612/scripts/pack-consumer-smoke.mjs)。GodotAI 已预装匹配的工具、站点和模板。包内只新增两项。

| 路径 | 决定 |
|---|---|
| `kit/studio` | 相对符号链接，目标为 `tools/node_modules/.bin/godotai-studio`。所有命令继续用现有 CLI |
| `kit/skills/godotai/SKILL.md` | 唯一 Skill 原件。默认可直接读取，常用客户端可按需激活 |

一套 Store Jump 模板已够用。首版不加 `init`、`activate`、安装器、独立 npm 包、MCP 或版本服务。创建工程和激活都用现有文件操作。保持引擎、权限模型、工程清单和项目协议不变。

## 2. 用户如何完成第一轮

仅支持可信本机的 Linux x86_64、Node 24、Chromium 和随包的 Godot 4.8 Full/debug Worker Direct Store 工程。用户自备模型客户端。创作者在有界面的 Chromium 中试玩，自动测试可用配套的 Headless Shell 143。导出另需 Python 3 和 Linux renameat2。

**首次打开**　在只含两个交付文件的新目录里，先对照可信发布说明核对摘要。将浏览器路径换为真实可执行文件。随包 `STUDIO.md` 首屏提供以下步骤，并附[包内 Playwright 准备浏览器的方法](../../scripts/agent-kit/README.md#解压试玩和继续开发)。

```bash
(
  set -eu
  sha256sum -c kit.tar.gz.sha256
  tar -xzf kit.tar.gz
  export BROWSER_EXECUTABLE="/absolute/path/to/chromium"
  test -x "$BROWSER_EXECUTABLE"
  mkdir -- my-game
  cp -R -- kit/starter/. my-game/
  ./kit/studio start --project "$PWD/my-game"
)
```

目录已存在时停止，不覆盖或启动旧工程。想定制首版时先省略最后的启动命令。将 Kit、新工程和自测浏览器的绝对路径交给 Agent，按工程指南修改新副本并自测，完成后由创作者设置浏览器路径再启动。已有工程直接使用原 Kit 和原状态目录启动，服务已在运行时直接接手。

**反馈与接手**　创作者保留服务终端，打开本机地址并亲自选取授权文件，试玩、标记、发送反馈，再从「外部工具」复制工程指引。不要把授权文件给 Agent。新客户端从原工程打开，使用独立工具名申请访问。获准后按已采纳版本领取，在工作副本修改，验证后提交。创作者试玩并决定是否采纳。

**可选激活**　临时会话直接读取明确给出的 `/实际路径/kit/skills/godotai/SKILL.md`。想让客户端发现 Skill，在原工程执行下列命令后重开会话。已有同名目录时先核对来源，不覆盖。

```bash
KIT="/absolute/path/to/kit"
base=.agents/skills          # Claude Code 改为 .claude/skills
test -f "$KIT/skills/godotai/SKILL.md" &&
  mkdir -p "$base" && mkdir "$base/godotai" &&
  cp "$KIT/skills/godotai/SKILL.md" "$base/godotai/"
```

[工作副本和导出](../../scripts/studio/files.mjs)仅包含 `AGENTS.md`、`game/`、`tests/`。激活文件留在原工程。跨机提供 `studio.json`、`project/` 与同版 Kit，接手者按需重新激活。要建立独立历史，在导出工程使用 `start --new-project --project /绝对路径/project`。私人归档和历史待办不随工程转移。

## 3. 实施分工

A、B 可并行，C 的测试可同步编写，最终联测使用 A、B 合并后的同一候选。以下为熟悉仓库且已有匹配站点和浏览器时的估算。

| 工作 | 最小代码改动 | 完成条件 | 估算 |
|---|---|---|---|
| A　打包与指南 | [build.mjs](../../scripts/agent-kit/build.mjs) 在工具安装后、生成压缩包前建相对链接并复制新增 `scripts/agent-kit/skills/godotai/SKILL.md`。更新[随包指南](../../scripts/studio/README.md)和[发布者说明](../../scripts/agent-kit/README.md) | 换目录解压可运行，Skill 与原件一致。用户仅凭包内指南能开始 | 0.5–1 人日 |
| B　跨终端连接 | [cli.mjs](../../scripts/studio/cli.mjs) 修正已有 `status.cli` 命令，[reviews.mjs](../../scripts/studio/ui/reviews.mjs) 缩短现有复制文案 | 从空白终端申请授权，返回的原工程和版本与页面一致，另一工具名需独立获批 | 0.5 人日 |
| C　成品联测 | [browser-live.mjs](../../scripts/studio/browser-live.mjs) 复用页面授权段验证复制命令，[handoff-live.mjs](../../scripts/studio/handoff-live.mjs) 换用短入口并保留原有回归 | 真实剪贴板、双 CLI 身份交接、错误候选、导出和回退均通过 | 0.5 人日 |

### A 的 Skill 写什么

用 `name: godotai` 与简短的 `description` 限定 GodotAI Kit 和 Studio 任务。正文只写以下三条路径及权限边界。

- **首版定制**　先确认 Kit 和新工程位置，读新副本的 `AGENTS.md`，按改动选择自测。工程已被 Studio 管理时改走反馈流程。
- **Studio 提案**　从短入口所在目录找到 `STUDIO.md`，按「外部 Agent 接手工程」操作。先列出反馈，核对正文、修订和评价，再按实际短号领取。只修改 `claim` 返回的 `workspace`，先读其中的 `AGENTS.md` 和 `tests/jump.json`。计划放副本外，`verify --plan` 通过再 `submit`。无待办时等创作者提交反馈。
- **独立交付**　在导出的 `project/` 下用 `node "$KIT/tools/play.mjs"` 完成回归和玩家页检查。单独执行浏览器自测时设置该终端的 `BROWSER_EXECUTABLE`，Studio 的 `verify` 使用服务进程的环境。

不要从激活副本的位置猜测 Kit，也不要读创作者凭证。命令细节由 `STUDIO.md` 维护，玩法和回归约束留在[工程指南](../../scripts/agent-kit/starter/AGENTS.md)。不再复制一套操作手册。

### B 的复制指引如何避免串用身份

CLI 继续生成一条连接命令，复用已有路径转义。使用原工程 `original` 和解析后的状态根 `root`，始终附上绝对 `--project`、`--state`。Kit 入口来自正在运行的工具，不能从用户传入的 `--site` 推测。源码开发模式保留原来的 `node …/cli.mjs` 入口。

复制内容中不预填固定的 `--agent codex`。显式参数优先于 `GODOTAI_AGENT`，照抄固定名称可能让另一工具沿用旧授权。沿用现有身份机制，让客户端选择自己的固定名称并在每次调用时传入。页面只需给出简短提示和基础命令。建议使用下列文案。

```text
请从入口所在目录读取 STUDIO.md。每次调用都追加 --agent 和当前工具的独立名称。
首次未授权时等我在页面批准，再用原名重试。不要读取授权文件。
'/实际路径/kit/studio' --project '/原工程' --state '/状态根目录' status
```

后续替换子命令，保留同一组路径和身份。随包指南的 `studio()` 示例也要带上实际状态根。客户端必须能连接本机服务、修改状态目录内获准的副本并在副本外写计划。受阻时释放批次或由创作者撤权，记录阻塞步骤，不回写原工程。

## 4. 一次打包，按实际入口验收

按使用指南[生成开发包](../../scripts/agent-kit/README.md#生成开发包)，再[准备浏览器](../../scripts/agent-kit/README.md#解压试玩和继续开发)并设置 `BROWSER_EXECUTABLE`，最后回到仓库根目录执行[交付验收](../../scripts/agent-kit/README.md#交付验收)。使用同一份压缩包，核对解压后的相对链接和 Skill 原件。两个联测脚本由维护者在仓库中运行，不随包交付。

- 浏览器联测只在服务进程设置非默认 `XDG_STATE_HOME`，启动时不传 `--state`。点击「复制工程指引」，核对剪贴板中的命令确实引用解压入口、工程和状态根。换工作目录，清除 `KIT`、`GODOTAI_AGENT` 和 `XDG_STATE_HOME`，只补工具名，不能手工补路径。首次应为 `unauthorized`。刷新请求、批准并重试后，核对返回的 `projectPath`、`versionId` 与页面一致。新名称仍须申请授权。
- 交接联测沿用现有双身份、三次服务启动和真实失败候选。保持对暂态断言变化、错误计分、独立重建和回退摘要的检查。脚本直接传递状态参数，不能据此判断复制功能或模型是否读过备注。

**现场验收复用 [Studio G0–G3](studio-feedback-v3.zh-CN.md#5-全链路验收表)。** 在无研发仓库、浏览器已准备好的离线环境按随包说明完成首局录制，计入 G0。将以下两次换手直接计入 T12，其他已有证据核对适用版本后复用。

| 换手方向 | 如何验证 Skill |
|---|---|
| Codex → Claude Code | 新工程中分别激活。在提供完整指引前只给自然任务和连接参数，分别记录技能列表可见、实际调用和人工提示。有疑问时用随包原件继续，不把任务完成算作主动调用 |
| Claude Code → Codex | 另用一个未激活同名 Skill 的新工程，显式给出随包原件的绝对路径，验证无激活也能完成 |

两次都用无聊天历史的后手，按同一任务验收。

1. 创作者发两条意见，试玩标记要求「左跳首奖翻倍，起跳后转向不改变奖励」，文案要求「将 Jump target 改成 Goal」。首轮把两条转向用例写进工程 `tests/jump.json`。第 1 步跳并按方向，第 2 步松跳，第 6 步转向，第 13 和 22 步检查分数。左转右均为 12，右转左均为 6。仅写入临时计划不算完成。
2. 创作者确认玩法通过，对文案选「继续改」，只在备注写「保留 Goal，把 Score 改为 Points，字号不变」，再采纳整版。不给后手泄露备注要求。后手要从同修订 `lastReview` 找到要求，只改文案，保留首轮工程用例和预期。
3. 确认新版画面、字号和四个计分检查点，确认原工程未改。任选一个方向的最终采纳版独立导出，按 T11 复跑工程并检查玩家页。检查命令退出码和测试报告，玩家页能打开也可能存在断言失败。

## 5. 本轮候选验收

候选基于上述工作区构建。Linux x86_64、Node 24.15.0、pnpm 10.11.0、Godot 4.8.stable、Chromium Headless Shell 143。压缩包共 43,873,104 字节，整包 SHA-256 为 `08d65ed829263847f4288c426d67d129f1cba45092026377f887b09004546051`。此值仅对应本次归档。

| 验收项 | 已核对的结果 |
|---|---|
| 构建与自动化 | 仓库构建成功。Kit 31 项、Studio 90 项、引擎 Playtest 33 项，共 154 项通过，无跳过 |
| 解压与连接 | 校验文件、相对链接、随包 Skill 和指南均通过核对。浏览器实际复制的命令在另一工作目录首次发起授权，批准后工程和版本相符，第二个名称需单独申请 |
| 离线使用 | 仅开放回环网络，不挂载研发仓库，Kit 只读。首局录制、五项跳跃断言、重演、玩家页操作通过。Studio 可打点、发送反馈、恢复回放和导出片段 |
| 自动交接 | 两个 CLI 身份、三次服务启动。第 1 步 checkpoint 异常和误改计分均被拒绝。导出工程四个用例复跑通过，第 13 和 22 步左转右均为 12 分，右转左均为 6 分。独立玩家页显示 Goal、Points。回退后重新导出的工程摘要与初始工程相同 |
| Skill 发现 | Codex CLI 0.172.0-alpha.2 在工程激活前未列出，激活后列为已启用。Claude Code 2.1.358 在项目激活后列出 godotai 技能与斜杠命令 |

**未完成的验收**　Codex CLI 的登录状态无法刷新，Claude Code 未登录。尚未证明模型会主动调用技能，也未完成两种真实客户端的 T12。自动交接中的文案正文已经包含 Points，不能据此推断真实接手者读到了仅在备注中的要求。两端登录后按第 4 节使用本次原包完成双向验收，并记录客户端版本、人工协助和阻塞。

**外部试点暂缓**　核对 G0–G3 的其他放行证据和第三方许可声明后再试点。按原计划先邀请 5 位新用户，记录需研发代办的步骤。放行时通过已有 Release 附件或受控目录交付已验收的原包和校验文件，保留来源提交、环境及可信整包摘要。服务的 `kitId` 只标识站点清单。
