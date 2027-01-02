# GodotAI Studio 单 Skill 开发者预览实施方案 V3

基线为 [GodotAI 62dc61e2](https://github.com/linfaxin/GodotAI/commit/62dc61e273f39a1000802f75647a494f2d0ef32f)。

**当前处于内部验证阶段。** 构建见 [Kit 指南](../../scripts/agent-kit/README.md)，进度见[实现与验收记录](studio-implementation.zh-CN.md)。公开试用与发行尚未放行。

## 1. 首版范围与取舍

用户在可信的 Linux x86_64 桌面安装一个 `godotai` Skill，明确调用它并描述玩法。Agent 准备 Node 24、npm/npx、配套 Chromium 和 Store Jump 工程，完成开发、自测、启动与续改。用户负责设计、授权、试玩和采纳。首次联网，接手限同机、同账号、原目录、原状态根与原 Kit。

| V2 的复杂度 | V3 决定 | 保留的保障 |
|---|---|---|
| 分开下载启动器和 Kit | 首版只交付一个内嵌 Kit 的 tgz，试用和公开沿用同一文件 | 可信 Skill 固定整包信息，沿用现有安装器的解包、校验、缓存与并发保护 |
| 新增浏览器开关 | 有图形桌面的交互式启动复用示例开窗，`--json` 只输出信息，不启动浏览器 | 固定浏览器配置，失败保留手动入口 |
| 新增实例握手、自动接管和 `reused` 字段 | 只恢复停服工程。运行中沿用 `busy`，进入原窗口授权 | 既有锁、只读历史核对、授权后的 `status` |

安装使用 `--install-only`，新建使用 `--new-project`，恢复使用 `--resume`。沿用现有示例入口和外链打包能力。无新增服务、IPC 消息、数据库表、项目配置文件、Git 同步或模型轮询。

## 2. 分发与启动

### A · 让 Skill 独立取得匹配 Kit

**发行端**　复用 [pack.mjs](../../scripts/studio-launcher/pack.mjs) 的 `--embed`。以[随包 Skill](../../scripts/agent-kit/skills/godotai/SKILL.md) 为唯一原稿，在 tgz 封包后生成对外的 `godotai/SKILL.md`，包含固定版本 HTTPS 地址、tgz SHA-256、Kit 版本和内层归档 SHA-256。保留包内已解压入口，避免把最终摘要写回包内。生成对外 Skill 前核对[许可材料](../../scripts/agent-kit/notices.mjs)，缺失就停止。

**安装端**　[启动器](../../scripts/studio-launcher/index.mjs) 完成平台和版本检查后，在读取 demo 绑定前处理只安装参数，调用原有 [install()](../../scripts/studio-launcher/install.mjs)。成功向 stdout 输出一行 `{kit,version,sha256,kitId}`，kit 为绝对路径，sha256 为内层摘要。失败退出非零，诊断写 stderr。不创建或打开 demo，不读写工程历史。

**Agent 操作**　先查匹配的原 Kit。首次安装在独立临时目录下载并校验外层摘要，校验通过后执行以下命令。安装成功核对版本和内层摘要。临时缓存随本轮安装结束清理，保留安装器管理的 Kit 与浏览器。npm 离线模式不覆盖首次下载。

```sh
npm_config_cache="$TMP_INSTALL/npm" npx --yes --offline \
  --package="$LAUNCHER_TGZ" godotai-studio --install-only --json
```

创建时复制 `starter/` 到未占用的新目录，在已有 `AGENTS.md` 记录版本与内层摘要，首版自测通过再启动。接手时只把工程里的版本信息当作匹配线索，下载来源和校验值来自可信 Skill 或原发行记录。`kitId` 仅标识站点清单。匹配失败不自动升级。

**完成标准**　真实 tgz 在中文空格路径、空 npm 缓存下安装成功。损坏包拒绝，重复安装复用，旧 demo 不受影响。记录真实包下载量、峰值磁盘和清理后占用。若目标机实测无法承受，再选已有外链模式，首版只维护一种发行路径。

### B · 让 Agent 安全启动和续接工程

[CLI](../../scripts/studio/cli.mjs) 复用[本机服务](../../scripts/studio/server.mjs)和[账本](../../scripts/studio/ledger.mjs)。服务已运行时直接申请授权。需要启动时，Agent 在可跨回合保留的本机交互终端中择一执行。曾指定 `--state` 时，全部命令沿用原值。

```sh
# 仅用于本轮刚创建、自测通过的新工程
"$KIT/studio" start --project "$PROJECT" --new-project

# 仅用于原工程停服后恢复
"$KIT/studio" start --project "$PROJECT" --resume
```

显式新建时持锁检查路径。遇到 `history_exists`，将本次新作复制到新目录再试。锁文件可在停服后重建，历史记录必须保留。

1. **只恢复已有历史。** `--resume` 要求显式原工程，与 `--demo`、`--new-project` 互斥。沿用原状态根。打开工程库前确认已有完整记录，持锁后只读核对规范路径、endpoint、初始记录、SQLite 项目行的工程与历史 ID、站点标识。新建逻辑不得在恢复时兜底。空库、错根无记录、缺文件或不一致均停止。检查封装在产品代码内，Agent 不直接读取状态库。
2. **已有进程。** 保留 `busy`，不抢锁、不另起端口。Agent 回到原窗口，用独立工具名申请授权。授权后由 CLI 核对 `status` 的工程路径、工程与历史 ID 和 Kit 标识。锁忙或 `unauthorized` 不能证明服务可用。若原窗口不可用且身份未确认，提示返回原终端或恢复原环境，禁止重建。
3. **成功启动。** 交互式 `start --project` 在图形桌面复用 [openDemo](../../scripts/studio/browser.mjs) 与持久浏览器配置。显示地址和授权文件路径即可继续，服务保留在终端。打开失败保留地址与服务。重启后用户自行选择本次授权文件，Agent 不读文件内容。自动化继续用 `--json`，原输出不变。

**完成标准**　覆盖新建、重复启动、停止后新工具名接手、原端口冲突、缺库、空库、错误状态根和历史错配。确认恢复前后历史、采纳版和地址一致，失败不产生新历史。若两套完整历史都指向同一路径，仅凭路径无法判定用户意图，要求提供原工程指引。

## 3. 交给 Agent 的工作

沿用[工程指南](../../scripts/agent-kit/starter/AGENTS.md)和 [Studio 指南](../../scripts/studio/README.md)。授权后先查 `status`。有 `workspace` 就继续原批次，其他工具已领取或有待验收提案时告知用户并停止。仅在没有批次和提案时查待办，无待办即结束。Agent 核对现场和同修订的评价备注，只在工作副本修改，按需续租，验证后提交。长期规则写进测试。

创作者决定采纳、回退、导出。原目录可能仍是首版。独立交付使用已采纳版的导出 `project/`，核对 `studio.json` 并独立复跑，按需把工程指南、源码、资源和测试纳入 Git。录制、反馈、状态与凭证留在本机。

## 4. 验证与放行

| 时点 | 任务与通过条件 |
|---|---|
| 同包联测 | 干净桌面只给已登录 Codex 可信 Skill 和「连续跳三次通关」。第三跳才通关。Agent 回合结束后用户仍能操作、标记和发送。改成第五跳通关，用户选「继续改」，仅在备注要求通关后显示星标，再整版采纳 |
| 空白会话 | 留一条未发草稿并停服。新会话仅拿同版 Skill 和原工程，换工具名恢复授权。核对草稿、历史和原反馈回放，完成备注要求。第四跳无星、第五跳通关且有星。导出独立复跑，另测断网重开、反馈重试、撤权、回退和不覆盖导出 |
| 外部试用 | 核对[安装验收](studio-install-first-run-v3.zh-CN.md)与[试点条件](studio-feedback-v3.zh-CN.md)。建议首版只承诺 Codex，须先确认并更新单端适用范围，否则沿用原双向交接要求。两次 Codex 会话不计作原 T12 通过。通过适用检查后邀请五名新人，至少四人无提示完成，失败和退出计入分母 |
| 公开发行 | 许可、试用和发布授权齐备后，发布已验收的同一 tgz。切换固定地址仅更新公开 Skill，匿名核对摘要并重跑首次安装后再推广。发生丢件、错绑、越权、覆盖或重复生效时停止放行 |

验收记录保留来源提交、包与 Skill 摘要、系统和客户端版本、下载与磁盘占用、耗时、失败及人工帮助。首页说明支持范围、首次联网、录制数据、站点清理影响和外部模型数据边界。
