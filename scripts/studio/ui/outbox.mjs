// The local journal is scoped to a single, authenticated project history. Keep game
// recording persistence separate: a browser transaction cannot commit a server RPC.
export const uuid = () => crypto.randomUUID()
const changed = () => { throw Error('另一页已修改这条记录，请刷新核对。原文仍可复制。') }
export const retryable = error => !error.code || ['busy', 'unavailable', 'timeout', 'offline', 'unauthorized'].includes(error.code)
const stamp = () => ({id: uuid(), created: Date.now()})

// Match the ledger's UTF-16 limit. Validate the final wire value, never trim
// or truncate a draft while the creator is still editing it.
export function lengthError(text) {
  const extra=text.length-2048
  return extra>0?'超出 '+extra+' 个字符单位（上限 2048，部分表情占多个单位）。':''
}

export function openJournal({projectId, historyId}) {
  const name = 'godotai.studio.' + JSON.stringify([projectId, historyId])
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.onupgradeneeded = () => request.result.createObjectStore('journal', {keyPath:'id'})
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => db.close()
      resolve(new Journal(db))
    }
  })
}

export class Journal {
  constructor(db) { this.db = db }

  // Keep all work within the IDB request callback. Resolve only after commit.
  async tx(id, fn, mode = 'readwrite') {
    return new Promise((resolve, reject) => {
      const txn = this.db.transaction('journal',mode)
      const store = txn.objectStore('journal')
      const read = id === null ? store.getAll() : store.get(id)
      let result
      read.onsuccess = () => {
        try { result = fn(read.result, store) }
        catch (error) { txn.abort(); reject(error) }
      }
      txn.oncomplete = () => resolve(result)
      txn.onabort = () => reject(txn.error || Error('浏览器保存中断'))
    })
  }
  rows() { return this.tx(null, all => all.sort((a,b) => a.created - b.created),'readonly') }
  get(id) { return this.tx(id, r => r,'readonly') }
  remove(id) { return this.tx(id,(_,s) => s.delete(id)) }
  put(row) { return this.tx(row.id,(_,s) => {s.put(row);return row}) }
  draft(sourceVersion, anchor = null, text = '') {
    return this.put({...stamp(), type:'draft', sourceVersion, anchor, text, token:uuid()})
  }
  changeDraft(draft, value) {
    const updated = {...draft,...value,token:uuid()}
    return this.tx(draft.id,(previous,s) => {
      if (!previous || previous.token !== draft.token) {
        if (!value) return // Discard this tab's copy only.
        changed()
      }
      if (!value) s.delete(draft.id)
      else s.put(updated)
      return updated
    })
  }
  // A double click or another tab cannot enqueue an already submitted draft.
  submit(drafts) {
    return this.tx(null,(all,s) => {
      const rows = new Map(all.map(v => [v.id,v]))
      const conflicts = []
      const added = []
      for (const draft of drafts) {
        const d = rows.get(draft.id)
        if (!d) continue
        if (d.type !== 'draft' || d.token !== draft.token) {
          conflicts.push(d.id)
          continue
        }
        if (!d.text.trim() || lengthError(d.text.trim())) continue
        const q = {feedbackId:d.id, sourceVersion:d.sourceVersion, kind:'add'}
        s.add(job(q,d))
        s.delete(d.id)
        rows.delete(d.id)
        added.push(q)
      }
      return {count:added.length,added,conflicts}
    })
  }
  // An edit of a queued operation depends on the precise previous receipt. Never
  // infer a server revision from the length of the queue.
  enqueue(kind, item, draft = null, after = null, replaceFailed = null) {
    const {feedbackId, head, impact} = item
    return this.tx(null,(all,s) => {
      const queue = all.filter(r=>r.type === 'job' && r.q.feedbackId === feedbackId)
      const tail = queue.find(r=>!queue.some(next=>next.after===r.id))
      if (replaceFailed) {
        if (!queue.some(r=>r.id===replaceFailed && r.error)) changed()
        for (const r of queue) s.delete(r.id)
      } else if ((tail?.id ?? null) !== after || queue.some(r=>r.error)) changed()
      // A request that never left IndexedDB can be replaced locally. Changing
      // the job ID also prevents an old editor in another tab overwriting it.
      if (!replaceFailed && kind==='edit' && tail && !tail.started && ['add','edit'].includes(tail.q.kind)) {
        const {kind,sourceVersion,head,impact}=tail.q
        s.delete(tail.id)
        s.add({...job({kind,feedbackId,sourceVersion,head,impact},draft),after:tail.after,sourceVersion:item.sourceVersion})
        return 'queued'
      }
      if (kind==='withdraw' && queue.some(r=>r.q.kind==='add' && !r.started)) {
        for (const r of queue) s.delete(r.id)
        return 'cancelled'
      }
      const q = {kind, feedbackId, ...(!after && {head,impact:impact ?? null})}
      s.add({...job(q,draft), after, sourceVersion:item.sourceVersion})
      return 'queued'
    })
  }
  begin(id) {
    return this.tx(id,(r,s)=>{
      if (!r || r.after || r.error) return
      if (!r.started) s.put({...r,started:true})
      return r
    })
  }
  // Commit the receipt and release its successor in one transaction.
  receipt(id, {applied,current:server}, task) {
    return this.tx(null,(all,s)=>{
      const current = all.find(r=>r.id===id)
      if (!current) return
      if (current.q.feedbackId !== applied?.feedbackId ||
          (current.q.revisionId && current.q.revisionId !== applied.revisionId) ||
          applied.head == null) throw Error('回执不匹配，正在核对')
      s.delete(id)
      const next = all.find(r=>r.after === id)
      if (next) s.put({...next,after:null,q:{...next.q,head:applied.head,impact:applied.impact ?? null}})
      // A late acknowledgement may predate a withdrawal or new revision.
      // Recovery can still attach evidence to a claimed item with the same revision.
      const item=server ?? applied
      for (const r of all)
        if (r.type==='evidence' && r.feedbackId===item.feedbackId &&
            (r.noteId!==item.noteId || item.status==='withdrawn')) s.delete(r.id)
      if (task) s.put(task)
      return item
    })
  }
  // A stale response cannot recreate evidence already removed in another tab.
  patch(id,values) {
    return this.tx(id,(r,s)=>{
      if (r) s.put({...r,...values})
    })
  }
  dropConflict(itemId, failedId) {
    return this.tx(null,(all,s)=>{
      if (!all.some(r=>r.id===failedId && r.error)) changed()
      for(const row of all)
        if (row.type==='job' && row.q.feedbackId===itemId) s.delete(row.id)
    })
  }
}

export function evidenceTask(item,created=Date.now()) {
  const {feedbackId,noteId,noteRevisionId:revisionId,anchor}=item
  return {id:noteId,type:'evidence',created,feedbackId,revisionId,noteId,anchor}
}

function job(q,draft) {
  const row=stamp()
  q.opId=row.id
  if (draft) {
    q.revisionId=uuid()
    q.text=draft.text.trim()
    if (!q.text) throw Error('请填写反馈内容')
    if (lengthError(q.text)) throw Error(lengthError(q.text))
    if (draft.anchor) Object.assign(q,{anchor:draft.anchor, noteId:uuid()})
    else if (q.kind === 'edit') Object.assign(q,{anchor:null,noteId:null})
  }
  return {...row,type:'job',q,started:false}
}

export async function flushJobs(db,call,onReceipt) {
  const rows = await db.rows()
  const ready = rows.filter(r=>r.type==='job' && !r.after && !r.error)
  let sent = 0, conflicts = 0, transient
  // Bound concurrency across independent feedback items.
  async function drain() {
    while (ready.length) {
      const job=await db.begin(ready.shift().id)
      if (!job) continue
      // Bound this local write and receipt lookup. A timeout can follow a commit,
      // so keep the started job and reconcile the same operation on retry.
      const signal=AbortSignal.timeout(2000)
      try {
        let result
        if (job.started) {
          try { result=await call({kind:'operation',opId:job.id},signal) }
          catch (e) { if (e.code!=='not_found') throw e }
        }
        // A busy receipt reserves the exact request, but does not apply it.
        if (!result || result.outcome==='unknown' || result.rejected?.code==='busy') result=await call(job.q,signal)
        if (result.outcome === 'rejected') throw Object.assign(Error(result.rejected.message),result.rejected)
        const {applied,current=applied}=result
        const needsNote=current.noteId && current.noteId===applied.noteId && !current.evidence &&
          current.status!=='withdrawn' && (job.q.kind==='restore' || current.noteRevisionId===applied.revisionId)
        const task=needsNote?evidenceTask(applied,job.created):null
        const item=await db.receipt(job.id,result,task)
        if (item)onReceipt?.(item,job.q)
        sent++
      } catch (error) {
        if (signal.aborted || retryable(error)) { transient=error; return }
        await db.patch(job.id,{error:error.message,code:error.code})
        conflicts++
      }
    }
  }
  await Promise.all(Array.from({length:Math.min(ready.length,4)},drain))
  return {sent,conflicts,transient}
}
