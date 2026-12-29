import {call} from '/api.js'
import {openJournal,flushJobs} from './outbox.mjs'
import {createPlayer} from './player.mjs'
import {createFeedback} from './feedback.mjs'
import {createReviews} from './reviews.mjs'
import {$,bind,initWidgets,problem,explain,toast} from './widgets.mjs'

initWidgets()
const notices=new Map()
const app={items:[],rows:[],refresh,refreshUI,notice,wake}
app.player=createPlayer(app)
app.reviews=createReviews(app)
const feedback=createFeedback(app)
function notice(source,text) {
  if (text) notices.set(source,text)
  else notices.delete(source)
  const next=[...notices.values()].join('　')
  if ($('notice').textContent!==next) $('notice').textContent=next
  $('notice').hidden=!next
}
let readSequence=0, uiSequence=0
async function refresh() {
  const seq=++readSequence
  const status=await call({kind:'status'})
  if (app.status && (app.status.historyId!==status.historyId || app.status.projectId!==status.projectId))
    throw Error('当前服务的项目身份已经改变，请重新打开 Studio。')
  if (!app.db) app.db=await openJournal(status)
  if (!app.status || status.cursor!==app.cursor) {
    const items=[]
    let page=null, snapshot, cursor
    do {
      const result=await call({kind:'list',...(page&&{page})})
      if (result.historyId!==status.historyId || (snapshot && snapshot!==result.snapshot)) throw Error('列表已过期，请重新获取。')
      items.push(...result.items)
      page=result.page
      snapshot=result.snapshot
      cursor=result.cursor
    } while(page)
    if (seq!==readSequence) return
    app.items=items
    // A mutation while paging should force a fresh status on the next tick.
    app.cursor=Math.min(status.cursor,cursor)
  }
  if (seq!==readSequence) return
  app.status=status
  $('connection').textContent='本机已连接'
  $('connection').className='online'
  $('title').textContent=$('name').textContent=status.projectPath?.split('/').filter(Boolean).at(-1) || status.projectId
  document.title=$('title').textContent+' · GodotAI Studio'
  $('path').textContent=status.projectPath || ''
  $('version').textContent=status.versionId
  $('description').textContent='已采纳 '+status.versionId+'。试玩时标记现场，稍后一起发送多条意见。'
  $('candidate').hidden=!status.proposal
  if (status.proposal)$('candidate').textContent=status.proposal.targetVersion+' 可试玩'
  $('changed').hidden=!status.dirty
  if (status.dirty)$('changed').textContent='原目录有变动。直接试玩仍将打开已采纳版，在「版本」里查看差异或导入。'
  app.player.paint()
  await refreshUI()
}
async function refreshUI() {
  if (!app.db) return
  const seq=++uiSequence
  const rows=await app.db.rows()
  if (seq!==uiSequence) return
  app.rows=rows
  notice('decision',rows.some(app.reviews.isPending)?'有操作未确认，请到版本记录核对。':'')
  feedback.render()
}
function offline(error) {
  $('connection').textContent='连接中断'
  $('connection').className='offline'
  notice('service',explain(error)+'　本机已存内容会保留，请恢复原服务。')
}
let running=false,requested=false,timer,retry=0
function wake() {
  requested=true
  clearTimeout(timer)
  if (!running) timer=setTimeout(tick,40)
}
async function tick() {
  if (running) return
  running=true
  requested=false
  try {
    if (!app.db) return
    const state=await call({kind:'status'})
    if (state.historyId!==app.status.historyId || state.projectId!==app.status.projectId) throw Error('服务已切换项目，停止同步。请重新打开原工程。')
    const res=await flushJobs(app.db,call)
    if (res.transient)throw res.transient
    notice('service','')
    if (res.conflicts)toast('有意见需要重新确认，其他意见已继续发送。')
    if (res.sent || res.conflicts || state.cursor!==app.cursor || $('connection').className!=='online' ||
        state.dirty!==app.status.dirty) await refresh()
    else await refreshUI()
    const evidence=app.rows.filter(r=>r.type==='evidence' && !r.error)
    app.player.pump(app.db,evidence)
    if (res.sent && app.rows.some(r=>r.type==='job'&&!r.after&&!r.error))requested=true
    retry=0
  } catch(error) {
    offline(error)
    retry=Math.min(retry+1,4)
    await refreshUI().catch(problem)
  } finally {
    running=false
    timer=setTimeout(tick,requested?50:Math.min(15000,1700 * 2**retry))
  }
}
async function init() {
  try {
    await refresh()
    await app.player.recoverLast(app.db)
    addEventListener('online',wake)
    wake()
  } catch(error) {
    $('startError').textContent=explain(error)+'　请检查本机服务和浏览器存储后刷新。'
    offline(error)
  }
}
bind($('history'),app.reviews.history)
bind($('candidate'),app.reviews.review)
bind($('access'),app.reviews.access)
void init()
