# Studio 项目接口

时间戳以毫秒表示。项目服务固定一个工程。浏览器通过同源模块 `/api.js` 的命名导出 `call(q)` 发请求并直接取得响应对象，出错抛出 Error（含 code）。在持有归档锁时以命名导出 `bindCapture(runtime)` 获取 grant，命名导出 `upload(file, notes, grant)` 上传归档及其批注，notes 是 [{feedbackId,revisionId,noteId,anchor,text}]，返回 {saved:[noteId,...]}。API 由服务提供。浏览器端写调用使用 UUID 作为 opId，首次发出后不改。

## 项目和事务

外部命令见 [使用指南](README.md)。浏览器和 CLI 都经 `StudioProject.call(principal,q)` 鉴权分流。账本只做同步事务。浏览器使用 creator，CLI 使用独立 agent，service 仅供本机服务内部调用。调用方不能自报角色或验证结果。

- `status` 返回 projectId、historyId、versionId、generation、cursor、batch、proposal、versions。项目层补充 projectPath、cli、kitId、changedFiles 和上次检查原目录的 dirty、externalChanges、externalDigest 或 importError。`inspect:true` 才主动重新比对原目录和 importedVersion。
- `list` 接受可选的 open 布尔值，一次返回全部匹配的 items 和同事务的版本、代次与游标。每个工具仅在服务内存中保留最近一次列表的编号与修订引用。撤权或重启后重列。`show` 传 number 或 feedbackId。创作者可指定 revisionId 查旧修订。Agent 只能查看当前可见修订。
- cursor 是项目变更计数。轮询 status 时如发现计数变化，重新读取当前列表。
- 写入使用调用者独立的 opId。相同编号只能重投相同请求。`operation` 查询原结果，outcome 为 unknown、pending、busy、applied 或 rejected。busy 可原样重试，pending 等待确认。applied 记录当时结果，stillCurrent 和 current 帮助判断是否过期。冲突后重读再作决定。
- `Ledger.call(principal,q,completion)` 的可选第三参只由服务提供。验证和导入先登记 pending，完成时用原请求和服务生成的 action 或 error 一起提交。重启把未完成的验证标为 interrupted 并释放写权。导出和授权使用同一张回执表。

比较失败时，CLI 错误的 `detail` 与同一操作的 `rejected.detail` 一致。有比较器原因时附当前反馈短号 `number` 和 `failure`。`verification` 为工具结论，`mismatch` 仅列候选检查不符的零基索引。仅 `preserved-prefix-changed` 附 `preserveThrough`、`firstDifference`（均可为 0）及可用的 `firstDifferenceDetail`（path、beforeFound、afterFound，不含值）。若 `failure` 为 `non-target-assertion-changed` 且比较器提供了位置，`firstAssertionMismatch` 仅含首个变化步 `step` 及该步按原顺序排列的前五个断言名 `names`，不含值。保护范围内的差异仍优先报告 `preserved-prefix-changed`。工程级回归失败保留 `tests` 明细。

## 反馈和采纳

1. 创作者 `add` 提供 feedbackId、revisionId、text、sourceVersion。局部反馈另带 anchor 和 noteId，全局意见不带现场。标识使用小写 UUID，number 为工程内短号。每次编辑生成新修订。同一位置沿用 noteId 和原始 noteRevisionId，文字更新不会触发重传。同处新增意见时，anchor.source 可引用已验证现场的 feedbackId 和 revisionId。服务核对录制和帧后复用原 evidence，新意见使用独立 noteId，导出片段时仅在临时副本上写入新批注。换帧创建新批注。edit、withdraw、restore、resolve 传原 head 和 impact，resolve 另带 generation。
2. Agent `claim` 传 numbers。按最近一次列表核对 versionId、generation 及成员的 revisionId 和 head。领取成功后返回 workspace 和批次。CLI 自动为 renew、release、clarify、verify、submit 填写 batchId 和 epoch。clarify 额外指定反馈和 question，释放整批。创作者页将原文、问题和答复合成完整正文，用 edit 提交同一条反馈的新修订。撤销授权也释放对应批次。
3. `verify` 的 plan 必须覆盖所有成员，CLI 将短号映射到所领修订。服务校验已采纳工程的用例、数据和断言，在冻结目录运行验证。同批同时只运行一个验证，重复的同一操作可查回执，其他验证返回 busy。重验时旧证明失效。submit 核对当前 verificationId、租约和工作副本摘要。只有验证通过才能生成提案。
4. 创作者 rate、adopt、reject、park 携带 proposalId、targetVersion、generation 和 reviewSeq。rate 增加 feedbackId、rating（yes、more 或 null）及可选 note。报告的 items 包含各项检查的步号、字段、原值和验证结果。已有检查改动预期时，testChanges 列出新旧值，计划顶层可选的 testChangeSummary（去掉首尾空白后 1 至 240 字）仅在存在变更时随本次报告展示，采纳须由 creator 明确传 acceptTestChanges=true。有评价或备注时才更新该意见的 lastReview，未评价的处置只进入提案历史，原反馈修订及证据保持不变。rollback 要核对 generation、目标版本及其代次和当前 impact。history 指定 feedbackId 时只返回该意见的 revisions 和 reviews。reviews 按已结束提案的入账顺序返回 {revisionId,targetVersion,decision,rating,note}，按成员 revisionId 归属，缺失的评价与备注为 null。不能从 lastReview 推断当前修订已被评价。未指定 feedbackId 时返回工程的 versions 和 proposals。
5. `permissions` 和 `authorize` 由控制页管理工具访问。import 使用 generation 和刚检查的 externalDigest 生成无反馈成员的待验收提案。export 传 versionId、generation 和绝对路径 destination，仅发布到不存在的目录。发布中断时保留交付意图，完成并登记回执后移除。

### 交接与验证

- `lastReview.revisionId` 属于那次评价的成员。与当前 `revisionId` 不相同时，备注仅用于理解历史。具体历史仍由创作者查看。
- `feedback show N --clip` 的 `clip.first` 和 `clip.through` 是片段可查看的原时间线闭区间。前者来自导出的片段，后者来自重演确认。执行所需前缀不扩大查看范围。repair 检查可以取第 0 步初始值和前缀中的原始值。
- 验证先检查整批计划，再运行工程测试。直接取证需同一基线，目标步在标记与已送达末步之间。校验原合同的 target 断言。显式 steps 则以当轮重录的合同和范围为准。候选合同从必跑的 jump 归档读取，沿用引擎的兼容判断，不重复启动候选。人工项仍需理由与完整回归。
- 项目初版由服务子进程直接编译。验证或导入成功时，在清理临时归档前从 jump 提取同一份固定构建，校验身份并先写清单，再登记版本。只有账本登记的版本才能读取构建，提交才形成 Agent 提案。回执不携带构建文件。已录制版本缺失清单时拒绝重建。

## Studio 浏览器运行接口

页面以 `import {startStudioRuntime,recoverStudioRecording,startStudioReplay} from '/runtime.js'` 加载。项目服务同源提供 `/playtest-archive.worker.js`、`/playtest-sqlite.wasm` 和每个版本的 playerBase，含 launch.json、packs 与原始 project.json。launch.previewBase 指向独立的回环预览源，只开放 Kit 的运行文件。builds 下按摘要保存工程和单 PCK，最后按版本发布固定清单。每次启动重新分配预览来源。

- `await startStudioRuntime({container,playerBase,versionId,projectId,record,onStatus})` 每次独立启动。record 为布尔值。候选传 false，不打开归档池，不读取主运行存档。onStatus 可省略，收到与 status() 一致的对象。
- 录制实例的内部 `cover(covered)` 通过 capture-presentation 请求对已暂停录制的绘制短时限频或解除，默认不启用。仅在已暂停且已落盘后申请。它不改变暂停、续录或归档语义。
- 同步 `status()` 返回 {projectId,versionId,runId,artifactId,buildKey,releaseId,recording,paused,received,committed,recordingId?,archiveId?,captureId?,error?}，步号与 captureId 为数字。同步 `mark()` 在录制时返回 {...status,timeline:'original',step,precision:'near'}，否则 null。step=0 不替换为未来帧，按需重新定位。保焦标记按钮由 UI 处理。
- `await readFrame(mark)` 返回原始帧及 frameId。已提交帧与时间轴可在在线备份期间并发读取。未提交标记等待指定步落盘。`await snapshot()` 返回 {...status,file:File,through,frameId}，范围取自副本实际末帧。Studio 使用 `completeRecording()` 和 `exportRecordingSnapshot()`，内部档只含工程、录制与第 0 步的 studio-recording 身份。普通下载仍须满足完整档校验。
- `await pause()`、`await resume()` 用于录制暂停和恢复，`focus()` 尝试聚焦预览，`await end()` 停录保留档案，`await close()` 关闭运行及释放 Web Lock。即使停录或关闭报告中断，最近一局仍保留已提交的非空前缀。刷新后可单独 `await recoverStudioRecording(mark)` 取得旧档的 status/readFrame/snapshot/close，不能恢复旧游戏进程。发件箱负责重试和上传。

### 原版回放

- `await startStudioReplay(container,playerBase,archive,mark,signal,through?)` 使用原版本的可见容器和已持锁的录制或恢复句柄。核对构建、发布、录制、初始存档、状态及玩法合同。临时运行指定 verify，仅按 Store 与 native 重绘，不能接管输入。
- 返回 `last`、`timeline`、`window(step)`、`play(through?)`、`close()`。时间线可订阅、定位、暂停、逐步查看。仅在 `pause()` 后取 `await timeline.settled()` 的 step 与 frameId，使用原录制身份和 selected 精度，禁止提交第 0 步。重绘成功不代表原输入核验成功。
- 暂停本局后借用原句柄，允许并发取已提交帧与同步现场。历史回放独占恢复句柄，先送达文字，退出后释放并唤醒已有发件箱。结束或中断恢复后，原项目日志 `recent` 只保留一个有效引用，空局不覆盖。记录不随工程导出。

### 现场登记

持有录制锁时通过 bindCapture 绑定工程、版本、运行和录制。每次上传前重查 captureEpoch，服务重启后旧代次失效。恢复仅能提交已确认前缀。服务逐条核对 feedbackId、位置所属 revisionId、noteId、anchor、归档摘要及固定构建。上传时全量校验录制。复用和读取时核对回执摘要，再检查所需的录制身份与帧，避免重复逐帧扫描。仅收到 saved 中对应的 noteId 才完成该条补交。同一位置按 noteRevisionId 固定首个有效回执。文字编辑前后的历史修订共用该位置，不会因后续上传更长前缀扩大范围。证据到达不会改变反馈处置或打断当前批次。

- 创作者先向 `POST /call` 发送 `{kind:'reuse',notes:[{feedbackId,revisionId,noteId}]}`。服务优先沿用明确来源，否则读取同局中能覆盖该步的最短已验快照，核对帧后独立入账。仅未覆盖项继续走 `POST /archive`，两者均返回 `{saved:[noteId]}`。
- 创作者持会话令牌向 `POST /replay` 发送 `{feedbackId,revisionId}`，由服务解析回执并校验摘要、录制身份、目标帧和实际末步。浏览器无原档才用 `recoverStudioRecording(mark,{file,through})` 临时导入。只读回放不申请录制授权，不写最近一局，退出释放并删除副本。
- 原输入重演、片段导出与候选验证共用按修订组合路径。在临时副本中写入一条指定正文，裁至目标步，保留重演前缀，补入原 PCK 与 Kit 运行资产，完整校验并重演。候选报告还须匹配 noteId、帧、步号、UTF-8 正文摘要、来源时间线、构建及运行。独立档不依赖引擎缓存。
