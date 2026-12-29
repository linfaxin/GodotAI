# GodotAI Studio V3 实现与验收记录

[产品方案和分阶段放行条件](studio-feedback-v3.zh-CN.md) · [创作者与 Agent 操作指南](../../scripts/studio/README.md) · [模块接口](../../scripts/studio/contract.md)

**当前可在本机用样例工程跑通试玩、并发反馈、外部修改、验证、采纳和交接。暂不开放外部试点。** 创作者可以在 Agent 工作期间继续玩、继续提意见。每个项目同时只允许一个开发批次或一个待裁决提案。模型账户、对话和工作方式由用户选择的外部客户端管理。

## 五分钟内看懂产品

1. 解压匹配的 Agent Kit。按 Kit 根目录的 `STUDIO.md` 启动创作者页。打开终端给出的本机地址，选择本次启动的授权文件。该文件只给创作者使用。
2. 选择「录制试玩」，按住右键连续标记。给其中一处写「跳台太难」，点「同处再提」写「第一跳高度别变」。另提全局意见「背景亮一点」，一次发送。收件、现场可读和验证结果分别显示。
3. 自选客户端在同一个工程根目录运行 `godotai-studio status --agent first`。在页面的「外部工具」确认授权。用 `feedback list --open` 查看未决项，用 `feedback show 1 --evidence` 核对第 1 条现场。命令入口在 Kit 的 `tools/node_modules/.bin/`。
4. Agent 用短号领取，如 `claim 1 2`，只修改返回的独立目录。按指南编写计划，用 `verify` 验证，通过后用 `submit` 提交候选。原版照常运行。试新版时可以保留原局，录新版前需先结束旧录制。
5. 分别给出「满意」「继续改」或暂不评价，再决定是否采纳整版。确认页列出变更文件和各条去向。只想要部分代码时，先退回重做。下一位 Agent 从最新采纳版本开始。创作者能从历史查看旧现场。「继续改」保留原文、原版现场和复评备注。后手可按短号读取，在新基线上重录验证。

## 实现落点

| 包 | 入口 | 关键约束 |
| --- | --- | --- |
| A 运行与 Kit | [构建](../../scripts/agent-kit/build.mjs)、[本机服务](../../scripts/studio/server.mjs)、[预览](../../apps/playground/src/studio-preview.ts) | 启动核对版本与资源，固定项目地址，每次启动更换凭证。游戏独立来源，控制接口只监听回环 |
| B 录制和反馈 | [运行时](../../apps/playground/src/studio-runtime.ts)、[归档](../../apps/playground/src/studio-archive.ts)、[发件箱](../../scripts/studio/ui/outbox.mjs) | 打点锁定附近步骤，同帧可有多个独立批注。文字与现场分别重试，批注串行写入，刷新恢复已保存前缀 |
| C 项目事务 | [账本](../../scripts/studio/ledger.mjs)、[项目](../../scripts/studio/project.mjs) | 每个项目使用独立 SQLite。写操作有回执，版本、修订、处置、评价与租约分别检查，旧确认不能覆盖新决策 |
| D 外部工具 | [CLI](../../scripts/studio/cli.mjs)、[工程指引](../../scripts/agent-kit/starter/AGENTS.md) | 每个客户端独立授权，服务只在内存记录最近一次列表的编号和修订，按需取帧或片段，支持澄清、领取、续租、验证和提交 |
| E 验证 | [构建与比较](../../scripts/studio/engine.mjs) | 冻结候选，核对用例、输入、存档和检查后跑一次完整回归。修复要求旧版存在失败，保留条件核对前后数值，视觉和手感交给创作者。可追加用例和检查。修改已有检查的预期值须经创作者明确接受 |
| F 评审交付 | [评审页](../../scripts/studio/ui/reviews.mjs)、[导出](../../scripts/studio/files.mjs) | 逐条评价、整版采纳。退回、暂存、导入和回退单独确认。仅向新目录导出，重试先核对身份和内容 |

## 本轮评审修订

- 反馈的原文、现场和「继续改」的备注分开保存。同帧改字复用原批注，已有证据可跨浏览器读取。未发出的重复编辑合并为一次写入。已经发送的操作仍按回执确认，避免覆盖其他页面的新修改。
- 原目录只和首次打开或上次导入的内容比较。服务启动、页面首次连接、打开版本页、采纳或 `status --inspect` 时检查。普通状态查询使用上次结果，测试确认不会再读取工程文件。导入原目录会生成完整候选，可能不包含 Studio 内部后续采纳的改动。
- CLI 隐藏租约和修订参数。列表一次读完，重启后重新列出再领取。验证、授权和导出共用项目回执，文件发布仍单独保留中断恢复需要的交付意图。同批只允许一个验证在运行，重验开始时上一份通过证明即失效。状态轮询按变更计数刷新，无需事件表和长轮询。预览缓存由服务统一管理。
- 验收卡逐条展示原值与候选值。工程回归中的保护条件跨轮生效。单轮计划不会自动写进工程测试。两轮样例含一次错误候选，旧版 `jobs` 目录约 648 MiB，清理临时回放后约 52 KiB。该数字仅指任务结束后的验证目录，不含原始归档、数据库、历史版本、工作副本和运行峰值。

## 复验

使用 Linux x86_64、Node 24、pnpm 10.11、普通 Chromium 和 Godot 4.8 Full/debug Worker Direct 单 PCK 站点。导出需系统 Python 3、glibc 和支持 `RENAME_NOREPLACE` 的文件系统。先依照 [Agent Kit 构建说明](../../scripts/agent-kit/README.md) 准备站点。以下命令在仓库根目录运行，`SITE` 为站点绝对路径。

```bash
export BROWSER_EXECUTABLE=/usr/bin/chromium
pnpm build
node --test --test-concurrency=2 scripts/studio/*.test.mjs scripts/agent-kit/*.test.mjs \
  packages/engine/test/playtest-*.test.mjs apps/playground/scripts/playtest-*.test.mjs
RUN=$(mktemp -d)
pnpm build:agent-kit --site "${SITE:?请设置 SITE}" --out "$RUN/kit"
mkdir "$RUN/clean"
(cd "$RUN" && sha256sum -c kit.tar.gz.sha256 && tar xzf kit.tar.gz -C clean)
export KIT="$RUN/clean/kit"
node scripts/studio/startup-live.mjs "$KIT"
node scripts/studio/browser-live.mjs "$KIT" --five-minutes
node scripts/studio/verify-live.mjs "$KIT"
node scripts/studio/handoff-live.mjs "$KIT"
(cd "$KIT/starter" && "$KIT/tools/node_modules/.bin/godotai-playtest" test tests/jump.json \
  --site "$KIT/site" --out "$RUN/case")
node apps/playground/scripts/browser-studio-runtime-test.mjs --archive "$RUN/case/jump.godotrecord"
```

要把浏览器实游和自动比较接起来，在 `browser-live.mjs` 结束后运行 `node scripts/studio/evidence-live.mjs "$KIT" "$BROWSER_RUN"`。将 `BROWSER_RUN` 指向该脚本首行输出的 `studio-live-*` 临时目录。它只适用于刚完成演练且还没领取的样例。脚本复用已授权的本机客户端，修改独立副本，验证两条意见并提请验收，保留其余四条待办。每次重跑请从新的浏览器演练开始。

实机脚本会生成临时工程、私有归档和测试报告。使用 `TMPDIR` 可指定空间充足的目录。Kit 自带的 starter 和把仓库 [Store Jump](../../examples/store-jump/AGENTS.md) 叠加到 starter 生成的工程有不同的代码、用例和构建身份。前者默认 1 个用例、5 项检查，后者为 5 个用例、104 项检查。不能混用证据。

## 实测与放行边界

自动化回归共 748 项通过，无跳过。浏览器组件测试使用真实 IndexedDB 和模拟运行时。实机脚本另行执行。五分钟录制和中断恢复数据来自前一轮实测。本轮重跑短局六条意见、原片段验证、两轮修改、外部交接及导出。各场景独立建工程，不能把多次结果视为同一局完整的人机验收。

| 关口 | 已验证 | 仍需验证 |
| --- | --- | --- |
| G0 可运行 | 校验压缩包后在新目录解压，启动并完成录制。缺资源、错版本、端口被占用、第二个服务和错误来源均被拒绝 | 在真正断网、无仓库的另一台目标机器复验，测试浏览器配置及站点数据被清理的提示 |
| G1 可反馈 | 五分钟实游脚本由 Chromium 自动操作，5 个局部标记和 1 条全局建议均可查。前 3 条在第 7、56、56 步，外部进程读取现场后原局继续至第 7325 步的末次标记。独立故障局丢弃首个写回执，跨页争锁，录制中核对 72 条同帧批注，停录后补写第 73 条。另一局刷新后恢复到第 31 步，补写到派生副本 | 实体键盘与中文输入法、空间耗尽和低配置性能。五分钟为现实经过时间，页面时钟按物理步估算 |
| G2 可迭代 | 两轮采纳，首轮部分满意、次轮保留首轮改动。过期裁决被拒绝。完整样例两轮各通过 5 个用例、104 项检查。左跳奖励原为 6 分，要求翻倍。误改成 594 分时虽然目标断言仍成立，系统仍拒绝该候选。改为 12 分后通过，第二轮重新录制验证其保留 | 完整体验仍需创作者判断手感与视觉。允许修改原位置的预期值，暂不允许删除原有检查、替换输入或移动检查位置 |
| G3 可交接 | 两个 CLI 身份、三次服务启动、首轮删除检查被拒、追加检查跨轮保留、次轮把跳跃计数改成 99 被拒、撤权、过期凭证、导出到新目录后重建回归、回退。另验事务前后强杀与导出中断恢复 | 真实 Codex 与 Claude Code 双向空白会话交接、磁盘写满和断电。此处没有调用外部模型 |

**调整已有规则。** 在完整样例中把地面向右速度从 360 调到 420，更新两个用例的 20 个预期值，保留原输入、检查步和字段。5 个用例、104 项检查通过。尝试直接采纳被拒绝，创作者接受新预期后版本才更新。新预期和候选代码一并采纳。

**从实游到候选。** 本轮用新解压的 Kit 跑了短局六条反馈演练。在没有本地原档的新浏览器会话中，将「地面向右快一点」改为「地面向右快一点，空中不变」。原归档摘要和帧 ID 保持一致。CLI 领取改写后的意见和「第一跳高度别变」，用各自的片段验证同一个候选。第 7 步横坐标从 99 增到 106，第 27 步的跳跃最高点高度和第 72 步的落地高度保持一致。此处比较 Store 的实际数值，屏幕取整值不能作为精确检查依据。候选已提交，另四条仍开放，采纳版未变。

**使用边界。** 仅在可信本机项目上运行。同一系统账号的文件权限高于应用授权，撤权无法收回客户端已读取的数据。录制包含输入、状态、存档和工程，回看提供帧状态和输入重演。刷新不能继续已退出的游戏进程。工程快照只包含 `game/`、`tests/`、`AGENTS.md`，要求 `game/src/start.ts` 与声明式 `tests/jump.json`。导出包含清单，匹配 Kit 另行交付，私有历史与待办保留在本机服务。

服务保留版本、开发目录、验证报告和归档，每个现场副本可能包含完整工程。单次上传上限 320 MiB，长期保存的原始资料需自行管理。建议先以工程副本内部演练。达到 G3 后再开展五位首次使用者测试，记录误操作、打点响应与文字确认 p95。当前自动化数据不足以证明可用性目标。
