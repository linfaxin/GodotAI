import {createReplay,delivery,deliveryAt} from './replay.mjs'
import {call} from '/api.js'
import {sameCapture} from '/capture.mjs'
import {evidenceTask,lengthError} from './outbox.mjs'
import {previousReview,reviewHistory} from './reviews.mjs'
import {$,action,bind,el,row,para,note,textArea,details,explain,modal,closeModal,confirm,toast,problem} from './widgets.mjs'
const labels={open:'待处理',claimed:'已领取',review:'待验收',parked:'已搁置',withdrawn:'已撤回',resolved:'已解决',clarify:'待补充',recheck:'待复核'}
const verbs={add:'新意见',edit:'改写',withdraw:'撤回',restore:'恢复',resolve:'确认解决'}
const itemLabel=item=>'#'+item.number+' · '+item.sourceVersion
const position=anchor=>anchor ? (anchor.precision==='selected'?'选定位置 · ':'附近 · ')+'第 '+anchor.step+' 步' : '全局'
function samePlace({anchor,evidence}) {
  if (!evidence) return anchor
  const {feedbackId,revisionId}=evidence
  return {...anchor,frameId:evidence.anchor.frameId,source:{feedbackId,revisionId}}
}
function samePoint(anchor,target) {
  return (!anchor && !target) ||
    (sameCapture(anchor,target) && anchor.timeline===target.timeline && anchor.step===target.step &&
      (!anchor.frameId || !target.frameId || anchor.frameId===target.frameId))
}
function equivalent(text,anchor,other) {
  return text.trim()===other.text.trim() && samePoint(anchor,other.evidence?.anchor || other.anchor)
}
const finalStates=new Set(['withdrawn','resolved','parked','recheck'])

export function createFeedback(app) {
  const {player}=app
  const drafts=new Map()
  const list=$('queue')
  const pendingTitle=el('h3','success')
  let previous='',sending=false
  const show=(feedbackId)=>app.items.find(i=>i.feedbackId===feedbackId)
  const lookup=entry=>{
    if (entry.type==='draft')return app.rows.find(r=>r.id===entry.id && r.type==='draft' && samePoint(entry.anchor,r.anchor))
    const latest=show(entry.feedbackId)
    if (!latest && entry.kind==='add' && app.rows.some(r=>r.id===entry.opId))return entry
    return latest?.revisionId===entry.revisionId?latest:null
  }
  const editable=entry=>entry && entry.kind!=='add' && !finalStates.has(entry.status)
  const moveFeedback=(mark,latest)=>modify(latest,'edit',null,mark)
  const replay=createReplay(app,{newDraft,inspect,lookup,editable})
  const view=replay.open
  let updateInspector
  const session=()=>player.watching() || player.status()
  const refresh=async()=>{ await app.refreshUI(); app.wake() }
  const sendable=d=>{
    const text=d.box.value.trim()
    return !d.failure && text && !lengthError(text)
  }
  const filled=()=>[...drafts.values()].filter(sendable)
  const outsideSession=selected=>$('filter').value==='session' && selected.some(d=>!sameCapture(d.data.anchor,session()))
  function updateSend() {
    updateTotals()
    const selected=filled()
    const count=selected.length
    const outside=outsideSession(selected)
    const send=$('send')
    send.parentElement.hidden=!outside && !list.querySelector('.draft')
    send.disabled=sending || !count || (player.isLoading() && !!player.watching())
    const partial=[...drafts.values()].some(d=>d.node.isConnected && (d.failure || !d.limit.hidden))
    send.lastChild.textContent=outside?'查看全部待发的 '+count+' 条':
      count?(partial?'发送其余 ':'发送 ')+count+' 条意见':partial?'请先修正草稿':'填写后发送'
  }
  function prepareDraft(data) {
    const box=textArea(data.text,'写下希望改变或保留的体验')
    const cell={data,box,serial:Promise.resolve()}
    const limit=para('')
    limit.setAttribute('role','alert')
    const checkLength=()=>{
      limit.textContent=lengthError(box.value.trim())
      limit.hidden=!limit.textContent
    }
    checkLength()
    const errorLabel=para('','danger')
    errorLabel.setAttribute('role','alert')
    cell.fail=error=>{
      cell.failure=error
      updateSend()
      errorLabel.replaceChildren('尚未保存。'+explain(error),action('另存为新意见',async()=>{
        await cell.serial
        if (!cell.failure)return
        await app.db.draft(cell.data.sourceVersion,cell.data.anchor,box.value)
        forget()
        await refresh()
      }))
    }
    function forget() {
      drafts.delete(data.id)
      previous=''
    }
    const save=patch=>{
      const next=cell.serial.then(async()=>{
        cell.data=await app.db.changeDraft(cell.data,patch)
        cell.failure=null
        errorLabel.replaceChildren()
        updateSend()
      })
      cell.serial=next.catch(cell.fail)
      return next
    }
    box.oninput=()=>{
      checkLength()
      updateSend()
      void save({text:box.value})
    }
    const meta=el('div','meta')
    const tools=row()
    const update=()=>{
      const {anchor,sourceVersion}=cell.data
      meta.replaceChildren(sourceVersion,el('span','time',position(anchor)))
      tools.replaceChildren()
      if (anchor) tools.append(action('查看位置',async()=>{
        await cell.serial
        // The first view stays open until replay exits. Keep this button reusable.
        void view(cell.data,mark=>confirm('更换标记位置？',[
          para(box.value),note('第 '+cell.data.anchor.step+' 步 → 第 '+mark.step+' 步')
        ],'确认更换',async()=>{
          await save({anchor:mark})
          replay.followDraft(cell.data)
          closeModal()
          update()
          await refresh()
        })).catch(problem)
      }),action('同处再提',()=>newDraft(anchor,sourceVersion,true)))
      tools.append(action('放弃',()=>{
        const discard=async()=>{
          await cell.serial
          await app.db.changeDraft(cell.data,null)
          forget()
          closeModal()
          await refresh()
        }
        return box.value.trim()?confirm('放弃这条意见？',[para(box.value)],'放弃',discard,true):discard()
      },'flat'))
    }
    update()
    const node=el('article','card draft',meta,box,limit,errorLabel,tools)
    node.dataset.draftId=data.id
    return Object.assign(cell,{node,limit})
  }
  async function newDraft(anchor,sourceVersion,focus=false,text='') {
    if (!app.db)throw Error('本机队列未就绪，请稍后再试。')
    const created=await app.db.draft(sourceVersion,anchor,text)
    $('filter').value=sameCapture(anchor,player.watching())?'session':'all'
    await app.refreshUI()
    if (focus) {
      $('drawer').hidden=false
      $('feedback').setAttribute('aria-expanded','true')
      render()
      drafts.get(created.id)?.box.focus()
    } else toast('已标记第 '+anchor.step+' 步附近，稍后在反馈中补充。')
  }
  // Do not serialize or debounce marks. Two clicks can refer to the same frame.
  $('mark').addEventListener('mousedown',event=>{
    if (event.button===0 && $('stage').contains(document.activeElement))event.preventDefault()
  })
  $('mark').onclick=()=>{
    const anchor=player.current()?.mark()
    if (anchor?.step>0 && !player.isLoading())void newDraft(anchor,anchor.versionId).catch(e=>app.notice('draft','标记尚未保存。'+explain(e)))
  }
  function drawer(visible,filter=player.watching()?'session':'all') {
    $('drawer').hidden=!visible
    if (visible)$('filter').value=filter
    $('feedback').setAttribute('aria-expanded',String(visible))
    render()
    if (!visible)return player.resumeFromDrawer()
  }
  bind($('feedback'),()=>drawer($('drawer').hidden))
  bind($('return'),()=>drawer(false))
  bind($('todo'),()=>drawer(true,'review'))
  bind($('global'),()=>newDraft(null,player.version(),true))
  $('filter').onchange=render
  bind($('send'),async()=>{
    const selected=filled()
    if (outsideSession(selected)) {
      $('filter').value='all'
      render()
      list.scrollTop=0
      return
    }
    sending=true
    for(const d of selected)d.box.readOnly=true
    updateSend()
    try {
      await Promise.all(selected.map(d=>d.serial))
      const ready=selected.filter(sendable)
      const {count,added,conflicts}=await app.db.submit(ready.map(d=>d.data))
      for (const request of added)replay.followDraft(request,moveFeedback)
      for (const id of conflicts) drafts.get(id)?.fail(Error('这条意见已在其他页面修改。'))
      const skipped=selected.length-ready.length+conflicts.length
      if (count || skipped)toast((count?'已在本机保存 '+count+' 条。':'')+(skipped?skipped+' 条未发送，请核对内容。':''))
      await refresh()
    } finally {
      for(const d of selected)d.box.readOnly=false
      sending=false
      updateSend()
    }
  })

  async function inspect(entry,onSelect,backTo,history,position) {
    let {evidence}=entry
    let current=entry,stale=false
    const anchor=evidence?.anchor || entry.anchor
    const source=entry.feedbackId?entry:anchor.source
    const label=step=>'第 '+step+' 步'
    const address=para('')
    const state=el('div')
    const localRange=note('')
    const shared=note('')
    const range=el('input')
    range.type='range'
    range.setAttribute('aria-label','选择已保存的步骤')
    range.min=0
    range.disabled=true
    const result=para('')
    const replay=action('重演已送达的输入',async()=>{
      replay.disabled=true
      result.textContent='正在核对原输入…'
      try {
        const r=await call({kind:'replay',feedbackId:entry.feedbackId,revisionId:entry.revisionId})
        result.textContent=r.ok?'已核对原输入至第 '+r.through+' 步。':'重演未通过，不能确认现场一致。'
      } catch(error) { result.textContent=explain(error) }
      finally { replay.disabled=false }
    })
    let selection,reading=false,pending,draw=0
    const use=action('用所选位置',()=>onSelect(selection,current),'primary')
    const back=action('回到标记',()=>load(anchor.step),'flat')
    const outside=para('所选位置超出本条副本。','warn')
    const visible=()=>$('modal').open && range.isConnected
    const info=para('')
    const close=()=>{closeModal();return backTo?.()}
    const suggest=!history && !position && action('对此版本提建议',()=>{
      closeModal()
      return newDraft(null,anchor.versionId,true)
    })
    modal('回看记录 · '+anchor.versionId,[
      info,
      row(para('原标记 '+label(anchor.step)),back),address,range,
      note('拖动粗选，方向键逐步调整。'),
      row(localRange,shared),outside,state,result,
    ],[action('关闭',close),replay,suggest,onSelect?use:null].filter(Boolean),close)
    updateInspector=()=>{
      if (!visible()) {updateInspector=null;return}
      const latest=lookup(entry)
      stale=!history && !entry.tail && !latest
      current=latest || entry
      evidence=current.evidence
      use.hidden=range.disabled || history || !onSelect || stale || !editable(current)
      info.textContent=(stale?'原修订已变化，请关闭后重新核对。':labels[current.status]||'')+
        (!use.hidden && current.impact?' · 换点将作废整批':'')+(current.text?' · '+current.text:'')
      replay.hidden=!evidence
      const step=selection?.step ?? range.valueAsNumber
      shared.textContent=deliveryAt(delivery(current,app.rows),step)
      outside.hidden=!evidence || step<=evidence.through
      use.disabled=use.hidden || !selection || step===0 || step===anchor.step
    }
    updateInspector()

    function select(step) {
      ++draw
      pending=selection=undefined
      use.disabled=true
      back.disabled=step===anchor.step
      outside.hidden=!evidence || step<=evidence.through
      address.textContent='选中 '+label(step)
      state.replaceChildren()
    }
    async function read(step,ticket) {
      const mark={...anchor,step}
      if (step!==anchor.step) {delete mark.frameId;delete mark.source}
      let target,local=true
      try {
        try {target=await player.frame(mark)}
        catch (e) {
          if (!visible() || ticket!==draw)return
          if (step!==anchor.step || !source)throw e
          target=await call({kind:'inspect',feedbackId:source.feedbackId,revisionId:source.revisionId})
          local=false
        }
        if (!visible() || ticket!==draw)return
        if (target.step!==step || !target.frameId || (mark.frameId && mark.frameId!==target.frameId))
          throw Error('原帧身份已变化，请重新核对。')
        range.max=history && evidence?Math.min(evidence.through,target.through):target.through
        range.value=step
        range.disabled=!local
        selection={...mark,frameId:target.frameId,precision:'selected'}
        address.textContent='正在看 '+label(step)
        localRange.textContent=local?'当前可查看至第 '+range.max+' 步':'本机录制暂不可读，仅显示已核验的原标记。'
        state.replaceChildren(details('玩法状态',target.store),details('操作与检查',{input:target.input,assertions:target.assertions,native:target.native}))
        state.firstChild.open=true
        if (!local)state.prepend(action('重试本机录制',()=>load(step),'flat'))
        updateInspector?.()
      } catch(error) {
        if (!visible() || ticket!==draw)return
        localRange.textContent=''
        state.replaceChildren(para('现场暂不可读。'+explain(error),'warn'),action('重试读取',()=>load(step)))
      }
    }
    // Recovering an old recording owns the archive until readFrame and close finish.
    async function load(step) {
      select(step)
      range.value=step
      address.textContent+=' · 读取中…'
      pending=step
      if (reading)return
      reading=true
      try {
        while (visible() && pending!==undefined) {
          const next=pending
          pending=undefined
          await read(next,draw)
        }
      } finally {reading=false}
    }
    // Dragging back to the starting step fires input but may omit change.
    let moved=false
    range.oninput=()=>{moved=true;select(range.valueAsNumber)}
    range.onchange=range.onpointerup=()=>{
      if (!moved)return
      moved=false
      return load(range.valueAsNumber)
    }
    await load(position?.step ?? anchor.step)
  }
  function impactText(item) {
    if (!item.impact)return []
    const slot=item.impact.batchId?app.status.batch:app.status.proposal
    const affected=(slot?.members||[]).map(m=>{
      const label={yes:'满意',more:'继续改'}[slot.ratings?.[m.feedbackId]]
      return '#'+show(m.feedbackId)?.number+(label?' · '+label:'')
    })
    return [para('确认后当前'+(item.impact.batchId?'开发批次':'验收提案')+'将作废。已有评价会保留。','warn'),note('影响 '+affected.join('、'))]
  }
  function modify(item,kind,tail,replacement) {
    const original=tail?.q.text ?? item.text
    const anchor=tail ? tail.q.anchor : samePlace(item)
    const answering=kind==='answer'
    const text=answering?textArea('','填写答复'):textArea(original,'修改反馈')
    const isEdit=answering || kind==='edit'
    let attachment,latest
    if (isEdit && !replacement) {
      latest=player.watching()?replay.selection():player.current()?.mark()
      attachment=el('select')
      attachment.setAttribute('aria-label','反馈现场')
      attachment.add(new Option(anchor?'保留原现场':'保持文字建议','keep'))
      if (latest?.step>0 && latest.versionId===item.sourceVersion)
        attachment.add(new Option('附上刚才的录制 · '+position(latest),'current'))
      if (anchor)attachment.add(new Option('仅提交文字','remove'))
    }
    const selected=()=>replacement ?? (attachment.value==='current'?latest:attachment.value==='remove'?null:anchor)
    const execute=async()=>{
      let body=text.value.trim()
      if (answering) {
        if (!body)throw Error('请填写答复。')
        body=original+'\n开发问题：'+item.question+'\n答复：'+body
      }
      if (isEdit && lengthError(body))throw Error(answering?
        '合并后'+lengthError(body)+'请缩短答复或用「修改」改写完整要求。':lengthError(body))
      const draft=isEdit?{text:body,anchor:selected()}:null
      // Even an empty edit would invalidate the whole batch or proposal.
      if (kind==='edit' && equivalent(body,draft.anchor,tail?{text:original,anchor}:item))return closeModal()
      const outcome=await app.db.enqueue(isEdit?'edit':kind,item,draft,tail?.id)
      closeModal()
      if (outcome==='cancelled')toast('已取消未发出的反馈。')
      await refresh()
    }
    const title=answering?'回答开发问题':verbs[kind]
    const actions=[action('取消',closeModal,'flat')]
    if (isEdit && item.impact) actions.push(action('另提一条',async()=>{
      await newDraft(selected(),item.sourceVersion,true,text.value)
      closeModal()
    }))
    actions.push(action('确认'+title,execute,kind==='withdraw'?'danger':'primary'))
    modal(title+' · '+(item.number?'#'+item.number:'待同步'),[
      ...impactText(item),answering&&para(original),item.question&&para(item.question,'warn'),
      answering&&note('原要求、问题和答复会合并成一条意见。'),isEdit?text:para(original),
      attachment?.options.length>1 && attachment,
      replacement&&note('原标记第 '+anchor.step+' 步 → 所选第 '+replacement.step+' 步'),
      kind==='withdraw'&&note('请求送达后，这条意见会从待办中移除。已被读取的内容无法收回。'),
    ],actions)
  }
  function queuedCard(chain,visible) {
    const failed=chain.find(r=>r.error)
    const last=chain.find(r=>!chain.some(next=>next.after===r.id))
    const created=chain.find(r=>r.q.kind==='add')
    const item=show(last.q.feedbackId) || {feedbackId:last.q.feedbackId,sourceVersion:created?.q.sourceVersion||last.sourceVersion}
    const q=last.q
    const prior=chain.find(r=>r.id===last.after)?.q
    // Keep text and location from the same edit. A null anchor means text only.
    const {text,anchor}=q.text ? q : (prior ?? item)
    if (!visible(anchor))return
    const node=el('article','card',note((item.number?'#'+item.number+' · ':'')+item.sourceVersion+' · '+verbs[q.kind]+(failed?'需要确认':q.kind==='withdraw'?'待确认':'待同步')),para(text))
    if (failed) {
      node.append(para(failed.error,'warn'))
      node.append(action('核对冲突',async()=>{
        await app.refresh()
        const latest=show(item.feedbackId)
        const keep=async(asNew)=>{
          if(asNew)await newDraft(anchor??null,item.sourceVersion,true,text)
          await app.db.dropConflict(item.feedbackId,failed.id)
          closeModal()
          await refresh()
        }
        const actions=[action('返回',closeModal),action('放弃本机更改',()=>keep(false),'danger'),action('另存为新意见',()=>keep(true))]
        const canRetry=['edit','withdraw'].includes(q.kind) && ['stale_feedback','impact_changed'].includes(failed.code)
          && latest && !finalStates.has(latest.status)
        const unchanged=canRetry && q.kind==='edit' && equivalent(text,q.anchor,latest)
        if (canRetry)actions.push(action(unchanged?'确认内容一致':'确认'+verbs[q.kind]+'当前意见',async()=>{
          const draft=q.kind==='edit'?{text,anchor:q.anchor}:null
          if (unchanged)return keep(false)
          await app.db.enqueue(q.kind,latest,draft,null,failed.id)
          closeModal()
          await refresh()
        },'primary'))
        modal('意见已经变化',[
          note('本机未同步内容 · '+position(anchor)),para(text),
          note('服务当前内容'+(latest?' · '+position(latest.anchor):'')),para(latest?.text||'未找到这条意见。'),
          anchor && latest?.anchor && !sameCapture(anchor,latest.anchor) && note('两个位置来自不同录制。'),
          note('原操作不会自动套用到新修订。可以另存为新意见，或放弃本机排队的这组更改。'),
          ...(unchanged?[note('文字与位置已一致。仅清理本机冲突，保留当前批次和评价。')]:canRetry?impactText(latest):[]),
        ],actions)
      }))
    } else if (q.kind==='add'||q.kind==='edit') {
      node.append(row(action('修改',()=>modify(item,'edit',last)),action('撤回',()=>modify(item,'withdraw',last))))
    }
    node.dataset.feedbackId=q.feedbackId
    return node
  }
  function card(item,canResolve) {
    const {status,sourceVersion,anchor,feedbackId}=item
    const {job,missing,label}=delivery(item,app.rows)
    const badge=el('span',item.evidence?'success':'',labels[status]+' · '+label)
    const node=el('article','card',el('div','meta',itemLabel(item),badge),para(item.text))
    node.dataset.feedbackId=feedbackId
    if (item.question) node.append(para(item.question,'warn'))
    node.append(...previousReview(item.lastReview,item.revisionId))
    if (missing) node.append(para(job?.error || '本页没有补交任务，可在原录制浏览器重试。','warn'),action('重试取证',async()=>{
      if (job)await app.db.patch(job.id,{error:null,nextAttempt:0,failures:0})
      else await app.db.put(evidenceTask(item))
      await refresh()
    }))
    const tools=row()
    if (anchor) {
      tools.append(action('回看 '+position(anchor),()=>view(item,!finalStates.has(status)?moveFeedback:null)))
      tools.append(action('同处再提',()=>newDraft(samePlace(item),sourceVersion,true)))
    }
    if (status==='review' && !player.watching())tools.append(action('验收',()=>app.reviews.review(item.impact.proposalId),'highlight'))
    if (!finalStates.has(status)) {
      if (item.question)tools.append(action('答复',()=>modify(item,'answer')))
      tools.append(action('修改',()=>modify(item,'edit')),
        action('撤回',()=>modify(item,'withdraw'),'flat'))
      if (status==='open' && !player.watching()) {
        const resolve=action('已满足',()=>{
          const {generation,versionId}=app.status
          confirm('确认已采纳版 '+versionId+' 已满足要求？',[para(item.text),note('确认后将从待办中移除，仍可从历史恢复。')],'确认解决',async()=>{
            if (player.version()!==versionId)throw Error('试玩版本已变化，请切回已采纳版再确认。')
            await app.reviews.write({kind:'resolve',feedbackId,head:item.head,impact:item.impact,generation})
            closeModal()
          })
        },'flat')
        resolve.disabled=!canResolve
        tools.append(resolve)
      }
    } else tools.append(action('恢复待办',()=>modify(item,'restore')))
    async function history(){
      const {revisions,reviews}=await call({kind:'history',feedbackId})
      modal(itemLabel(item),revisions.map(r=>{
        const node=el('div','card',note('修订 '+r.rev+' · '+position(r.anchor)),para(r.text))
        for (const review of reviews)if (review.revisionId===r.revisionId)node.append(...reviewHistory(review))
        if (r.anchor)node.append(row(action('回看此处',async()=>{
          const old=await call({kind:'show',feedbackId,revisionId:r.revisionId})
          await view(old,null,history,true)
        })))
        return node
      }))
    }
    tools.append(action('历史',history,'flat'))
    node.append(tools)
    return node
  }

  // Use the entire project, excluding items whose local edits have no receipt.
  function nextStep(received) {
    const {batch,proposal,cursor}=app.status
    if (!$('connection').classList.contains('online') || app.cursor!==cursor || app.rows.some(app.reviews.isPending)) return ''
    const open=received.filter(i=>i.status==='open')
    if (batch || proposal) {
      const phase=batch?'已领取 '+batch.members.length+' 条':'新版待验收'
      return phase+(open.length?' · 另有 '+open.length+' 条未入本轮':'')
    }
    if (open.some(i=>!i.anchor || i.evidence)) return '有反馈待领取，请通知 Agent'
    return open.length?'文字已送达 · 请在反馈中查看现场进度':''
  }
  function updateTotals() {
    let blank=0, long=0, ready=0
    for (const row of app.rows) {
      if (row.type!=='draft')continue
      const editor=drafts.get(row.id)
      const text=(editor?.box.value??row.text).trim()
      if (!text) { if (row.anchor)blank++ }
      else if (lengthError(text))long++
      else if (!editor?.failure)ready++
    }
    const labels=[]
    if ([...drafts.values()].some(d=>d.failure))labels.push('草稿未保存')
    if (long)labels.push('超长 '+long)
    if (blank)labels.push('待补写 '+blank)
    if (ready)labels.push('可发送 '+ready)
    $('totals').textContent=[...labels,deliverySummary].filter(Boolean).join(' · ')
  }
  let deliverySummary=''

  function render() {
    const {items,rows}=app
    replay.update()
    updateInspector?.()
    const current=session()
    $('filter').querySelector('[value=session]').hidden=!current?.recordingId
    if (!current?.recordingId && $('filter').value==='session')$('filter').value='all'
    const filter=$('filter').value
    const local=rows.filter(r=>r.type==='draft')
    const queued=new Map()
    for (const r of rows.filter(r=>r.type==='job')) {
      if (!queued.has(r.q.feedbackId))queued.set(r.q.feedbackId,[])
      queued.get(r.q.feedbackId).push(r)
    }
    const received=items.filter(i=>!queued.has(i.feedbackId))
    const count=received.length + queued.size + local.length
    const questions=received.filter(i=>i.status==='clarify').length
    $('todo').hidden=!!player.watching() || !$('drawer').hidden || !questions
    $('todo').textContent='待答复 '+questions
    const step=nextStep(received)
    const failed=[...queued.values()].filter(chain=>chain.some(r=>r.error)).length
    deliverySummary=[failed && '待核对 '+failed,queued.size>failed && '待同步 '+(queued.size-failed),step].filter(Boolean).join(' · ')
    if ($('drawer').hidden)return updateTotals()
    const editing=player.status()
    const hint=$('editHint')
    hint.hidden=!editing || !!editing.paused
    if (!hint.hidden && hint.dataset.owner!==editing.runId) {
      hint.dataset.owner=editing.runId
      hint.replaceChildren('游戏仍在运行。')
      if (editing.recording)hint.append(action('暂停游戏再写',async()=>{
        await player.pauseForDrawer()
        render()
      },'small'))
    }
    // Rows restore missing editors. An existing editor owns its text until
    // sent or discarded. The journal checks its token on write and submit.
    const canResolve=player.version()===app.status.versionId
    const sent=received.filter(item=>{
      const status=finalStates.has(item.status)?'archive':['clarify','review'].includes(item.status)?'review':'open'
      return filter==='all'||status===filter||(filter==='session'&&sameCapture(item.anchor,current))
    })
    const key=JSON.stringify([filter,current?.recordingId,!!player.watching(),canResolve,items,rows.map(r=>r.type==='draft'?[r.id]:r)])
    if (key===previous) {updateSend();return}
    previous=key
    for(const [id,cell] of drafts) if(!local.some(d=>d.id===id)) {
      if (cell.failure || cell.box.value!==cell.data.text) local.push(cell.data)
      else drafts.delete(id)
    }
    for(const d of local) if(!drafts.has(d.id))drafts.set(d.id,prepareDraft(d))
    const nodes=[]
    if (filter==='all'||filter==='session') {
      const visible=anchor=>filter==='all'||sameCapture(anchor,current)
      for(const d of local)if (visible(d.anchor))nodes.push(drafts.get(d.id).node)
      if (nodes.length) {
        pendingTitle.textContent='草稿 · '+nodes.length
        nodes.unshift(pendingTitle)
      }
      const syncing=[...queued.values()].map(chain=>queuedCard(chain,visible)).filter(Boolean)
      if (syncing.length)nodes.push(el('h3','quiet','待同步 · '+syncing.length),...syncing)
    }
    if (!player.watching() && !canResolve && ['all','open'].includes(filter) && received.some(i=>i.status==='open'))
      nodes.push(para('试玩版本与已采纳版不同。请切回已采纳版后再确认「已满足」。','warn'))
    if (sent.length) {
      nodes.push(el('h3',null,'已发送 · '+sent.length))
      for(const item of sent)nodes.push(card(item,canResolve))
    }
    if (!nodes.length)nodes.push(para(count?'这里暂时没有反馈。':'游戏中点击「标记此刻」，稍后回来填写。\n也可以直接提出全局建议。','empty'))
    // Keep the live textarea node and selection intact when a server poll updates the list.
    for (let i=0;i<nodes.length;i++) {
      if(list.children[i]!==nodes[i])list.insertBefore(nodes[i],list.children[i]||null)
    }
    while(list.children.length>nodes.length)list.lastChild.remove()
    updateSend()
  }
  return {render,view,updateSend}
}
