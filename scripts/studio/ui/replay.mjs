import {sameCapture} from '/capture.mjs'
import {$,action,bind,clock,problem,toast} from './widgets.mjs'

export function delivery(entry,rows) {
  const through=entry.evidence?.through
  if (through)return {through,label:'现场已送达 · 至第 '+through+' 步'}
  if (entry.tail)return {label:''}
  if (entry.type==='draft')return {label:'待发送'}
  if (entry.kind==='add')return {label:'已在本机保存，待同步'}
  if (!entry.anchor)return {label:'全局'}
  if (entry.status==='withdrawn')return {label:'已停止补交'}
  const job=rows.find(r=>r.type==='evidence' && r.noteId===entry.noteId)
  const missing=!job || !!job.error
  return {job,missing,label:missing?'文字已送达，需补现场':'文字已送达，现场准备中'}
}

export function deliveryAt({through,label},step) {
  if (!through)return label
  return (step>through?'这条意见只送达至第 ':'本条副本已送达至第 ')+through+' 步'
}

// One timeline for the last game, live recording and all feedback entry points.
export function createReplay(app,{newDraft,inspect,lookup,editable}) {
  let active
  const slider=$('seek')
  function markers() {
    // A submitted draft keeps its ID through the outbox and the server receipt.
    const items=new Map()
    for (const row of app.rows) {
      if (row.type==='draft')items.set(row.id,row)
      if (row.type==='job' && row.q.kind==='add')items.set(row.q.feedbackId,row.q)
    }
    for (const item of app.items)items.set(item.feedbackId,item)
    return items.values()
  }
  async function open(entry,onSelect,back,history) {
    const anchor=entry.evidence?.anchor || entry.anchor
    if (active) {
      if (!sameCapture(active.anchor,anchor) || history || active.history)throw Error('请先退出当前回放。')
      return active.choose(entry,onSelect)
    }
    if (app.player.isLoading())throw Error('请等待加载完成。')
    try {
      await app.player.replay(anchor,async(viewer,abort,live,ready,remote)=>{
        history=history || remote
        const {signal}=abort
        const {timeline,last}=viewer
        const closed=Promise.withResolvers()
        let state,dragging=false,pins='',current,receipt,stale,mark=anchor,groups,pending
        const valid=()=>!signal.aborted && active?.update===update
        function paint() {
          if (!state || !valid())return
          const {visible,target,playing,status}=state
          const step=dragging?slider.valueAsNumber:playing?visible.step:target.step
          const busy=dragging || status==='seeking' || status==='pausing'
          if (!dragging)slider.value=step
          $('position').textContent=busy?'定位中 · 第 '+step+' 步':
            '第 '+step+' 步 · '+clock(visible.timeMs/1000)+'.'+Math.floor(visible.timeMs%1000/100)
          $('toggleReplay').textContent=playing?'暂停':step===last?'从头播放':'播放'
          $('previousFrame').disabled=!step
          $('nextFrame').disabled=step===last
          $('atFrame').disabled=busy || !visible?.step
          $('atFrame').hidden=history
          $('replaceMark').hidden=history || !onSelect || stale || !editable(current)
          $('replaceMark').disabled=busy || playing || !step || step===mark.step
          $('toMark').hidden=$('around').hidden=!!entry.tail
          const here=groups.get(step) || []
          const delivered=here.filter(i=>i.evidence).length
          let info
          if (entry.tail)info=here.length?'此处 '+here.length+' 条 · 现场已送达 '+delivered+' 条':''
          else if (stale)info='原修订已变化，保留原文供核对 · '+entry.text
          else info=[current.number && '意见 #'+current.number,history && '只读历史',
            !remote && (step<=receipt.through?'现场已送达':deliveryAt(receipt,step)),
            !$('replaceMark').hidden && !$('replaceMark').disabled && current.impact && '换点将作废整批'].filter(Boolean).join(' · ')
          $('scope').textContent=[remote && '已送达至第 '+last+' 步',info,pending && '退出回放后补交本局现场'].filter(Boolean).join(' · ')
        }
        function update() {
          const latest=lookup(entry)
          stale=!history && !entry.tail && !latest
          current=latest || entry
          receipt=delivery(current,app.rows)
          pending=!live && !history && app.rows.some(r=>r.type==='evidence' && !r.error && sameCapture(r.anchor,anchor))
          mark=current.evidence?.anchor || current.anchor
          groups=new Map()
          for (const item of history?[entry]:markers()) {
            if (!sameCapture(item.anchor,anchor))continue
            const {step}=item.anchor
            if (step>last)continue
            if (!groups.has(step))groups.set(step,[])
            groups.get(step).push(item)
          }
          const counts=[...groups].map(([step,items])=>[step,items.length])
          const key=JSON.stringify(counts)
          if (key!==pins) {
            pins=key
            $('pins').replaceChildren(...counts.map(([step,count])=>{
              const pin=action(String(count),()=>timeline.seek(step))
              pin.title='第 '+step+' 步 · '+count+' 条'
              pin.setAttribute('aria-label',pin.title)
              pin.style.left=step/last*100+'%'
              return pin
            }))
          }
          paint()
        }
        async function choose(next,change) {
          entry=next
          onSelect=change
          update()
          await timeline.seek(mark.step,mark.frameId)
        }
        function selected({step,frameId}) {
          const {source,...original}=anchor
          return {...original,step,frameId,precision:'selected'}
        }
        // Pausing to write can supersede a range read without moving the playhead.
        let pauseId=0
        function pause() {
          pauseId++
          return timeline.pause()
        }
        async function select() {
          pause()
          const {step,frameId}=await timeline.settled()
          if (!valid() || dragging || !step || !frameId)throw Error('请先停在有效的画面。')
          return selected({step,frameId})
        }
        let drawerHidden
        try {
          await timeline.seek(entry.tail?(await viewer.window(last)).before:mark.step,entry.tail?undefined:mark.frameId)
          await timeline.settled()
          signal.throwIfAborted()
          slider.max=last
          active={anchor,history,update,choose,
            followDraft(next,change=onSelect){
              // Only a successful local write can advance the selected draft.
              if (entry.type!=='draft' || entry.id!==(next.feedbackId ?? next.id))return
              entry=next
              onSelect=change
            },
            selection(){
              if (history || dragging || !state?.visible?.step || !['paused','ended'].includes(state.status))return
              return selected(state.visible)
            },
          }
          $('leaveReplay').textContent=live?'返回原局':'退出回放'
          bind($('leaveReplay'),()=>closed.resolve())
          bind($('toggleReplay'),()=>state.playing?pause():viewer.play())
          bind($('previousFrame'),()=>timeline.step(-1))
          bind($('nextFrame'),()=>timeline.step(1))
          bind($('toMark'),()=>timeline.seek(mark.step,mark.frameId))
          bind($('around'),async()=>{
            const id=pauseId,target=state.target
            await timeline.pause()
            const {before,after}=await viewer.window(mark.step)
            if (!valid() || id!==pauseId || state.target!==target || state.playing || dragging)return
            await timeline.seek(before)
            if (valid() && id===pauseId && state.target.step===before)viewer.play(after)
          })
          bind($('atFrame'),async()=>newDraft(await select(),anchor.versionId,true))
          bind($('replaceMark'),async()=>{
            const point=await select()
            update()
            if (!stale && editable(current) && point.step!==mark.step)await onSelect(point,current)
          })
          bind($('frameDetails'),async()=>{
            await pause()
            if (valid())await inspect(current,null,null,history,await timeline.settled())
          })
          slider.oninput=()=>{dragging=true;pause();paint()}
          slider.onchange=slider.onpointerup=slider.onpointercancel=()=>{
            if (!dragging)return
            dragging=false
            return timeline.seek(slider.valueAsNumber)
          }
          update()
          timeline.subscribe(next=>{
            state=next
            if (state.status==='failed')closed.reject(state.error)
            else paint()
          })
          if (history) {
            drawerHidden=$('drawer').hidden
            $('drawer').hidden=true
            $('feedback').hidden=true
          }
          $('replay').hidden=false
          ready()
          void app.refreshUI().catch(problem)
          if (entry.tail)viewer.play()
          await closed.promise
        } finally {
          if (drawerHidden!==undefined) {
            $('drawer').hidden=drawerHidden
            $('feedback').hidden=false
          }
          active=null
          $('replay').hidden=true
          $('pins').replaceChildren()
          for (const button of $('replay').querySelectorAll('button')) button.onclick=null
          slider.oninput=slider.onchange=slider.onpointerup=slider.onpointercancel=null
        }
      },entry,history)
    } catch(error) {
      if (error.code==='missing_archive')await app.db.tx('recent',(row,store)=>{
        if (sameCapture(row?.mark,anchor))store.delete('recent')
      })
      if (entry.tail && error.code==='missing_archive') {
        await app.refreshUI()
        return problem(error)
      }
      toast('无法播放，已切换到状态查看。'+error.message)
      return inspect(entry,onSelect,back,history)
    }
    if (back)await back()
  }
  return {open,selection:()=>active?.selection(),update:()=>active?.update(),
    followDraft:(next,change)=>active?.followDraft(next,change)}
}
