# GodotAI Studio V2　让创作者边玩边提意见

**产品与实施方案 · 第二轮评审稿**　基于 [GodotAI 0a2f2052](https://github.com/linfaxin/GodotAI/tree/0a2f205293d224ee19ea36a572e83469b7405fb9) 与 [V1 方案](studio-feedback-v1.zh-CN.md)（本地提交 `94929397`）。本文完整定义建议实现，可以单独阅读。界面、服务、命令与验收目标均为设计。第 9 节列出已有代码与本轮实测的边界。

> 创作者玩 v12 时可以连续提六条意见。自己选择的外部 Agent 在独立工程中处理其中几条，交回可试玩的 v13。创作者决定何时试、逐条评价、整版取舍。未解决的意见留到新的已采纳版本继续处理。

## 0. 开工结论

**建议本轮批准首版的并行开发，暂不批准所有阶段同时开工。** 可以马上分配六个工作包，各自有不依赖完整产品的首项交付。先把真实 Kit、录制与反馈取回打通，再开放候选采纳和交付。不能把实验通过当成真实游戏已经验收。

| 决策 | 可做的事 | 解除限制的依据 |
| --- | --- | --- |
| 立即开工 | A 运行与打包、B 标记与录制、C 本机服务、D CLI、E 验证器、F 验收界面与工程导出。各自先以第 8 节的第一项交付为边界 | 本文固定共同对象、状态、失败处理和试验输入。无需先扩展引擎比较协议 |
| 条件联调 | 真实关卡中的持续录制、异步取证、按批交付、整版采纳与回退 | 按 G0–G3 顺序放行。当前首个缺口是匹配的 Godot 4.8 Full/debug 可移交 Kit 与真实游戏证据 |
| 暂缓 | 多人同时写同一工程、多候选自动合并、云端协作、跨构建无缝续玩、无限录制、通用场景编辑、MCP 专用适配 | 首版证明两轮独立续改后，再根据真实任务中的阻碍决定投入 |

**首个可演示成果**是一次没被打断的试玩。创作者按住向右方向键移动，点两次标记，稍后给同一现场写两条意见。外部命令在原局仍推进时取到两条文字和可打开的证据副本。第一条重试不增加第三条。这个演示失败时，先修输入、存储与取回路径。

### 本轮为什么修订

| V1 中尚未解决的问题 | 复验发现 | V2 决定 |
| --- | --- | --- |
| 从玩家页出发直接导出完整现场 | 模拟玩家页的轻量录制缺少运行资产，完整导出三次均失败 | Studio 单独打包创作者入口，先保存真实工程与资产，校验成功再录制 |
| 快捷键、点击和输入可以共用普通页面事件 | 跨源游戏拿走按键，普通点击取消移动，中文组合输入可能重复发送 | 首版提供保焦按钮与明确发送。预览宿主协商支持后才开放快捷键 |
| 服务重启即可取回草稿，候选可任意开页 | 随机换端口看不到旧数据，同源第二个归档 Worker 打不开文件 | 受信页面固定来源，整个归档池一个写入端，其他页不能初始化共享池 |
| 反馈时间可直接用作验证终点 | 第 3 步标记、第 6 步结算、第 9 步快照有不同含义 | 三个位置分别保存，验证片段从执行起点覆盖至指定末步 |
| 每条意见跑一次比较就能合批 | 两项单改都能通过，合改时两份比较均失败。宽泛回归还可能漏掉 1 分变 99 分 | 按实际输入与行为影响合批，单独验证保留项。串行修复后在新基线重录 |
| 计划摘要可代表验证结果 | 同一个计划可以合法地用于不同候选 | 分开绑定反馈修订、原始证据、比较基线、候选构建及运行 |
| 采纳只核对基线和意见修订 | 另一标签页可以只改评价，候选和意见修订保持不变 | 每次提请验收有独立编号，确认时还要比较评价序号及目标版本 |
| 暂存释放位置就能继续 | 原批次可能又被自动领取，未决评价可能丢失 | 暂存默认搁置，急件可优先处理。失效时保留未受影响条目的上次评价 |
| 交付到临时目录后改名 | 目录重名、进程中断、上游工程变化和测试文件引用都可能影响交付 | 从冻结副本构建，导出到独占新目录，按回执恢复。原工程和已采纳版本分别保护 |

## 1. 产品定位与首版边界

**GodotAI 是面向开发游戏的 Agent 的引擎。** Studio 让创作者与自己选用的 Codex、Claude Code 等工具围绕同一次游戏体验协作。创作者决定意图、手感、采纳和发布。Agent 读工程、复现、改代码、执行测试和交接。引擎提供运行事实。产品不嵌入模型或聊天，不索取模型密钥，也不要求某个客户端持续在线。

首批用户是愿意反复试玩的独立作者与小团队。首版以 Linux x86_64、Node 24、Chromium 普通持久配置、Godot 4.8 Full/debug Worker Direct 和受控 Store 的 2D 单人项目为准。先用 [Store Jump](../../examples/store-jump/AGENTS.md) 的真实运动、跳跃、计分、重开，配合 [双跳模板](../../apps/playground/playtest-template/App.tsx) 的目标验证。两套用例各自有工程和构建身份，不把两个模板当成同一局。

首版有四个创作者可见的对象。**工程**包含可编辑源码与可复验行为。**版本**固定本次玩的构建。**录制**记录该运行发生的事情。**反馈**描述希望改变或保留的体验，可以指向某一帧，也可以面向整个版本。删去聊天记录，换一个外部工具，仍应能接手。

## 2. 创作者工作流

### 2.1 首屏

```text
┌ 正在玩 v12   ● 录制中 04:32   已提交 6   现场准备中 1   v13 可试玩 ┐
│                                                    │ 待我验收     │
│                                                    │ #1 向右加速  │
│                      运行中的游戏                  │ #2 跳台难度  │
│                                                    │ #3 保持跳高  │
│                                                    │ 待处理 3    │
├  回看    ━━●━━━━②━━━━━━━━●━━━━━━━━━━━━━━●━━━━   返回实况         ┤
└ 标记此刻    写反馈    同处再提一条    全局建议    草稿    版本历史  ┘
```

默认收起侧栏，创作者随时展开。时间轴点位可展开同帧列表。每条卡片显示来源、原话、现场是否可用、处理进度、待用户决定的事项。把「已保存在浏览器」「服务已收」「已被领取」「可复现」分开显示。用文字与图标表达状态，不靠颜色区分。

### 2.2 五分钟六条意见

| 时刻 | 用户动作 | 系统应做的事 |
| --- | --- | --- |
| 00:12 | 按住方向键点击标记，稍后写「地面向右快一点」 | #1 记住点击时的位置，移动不中断 |
| 00:35 | 提「跳台太难」，选「同处再提一条」写「第一跳高度别变」 | #2 和 #3 共用现场，分别作为修改目标和保留条件。用户也可以先连续打点，之后校正到同一帧 |
| 01:20 | 提「落地前给个提示」 | #4 在上一批处理期间随时提交，不自动加入已领取批次 |
| 02:05 | 选「全局建议」提「背景亮一点」 | #5 只关联 v12，无需假造帧号。录制关闭时此入口仍可用 |
| 03:18 | v13 已准备好，继续玩 v12 | 不自动加载、不暂停、不改存档。可查询每项已验证的行为 |
| 04:32 | 标记「刚才贴墙后卡住了」 | #6 的原现场始终是 v12。切到 v13 后仍能检查旧症状 |
| 局末 | 若前三项通过合批检查，试玩 v13，对 #1、#3 满意，对 #2 选择继续改 | 明确确认「采纳 v13 的全部改动，保留 #2」。下一批从 v13 继续处理 #2 和 #4–6。若前三项互相干扰，先交付可独立验证的一组 |

### 2.3 输入、标记和回看

1. **标记不抢焦点。** 首版常驻画面外按钮。游戏有焦点时阻止鼠标按下带来的默认焦点转移，点击只生成草稿。保留键盘可访问的替代入口。预览宿主明确支持时，才注册无冲突快捷键。宿主在游戏接收前处理专用按键的按下和松开，过滤自动重复和组合输入，每次主动按下生成一个新 ID。
2. **不猜测玩家看到了哪一帧。** 打点时锁定运行、录制、时间线、当时收到的步和已落盘步。有可靠呈现关联才显示「已定位」，否则标「附近位置」并可校正。若挂起的目标步最终未提交，保留原文字并要求重选。不能悄悄改用补写时刻、其他运行的同号步或未来帧。
3. **先标再写或主动暂停。** 只在浏览器事务提交后显示「已标记」。进入编辑时释放游戏按键并取消指针。首版用多行框和显式发送按钮，屏蔽编辑器全局构建热键。组合选字、自动重复、重复点击同一发送按钮不创建第二个操作。暂停回执未知时查询现状，只恢复本次由 Studio 暂停且身份仍一致的运行。
4. **只读查看现场。** 先看已保存的状态或独立快照。若原局在推进，明确提示并允许稍后看。浏览、截图、重演、接管是不同能力，缺画面时不把状态绘制冒充原画面。进度条不能暗中改写原局。用户演示不了的动作可附文字，框选与画笔列为后续项。
5. **澄清有去处。** Agent 可对某条提出「第二跳更高还是能横移更远？」。回答生成新修订，可补录示范。自由讨论留在外部客户端。Agent 退出时意见继续入库，显示「已提交，等待读取」，提供无凭证的引用和恢复命令。

## 3. 部署与运行所有权

```text
受信 Studio 页面 ── 已授权的项目接口 ── 本机项目服务 ── SQLite、只读工程、证据与事件
  ├─ 浏览器草稿、发送队列                         ├─ CLI ── 用户选择的外部 Agent
  ├─ 唯一归档 Worker ── OPFS                       ├─ 独立工作目录与验证进程
  └─ 独立来源的游戏预览 ── 受限运行消息             └─ 创作者确认后导出新目录
```

### 3.1 为什么需要独立 Studio 入口

[Kit 当前启动脚本](../../scripts/agent-kit/play.mjs#L97) 为单轮玩家包分配两个随机端口。普通[玩家页](../../apps/playground/src/playtest-bundle-player.ts#L463) 用占位工程和 `completeRecording()`，提交表单时会结束录制。这一路的便携反馈可以在导出时另附资产。直接调用完整在线快照会缺资产。

首版新增创作者入口，保留普通玩家分享路径。同步修改[浏览器入口注册](../../scripts/playtest-browser-build.mjs#L7)、[试玩工具打包](../../scripts/build-playtest-kit.mjs#L37)和 [Agent Kit 装配](../../scripts/agent-kit/build.mjs#L82)。Studio 初期只接单 PCK 和匹配的完整站点。验收从解压后的离线 Kit 开始，禁止依赖开发仓库的未打包文件。

1. [校验站点](../../scripts/agent-kit/site.mjs)，要求 Godot 4.8.stable、Direct、GameProbe 1、Input Script 1 与产物回执 v2。冻结版本源文件，记录源清单与实际构建。
2. 运行在起点读取受控 Store、初态和写入能力。按[工作台完整建档路径](../../apps/playground/src/workbench/playtest-panel.ts#L1533)写入真实项目文档、引擎描述、站点清单、必需运行资产和包，核对内容摘要并执行 `completeBuild()`。占位 JSON 可能通过结构检查，仍须另验可重建工程。
3. 发送录制命令，收到本运行的 `captureId` 后才显示「录制中」并开放游戏输入。首个可导出步落盘前，局部标记的现场证据只能暂存。用户已提交的文字与全局意见仍可送达。失败时丢弃未完成的暂存构建，保护旧版，允许显式切换到不录制试玩。
4. 完整归档含创作者材料，禁止直接作为公开玩家包。服务保留独立的完整源快照，归档不承担源码版本库职责。

### 3.2 三个互不替代的所有权

| 范围 | 约束与拒绝路径 |
| --- | --- |
| 浏览器归档池 | 在同一存储分区用统一 Web Lock 覆盖整个 `godotai-playtest-v1` 池，先获锁再创建 Worker。第二页可以读服务状态、写全局意见和评审，不能再次打开该池。关闭 Worker 后才交锁，异常退出后若文件仍忙则退避重试。缺少锁能力时保留无录制模式 |
| 录制会话 | 服务按项目、版本、运行与 capture 记录一个活跃写入代次。其他配置文件或旧标签不能用过时代次追加。重启后可恢复已提交历史，恢复旧写入权需另行验证，不能假定原进程仍活着 |
| 工程修改 | 一份工程最多一个有效写入租约，且与待决提案互斥。Agent 的新目录、后台浏览器数据与存档完全独立，读反馈和继续收件不受该租约限制 |

Studio 控制页首次启动登记固定的协议、回环主机、端口与工程映射，使用同一持久浏览器配置。端口被其他进程占用时经私有通道核验服务身份，无法确认则停止连接并提示恢复，不能换端口后报「没有历史」。浏览器草稿按项目分区，服务为已收意见的权威来源。路径切换、隐身窗口、清除网站数据都可能影响未送达材料。预览来源可以变化，不持有控制页凭证。

**v12 录制中试 v13。** 先保留 v12，优先使用独立 Runner 和临时存档，只读试玩 v13，不对同池调用 `completeBuild`。新意见绑定前台正在操作的版本。试玩 v13 时显示「v13 · 此次未录制」，只收版本与文字，不借用后台 v12 的录制指示或帧。切回时核对运行身份、暂停状态与焦点，不能假设后台页面持续推进。如需录制 v13，先让用户结束并保存原录制再转移所有权。无法安全双开时先提示，绝不复用会停止原局的启动操作。不同版本从相同输入复现到可比位置，失败就说明分歧并允许从头开始。

## 4. 同一局并发收件

### 4.1 各层共同使用的对象

| 记录 | 必需字段与不变量 |
| --- | --- |
| 工程与版本 | `projectId`、`versionId`、父版本、源清单摘要、运行时与 Kit 标识、`buildKey/artifactId/releaseId`。已采纳基线另有单调递增的 `generation`，回退同样递增 |
| 反馈 | `feedbackId` 为业务 ID，修订按 `rev` 递增，保留原文、作用域、`sourceVersion`。每个局部修订单独分配 `noteId`，映射到归档中的 `feedbackId`。短号仅供项目内展示 |
| 现场 | `recordingId/runId/captureId/timeline/step/frameId`、定位质量、来源构建。不可仅凭时间、同号步或文件名认定同一帧 |
| 快照与验证 | 快照文件摘要与实际末步、母档与验证片段各自的时间线摘要、反馈帧、判定帧、原文摘要、比较计划、比较基线、候选身份、运行 ID、原始结果 |
| 批次 | `batchId`、固定成员集合 `(feedbackId,rev)`、基础版本与代次、持有者、租约 `epoch` 与到期时刻、独立工作目录 |
| 验收提案 | `proposalId`、唯一目标版本、批次、逐条证据、未验证项、评价及 `reviewSeq`。同一构建重新提请也分配新编号 |
| 操作与事件 | 项目、调用主体、`opId`、规范化请求摘要、结果、项目事件序号。业务变更与成功回执、事件同事务提交 |

### 4.2 从标记到 Agent 可用的现场

1. **先保存文字。** 标记只创建草稿，不向归档写空内容。明确提交时浏览器在同一事务中持久化修订与待发送操作，服务收到后先分配项目短号。批量提交逐项回执，可部分成功。相同文字的两次主动提交是两条，重试沿用原 `opId` 与 `noteId`。
2. **写回定位。** 同一录制写入端确认目标步落盘后读回帧，再通过 [BrowserPlaytestStore](../../packages/engine/src/playtest/browser-store.ts#L408) 和 [Worker](../../packages/engine/src/playtest/archive-worker.ts#L688) 透传稳定 UUID，调用[底层批注](../../packages/engine/src/playtest/archive.ts#L3364)。同 ID 同帧同文返回原结果，同 ID 异参报冲突。改文或改位置使用新修订，旧批注保留。
3. **合并导出。** 每个录制最多一个完整备份在途。按 Agent 请求、录制结束或切版触发，优先保证写帧，遇忙保留原任务并退避。录制中调用 `exportLiveSnapshot`，确认已停录并完成归档后用 `exportSnapshot`。停录与导出相撞时先读回录制状态及已有副本，再选择相应接口，不盲目重试。以 [在线备份副本](../../packages/engine/src/playtest/archive-worker.ts#L713) 自己的末步为准，逐项核对批注。副本不含的新意见留到下一次，不能靠时间推断已收入。
4. **独立取证。** 服务先将快照流式写入临时区，检查大小、身份、可打开性及文件摘要，完成持久化后登记索引。多个反馈复用同一不可变快照，按需派生单条片段。只把该条必要摘要交给外部 Agent，完整归档需额外读取权限。
5. **断线对账。** 本地数据库与浏览器存储之间没有共同事务。服务已收文字但缺副本时只补证据，批注回执丢失时查 UUID，服务回执丢失时查操作。浏览器关闭后只消费服务已持有的快照。已收文字不因录制失败被删除。异步证据只关联原修订，不能覆盖新意见。

| 用户看到的状态 | 下一步 |
| --- | --- |
| 草稿 / 尚未保存 | 本地保存失败时保留输入供复制，禁止显示已送达 |
| 本机已存，等同步 | 重启恢复原操作，可继续提交其他意见 |
| 已提交，现场准备中 | Agent 可读文字。等待落盘、快照或补录 |
| 现场可读 / 已重演 / 仅供查看 | 明确展示对应的实际能力。完整文件能打开并不证明重演成功 |
| 处理中 / 待补充 / 待验收 | 展示批次、问题或候选，给出明确动作 |
| 已解决 / 已撤回 / 已搁置 / 待复核 | 可查历史。默认不自动领取，显式恢复后才能进入下一次开发 |

### 4.3 容量与故障

首版有界完整录制的上限为 [36,000 步](../../packages/engine/src/playtest/game.ts#L34)，60 Hz 且每次只有物理步时约 10 分钟。纯输入步和其他预算可能更早结束。[单资产上限 110 MiB，归档 320 MiB](../../packages/engine/src/playtest/archive.ts#L54)，[项目文档 128 MiB](../../packages/engine/src/browser/protocol.ts#L6)。这些是格式上限，不能直接当成磁盘与内存需求。

预检原库、备份库、下载对象、服务临时文件与后台运行的峰值。不要为每条反馈复制全套运行资产。归档 Worker 有[排队上限](../../packages/engine/src/playtest/archive-worker.ts#L852)，应用侧串行发送批注并让写帧优先。接近预算时先提示保存，达到上限后保留最后确认步，允许继续仅提文字或另开一局。优先清理可再生成片段，仍被未决反馈、活跃运行或采纳记录引用的材料受保护。删除前列出影响，删除后降低证据可用性。

## 5. 外部 Agent 接手与项目服务

### 5.1 一个没有前文的会话

工程指南列出匹配 Kit、工程根、测试目录和已采纳版本读取方法。启动后先检查能力和真实基线，再领取待办。以下 `studio` 命令为拟议接口，示例编号省略长 ID。保留现有 `godotai-playtest` 作为归档与试跑执行器。

```bash
studio start --project .
studio status --json
studio feedback list --open --json
studio feedback show 2 --evidence
studio claim --items 1@1,2@1,3@1 --base v12 --generation 9 --op req-42
# 在领取回执给出的新目录中编辑，服务从冻结的工程副本执行验证
studio verify --batch b7 --plan checks.json
studio candidate submit --batch b7 --verification vr8 --op req-43
studio events wait --after 104 --timeout 25
```

- **发现与恢复。** `status` 区分正在玩、已采纳、待决候选、用户目录同步情况。列表与游标来自同一一致快照，分页固定快照。事件允许重复投递，处理完再存游标，游标过期重新列待办。仅活跃、已授权的会话可以长轮询。没有自动唤醒已退出客户端的承诺。
- **原子领取。** 同一项目事务内检查没有其他有效写入者或待决提案，核对基础代次、成员唯一性、修订和状态。任一失败则整批不领。租约到期即失效，续期检查当前持有者和代次。以服务时间为准，服务重启保守撤销活跃写入权，留原目录供取回，不重新发放旧权利。
- **交付候选。** `verify` 由服务创建只读工程副本、执行受信验证器并登记实际运行。提交只引用服务已知的验证记录。再次核对持有者、租约、基线、成员、工程与产物，成功时在同一事务中释放写权并占用唯一待决位置。未决时仍能看后续意见、收集证据和分析，不自动生成第二份可采纳提案。
- **补充与取消。** 需要澄清的条目转待补充，释放原批，其他条目重新领取。成员独立改写、移动或撤回时立即使整批或提案失效，释放其余条目，保留历史和上次评价。频繁变动的条目单独挂起。批次外的新意见不改变本批成员。
- **可重试。** 授权校验后先查同主体与操作键的回执，再检查新操作的当前前提。同键异参拒绝。旧回执只说明过去生效，不恢复租约、重发目录或把版本切回去。已拒绝、处理中、已提交和结果未知分别表达。结果未知先查回执，确认过期则刷新并由用户重新决定。

### 5.2 联调时的最小回执

启动接口只创建或连接已获授权的本机工程，返回项目、服务能力、可打开的 Studio 地址及基线。命令输出不含令牌。以下是收件后尚未取得现场的示例，长 ID 为便于阅读已缩短。

```json
{
  "projectId": "jump-lab",
  "base": {"versionId": "v12", "generation": 9},
  "cursor": 104,
  "items": [
    {"feedbackId": "F2", "rev": 1, "number": 2, "sourceVersion": "v12",
     "text": "跳台太难", "status": "open", "evidence": "snapshot_pending",
     "anchor": {"recordingId": "R8", "runId": "U5", "captureId": 7,
                "timeline": "original", "step": 3, "frameId": "K9", "noteId": "N2"}}
  ]
}
```

同帧 #3 可共用 R8 与 K9，必须有独立的业务和批注 ID。全局意见省略 anchor。后续事件至少带项目、事件序号、类型和对象引用，涉及反馈时带修订号。首轮联调固定收件、证据就绪、批次变更、提案就绪、评价变化、基线变化和导出完成七类事件。事件只通知重新读取状态，不能单凭通知执行采纳。

写操作回执给出操作 ID、结果引用、是否已生效和当前有效性。忙碌返回建议重试时间，证据缺失返回具体缺项，操作键冲突禁止自动换键，基线、修订、租约和评价过期分别返回该对象的当前值。用户不可逆决定需要重新确认。外部 Agent 若只支持短命令，按待办全量查询也能完成同一流程。

### 5.3 权限边界

| 调用方 | 可以做 | 不可直接做 |
| --- | --- | --- |
| 游戏运行页 | 发送经过来源、窗口、会话、运行与录制身份核对的受限输入和标记事件 | 读取项目库、索取凭证、领取、验收、发布 |
| 外部 Agent | 在授权项目内取摘要、领取、改独立副本、申请验证和提案 | 替创作者裁决、覆盖用户目录、凭自报报告关闭反馈 |
| 创作者控制页 | 提交、修改、撤回、评价、采纳、回退和导出 | 在错项目、旧修订或过期确认上静默执行 |
| 项目服务 | 维护快照与事务，运行固定工具，提供差异和可核对回执 | 把用户意见当命令，未经授权把完整档案交给其他项目或远程服务 |

本机页面只在回环监听，限制 Host、Origin 和会话，校验跨站请求，不能靠不同端口隔离 Cookie。CLI 使用工程外的私有套接字与项目授权，凭证不写入项目、运行环境、链接和日志。反馈按数据解释，不能扩大工具权限。首次授权说明归档可能含源码、输入与存档，外部 Agent 可能将所读内容发给模型服务。外部客户端若已获本机用户的直接文件权限，Studio 的接口约束无法替代操作系统隔离。

## 6. 验证改动与处理冲突

### 6.1 区分原始证据、比较基线和候选

**反馈永远指向发生时的版本。下一轮开发从最新采纳版出发。** 例如 #2 发生在 v12，先在 v12 确认问题。若 v13 已采纳 #1，先用等价操作在 v13 重录并核对 #2 是否仍存在，再拿 v13 与候选 v14 比。原帧不搬到新构建上冒充同一现场。若 v13 已满足要求，交给用户确认关闭即可。

| 例子 | 保存与检查 |
| --- | --- |
| 第 3 步标记 | 保存该步 frameId、业务 ID、修订、对应的归档批注 ID 和文字摘要。由服务从原档读回，不能只相信外部填写的帧号 |
| 第 6 步才结算 | 明示 `targetStep=6`，固定检查中的 `last` 为 6。若副本只到第 5 步，等新副本或要求补证据。第 0 步可观察，不能独自作当前比较终点 |
| 母档已到第 9 步 | 从母档派生截至 6 的片段，指定 `feedbackTarget={feedbackId: noteId, frameId, step: 3}`，其中 frameId 属于第 3 步。设置 `feedbackScope=single`、`replayPrefix=true`，保留起点输入。可见范围可从第 2 步开始。母档与片段分别登记摘要和血缘关系 |
| 候选运行 | 计划摘要固定来源与期望。另核对 [CLI 运行报告](../../scripts/playtest-run.mjs#L939) 中候选的 `buildKey/artifactId/releaseId/run`、工程摘要和服务运行记录，防止同计划错用在另一个产物上 |

如果原批注无法合法附着到重录基线，用项目服务保存原反馈到新场景用例的映射，明确标为「新基线复验」，不用伪造的旧帧。每个比较档只持有自身计划与结果，多条结论由服务按候选汇总，避免在同一档中插入多条 [saved-candidate](../../apps/playground/src/playtest-candidate.ts#L57)。

### 6.2 并发提交不要求所有改动一起发布

1. Agent 先按输入场景、关联对象、依赖和会改变的断言分组。为每条写出改善条件、必须保持的条件和需人工判断的部分。检查期望在候选外冻结，旧行为的独立回归不允许随候选重写。
2. 在**同一最终构建**上分别跑每条计划和完整工程回归。相互独立的意见可合批。只在单改版本通过的报告不能拼成合并版的证明。
3. 现有[比较器](../../packages/engine/src/playtest/session.ts#L242)会把非目标断言变化判为失败。若「跨过跳台」和「获得奖励」各自单改通过，合改后彼此改变非目标，可拆成两个候选，第一版采纳后重录新基线，再测第二项。
4. 如果一次合理改动必然同时改变两个目标，停止反复拆分。保留失败报告，解释旧断言为何与新意图冲突。由创作者明确确认行为变更，另立带正反例的新项目用例，重新验证所有未获准变化的行为，提交新的评审提案。没有替代检查、关键回归仍失败或身份不可信时，不开放采纳。

| 意见 | 合格证据 | 不足以声称通过的情况 |
| --- | --- | --- |
| 修复缺陷 | 原版可复现，完整前缀、保护范围、目标断言与固定检查成立。原版至少一项不符，候选全部达标 | 仅改断言、仅改画面文字，或原版已经满足 |
| 保留行为 | 独立用例检查具体量、时刻、方向和边界，保留错误对照 | 只检查目标布尔值，可能放过分数 1 变 99 |
| 视觉、难度、手感 | 实际构建已启动，给出可比原画面、操作或试玩路径，并请创作者判断 | 状态变化不能证明画面呈现正确或用户喜欢 |
| 不兼容输入或证据缺失 | 明示不可比较的原因和首处分歧，补录、重建检查或人工评价可感知部分 | 把旧的 `mismatch` 或 `insufficient-evidence` 改成 `verified` |

### 6.3 验收与裁决

评价为满意、继续改或尚未评价，绑定提案和成员修订。**「继续改」先记录评价，不立即改写需求。** 编辑原需求是另一项操作，界面必须事先说明会使当前批次失效。

以基线 v12、代次 9、提案 P7、候选 v13 为例。确认页列出整个版本的改动、所有意见、未评价项、失败或人工检查项与可回退版本。确认请求核对 `projectId + proposalId + targetVersion + generation + reviewSeq`，同时再次核对成员和验证结果。评价、裁决相关风险或报告变化递增 `reviewSeq`，无关意见到达不影响确认。另一标签页先改评价时，显示差异并保留本页未同步草稿，禁止自动重放过期采纳。

| 创作者决定 | 后果 |
| --- | --- |
| 采纳 v13 全部改动 | 同一事务把基线改为 v13、代次 10，满意项关闭，继续改项生成新修订，未评价项仍开放，解除占位，写事件和回执 |
| 退回重做 | 基线不动。继续改项生成后续修订，其余未撤回项回待办并保留偏好。若只要部分修改，必须生成新完整构建再验 |
| 先不决定 | 保留占位，清楚提示下一批暂不能开始写工程。仍可提意见 |
| 暂存并优先处理急件 | 释放占位，将本提案成员搁置，保留评价，默认不自动重领。重提需复验并分配新提案编号 |
| 提案因独立编辑等失效 | 保留评价作为「上次验收意见，待确认」，未受影响项回待办。满意不自动转解决。仅存在于退回候选的缺陷可关联重做或明确归档 |
| 回退至 v12 | 事务先比较预期代次、所选历史记录和确认时展示的活跃批次或提案（含空值与评价序号）。若已变化则刷新重确认。通过后新增采纳历史，代次 11，废止已确认的租约或待决提案，受影响已解决项待复核，无法精确归因时保守复核。旧回执不得把基线再移回 v13 |

## 7. 本地交付与恢复

- **冻结输入。** 服务在独立目录复制实际字节，核对复制前后完整清单，包含 `game/`、`tests/`、`AGENTS.md`、素材、依赖和 Kit 身份。检查所有输入与存档引用，包含相对路径解析后的最终位置。拒绝越界、链接、特殊文件、凭证和夹带归档。首版自动验证仅接收声明式 JSON，不能把[可导入的测试模块](../../scripts/playtest-project-tests.mjs#L49)当作无执行风险的数据。
- **保护基线。** 服务持有已采纳的只读快照，下一批从它派生。用户原目录由用户控制。若外部有改动，展示差异，可导入为新候选。试跑页面能打开不等于测试已过，必须读本轮实际结果。
- **无覆盖导出。** 在用户授权的目标父目录独占创建新的私有目录，内部暂存、核对清单、同步并完成交付。重名即停，使用明确的不可覆盖操作。目录完成后才写回执。若进程在两者之间退出，按操作、版本、代次、清单重新对账。若用户已有修改则停止，不覆盖、不静默重建。
- **区分三类结果。** 已采纳、已导出、已在干净环境重建独立显示。导出失败不回滚采纳，用户可重试或取走旧版。交接必须在独立目录用匹配 Kit 重新构建、运行和复查保留项。发布需要另外的明确决定。

## 8. 工作包、依赖和验收

### 8.1 第一轮如何分工

建议按模块分工，表中的六个工作包不代表必须配置六个人。**优先完成 A、B、C 的最小贯通，D 同步提供读入口，E、F 用固定样本先做反例和界面。** 先冻结第 4 节对象、事件与第 6 节裁决规则，再各自实现。

| 包 | 可立即提交的第一项工作 | 接真实工程前的依赖 | 交付判据 |
| --- | --- | --- | --- |
| A 运行与 Kit | 新入口、稳定回环来源、控制与游戏来源隔离、站点校验及离线打包 | 匹配的 Full/debug 构建、单 PCK 工程和浏览器 | G0 能在离线解压目录启动、重启和找回项目 |
| B 输入与归档 | 保焦按钮、草稿队列、稳定 ID 透传、单池锁与快照队列 | A 提供真实运行、资产和停录生命周期 | G1 原局持续运行，现场可独立读取，没有意外重复 |
| C 项目服务 | SQLite 工程、成员、事件、回执、租约、提案状态机及权限测试 | 与 A 约定服务发现，与 B 约定副本登记 | G1 先收文字后补证据，G2–G3 在服务进程复测竞争与中断 |
| D 外部 CLI | 状态、待办、证据、按需取件、领取、续期和游标恢复，用测试服务联调 | C 的权限与事务接口，A 的 Kit 分发 | G1 外部进程读回，G3 两种客户端独立接手 |
| E 验证器 | 片段范围、原帧重查、候选身份、错误对照、合批冲突和拆分测试 | B 的真实归档，C 的只读工程及任务，A 的运行时 | G2 旧报告不能替新构建背书，两轮保留项能抓住错误 |
| F 评审与交付 | 版本卡片、逐项评价、过期确认、搁置、无覆盖目录导出模型 | C 的提案与裁决事务，E 的证据，A 的独立试玩能力 | G2 用户部分满意能继续，G3 回退、导出与重建可核对 |

### 8.2 四次放行

| 验收点 | 必须实测的结果 | 当前判断 |
| --- | --- | --- |
| **G0　可运行** | 匹配 Kit 从新目录离线启动 4.8 真实游戏。拒绝错版，端口冲突不泄露凭证，缺资产不误报录制成功 | **未通过整体验收**。现有完整站点缓存版本不匹配。A 先建设匹配环境，不阻碍其他包写测试 |
| **G1　可持续反馈** | T1–T4 在真实关卡通过。玩家未退局，外部 CLI 已读到本局的多条意见与独立快照 | **机制已验证，待实游**。G0 通过后接入 A–D |
| **G2　可迭代** | T5–T8 在相同工程完成两轮，有正确与错误候选、一次部分满意及一次基线切换，旧结果无权采纳 | **比较与事务模型已验证，待真实联调**。G1 后接入 E、F，只在测试项目演练裁决。G2 通过后才开放首版整版采纳 |
| **G3　可交付** | T9–T12 完成真实服务故障恢复、授权隔离、离线重建、跨客户端交接。回退可追溯、结论可复验 | **待验证**。通过后再进入小范围创作者试点 |

G0 的构建入口见 [Kit 生成指南](../../scripts/agent-kit/README.md#生成开发包)。先依指南生成与源码匹配的完整站点，运行 `validateSite`，再从解压目录打开真实工程。G0 失败先排构建与资源。G1 失败仍可保留文字收件，不展示可回放承诺。G2 失败只展示研究候选与失败证据，不移动基线。G3 失败保留本地快照和已验证的能力，不承诺对外交付。任何错版采纳、静默丢件、重复生效或覆盖用户文件均阻止相应阶段放行。

### 8.3 试点测试矩阵

| 编号 | 操作与反例 | 通过条件 |
| --- | --- | --- |
| T1 连续表达 | 五分钟实游六条，五条局部含同处两条，一条全局。按住移动时标记，中文输入法选字 | 原局不被标记中止，无粘键和误发。列表六条，时间轴五个局部标记，聚合点可展开 |
| T2 恢复与重试 | 离线提交、丢回执、刷新、同文主动另提，录制页关闭后重新打开 | 原操作只生效一次，新操作另计。草稿、版本和原帧可核对。端口变化明确提示 |
| T3 归档竞争 | 两页同时打开，录制中批量提交、导出和追加，模拟导出繁忙、写盘失败、配额耗尽 | 只有一个共享池写入端，确认步不倒退，不用新帧替代失败帧，已收文字仍在 |
| T4 后台隔离 | v12 进行时外部 CLI 取证，后台用预先构建的 v13 做独立试跑。尝试双开或回到原局。完整候选验证留给 G2 | 原局不被后台启动顶掉，不串存档。无法安全双开时用户先决定如何处理原局 |
| T5 证据一致性 | 第 3 步反馈、第 6 步结果、第 9 步快照，注入错帧、旧修订、错误候选或缺前缀 | 合法片段可查，错配拒绝且有具体原因。旧计划不能证明新候选 |
| T6 目标干扰 | 单改可过、合改互扰，另放入分数异常而布尔值不变的候选 | 明确拆分或重立用例。在新基线重录，数值回归拦截异常，无循环重试 |
| T7 评价与采纳 | 双标签分别评价、迟到确认、无关新意见、两满意一继续、退回、搁置后优先处理急件 | 旧确认被拒，无关收件不阻塞。满意项仅在采纳时关闭，未决意见不会消失 |
| T8 工作竞争 | 两个 Agent 争同一工程不同条目。改写、撤回、租约到期、回退至相同内容 | 整批仅一方取得写权，旧任务和旧代次提交均被拒，历史意见可追溯 |
| T9 真实故障 | 服务在事务中、提交后回执前、文件落盘后索引前退出，再执行同一操作 | 恢复后要么未生效、要么完整生效，不能只改一半。回执不重复移动基线 |
| T10 权限 | 游戏页面、CLI 请求采纳，换项目复用相同构建，输入与存档引用越界 | 拒绝越权、越界和跨项目读取，外部工具拿不到控制页凭证 |
| T11 导出 | 遇同名空目录、用户外部修改、临时区写满和改名后丢回执 | 原内容不动。已采纳与已导出分别显示。重试不会写坏已有目录 |
| T12 无前文接手 | 用 Codex、Claude Code 各做一轮，交换顺序再试。第二个会话只拿工程、指南、匹配 Kit 和授权待办 | 能重建上一版、读取未完项、独立续改并保住已确认行为。记录需要人代写代码或代跑检查的环节 |

### 8.4 怎样判断值得扩大投入

先邀请 5 位创作者各完成一局六条与两轮修改。用相同工程和预算对照纯文字转述与带现场的反馈，轮换先后顺序。以下是拟议目标，先报每局数据与失败原因。

- **首要体验指标**为成功完成连续六条的局数占全部开始试点局数，建议至少 4/5。并列报告首版启动失败、退出和错版数。
- **可靠性**逐项核对用户提交、实际入库、版本、原帧、被处理和最终状态。丢失、重试重复、错绑、未授权决定及原文件覆盖目标均为 0。
- **响应**分开测按键到界面响应、本地持久化、服务确认和证据可用。建议健康本机按键反馈 p95 ≤ 100 ms，服务确认 p95 ≤ 1 秒。另测真实资产启动、导出峰值、磁盘占用、后台验证前后帧时间和最慢值。不能拿合成测试推算玩家体验。
- **Agent 与创作者结果分开**。指派批次含失败、超时为分母，统计无需人工代查或代跑的成功交付比例。已有可玩首版项目为分母，统计连续两轮实际采纳且通过回归的比例。同步记录需重复描述次数、未解决项、每轮成本与耗时。

## 9. 本轮验证记录和复现

三条独立评审分别检查输入体验、证据与验证、事务与交付，再交换视角复核。另做浏览器存储与实际打包路径对照。下列实测使用隔离检出的 `0a2f2052` 源码及配套构建，Linux x86_64、Node 24.19.0、Chromium 154.0.8037.57。**模型、浏览器组件和真实游戏分开计数。**

| 实测 | 结果 | 结论边界 |
| --- | --- | --- |
| 现有试玩回归 | engine 与 Playground 所选文件共 683 项通过，0 失败、0 跳过。包含 V1 选集，不重复相加 | 覆盖已有模块，未启动完整 Studio |
| 跨源焦点与中文输入 | 父页捕获不到 M，普通标记按钮导致方向键 cancel。宿主处理专用键后两次按下加一次重复只生成两个标记，保焦按键直到物理松开。模拟中文组合选字时普通表单 3/3 提前提交，保护后 3/3 仅显式确认时提交一次 | 使用[真实输入宿主](../../packages/engine/src/browser/dedicated/worker-dom-host.ts#L239)和浏览器模拟组合事件。尚未验证操作系统输入法和游戏渲染帧 |
| 来源与单池所有权 | 未加锁的第二个 Worker 打开文件失败。Web Lock 方案 3/3 允许第二页在首个关闭后接手，读回第 2 步与反馈。换端口读到 0 个原档、0 个待发项，恢复原来源与配置后可读。同源换路径能看到同池文件，但旧版发件箱按部署分组 | 复用真实 [Worker](../../packages/engine/src/playtest/archive-worker.ts#L58) 和[发件箱](../../apps/playground/src/playtest-feedback-outbox.ts#L16)，载荷为夹具。证明必须固定来源与权限，未验证完整服务重启协议 |
| 录制类型对照 | 两种建档路径各 3 轮，每轮同帧 48 条。在运行时临时透传稳定 ID 后，同操作重试仍为 48，异文返回冲突。轻量档 3/3 报 `missing_asset`，完整资产夹具 3/3 成功导出。两组均能继续追加到第 2 步 | 仅验证将这两种建档方式接到完整导出接口的差别。48 条仅表示本次提交量，实际容量还需测量。真实 PCK、峰值和游戏掉帧未知 |
| 比较对照 | 6/6 组预期成立，包括后置判定、旧修订、同计划跨构建、错帧、多份采纳记录、合批失败与弱回归 | 使用真实归档、CLI 参数预检、比较器与合成帧。负例成功指观察到了预期问题 |
| 工程事务 | 20 轮两连接争领不同批次，每轮仅一个成功。20 次提交前强制退出均无部分变更，20 次提交后回执前退出均完整生效，重试不重复。旧评价页、旧租约、错目标及回退前代次均被拒 | 独立 Node SQLite WAL 模型，时钟、授权和构建为模拟。进程退出不等于整机断电，文件系统与数据库不共用事务 |
| 运行环境预检 | `validateSite` 拒绝可找到的缓存完整站点，实测为 4.6.1.stable，所需为 4.8.stable。另有 4.8 工具和模板，缺少已验证的匹配完整站点 | 本轮未构建完整 Web 站点，也未运行真实游戏或两个外部客户端。G0 是实施首项，T1–T12 不能标为已经完成 |

### 9.1 复验命令

在单独的干净检出中按[仓库开发说明](../../CONTRIBUTING.md)安装匹配依赖，并准备 Node 24、pnpm 10.11 和本机 Chromium。回归与下面的探测脚本均从仓库根运行。若检出纯代码基线，先把本文件复制到同一路径。

```bash
pnpm build
node --test packages/engine/test/playtest-*.test.mjs apps/playground/scripts/playtest-*.test.mjs
```

以下 Bash 命令提取本文折叠附录中的四个脚本，采用独占创建以避免覆盖已有文件。浏览器实验在随机回环端口启动临时站点，默认用 `/usr/bin/chromium`，可设置 `BROWSER_EXECUTABLE`。存储实验的稳定 ID 改动只注入内存打包结果。事务模型在自己的临时数据库上运行，故障注入只结束模型自行派生的测试子进程。测试目录保留输出便于检查。

```bash
set -euo pipefail
mkdir -p work
node --input-type=module <<'JS'
import { readFileSync,writeFileSync } from 'node:fs'
const doc=readFileSync('docs/design/studio-feedback-v2.zh-CN.md','utf8')
for(const name of ['input','store','compare','model']){
 const src=doc.split('<!-- probe:'+name+' -->\n```js\n')[1].split('\n```')[0]
 writeFileSync('studio-v2-'+name+'.mjs',src+'\n',{flag:'wx'})
}
JS
node --test studio-v2-compare.mjs
node studio-v2-input.mjs > work/input.json
NOLOCK=1 node studio-v2-store.mjs
for i in {1..3}; do
  node studio-v2-store.mjs
  ASSETS=1 node studio-v2-store.mjs
done
for i in {1..20}; do (cd work && node ../studio-v2-model.mjs); done
```

### 9.2 可复现实验附录

以下代码为评审实验，不能直接充当产品服务或发布程序。初始失败对照保留在实验中，修复落地后应将对应断言改为新行为。

<details>
<summary>跨来源按键、焦点与组合输入　·　input.mjs</summary>

<!-- probe:input -->
```js
import { chromium } from './apps/playground/node_modules/playwright/index.mjs'
import { build } from './apps/playground/node_modules/esbuild/lib/main.js'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
const dir='./packages/engine/dist/browser/dedicated/'
const bundle=(await build({entryPoints:[dir+'worker-dom-host.js'],bundle:true,write:false,platform:'browser',format:'esm'})).outputFiles[0].contents
const servers=[]
let studio,play,browser
async function serve(html){
 const s=createServer((req,res)=>{
  const js=req.url==='/host.js'
  res.writeHead(200,{'Content-Type':js?'text/javascript':'text/html','Cross-Origin-Opener-Policy':'same-origin','Cross-Origin-Embedder-Policy':'require-corp','Cross-Origin-Resource-Policy':'cross-origin'})
  res.end(js?bundle:html())
 })
 await new Promise(ok=>s.listen(0,'127.0.0.1',ok))
 servers.push(s)
 return 'http://127.0.0.1:'+s.address().port
}
try{
 studio=await serve(()=>`<!doctype html><meta charset="utf-8"><iframe id="f" src="${play}" width="420" height="230" sandbox="allow-scripts allow-same-origin allow-pointer-lock allow-downloads allow-popups"></iframe>
 <button id="normal">普通标记</button><button id="keep">不抢焦点</button><form><input id="comment" type="text"><button type="submit">发</button></form>
 <script>
 window.metrics={parentKeys:[],marks:0,safePress:0,ordinaryPress:0}
 const frame=document.querySelector('iframe')
 addEventListener('keydown',e=>metrics.parentKeys.push(e.code),true)
 addEventListener('message',e=>{
  if(e.origin==='${play}'&&e.source===frame.contentWindow&&e.data?.op==='mark'&&e.data?.run==='v12'&&e.data?.capture===17)metrics.marks++
 })
 window.ime=[]
 window.submits=[]
 comment.form.addEventListener('submit',e=>{e.preventDefault(); submits.push(ime.length)})
 if(location.search==='?protect')comment.addEventListener('keydown',e=>{
 if(e.code==='Enter'&&e.isComposing)e.preventDefault()
 })
 for(const ev of ['keydown','keyup','compositionstart','compositionupdate','compositionend','input'])comment.addEventListener(ev,e=>ime.push([ev,e.code ?? null,e.isComposing ?? null,e.isTrusted,comment.value]))
 keep.addEventListener('mousedown',e=>{if(e.button===0 && document.activeElement===frame)e.preventDefault()})
 keep.onclick=()=>metrics.safePress++
 normal.onclick=()=>metrics.ordinaryPress++
 </script>`)
 play=await serve(()=>`<!doctype html><canvas width="400" height="200"></canvas><script type="module">
 import {createInputHost} from '/host.js'
 const canvas=document.querySelector('canvas')
 window.stats={bridge:false,physical:[],gameKeys:[],focus:[],seen:[]}
 const s=window.stats
 const host=createInputHost({canvas,geometry:{width:400,height:200,epoch:1,dpr:1},
    sendPhysicalInput:b=>s.physical.push(...b.samples.map(e=>e.control+':'+e.phase)),
    requestEditorFocus:()=>{},
    sendState:d=>{if('focused' in d)s.focus.push(d.focused)},
    sendInput:p=>{if(p.event==='keydown'||p.event==='keyup')s.gameKeys.push(p.fields.code+':'+p.event)}
 })
 host.physicalInput.begin(1)
 host.physicalInput.activate(1,17,{keys:{ArrowRight:'right'},canvasPointers:false})
 for(const key of ['keydown','keyup'])window.addEventListener(key,e=>{
   s.seen.push([e.code,key,e.repeat,e.isTrusted])
   if(!s.bridge || !e.isTrusted || e.isComposing || e.code!=='KeyM' || e.target!==canvas)return
   e.stopImmediatePropagation()
   e.preventDefault()
   if(e.type==='keydown'&&!e.repeat)parent.postMessage({op:'mark',run:'v12',capture:17},'${studio}')
 },true)
 window.ready=true
 </script>`)
 browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||'/usr/bin/chromium'})
 let output={chromium:browser.version(),node:process.version,runs:[]}
 for(let trial=1;trial<=6;trial++){
  const p=await browser.newPage()
  p.on('pageerror',e=>console.error(e))
  await p.goto(studio+(trial%2===1?'':'?protect'))
  const f=p.frames().find(f=>f.url().startsWith(play))
  await f.waitForFunction(()=>window.ready,{timeout:4000})
  const canvas=f.locator('canvas')
  await canvas.click()
  let states=[]
  const state=async tag=>{
    const parent=await p.evaluate(()=>({...metrics,target:document.activeElement.tagName}))
    const game=await f.evaluate(()=>({physical:stats.physical,gameKeys:stats.gameKeys,focus:stats.focus,focused:document.hasFocus()&&document.activeElement.tagName==='CANVAS'}))
    const res={tag,...parent,...game}
    states.push(res);return res
  }
  await p.keyboard.down('ArrowRight')
  await p.keyboard.press('m')
  const base=await state('parent-only')
  assert.equal(base.parentKeys.length,0)
  assert.deepEqual(base.gameKeys,['KeyM:keydown','KeyM:keyup'])
  await p.locator('#normal').click()
  const blur=await state('normal-click')
  assert.deepEqual(blur.physical,['ArrowRight:down','ArrowRight:cancel'])
  await p.keyboard.up('ArrowRight')
  await canvas.click()
  await f.evaluate(()=>{stats.bridge=true;stats.gameKeys=[];stats.physical=[];stats.seen=[]})
  await p.keyboard.down('ArrowRight')
  await p.keyboard.down('m')
  await p.keyboard.down('m')
  await p.keyboard.up('m')
  await p.keyboard.press('m')
  await p.waitForFunction(()=>metrics.marks===2,null,{timeout:3000})
  await p.locator('#keep').click()
  const safe=await state('bridge+guarded-click')
  assert.equal(safe.marks,2)
  assert.equal(safe.safePress,1)
  assert.equal(safe.focused,true)
  assert.deepEqual(safe.gameKeys,[])
  assert.deepEqual(safe.physical,['ArrowRight:down'])
  await p.keyboard.up('ArrowRight')
  assert.deepEqual((await state('physical-release')).physical,['ArrowRight:down','ArrowRight:up'])
  await p.keyboard.down('ArrowRight')
  await p.locator('#comment').click()
  await p.keyboard.up('ArrowRight')
  const cdp=await p.context().newCDPSession(p)
  await cdp.send('Input.imeSetComposition',{text:'平台',selectionStart:2,selectionEnd:2})
  await p.keyboard.press('Enter')
  const first=await p.evaluate(()=>submits.length)
  if(await p.evaluate(()=>ime.every(e=>e[0]!=='compositionend')))await cdp.send('Input.insertText',{text:'平台'})
  await p.keyboard.press('Enter')
  await cdp.detach()
  const typing=await state('typing')
  assert.deepEqual(typing.physical,['ArrowRight:down','ArrowRight:up','ArrowRight:down','ArrowRight:cancel'])
  assert.equal(typing.marks,2)
  assert.deepEqual(typing.gameKeys,[])
  const final=await p.evaluate(()=>submits.length)
  const protectedMode=trial%2===0
  assert.equal(first,protectedMode?0:1)
  assert.equal(final,first+1)
  output.runs.push({trial,protectedMode,first,final,ime:await p.evaluate(()=>ime),typing})
  await p.close()
 }
 console.log(JSON.stringify(output,null,2))
}finally{
 await browser?.close()
 for(const s of servers)s.close()
}
```

</details>

<details>
<summary>浏览器来源、写入权、归档与资产　·　store.mjs</summary>

<!-- probe:store -->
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
const inject=process.env.ASSETS==='1'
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
if(inject){
let browser
try {
browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE||'/usr/bin/chromium',headless:true})
const page=await browser.newPage()
page.on('pageerror',e=>console.error(e));page.on('console',m=>{if(m.type()=='error')console.log(m.text())})
await page.goto('http://127.0.0.1:'+s.address().port)
const run=async(mode)=>page.evaluate(async({header,assets,frames,mode})=>{
 const {BrowserPlaytestStore}=await import('/store.js')
 const w=new BrowserPlaytestStore(new Worker('/worker.js',{type:'module'}))
 try {
 const {id}=await w.create(header,mode==='player'?JSON.stringify({purpose:'playtest-feedback'}):'{}')
 if(mode==='player')await w.completeRecording()
 else{
 for(const a of assets) await w.putAsset({...a,bytes:Uint8Array.from(a.bytes)})
 await w.completeBuild()}
 const path='original'
 const lease=await w.claimCapture(id,{generation:1,captureId:1,runId:header.recordingRun.runId,requestedPath:path,cut:0,destination:path})
 const add=i=>w.append(path,[frames[i-1]],id,0,lease)
 await add(1)
 const target=await w.frameTarget(id,{timeline:path,step:1})
 const note=(i,key=crypto.randomUUID())=>w.addFeedback(id,target,'意见 '+i,undefined,key)
 const keys=Array.from({length:48},()=>crypto.randomUUID())
 const ops=await Promise.allSettled(keys.map((key,i)=>note(i,key)))
 let rejected=ops.map((v,i)=>v.status==='rejected'?[i,v.reason.code]:null).filter(Boolean)
 const accepted=ops.length-rejected.length
 for(const [i] of rejected)await note(i,keys[i])
 const retry=await note(0,keys[0])
 const conflict=await note(99,keys[0]).then(()=>true,e=>e.code)
 const outcome=await w.exportLiveSnapshot(id,{timeline:path,firstCaptureStep:1}).then(x=>({ok:true,bytes:x.file.size}),e=>({ok:false,reason:e.message,code:e.code}))
 await add(2)
 const through=(await w.summary()).paths[0].through
 let count=0,cursor=null
 do{ const r=await w.feedbackAt(id,path,1,cursor); count+=r.items.length;cursor=r.next }while(cursor!==null)
 await w.finish(path,'complete',id,0,lease,2)
 return {mode,accepted,rejected:rejected.length,codes:[...new Set(rejected.map(v=>v[1]))],conflict,count,outcome,through}
 } finally{w.close()}
},{header:archive.header,assets,mode,frames:[frame(1),frame(2)]})
for(const mode of ['player','full']){
 const result=await run(mode);console.log(JSON.stringify(result))
 if(mode==='player') assert.equal(result.outcome.code,'missing_asset')
 assert.equal(result.count,48);assert.equal(result.conflict,'feedback_conflict');assert.equal(result.through,2);assert.equal(result.outcome.ok,mode==='full')
}
} finally {await browser?.close();s.close()}

}else{
files['/outbox.js']=['text/javascript',(await build({entryPoints:['apps/playground/src/playtest-feedback-outbox.ts'],bundle:true,write:false,format:'esm',platform:'browser'})).outputFiles[0].contents]
files['/p1/']=files['/'];files['/p2/']=files['/']
const t=createServer(s.listeners('request')[0]);await new Promise(r=>t.listen(0,'127.0.0.1',r))
const port=s.address().port
const base='http://127.0.0.1:'+port
const profile='work/profile-'+crypto.randomUUID()
const launch=()=>chromium.launchPersistentContext(profile,{executablePath:process.env.BROWSER_EXECUTABLE||'/usr/bin/chromium',headless:true})
const opts={header:archive.header,assets,f:frame(1)}
async function open(origin,dir='/p1/'){
 const page=await browser.newPage(); await page.goto(origin+dir)
 await page.evaluate(async h=>{
  globalThis.acquire=()=>new Promise(resolve=>{
   navigator.locks.request('godotai.playtest.owner',{mode:'exclusive',ifAvailable:true},async lock=>{
    resolve(Boolean(lock))
    if(lock) await new Promise(r=>globalThis.release=r)
   })
  })
  globalThis.H=h
  globalThis.outbox=await import('/outbox.js')
  globalThis.store=async()=>{
   const {BrowserPlaytestStore}=await import('/store.js')
   globalThis.w=new BrowserPlaytestStore(new Worker('/worker.js',{type:'module'}))
   return w
  }
 },archive.header)
 return page
}
const info=p=>p.evaluate(async()=>{
 const current=(await outbox.pendingFeedback(H)).length
 const other=(await outbox.otherFeedbackVersions(H)).length
 let files=[],error=''
 try{files=await (await store()).list()}catch(e){error=String(e)}
 return {current,other,files,error}
})
let browser
try {
 browser=await launch()
 const a=await open(base)
 assert.equal(await a.evaluate(()=>acquire()),true)
 const {id,fid}=await a.evaluate(async({header,assets,f})=>{
  const w=await store()
  const {id}=await w.create(header,'{}')
  for(const a of assets) await w.putAsset({...a,bytes:Uint8Array.from(a.bytes)})
  await w.completeBuild()
  const path='original', lease=await w.claimCapture(id,{generation:1,captureId:1,runId:header.recordingRun.runId,requestedPath:path,cut:0,destination:path})
  await w.append(path,[f],id,0,lease)
  const target=await w.frameTarget(id,{timeline:path,step:1})
  const note=await w.addFeedback(id,target,'测试意见')
  const item=await outbox.prepareFeedback(header,id,{file:new File(['dummy'],'pending'),feedback:note,range:{last:1},recordingRunId:header.recordingRun.runId})
  await outbox.saveFeedback(item)
  globalThis.lease=lease
  return {id,fid:note.feedbackId}
 },opts)
 const b=await open(base)
 if(process.env.NOLOCK==='1') {
  const fail=await info(b)
  console.log('second unguarded worker',fail)
  assert.match(fail.error,/Access Handle|createSyncAccessHandle/)
  await b.close()
  assert.equal(await a.evaluate(async({id,f})=>(await w.append('original',[f],id,0,lease)).through,{id,f:frame(2)}),2)
  await a.close()
 }else{
 assert.equal(await b.evaluate(()=>acquire()),false);console.log('reader blocked before init',await b.evaluate(async()=>(await outbox.pendingFeedback(H)).length))
 const after=await a.evaluate(async({id,f})=>(await w.append('original',[f],id,0,lease)).through,{id,f:frame(2)})
 console.log('first writer still live',after)
 await a.close()
 assert.equal(await b.evaluate(()=>acquire()),true)
 const takeover=await info(b)
 console.log('owner passed',takeover)
 assert.equal(takeover.error,'')
 assert(takeover.files.includes(id))
 const old=await b.evaluate(async({id})=>(await w.reopen(id)).paths[0].through,{id})
 assert.equal(old,2);await b.close()
 }
 const c=await open('http://127.0.0.1:'+t.address().port)
 const diff=await info(c);console.log('diffPort',diff);await c.close()
 await browser.close()
 await new Promise(r=>s.close(r))
 await new Promise(r=>s.listen(port,'127.0.0.1',r))
 browser=await launch()
 const d=await open(base,'/p2/')
 const dir=await info(d);console.log('same origin different path',dir);await d.close()
 const e=await open(base)
 const restored=await info(e);console.log('restarted same port same path',restored)
 const actual=await e.evaluate(async({id})=>{
  const summary=await w.reopen(id)
  return {head:summary.paths[0].through,fid:(await w.feedbackAt(id,'original',1,null)).items[0].feedbackId}
 },{id})
 console.log('recovered',actual)
 assert.deepEqual(actual,{head:2,fid})
 assert.equal(diff.current,0);assert.equal(diff.files.length,0)
 assert.equal(dir.current,0);assert.equal(dir.other,1)
 assert.equal(restored.current,1);assert(restored.files.includes(id))
} finally {await browser?.close();s.close();t.close()}

}
```

</details>

<details>
<summary>反馈定位、比较边界与报告身份　·　compare.mjs</summary>

<!-- probe:compare -->
```js
// Run from a built 0a2f2052 checkout with Node 24.
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'
const load = src => import(pathToFileURL(src))
const {createPortableFixture,frame} = await load('packages/engine/test/fixtures/portable-record.mjs')
const {adaptPlaytestDatabase} = await load('scripts/playtest-sqlite.mjs')
const {PlaytestArchive} = await load('packages/engine/dist/playtest/archive.js')
const {PlaytestCandidateComparison} = await load('packages/engine/dist/playtest/session.js')
const {candidateFeedback,candidatePlan,readCandidateAdoption} = await load('apps/playground/src/playtest-candidate.ts')
const {verifyPlaytest} = await load('scripts/playtest-run.mjs')
const db = () => adaptPlaytestDatabase(new DatabaseSync(':memory:'))
const path = 'original'
const source = await createPortableFixture(db(),7)
source.append(path,Array.from({length:9},(_,i)=>frame(i+1)))
source.finish(path,'complete')
const at = step => source.frameTarget(path,step).frameId
const add = (step,text,id)=>source.addFeedback(path,step,text,at(step),id)
const a = add(3,'fix','F2-r1'), b=add(3,'preserve','F3-r1'), c=add(3,'fix','F2-r2'), d=add(4,'fix','F2-r3')
const clip = async ({step,frameId,feedbackId},end=6,prefix=true,scope='single') => {
  const dest=db()
  await source.extractClip(dest,path,2,end,{feedbackTarget:{step,frameId,feedbackId},feedbackScope:scope,replayPrefix:prefix})
  const view=PlaytestArchive.open(dest)
  await view.validatePortable()
  return view
}
const options={assertion:'reached',mode:'repair',preserveThrough:2,checks:[{at:'last',field:'/store/count',equals:7}]}
const plan = async (view,ref,overrides={})=>{
  const end=view.paths()[0].through
  const note=await candidateFeedback(cursor=>view.feedbackAt(path,ref.step,cursor),ref.feedbackId)
  return candidatePlan(view.header,path,end,view.frameTarget(path,end).frameId,await view.timelineDigest(path,end),
    {...options,targetStep:end,feedbackStep:ref.step,feedbackId:ref.feedbackId,...overrides},note)
}
test('3rd step mark, 6th step verdict, 9th step snapshot',async()=>{
  const view=await clip(a)
  assert.equal(view.replayStartFor(path),0)
  assert.deepEqual(view.feedbackAt(path,3,null).items.map(x=>x.feedbackId),[a.feedbackId])
  assert.equal(view.feedbackAt(path,4,null).items.length,0)
  const result=await plan(view,a)
  assert.equal(result.feedback.frameId,at(3))
  assert.equal(result.frameId,at(6))
  assert.equal(result.checks[0].at,6)
  assert.notEqual(result.sourceTimelineSha256,await source.timelineDigest(path,6))
  const noPrefix=await clip(a,6,false)
  assert.ok(noPrefix.replayStartFor(path)>0)
  const verify=(view,args)=>verifyPlaytest(view,'',{candidate:'none',assertion:'reached',feedbackId:a.feedbackId,...args})
  await assert.rejects(verify(noPrefix,{step:6}),/complete playtest prefix/)
  await assert.rejects(verify(view,{}),/验证末步/)
  await assert.rejects(verify(source,{step:6}),/full source timeline/)
  await assert.rejects(clip({...a,frameId:at(4)}))
  await assert.rejects(clip({...a,step:4}))
  await assert.rejects(clip(d,3))
})
test('multiple revisions need business checks independent of archive identity',async()=>{
  const view=await clip(a,6,true,'window')
  await assert.rejects(plan(view,b),/编号/)
  const first=await plan(view,a)
  const timeline=await source.timelineDigest(path,9)
  const stale=await plan(source,a), same=await plan(source,c), later=await plan(source,d)
  assert.equal(stale.feedback.textSha256,same.feedback.textSha256)
  assert.notEqual(stale.planSha256,same.planSha256)
  assert.notEqual(same.planSha256,later.planSha256)
  source.updateFeedback(path,3,'changed',a.feedbackId,at(3))
  assert.equal(await source.timelineDigest(path,9),timeline)
  assert.notEqual((await plan(source,a)).planSha256,stale.planSha256)
  assert.equal((await plan(view,a)).planSha256,first.planSha256)
  assert.equal((await plan(source,c)).planSha256,same.planSha256)
})
const verdict=(target='jump',mode='repair',changed=['jump','reward'],score=2,expected=2)=>{
  const comparison=new PlaytestCandidateComparison(target,2,mode,
    mode==='repair'?[{at:6,field:'/store/score',equals:expected}]:undefined)
  const state=(step,candidate)=>({store:{score:step>=6?(candidate?score:1):0},
    assertions:{jump:step>=6&&candidate&&changed.includes('jump'),reward:step>=6&&candidate&&changed.includes('reward'),idle:true},native:{}})
  const base=state(0,false)
  comparison.compareInitial(base,base)
  for(let i=1;i<=6;i++){
    comparison.expect([{...frame(i),...state(i,false)}])
    comparison.receive({...frame(i),...state(i,true)})
  }
  return comparison.report(6,6)
}
test('single-target conflict and weak regression',()=>{
  assert.equal(verdict('jump','repair',['jump']).outcome,'verified')
  assert.equal(verdict('reward','repair',['reward']).outcome,'verified')
  assert.equal(verdict('jump').failure,'non-target-assertion-changed')
  assert.equal(verdict('reward').failure,'non-target-assertion-changed')
  assert.equal(verdict('idle','regression',[],99).outcome,'verified')
  assert.equal(verdict('idle','repair',[],1,1).failure,'original-checks-already-met')
  assert.equal(verdict('idle','repair',[],99,2).failure,'candidate-checks-not-met')
})
test('adoption reader requires a single report',async()=>{
  const report={kind:'saved-candidate',data:{}}
  await assert.rejects(readCandidateAdoption(()=>({items:[report,report],next:null}),source.header),/多个/)
})

test('the comparison plan identifies the source, not a specific candidate', async () => {
  const view=await clip(c), p=await plan(view,c)
  const {buildKey,artifactId,releaseId}=view.header
  const sourceRef={path:p.localTimeline,sourceTimeline:p.sourceTimeline,frameId:p.frameId,feedbackId:c.feedbackId,
    buildKey,artifactId,releaseId,sha256:p.sourceTimelineSha256,digestThrough:p.targetStep}
  const reportFor=(id)=>({kind:'saved-candidate',data:{...options,outcome:'verified',passed:true,source:sourceRef,plan:p,
     runId:'candidate-'+id,buildKey:id.repeat(64),artifactId:id.repeat(64),releaseId}})
  for(const id of ['2','3']){
    const item=reportFor(id), build={...item.data,recordingRun:{runId:item.data.runId}}
    assert.equal((await readCandidateAdoption(()=>({items:[item],next:null}),build)).feedbackId,c.feedbackId)
    await assert.rejects(readCandidateAdoption(()=>({items:[item],next:null}),{...build,artifactId:'4'.repeat(64)}),/构建/)
  }
})
test('changed earlier frame ID is rejected after looking up original target, not by plan digest alone', async()=>{
  const note=await candidateFeedback(cursor=>source.feedbackAt(path,c.step,cursor),c.feedbackId)
  const wrong={...note,frameId:at(4)}
  const end=9, criteria={...options,targetStep:end,feedbackId:c.feedbackId,feedbackStep:3}
  const full=await candidatePlan(source.header,path,end,at(end),await source.timelineDigest(path,end),criteria,wrong)
  assert.equal(full.feedback.frameId,at(4))
  assert.throws(()=>source.feedbackById(path,c.feedbackId,wrong))
  const bounded=await clip(c,end)
  await assert.rejects(candidatePlan(bounded.header,path,end,at(end),await bounded.timelineDigest(path,end),criteria,wrong),/反馈与核验帧/)
})
```

</details>

<details>
<summary>单写者、批次和裁决事务故障注入　·　model.mjs</summary>

<!-- probe:model -->
```js
/* Node 24+. Service model: isolated project db, trusted inputs, simulated clock.
   Run node model.mjs. The negative controls exercise deliberately omitted checks.
   Not an implementation of Studio, capability checks, or filesystem operations. */
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync} from 'node:fs'
import {resolve} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {Worker,isMainThread,parentPort,workerData} from 'node:worker_threads'
import {once} from 'node:events'
import assert from 'node:assert/strict'
const child = process.argv[2] === 'crash' && process.argv[5]
const path = isMainThread ? child ? process.argv[3] : resolve(mkdtempSync('./run-'),'project.sqlite') : workerData.path
const db=new DatabaseSync(path)
db.exec('PRAGMA busy_timeout=5000;PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;')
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
if(!isMainThread){
 parentPort.postMessage('ready');await once(parentPort,'message')
 try{parentPort.postMessage(op(...workerData.args))}catch(e){parentPort.postMessage(e.message)}
}else if(child){
 op(...JSON.parse(process.argv[4]))
}else{
 db.exec(`
 CREATE TABLE p(ver,gen,epoch,writer,expiry,members,candidate,target,votes,review);
 INSERT INTO p VALUES(12,9,0,null,0,'[]',null,null,'{}',0);
 CREATE TABLE f(id INTEGER PRIMARY KEY,rev,state,resolvedAt);
 INSERT INTO f VALUES(1,1,'open',null),(2,1,'open',null),(3,1,'open',null),(4,1,'open',null),(5,1,'open',null),(6,1,'open',null);
 CREATE TABLE receipt(actor,key,data,result,PRIMARY KEY(actor,key));
 CREATE TABLE ev(seq INTEGER PRIMARY KEY AUTOINCREMENT,actor,request);
 `)
 reject('stale member','A','bad','claim',12,9,[[1,1],[2,7]],1)
 reject('duplicate member','A','bad','claim',12,9,[[1,1],[1,1]],1)
 const requests=[batch('A',[1,2]),batch('B',[3,4])]
 const workers=requests.map(args=>new Worker(new URL(import.meta.url),{workerData:{args,path}}))
 await Promise.all(workers.map(w=>once(w,'message')))
 const results=workers.map(w=>once(w,'message'));workers.forEach(w=>w.postMessage('start'))
 const race=(await Promise.all(results)).flat()
 assert.deepEqual(race.slice().sort(),[1,'busy']);const first=race.indexOf(1),winner=requests[first]
 assert.equal(op(...winner),1)
 reject('op key conflict',winner[0],'start','claim',12,9,revs([6]),1)
 console.log('Atomic disjoint race, stale/duplicate member, receipt retry & key collision:',race)
 reject('lost lease',winner[0],'sub','submit',1,11,'r13')
 const next=op('C','c1','claim',12,9,revs([1,2,3]),11)
 assert.equal(next,2)
 const before=state();assert.equal(op(...winner),1);assert.equal(state(),before)
 reject('lost lease',winner[0],'sub','submit',1,12,'r13')
 op('U','e','edit',2,1)
 reject('lost lease','C','sub','submit',2,13,'r13')
 const third=op('C','c2','claim',12,9,[[1,1],[2,2],[3,1],[4,1]],13)
 const c=op('C','s2','submit',third,14,'x',13)
 reject('occupied','A','c','claim',12,9,revs([5]),15)
 op('U','e2','withdraw',4,1)
 reject('stale review','U','bad','adopt',c,0,9,13)
 console.log('Expiry boundary, old receipt, replaced writer, edit, single slot, withdrawal passed')
 const group=[[1,1],[2,2],[3,1],[5,1]]
 const again=k=>op('C','s'+k,'submit',op('C','c'+k,'claim',12,9,group,15),16,'same',13)
 const parked=again(3)
 op('U','park','park',parked,0)
 const live=again(4)
 reject('stale review','U','bad','adopt',parked,0,9,13)
 op('U','r1','rate',live,0,1,'yes');op('U','r2','rate',live,1,2,'yes')
 op('U','r3','rate',live,2,3,'yes')
 const old=project()
 op('U','r4','rate',live,3,2,'more')
 const current=project()
 assert.ok(old.members===current.members && old.gen===current.gen && old.candidate===current.candidate && old.votes!==current.votes)
 reject('stale review','U','ad','adopt',live,3,9,13)
 console.log('Stale confirmation passes member+gen+candidate preconditions; review sequence prevents it')
 reject('wrong target','U','wrong','adopt',live,4,9,15)
 const accept=['U','ad','adopt',live,4,9,13], snapshot=state()
 const killAt=phase=>spawnSync(process.execPath,[fileURLToPath(import.meta.url),'crash',path,json(accept),phase])
 const killed=killAt('mid')
 assert.equal(killed.signal,'SIGKILL');assert.equal(state(),snapshot)
 assert.equal(killAt('committed').signal,'SIGKILL');const done=state();op(...accept);assert.equal(done,state())
 assert.deepEqual([1,2,3,4,5,6].map(i=>[item(i).state,item(i).rev]),[['done',1],['open',3],['done',1],['gone',2],['open',1],['open',1]])
 console.log('SIGKILL before/after COMMIT atomic; adoption receipt replay stable; two done, one revised, one unrated, one withdrawn, one unrelated')
 assert.equal(project().gen,10);assert.equal(project().ver,13)
 const pending=op('D','c','claim',13,10,revs([5]),25)
 op('U','rb','rollback',10,12)
 assert.equal(project().ver,12);assert.equal(project().gen,11)
 assert.equal(item(1).state,'recheck');assert.equal(item(4).state,'gone')
 reject('lost lease','D','s','submit',pending,26,'x')
 reject('stale base','A','aa','claim',12,9,revs([5]),28)
 const restored=state();assert.equal(op(...accept),true);assert.equal(state(),restored)
 const events=rows('SELECT * FROM ev').length
 assert.equal(events,18);assert.equal(events,rows('SELECT * FROM receipt').length)
 assert.equal(get('PRAGMA integrity_check').integrity_check,'ok')
 console.log('ABA rejected; acceptance replay after rollback unchanged; # events == receipts:',events)
}
db.close()
```

</details>

---

[长期产品定位](../product-strategy.zh-CN.md) · [引擎与平台边界](../engine-goals.zh-CN.md) · [试玩归档](../playtest.zh-CN.md) · [Agent Kit](../../scripts/agent-kit/README.md) · [V1 原始方案](studio-feedback-v1.zh-CN.md)
