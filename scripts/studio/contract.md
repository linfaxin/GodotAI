# Studio 项目接口

时间戳以毫秒表示。项目服务固定一个工程。浏览器通过同源模块 `/api.js` 的命名导出 `call(q)` 发请求并直接取得响应对象，出错抛出 Error（含 code）。在持有归档锁时以命名导出 `bindCapture(runtime)` 获取 grant，命名导出 `upload(file, notes, grant)` 上传归档及其批注，notes 是 [{feedbackId,revisionId,noteId,anchor,text}]，返回 {saved:[noteId,...]}。API 由服务提供。浏览器端写调用使用 UUID 作为 opId，首次发出后不改。

## 项目和事务

外部命令见 [使用指南](README.md)。浏览器和 CLI 都经 `StudioProject.call(principal,q)` 鉴权分流。账本只做同步事务。浏览器使用 creator，CLI 使用独立 agent，service 仅供本机服务内部调用。调用方不能自报角色或验证结果。

- `status` 返回 projectId、historyId、versionId、generation、cursor、batch、proposal、versions。项目层补充 projectPath、cli、kitId、changedFiles 和上次检查原目录的 dirty、externalChanges、externalDigest 或 importError。`inspect:true` 才主动重新比对原目录和 importedVersion。
- `list` 接受可选的 open 布尔值，一次返回全部匹配的 items 和同事务的版本、代次与游标。每个工具仅在服务内存中保留最近一次列表的编号与修订引用。撤权或重启后重列。`show` 传 number 或 feedbackId。创作者可指定 revisionId 查旧修订。Agent 只能查看当前可见修订。
- cursor 是项目变更计数。轮询 status 时如发现计数变化，重新读取当前列表。
- 写入使用调用者独立的 opId。相同编号只能重投相同请求。`operation` 查询原结果，outcome 为 unknown、pending、busy、applied 或 rejected。busy 可原样重试，pending 等待确认。applied 记录当时结果，stillCurrent 和 current 帮助判断是否过期。冲突后重读再作决定。
- `Ledger.call(principal,q,completion)` 的可选第三参只由服务提供。验证和导入先登记 pending，完成时用原请求和服务生成的 action 或 error 一起提交。重启把未完成的验证标为 interrupted 并释放写权。导出和授权使用同一张回执表。

## 反馈和采纳

1. 创作者 `add` 提供 feedbackId、revisionId、text、sourceVersion。局部反馈另带 anchor 和 noteId，全局意见不带现场。标识使用小写 UUID，number 为工程内短号。每次编辑生成新修订。同一位置沿用 noteId 和原始 noteRevisionId，文字更新不会触发重传。同处新增意见时，anchor.source 可引用已验证现场的 feedbackId 和 revisionId。服务核对录制和帧后复用原 evidence，新意见使用独立 noteId，导出片段时仅在临时副本上写入新批注。换帧创建新批注。edit、withdraw、restore、resolve 传原 head 和 impact，resolve 另带 generation。
2. Agent `claim` 传 numbers。按最近一次列表核对 versionId、generation 及成员的 revisionId 和 head。领取成功后返回 workspace 和批次。CLI 自动为 renew、release、clarify、verify、submit 填写 batchId 和 epoch。clarify 额外指定反馈和 question，释放整批。创作者页将原文、问题和答复合成完整正文，用 edit 提交同一条反馈的新修订。撤销授权也释放对应批次。
3. `verify` 的 plan 必须覆盖所有成员，CLI 将短号映射到所领修订。服务校验已采纳工程的用例、数据和断言，在冻结目录运行验证。同批同时只运行一个验证，重复的同一操作可查回执，其他验证返回 busy。重验时旧证明失效。submit 核对当前 verificationId、租约和工作副本摘要。只有验证通过才能生成提案。
4. 创作者 rate、adopt、reject、park 携带 proposalId、targetVersion、generation 和 reviewSeq。rate 增加 feedbackId、rating（yes、more 或 null）及可选 note。报告的 items 包含各项检查的步号、字段、原值和验证结果。已有检查改动预期时，testChanges 列出新旧值，采纳须由 creator 明确传 acceptTestChanges=true。有评价或备注时才更新该意见的 lastReview，未评价的处置只进入提案历史，原反馈修订及证据保持不变。rollback 要核对 generation、目标版本及其代次和当前 impact。history 指定 feedbackId 时只返回该意见的 revisions 和 reviews。reviews 按已结束提案的入账顺序返回 {revisionId,targetVersion,decision,rating,note}，按成员 revisionId 归属，缺失的评价与备注为 null。不能从 lastReview 推断当前修订已被评价。未指定 feedbackId 时返回工程的 versions 和 proposals。
5. `permissions` 和 `authorize` 由控制页管理工具访问。import 使用 generation 和刚检查的 externalDigest 生成无反馈成员的待验收提案。export 传 versionId、generation 和绝对路径 destination，仅发布到不存在的目录。发布中断时保留交付意图，完成并登记回执后移除。

## Studio 浏览器运行接口

页面以 `import {startStudioRuntime,recoverStudioRecording} from '/runtime.js'` 加载。项目服务同源提供 `/playtest-archive.worker.js`、`/playtest-sqlite.wasm` 和每个版本的 playerBase，含 launch.json、packs 与原始 project.json。launch.previewBase 指向独立的回环预览源。

- `await startStudioRuntime({container,playerBase,versionId,projectId,record,onStatus})` 每次独立启动。record 为布尔值。候选传 false，不打开归档池，不读取主运行存档。onStatus 可省略，收到与 status() 一致的对象。
- 同步 `status()` 返回 {projectId,versionId,runId,artifactId,buildKey,releaseId,recording,paused,received,committed,recordingId?,archiveId?,captureId?,error?}，步号与 captureId 为数字。同步 `mark()` 在录制时返回 {...status,timeline:'original',step,precision:'near'}，否则 null。step=0 不替换为未来帧，按需重新定位。保焦标记按钮由 UI 处理。
- `await readFrame(mark)` 只读已落盘现场。校正时传入新的 step 并去掉旧 frameId。`await saveNote(mark,noteId,text)` 返回 {...mark,noteId,frameId}，单池串行。`await snapshot()` 返回 {...status,file:File,through,frameId}，副本只对其实际收到的批注有效，服务核对后才确认单条送达。服务端可读 archive.observations('original',0,0) 中 kind 为 studio-recording 的 data，核对 projectId/versionId/recordingId/runId/captureId。
- `await pause()`、`await resume()` 用于录制暂停和恢复，`focus()` 尝试聚焦预览，`await end()` 停录保留档案，`await close()` 关闭运行及释放 Web Lock。刷新后可单独 `await recoverStudioRecording(mark)` 取得旧档的 status/readFrame/saveNote/snapshot/close，不能恢复旧游戏进程。发件箱负责重试和上传。

### 现场登记

持有录制锁时通过 bindCapture 绑定工程、版本、运行和录制。每次上传前重查 captureEpoch，服务重启后旧代次失效。恢复仅能提交已确认前缀。服务逐条核对 revisionId、noteId、anchor、文字和归档摘要。仅收到 saved 中对应的 noteId 才完成该条补交。同一修订保留覆盖步数最多的匹配证据。恢复待办时若现场尚未送达，按 noteRevisionId 读取创建批注时的原文及位置补交。证据到达不会改变反馈处置或打断当前批次。
