import {bindCapture,playerBase,upload} from '/api.js'
import {startStudioRuntime,recoverStudioRecording} from '/runtime.js'
import {$,bind,toast,clock,icon,closeModal,confirm,para,note} from './widgets.mjs'

const run = (id, visible) => { $(id).hidden=!visible }
export function createPlayer(app) {
  let main,trial,finished=false,waiting=false,closing=false,uploading,drawerPause,previewPause
  let nearLimit=false,activeRecovery
  const previewVersion = () => trial?.status().versionId
  const current = () => trial || (finished ? null : main)
  const status = () => current()?.status()
  const version = () => status()?.versionId || app.status.versionId
  const focus = () => current()?.focus()
  function paint() {
    if (closing)return
    if (waiting) { $('preparing').hidden=false;return }
    const target=app.status?.proposal?.targetVersion
    run('candidate',!!target)
    if (target) {
      const label=previewVersion()===target?'评价此版':target+' 可试玩'
      if ($('candidate').textContent!==label)$('candidate').textContent=label
    }
    const state=status()
    run('stage',!!state && !trial)
    run('trial',!!trial)
    run('intro',!state)
    run('run',!!state)
    run('finish',!!state)
    run('pause',!!state?.recording)
    run('mark',!!state?.recording)
    run('preparing',waiting)
    $('record').disabled=$('play').disabled=!app.status || waiting
    if (!state) return
    const {recording,paused,committed,received}=state
    const step = recording?received:committed
    $('finish').lastChild.textContent=trial?'退出预览':'结束本局'
    $('playing').textContent='试玩 '+state.versionId
    $('capture').classList.toggle('live',recording&&!paused)
    $('capture').textContent=recording ?
      (paused?'已暂停 ':'录制中 ')+clock(step/60) :
      state.recordingId?'录制已停止 · 已存至第 '+committed+' 步':'本次未录制'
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
  async function disposeMain() {
    closing=true
    try {
      await Promise.allSettled([uploading,activeRecovery])
      const old=main
      main=null
      await old?.close()
    } finally {closing=false}
  }
  async function togglePause() {
    const owner=current()
    if (!owner?.status().recording) return
    if (owner.status().paused) {
      await owner.resume()
      if (owner===current()) { drawerPause=null;focus() }
    } else await owner.pause()
    paint()
  }
  async function pauseForDrawer() {
    if (drawerPause) return
    const owner=current()
    if (owner?.status().recording && !owner.status().paused) {
      await owner.pause()
      if (owner===current() && owner.status().paused)drawerPause=owner
      paint()
    }
  }
  async function resumeFromDrawer() {
    const paused=drawerPause
    drawerPause=null
    if (current() && paused===current() && paused.status().paused) await paused.resume()
    focus()
    paint()
  }
  async function open(versionId,record,preview=false) {
    if (trial && trial.status().versionId===versionId && preview) {closeModal();focus();return}
    if (waiting || trial || (!preview&&current())) throw Error('请先结束当前预览。')
    waiting=true
    closeModal()
    $('startError').textContent=''
    $('preparing').lastElementChild.textContent='准备试玩 '+versionId+'…'
    paint()
    const target=$(preview?'trial':'stage')
    try {
      if (!preview) await disposeMain()
      else if (current()?.status().recording&&!main.status().paused) {
        await main.pause()
        if (!main.status().paused) throw Error('旧局暂停未确认，暂未打开新版。')
        previewPause=main
      }
      const base=await playerBase(versionId)
      app.notice('game','')
      target.hidden=false
      const runtime=await startStudioRuntime({
        playerBase:base,container:target,record,versionId,projectId:app.status.projectId,
        onStatus:state=>{
          if (state?.error&&state.runId===status()?.runId)app.notice('game',state.error)
        },
      })
      if (preview) trial=runtime
      else { main=runtime;finished=false;nearLimit=false }
      if (record) {
        const info=runtime.status()
        if (info.recordingId) {
          void bindCapture(runtime).catch(e=>app.notice('upload','现场等待授权。'+e.message))
          try {
            await app.db.put({type:'run',created:Date.now(),id:'run:'+info.recordingId,mark:{...info,timeline:'original'}})
          } catch (error) {app.notice('game','无法保存本局恢复记录，刷新前请发送所有意见。'+error.message)}
        }
      }
      toast('点击游戏画面开始操作')
      app.refreshUI()
    } catch(error) {
      if (preview) {
        app.notice('game','预览未启动。'+error.message)
        if (previewPause && main===previewPause && main.status().paused) await main.resume()
        previewPause=null
      } else $('startError').textContent=(record?'录制未启动。可选择仅试玩。':'启动失败。')+error.message
    } finally { waiting=false;paint() }
  }
  async function finish() {
    if (waiting) return
    if (trial) {
      const old=trial
      await old.close()
      trial=null
      if (previewPause && main===previewPause && main.status().paused) await main.resume()
      previewPause=null
    } else if (main && !finished) {
      if (main.status().recording) await main.end()
      finished=true
      drawerPause=null
      const info=main.status()
      if (info.recordingId) {
        // Release the OPFS lock before starting another recording or switching tabs.
        await disposeMain()
        await app.db.remove('run:'+info.recordingId)
        toast('本局已结束，仍可补写意见。')
        app.wake()
      } else await disposeMain()
    }
    app.notice('game','')
    paint()
    app.refreshUI()
  }
  function switchRecording(versionId) {
    const old=main,preview=trial
    const change=async()=>{
      await app.refresh()
      if (app.status.proposal?.targetVersion!==versionId || main!==old || trial!==preview)
        throw Error('提案或当前试玩已变化，请重新核对。')
      await playerBase(versionId)
      if (trial) {previewPause=null;await finish()}
      if (current())await finish()
      await open(versionId,true)
    }
    if (!current())return change()
    confirm('录制 '+versionId+'？',[
      para('本次试玩将结束，改为从头录制新版。'),
      old?.status().recording && note('先保存 '+old.status().versionId+' 的录制。仍可补写旧局意见，不能继续原局。')
    ],'确认切换并录制',change)
  }
  // A live archive and recovery must never share a Worker pool.
  async function withArchive(mark,fn) {
    if (main?.status().recordingId===mark.recordingId) return fn(main)
    if (main?.status().recordingId && !finished) throw Error('当前正在录制另一局，请在该局结束后重试。')
    if (activeRecovery || closing) throw Error('正在读取其他现场，请稍后重试。')
    activeRecovery=(async()=>{
      if (main && finished) { const old=main;main=null;await old.close() }
      const archive=await recoverStudioRecording(mark)
      try {return await fn(archive)}
      finally {await archive.close()}
    })()
    try {return await activeRecovery}
    finally {activeRecovery=null}
  }
  async function frame(mark) {
    return withArchive(mark,async runtime=>{
      const frame=await runtime.readFrame(mark)
      return {...frame,through:runtime.status().committed}
    })
  }
  async function recoverLast(db) {
    const interrupted=(await db.rows()).filter(v=>v.type==='run').at(-1)
    if (!interrupted) return
    try {
      const state=await withArchive(interrupted.mark,archive=>archive.status())
      app.notice('recovery','上次试玩已中断，'+state.versionId+' 已保留到第 '+state.committed+' 步。草稿可在反馈中继续填写。')
      await db.remove(interrupted.id)
    } catch {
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
    await withArchive(group[0].anchor,async runtime=>{
      const ready=[]
      for (const task of group) {
        const s=runtime.status()
        // saveNote waits on a fixed commit barrier. A moving lag cutoff can starve a busy game forever.
        if (!task.anchor.step || (!s.recording && task.anchor.step>s.committed)) {
          await db.patch(task.id,{error:'没有对应的已保存步骤。请重选现场或补录。'})
          continue
        }
        const {noteId,revisionId,feedbackId,text}=task
        try {
          const anchor=await runtime.saveNote(task.anchor,noteId,text)
          ready.push({feedbackId,revisionId,text,noteId,anchor})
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
  bind($('record'),()=>open(app.status.versionId,true))
  bind($('play'),()=>open(app.status.versionId,false))
  bind($('pause'),togglePause)
  bind($('finish'),()=>{
    if (trial || !status()?.recording) return finish()
    confirm('结束本局？',[document.createTextNode('保存已录内容。结束后仍可补写意见，原局不再继续。')],'结束并保存',async()=>{
      await finish()
      closeModal()
    })
  })
  setInterval(paint,250)
  return { current,status,version,previewVersion,focus,paint,pauseForDrawer,resumeFromDrawer,frame,recoverLast,pump,
    isLoading:()=>waiting,switchRecording,preview:versionId=>open(versionId,false,true) }
}
