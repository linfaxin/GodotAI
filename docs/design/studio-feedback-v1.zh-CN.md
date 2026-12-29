# GodotAI Studio · 一局试玩，多条反馈

**产品与技术设计 V1　｜　提案，供评审与试点实施　｜　代码基线 [0a2f2052](https://github.com/linfaxin/GodotAI/tree/0a2f205293d224ee19ea36a572e83469b7405fb9)**

> 创作者持续玩当前版本，随时标记现场、提出多条意见。用户选用的外部 Agent 在另一份工程中复现、修改和验证。新版准备好后，创作者决定何时试玩、逐条给出评价、是否采纳整版。

## 决策摘要

**建议立项，先验证从第一个标记到第二轮采纳的完整过程。** 首版面向独立创作者和已经会使用 Codex、Claude Code 等工具的小团队，限定本机、单项目、单个工程写入者。首个验收场景用有物理交互的 2D 单机关卡。让同一局里的第六条意见和第一条一样容易提交。

| 已确定的方向 | 这意味着什么 |
| --- | --- |
| GodotAI 要成为 AI 时代的 Godot | 引擎供不同 Agent 和平台复用。Studio 是第一方试玩与反馈工具，工程脱离 Studio 也能构建、测试和移交 |
| Agent 由用户选择 | 编程对话留在外部工具。Studio 不托管推理、不索取模型密钥。Agent 离线也可提交意见 |
| 用户通过实际操作表达意图 | 复用录制、回看和选帧。已有操作说明「发生了什么」，短文字说明「希望怎样」。未来用画面标注补充空间指向 |
| 一局可并发提意见 | 提交不等 Agent、不等上条验收、不强制结束录制。多条意见可以同帧、重叠、相互矛盾，或不指向具体时刻 |
| 创作者掌握版本 | 自动验证、主观满意、工程采纳和发布是四次不同的判断。Agent 不能代替创作者做采纳或发布决定 |

**本轮结论。** Chromium 实验已经验证，录制中可以穿插写入六条同帧意见、导出独立副本、继续写原局，并在 Node 中分别取出六份只含目标意见的片段。也复现了回执丢失后重复提交的问题。透传稳定 ID 的隔离实验消除了该重复。完整 Studio、真实游戏负载和两个外部 Agent 的端到端表现仍待试点。详见第 9 节。

**阅读路径**　创作者体验见第 1–3 节，工程边界与外部接入见第 4–7 节，实施、验收和实测见第 8–9 节。文中界面、服务、命令及目标均为提案。现有能力单独标明。

## 1. 一次真实的创作循环

创作者在自己选用的编程工具里提出游戏需求。Agent 拿到配套 Kit 与可编辑工程，运行基线用例，启动 Studio。Studio 显示正在玩的版本、是否正在录制、未送达数量。首次开启时解释录制内容、本地保存位置和关闭方式，允许关闭录制并仅提交文字。

下面是一局五分钟的目标体验。假定当前已采纳且正在试玩的是 v12。

| 时刻 | 创作者动作 | Studio 与外部 Agent 的响应 |
| --- | --- | --- |
| 00:12 | 按住向右键时标记，稍后写「地面向右再快一点」 | #1 记住按下标记时的位置。方向键继续生效 |
| 00:35 | 连标两次，补上「平台跳不上去」和「保留第一跳高度」 | #2、#3 独立列出，指向同一帧也不合并。Agent 把两条合成一个改动和一个保留条件 |
| 01:20 | 提交「怪物攻击前加预警」 | #4 到达时 Agent 已在处理前三条，留给下一批，不更改当前批次 |
| 02:05 | 提交「整体背景亮一点」 | #5 选择「整个游戏」，只带版本，不需要造一个时间点 |
| 03:18 | 看到 v13 已可试玩，选择继续本局 | 不重载、不切焦点、不改变 v12 的输入、存档或计时 |
| 04:32 | 标记「刚才穿墙了」 | #6 始终来自 v12。即使稍后采纳 v13，原证据仍指向 v12 |
| 局末 | 试玩 v13，对 #1、#3 满意，对 #2 选择「继续改」 | 可退回整版，也可明确选择「采纳 v13，保留 #2」。采纳后 #2 与 #4–6 进入下一轮 |

**关键取舍。** 用户可能同时想提六条，但不一定想一次评六个版本。默认按关联问题成批交付，每批可涉及多条反馈。新意见继续收集，Agent 每次完成一批后重新查询。Agent 可先交付第一条，不必等待用户结束整局。首版允许一个待决的可采纳候选，避免多份相互覆盖的工程。等待决定期间可分析下一批、补充证据。创作者可退回、暂存或要求修订当前候选，暂存释放候选位置，旧候选只读，重新提请采纳须复验。

## 2. Studio 应该怎样用

### 2.1 首屏与反馈入口

```text
┌ 试玩 v12  ·  正在录制 04:32  ·  本机队列可用       v13 可试玩 ┐
│                                                │ 反馈 6        │
│                                                │ 待验收 · v13  │
│                                                │ #1 向右加速   │
│                 运行中的游戏                   │ #2 降低难度   │
│                                                │ #3 保持跳高   │
│                                                │ 待处理        │
│                                                │ #4 攻击预警   │
│                                                │ #5 背景亮度   │
│                                                │ #6 穿墙       │
├  实况 ━━●━━━━②━━━━●━━━━━━━━━━━━━━━━━━━━━━●━━━  回看　返回实况  ┤
└  标记此刻　写反馈　全局建议　草稿 0　　　　版本与回退           ┘
```

- **专心玩。** 默认收起侧栏，画面外保留标记按钮与可配置快捷键。快捷键先检测与游戏动作的冲突，处理按下沿，过滤键盘自动重复。点击标记不抢游戏焦点。相邻标记在时间轴上叠成数字，展开后每条独立可选。
- **先标后写。** 按下即生成本地草稿 ID，保存当时的运行身份和目标步。草稿持久化成功才提示「已标记，稍后补充」。允许连续打点、批量补文字、放弃草稿。无内容的标记不进入 Agent 待办。全局意见可以跳过录制。
- **立即写。** 用户主动进入输入框时，单机游戏可暂停，先处理按键释放和指针取消，输入法选字不触发提交。发送或取消后恢复焦点，要求重新按下动作键。清楚区分「暂停」和「结束录制」。只恢复本次由 Studio 暂停的运行。暂停回执丢失时先查运行状态，不支持安全暂停时默认先标后写。
- **回看与更正。** 点击标记打开只读原现场，显示时间、版本和来源。用户可前后选帧，明确确认新的定位。录制中先用已保存的状态或独立冻结副本，不能直接调用原运行的历史浏览。实况未暂停时先让用户选「继续运行并查看副本」或「稍后看」。回看不接管原时间线。原画面不可用时明确显示可查询的状态、可重演的输入或仅文字。
- **反馈列表。** 默认按待我决定、处理中、待处理排序，支持按版本、时间、状态筛选。卡片显示意见、来源、证据可用性、关联候选及下一步。多选支持一次提交、标为相关或批量撤回，逐项显示成功与失败。撤回不删除已交付的历史。

### 2.2 创作者只需要理解三种结果

| 看到的文案 | 事实与下一步 |
| --- | --- |
| 「已保存在本机，等待同步」 | 浏览器已持久化，项目服务尚未确认。可以继续玩，重连后自动重试。若连本地写入也失败，明确提示「尚未保存」，保留输入供复制 |
| 「已提交 #6，现场准备中」 | 项目服务已确认文字和版本，Agent 可读。帧仍在落盘或副本排队，不能声称已可复现 |
| 「v13 可试玩，涉及 3 条」 | 构建已经实际启动，有逐条证据或明确的人工检查项。点开才切换试玩。失败的构建只显示原因与重试入口 |

「已提交」不代表有人在处理。只有有效领取记录才显示「处理中」。界面不根据 CLI 是否安装猜测 Agent 在线状态。提示允许键盘访问，状态同时用文字表达。

### 2.3 创作者与 Agent 的反向交互

一条反馈可附一项具体澄清请求，例如「希望第二跳更高，还是增加空中横向距离？」。创作者选择选项或补一句话，形成新修订。Agent 也可以请求「请从这个检查点再跳一次」，回传新录制。自由讨论留在外部工具，Studio 只保留与这条意见有关的决定和依据。

## 3. 反馈与版本的规则

### 3.1 拆开保存、处理、证据和采纳

| 维度 | 状态流转 | 谁能改变 |
| --- | --- | --- |
| 送达 | 本地草稿 → 待同步 → 服务已收，失败可按原请求重试 | 浏览器与本机服务 |
| 反馈处理 | 待处理 → 处理中 → 待验收 → 已解决。可转待补充、继续改、已撤回 | Agent 领取和提请验收，创作者补充、撤回和决定结果 |
| 现场 | 无需现场、待定位、已定位、可重演、仅供查看、现场缺失 | 录制端与复验工具，按实际证据更新 |
| 候选 | 草拟 → 已构建 → 可试玩 → 已采纳或退回。另有验证失败、已过期、已暂存 | 工具报告构建事实，创作者决定整版去留 |

「满意」绑定反馈修订与候选，只在相应版本被采纳后计为已解决。基线本已满足的反馈可由创作者看过证据后直接关闭。验收时的「继续改」先存为针对该候选的评价。整版裁决时在同一事务内创建后续修订，避免提前作废尚可采纳的候选。独立编辑需求则立即增加修订号。旧评价和报告可回看。撤回、过期或被替换的反馈不能被迟到的任务改回「已解决」。

### 3.2 并发下的裁决

| 情况 | 决策 |
| --- | --- |
| 同帧同文连续两次提交 | 两次主动操作有两个 ID。一次操作重试使用同一 ID。不得按文字或时间窗口去重 |
| 新意见在批次中途到达 | 保存并发事件，当前批次成员固定。下一轮从完整待办补读，防止漏掉窗口内的新意见 |
| 「更快」与「保持原速」 | 保留两条，先核对适用条件和版本。无法同时满足时只挂起相关条目，列出冲突，请用户选择 |
| 处理中被编辑、移动标记或撤回 | 修订号递增，旧结果留档。本批不得按旧修订提请采纳。剔除相应改动或按新要求重新构建验证 |
| 仍在玩 v12，但当前已采纳 v13 | 在 v12 复现，检查 v13 是否仍存在，再从 v13 派生候选。禁止把 v12 的验证结果贴在 v13 上 |
| 一版三条，两条满意 | 退回整版并保留两项偏好，或明确整版采纳并让第三条继续开放。若用户要求只保留两项，Agent 必须重新交付一个完整候选 |
| 已采纳后回退 | 新增一次指向旧工程快照的采纳记录，递增基线代次。受影响的已解决项进入「待复核」，历史评价保留。旧试玩可继续 |

**四个指针分别显示。** 正在玩的版本、已采纳的工程、某条反馈的来源、候选修改的基础可能各不相同。即使回退到同一内容，也要用新的基线代次拒绝回退前的旧提交。

## 4. 产品边界与部署

### 4.1 选本机服务，浏览器负责交互

```text
创作者 ── 浏览器 Studio ── 受限本机接口 ── 项目服务 ── 项目库、快照、构建索引
              │                              │
      独立试玩页 + 归档 Worker              项目 CLI ── 用户选择的外部 Agent
              │                              │
       当前版本与浏览器存储             隔离工作目录 + 独立验证进程
              └───────── 匹配的 Godot 运行时、工程格式与验证工具 ─────────┘
```

| 方案 | 优点 | 取舍 |
| --- | --- | --- |
| 只复制反馈引用或导出文件 | 最容易跨工具，且可离线携带 | 保留作兜底。单靠复制需要创作者反复转交，难以观察批量进度 |
| 工程目录里共享 JSON 文件 | 接入简单，Agent 直接读写 | 可作只读导出。多写入者、重复提交、撤回和游标恢复会让目录最终承担数据库职责 |
| **本机服务 + CLI + SQLite** | 同一入口处理权限、幂等、领取、快照和版本决定，跨会话可恢复 | 首版推荐。需要管理进程、浏览器授权、清理和离线恢复 |
| MCP 或厂商事件接口 | 部分宿主可提供原生工具发现和通知 | 等 CLI 语义稳定后按需映射。不能以宿主可主动唤醒为前提 |

**复用边界。** 从 [Agent Kit](../../scripts/agent-kit/README.md) 启动，先增加一个 Studio 模式。复用 [现有启动脚本](../../scripts/agent-kit/play.mjs) 的目录检查、双来源服务和播放器，以及 Playground 的录制、回看和比较组件。当前脚本是特定模板的单次运行入口，需补常驻项目服务、固定版本路由和服务发现。无需先统一全仓 CLI 或改动 Godot 内核。

- 引擎负责运行、输入、状态、原生观测、构建身份与可复演归档。只补通用录制能力缺口。
- Studio 和项目服务负责草稿、待办、版本决定、授权、存储预算及进度显示。反馈业务状态不写入游戏 Store。
- 外部 Agent 自行规划、编辑、编写测试、解释结果和组织修复。Skill 或工程指南描述已安装工具和接手步骤，不注入特定厂商的全局配置。
- 运行态隔离。创作者占用一个固定构建和自己的存档。Agent 在独立进程、独立浏览器数据目录和测试存档中运行。若本机资源不足，排队或暂停后台验证，先保住正在玩的版本。

### 4.2 首版数据模型

创作者面对工程、版本、录制、反馈四类对象。项目服务内部用批次、证据和评价表达多对多关系。

| 记录 | 最少要保留的内容 |
| --- | --- |
| 工程与基线 | projectId、已采纳 versionId、单调递增的 generation、工作目录上次同步摘要、配套 Kit 与运行时身份 |
| 版本 | versionId、父版本、源文件清单摘要、资源及依赖、buildKey、artifactId、releaseId。候选另记 baseVersion 与 baseGeneration |
| 录制与快照 | recordingId、运行 ID、源版本、时间线、归档实例、快照文件摘要、实际末步和末帧。浏览器本地文件名不能单独作为跨进程身份 |
| 反馈与修订 | feedbackId、rev、原始文字、sourceVersion、作用域、作者与时间。局部反馈另有录制、时间线、步号、frameId 和定位质量。短号 #6 仅在项目内展示 |
| 批次与候选 | 固定成员 (feedbackId, rev)、基础代次、写入租约、工作副本、候选版本、变更摘要，成员允许标为「需要补充」 |
| 逐条证据与评价 | 来源快照、归档意见 ID、文字摘要、比较计划摘要、目标步、运行与构建、观察结果、未验证项、创作者决定。一个候选可以有多份计划 |
| 事件及回执 | 项目内单调序号、操作 ID、输入摘要、受影响对象、结果引用。状态变更与事件在同一服务事务中提交 |

**业务 ID 与归档 ID 分开。** 一个用户反馈跨修订保持相同业务 ID。每个需要归档批注的修订分配一个稳定 UUID，重复提交沿用它，新修订另建批注并指向历史。原文字、修订、来源帧和证据绑定在一起。仅依赖输入时间线摘要无法识别文字变化。反馈的传输、证据补齐、领取、评价有各自事件，补齐证据不会改变用户原意或无故作废批次。

### 4.3 从一次标记到可复现证据

1. **锁定用户指向。** 在标记时记录版本、运行、录制、时间线和当时可辨识的目标步。界面显示的墙钟时间只作辅助。能关联呈现帧时注明「画面已定位」，只能读取最近提交步时明确显示「附近位置」，允许回看校正。绝不拿用户写完文字时的最新一帧冒充原帧。
2. **先收意见。** 浏览器在本地事务中写草稿与待发送操作。用户提交后，服务先保存文字、作用域与来源，返回稳定短号。无帧的全局建议到此即可处理。Agent 不必等待完整归档才知道有新任务。
3. **在原写入端补批注。** 只让持有录制权的 Worker 写归档。等目标步确认落盘后，核对归档、时间线与帧 ID，使用修订对应的 UUID 写入非空批注，读回后上报。目标未提交时等待，目标丢失时保留文字和故障原因。浏览器不能把本机 SQLite 与 OPFS 当作同一个事务。
4. **合并快照请求。** 同一录制最多一个完整导出在途，短时间的新意见合并，后到的排在下一批。优先在 Agent 请求证据、录制结束或切版前导出。复用 `exportLiveSnapshot`，以副本实际 playhead 为准。副本可能包含请求之后的帧。逐条确认版本、时间线、帧、归档意见 ID 与文字摘要，不在副本内的条目保持待补。
5. **独立保存并验证。** 服务将文件写入临时区，验证摘要、文件预算、可移植性和目标关系，持久化为只读对象后再提交索引。原局仍可推进。每个快照按内容存一次，索引复用。精确到某条反馈的片段只在需要时派生，不能每点一次就复制全工程。
6. **中断后对账。** 浏览器保留未确认操作，连接恢复后按操作 ID 查询，未完成才重试。若服务已有文字但归档缺失，补证据即可。若浏览器已关闭，Agent 只能使用服务已接收的副本，重新打开 Studio 后再续传未完成的证据。若批注已写但回执丢失，查同一 UUID 或用同一参数重试。相同 ID 不同内容返回冲突。服务已收、浏览器已存、现场可重演分别给出回执。

**容量处理。** 首版使用有界完整录制，预先展示剩余预算。当前非滚动上限为 36,000 步，按每秒 60 个纯物理步估算约 10 分钟，纯输入步、帧大小、文件或设备配额可让录制提前结束。归档文件上限 320 MiB。达到预警线先保存已有证据，明确提示停止录制、另开一局或继续仅提文字。若运行时需要重启，先征求用户选择。对仍有未完成反馈的录制禁止自动裁剪或覆盖。后续再验证滚动保留、跨段续录和资产去重。

## 5. 外部 Agent 如何接手

### 5.1 一个无前文的会话

工程内短指南告诉 Agent 从哪里找匹配 Kit、如何确认项目、怎样试跑和交付。新会话先查当前已采纳工程和未完成任务，再选择一批。外部工具不支持常驻时，用户只需在外部会话发一次「处理本项目待办」，或粘贴不含凭证的项目与反馈引用。

以下是**拟议接口**，命令名用 `studio` 表示由 Kit 提供的入口。当前仓库未提供这一组命令。已有 `godotai-playtest` 用于归档与验证。

```bash
studio status --json
studio feedback list --open --json
studio feedback show 2 --evidence
studio claim --items 1@1,2@1,3@1 --base v12 --generation 9 --op req-42
# 在领取回执给出的隔离目录改动和试跑，按批次生成有版本身份的验证结果
studio verify --batch b7 --plan checks.json
studio candidate submit --batch b7 --report result.json --op req-43
studio events wait --after 104 --timeout 25
```

| 操作 | 约定 |
| --- | --- |
| status / list | 返回项目、正在玩与已采纳版本、能力、当前候选、领取状态。列表在同一读取快照中带回事件游标，分页固定快照。缺证据的反馈也必须可见 |
| show / evidence | 默认只返回意图、来源、可用证据与缺口。详细帧、截图、回放按需索取。未授权路径不给出任意文件读取能力 |
| claim / renew / release | 项目服务在一个事务内比较基础版本、代次和所有成员修订。全批成功才给限时写入租约、代次和独立工作目录。租约凭证由 CLI 私下管理，示例 ID 不是凭证 |
| clarify | 指明反馈、修订、所缺信息和问题。挂起相关项，释放不再使用的写入权。其他意见可继续提交和分批处理 |
| verify / candidate submit | 服务根据实际快照和运行查询报告，拒绝只靠 Agent 自报通过。复核租约持有者、代次、有效期、候选来源、成员修订。提交成功释放写入权 |
| events wait | 在当前 Agent 仍在执行时进行有界长轮询。超时返回空结果和游标。先处理完事件再保存进度，断线可重投，游标过期重新列出全部未完成项 |

### 5.2 让两个客户端读到同一件事

以 #2、#3 同帧的情况为例。下面是 `feedback list` 的精简回执样例。示例 ID 已缩短，正式协议保留完整身份。未取得冻结副本时，Agent 已能合并理解需求，不能把「已定位」当作「已重演」。

```json
{
  "projectId": "jump-lab",
  "accepted": { "version": "v12", "generation": 9 },
  "cursor": 104,
  "items": [
    {
      "id": "F2", "number": 2, "rev": 1, "sourceVersion": "v12",
      "text": "平台跳不上去", "status": "open",
      "anchor": { "recordingId": "R8", "timeline": "original", "step": 2097, "frameId": "K9" },
      "evidence": "snapshot_pending"
    },
    {
      "id": "F3", "number": 3, "rev": 1, "sourceVersion": "v12",
      "text": "保留第一跳高度", "status": "open",
      "anchor": { "recordingId": "R8", "timeline": "original", "step": 2097, "frameId": "K9" },
      "evidence": "snapshot_pending"
    }
  ]
}
```

后续的「证据就绪」事件附快照摘要与可用条目列表。若此时 #2 已经改写，旧事件只能补充旧修订的历史。客户端须用服务核对最新修订，不根据事件到达顺序决定结果。

### 5.3 领取和恢复的边界

- **一份工程一个有效写入者。** 多读者可并行看证据，创作者可随时提交。两个 Agent 同时领取，只有一个成功，另一个收到忙碌与到期信息。即使各领不同反馈，也不能在同一可写目录开发。
- **租约只保护服务管理的提交。** 超时接手递增代次，重新派生目录。过期工作副本只读留档，迟到提交不得冲掉新结果。若用户授权外部 Agent 直接编辑原工程，Studio 只能检测文件变化。
- **避免死等。** 首版默认按需拉取。用户可让活跃会话等待一段时间或处理完现有待办即结束。CLI 不能唤醒已退出的 Codex 或 Claude Code。无连接时显示「已保存，等待读取」，始终可复制引用。
- **错误可恢复。** 回执至少包含操作 ID、是否生效、当前修订与建议下一步。遇到忙碌可退避，过期要重查，证据不全补录或人工核对，结果未知先查回执。不要用新的操作 ID 盲目重试有副作用的请求。

## 6. 候选验证、验收与交付

### 6.1 从一个候选到多份结论

1. 在反馈来源构建上复现，记录输入、原始现象和证据缺口。若已采纳版本前进，先检查新基线是否仍存在问题。在当前工程副本中修改，固定构建输入。创建验证计划时同时列出要改善的条件和上轮要保留的条件。
2. 只对**不再增长的副本**运行候选比较。现有计划一次至多绑定一条反馈。需要在反馈帧判定时，保留从起点开始的执行前缀，导出止于该步、只包含指定意见的片段。需要检验后果时明确选更晚的验证末步，说明原因。第 0 步可作观察，不能作为现有候选验证的唯一末步。
3. 复用相同的候选产物，每条分别记录原版与候选运行、断言、固定检查和结果。验证进程独立于玩家页，不能让比较、回放或采纳操作关闭玩家的运行。再跑工程级回归，覆盖反馈之间的相互影响。
4. 提交前核对全部报告指向同一候选工程与构建，展示改动列表、已验证项、未验证项和如何试玩。若重建后身份变化，旧报告只能作为历史依据。创建和提交候选时都要核对当前基线。待验收期间若独立改写了关联需求，需撤回提案并重新验证。

| 反馈类型 | 验证方法 | 给创作者看的结论示例 |
| --- | --- | --- |
| 可复现缺陷 | 原版重现，候选用相同输入、目标断言、保护范围和工程外固定检查。原版至少一项不满足，候选全部满足 | 「原输入已重跑，角色没有越过左墙」 |
| 保留原有行为 | 用回归模式核对两版已有目标，并用独立项目测试补充细节。不能假设修复检查会自动沿用上轮条件 | 「首跳峰值和落地时刻已单独复查」 |
| 画面、难度、手感 | 保障可启动和基本交互，提供前后画面或试玩入口，显式要求人工评价 | 「攻击前已出现提示，请判断是否看得清」 |
| 新增机制或不兼容录制 | 在新版设计新的场景用例。标清旧输入在哪一步失去意义 | 「旧回放无法证明新操作，已提供新版检查点」 |

构建失败、错版、已知关键回归失败不得进入可采纳状态。对仅能人工判断或原证据缺失的条目，保留「人工待验」及原因，允许用户在实玩后明确确认。机器报告中的 `insufficient-evidence` 和 `mismatch` 永远保留原值。人工选择不得伪造工具通过。

### 6.2 试玩、采纳与回退

点「试玩 v13」在独立运行中打开。优先用经过核对的原始输入到达可比位置。若分歧使定位失效，展示首处差异并提供从开局试玩。禁止把 v12 的进程内存直接当作 v13 的检查点。资源只够一局时明确提示需要先结束或保存 v12。两版存档分开，退出候选回到原版或明确标注可恢复位置。

**采纳是一次工程决定。** 界面列出完整候选、未满意项、风险和可回退版本。只有创作者可以确认。服务校验基线代次及所有仍纳入的修订，在同一事务中更新已采纳指针、逐条结论和事件。失败保持旧基线。未评价项保持开放。退回或暂存时仍有效的未解决项返回待处理或待补充，解除候选占位，保留原版与验证历史。

### 6.3 本地源码怎样交还

首次导入记录用户目录清单摘要，保存不可变的可重建工程。首版用服务保存的已采纳快照派生下一轮，始终显示「已采纳版本」「用户目录同步状态」。每次采纳生成可独立取走的版本目录，包含源码、场景、资源、测试、指南、依赖与匹配工具标识。对 Store Jump 至少交付 `game/`、`tests/`、`AGENTS.md` 及 Kit 标识。

首版默认导出新目录，用户原目录保持原状。若原目录被用户或外部 Agent 修改，展示差异，允许将外部改动另行导入成候选。导出到同盘临时目录，核对清单后改名交付，遇重名停止，供重试。导出失败保留已采纳快照并标注「尚未导出」。回退同样生成独立目录。只有在覆盖冲突、断电恢复和多文件一致性经过实测后，才考虑原位同步。

### 6.4 一次裁决的可见结果

在版本确认框中，明确告诉用户「采纳 v13 的全部改动，包括仍需调整的跳跃。#1 和 #3 将解决，#2 继续改。当前正在玩的 v12 不受影响。」提供「采纳整版并继续改」「退回重做」「先不决定」。避免只给一个含义模糊的确认按钮。

| 裁决后 | #1 与 #3 | #2 | #4–6 | 已采纳基线 |
| --- | --- | --- | --- | --- |
| 采纳整版并继续改 | 已解决 | 新修订，等待下一批 | 保留 v12 来源，先在 v13 复核 | v13，代次 10 |
| 退回重做 | 保留满意偏好，回到待处理 | 带补充要求重新处理 | 不变 | v12，代次 9 |
| 先不决定 | 保留本版评价 | 保留本版评价 | 继续收件 | v12，代次 9 |

「先不决定」仅关闭确认框并保留当前候选。若要释放候选位置，明确选择「暂存」。后续正式采纳时再核对基线和所有相关意见。

## 7. 隐私、资源与故障处理

| 风险 | 首版要求 |
| --- | --- |
| 网页访问本机服务 | 只监听回环地址，固定工程身份，校验 Host、Origin 和会话权限。控制页面与游戏内容分离来源，校验跨窗口消息来源。CLI 凭证保存在工程外，不放入链接、日志或游戏进程 |
| 归档含源码、输入与存档 | 默认本地保存。首次连接向用户说明外部 Agent 可能把读到的内容发送至其模型服务。默认只给摘要，按授权取现场，导出前说明包含哪些数据。录制游戏输入，不记录反馈框键盘流 |
| 反馈文字与导入项目不可信 | 反馈是项目数据，不扩展工具权限。执行项目脚本、读取文件、重演和访问网络按既有授权隔离。禁止路径越界、符号链接逃逸与拼接 shell 命令 |
| 空间不足或服务退出 | 查看按项目与录制统计的占用。先清理可再生成的派生片段和无引用快照。保护未解决反馈及已采纳工程。删除仍被引用的证据须列明影响、经确认并更新可用性 |
| 写入超时、浏览器崩溃 | 重新打开到最后确认步，查服务回执和本地发件箱。未经确认的帧不得声称已保存。不能定位的条目保留文字并允许补录 |
| 版本更新与正在游玩冲突 | 服务保留有活跃运行引用的不可变资源，禁止后台构建覆盖同名 URL。新版本只提示，不主动刷新玩家页 |
| 旧版意见与新基线不一致 | 原版复现和新基线复核分开记录。队列和所有报告明确区分已观察、无法复现和等待人工决定 |

## 8. 实施顺序与验收门槛

### 8.1 从一次可演示的工作流开始

| 顺序 | 交付与主要位置 | 通过条件 |
| --- | --- | --- |
| M0　录制端验证 | 在 engine 的 BrowserPlaytestStore、归档 Worker 补稳定 ID，添加真实浏览器回归。用单独的试玩入口收集草稿，复用现有录制写入端 | 保持右移时连标，同步重试后同帧六条仍为六条。导出可独立打开，原局继续。未提交的未来帧无法被误绑 |
| M1　首个可用版本 | 在 Kit 增加本机服务与 CLI，Studio 接入反馈列表、固定版本、批量领取、独立验证和验收。优先复用现成的试跑和归档命令 | 一个真实外部 Agent 在用户仍玩 v12 时返回可玩的 v13。用户逐条评价、采纳整版、继续下一轮。新会话只用工程、工具和待办即可接手 |
| M2　可交付试点 | 增加离线恢复、故障注入、回退、迁移导出和独立工具互操作验收。用第二种外部 Agent 重跑同一任务 | 同一套 Kit 和工程在两种客户端完成交接。原工程无意外覆盖，撤回与过期拒绝生效，导出能在干净目录重建 |
| M3　按实际瓶颈扩展 | 画面区域标注、精确对照试玩、更长录制、更多模板、轻量 3D、MCP、异机接入 | 先记录文字难以指向、重演不全、服务不可达或接手失败的真实案例，再选择扩展项 |

**第一轮不做**内嵌聊天与模型管理、完整场景编辑、多人同时写同一工程、自动合并冲突、任意外部 Godot 项目零改造接入、云端发布或无限回放。仍保留普通源码交付。短期使用 Kit 既有 Linux x86_64、Node 24、Chromium、Godot 4.8 Full/debug 组合和受控 Store，不能把这个验证范围外推到所有目标设备。

### 8.2 试点验收清单

| 编号 | 操作 | 可观察的结果 |
| --- | --- | --- |
| T1　连续表达 | 实玩五分钟，按第 1 节提交六条，含同帧两条和全局一条。按住方向键标记，再切换中文输入 | 游戏未因标记中止或误触发动作，无粘键。时间轴五个局部标记，列表六条，原帧不随补写时间漂移 |
| T2　送达与恢复 | 服务离线提交，恢复后丢掉一次回执，刷新页面，重发原操作。另主动再提一条同文意见 | 重试不重复，主动再提会新增。刷新后草稿、意见、原帧均可核对 |
| T3　边玩边改 | Agent 领取前三条，用户继续新增三条。后台构建、录制、导出同时发生 | 首批成员不变，新增三条可查询。用户仍控制原角色。新版角标不强制跳转 |
| T4　部分满意 | 对同版两条满意，一条继续改，随后明确采纳。第二轮修正剩余问题且复测前两项 | 整版只采纳一次，两条已解决，一条进入下一轮。第二轮有新的验证依据和人工结论 |
| T5　冲突和中断 | 两个进程同时领批次、持有者中断、租约到期后接手。期间改写要求或撤回一条 | 只有当前持有者能提交，旧修订与旧租约被拒，未涉及条目仍可处理，旧工作副本可找回 |
| T6　错版和回退 | 在 v12 标记，采纳 v13 后再处理旧标记，随后回退。用回退前的代次提交 | 可分别读 v12 证据与 v13 复验。迟到提交失败，基线与目录状态可核对 |
| T7　证据不足 | 强制超限、空间不足、删除未授权副本、模拟构建不匹配、关停录制进程 | 仅展示确认保存部分，文字保留。缺失的现场不能显示为验证通过。未授权删除被拒绝 |
| T8　无前文交接 | 客户端 A 提交并由创作者采纳，关闭会话。客户端 B 只读工程指南和工具，重建、查询未完项并继续 | 无需转抄聊天或手工修代码。保留此前行为，独立目录可启动。记录未覆盖的环境及人工介入 |
| T9　权限与隔离 | 游戏页面尝试发出采纳请求，外部编辑器更改用户原目录，Agent 测试使用自己的存档 | 游戏端无权采纳，目录冲突未被覆盖，真实玩家存档未被验证过程修改 |

### 8.3 判断体验是否值得继续

首轮建议取 5 位创作者，各完成一局多反馈和两轮迭代。再让两种外部 Agent 用同一套任务对照「纯文字转述」和「带现场的反馈」。轮换先后顺序，保持工程、预算、设备和验收条件一致。小样本先记录逐局结果和失败原因，不宣称统计显著。

| 指标 | 口径与首轮目标 |
| --- | --- |
| 连续提交完成率 | 启动试点的所有局中，能在不重启本局、不等 Agent 的情况下提交六条的占比。建议至少 4/5，记录中途退出 |
| 反馈完整性 | 对每次用户明确提交核对 ID、修订、帧与版本。T1–T9 中丢件、重试重复、错绑、覆盖脏目录均为零容忍 |
| 操作延迟 | 分开测按键到提示、到本地持久化、到项目服务确认、到证据可用。建议本机健康时提示 p95 ≤ 100 ms、服务收件 p95 ≤ 1 s，快照不阻塞提交。报告样本数和最慢值 |
| 现场带来的收益 | 同一任务比较需要用户重复说明的次数、首次正确定位比例、反馈到可试玩候选耗时与成本。记录后台验证对前台帧时间的影响 |
| Agent 独立完成率 | 全部指派批次含启动失败与超时中，在预算内无需人代写代码或代跑检查、能交付可复验候选的比例。分首轮与换会话报告 |
| 两轮采纳率 | 已有可玩首版的试点项目中，创作者在无手工编码下连续采纳两次且通过约定回归的比例。另列已提交仍未解决的反馈数，避免以采纳掩盖漏项 |

**继续投入的条件。** 如果提交安全性不达标，先修保存和恢复。如果 Agent 能复现但用户反复转述，先改善定位、证据摘要与澄清。如果技术检查通过而采纳率低，回到手感比较和验收体验。只有真实批次长时间排队且单写入者成为瓶颈时，再试验分支隔离与并行候选。

## 9. 可行性验证记录

### 9.1 已有能力与差距

| 依据 | 已有事实 | Studio 还需完成 |
| --- | --- | --- |
| [归档写入](../../packages/engine/src/playtest/archive.ts#L3364) · [录制写权](../../packages/engine/src/playtest/capture-ledger.ts#L91) | 可在同一写入端记录非空意见，同帧可有多个 ID。指定相同 ID、同帧同文重试会读回既有结果 | [浏览器入口](../../packages/engine/src/playtest/browser-store.ts#L408) 与 [Worker](../../packages/engine/src/playtest/archive-worker.ts#L688) 当前未传递调用方的反馈 ID。增加透传、冲突测试与跨存储对账 |
| [工作台标记](../../apps/playground/src/workbench/playtest-panel.ts#L2049) · [玩家提交](../../apps/playground/src/playtest-bundle-player.ts#L582) | 现有常用操作会先结束录制 | 另开不结束录制的快捷路径，分开「标记」「提交」和「结束」 |
| [录制中导出](../../packages/engine/src/playtest/archive-worker.ts#L713) · [工作台导出](../../apps/playground/src/workbench/playtest-panel.ts#L4782) | 在线备份可在副本上结束录制。副本可能包括备份进行期间的写入。并发导出有忙碌限制 | 单录制串行导出、合并需求、按快照实收内容核对每条意见、持久化转交 |
| [候选计划](../../apps/playground/src/playtest-candidate.ts#L81) · [CLI 验证](../../scripts/playtest-run.mjs#L797) · [采纳](../../apps/playground/src/workbench/playtest-panel.ts#L1837) | 当前候选要求完整来源前缀和明确末步，单计划最多关联一条意见。采纳会校验来源并关闭当前运行 | 从独立副本逐条验证，按同一构建汇总，在项目服务中完成整版决定，不能让后台直接接管用户的面板 |
| [归档 CLI](../../scripts/playtest-archive.mjs#L255) · [反馈服务](../../scripts/playtest-feedback-server.mjs#L169) · [本地发件箱](../../apps/playground/src/playtest-feedback-outbox.ts) | 已有按帧读反馈、在线发布版片段收件与重试机制 | 还缺跨录制的项目待办、修订、外部领取、候选批次和本地交付。可复用相应原则，不能把玩家收件箱直接视为任务队列 |
| [录制预算](../../packages/engine/src/playtest/game.ts#L34) · [文件预算](../../packages/engine/src/playtest/archive.ts#L54) · [交接记录](../engine-next-stage.zh-CN.md) | 有界完整录制与 Store Jump 两轮独立会话交接已有依据 | 真实长局、异步并发和跨客户端接手需要一起验收 |

### 9.2 本轮实际运行

在 `0a2f2052` 的隔离源码树中重建包，避免本机旧 dist 缺少 `candidateChecks` 导出影响结论。构建环境为 Linux x86_64、Node 24.15.0、pnpm 10.11.0。浏览器实验使用 Node 24.19.0、Chromium 154.0.8037.57、真实 Dedicated Worker、SQLite WASM 和浏览器 OPFS。实验改动只在临时打包时注入。

| 实验 | 观察到的结果 | 可以下的结论 |
| --- | --- | --- |
| 选定回归 | 构建成功，229 项通过，0 失败、0 跳过 | 现有归档、录制、恢复、候选及发件箱相关测试通过，不能等同于 Studio 验收 |
| 同帧连续提交 | 第 1 步写入后，交错发出六条意见与第 2 步写入。得到六个唯一 ID，提前指向第 3 步被拒 | 可以复用底层的录制中批注。仍需 UI 与本机项目队列 |
| 在线备份与消费 | 一边导出一边追加第 3 步，副本末步为 3 且已完成，原局仍在录制并推进到 4。Node 读取副本，六条各自导出目标单条片段，6/6 通过便携性与目标身份检查 | 导出不必终结原局。返回的末步不能写死为请求时的 2，也不能保证包含下一步 |
| 重试对照 | 原接口重发第一条后总数为 7。隔离版本只给浏览器和 Worker 增加 ID 透传，重发后总数为 6 | 稳定 ID 可修复该路径的重复。跨库超时、重启、错内容重试仍需 T2、T5 |
| 长序列探测 | 注入透传后，以 60 步一批写到 18,000 步，导出同时再写一步。副本到 18,001，原局到 18,002，文件 9,510,912 字节。本次批量写入区间约 24.1 秒，导出与并发追加合计约 1.69 秒 | 证明该合成负载下可完成，支持将导出放到后台。没有测真实游戏五分钟的帧率、资产体积和延迟分布 |
| 领取模型 | 两个 Node Worker 用独立 SQLite WAL 连接逆序争领 100 条，每 5 条同步。三轮各 100 条，无重复首领。旧租约、旧修订和提前接手均被拒。无同步时出现过一方领完全部 | 条件更新可用于互斥，公平性没有保证。此实验只覆盖逐条 SQL 模型，工程级整批租约仍需实现和故障测试 |

**证据边界。** 浏览器实验使用仓库 `portable-record` 合成帧与占位资源，运行了真实归档代码。没有启动完整 Godot 游戏、执行真实物理重演、实测键盘焦点、联调 Codex 或 Claude Code，也没有验证多文件同步。六份片段能打开，不代表游戏行为已修复。实际交付前保留 T1–T9 的门槛。

### 9.3 复验方法

在对应提交、安装匹配依赖的隔离检出中，用 Bash 执行。以下命令只覆盖上表第一行。其他浏览器实验见下方折叠附录。

```bash
pnpm build
node --test \
  packages/engine/test/playtest-{archive-*,capture-*,recovery,record-output,recording,strict-rolling,budget}.test.mjs \
  apps/playground/scripts/playtest-{candidate,feedback-outbox,approval,cli-budget}.test.mjs
```

<details>
<summary>附录　复现录制中提交、导出、重试与 18,000 步探测的完整脚本</summary>

在隔离检出根目录将下方 JavaScript 保存为 `studio-probe.mjs`。脚本仅监听随机本机端口，创建临时浏览器会话，将实验副本写入 `work/`。需本机 Chromium，可用 `BROWSER_EXECUTABLE` 指定路径。注入仅适用于上述提交的构建输出，不修改源码或磁盘上的库。第一次预期复现 7 条，后两次预期为 6 条。负载耗时随机器变化。

```bash
mkdir -p work
node studio-probe.mjs
STUDIO_ID=1 node studio-probe.mjs
STUDIO_ID=1 LONG=1 node studio-probe.mjs
```

```js
import {DatabaseSync} from 'node:sqlite'
import {createServer} from 'node:http'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {chromium} from './apps/playground/node_modules/playwright/index.mjs'
import {build} from './apps/playground/node_modules/esbuild/lib/main.js'
import {adaptPlaytestDatabase as adapt} from './scripts/playtest-sqlite.mjs'
import {createPortableFixture,frame} from './packages/engine/test/fixtures/portable-record.mjs'
import {PlaytestArchive} from './packages/engine/dist/playtest/archive.js'
const files={'/':['text/html','<!doctype html><title>Studio</title>'],'/playtest-sqlite.wasm':['application/wasm',readFileSync('apps/playground/node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm')]}
files['/sqlite3-opfs-async-proxy.js']=['text/javascript',readFileSync('apps/playground/node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3-opfs-async-proxy.js')]
files['/favicon.ico']=['image/x-icon','']
const inject=process.env.STUDIO_ID==='1'
const plugins=inject?[{name:'id',setup(b){
 b.onLoad({filter:/playtest\/(archive-worker|browser-store)\.js$/},({path})=>{
  const contents=readFileSync(path,'utf8')
   .replace('request.text, request.frameId)', 'request.text, request.frameId, request.feedbackId)')
   .replace('frameId }, text, signal)', 'frameId }, text, signal, feedbackId)')
   .replace('step, frameId, text }, signal)', 'step, frameId, text, feedbackId }, signal)')
  return {contents}
 })
}}]:[]
for(const [url,entry] of [['/worker.js','apps/playground/src/playtest-archive.worker.ts'],['/store.js','packages/engine/dist/playtest/browser-store.js']]) {
 files[url]=['text/javascript',(await build({plugins,entryPoints:[entry],bundle:true,write:false,format:'esm',platform:'browser'})).outputFiles[0].contents]
}
const db=adapt(new DatabaseSync(':memory:')), archive=await createPortableFixture(db,7)
const assets=db.all('SELECT * FROM assets').map(a=>({...a,bytes:[...a.bytes]}))
const s=createServer((req,res)=>{const f=files[req.url.split('?')[0]];if(!f){res.writeHead(404).end();return} res.writeHead(200,{'content-type':f[0],'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'}).end(f[1])})
await new Promise(r=>s.listen(0,'127.0.0.1',r))
let browser
try {
browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE||'/usr/bin/chromium',headless:true})
const page=await browser.newPage()
page.on('pageerror',e=>console.error(e));page.on('console',m=>{if(m.type()=='error')console.log(m.text())})
await page.goto('http://127.0.0.1:'+s.address().port)
const n=process.env.LONG==='1'?18000:2
const download=page.waitForEvent('download',{timeout:120000})
const result=await page.evaluate(async({header,assets,frames,n})=>{
 const {BrowserPlaytestStore}=await import('/store.js')
 const w=new BrowserPlaytestStore(new Worker('/worker.js',{type:'module'}))
 const {id}=await w.create(header,'{}')
 for(const a of assets) await w.putAsset({...a,bytes:Uint8Array.from(a.bytes)})
 await w.completeBuild()
 const path='original'
 const lease=await w.claimCapture(id,{generation:1,captureId:1,runId:header.recordingRun.runId,requestedPath:path,cut:0,destination:path})
 const add=i=>w.append(path,[frames[i>2?i-n+1:i-1]],id,0,lease)
 await add(1)
 const target=await w.frameTarget(id,{timeline:path,step:1})
 const keys=Array.from({length:7},()=>crypto.randomUUID())
 const note=i=>w.addFeedback(id,target,'意见 '+i,undefined,keys[i])
 const saved=await Promise.all([note(1),note(2),note(3),add(2),note(4),note(5),note(6)])
 const ids=saved.filter(i=>i.feedbackId).map(i=>i.feedbackId)
 const early=await w.addFeedback(id,{timeline:path,step:3},'future').then(()=>true,()=>false)
 const start=performance.now()
 for(let i=3;i<=n;i+=60){
  const batch=Array.from({length:Math.min(60,n-i+1)},(_,j)=>{
    const step=i+j, f=structuredClone(frames[3])
    f.store.count=f.extension.step=f.clock.iteration=f.clock.physicsFrame=f.clock.rendersBeforeStep=f.step=step
    f.assertions.reached=step>=5
    return f
  })
  await w.append(path,batch,id,0,lease)
 }
 const before=performance.now()
 const [copy]=await Promise.all([w.exportLiveSnapshot(id,{timeline:path,firstCaptureStep:1}),add(n+1)])
 const after=performance.now()
 const dup=await note(1)
 await add(n+2)
 const count=(await w.feedbackAt(id,path,1,null)).items.length
 const live=(await w.summary()).paths[0]
 await w.finish(path,'complete',id,0,lease,n+2)
 w.close()
 const a=document.createElement('a');a.download='snapshot.godotrecord';a.href=URL.createObjectURL(copy.file);a.click()
 return {ids,count,early,duplicate:!ids.includes(dup.feedbackId),head:copy.playhead.step,state:copy.paths[0].state,live,size:copy.file.size,writeMs:Math.round(before-start),exportMs:Math.round(after-before)}
},{header:archive.header,assets,frames:[1,2,n+1,n+2].map(i=>frame(i)),n})
const meta=result
console.log(browser.version(),JSON.stringify(meta))
assert.equal(new Set(meta.ids).size,6)
assert.equal(meta.count,inject?6:7);assert.equal(meta.duplicate,!inject);assert.equal(meta.early,false); assert.equal(meta.state,'complete');assert.equal(meta.live.state,'recording');assert.equal(meta.live.through,n+2)
const out='work/copy-'+crypto.randomUUID()+'.godotrecord'
await (await download).saveAs(out)
const source=PlaytestArchive.open(adapt(new DatabaseSync(out)))
await source.validatePortable()
const notes=source.feedbackAt('original',1,null).items
assert.deepEqual(notes.map(i=>i.feedbackId).sort(),meta.ids.sort())
for(const {step,frameId,feedbackId} of notes) {
 const copy=adapt(new DatabaseSync(':memory:'))
 await source.extractClip(copy,'original',1,step,{feedbackTarget:{step,frameId,feedbackId},feedbackScope:'single',replayPrefix:true})
 const clip=PlaytestArchive.open(copy);await clip.validatePortable()
 assert.equal(clip.feedbackAt('original',1,null).items.length,1)
 assert.equal(clip.header.clip.feedbackTarget.feedbackId,feedbackId)
}
console.log('6/6 single-feedback extractions and portable checks passed')
} finally {await browser?.close();s.close()}
```

</details>

---

**相关决策依据**　[GodotAI 长期产品方案](../product-strategy.zh-CN.md) · [引擎与平台边界](../engine-goals.zh-CN.md) · [试玩归档指南](../playtest.zh-CN.md) · [Agent Kit](../../scripts/agent-kit/README.md) · [候选验证设计](jsx-first-author-api-v19.zh-CN.md)
