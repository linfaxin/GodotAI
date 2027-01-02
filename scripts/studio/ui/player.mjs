import {bindCapture,playerBase,upload,call,fetchReplay} from '/api.js'
import {startStudioRuntime,recoverStudioRecording,startStudioReplay} from '/runtime.js'
import {$,bind,toast,clock,icon,closeModal,confirm,para,note} from './widgets.mjs'

const run = (id, visible) => { $(id).hidden=!visible }
async function limitDrawing(owner) {
  const state=owner?.status()
  if (!state?.recording || !state.paused || state.received!==state.committed)return
  const release=()=>owner.cover(false).catch(()=>{})
  try {
    await owner.cover(true)
    return release
  } catch { await release() }
}

// Enable only after the paired startup and hardware checks in the V8 plan.
export function createPlayer(app,{limitStartupDrawing=false}={}) {
  let main,trial,waiting=false,closing=false,uploading,drawerPause,previewPause
  let nearLimit=false,activeRecovery,watching,reader
  const recent=()=>app.rows.find(r=>r.type==='recent')
  const viewport=$('viewport')
  // Resize only the outer presentation. Opening the drawer must not resize the game.
  function fit() {
    for (const target of [$('stage'),$('trial'),$('viewer')]) {
      if (target.hidden || !target.offsetWidth || !target.offsetHeight)continue
      target.style.setProperty('--fit',Math.min(viewport.clientWidth/target.offsetWidth,viewport.clientHeight/target.offsetHeight))
    }
  }
  new ResizeObserver(fit).observe(viewport)
  function mount(target,original) {
    target.style.width=original?.style.width || viewport.clientWidth+'px'
    target.style.height=original?.style.height || viewport.clientHeight+'px'
    target.hidden=false
    fit()
  }
  const previewVersion = () => trial?.status().versionId
  const current = () => watching ? null : trial || main
  const status = () => current()?.status()
  const version = () => watching?.versionId || status()?.versionId || app.status.versionId
  const focus = () => current()?.focus()
  function paint() {
    if (closing)return
    run('preparing',waiting)
    run('cancelReplay',waiting && !!watching)
    for (const id of ['pause','finish','mark','replayCurrent','recent','record','play','global'])
      $(id).disabled=waiting || !app.status
    if (waiting)return
    const target=app.status?.proposal?.targetVersion
    run('candidate',!!target && !watching)
    $('history').disabled=!!watching
    $('candidate').classList.toggle('primary',!!target && !current())
    $('record').classList.toggle('primary',!target)
    run('recent',!!recent())
    const state=status()
    if (target) {
      const label=state?.versionId===target?'评价此版':'试玩新版 · '+app.status.proposal.members.length+' 条'
      if ($('candidate').textContent!==label)$('candidate').textContent=label
    }
    const restoreStage=$('stage').hidden && !!state && !trial
    run('stage',!!state && !trial)
    run('viewer',!!watching)
    if (restoreStage)fit()
    run('trial',!!trial)
    run('intro',!state && !watching)
    run('run',!!state)
    run('finish',!!state)
    run('pause',!!state?.recording)
    run('mark',!!state?.recording)
    run('replayCurrent',!!state?.recording)
    $('mark').disabled=$('replayCurrent').disabled=!state?.received
    $('mark').title=state?.received?'':'请先操作游戏，初始画面不能作为现场。'
    const mode=watching?'回放':trial?'预览':'试玩'
    const accepted=app.status?.versionId
    const viewing=watching || state
    $('context').textContent=!viewing?'':(watching?'回放 '+version()+' · ':'')+
      (version()===accepted?'已采纳版':'当前采纳 '+accepted)
    $('context').title=viewing?mode+' '+version()+' · 当前采纳 '+accepted:''
    if (!state) return
    const {recording,paused,committed,received}=state
    $('finish').lastChild.textContent=!trial?'结束本局':main?'返回原局 '+main.status().versionId:'结束预览'
    $('playing').textContent=mode+' '+state.versionId
    $('capture').classList.toggle('live',recording&&!paused)
    if (!recording) $('capture').textContent=state.recordingId?'录制已停止 · 已存至第 '+committed+' 步':'本次未录制'
    else if (!paused && received===0) $('capture').textContent='等待首步 · 请在游戏内操作'
    else $('capture').textContent=(paused?'已暂停 ':'录制中 ')+clock(received/60)
    $('capture').title='已接收 '+received+' 步，已保存 '+committed+' 步。时间按每秒 60 步估算。'
    const label=paused?'继续':'暂停'
    if ($('pause').textContent!==label) {
      $('pause').textContent=label
      icon($('pause'),paused?'play':'pause')
    }
    if (state.error) app.notice('game','运行提示 · '+state.error)
    if (recording && !nearLimit && received>=34200) {
      nearLimit=true
      app.notice('game','本局录制即将达到步数上限，请尽快保存意见。录制结束后的建议将只包含文字。')
    }
  }
  async function stopMain(owner) {
    try {
      if (owner.status().recording) await owner.end()
    } finally {
      await Promise.allSettled([uploading,activeRecovery])
      main=null
      await owner.close()
    }
  }
  async function togglePause() {
    const owner=current()
    if (waiting || !owner?.status().recording) return
    if (owner.status().paused) {
      await owner.resume()
      if (owner===current()) { drawerPause=null;focus() }
    } else await owner.pause()
    paint()
  }
  async function pauseForDrawer() {
    if (waiting || drawerPause) return
    const owner=current()
    if (owner?.status().recording && !owner.status().paused) {
      await owner.pause()
      if (owner===current() && owner.status().paused)drawerPause=owner
      paint()
    }
  }
  async function resumeFromDrawer() {
    if (waiting || watching) return
    if (trial) return focus()
    const paused=drawerPause
    drawerPause=null
    if (current() && paused===current() && paused.status().paused) await paused.resume()
    focus()
    paint()
  }
  async function open(versionId,{record=false,preview=false,replace}={}) {
    if (trial && trial.status().versionId===versionId && preview) {closeModal();focus();return}
    if (waiting || watching || closing || (!replace && (trial || (!preview && main)))) throw Error('请先结束当前预览。')
    waiting=true
    closeModal()
    $('startError').textContent=''
    $('loadingText').textContent='准备试玩 '+versionId+'…'
    paint()
    const target=$(preview?'trial':'stage')
    // A dialog may restore focus to the button that launched the preview.
    // Respect navigation and typing while the game is loading.
    const owner=document.activeElement
    let moved=false
    const leave=()=>{moved=true}
    window.addEventListener('blur',leave)
    document.addEventListener('focusin',leave)
    let release
    try {
      if (!preview) await Promise.allSettled([uploading,activeRecovery])
      else if (current()?.status().recording&&!main.status().paused) {
        previewPause=main
        await main.pause()
        if (!main.status().paused) throw Error('旧局暂停未确认，暂未打开新版。')
      }
      if (preview && limitStartupDrawing)release=await limitDrawing(main)
      const base=await playerBase(versionId)
      if (replace)await replace()
      app.notice('game','')
      mount(target)
      const runtime=await startStudioRuntime({
        playerBase:base,container:target,record,versionId,projectId:app.status.projectId,
        onStatus:state=>{
          if (state?.error&&state.runId===status()?.runId)app.notice('game',state.error)
        },
      })
      if (preview) trial=runtime
      else { main=runtime;nearLimit=false }
      if (record) {
        const info=runtime.status()
        if (info.recordingId) {
          void bindCapture(runtime).catch(e=>app.notice('upload','现场等待授权。'+e.message))
          try {
            await app.db.put({type:'run',created:Date.now(),id:'run:'+info.recordingId,mark:{...info,timeline:'original'}})
          } catch (error) {app.notice('game','无法保存本局恢复记录，刷新前请发送所有意见。'+error.message)}
        }
      }
      if (!moved && current()===runtime && !runtime.status().paused && document.hasFocus() &&
          !document.querySelector('dialog[open]') && target.offsetWidth &&
          (document.activeElement===owner || document.activeElement===document.body)) runtime.focus()
      if (!target.contains(document.activeElement)) toast('点击游戏画面开始操作')
    } catch(error) {
      if (preview) {
        app.notice('game','预览未启动。'+error.message)
        await restore(previewPause)
        previewPause=null
        if ($('drawer').hidden && !main?.status().paused)focus()
      } else if (current()) throw error
      else $('startError').textContent=(record?'录制未启动。可选择仅试玩。':'启动失败。')+error.message
    } finally {
      window.removeEventListener('blur',leave)
      document.removeEventListener('focusin',leave)
      await release?.()
      waiting=false
      paint()
      app.refreshUI()
    }
  }
  async function remember(info) {
    await app.db.tx('recent',(_,store)=>{
      const run='run:'+info.recordingId
      if (info.committed>0)store.put({id:'recent',type:'recent',created:Date.now(),
        mark:{...info,timeline:'original',step:info.committed}})
      store.delete(run)
    })
  }
  async function restore(owner) {
    if (main && main.status().paused && (main===owner || (drawerPause===main && $('drawer').hidden))) {
      drawerPause=null
      await main.resume()
    }
  }
  async function finish(keepPaused=false) {
    if (trial) {
      const old=trial
      await old.close()
      trial=null
      if (!keepPaused) {await restore(previewPause);previewPause=null}
      await app.refreshUI()
      if (!keepPaused && $('drawer').hidden && !main?.status().paused)focus()
    } else if (main) {
      const owner=main
      closing=true
      drawerPause=null
      try {
        await stopMain(owner)
      } finally {
        closing=false
        // An interrupted recording can still have a committed, playable prefix.
        const info=owner.status()
        if (info.recordingId) {
          await remember(info)
          if (info.committed>0) app.notice('recovery','')
          app.wake()
        }
        await app.refreshUI()
      }
      if (owner.status().committed>0) toast('本局已结束，仍可补写意见。')
    }
    app.notice('game','')
  }
  function switchRecording({proposalId,targetVersion}) {
    const old=main,preview=trial
    const replace=async()=>{
      const {proposal}=await call({kind:'status'})
      if (proposal?.proposalId!==proposalId || proposal.targetVersion!==targetVersion || main!==old || trial!==preview)
        throw Error('提案或当前试玩已变化，请重新核对。')
      if (trial) {previewPause=null;await finish(true)}
      if (main)await finish()
    }
    const change=()=>open(targetVersion,{record:true,replace})
    if (!current())return change()
    confirm('录制 '+targetVersion+'？',[
      para('本次试玩将结束，改为从头录制新版。'),
      old?.status().recording && note('先保存 '+old.status().versionId+' 的录制。仍可补写旧局意见，不能继续原局。')
    ],'确认切换并录制',change)
  }
  // A live archive and recovery must never share a Worker pool.
  async function withArchive(mark,fn,entry,signal) {
    if (main && main.status().recordingId===mark.recordingId) return fn(main)
    if (main?.status().recordingId) throw Error('当前正在录制另一局，请在该局结束后重试。')
    if (activeRecovery || closing) throw Error('正在读取其他现场，请稍后重试。')
    activeRecovery=(async()=>{
      let archive,remote=false
      try { archive=await recoverStudioRecording(mark) }
      catch (error) {
        if (error.code!=='missing_archive' || !entry?.evidence)throw error
        const file=await fetchReplay(entry,signal)
        signal.throwIfAborted()
        archive=await recoverStudioRecording(mark,{file,through:entry.evidence.through})
        remote=true
      }
      try {return await fn(archive,remote)}
      finally {await archive.close()}
    })()
    try {return await activeRecovery}
    finally {activeRecovery=null}
  }
  // Use the live reader for this run. A recovered archive keeps the existing
  // exclusive recovery lease until the viewer closes, then the outbox wakes.
  async function replay(mark, show,entry,history) {
    if (waiting || watching || closing)throw Error('请先退出当前回放或等待加载完成。')
    if (main?.status().recordingId && main.status().recordingId!==mark.recordingId)
      throw Error('请在当前录制结束后回放其他局。')
    if (trial || (main && !main.status().recordingId)) {
      if (!window.confirm('回放会结束未录制的试玩，之后需从头开始。继续吗？'))return
      if (trial)await finish(true)
      if (main && !main.status().recordingId)await finish()
    }
    const owner=main
    const resume=owner?.status().recording && !owner.status().paused ? owner : previewPause
    previewPause=null
    let release
    const abort=new AbortController()
    const {signal}=abort
    watching=mark
    waiting=true
    closeModal()
    $('loadingText').textContent='准备原版回放…'
    $('cancelReplay').onclick=()=>{
      $('loadingText').textContent='正在退出回放…'
      abort.abort()
    }
    paint()
    try {
      app.feedback.updateSend()
      if (resume && !resume.status().paused)await resume.pause()
      if (owner && (!owner.status().paused || !owner.status().recording))throw Error('原局暂停未确认。')
      // Cancel only the wait. The upload still owns the archive until it finishes.
      if (!owner && uploading)await Promise.race([
        uploading,new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
      ])
      signal.throwIfAborted()
      if (owner && limitStartupDrawing)release=await limitDrawing(owner)
      await withArchive(mark,async (archive,remote)=>{
        signal.throwIfAborted()
        const status=archive.status()
        if (!status.committed || status.projectId!==app.status.projectId || status.versionId!==mark.versionId)
          throw Error('没有可回放的原版记录。')
        const base=await playerBase(status.versionId,signal)
        signal.throwIfAborted()
        mount($('viewer'),owner && $('stage'))
        reader=archive
        const viewer=await startStudioReplay($('viewer'),base,archive,mark,signal,history||remote?entry.evidence?.through:undefined)
        try {
          signal.throwIfAborted()
          await show(viewer,abort,!!owner,()=>{
            void release?.()
            release=undefined
            waiting=false
            paint()
            app.wake()
          },remote)
        } finally {
          waiting=true
          await viewer.close()
        }
      },entry,signal)
    } catch(error) {
      if (!signal.aborted)throw error
    } finally {
      await release?.()
      $('cancelReplay').onclick=null
      reader=null
      watching=null
      waiting=false
      $('viewer').hidden=true
      paint()
      await restore(resume)
      focus()
      app.wake()
      await app.refreshUI()
    }
  }
  async function frame(mark) {
    if (reader && mark.recordingId===watching.recordingId)
      return {...await reader.readFrame(mark),through:reader.status().committed}
    return withArchive(mark,async runtime=>{
      const frame=await runtime.readFrame(mark)
      return {...frame,through:runtime.status().committed}
    })
  }
  async function recoverLast(db) {
    const rows=await db.rows()
    const interrupted=rows.findLast(v=>v.type==='run')
    if (!interrupted) return
    if (rows.find(v=>v.type==='recent')?.created>interrupted.created) return db.remove(interrupted.id)
    try {
      const state=await withArchive(interrupted.mark,archive=>archive.status())
      app.notice('recovery','上次试玩已中断，'+state.versionId+' 已保留到第 '+state.committed+' 步。未发送的意见可在「反馈」中继续填写。')
      await remember(state)
      await app.refreshUI()
    } catch (error) {
      if (error.code==='missing_archive') {
        await db.remove(interrupted.id)
        return
      }
      app.notice('recovery','旧局正在另一页使用或尚未恢复。请在原录制页补写现场，仍可提交全局建议。')
    }
  }
  async function delayTask(db,task,error) {
    const failures=(task.failures||0)+1
    const delay=Math.min(30000,1200*2**Math.min(failures,5))
    const permanent=['missing_archive','archive_too_large','wrong_build','wrong_frame','wrong_recording','wrong_note','evidence_mismatch'].includes(error.code)
    const missing=error.code==='missing_note' && failures>=3
    const hint=error.message || '本机服务尚未确认这条批注。'
    await db.patch(task.id,{failures,nextAttempt:Date.now()+delay,error:(permanent||missing)?hint:null})
  }
  async function sendEvidence(db,group) {
    const {saved}=await call({kind:'reuse',notes:group.map(({feedbackId,revisionId,noteId})=>({feedbackId,revisionId,noteId}))})
    if (saved.length) {
      for (const id of saved)await db.remove(id)
      await app.refresh()
      group=group.filter(task=>!saved.includes(task.noteId))
      if (!group.length)return
    }
    await withArchive(group[0].anchor,async runtime=>{
      const ready=[]
      for (const task of group) {
        const s=runtime.status()
        // readFrame waits on a fixed commit barrier. A moving lag cutoff can starve a busy game forever.
        if (!task.anchor.step || (!s.recording && task.anchor.step>s.committed)) {
          await db.patch(task.id,{error:'没有对应的已保存步骤。请重选现场或补录。'})
          continue
        }
        const {noteId,revisionId,feedbackId}=task
        try {
          const {frameId}=await runtime.readFrame(task.anchor)
          ready.push({feedbackId,revisionId,noteId,anchor:{...task.anchor,frameId}})
        } catch(error) {
          if (['busy','not_ready'].includes(error.code)) break
          await db.patch(task.id,{error:error.message})
        }
      }
      if (!ready.length) return
      const {file,through}=await runtime.snapshot()
      const notes=ready.filter(n=>n.anchor.step<=through)
      if (!notes.length) return
      const grant=await bindCapture(runtime)
      const {saved}=await upload(file,notes,grant)
      for (const n of notes) {
        if (saved.includes(n.noteId)) await db.remove(n.noteId)
        else await delayTask(db,group.find(t=>t.id===n.noteId),{code:'missing_note'})
      }
      if (saved.length)await app.refresh()
    })
  }
  function pump(db,tasks) {
    if (uploading||activeRecovery||closing||waiting) return
    if (!tasks.length) {app.notice('upload','');return}
    const ready=tasks.filter(t=>!t.nextAttempt || t.nextAttempt<=Date.now())
    if (!ready.length) return
    const id=main?.status().recordingId ?? ready[0].anchor.recordingId
    const group=ready.filter(t=>t.anchor.recordingId===id).slice(0,128)
    if (!group.length) {
      app.notice('upload','文字已收，其他局的现场将在本局结束后补交。')
      return
    }
    uploading=sendEvidence(db,group).then(()=>app.notice('upload',''),async e=>{
      app.notice('upload','文字已收，现场待补。'+e.message)
      await Promise.all(group.map(task=>delayTask(db,task,e)))
    }).catch(e=>app.notice('upload','尚未保存同步进度。'+e.message))
      .finally(()=>{ uploading=null;app.refreshUI() })
  }
  bind($('record'),()=>open(app.status.versionId,{record:true}))
  bind($('play'),()=>open(app.status.versionId))
  bind($('pause'),togglePause)
  bind($('replayCurrent'),()=>{
    const mark=current()?.mark()
    if (mark?.step) return app.feedback.view({anchor:mark,tail:true})
  })
  bind($('recent'),()=>app.feedback.view({anchor:recent().mark,tail:true}))
  bind($('finish'),()=>{
    if (waiting || watching || closing) return
    if (trial || !status()?.recording) return finish()
    confirm('结束本局？',[document.createTextNode('保存已录内容。结束后仍可补写意见，原局不再继续。')],'结束并保存',async()=>{
      closeModal()
      await finish()
    })
  })
  setInterval(paint,250)
  return { current,status,version,replay,watching:()=>watching,previewVersion,focus,paint,pauseForDrawer,resumeFromDrawer,frame,recoverLast,pump,
    isLoading:()=>waiting,switchRecording,preview:versionId=>open(versionId,{preview:true}) }
}
