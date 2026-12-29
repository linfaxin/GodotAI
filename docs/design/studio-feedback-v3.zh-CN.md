# GodotAI Studio V3　边玩边提意见，换一个 Agent 也能接着改

**产品与实施方案 · 第三轮独立评审**　产品代码基于 [0a2f2052](https://github.com/linfaxin/GodotAI/tree/0a2f205293d224ee19ea36a572e83469b7405fb9)，评审基线为 [V2](studio-feedback-v2.zh-CN.md)（提交 `77247964`）。本文可单独用于立项、拆任务和验收。[V1](studio-feedback-v1.zh-CN.md) 和 V2 保留作设计记录。下文的 Studio 界面、服务和命令均为拟议实现，第 9 节单列实测。

> 创作者在 v12 里连提六条，约定第一跳高度要保留。自选的外部 Agent 先交回一个可玩的 v13。创作者继续玩完原局，试过新版再决定是否整版采纳。明天换一个 Agent，它能读懂还差什么、什么不能改，并从正确的版本开始。

## 0　开工判断

**可以让六个工作包同时启动首项开发。整条产品线分阶段放行。** 第一次联调先看这个场景。角色还在移动，创作者已经在同一处留下「跳台太难」和「第一跳高度别变」两条意见。另一个进程读到了两条原话，还能独立打开现场。关掉外部工具再启动仍可取回。任何一步失败，都能说清文字和现场分别保存到了哪里。

**V2 的 4.8 构建阻塞已解除。** 本轮从源码生成并解压 Kit，Store Jump 五个用例、104 项断言全部通过。另在真实游戏中写入六条局部批注，副本可独立重演，原局仍在推进。下一项阻塞是把这条路径交给创作者使用，接上稳定入口、浏览器发件箱、服务与外部 CLI。G0 的运行环境已经可用。G0–G3 均尚未整体验收。

| 决策 | 当下范围 | 禁止越过的边界 |
| --- | --- | --- |
| 立即开工 | A–D 一起做真实游戏收件，E 复用既有验证器跑正确及错误候选，F 做评审交互和导出故障测试 | 跨包共同实现第 3 节契约。先做同一工程、同一运行、两条意见的演示 |
| 需先过验收 | G0 创作者入口，G1 持续反馈，G2 两轮修改和采纳，G3 独立交接 | 允许提前做隔离测试。未过 G2 不移动真实项目基线，未过 G3 不开放外部试点 |
| 暂不排期 | 多写入者、自动合并、云端多人、长时无限录制、跨构建续玩、通用场景编辑和模型专用插件 | 等真实续改数据指出缺失能力。内嵌 Agent 不在产品方向内 |

### 相对 V2 的关键修订

| 审查结果 | V3 决定 | 影响 |
| --- | --- | --- |
| 旧缓存版本不匹配，本轮已构建 4.8 并跑通真实录制、重演和回归 | 从准备环境推进到真实工程联调，仍单独验收创作者入口和断网重建 | A、E |
| 原首屏同时出现时间轴、进度和验收，打点与打字对焦点的要求不同 | 首屏只留试玩、版本、录制与两个操作。打点不停局，写字可主动暂停，支持一次发送多条并分项确认 | B、F |
| 离线先改后撤，另一页抢先改到同号修订。仅凭修订号会误撤别人写的内容 | 每条单独排队，后继依赖前序成功回执。内容与处置变化都更新该条的操作依据，搁置后恢复也会过期 | B、C |
| 编辑离线排队后才出现批次、候选或新评价，迟到编辑会撤销用户没见过的工作 | 提交同时核对用户看见的影响范围。需要重新确认时只挂起这条，原稿可复制 | C、F |
| 同末步、同时间线摘要的两个副本分别只有一条和两条批注 | 逐条核对副本。即使没有新帧，补入批注也触发补导。区分归档完整、原局活跃和本条有证据 | B、C、E |
| 并发写批注挤掉写帧与停录，补齐文字仍可能断档 | 在浏览器先收多条，写入归档最多一条在途，优先保存游戏进度和结束命令。超过 64 条时也必须能翻页找齐 | B |
| V2 要求固定列表快照，尚缺整组翻页与增量读取的恢复规则 | 页组读全才安装游标，事件只推进到最后成功消费的一条。历史回执独立于事件保留 | C、D |
| 目录发布后、写回执前退出，重试时成品可能已被移动或修改 | 先持久化交付意图和清单，再以系统级不可覆盖操作发布。仅在成品身份与内容一致时补回执 | C、F |

## 1　长期形态与最小产品

GodotAI 面向开发游戏的 Agent 提供可独立使用的引擎、工程、运行和验证工具。Studio 把创作者的试玩体验变为可定位、可修改、可验收的工程任务。创作者掌握意图、优先级、采纳、回退和发布。外部工具可以更换，已采纳的行为、测试、版本和未决事项跟着工程走。长期以一个没有聊天记录的新会话能否独立交付下一版衡量产品。

| 入口 | 使用者首先获得什么 | 长期积累 |
| --- | --- | --- |
| 用户自己的 Codex、Claude Code 等 | 从工程指南发现运行命令和授权待办，能重演、改源码、测候选 | 统一的项目及运行接口，按需读取证据。讨论和模型账户留在外部客户端 |
| 本机 Studio | 全屏试玩、标记、反馈卡、候选对比和版本历史 | 经作者确认的设计取舍、保留条件和可回归的真实案例 |
| 运行时与 Agent Kit | 可独立重建的代码、场景、素材和工具 | 构建身份、输入、状态、可核对的运行事实。任何客户端都能用同一套工具 |
| 玩家交付物 | 创作者明确选定的可玩版本 | 后续增加受控玩家反馈和发布通道，私人录制与源码单独授权 |

**产品取舍。** 自由对话发生在外部客户端。Studio 不托管模型、不保存模型密钥、不要求对话历史，界面只保留与具体意见关联的澄清和裁决。用户侧录制足以承载首版的操作示范。想改变的位置可以打点、回看、补录，无法演示的期待用文字补充。框选、画笔、运行时拖动物体等能力，等真实任务证明文字加录制仍表达不清再做。与[长期产品方案](../product-strategy.zh-CN.md)中对话入口的分工以此为本轮建议。

**首版范围。** 独立作者或小团队，本机单项目，Linux x86_64、Node 24、Chromium 普通持久配置、Godot 4.8 Full/debug Worker Direct、单 PCK、受控 Store 的 2D 单机关卡。先以 [Store Jump](../../examples/store-jump/AGENTS.md) 验运动、跳跃、奖励、重开，以 [Store 模板](../../apps/playground/playtest-template/App.tsx) 验归档与目标比较。两套工程分别取证，不能串用。用户可以并发提意见，多个工具可读、可分析，每个项目同时只允许一个批次改工程或一个提案待裁决。

## 2　创作者如何使用

### 2.1 从首局到下一版

第一次从匹配 Kit 打开工程，展示工程名、来源目录、当前采纳版和录制会保存的内容。用户选「录制试玩」或「仅试玩」。可复制一段不含凭证的工程指引，粘到自选 Agent，授权在本机完成。Agent 未启动也能收件，未被领取时显示「已提交，等待读取」。原工程有外部修改时先展示差异，明确选择导入新候选或继续已采纳版本。

```text
┌ 试玩 v12    ● 录制中 02:05                   v13 可试玩 ┐
│                                                         │
│                       游戏画面                          │
│                                                         │
└ [标记此刻]    [反馈 6]    待补字 1 · 待发 2 · 已送达 2 · 待同步 1 ┘

展开反馈                                           [返回游戏]
  00:35  跳台太难             已送达 · 现场可读     [回看]
         第一跳高度别变       已送达 · 正在处理     [同处再提]
  01:20  落地前给个提示       本机已存 · 待同步
  [全局建议]    [发送已填写的 2 条]           [查看版本]
```

| 时刻 | 创作者动作 | 系统行为 |
| --- | --- | --- |
| 00:12 | 按住向右键打点，稍后补「地面向右快一点」 | #1 锁定打点位置，游戏继续移动 |
| 00:35 | 标记跳台，写「跳台太难」并点同处再提，写「第一跳高度别变」 | #2、#3 共用一帧，分别是改善和保留。发送后可各自修改、撤回、验证。Agent 可领取 #1–3 |
| 01:20 | #4「落地前给个提示」 | 前三条已领取也能提交，已领取成员保持不变 |
| 02:05 | #5「背景亮一点」 | 全局意见只关联当前版本，未录制时仍可发送 |
| 03:18 | v13 准备好，继续玩 v12 | 新版本只显示角标，不抢焦点、不切版、不覆盖存档。此时刻用于演练，不承诺生成速度 |
| 04:32 | #6「刚才贴墙后卡住了」 | 仍关联 v12。若更紧急，可搁置原提案，优先处理 #6 |
| 局末 | 试 v13，#1、#3 满意，#2 继续改 | 若三条合批通过验证，确认「采纳 v13 全部改动，留下 #2、#4–6」。下一轮从 v13 开始，旧现场仍能看 |

### 2.2 打点、书写和回看

- **打点只留位置。** 画面外常驻按钮，游戏持有焦点时阻止鼠标按下转移焦点。每次主动打点创建独立草稿，存储提交后才显示「已标记」。保留键盘可达入口。预览宿主明确支持后再开放专用快捷键，同时处理按下、松开、重复与输入法组合，避免游戏收到同一动作。
- **写字由用户选择时机。** 可先连打点，局末补字。选择暂停书写时，释放按键、指针捕获和游戏热键，收到本局暂停回执才显示暂停。没有暂停能力时明确提示实况仍推进，允许收起稍后写。恢复只作用于由本页暂停的同一运行。中文输入法确认候选、回车换行和重复点击一次发送都不能多发。
- **位置可以校正。** 打点记录当时已接收和已保存的步。有可靠的画面关联才称「已定位」，否则显示「附近位置」，允许从只读回放重选。目标未落盘不自动跳到其他时刻。回看只读副本，明确区分原画面、重绘、状态和可重演片段。用户不需要理解帧号。
- **按条确认。** 发送六条可显示「已送达 5/6，1 条待同步」。批量发送只包含已填写且未入队的草稿，跳过待同步和已送达项。同一段话主动再提算新意见。卡片可展开「本机已存」「文字已收」「现场可读」「已重演」和处理进度。用户只需处理冲突或永久缺失。忙碌与短暂断线由后台重试。保存失败保留编辑框供复制。
- **改需求与给评价分开。** Agent 可针对一条问「第二跳更高，还是横移更远」。答复产生新修订，可加新的录制示范。「继续改」先记评价。若编辑会使一个三条提案作废，先列出受影响的三条和已有评价，让用户选择继续、另提一条或取消。
- **试新版保护旧局。** 前台标出正在玩的版本。v12 仍占录制时，v13 用独立 Runner、临时存档，只收 v13 的版本意见，显示「本次未录制」。要录 v13 先确认保存并结束旧局。无法安全双开就让用户决定何时切换。回到 v12 时核对心跳、暂停和输入状态，浏览器后台可能已暂停。

## 3　跨模块契约

```text
创作者控制页 ─── 本机项目服务 ─── 私有套接字 ─── CLI ─── 自选 Agent
  │  │              │   ├─ SQLite、不可变工程、证据、回执和事件
  │  │              │   └─ 验证子进程、独立候选目录
  │  └─ IndexedDB 发件箱、唯一归档 Worker 与 OPFS
  └─ 独立来源的游戏预览，只交换受限运行消息
```

### 3.1 哪些信息由谁确认

| 对象 | 跨模块必需信息 | 权威来源 |
| --- | --- | --- |
| 版本 | `projectId/versionId`、父版本、源码清单、Kit 和运行时、`buildKey/artifactId/releaseId`。当前基线另存单调 `generation`，回退也增加 | 服务冻结的版本与构建回执。正在玩、已采纳、待验收分开查询 |
| 反馈 | 稳定 `feedbackId`，项目内短号，`rev`、不可变 `revisionId`、原文、类型、来源版本。每条另有 `head`，代表最近一次内容或处置变动 | 浏览器先分配唯一 ID，服务收件后分配短号。展示序号不能用于判断写入身份 |
| 现场 | `recordingId/runId/captureId/timeline/step/frameId`、定位精度、构建、每个局部修订独有的 `noteId` | 录制写入端回读帧。归档中的 `feedbackId` 对应 `noteId`。全局意见无现场 |
| 证据 | 文件摘要、实收批注及原文摘要、母档和片段各自的时间线摘要、标记步、判定步、实收末步 | 服务逐个打开副本核对。证据可补齐，不能改写原意 |
| 批次 | `batchId`、固定成员及其修订、基线与代次、持有者、`epoch`、到期时间、独立工作目录 | 服务事务和服务时间，任一成员不符整批不领 |
| 验收 | `proposalId`、目标版本、批次、验证清单、人工项、评价与 `reviewSeq` | 服务登记结果，创作者裁决。同一构建再次提请也有新编号 |
| 操作 | `projectId + actorId + opId`、规范化请求摘要、结果引用。事件另有历史标识和单调 `seq` | 同一服务事务提交业务、回执和事件。主体身份跨重连稳定，凭证可轮换 |

### 3.2 同时提交，按条保持顺序

1. **本地先收。** 一次发送使用 IndexedDB 事务持久化每条修订、文字操作、局部证据任务和依赖。草稿未填不发送。不同条并行，服务逐条确认。同条的创建、编辑、撤回有序，后继必须拿到前序成功对应的确切修订和 `head`。若前序结果未知，先按原键查询。已拒绝或已被别人修改就保留本机内容，不允许自动把后继套到同号修订上。
2. **发出的请求不可改。** 请求首次发出前固定其内容，此后同键同参重试。若用户撤回一条确定尚未发出的创建，可原子取消本地任务。一旦有发送可能，先对账再有条件地撤回，界面显示「撤回待确认」。迟到的帧与文件另用操作键提交，不能顺手改动原收件请求。
3. **写之前检查影响。** 编辑或撤回带上预期修订、`head`、状态及用户确认时本条的 `impact`，取值为空、批次和租约代次，或提案和评价序号。领取、撤销、暂存、恢复、解决、重新打开等处置都推进受影响条目的 `head`，即使最终又显示待办。普通心跳、证据补齐、无关意见不推进。评价变化更新提案序号。影响变了就展示差异，用户再次确认后生成新操作。
4. **先鉴权，再查历史。** 已知键同参返回当时结果及现在是否有效，异参拒绝。首次执行才检查当前前提并写入。确定拒绝记录终态，临时忙碌可使用同键重试。进程中断时查询成功、执行中、拒绝或未知，不能以超时断定失败。首版保留工程生命周期内的紧凑键、请求摘要和结果引用，事件裁剪独立进行。历史回执不恢复租约、不改当前状态、不推进读事件游标。
5. **关联失效。** 当有效编辑、撤回或澄清改变批次成员时，整批或提案失效，释放其他成员并保存上次评价。要求澄清的项转待补充，不自动领。迟到的旧证据只能关联原修订，撤回后不再向普通待办读取者发放，不重开任务。

下面是一次 A 改写后丢回执、B 随后改写、A 重试时的响应示例。A 可以确认上次写入成功，界面应仍显示 B 的新版本。示例中的编号已缩短。

```json
{
  "projectId": "jump", "opId": "A17", "feedbackId": "F2",
  "outcome": "applied", "replayed": true, "stillCurrent": false,
  "applied": {"rev": 2, "revisionId": "RA", "head": "H7"},
  "current": {"rev": 3, "revisionId": "RB", "head": "H8", "status": "open", "impact": null}
}
```

## 4　录制与证据如何送达

### 4.1 先建立创作者入口

现有[玩家页](../../apps/playground/src/playtest-bundle-player.ts)使用轻量工程和录制流程，提交表单会结束录制。[Kit 试玩脚本](../../scripts/agent-kit/play.mjs)使用随机端口。首版给创作者单设入口，复用[工作台完整建档](../../apps/playground/src/workbench/playtest-panel.ts)，同步更新[浏览器入口](../../scripts/playtest-browser-build.mjs)、[试玩工具包](../../scripts/build-playtest-kit.mjs)和 [Kit](../../scripts/agent-kit/build.mjs)。玩家分享包保持独立。

- [校验站点](../../scripts/agent-kit/site.mjs)要求 4.8.stable、Direct、GameProbe 1、Input Script 1、产物回执 v2。冻结真实源码和初始 Store，写入工程文档、站点清单、引擎描述和必需资产，校验摘要并完成 `completeBuild()`。占位工程不能证明可重建。
- 录制模式收到本运行的 `captureId` 才显示正在录制并开放输入。首个可导出步提交前允许暂存打点。失败保护旧档，可明确选择仅试玩。用户选择不录制时只收文字和版本，不能捏造帧号。
- 控制页固定回环协议、主机、端口及持久配置，按项目分区。重启先经私有通道验证服务身份。端口被占时不向陌生进程交凭证，也不自动换端口后报「无历史」。隐身配置、清除站点数据和更换浏览器会影响未送达材料，打开前说明。
- 同一存储分区使用一把 Web Lock 覆盖整个 `godotai-playtest-v1` 归档池，先拿锁再创建 Worker，关闭后交锁。第二页可操作服务中的待办和评价，不碰归档池。文件忙退避，缺锁能力降级。另由服务按项目、版本、运行和录制签发写入代次，旧页不能以旧代次登记新证据。工程写租约独立管理。

### 4.2 证据任务独立于文字

| 阶段 | 成功依据 | 失败和恢复 |
| --- | --- | --- |
| 文字已收 | 服务已登记原话、来源、修订和现场意向 | 只清除文字待发操作。现场任务保留，Agent 可先读文字 |
| 批注已写 | 已提交步回读得到正确帧，浏览器透传稳定 UUID 至归档 | 同 ID 同帧同文返回原记录，异参报冲突。丢回执按 ID 查，按帧查询遍历至下一页为空。改文或改位置分配新 ID |
| 副本已存 | 服务临时区写完、核大小和文件摘要、打开归档、确认身份再持久化并登记 | 文件已保存、索引缺失时按清单补登记。重复文件复用。同末步或同时间线摘要不足以证明内容相同 |
| 本条现场可读 | 从该文件核对原修订、批注 ID、时间线、步、帧、原文摘要。以修订、批注和文件摘要幂等绑定 | 缺某条只将该条留在待补队列。新旧副本倒序送达也不能把已有证据降级。无新帧但有新批注仍补导 |
| 已重演 | 匹配运行时完成对应原始输入重演，记录通过范围和首个分歧 | 缺证据显示仅供查看或需要补录。原局丢失仍保留已收文字和已确认前缀 |

**调度。** [浏览器存储层](../../packages/engine/src/playtest/browser-store.ts)与 [Worker](../../packages/engine/src/playtest/archive-worker.ts)须将稳定 ID 传到[已有底层接口](../../packages/engine/src/playtest/archive.ts)。每个归档池的批注最多一条在途，写帧、停止和完成命令优先，待写帧积压时暂停取下一条。Worker 忙时退避，浏览器发件箱继续收件。没有足够空间持久化就明确提示保存失败。不要为六条意见启动六份完整备份。

**导出与停录。** 每个录制最多一份完整备份在途。Agent 请求、结束录制、切版或未覆盖的新批注合并触发。捕获仍有效时用 `exportLiveSnapshot`。并发停录时先等在途副本结算、核对缺项和当前归档状态，确认已完成再用 `exportSnapshot`。停录副本的 `playhead` 可能为空，按对应 `paths[].through` 和 `frameTarget` 回查。丢弃同一修订的重复任务，保留不同修订。浏览器关闭后服务只能消费已收到的文件。

**中断语义。** 运行心跳、归档写入状态和已导出副本分别记录。刷新后库内仍显示 recording 不能证明原局活着，副本 complete 也只能证明副本可独立读取。失联先撤销旧写入权，以新授权只读恢复原档，显示「上次试玩中断，已保留到 01:12」。若本局已消失而库仍标 recording，由获得恢复授权的唯一归档端以 `exportLiveSnapshot` 只读提取已提交前缀，不恢复旧运行的写权。未写入的批注保留文字与原位置，能在派生副本验证后补证则标明来源，否则明确要求补录。记录接收步与实际落盘步。写帧失败冻结最后确认步，后续意见保留文字并提示补录，不能把后写的批注数量当成完整性证明。

**资源预算。** 当前完整录制最多 [36,000 步](../../packages/engine/src/playtest/game.ts)，每秒 60 个物理步且没有额外输入步时约十分钟。另有单资产 110 MiB、归档 320 MiB、[工程文档 128 MiB](../../packages/engine/src/browser/protocol.ts) 等独立上限。预检原库、临时库、下载、服务文件和后台 Runner 的实际峰值。临近上限主动提示结束归档，允许后续仅文字或另开一局。优先清理可再生片段，保留未决反馈、活动运行和采纳记录引用的源档。删除前列出影响，确认后同步更新证据可用范围。

## 5　一个没有前文的 Agent 怎样接手

工程根的 `AGENTS.md` 指明入口脚本、匹配 Kit、现有测试、已确认行为和已知限制。工具首次连接先展示项目和权限。用户可复制「用本机 Studio 读取授权待办，先复现 #2，保持 #3，再提交可试玩候选」给任意客户端。已经退出的 Agent 不会被 Studio 自动唤醒。

以下是拟议命令，短号仅用于输入。CLI 从读取快照解析到确切项目、修订及处置标识，禁止在写入前悄悄替换为最新值。现有 `godotai-playtest` 继续负责试跑和归档。

```bash
studio start --project .
studio status --json
studio feedback list --open --json
studio feedback show 2 --evidence
studio claim --items 1@1,2@1,3@1 --snapshot S9 --base v12 --generation 9 --op A20
# 根据回执进入独立工作目录，修改后续租、验证、提请验收
studio renew --batch B7 --epoch 4 --op A21
studio verify --batch B7 --epoch 4 --plan checks.json --op A22
studio candidate submit --batch B7 --epoch 4 --verification VR8 --op A23
studio operation show A23
studio events wait --after 104 --history H1 --timeout 25
```

### 5.1 列表、事件和重连

- `status` 报告项目能力、当前基线和代次、正在玩的版本、待决提案、目录差异。列表返回同一读取快照下的条目、版本、最近处置、证据状态与游标。分页令牌绑定项目、主体、快照、筛选和位置。页组读全后，原子保存本地视图与游标。中断、过期或权限变化就丢弃半组重列。
- 事件按项目历史读取，严格取 `seq > after`，按序限量交付。返回 `next` 为最后实际送达的序号，空结果沿用原值。读者处理并持久化成功后才推进。队尾 `head` 只作观察，事件游标与反馈 `head` 不混用。例如队尾 6，只收到 4、5，下次从 5 之后取。断线保留已成功消费的位置，允许重复，客户端去重。
- 游标早于裁剪边界、超出队尾或项目历史变化，返回 `reset` 并全量读取。日志清空也保留单调水位。事件覆盖收件与修订、证据、批次及撤权、提案、评价、基线、导出，带对象引用和新序号，仅用于提示重新读取。一次性 CLI 可以只读列表。
- 错误返回可执行的下一步。忙碌给出重试时间，缺证据给出缺项，过期列出当前值与失效范围，异参同键停止。只返回授权范围内的信息。短期凭证失效先重新授权，再用同一主体查操作。每次换页、长轮询返回和证据下载前重验权限。撤销写权限时在同一事务废止该主体的活动租约、释放成员并发事件。重新授权后全量重列。

### 5.2 项目写入与候选

1. 领取在单个事务检查没有其他有效租约或待决提案、基础代次一致、成员去重且待办、修订和处置标识一致。任一失败则整批不领。领取前比较列表中每项的 `head`，领取成功后回执返回新值，验证与提交使用批次记录中的领取后值。不同客户端可同时查阅和试验，只有持有者可以交回该批候选。
2. 持有者在独立目录工作。续期校验主体、批次、当前代次且尚未到期。超时、撤销或服务重启时失效，产生事件，旧目录留供取回。再次领取使用新代次。验证进行中也可能失效，完成时须再检查。
3. 服务复制真实字节到冻结工程，核对复制前后清单，用固定工具重新构建、运行、登记结果。不能凭 Agent 自报通过。提交只引用登记过的记录，检查成员、基线、持有者、租约、候选和验证身份。成功时事务内释放写权并占用唯一待决位置。
4. 已提请验收仍可提交意见、取证和分析。急件需创作者明确暂存原提案，原成员转搁置，显式恢复后重领、重验并生成新提案。多条相似意见可建议归组，保留各自原文、编号和裁决，不静默去重或合并。

## 6　如何证明改对，如何留下未解决的意见

### 6.1 先固定证据与保留条件

**原现场跟着发生版本，下一轮开发跟着已采纳版本。** #2 发生在 v12，即使 v13 已采纳也先从 v12 查当时的问题。再用等价操作在 v13 重录，确认问题仍存在，才比较 v13 与候选 v14。若已解决，请创作者确认关闭。不能把 v12 的帧号直接移植到 v13。

| 要证明什么 | 具体判据 |
| --- | --- |
| 这条意见指向哪个现场 | 例如第 3 步打点，回读该步对应的帧、原文、批注和来源。需要在第 6 步看结算，母档到第 9 步。三个值分开存。第 0 步可观察，不能单独作比较终点 |
| 为什么验证到这里 | 片段保留执行起点至 6 的输入前缀，`targetStep=6`、`last=6`，`feedbackScope=single`、`replayPrefix=true`，`feedbackTarget` 引用第 3 步的批注 ID 和帧。可见范围可从 2 开始。母档不足 6 等补证据 |
| 哪个版本实际跑过 | 分别固定原始证据、重录比较基线、检查计划、候选工程摘要、构建三项身份、验证运行与结果。一个计划可在多个构建上执行，不能复用别的报告。重录用新用例关联原件，每份比较档只写自身结果 |
| 修好了什么 | 缺陷要求旧版有失败、候选达标，必要输入和保护范围完整。保留行为用独立数值、时刻和边界检查，保留故意改坏的对照。布尔成功不能放过得分从 1 变 99 |
| 哪些交给人判断 | 视觉、手感、难度给出实际启动的构建、可比操作和画面。呈现首个分歧、无法比较或未验证项。状态变化无法证明画面正确，人工判断单列 |

**合批规则。** Agent 先按输入、对象、依赖和受影响的断言分组，给出改善项、保留项与人工项。原有保护用例在候选目录之外冻结。针对同一最终构建逐项验证并跑完整工程回归。两份单改报告不能拼成合改证明。[现有比较器](../../packages/engine/src/playtest/session.ts)可能将另一个目标的变化判为非目标回归。能分开时先交一版，采纳后重录再交下一版。必须一起改变的目标需列明冲突，创作者确认新意图，另建带正反例的项目用例，重验所有未授权改变的行为。缺替代检查、关键回归失败、构建错配均阻止采纳，原失败记录保留。

### 6.2 创作者验收

候选卡先写「改了什么、保持了什么、哪里还要你试」。逐条选择满意、继续改或暂不评价，另有「试玩」「采纳整版」「退回」「暂存」。确认页展示全量改动、未评价和未验证项、将留下的意见、可回退版本及原工程不会被覆盖。明确写「采纳整版」避免用户把满意勾选误当按条挑选代码。

评价和决定都带项目、提案、目标版本、基础代次及预期评价序号。服务再核对成员与验证结果。评价、裁决相关风险或报告变化均更新 `reviewSeq`。另一页先操作时保留本页草稿并展示差异，不自动重放过期决定。无关新意见不使确认失效。

| 决定 | 服务必须一次完成的后果 |
| --- | --- |
| 采纳 v13 | 基线从 v12 换至 v13，代次 9→10，满意项解决，继续改项生成后续修订并关联原意见，未评项仍开放。保留原证据关系，新文字不能冒用原批注。清空待决位置，写历史、事件和回执 |
| 退回或只想要部分改动 | 基线不动，继续改项生成后续修订，其余未撤回成员回待办。保留上次评价和建议，满意项也不自动解决。若只要部分改动，交回新完整候选重新验证。仅发生在被退回版本的问题允许关联重做或明确归档 |
| 等一等或暂存 | 等待保留占位，继续收件。暂存释放占位并搁置成员。因独立编辑失效时其余成员回待办，上次评价待确认，不能因曾满意而关闭 |
| 回退 v12 | 比较确认时的代次、所选历史及当时活跃批次或提案，包括原为空的情况和评价序号。变化则重新确认。成功时新增采纳历史、代次 10→11、废止已确认的占位，受影响的已解决项转待复核，归因不清时保守复核。已导出的目录保持原样 |

## 7　授权、交付与恢复

### 7.1 本机信任边界

- 控制服务只监听回环，校验 Host、Origin、会话和跨站请求。端口不同不能隔离 Cookie。游戏预览另设来源，按来源、窗口、会话、运行与录制核对消息，不能读服务库、拿凭证、领取或裁决。
- CLI 通过工程外私有套接字与项目授权连接。凭证不放进工程、游戏环境、URL 或日志。默认仅返回本批必要摘要，按需授权证据、完整归档和源码。首次授权提示外部 Agent 可能将读取内容发往模型服务。可撤销访问，撤销后拒绝再次取件和提交，不能承诺收回已被读取的内容。
- Agent 可以改独立副本、请求试跑和提请验收。创作者独占采纳、回退、导出和发布决定。意见、工程文件与批注作为数据处理，不赋予执行权限。验证子进程只运行固定工具，剥离凭证，限制工作目录与资源。拥有同一系统账户文件权限的外部工具仍受系统权限支配，首版只接可信本机项目。
- 服务核对 `game/`、`tests/`、`AGENTS.md`、素材和依赖声明以及输入与存档引用的实际位置。拒绝目录越界、链接、特殊文件、凭证和夹带私有归档。自动验证只接声明式 JSON，用例引用逐个检查，[可导入的测试模块](../../scripts/playtest-project-tests.mjs)需要另行评估。

### 7.2 不覆盖用户目录

**已采纳、已导出、已在干净目录重建、已发布分别呈现。** 下一批从服务持有的只读采纳版派生。用户原目录发生变化时展示差异，允许导入新候选。导出失败不回滚采纳，发布需另行决定。

1. 用户选择授权父目录与新目录名。服务记录项目、操作、版本、代次、目标和随机交付标识。同一文件系统内独占创建私有暂存目录，复制冻结字节，在外层放交付清单，内层保留可直接使用的工程。同步文件、目录和父目录，持久化可发布清单和摘要。
2. Linux 以 `renameat2(RENAME_NOREPLACE)` 或等价的不可覆盖操作一次发布。不能以先检查不存在再普通改名代替。目标即使是空目录也拒绝。平台不支持时停止并说明原因。同步父目录、重新核对成品，最后提交完成回执。
3. 进程重启先看回执。有回执只报告历史，另查当前成品。没有回执时，只有确认暂存件完整且未发布才继续。若暂存件已不在、目标身份与清单完全匹配，可以补记完成。有残缺暂存件、重名、内容变动或成品移走时停止，保留线索供用户选择新目录，禁止覆盖或静默重建。
4. 交接包含源码、场景、资源、测试、匹配 Kit 标识、指南及已确认行为。独立接手者先按清单重建并跑保护用例，再通过授权接口取未决意见。断开服务后仍应能构建、试玩和测试。交付清单携带非秘密的 `projectId/historyId/versionId`。重新授权后按身份查找项目，指出旧副本与新基线的差异。无法匹配时明确选择离线使用或另建工程，不报告原项目待办为空。移交历史或私有现场另行授权。

## 8　开发顺序和放行条件

### 8.1 六个工作包今天可以做什么

| 包 | 第一项可提交工作 | 对接依赖 | 首个验收 |
| --- | --- | --- | --- |
| A 运行和 Kit | 打包创作者入口，稳定控制来源，预览隔离，启动和重启预检 | C 的服务身份与项目发现，B 的草稿和池锁 | G0 从解压包打开真实项目，拒绝错版与冒名端口 |
| B 反馈和录制 | 保焦标记、本机发件箱、同条有序、批注 ID 透传和单池调度 | A 运行回执，C 收件及证据登记 | G1 玩家未停局，至少两条可由外部取回 |
| C 本机服务 | 先实现按条收件、查询操作、快照登记、固定分页和事件，随后补租约和提案事务 | 与 B、D 固定第 3 节请求和错误语义 | G1 丢回执不重复，G2–G3 真实多进程竞争可恢复 |
| D Agent CLI | 状态、读取、取证、等待与重连，再加领取、续期和提交。同步写工程指南 | C 的发现、授权和读取协议，A 的分发 | G1 独立进程取件，G3 两款客户端互换接手 |
| E 验证 | 固定输入、保护用例、原档核对、正确和错误候选、错版及合批反例 | A 的运行时、B 的真实归档、C 的可信冻结副本 | G2 同一工程连续两轮，错误候选必须被拦 |
| F 验收与交付 | 用固定样本做版本卡片、逐条评价、影响确认、暂存和不可覆盖导出 | C 的裁决事务，E 的证据，A 的独立试玩 | G2 部分满意能继续，G3 回退和重建可追溯 |

第一批合并先约定收件、历史回执、证据状态和事件的 JSON 样例及拒绝用例。A、B、C、D 用同一工程跑通两条，再扩为六条。E、F 同时用冻结样本开发，接入真实候选后再验收。六包是模块边界，人少时可由一人兼任多个模块。

### 8.2 全链路验收表

| 关口 | 使用同一版本的工具链，在真实工程上验证 | 未通过时 |
| --- | --- | --- |
| **G0 可运行** | 解压 Kit，在无外网、无源码仓库依赖的环境启动 Studio，确认版本、完整资产及首次录制。重启找回草稿。模拟错版、缺资产、端口冒用和第二页占锁 | 保留既有试玩和隔离开发，不能宣称可恢复的创作者入口已就绪 |
| **G1 可反馈** | T1–T4 全部通过。健康局五分钟对账六条，未停局时 CLI 已取得至少两条和可打开副本，之后继续写帧。故障另开测试局，中断后只要求找回最后确认步及已保存意见 | 保留可用的文字收件，缺现场明确标记，不承诺连续回放 |
| **G2 可迭代** | T5–T8 同工程两轮，从 v12 到 v13 再到 v14，至少一次部分满意、一次错误候选、一次过期裁决。证明保留条件仍成立 | 只允许研发样例试评，用户项目基线保持不动 |
| **G3 可交接** | T9–T12 真实故障、权限、回退、干净重建及两种外部客户端换手通过 | 暂不开放外部试点或承诺可交接。通过后先小范围试点 |

| 编号 | 重点反例与验收结果 |
| --- | --- |
| T1 连续表达 | 五分钟实游五条局部含同处两条，另有一条全局。按住移动打点，中文输入法补字。无误发、粘键或意外暂停，六条可分别处理 |
| T2 离线顺序 | 同条改写再撤回，另一页抢写、暂存后恢复，丢回执并刷新。只拦过期条目，保留原稿。无关的 #6 可发，主动同文再发有新 ID |
| T3 取证压力 | 两页争锁，注入 72 条同帧、慢批注、在线备份撞停录、同末步副本倒序、刷新与配额耗尽。检查持续写帧、分页完整、逐项证据与中断提示 |
| T4 后台隔离 | 外部 CLI 取证、列表换页时增删、事件截断重连、后台候选启动。已收文字未取证可补证，原局和存档保持独立 |
| T5 身份与范围 | 第 3 步标记、第 6 步结算、第 9 步备份。错帧、过期修订、前缀缺失、其他候选的同计划报告须被拒绝 |
| T6 冲突与回归 | 两项单改通过但合改互扰，另有分数异常而布尔不变的版本。能拆分重验，或明确要求用户确认新规则 |
| T7 验收竞争 | 双页改评价，旧确认晚到，满意、继续改和未评并存，暂存插入急件后恢复。历史评价保留，旧操作不能清掉新提案 |
| T8 工程竞争 | 两工具争不同条目、租约到期、回退到相同内容。只有一个有效写者。旧证据、旧代次或旧回执均不得改变当前版本 |
| T9 故障恢复 | 服务在事务内、提交后回执前、文件完成后索引前退出，重启查原操作。结果为未生效或完整生效，不重复采纳 |
| T10 权限 | 游戏页和 CLI 试图采纳，撤权后提交，跨项目复用相同构建及越界输入。拒绝且不泄露控制页凭证 |
| T11 回退导出 | 回退确认框打开后才出现候选，旧回退拒绝。重名、写满、移动、修改、发布后丢回执。不覆盖任何用户内容，重新解压匹配 Kit 跑全量测试 |
| T12 空白会话 | Codex 交给 Claude Code，再换序重试。后手只有工程、指南、Kit 和授权待办，能重建、续改并守住已确认行为。记录所有人工代查或代跑环节 |

### 8.3 产品是否值得扩大投入

先内部演练一遍，G3 后邀请 5 位首次使用的创作者。每人先用 15 分钟做三个独立任务，各 5 分钟。主持人只读目标，不告诉按钮名。正常局完成六条并继续玩旧版，故障局辨认哪些已送达、哪些有现场、是否还在录制，候选局判断部分满意时整版采纳会留下什么。故障刷新不能计入健康局。随后用同一工程和预算对照纯文字与带现场的真实两轮续改，轮换顺序。

建议至少 4/5 无提示完成主任务，按全部开局计入启动失败和退出。丢件、重复生效、错绑、状态误报、未授权决定、覆盖文件任一出现即阻止对应阶段放行。健康本机以打点视觉响应 p95 ≤ 100 ms、文字服务确认 p95 ≤ 1 秒为初始目标。分别记录首次成功用时、本地保存、现场可用、帧时间和资源峰值，不能用合成试验推算。另统计含超时和失败在内的独立交付比例、两轮采纳且保留项通过的项目比例、重复描述次数、耗时与成本。以上均为拟议目标。


## 9　第三轮验证记录

三个子会话分别从创作者操作、录制归档、外部 Agent 取件出发，交换审查故障用例，再对同一份方案终审。主会话另建匹配引擎、执行真实游戏与交付故障测试。下面分开记录真实构建、组件试验和行为模型，避免把多份局部结果加成一次端到端验收。

### 9.1 真实构建和游戏

环境为 Linux x86_64、Node 24.15.0、pnpm 10.11、Chromium 154.0.8037.57、Emscripten 6.0.12。引擎输入为 Godot 提交 `6b1d9928daae3867beddb1110a99468b4b09cf34` 和本仓库 `77247964`。SDK、站点与测试在同一提交的隔离副本运行。引擎报告为 `built`、`sourceCertified=true`。该标记是仓库构建报告字段，不能替代产品验收。

| 证据 | 本轮观察 | 可得结论与限制 |
| --- | --- | --- |
| 仓库原有回归 | SDK 构建成功。Kit 测试 31/31，选定的引擎和 Playground 试玩测试 683/683 | 现有功能基线通过，尚无 Studio 集成用例 |
| 从源码生成 Full/debug、站点和 Kit | 站点及工具打包校验通过，校验压缩包并解压到新目录。此包 SHA-256 为 `73dfc81f55a748fca11eb705d9f30686a96f63b06038e975aa21fc9004365221` | 旧缓存版本的阻塞解除。此摘要仅标识本轮产物，不要求其他打包逐字节相同 |
| 解压 Kit 运行 Store Jump | 空白目录复制 starter 和示例，使用包内 CLI 运行 jump、ground、running-jump、restart、restart-timing。录制和重演全部成功，分别通过 5、22、18、36、23 项断言，共 104 项。五项的 `artifactId` 均为 `d860a27d12983da7e10bd3fddf9f12103c48f4f40ef59b6bb3418ed39b2c4a81` | 工程内无须安装依赖，实测未强制断网。无外网、无开发仓库的独立交付仍需验收 |
| 真实 Store 模板游戏在线取证 | 使用解压站点启动 Playground，模拟方向键和空格，在已经落盘的 4、17、17、33、45、59 步依次写六条局部批注。第 17 步是两条独立 ID。首轮第 4、17、33 步角色 x 为 84、149、229。在线副本 38,141,952 字节，末步 464。独立 Node 进程验证可携带归档，按 ID、帧、原文读齐六条。原运行身份未变，复查时到 636 步 | 测试驱动经现有 Worker 发请求，未改游戏或归档实现。可在原局继续时异步取证。六条都是局部批注，依次写入，未覆盖五分钟真人输入、五局部加一全局、服务并发或正式 Studio CLI |
| 重演与第二次取证 | 解压 Kit 的 `verify` 从起点重演到 464 步，无分歧。第二次从附录提取脚本独立复测，六条均可读，副本到 440 步，原局到 615 步，Kit 重演到 440 步也通过。 | 证明原输入和状态可复核。首轮 `visual=null`、`takeover=unconfirmed`，没有证明画面、接管或手感 |
| [仓库两轮候选测试](../../apps/playground/scripts/browser-playtest-author-test.mjs) | 第一轮把得分改为 2，第二轮令 x 变为 110。丢失计分改动的候选返回 mismatch，保留第一轮。修复版返回 verified，第二轮通过 | 实际 Worker 和 CLI 能拦截旧行为丢失。使用独立 JSX 用例，未走创作者采纳事务 |

### 9.2 对抗性复验

| 层次 | 反例与修订验证 | 仍需验证 |
| --- | --- | --- |
| 浏览器归档组件 | Chromium、OPFS、SQLite WASM，合成三步并注入稳定 ID 透传和备份屏障。3/3 次旧副本一条、新副本两条，均 complete、末步 3、时间线摘要相同。3/3 次刷新后原档仍为 recording，能救回已存前缀 | 业务证据索引与撤回乱序、失联写入权和真实配额 |
| 写入压力 | 注入首条延迟 250 ms，72 条同帧并发。3/3 次有 40 条首次忙碌，接收至第 2 步却只提交至第 1 步，结束写入失败。串行组 3/3 次完整至第 2 步，其余 71 条停录后再写。两组最终经 64+8 分页均找齐 72 条 | 40 是本轮故障结果，不能推算固定容量。串行组证明了让写帧优先的价值，仍要实测持续边玩边写的帧时间 |
| 操作与评价 | 从 V2 附录复现误撤同号修订、迟到编辑清提案、暂存后可立即重领、旧回退清新提案。后两条属于 V2 正文与附录模型不一致。修订模型验证六种到达顺序与无关 #6，交叉复核又发现暂存后恢复可误撤 | 串行 JS 只验证决策规则。后一个反例由下行单独修复，仍需跨标签和服务联调 |
| SQLite 操作恢复 | 11 个独立事务进程、两次提交后强制退出。A 重试返回已生效的修订 2，当前仍为 B 的修订 3。处置变化推进 `head` 后，旧撤回被拒，重新确认可执行 | 一项目、合成主体，未覆盖完整服务与浏览器队列 |
| Unix 套接字与 CLI | 三轮各 55 次独立 CLI 调用、三次服务启动、两次强制退出。动态 OFFSET 漏 #3，以队尾代替实际返回序号漏事件 6。固定快照和逐页消费后，两端均恢复至 #2–8、代次 10、序号 13。裁剪后原收件回执仍可读 | 测试身份和简化表，没有生产授权、实际租约计时、归档登记和真实模型 |
| 文件系统 | Linux 临时目录与 SQLite 交付日志，共 10 种情况通过。覆盖意图、残写、就绪、发布、父目录同步和回执六处进程退出，另测空目录抢占、修改、移动和链接 | 单写者、小样本、本地文件系统，未模拟掉电、满盘、真实递归工程或并发恶意改写 |

**评审结论。** 现在最值得投入的是把真实游戏中已验证的取证能力接到创作者和外部 Agent 两端。只看归档条数会漏掉断档，只看服务是否收到会漏掉证据缺口，只看候选通过会漏掉创作者是否认可。第一轮演示应逐条展示这三件事的实际状态。

## 附录　从本文复验

以下均为测试脚本，仅在隔离副本和新建临时目录中执行。服务测试会主动终止其自行启动的测试进程，浏览器测试会产生含工程信息的本机归档。脚本使用合成身份，不可用于实际授权。每次复验新建目录，测试结束按需清理。折叠区可跳过。

1. 准备上述提交和环境，按 [Agent Kit 指南](../../scripts/agent-kit/README.md) 构建完整站点、生成 Kit、校验后解压，设置 `KIT` 为解压所得 kit 根目录。按 [Store Jump 验证步骤](../../examples/store-jump/AGENTS.md) 检查每个用例的录制、重演与断言。若检出的是评审基线，先将本文复制到该副本的 `docs/design/` 下。
2. 仓库根执行以下命令。需要已安装项目依赖、可用的 Chromium 路径和可写的临时目录。归档组件测试在打包到内存时注入故障，依赖该提交的实现结构。真实游戏脚本仅在测试页挂接归档 Worker，具体步数随机器调度变化。
3. 阅读脚本后执行。before 和 decide 含故意复现错误的对照，看到旧撤回被接受属于负例重现。offline 验证加入处置标识后的拒绝路径。pressure 的具体拒绝数若变化，先检查调度与写帧是否完整。

```bash
set -euo pipefail
: "${KIT:?请设置解压后的 Kit 路径}"
export BROWSER_EXECUTABLE="${BROWSER_EXECUTABLE:-/usr/bin/chromium}"
RUN="$(mktemp -d)"
DOC=docs/design/studio-feedback-v3.zh-CN.md
python3 - "$DOC" "$RUN" <<'PY'
import pathlib, re, sys
s=pathlib.Path(sys.argv[1]).read_text()
files=re.findall(r'<!-- v3:([a-z]+\.(?:mjs|py)) -->\n```(?:js|python)\n(.*?)\n```',s,re.S)
assert len(files)==8
for name,code in files:
    with (pathlib.Path(sys.argv[2])/name).open('x') as f: f.write(code+'\n')
PY
pnpm build
pnpm test:agent-kit
node --test --test-concurrency=2 packages/engine/test/playtest-*.test.mjs apps/playground/scripts/playtest-*.test.mjs
(
  cd "$RUN"
  node before.mjs
  node decide.mjs
  node offline.mjs
  node probe.mjs
  python3 handoff.py
)
node "$RUN/race.mjs"
node "$RUN/pressure.mjs"
node "$RUN/live.mjs" "$KIT/site" "$RUN/live.godotrecord"
"$KIT/tools/node_modules/.bin/godotai-playtest" verify "$RUN/live.godotrecord"
node apps/playground/scripts/browser-playtest-author-test.mjs --site "$KIT/site" --out "$RUN/author"
```

<details>
<summary>live.mjs　真实游戏在线取证</summary>

<!-- v3:live.mjs -->
```js
import assert from 'node:assert/strict'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {writeFileSync,statSync,existsSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
const load=file=>import(pathToFileURL(path.resolve(file)))
const {createStaticServer}=await load('apps/playground/scripts/serve.mjs')
const {chromium}=await load('apps/playground/node_modules/playwright/index.mjs')
const {readPlaytestArchive}=await load('scripts/playtest-archive.mjs')
const file=path.resolve(process.argv[3])
if(process.argv[2]==='read'){
  const {archive,close}=await readPlaytestArchive(file)
  try {
    const notes=JSON.parse(process.argv[4])
    for(const n of notes){
      assert.equal(archive.feedbackById('original',n.feedbackId,{frameId:n.frameId,step:n.step}).text,n.text)
    }
    const through=archive.paths()[0].through
    const positions=notes.map(n=>{
      const store=archive.frameTarget('original',n.step).frame.store
      return store.player.x
    })
    assert(positions[0]<positions[1]&&positions[1]<positions[3])
    console.error(JSON.stringify({positions}))
    console.log(JSON.stringify({through,count:notes.length,bytes:statSync(file).size,build:archive.header.buildKey}))
  }finally{close()}
  process.exit(0)
}
assert(!existsSync(file)&&!existsSync(file+'.json'),'choose a fresh file in a private test directory')
const site=path.resolve(process.argv[2])
const servers=[createStaticServer(site),createStaticServer(site)]
const [editor,preview]=servers, origin=s=>'http://127.0.0.1:'+s.address().port
const serve=editor.listeners('request')[0]
editor.removeAllListeners('request')
editor.on('request',(q,r)=>q.url==='/preview-config.json'?r.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({previewOrigin:origin(preview)})):serve(q,r))
await Promise.all(servers.map(s=>new Promise(resolve=>s.listen(0,'127.0.0.1',resolve))))
const browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||'/usr/bin/chromium',
  args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-dev-shm-usage']})
const page=await browser.newPage({viewport:{width:1440,height:940}})
page.setDefaultTimeout(90000)
page.on('pageerror',e=>console.error('pageerror',e.message.slice(0,300)))
const control=name=>page.locator('#playtest-'+name)
const waitStatus=s=>page.waitForFunction(s=>document.querySelector('#playtest-status').textContent.includes(s),s)
await page.addInitScript(()=>{
  let id=900000001
  globalThis.through=0
  globalThis.Worker=class extends Worker{
    constructor(url,o){
      super(url,o)
      if(!new URL(url,location.href).pathname.endsWith('/playtest-archive.worker.js'))return
      const pending=new Map()
      this.addEventListener('message',({data})=>{
        if(pending.get(data.id)==='append'&&data.value?.through)globalThis.through=data.value.through
        if(!data.progress)pending.delete(data.id)
      })
      const send=this.postMessage.bind(this)
      this.postMessage=(m,...rest)=>{pending.set(m.id,m.op);send(m,...rest)}
      globalThis.rpc=(op,fields)=>new Promise((resolve,reject)=>{
        const req=++id
        const listener=({data})=>{
          if(data.id!==req||data.progress)return
          this.removeEventListener('message',listener)
          data.error?reject(new Error(data.error)):resolve(data.value)
        }
        this.addEventListener('message',listener)
        send({op,id:req,...fields})
      })
    }
  }
})
const committed=n=>page.waitForFunction(n=>globalThis.through>=n,n)
const state=()=>page.evaluate(()=>{
  const {archiveId,capture}=godotPlayground.get_playtest_archive().result
  return {archiveId,runId:capture?.runId,captureId:capture?.captureId,through}
})
try{
  await page.goto(origin(editor)+'/?project=native')
  await page.waitForFunction(()=>globalThis.godotPlayground?.get_project_context().result.capabilities.play==='available')
  if(!await control('dialog').evaluate(d=>d.open))await control('toggle').click()
  await control('store-template').click()
  await waitStatus('模板已打开')
  await control('record').click()
  await waitStatus('正在录制。')
  await page.locator('#preview iframe').contentFrame().locator('canvas').focus()
  await page.keyboard.down('ArrowRight')
  await committed(4)
  const initial=await state()
  console.log('capture',initial)
  assert(initial.runId&&initial.captureId!=null)
  await page.keyboard.press('Space',{delay:70})
  const notes=[]
  async function note(step,text){
    await committed(step)
    const n=await page.evaluate(async({expectedArchiveId,step,text})=>{
      const at={expectedArchiveId,timeline:'original',step}
      const {frameId}=await rpc('frame-target',at)
      const {feedbackId}=await rpc('add-feedback',{...at,frameId,text})
      return {feedbackId,frameId,step,text}
    },{expectedArchiveId:initial.archiveId,step,text})
    assert(n.feedbackId&&n.frameId)
    notes.push(n)
  }
  await note(4,'向右快一点')
  await note(17,'跳台太难')
  await note(17,'第一跳高度别变')
  await note(33,'落地前提示')
  await note(45,'计分文字放大')
  await page.keyboard.up('ArrowRight')
  await note(59,'落地要有反馈')
  assert.equal(new Set(notes.map(n=>n.feedbackId)).size,6)
  assert.equal(notes[1].frameId,notes[2].frameId)
  const download=page.waitForEvent('download')
  const last=await page.evaluate(async archiveId=>{
    const reply=await godotPlayground.export_playtest_archive({archiveId})
    if(!reply.ok)throw Error(JSON.stringify(reply))
    const {file,playhead}=reply.result
    const a=document.createElement('a')
    a.href=URL.createObjectURL(file)
    a.download='live.godotrecord'
    a.click()
    return playhead.step
  },initial.archiveId)
  await (await download).saveAs(file)
  const read=spawnSync(process.execPath,[import.meta.filename,'read',file,JSON.stringify(notes)],{encoding:'utf8',timeout:120000})
  assert.equal(read.status,0,read.stderr)
  console.log(read.stderr)
  const verified=JSON.parse(read.stdout)
  assert.equal(verified.through,last)
  await committed(last+8)
  const after=await state()
  for(const k of ['archiveId','runId','captureId'])assert.equal(initial[k],after[k])
  console.log({verified,after})
  writeFileSync(file+'.json',JSON.stringify({initial,verified,after,notes}))
}catch(e){
  console.error('Status',await control('status').textContent({timeout:1500}).catch(()=>''),(await page.locator('#logs').textContent({timeout:1500}).catch(()=>'')).slice(-800))
  throw e
}finally{
  await browser.close()
  for(const s of servers)s.close()
}
```

</details>

<details>
<summary>race.mjs　在线快照、停录和刷新</summary>

<!-- v3:race.mjs -->
```js
// From a pnpm-built GodotAI 0a2f2052 checkout, run: node path/to/race.mjs
// Requires Node 24 and Chromium (BROWSER_EXECUTABLE, PATH, or Playwright installation).
// Writes isolated test data next to the script. Set STUDIO_PROBE_DIR to use another writable directory.
// The ID passthrough and scheduling barrier are test-only, applied to bundles in memory.
import {DatabaseSync} from 'node:sqlite'
import {createServer} from 'node:http'
import assert from 'node:assert/strict'
import {mkdirSync,readFileSync,existsSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {join,delimiter,resolve} from 'node:path'
import {createHash} from 'node:crypto'
const load=file=>import(pathToFileURL(file))
const {chromium}=await load('apps/playground/node_modules/playwright/index.mjs')
const {build}=await load('apps/playground/node_modules/esbuild/lib/main.js')
const {adaptPlaytestDatabase:adapt}=await load('scripts/playtest-sqlite.mjs')
const {createPortableFixture,frame}=await load('packages/engine/test/fixtures/portable-record.mjs')
const {PlaytestArchive}=await load('packages/engine/dist/playtest/archive.js')
const executablePath=process.env.BROWSER_EXECUTABLE||String(process.env.PATH||'').split(delimiter)
  .filter(Boolean).flatMap(dir=>['chromium','chromium-browser'].map(name=>resolve(dir,name))).find(file=>existsSync(file))
const out=join(resolve(process.env.STUDIO_PROBE_DIR||import.meta.dirname),'run-'+crypto.randomUUID())
mkdirSync(out,{recursive:true})
const files={'/':['text/html','<!doctype html><title>Studio</title>'],'/playtest-sqlite.wasm':['application/wasm',readFileSync('apps/playground/node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm')]}
files['/sqlite3-opfs-async-proxy.js']=['text/javascript',readFileSync('apps/playground/node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3-opfs-async-proxy.js')]
const hook='await backupDatabase(sqlite, db, snapshot, id);'
const plugins=[{name:'id-and-cutpoint',setup(b){
 b.onLoad({filter:/playtest\/(archive-worker|browser-store)\.js$/},({path})=>{
  let contents=readFileSync(path,'utf8')
    .replace('request.text, request.frameId)', 'request.text, request.frameId, request.feedbackId)')
    .replace('frameId }, text, signal)', 'frameId }, text, signal, feedbackId)')
    .replace('step, frameId, text }, signal)', 'step, frameId, text, feedbackId }, signal)')
  if (path.endsWith('archive-worker.js')) {
    assert(contents.includes(hook))
    contents=contents.replace(hook,hook+`
      if(live && !self.gated){
        self.gated=true;
        self.postMessage({test:'backup-ready'});
        await new Promise(resolve=>{
          self.addEventListener('message',e=>{if(e.data.test==='resume')resolve()})
          setTimeout(resolve,6000)
        })
      }`)
  }
  return {contents}
 })
}}]
for(const [url,entry] of [['/worker.js','apps/playground/src/playtest-archive.worker.ts'],['/store.js','packages/engine/dist/playtest/browser-store.js']]){
 files[url]=['text/javascript',(await build({plugins,entryPoints:[entry],bundle:true,write:false,format:'esm',platform:'browser'})).outputFiles[0].contents]
}
const db=adapt(new DatabaseSync(':memory:')), archive=await createPortableFixture(db,7)
const assets=db.all('SELECT * FROM assets').map(a=>({...a,bytes:[...a.bytes]}))
const s=createServer((req,res)=>{const f=files[req.url];if(!f){res.writeHead(404).end();return} res.writeHead(200,{'content-type':f[0],'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'}).end(f[1])})
await new Promise(r=>s.listen(0,'127.0.0.1',r))
let browser
try{
browser=await chromium.launchPersistentContext(join(out,'profile'),{executablePath,headless:true})
const p=await browser.newPage()
await p.goto('http://127.0.0.1:'+s.address().port)
async function init(){
 await p.evaluate(async()=>{
  const {BrowserPlaytestStore}=await import('/store.js')
  const worker=new Worker('/worker.js',{type:'module'})
  const w=new BrowserPlaytestStore(worker)
  const gate=new Promise(resolve=>worker.addEventListener('message',e=>{if(e.data.test==='backup-ready')resolve()}))
  const unlock=()=>worker.postMessage({test:'resume'})
  Object.assign(globalThis,{worker,w,gate,unlock,files:{},t:'original',live:id=>w.exportLiveSnapshot(id,{timeline:'original',firstCaptureStep:1})})
  await w.list()
 })
}
async function begin(){
 await init()
 return p.evaluate(async({header,assets,frames})=>{
  const {id}=await w.create(header,'{}')
  for(const a of assets)await w.putAsset({...a,bytes:Uint8Array.from(a.bytes)})
  await w.completeBuild()
  const lease=await w.claimCapture(id,{generation:1,captureId:1,runId:header.recordingRun.runId,requestedPath:t,cut:0,destination:t})
  await w.append(t,frames,id,0,lease)
  const anchor=await w.frameTarget(id,{timeline:t,step:2})
  const a=crypto.randomUUID(),b=crypto.randomUUID()
  await w.addFeedback(id,anchor,'early',undefined,a)
  const snapshot=live(id)
  await gate
  await w.addFeedback(id,anchor,'late',undefined,b)
  Object.assign(globalThis,{snapshot,lease,id,anchor,a,b})
  return {id,a,b,frameId:anchor.frameId}
 },{header:archive.header,assets,frames:[frame(1),frame(2),frame(3)]})
}
async function inspect(name,kind){
 const result=p.waitForEvent('download')
 await p.evaluate(k=>{
  const a=document.createElement('a');a.href=URL.createObjectURL(files[k]);a.download=k+'.godotrecord';a.click()
 },kind)
 const file=join(out,name+'.godotrecord')
 await(await result).saveAs(file)
 const sqlite=new DatabaseSync(file,{readOnly:true})
 try{
  const ar=PlaytestArchive.open(adapt(sqlite))
  await ar.validatePortable()
  const head=ar.paths()[0]
  return {sha:createHash('sha256').update(readFileSync(file)).digest('hex'),digest:await ar.timelineDigest('original',head.through),
    through:head.through,state:head.state,notes:ar.feedbackAt('original',2,null).items.map(i=>i.feedbackId).sort()}
 }finally{sqlite.close()}
}
for(let i=0;i<3;i++){
 const refs=await begin()
 const meta=await p.evaluate(async()=>{
  await w.finish(t,'complete',id,0,lease,3)
  const busy=await w.exportSnapshot(id,null).then(()=>false,e=>e.code)
  unlock()
  const prior=await snapshot
  const stopped=await live(id).then(()=>false,e=>e.code)
  const fresh=await w.exportSnapshot(id,null)
  files.prior=prior.file;files.fresh=fresh.file
  return {busy,stopped,priorStep:prior.playhead.step,freshHead:fresh.playhead}
 })
 const prior=await inspect(i+'a','prior')
 const fresh=await inspect(i+'b','fresh')
 assert.deepEqual(prior.notes,[refs.a])
 assert.deepEqual(fresh.notes,[refs.a,refs.b].sort())
 assert.notEqual(prior.sha,fresh.sha)
 assert.equal(prior.digest,fresh.digest)
 assert.equal(prior.through,fresh.through);assert.equal(prior.through,3)
 assert.equal(meta.freshHead,null);assert.equal(prior.state,'complete');assert.equal(fresh.state,'complete')
 assert.equal(meta.busy,'busy');assert.equal(meta.stopped,'not_ready')
 console.log('stop',i,JSON.stringify({meta,sameDigest:true,old:prior.notes.length,new:fresh.notes.length,priorState:prior.state,freshState:fresh.state}))
 await p.evaluate(()=>w.close()); await p.reload()
 const other=await begin()
 await p.reload()
 await init()
 const recovered=await p.evaluate(async({id,frameId,b})=>{
  const opened=await w.reopen(id)
  const anchor=await w.frameTarget(id,{timeline:t,step:2,frameId})
  const note=await w.addFeedback(id,anchor,'late',undefined,b)
  const before=await w.feedbackAt(id,t,2,null)
  const copy=live(id)
  await gate;unlock()
  const snap=await copy
  files.recovered=snap.file
  return {state:opened.paths[0].state,through:opened.paths[0].through,count:before.items.length,retry:note.feedbackId===b,
    originalState:(await w.summary()).paths[0].state,copyState:snap.paths[0].state}
 },other)
 const refrozen=await inspect(i+'recovered','recovered')
 assert.deepEqual(refrozen.notes,[other.a,other.b].sort())
 assert.equal(recovered.count,2);assert.equal(recovered.retry,true);assert.equal(recovered.through,3)
 assert.equal(recovered.state,'recording')
 assert.equal(recovered.copyState,'complete')
 console.log('refresh',i,JSON.stringify(recovered))
 await p.evaluate(()=>w.close());await p.reload()
}
}finally{await browser?.close();s.close()}
```

</details>

<details>
<summary>pressure.mjs　批注突发对写帧的影响</summary>

<!-- v3:pressure.mjs -->
```js
// From a pnpm-built GodotAI 0a2f2052 checkout, run: node path/to/pressure.mjs
// Requires Node 24 and Chromium (BROWSER_EXECUTABLE, PATH, or Playwright installation).
// Writes isolated test data next to the script. Set STUDIO_PROBE_DIR to use another writable directory.
// The ID passthrough and scheduling barrier are test-only, applied to bundles in memory.
import {DatabaseSync} from 'node:sqlite'
import {createServer} from 'node:http'
import assert from 'node:assert/strict'
import {mkdirSync,readFileSync,existsSync} from 'node:fs'
import {pathToFileURL} from 'node:url'
import {join,delimiter,resolve} from 'node:path'
import {createHash} from 'node:crypto'
const load=file=>import(pathToFileURL(file))
const {chromium}=await load('apps/playground/node_modules/playwright/index.mjs')
const {build}=await load('apps/playground/node_modules/esbuild/lib/main.js')
const {adaptPlaytestDatabase:adapt}=await load('scripts/playtest-sqlite.mjs')
const {createPortableFixture,frame}=await load('packages/engine/test/fixtures/portable-record.mjs')
const {PlaytestArchive}=await load('packages/engine/dist/playtest/archive.js')
const executablePath=process.env.BROWSER_EXECUTABLE||String(process.env.PATH||'').split(delimiter)
  .filter(Boolean).flatMap(dir=>['chromium','chromium-browser'].map(name=>resolve(dir,name))).find(file=>existsSync(file))
const out=join(resolve(process.env.STUDIO_PROBE_DIR||import.meta.dirname),'run-'+crypto.randomUUID())
mkdirSync(out,{recursive:true})
const files={'/':['text/html','<!doctype html><title>Studio</title>'],'/playtest-sqlite.wasm':['application/wasm',readFileSync('apps/playground/node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm')]}
files['/sqlite3-opfs-async-proxy.js']=['text/javascript',readFileSync('apps/playground/node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3-opfs-async-proxy.js')]
const hook="case 'add-feedback':"
const plugins=[{name:'id-and-cutpoint',setup(b){
 b.onLoad({filter:/playtest\/(archive-worker|browser-store)\.js$/},({path})=>{
  let contents=readFileSync(path,'utf8')
    .replace('request.text, request.frameId)', 'request.text, request.frameId, request.feedbackId)')
    .replace('frameId }, text, signal)', 'frameId }, text, signal, feedbackId)')
    .replace('step, frameId, text }, signal)', 'step, frameId, text, feedbackId }, signal)')
  if (path.endsWith('archive-worker.js')) {
    assert(contents.includes(hook))
    contents=contents.replace(hook,hook+`
      if(!self.gated){
        self.gated=true;
        self.postMessage({test:'backup-ready'});
        await new Promise(resolve=>{
          self.addEventListener('message',e=>{if(e.data.test==='resume')resolve()})
          setTimeout(resolve,250)
        })
      }`)
  }
  return {contents}
 })
}}]
for(const [url,entry] of [['/worker.js','apps/playground/src/playtest-archive.worker.ts'],['/store.js','packages/engine/dist/playtest/browser-store.js'],['/recording.js','packages/engine/dist/playtest/recording.js']]){
 files[url]=['text/javascript',(await build({plugins,entryPoints:[entry],bundle:true,write:false,format:'esm',platform:'browser'})).outputFiles[0].contents]
}
const db=adapt(new DatabaseSync(':memory:')), archive=await createPortableFixture(db,7)
const assets=db.all('SELECT * FROM assets').map(a=>({...a,bytes:[...a.bytes]}))
const s=createServer((req,res)=>{const f=files[req.url];if(!f){res.writeHead(404).end();return} res.writeHead(200,{'content-type':f[0],'Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp'}).end(f[1])})
await new Promise(r=>s.listen(0,'127.0.0.1',r))
let browser
try{
browser=await chromium.launchPersistentContext(join(out,'profile'),{executablePath,headless:true})
const p=await browser.newPage()
await p.goto('http://127.0.0.1:'+s.address().port)
async function init(){
 await p.evaluate(async()=>{
  const {BrowserPlaytestStore}=await import('/store.js')
  const worker=new Worker('/worker.js',{type:'module'})
  const w=new BrowserPlaytestStore(worker)
  const gate=new Promise(resolve=>worker.addEventListener('message',e=>{if(e.data.test==='backup-ready')resolve()}))
  const unlock=()=>worker.postMessage({test:'resume'})
  Object.assign(globalThis,{worker,w,gate,unlock,files:{},t:'original',live:id=>w.exportLiveSnapshot(id,{timeline:'original',firstCaptureStep:1})})
  await w.list()
 })
}
for(const serial of [false,true])for(let trial=1;trial<=3;trial++){
 await init()
 const meta=await p.evaluate(async({header,assets,frames,serial})=>{
  const {PlaytestRecording}=await import('/recording.js')
  const {id}=await w.create(header,'{}')
  for(const a of assets)await w.putAsset({...a,bytes:Uint8Array.from(a.bytes)})
  await w.completeBuild()
  const lease=await w.claimCapture(id,{generation:1,captureId:1,runId:header.recordingRun.runId,requestedPath:t,cut:0,destination:t})
  const recording=new PlaytestRecording({chunked:true,
    append:(path,batch,retry)=>w.append(path,batch,id,0,lease,retry),
    finish:(path,state,through,retry)=>w.finish(path,state,id,0,lease,through,retry)
  },t)
  recording.frame(frames[0])
  if(!await recording.waitForCommit(1))throw Error('no initial commit')
  const anchor=await w.frameTarget(id,{timeline:t,step:1})
  const ids=Array.from({length:72},()=>crypto.randomUUID())
  const note=i=>w.addFeedback(id,anchor,'feedback '+i,undefined,ids[i])
  const first=note(0)
  await gate
  const tasks=serial?[]:ids.slice(1).map((_,i)=>note(i+1))
  const settled=Promise.allSettled(tasks)
  recording.frame(frames[1]);const ok=await recording.waitForCommit(2)
  const summary=await recording.end()
  await first
  const attempts=await settled
  for(let i=1;i<ids.length;i++)if(serial||attempts[i-1].status==='rejected')await note(i)
  let notes=[],pages=[],cursor=null
  do{
    const r=await w.feedbackAt(id,t,1,cursor)
    notes.push(...r.items.map(a=>a.feedbackId)); pages.push(r.items.length);cursor=r.next
  }while(cursor!==null)
  const head=(await w.summary()).paths[0]
  const result={serial,ok,failures:attempts.filter(r=>r.status==='rejected').length,
    summary,pages,head,allSaved:notes.length===ids.length&&ids.every(i=>notes.includes(i))}
  w.close()
  return result
 },{header:archive.header,assets,frames:[frame(1),frame(2)],serial})
 console.log(trial,JSON.stringify(meta))
 assert.equal(meta.allSaved,true)
 assert.deepEqual(meta.pages,[64,8])
 assert.equal(meta.ok,serial)
 assert.equal(meta.failures,serial?0:40)
 assert.equal(meta.head.state,serial?'complete':'recording')
 assert.equal(meta.summary.reason,serial?'complete':'write-failed')
 assert.equal(meta.summary.committedThrough,serial?2:1)
 await p.reload()
}
}finally{await browser?.close();s.close()}
```

</details>

<details>
<summary>before.mjs　从 V2 附录抽取的四个反例</summary>

<!-- v3:before.mjs -->
```js
// Extracted from V2 probe:model. Keep op() and schema verbatim.
import {DatabaseSync} from 'node:sqlite'
import assert from 'node:assert/strict'
const child=false,db=new DatabaseSync(':memory:')
const get=(s,...a)=>db.prepare(s).get(...a)
const exec=(s,...a)=>db.prepare(s).run(...a)
const rows=(s,...a)=>db.prepare(s).all(...a)
const project=()=>get('SELECT * FROM p')
const receipt=(actor,key)=>get('SELECT * FROM receipt WHERE actor=? AND key=?',actor,key)
const item=i=>get('SELECT * FROM f WHERE id=?',i)
const check=(value,msg)=>{if(!value)throw Error(msg)}
const json=JSON.stringify
const revs=ids=>ids.map(i=>[i,1])
const batch=(actor,ids)=>[actor,'start','claim',12,9,revs(ids),1]
const state=()=>json(['p','f','ev','receipt'].map(t=>rows('SELECT * FROM '+t)))
function op(actor,key,verb,...args){
 db.exec('BEGIN IMMEDIATE')
 try {
  const prev=receipt(actor,key), data=json([verb,...args])
  if(prev){
   check(prev.data===data,'op key conflict')
   db.exec('COMMIT')
   return JSON.parse(prev.result)  // historical receipt only, confers no rights
  }
  const p=project()
  const members=JSON.parse(p.members), votes=JSON.parse(p.votes)
  const clear=()=>db.exec("UPDATE p SET writer=null,expiry=0,candidate=null,target=null,members='[]',votes='{}',review=0")
  const matches=()=>members.every(([i,r])=>item(i).rev===r && item(i).state==='open')
  const active=(cid,seq)=>check(cid && cid===p.candidate && p.review===seq && matches(),'stale review')
  let result=true
  if(verb==='claim'){
   const [v,g,list,now]=args
   check(v===p.ver && g===p.gen,'stale base')
   check(!p.candidate,'occupied')
   check(!p.writer || p.expiry<=now,'busy')
   check(list.length>0 && new Set(list.map(([i])=>i)).size===list.length,'duplicate member')
   for(const [i,r] of list)check(item(i)?.rev===r && item(i).state==='open','stale member')
   result=p.epoch+1
   exec('UPDATE p SET writer=?,expiry=?,members=?,epoch=?',actor,now+10,json(list),result)
  }else if(verb==='submit'){
   const [epoch,now,build,target]=args
   check(p.writer===actor && p.epoch===epoch && p.expiry>now && matches(),'lost lease')
   result='proposal-'+epoch+'-'+build
   exec('UPDATE p SET writer=null,expiry=0,candidate=?,target=?',result,target)
  }else if(verb==='edit'||verb==='withdraw'){
   const [i,r]=args
   check(item(i).state==='open','stale feedback')
   check(exec('UPDATE f SET rev=rev+1,state=? WHERE id=? AND rev=?',verb==='withdraw'?'gone':'open',i,r).changes,'stale feedback')
   if(members.some(([id])=>i===id))clear()
  }else if(verb==='rate'){
   const [cid,seq,i,choice]=args
   active(cid,seq);check(members.some(([id])=>id===i),'not a member')
   votes[i]=choice
   exec('UPDATE p SET votes=?,review=review+1',json(votes))
  }else if(verb==='park'){
   active(...args);clear()
  }else if(verb==='adopt'){
   const [cid,seq,g,ver]=args
   active(cid,seq);check(p.gen===g,'stale base');check(p.target===ver,'wrong target')
   exec('UPDATE p SET ver=?,gen=gen+1',p.target)
   for(const [i] of members){
    if(votes[i]==='yes')exec("UPDATE f SET state='done',resolvedAt=? WHERE id=?",g+1,i)
    if(votes[i]==='more')exec("UPDATE f SET rev=rev+1 WHERE id=?",i)
    if(child==='mid')process.kill(process.pid,'SIGKILL')
   }
   clear()
  }else if(verb==='rollback'){
   const [g,v]=args
   check(p.gen===g,'stale base')
   clear()
   exec('UPDATE p SET gen=gen+1,ver=?',v)
   // Conservative: without provenance, recheck every resolved item.
   db.exec("UPDATE f SET state='recheck' WHERE state='done'")
  }else throw Error('unsupported')
  exec('INSERT INTO ev(actor,request) VALUES (?,?)',actor,data)
  exec('INSERT INTO receipt VALUES (?,?,?,?)',actor,key,data,json(result))
  db.exec('COMMIT')
  if(child==='committed')process.kill(process.pid,'SIGKILL')
  return result
 }catch(e){db.exec('ROLLBACK');throw e}
}
const reject=(message,...args)=>{
 const before=state()
 assert.throws(()=>op(...args),new RegExp(message))
 assert.equal(before,state())
}
 db.exec(`
 CREATE TABLE p(ver,gen,epoch,writer,expiry,members,candidate,target,votes,review);
 INSERT INTO p VALUES(12,9,0,null,0,'[]',null,null,'{}',0);
 CREATE TABLE f(id INTEGER PRIMARY KEY,rev,state,resolvedAt);
 INSERT INTO f VALUES(1,1,'open',null),(2,1,'open',null),(3,1,'open',null),(4,1,'open',null),(5,1,'open',null),(6,1,'open',null);
 CREATE TABLE receipt(actor,key,data,result,PRIMARY KEY(actor,key));
 CREATE TABLE ev(seq INTEGER PRIMARY KEY AUTOINCREMENT,actor,request);
 `)
const result={}
// A queued edit -> withdrawal. B writes another rev 2 online.
op('B','other','edit',2,1)
reject('stale feedback','A','e','edit',2,1)
op('A','w','withdraw',2,2)
result.offlineAfterOtherEdit=item(2)
assert.equal(item(2).state,'gone')
// A confirmed a simple edit before a claim. Reconnect after unrelated review was saved.
const start=(id,list)=>op('C',id+'-sub','submit',op('C',id,'claim',12,9,revs(list),1),2,'r13',13)
const p=start('q',[1,3])
op('B','rate','rate',p,0,3,'more')
op('A','old-edit','edit',1,1)
result.lateEdit={proposal:project().candidate,liveVotes:project().votes,unchanged:item(3)}
assert.equal(project().candidate,null)
assert.equal(project().votes,'{}')
// The V2 prose says to shelve, but the appendix clears the slot without holding the items.
const parked=start('parked',[4,5])
op('A','park','park',parked,0)
const replay=start('same',[4,5])
result.park={parked,replay,immediatelyReclaimed:true}
assert.ok(replay)
// Delayed rollback of generation 9, new active candidate since user opened the modal.
op('A','rollback','rollback',9,12)
result.rollback={previous:replay,now:project().candidate,generation:project().gen}
assert.equal(project().candidate,null)
console.log(JSON.stringify(result,null,2))
db.close()
```

</details>

<details>
<summary>decide.mjs　六种顺序、迟到确认和暂存恢复的负例</summary>

<!-- v3:decide.mjs -->
```js
// Decision model, not a production service. Per project, authorized actors only.
// Every invocation of apply represents one serialized transaction. No I/O.
import assert from 'node:assert/strict'
const make=()=>({generation:9,version:12,slot:null,receipts:{},history:[],
 items:[null,...Array.from({length:6},(_,i)=>({id:i+1,rev:1,head:'orig',state:'open',from:12}))]})
const impact=(s,id)=>s.slot?.members.includes(id)?s.slot.token:null
const edit=(s,key,id,changes={})=>({key,id,rev:s.items[id].rev,parent:s.items[id].head,impact:impact(s,id),...changes})
function clear(s){
 if(s.slot)s.history.push(structuredClone(s.slot))
 s.slot=null
}
function apply(s,o){
 const prev=s.receipts[o.key]
 if(prev){assert.deepEqual(prev,o);return 'historical-receipt'}
 const f=s.items[o.id]
 if(f.rev!==o.rev||f.head!==o.parent||f.state!=='open') return 'conflict'
 if(impact(s,o.id)!==o.impact)return 'confirm-impact'
 if(o.impact!==null)clear(s)
 f.rev++;f.head=o.key
 if(o.withdraw)f.state='withdrawn'
 s.receipts[o.key]=structuredClone(o)
 return 'applied'
}
function claim(s,members,token){
 if(s.slot||members.some(id=>s.items[id].state!=='open'))return false
 s.slot={members,token,kind:'work',ratings:{}}
 return true
}
function propose(s,token,ratings={}){
 assert.equal(s.slot.kind,'work')
 Object.assign(s.slot,{kind:'review',token,ratings:structuredClone(ratings)})
}
function decide(s,token,verb){
 assert.ok(['park','adopt','reject'].includes(verb))
 const p=s.slot
 assert.ok(p.kind==='review'&&p.token===token)
 if(verb==='adopt'){s.version++;s.generation++}
 for(const id of p.members){
  const f=s.items[id]
  if(verb==='park')f.state='parked'
  else if(p.ratings[id]==='more'){f.head=p.token;f.rev++}
  else if(p.ratings[id]==='yes'&&verb==='adopt')f.state='resolved'
 }
 clear(s)
}
const observe=s=>[s.generation,s.slot?.token??null]
function back(s,expected,version){
 if(JSON.stringify(observe(s))!==JSON.stringify(expected))return 'confirm-impact'
 clear(s);s.version=version;s.generation++
 for(const f of s.items)if(f?.state==='resolved')f.state='review-again'
 return 'done'
}
const runs=[]
const orders=['ABW','AWB','BAW','BWA','WAB','WBA']
for(const order of orders){
 const s=make()
 const queue={A:edit(s,'A/e',2),B:edit(s,'B/e',2),W:edit(s,'A/w',2,{rev:2,parent:'A/e',withdraw:true})}
 let retry=false
 for(const key of order){
  const o=queue[key]
  if(key==='W'&&!s.receipts['A/e']){retry=true;assert.equal(apply(s,o),'conflict');continue}
  if(apply(s,o)==='applied'){
   const snap=structuredClone(s)
   assert.equal(apply(s,o),'historical-receipt')
   assert.deepEqual(s,snap)
  }
 }
 if(retry)apply(s,queue.W)
 const aWon=order.indexOf('A')<order.indexOf('B')
 assert.equal(s.items[2].state,aWon?'withdrawn':'open')
 assert.equal(s.items[2].head,aWon?'A/w':'B/e')
 assert.equal(apply(s,edit(s,'A/unrelated',6)),'applied')
 runs.push([order,s.items[2].head])
}
console.log('6 delivery orders, lost acknowledgements and unrelated submission:',runs)
{
 const s=make(),delayed=edit(s,'A/old',1),rb=observe(s)
 assert.ok(claim(s,[1,3],'W7'))
 assert.equal(apply(s,delayed),'confirm-impact')
 const old=edit(s,'A/before-review',1)
 propose(s,'P7:1',{3:'more'})
 assert.equal(apply(s,old),'confirm-impact')
 assert.equal(back(s,rb,12),'confirm-impact')
 const local=edit(s,'A/candidate',1)
 s.slot.token='P7:2';s.slot.ratings[1]='yes'
 assert.equal(apply(s,local),'confirm-impact')
 assert.equal(apply(s,edit(s,'A/other',6)),'applied')
 assert.equal(apply(s,edit(s,'A/confirmed',1)),'applied')
 assert.equal(s.slot,null)
 assert.equal(s.history.at(-1).ratings[3],'more')
 console.log('Stale edit across claim, proposal and rating plus stale rollback refused. Unrelated item and explicit reconfirmation accepted.')
}
{
 const s=make()
 assert.ok(claim(s,[1,2,3],'W8'));propose(s,'P8:2',{1:'yes',2:'more'})
 decide(s,'P8:2','park')
 assert.equal(claim(s,[1,2,3],'W9'),false)
 assert.ok(claim(s,[6],'W10'));propose(s,'P10:1',{6:'yes'});decide(s,'P10:1','adopt')
 assert.equal(s.version,13)
 for(const id of [1,2,3])s.items[id].state='open' // Explicit restoration
 assert.ok(claim(s,[1,2,3],'W11'));propose(s,'P11:2',{1:'yes',2:'more'})
 decide(s,'P11:2','adopt')
 assert.equal(s.version,14)
 assert.deepEqual(s.items.slice(1).map(f=>f.state),['resolved','open','open','open','open','resolved'])
 assert.equal(s.items[2].rev,2)
 assert.equal(s.items[2].from,12)
 const before=observe(s)
 assert.ok(claim(s,[4],'W12'));propose(s,'P12:1',{4:'yes'})
 assert.equal(back(s,before,12),'confirm-impact')
 assert.equal(back(s,observe(s),12),'done')
 assert.equal(s.generation,12)
 assert.equal(s.items[2].rev,2)
 assert.equal(s.items[4].state,'open')
 assert.equal(s.items[1].state,'review-again')
 assert.equal(s.items[6].state,'review-again')
 assert.deepEqual(s.history.map(p=>p.token),['P8:2','P10:1','P11:2','P12:1'])
 console.log('Parked group skipped, urgent #6 accepted, #1-3 restored, partial acceptance, unrated remains open, rollback recheck and ratings retained.')
}
{
 const s=make(),e=edit(s,'A/e',2),w=edit(s,'A/w',2,{rev:2,parent:'A/e',withdraw:true})
 assert.equal(apply(s,e),'applied')
 assert.equal(apply(s,edit(s,'B/e',2)),'applied')
 assert.equal(apply(s,e),'historical-receipt')
 assert.equal(apply(s,w),'conflict')
 assert.equal(s.items[2].head,'B/e')
 console.log('Lost acknowledgement + sequential B edit + replay + stale withdrawal blocked')
}
{
 const s=make(),w=edit(s,'A/w',2,{withdraw:true})
 assert.ok(claim(s,[1,2],'W7')); propose(s,'P7:1',{1:'yes',2:'yes'})
 decide(s,'P7:1','park')
 for(const id of [1,2])s.items[id].state='open'
 assert.equal(apply(s,w),'applied')
 console.log('Negative control accepted stale withdrawal after park+restore:',s.items[2])
}
```

</details>

<details>
<summary>offline.mjs　处置变化和丢回执的 SQLite 对照</summary>

<!-- v3:offline.mjs -->
```js
// Node 24+: one project, authorized user tabs, separate service transaction process for each request.
import {DatabaseSync} from 'node:sqlite'
import {spawnSync} from 'node:child_process'
import {mkdtempSync} from 'node:fs'
import assert from 'node:assert/strict'
const [node,file,path,body,drop]=process.argv
if(path){
 const db=new DatabaseSync(path)
 db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS f(id PRIMARY KEY,rev,head,state);
 INSERT OR IGNORE INTO f VALUES (2,1,'orig','open'),(6,1,'orig','open');
 CREATE TABLE IF NOT EXISTS r(actor,op,body,result,PRIMARY KEY(actor,op));BEGIN IMMEDIATE`)
 const [actor,op,id,verb,rev,parent]=JSON.parse(body)
 const current=()=>db.prepare('SELECT * FROM f WHERE id=?').get(id)
 const r=db.prepare('SELECT * FROM r WHERE actor=? AND op=?').get(actor,op)
 const f=current()
 let status,applied
 if(r){
  if(r.body!==body)status='key-conflict'
  else {status='historical';applied=JSON.parse(r.result)}
 }else if(f.rev!==rev||f.head!==parent||f.state!==(verb==='restore'?'parked':'open'))status='conflict'
 else {
  const state=verb==='park'?'parked':verb==='withdraw'?'withdrawn':'open'
  db.prepare('UPDATE f SET rev=rev+?,head=?,state=? WHERE id=?')
    .run(Number(['edit','withdraw'].includes(verb)),JSON.stringify([actor,op]),state,id)
  applied=current()
  db.prepare('INSERT INTO r VALUES (?,?,?,?)').run(actor,op,body,JSON.stringify(applied))
  status='applied'
 }
 const now=current()
 db.exec('COMMIT')
 if(drop)process.kill(process.pid,'SIGKILL')
 console.log(JSON.stringify({status,applied,now,stillCurrent:applied?.head===now.head}))
 db.close()
}else{
 const target=mkdtempSync('./offline-')+'/db'
 const call=(args,drop=false)=>{
  const out=spawnSync(node,[file,target,JSON.stringify(args),...drop?['drop']:[]],{encoding:'utf8'})
  if(drop){assert.equal(out.signal,'SIGKILL');return}
  assert.equal(out.status,0,out.stderr)
  return JSON.parse(out.stdout)
 }
 const H=(actor,op)=>JSON.stringify([actor,op])
 const A=['A','1',2,'edit',1,'orig'],B=['B','1',2,'edit',2,H('A','1')]
 call(A,true);assert.equal(call(B).status,'applied')
 const old=call(A)
 assert.deepEqual([old.status,old.applied.rev,old.now.rev,old.stillCurrent],['historical',2,3,false])
 assert.equal(call(['A','1',2,'withdraw',1,'orig']).status,'key-conflict')
 assert.equal(call(['A','2',2,'withdraw',2,H('A','1')]).status,'conflict')
 const stale=['A','3',2,'withdraw',3,H('B','1')]
 call(['B','2',2,'park',3,H('B','1')],true)
 assert.equal(call(['B','3',2,'restore',3,H('B','2')]).status,'applied')
 assert.equal(call(stale).status,'conflict')
 assert.equal(call(['A','4',6,'edit',1,'orig']).status,'applied')
 const confirmed=call(['A','5',2,'withdraw',3,H('B','3')])
 assert.equal(confirmed.status,'applied')
 assert.equal(call(A).now.state,'withdrawn')
 console.log('Historical r2 vs live r3. Stale and ABA withdrawals rejected. Reconfirmed r4 withdrawn. Unrelated #6 accepted.')
}
```

</details>

<details>
<summary>probe.mjs　独立服务、分页、长轮询和进程中断</summary>

<!-- v3:probe.mjs -->
```js
// Node 24 on Linux. Run node probe.mjs from an empty scratch directory.
// Runs independent CLI processes against a private test broker. Only synthetic data.
// Explicit fault injection and unguarded control queries are for test use only.
import {DatabaseSync} from 'node:sqlite'
import {createServer,createConnection} from 'node:net'
import {mkdtempSync,writeFileSync,readFileSync,chmodSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {fork,execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {once} from 'node:events'
import {setTimeout as sleep} from 'node:timers/promises'
import assert from 'node:assert/strict'
const [node,file,mode,actor,payload]=process.argv
const str=JSON.stringify, j=JSON.parse
const fail=(ok,msg)=>{if(!ok)throw Error(msg)}
if(mode==='server'){
 const db=new DatabaseSync('broker.sqlite')
 const get=(s,...a)=>db.prepare(s).get(...a),rows=(s,...a)=>db.prepare(s).all(...a),run=(s,...a)=>db.prepare(s).run(...a)
 db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS project(gen,epoch,writer,floor);
 INSERT INTO project SELECT 9,0,NULL,0 WHERE NOT EXISTS(SELECT * FROM project);
 CREATE TABLE IF NOT EXISTS f(id INTEGER PRIMARY KEY,txt,open);
 CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind,item);
 CREATE TABLE IF NOT EXISTS receipts(actor,op,body,result,PRIMARY KEY(actor,op));`)
 const p=()=>get('SELECT * FROM project')
 const ev=(kind,item)=>run('INSERT INTO events(kind,item) VALUES (?,?)',kind,item).lastInsertRowid
 const head=()=>Math.max(p().floor,get('SELECT coalesce(max(seq),0) h FROM events').h)
 const project='jump'
 const list=()=>rows('SELECT id,txt FROM f WHERE open=1 ORDER BY id')
 const pages=new Map()
 const ids=['A','B','U'].map(a=>[a,readFileSync(a+'.auth','utf8')])
 db.exec('BEGIN IMMEDIATE')
 if(p().writer){run('UPDATE project SET writer=NULL,epoch=epoch+1');ev('revoked',p().epoch)}
 db.exec('COMMIT')
 const view=(r,replay)=>({...r,replay,active:r.kind==='claim'?p().epoch===r.epoch&&p().gen===r.gen&&p().writer===r.actor:undefined})
 function write(a,q){
  const {kind,op,args,fault}=q,body=str([kind,args])
  fail(op,'op_required')
  db.exec('BEGIN IMMEDIATE')
  try{
   const prev=get('SELECT * FROM receipts WHERE actor=? AND op=?',a,op)
   if(prev){
    fail(prev.body===body,'op_conflict')
    db.exec('COMMIT');return view(j(prev.result),true)
   }
   const {epoch,gen,writer}=p()
   let id
   if(kind==='add')id=run('INSERT INTO f(txt,open) VALUES (?,1)',args[0]).lastInsertRowid
   else if(kind==='close'){id=args[0];fail(run('UPDATE f SET open=0 WHERE id=? AND open=1',id).changes,'stale')}
   else if(kind==='promote')run('UPDATE project SET gen=gen+1,writer=NULL')
   else if(kind==='claim'){
    fail(args[0]===gen,'stale_gen');fail(!writer,'busy')
    run('UPDATE project SET writer=?,epoch=epoch+1',a)
   }else if(kind==='release'){
    fail(writer===a&&args[0]===epoch,'stale_lease');run('UPDATE project SET writer=NULL')
   }else throw Error('unknown_command')
   const result={actor:a,op,kind,id,epoch:p().epoch,gen:p().gen,cursor:ev(kind,id??null)}
   run('INSERT INTO receipts VALUES (?,?,?,?)',a,op,body,str(result))
   if(fault==='mid')process.kill(process.pid,'SIGKILL')
   db.exec('COMMIT')
   if(fault==='ack')process.kill(process.pid,'SIGKILL')
   return view(result,false)
  }catch(e){db.exec('ROLLBACK');throw e}
 }
 async function call(token,q){
  const a=ids.find(([,secret])=>secret===token)?.[0]
  fail(a && q.project===project,'forbidden')
  const {kind,after,page}=q
  if(q.fault)fail(a==='U','forbidden')
  if(['add','close','promote','trim'].includes(kind))fail(a==='U','forbidden')
  if(kind==='receipt'){
   const v=get('SELECT result FROM receipts WHERE actor=? AND op=?',a,q.op)
   return v?view(j(v.result),true):{error:'unknown'}
  }
  if(kind==='list'){
   // Every synchronous query is serialized by this single writer broker.
   db.exec('BEGIN')
   const snap=page?pages.get(page):{a,cursor:head(),gen:p().gen,items:list()}
   db.exec('COMMIT')
   fail(snap&&snap.a===a,'snapshot_expired')
   const {items,cursor,gen}=snap
   const next=items.length>2?randomUUID():null
   if(next)pages.set(next,{...snap,items:items.slice(2)})
   return {page:next,items:items.slice(0,2),cursor,gen}
  }
  if(kind==='trim'){
   fail(p().floor<=q.to&&q.to<=head(),'invalid_trim')
   db.exec('BEGIN IMMEDIATE');run('UPDATE project SET floor=?',q.to);run('DELETE FROM events WHERE seq<=?',q.to);db.exec('COMMIT')
   return {floor:p().floor}
  }
  if(kind==='wait'){
   const end=Date.now()+(q.ms||0)
   do{
    fail(Number.isSafeInteger(after)&&after>=p().floor&&after<=head(),'reset')
    const events=rows('SELECT * FROM events WHERE seq>? ORDER BY seq LIMIT 2',after)
    if(events.length||Date.now()>=end)return {events,next:events.at(-1)?.seq??after,head:head()}
    if(q.arm)process.send('waiting')
    q.arm=false
    await sleep(10)
   }while(true)
  }
  if(kind==='badOffset')return list().slice(2) // deliberately wrong live pagination
  return write(a,q)
 }
 const s=createServer({allowHalfOpen:true},async c=>{
  let b=''; c.on('error',()=>{})
  try{for await(const x of c.setEncoding('utf8'))b+=x
   const {token,q}=j(b); c.end(str(await call(token,q)))
  }catch(e){c.end(str({error:e.message}))}
 })
 s.listen(actor);await once(s,'listening');chmodSync(actor,0o600);process.send('ready')
}else if(mode==='cli'){
 const token=readFileSync(actor+'.auth','utf8'),sock=readFileSync('socket-name','utf8')
 try{
  const c=createConnection(sock); c.end(str({token,q:j(payload)}));let b=''
  for await(const x of c.setEncoding('utf8'))b+=x
  console.log(b||str({error:'unconfirmed'}))
 }catch{console.log(str({error:'unconfirmed'}))}
}else{
 const cwd=mkdtempSync('./session-')
 for(const a of ['A','B','U'])writeFileSync(cwd+'/'+a+'.auth',randomUUID(),{mode:0o600})
 let child,calls=0
 async function start(){
  const name=randomUUID()+'.sock'
  child=fork(file,['server',name],{cwd})
  assert.equal((await once(child,'message'))[0],'ready')
  writeFileSync(cwd+'/socket-name',name,{mode:0o600})
 }
 const cli=async(a,kind,rest={})=>{
  calls++
  return j((await promisify(execFile)(node,[file,'cli',a,str({project:'jump',kind,...rest})],{cwd})).stdout)
 }
 const ls=(a,page)=>cli(a,'list',{page}),wait=(a,after)=>cli(a,'wait',{after})
 const add=(op,text,fault)=>cli('U','add',{op,args:[text],fault})
 const ids=x=>x.items.map(y=>y.id)
 try{
  await start()
  for(let i=1;i<=3;i++)await add('n'+i,'same')
  const A=await ls('A'),B=await ls('B')
  assert.deepEqual(ids(A),[1,2]);assert.equal(B.cursor,3)
  assert.equal((await ls('B',A.page)).error,'snapshot_expired')
  await cli('U','close',{op:'c',args:[1]});await add('n4','new');await add('n5','new')
  assert.deepEqual((await cli('A','badOffset')).map(x=>x.id),[4,5])
  assert.deepEqual(ids(await ls('A',A.page)),[3])
  assert.deepEqual(ids(await ls('B',B.page)),[3])
  const first=await wait('A',A.cursor)
  assert.deepEqual(first.events.map(e=>e.seq),[4,5])
  assert.deepEqual((await wait('A',first.head)).events,[])
  const second=await wait('A',first.next)
  assert.equal(second.events[0].seq,6)
  assert.deepEqual(await wait('B',B.cursor),first)
  assert.deepEqual(await wait('A',A.cursor),first)
  assert.equal((await wait('B',6)).next,6)
  console.log('live offset lost #3, head-as-next lost event 6. Frozen pages & next=last delivered: 1,2,3 / 4,5 / 6. Replay stable.')
  const armed=once(child,'message'),w=cli('A','wait',{after:6,ms:5000,arm:true})
  await armed;await add('n6','while waiting')
  assert.equal((await w).next,7)
  assert.equal((await cli('B','promote',{op:'bad'})).error,'forbidden')
  assert.equal((await cli('B','list',{project:'wrong'})).error,'forbidden')
  const claims=await Promise.all(['A','B'].map(a=>cli(a,'claim',{op:'take',args:[9]})))
  const k=claims.findIndex(r=>r.active),holder=['A','B'][k],other=['B','A'][k]
  assert.equal(claims[1-k].error,'busy')
  const old=await ls('A')
  assert.equal(old.cursor,8)
  const barrier=once(child,'message'),interrupted=cli('B','wait',{after:8,ms:5000,arm:true})
  await barrier
  const exit=once(child,'exit')
  assert.equal((await add('n7','postcommit','ack')).error,'unconfirmed')
  assert.equal((await exit)[1],'SIGKILL');assert.equal((await interrupted).error,'unconfirmed')
  await start()
  assert.equal((await ls('A',old.page)).error,'snapshot_expired')
  const replay=await add('n7','postcommit')
  assert.equal(replay.replay,true);assert.equal(replay.id,7)
  assert.equal((await add('n7','changed')).error,'op_conflict')
  assert.equal((await cli('B','receipt',{op:'n7'})).error,'unknown')
  assert.deepEqual((await wait('B',8)).events.map(x=>x.kind),['add','revoked'])
  assert.equal((await cli(holder,'claim',{op:'take',args:[9]})).active,false)
  assert.equal((await cli(holder,'release',{op:'late',args:[1]})).error,'stale_lease')
  assert.equal((await cli(other,'claim',{op:'take2',args:[9]})).epoch,3)
  await cli('U','promote',{op:'v13'})
  assert.equal((await cli(holder,'claim',{op:'old',args:[9]})).error,'stale_gen')
  const again=once(child,'exit')
  assert.equal((await add('n8','precommit','mid')).error,'unconfirmed')
  assert.equal((await again)[1],'SIGKILL');await start()
  assert.equal((await cli('U','receipt',{op:'n8'})).error,'unknown')
  assert.equal((await add('n8','precommit')).replay,false)
  await cli('U','trim',{to:10})
  assert.equal((await wait('A',9)).error,'reset')
  assert.equal((await wait('B',14)).error,'reset')
  const all=async a=>{
   const items=[];let p
   do{p=await ls(a,p?.page);items.push(...ids(p));assert.equal(p.gen,10);assert.equal(p.cursor,13)}while(p.page)
   return items
  }
  for(const result of await Promise.all(['A','B'].map(all)))assert.deepEqual(result,[2,3,4,5,6,7,8])
  // Compact through the last event. Persist the watermark even if no event rows remain.
  await cli('U','trim',{to:13})
  assert.equal((await ls('A')).cursor,13)
  assert.equal((await wait('A',13)).next,13)
  assert.equal((await add('n7','postcommit')).replay,true)
  console.log('2 SIGKILL + restart, authorization, lease revocation, gen rollover, receipt retry & reset passed. Both saw 2..8, gen=10 seq=13. CLI processes:',calls)
 }finally{if(child.exitCode===null && child.signalCode===null) child.kill()}
}
```

</details>

<details>
<summary>handoff.py　Linux 不覆盖发布与恢复</summary>

<!-- v3:handoff.py -->
```python
# Linux, local directory, single service writer. Abrupt process death, not power loss.
import ctypes, errno, hashlib, json, os, signal, sqlite3, stat, subprocess, sys, tempfile
from pathlib import Path
from uuid import uuid4
rename=ctypes.CDLL(None,use_errno=True).renameat2
def sync_dir(p):
    fd=os.open(p,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try: os.fsync(fd)
    finally: os.close(fd)
def write(p,b):
    with p.open('xb') as f:
        f.write(b)
        f.flush()
        os.fsync(f.fileno())
def check(folder):
    if not stat.S_ISDIR(folder.lstat().st_mode): return None
    items=sorted(folder.iterdir())
    if any(not stat.S_ISREG(p.lstat().st_mode) or p.stat().st_nlink!=1 for p in items): return None
    return [(p.name,hashlib.sha256(p.read_bytes()).hexdigest()) for p in items]
def run(root,fault):
    os.chdir(root)
    def barrier(name):
        if name==fault: os.kill(os.getpid(),signal.SIGKILL)
    stage,dest=Path('.stage'),Path('game')
    db=sqlite3.connect('ledger')
    db.executescript('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS job(op PRIMARY KEY,nonce,ready,receipt);')
    db.execute("INSERT OR IGNORE INTO job VALUES('op',?,NULL,0)",(str(uuid4()),))
    db.commit()
    nonce,ready,receipt=db.execute("SELECT nonce,ready,receipt FROM job").fetchone()
    barrier('intent')
    if receipt: return 'historical'
    def manifest(p): return json.dumps(check(p))
    if os.path.lexists(dest):
        if not ready or os.path.lexists(stage) or manifest(dest)!=ready: return 'conflict'
    else:
        if ready:
            if not os.path.lexists(stage) or manifest(stage)!=ready: return 'conflict'
        else:
            if os.path.lexists(stage): return 'incomplete'
            stage.mkdir(mode=0o700)
            write(stage/'src',b'v13')
            barrier('partial')
            write(stage/'receipt',json.dumps(['op','v13',10,nonce]).encode())
            sync_dir(stage)
            sync_dir(Path('.'))
            ready=manifest(stage)
            db.execute("UPDATE job SET ready=? WHERE op='op'",(ready,))
            db.commit()
        barrier('ready')
        if fault=='race': dest.mkdir()
        if rename(-100,bytes(stage),-100,bytes(dest),1)!=0:
            if ctypes.get_errno()==errno.EEXIST: return 'conflict'
            raise OSError(ctypes.get_errno(),'renameat2')
        barrier('published')
    sync_dir(Path('.'))
    if manifest(dest)!=ready: return 'conflict'
    barrier('sync')
    db.execute("UPDATE job SET receipt=1 WHERE op='op'")
    db.commit()
    barrier('receipt')
    return 'success'
if __name__=='__main__' and len(sys.argv)>1: print(run(*sys.argv[1:]))
elif __name__=='__main__':
    for fault in ['intent','partial','ready','published','sync','receipt','race','modified','removed','link']:
        with tempfile.TemporaryDirectory() as root:
            p=Path(root)/'game'
            def call(s=''):
                r=subprocess.run([sys.executable,__file__,root,s],capture_output=True,text=True)
                assert r.returncode in (-9,0), r.stderr
                return 'killed' if r.returncode else r.stdout.strip()
            if fault=='race':
                assert call('race')==call()=='conflict' and list(p.iterdir())==[]
            elif fault=='link':
                p.symlink_to('missing')
                assert call()=='conflict' and p.is_symlink()
            elif fault in ('modified','removed'):
                assert call('published')=='killed'
                if fault=='modified':
                    (p/'src').write_text('user')
                    assert call()=='conflict' and (p/'src').read_text()=='user'
                else:
                    p.rename(p.parent/'moved')
                    assert call()=='conflict' and not p.exists()
            else:
                assert call(fault)=='killed'
                if fault=='partial': assert call()=='incomplete' and not p.exists()
                else:
                    assert call()==('historical' if fault=='receipt' else 'success')
                    assert call()=='historical' and (p/'src').read_bytes()==b'v13'
            print(fault,'OK')
```

</details>
