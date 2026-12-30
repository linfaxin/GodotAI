import {call} from '/api.js'
import {uuid,retryable} from './outbox.mjs'
import {$,el,row,para,note,textArea,details,modal,closeModal,action,confirm,explain,toast} from './widgets.mjs'

function proposalRef({proposalId,targetVersion,generation,reviewSeq}) {
  return {proposalId,targetVersion,generation,reviewSeq}
}
function impact({proposal,batch}) {
  if (proposal)return {proposalId:proposal.proposalId,reviewSeq:proposal.reviewSeq}
  if (batch)return {batchId:batch.batchId,epoch:batch.epoch}
  return null
}
const ratingName=r=>r==='yes'?'满意':r==='more'?'继续改':'暂不评价'
export function previousReview(review) {
  if (!review?.rating && !review?.note)return []
  const label=note('上次评价 · '+review.targetVersion+' · '+ratingName(review.rating))
  return review.note?[label,para(review.note)]:[label]
}
const decisionName=d=>({park:'已暂存',reject:'已退回',adopt:'已采纳',rollback:'已回退',invalidated:'已失效'})[d]||'已结束'

function comparisonLine({at,field,before,after},name='') {
  return para(name+(at==='last'?'末步':'第 '+at+' 步')+' · '+field+'　'+JSON.stringify(before)+' → '+JSON.stringify(after))
}
function testChanges(report) {
  const changes=report.testChanges || []
  if (!changes.length)return []
  return [para('回归预期已修改 · '+changes.length+' 项','warn'),
    note('以下是原预期 → 新预期。验证按新值通过，采纳后后续版本将沿用新值。'),
    ...changes.map(c=>comparisonLine(c,c.name+' · '))]
}
function checkResults(item) {
  if (!item?.checks?.length)return []
  const {original,candidate}=item.assertionValues
  return [note('原版 → 候选 · 每项候选实测值均符合预期'),
    comparisonLine({at:item.targetStep,field:item.assertion,before:original,after:candidate}),
    ...item.checks.map(c=>comparisonLine(c)),
    item.preserveThrough?note('前 '+item.preserveThrough+' 步保持一致'):null]
}

export function createReviews(app) {
  const localNotes=new Map()
  const sending=new Set()
  const getMember=id=>app.items.find(i=>i.feedbackId===id)
  async function write(request) {
    const q={opId:uuid(),...request}
    // A refresh can happen while the request is in flight.
    sending.add(q.opId)
    let result
    try {
      await app.db.put({type:'decision',created:Date.now(),id:q.opId,q})
      result=await call(q)
    }
    catch(error) {
      if (retryable(error)) {
        // Keep the exact parameters for an explicit receipt check. Never replay
        // an irreversible decision with the current version instead.
        app.notice('decision','有操作未确认，请到版本记录核对。')
      } else await app.db.remove(q.opId)
      if (['stale_base','stale_review','stale_feedback','impact_changed'].includes(error.code)) {
        await app.refresh()
        const current=app.status.proposal
        const was=q.reviewSeq==null?'':'你看到的评价序号为 '+q.reviewSeq+'。'
        const changes=current ? '现在为 '+current.targetVersion+' · 评价 '+current.reviewSeq+'。' : '当前没有待决提案。'
        const ratings=current?.members.map(m=>'#'+getMember(m.feedbackId)?.number+' '+ratingName(current.ratings[m.feedbackId])).join('、')||''
        throw Error(explain(error)+' '+was+changes+ratings+' 请关闭后重新查看。')
      }
      throw error
    } finally {sending.delete(q.opId)}
    await saveReceipt(q,result)
    await app.refresh()
    return result
  }
  function saveReceipt(q,result) {
    if (q.kind!=='export')return app.db.remove(q.opId)
    return app.db.put({type:'delivery',created:Date.now(),id:q.opId,versionId:q.versionId,generation:q.generation,path:result.path})
  }
  async function checkPending(entry) {
    const q=entry.q
    let result=await call({kind:'operation',opId:q.opId})
    if (result.outcome==='unknown' && q.kind==='export') {
      confirm('核对导出目录',[para(q.destination),note('按原操作核对目录或继续未完成的导出，不覆盖同名目录。')],'核对并继续',async()=>{
        const out=await call(q)
        await saveReceipt(q,out)
        modal('导出已确认',[para(out.path)])
      })
      return
    }
    if (result.outcome==='pending')throw Error('操作仍在进行，请稍后再查。')
    const message={
      applied:'该操作曾经成功，请以当前状态为准。',busy:'服务繁忙，请核对版本后重试。',rejected:'服务拒绝了该请求。',unknown:'没有查到回执，请核对当前状态。',interrupted:'操作中断，请检查当前状态。'
    }[result.outcome]
    modal('操作回执',[para(message),details('原操作和返回结果',{q,result})],[
      action('保留待查',closeModal),action('已核对',async()=>{
        await app.db.remove(entry.id)
        await history()
      },'primary')
    ])
  }
  function showExport(version) {
    const {versionId,generation}=version
    const input=el('input')
    input.type='text'
    input.autocomplete='off'
    input.placeholder='本机绝对路径，如 /home/me/exports/game-v2'
    input.setAttribute('aria-label','导出到新目录')
    confirm('导出 '+versionId,[note('指定新目录。导出包含源码、资源、测试、指南及工具版本，不包含私人录制。不会覆盖已有目录。'),input],'导出工程',async()=>{
      const destination=input.value.trim()
      if (!destination.startsWith('/'))throw Error('请填写绝对路径。')
      const result=await write({kind:'export',versionId,generation,destination})
      modal('工程已导出',[para(result.path||destination),note('在干净目录中使用匹配的 Kit 重建并核对玩法。导出不会发布游戏。')])
    })
  }
  function rollback(s,version) {
    const {versionId:targetVersion,generation:targetGeneration}=version
    confirm('回退到 '+targetVersion+'？',[
      para('将从 '+s.versionId+' 创建一条新的采纳记录，使用你选中的版本。已解决的意见将转为待复核，不改写导出目录。'),
      (s.batch||s.proposal)&&para('这会结束当前的'+(s.batch?'开发批次':'验收提案')+'，涉及 '+(s.batch||s.proposal).members.length+' 条意见。','warn')
    ],'确认回退',async()=>{
      await write({kind:'rollback',generation:s.generation,targetVersion,targetGeneration,impact:impact(s)})
      closeModal()
      toast('已回退到 '+targetVersion+'，当前试玩不受影响。')
    },true)
  }
  async function history() {
    await app.refresh(true)
    const s=app.status
    const {proposals}=await call({kind:'history'})
    const content=[note('已采纳 '+s.versionId+' · 第 '+s.generation+' 次记录')]
    const rows=await app.db.rows()
    const pending=rows.filter(isPending)
    if (!pending.length) app.notice('decision','')
    for(const entry of pending) content.push(action('核对未确认操作 · '+entry.q.kind,()=>checkPending(entry)))
    if(s.proposal)content.push(action('验收 '+s.proposal.targetVersion,review,'highlight'))
    if (s.dirty) {
      const button=action('验证并导入候选',()=>confirm('导入原目录当前内容？',[
        para(s.projectPath),note('这会使用原目录的完整内容生成候选，可能不包含 Studio 内后续采纳的改动。通过验证后仍需你确认采纳。')
      ],'开始验证',async()=>{
        $('actionError').hidden=false
        $('actionError').textContent='正在验证，请稍候…'
        await write({kind:'import',generation:s.generation,externalDigest:s.externalDigest})
        await review()
      }))
      button.disabled=!!(s.batch||s.proposal||s.importError)
      content.push(el('article','card',para('原目录自上次导入后有变化','warn'),note(s.projectPath),
        s.importError?para(s.importError,'warn'):details('查看差异',s.externalChanges||[]),row(button)))
    }
    for (const version of [...s.versions].reverse()) {
      const tools=row(action('导出工程',()=>showExport(version)))
      if (version.generation<s.generation)tools.append(action('回退到此版',()=>rollback(s,version)))
      if (!app.player.status() || version.versionId!==app.player.version())tools.append(action('试玩',()=>app.player.preview(version.versionId)))
      const exports=rows.filter(r=>r.type==='delivery' && r.generation===version.generation)
      content.push(el('article','card',para(version.versionId+' · 第 '+version.generation+' 次采纳'),
        ...exports.map(r=>note('本机曾导出至 '+r.path+'。未核对当前目录、重建或发布状态。')),tools))
    }
    if (proposals.length)content.push(el('h3',null,'历史提案'))
    for (const proposal of [...proposals].reverse())content.push(details(proposal.targetVersion+' · '+decisionName(proposal.decision),proposal))
    modal('版本与交付',content)
  }
  async function access() {
    const {agents}=await call({kind:'permissions'})
    const cmd=app.status.cli || 'studio status --json'
    const guide='请用本机 Studio 读取授权待办，核对当前版本、原现场和保留条件。领取一批后在独立目录修改，验证并提请验收。\n先给当前工具设置独立的 GODOTAI_AGENT 名称，例如 codex 或 claude。\n工程目录 '+app.status.projectPath+'\n'+cmd
    const copy=action('复制工程指引',async()=>{
      await navigator.clipboard.writeText(guide)
      copy.textContent='已复制'
    })
    const content=[
      para('用你自己的 Codex、Claude Code 等开发工具打开本机工程。复制以下指引，在工具中发起连接。'),
      el('pre',null,guide),row(copy,action('刷新授权请求',access)),
      note('只授权你信任的本机工具。它可能将工程、反馈和操作记录发送给模型服务。撤销后无法收回已读取的内容。'),
    ]
    if (!agents.length)content.push(note('还没有工具发起连接。'))
    for (const {actor,allowed} of agents) {
      const label=allowed?'撤销授权':'允许访问'
      content.push(el('article','card',para(actor),row(note(allowed?'已授权':'等待授权'),action(label,()=>{
        confirm(label+'？',[para(actor),note(allowed?'将释放该工具当前领取的批次。':'可读取本项目反馈、取证、领取任务和提交候选。采纳与发布由你决定。')],label,async()=>{
          await write({kind:'authorize',targetActor:actor,allowed:!allowed})
          await access()
        },allowed)
      }))))
    }
    modal('外部工具',content)
  }
  function showDecision(kind,s,p) {
    const title={adopt:'采纳整版',reject:'退回重做',park:'暂存提案'}[kind]
    const consequence=kind==='adopt'?'将采纳 '+p.targetVersion+' 的全部改动。原目录不变，可以回退到 '+s.versionId+'。'
      :kind==='reject'?'当前基线不变。所有意见回到待办，重新交付时要验证完整版本。'
      :'释放待决位置，成员转为搁置。你可以先处理其他意见，恢复后需重新验证。'
    const items=p.members.map(({feedbackId:id})=>{
      const item=getMember(id)
      const result=kind==='park'?'搁置':kind==='adopt'&&p.ratings[id]==='yes'?'解决':'保留'
      const manual=p.report.items?.find(c=>c.feedbackId===id)?.verification==='manual'
      return el('article','card',para('#'+item?.number+'　'+item?.text),...previousReview(item?.lastReview),
        para('本轮 · '+ratingName(p.ratings[id])+' → '+result+(manual?' · 人工验收':'')),
        p.notes[id] && para(p.notes[id]))
    })
    const unchanged=app.items.filter(i=>!p.members.some(m=>m.feedbackId===i.feedbackId)&&['open','clarify','recheck'].includes(i.status))
    const changed=kind==='adopt' && p.report.testChanges?.length>0
    confirm(title+'？',[
      ...(changed?testChanges(p.report):[]),
      para(consequence),...items,unchanged.length&&note(unchanged.map(i=>'#'+i.number).join('、')+' 保持开放'),
      details('全部变动路径',s.changedFiles),details('验证和人工检查项',p.report),
    ],changed?'接受新预期并采纳整版':'确认'+title,async()=>{
      await write({kind,...proposalRef(p),...(changed && {acceptTestChanges:true})})
      closeModal()
      toast({park:'已搁置，可领取其他待办。',adopt:'已采纳 '+p.targetVersion+'，正在玩的版本保持不变。',reject:'已退回，保留了逐条评价。'}[kind])
    },kind==='reject')
  }
  async function review() {
    await app.refresh()
    const s=app.status
    let p=s.proposal
    if (!p)return history()
    const content=[note('当前采纳 '+s.versionId+' · 逐条评价后决定是否采纳整版。')]
    const groups=[]
    for (const [mode,label] of [['repair','已验证修复'],['regression','已验证保留'],['manual','需要试玩']]) {
      const selected=p.report.items?.filter(i=>i.mode===mode)||[]
      if (selected.length) groups.push(label+' '+selected.map(i=>'#'+getMember(i.feedbackId)?.number).join('、'))
    }
    if (groups.length)content.push(para(groups.join('　')))
    if (p.report.regression) content.push(para('回归通过 '+p.report.regression.cases+' 个用例 · '+p.report.regression.checks+' 项检查','success'))
    content.push(...testChanges(p.report),details('查看全部变动文件',s.changedFiles),details('完整验证依据',p.report))
    for(const {feedbackId:id} of p.members) {
      const item=getMember(id)
      const verification=p.report.items?.find(v=>v.feedbackId===id)
      const key=p.proposalId+':'+id
      const box=textArea(localNotes.get(key)??p.notes?.[id]??'','补充评价后选择下方结果')
      box.oninput=()=>localNotes.set(key,box.value)
      const tools=row()
      for(const rating of ['yes','more',null]) {
        const button=action(ratingName(rating),async()=>{
          // Every rating advances the same proposal sequence. Keep text inputs live.
          const controls=$('modal').querySelectorAll('#content button, #actions button')
          const submitted=box.value
          for (const control of controls)control.disabled=true
          try {
            const result=await write({kind:'rate',...proposalRef(p),feedbackId:id,rating,note:submitted})
            p=result.applied
            if (localNotes.get(key)===submitted)localNotes.delete(key)
            for (const choice of tools.children)choice.setAttribute('aria-pressed',String(choice===button))
            if (button.isConnected)$('actionError').hidden=true
          } finally {
            for (const control of controls)control.disabled=false
          }
        })
        button.setAttribute('aria-pressed',String((p.ratings[id]??null)===rating))
        tools.append(button)
      }
      const manual=verification?.verification==='manual'
      content.push(el('article','card',para('#'+item?.number+' · '+item?.text),...previousReview(item?.lastReview),
        note(manual?'请试玩确认 · '+verification.reason:
        verification?.mode==='regression'?'已验证保留条件':verification?.mode==='repair'?'已验证修复':'请查看验收依据'),...checkResults(verification),box,tools))
    }
    const decide=kind=>{
      if (p.members.some(m=>localNotes.has(p.proposalId+':'+m.feedbackId)))throw Error('请先在编辑过的意见下选择评价，保存补充内容。')
      showDecision(kind,s,p)
    }
    modal('验收 '+p.targetVersion,content,[action('试玩',()=>app.player.preview(p.targetVersion)),
      action('录制新版',()=>app.player.switchRecording(p.targetVersion)),
      action('暂存',()=>decide('park')),action('退回',()=>decide('reject')),action('采纳整版',()=>decide('adopt'),'primary')])
  }
  function isPending(r) {return r.type==='decision' && !sending.has(r.id)}
  return {history,access,review,write,isPending}
}
