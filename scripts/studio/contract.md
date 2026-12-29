# Studio 项目接口

所有时间均为毫秒。项目服务固定一个工程。浏览器通过同源模块 `/api.js` 的命名导出 `call(q)` 发请求并直接取得响应对象，出错抛出 Error（含 code）。在持有归档锁时以命名导出 `bindCapture(runtime)` 获取 grant，命名导出 `upload(file, notes, grant)` 上传归档及其批注，notes 是 [{feedbackId,revisionId,noteId,anchor,text}]，返回 {saved:[noteId,...]}。API 由服务提供。所有写调用都带 opId（UUID），首次发出后不改。字段均为字符串，除明确数值、数组、对象、布尔值和 null。

## 事务接口

`new Ledger(dbFile,{projectId,versionId,sourceDigest})`，同步 `.call({actor,role},q)`。role 取 creator、agent 或 service。关闭用 .close()。在授权后调用。q.kind 如下。

- status → {projectId,historyId,versionId,generation,cursor,batch,proposal,versions}。versionId 为当前采纳，generation/cursor 数值，versions 为 [{versionId,generation,sourceDigest}] 采纳历史。batch 和 proposal 可为 null。
- list 传 {page?,open?:boolean}，默认所有。返回 {items,page,cursor,historyId,snapshot}，page 下一页或 null。show 传 {feedbackId} 返回条目。条目为 {feedbackId,number,rev,revisionId,head,status,impact,text,sourceVersion,anchor,noteId,evidence,question?,rating?}。number、rev 数值。status 为 open/claimed/review/parked/withdrawn/resolved/clarify/recheck。impact 为 null 或 {batchId,epoch} 或 {proposalId,reviewSeq}。anchor 为 null 或 {recordingId,runId,captureId,timeline,step,frameId,...}，captureId/step 数值。evidence 为 null 或 {digest,...}。noteId、feedbackId、revisionId 来自客户端 UUID。
- operation 传 {opId}。events 传 {after,historyId,limit?} 返回 {events,next,head}，无效游标报 reset。每个事件含 seq,kind。
- 写入成功统一返回 {applied:结果对象,replayed:boolean,stillCurrent:boolean}，applied 对于 add/edit/withdraw/restore/clarify 是条目，claim/renew 是批次，submit/rate 是提案，其余可自定。错误码小写。客户端以最新 status/list 为准。
- creator add {feedbackId,revisionId,text,sourceVersion,anchor?,noteId?}。edit/withdraw/restore 传 {feedbackId,head,impact}，edit 加 {revisionId,text,anchor?,noteId?}。编辑澄清项即回答。service evidence {feedbackId,revisionId,noteId,anchor,digest}，anchor 为已核对的帧。
- agent claim {versionId,generation,members:[{feedbackId,head,revisionId}]}，批次 {batchId,epoch,versionId,generation,members,expiresAt,actor}，members 为领取后的条目或含 feedbackId,revisionId,head 的成员。renew/release 传 {batchId,epoch}，clarify 再加 {feedbackId,question}。epoch 数值。service revoke {targetActor}。
- service verify {batchId,epoch,targetActor,verificationId,targetVersion,sourceDigest,report}，report 为可信验证报告摘要对象。agent submit {batchId,epoch,verificationId}。提案 {proposalId,targetVersion,generation,members,reviewSeq,ratings,report}，ratings 为按 feedbackId 索引的 'yes' 或 'more'。creator rate/adopt/reject/park 传 {proposalId,targetVersion,generation,reviewSeq}，rate 再加 {feedbackId,rating}，rating 可为 null。rollback 传 {generation,targetVersion,targetGeneration,impact}，impact 为当前项目的 null 或 {batchId,epoch} 或 {proposalId,reviewSeq}。

## 仅服务提供的接口

- 浏览器 permissions → {agents:[{actor,allowed}]}。authorize {opId,targetActor,allowed:boolean}。export {opId,versionId,generation,destination}，destination 为本机绝对新目录路径，返回 {path}。status 另有 projectPath, cli, dirty, changedFiles，cli 为可复制的 Agent 命令提示，changedFiles 是候选变更路径数组。

## Studio 浏览器运行接口

页面以 `import {startStudioRuntime,recoverStudioRecording} from '/runtime.js'` 加载。项目服务同源提供 `/playtest-archive.worker.js`、`/playtest-sqlite.wasm` 和每个版本的 playerBase，含 launch.json、packs 与原始 project.json。launch.previewBase 指向独立的回环预览源。

- `await startStudioRuntime({container,playerBase,versionId,projectId,record,onStatus})` 每次独立启动。record 为布尔值。候选传 false，不打开归档池，不读取主运行存档。onStatus 可省略，收到与 status() 一致的对象。
- 同步 `status()` 返回 {projectId,versionId,runId,artifactId,buildKey,releaseId,recording,paused,received,committed,recordingId?,archiveId?,captureId?,error?}，步号与 captureId 为数字。同步 `mark()` 在录制时返回 {...status,timeline:'original',step,precision:'near'}，否则 null。step=0 不替换为未来帧，按需重新定位。保焦标记按钮由 UI 处理。
- `await readFrame(mark)` 只读已落盘现场。校正时传入新的 step 并去掉旧 frameId。`await saveNote(mark,noteId,text)` 返回 {...mark,noteId,frameId}，单池串行。`await snapshot()` 返回 {...status,file:File,through,frameId}，副本只对其实际收到的批注有效，服务核对后才确认单条送达。服务端可读 archive.observations('original',0,0) 中 kind 为 studio-recording 的 data，核对 projectId/versionId/recordingId/runId/captureId。
- `await pause()`、`await resume()` 用于录制暂停和恢复，`focus()` 尝试聚焦预览，`await end()` 停录保留档案，`await close()` 关闭运行及释放 Web Lock。刷新后可单独 `await recoverStudioRecording(mark)` 取得旧档的 status/readFrame/saveNote/snapshot/close，不能恢复旧游戏进程。发件箱负责重试和上传。

### Ledger 联调细则

- add 和 edit 允许预提交的 anchor 含 step=0、frameId=null 及额外元数据。anchor=null、noteId=null 代表全局。每次实质编辑分配新 revisionId 和新的局部批注 UUID。edit、withdraw、restore、resolve 的 head 和 impact 必填，head 指向唯一修订和处置，无需额外传 rev 或 status。resolve 另传 generation，用于创作者确认已有基线满足开放项。
- add/edit/withdraw/restore/clarify/resolve 的成功回执另含 current。operation 传原 opId，返回 outcome='unknown'、'rejected'（另有 rejected.code/message/detail）或 'applied'。outcome='busy' 时允许同键同参重试。stale_feedback、impact_changed、stale_review 需要重读和用户重确认，op_conflict 不可自动换键。所有标识区分大小写。反馈、修订与批注使用小写 UUID。源清单和证据摘要为小写 64 位 SHA-256。
- rate 可传 note（最多 2048 字）。proposal.notes 以 feedbackId 索引。creator/service 可调用 history 取得 {versions,proposals}，可选反馈 feedbackId 追加 revisions；version 传 versionId 返回 {versionId,parent,sourceDigest,report?}；show 传 feedbackId 和可选 revisionId 可查历史修订。list 可带 limit，翻页时保留筛选或只传 page。
- service 调用 verify、import 时传受信验证结果 report（成功必须 ok===true）。import 传 targetVersion、sourceDigest、report、generation 和 opId，产生空成员提案。service 调用 exported 传 opId、versionId、generation，登记导出事件。service 的 evidence 可选 through（快照实际末步），同修订多个副本优先保留覆盖范围最大的引用。revoke 释放匹配的活动租约，服务本身负责鉴权并持久化权限。
- service 仅向授权的创作者控制页开放 capture，内部请求带 projectId、versionId、recordingId、runId、captureId、mode（live 或 recovery）、through、opId。浏览器用 bindCapture(runtime) 在持有归档锁时绑定，每次上传前重查。每份录制独立签发 captureEpoch，重启或恢复后拒绝旧代次。service 登记 evidence 必须附 captureEpoch，恢复仅允许提交已授权前缀。captureEpoch 是并发校验字段，身份授权仍由控制接口处理。
- service 私有 verification 传 verificationId，取得冻结的目标版本、源清单摘要、批次和报告。
