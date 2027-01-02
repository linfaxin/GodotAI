import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { chromium } from '../../apps/playground/node_modules/playwright/index.mjs'
import { createViewTimeline } from '../../apps/playground/src/workbench/playtest-view-timeline.ts'
import { Ledger } from './ledger.mjs'

// Exercise real DOM, keyboard input, IndexedDB, HTTP adapter and project ledger.
// Stub only the game and transfer at the browser boundary. The Kit's end-to-end
// run separately checks the engine, archive, filesystem and authentication.
const runtime = `
export function startStudioReplay(){
  if(!window.renderReplay)throw Error('fixture has no renderer')
  const timeline=(${createViewTimeline})({first:0,last:12,tickRate:60,changed(){},dueStep:()=>12,
    draw:async ({step})=>({step,frameId:'frame'+step,timeMs:step*1000/60})})
  return {timeline,last:12,play:timeline.play,close:timeline.dispose,
    async window(){await window.rangeReady;return {before:1,after:12}}}
}
export function startStudioRuntime({container,versionId,projectId,record}){
  const frame=document.createElement('iframe')
  frame.src='http://127.0.0.1:9901/game'
  container.replaceChildren(frame)
  const state=window.fakeRun={projectId,versionId,runId:crypto.randomUUID(),received:12,committed:4,recording:record,paused:false,
    ...(record&&{recordingId:crypto.randomUUID(),captureId:1,archiveId:crypto.randomUUID()})}
  return {
    status:()=>({...state}),mark:()=>({...state,step:state.received,precision:'near',timeline:'original'}),
    snapshot:()=>({through:12,file:new File(['stub'],'test.godotrecord')}),
    readFrame({step}){state.committed=12;return {step,frameId:'frame'+step,store:{x:7},assertions:{won:false}}},
    async cover(value){(window.covers??=[]).push(value);if(window.failCover)throw Error('no receipt')},
    pause(){state.paused=true},resume(){state.paused=false},end(){state.recording=false;if(state.error)throw Error(state.error)},
    close(){frame.remove();if(state.error)throw Error(state.error)},focus(){frame.focus()}
  }
}
export function recoverStudioRecording(mark,delivered){
  if(!delivered && mark.recordingId==='missing') throw Object.assign(Error('此浏览器没有原录制'),{code:'missing_archive'})
  return {status:()=>({...mark,committed:delivered?.through??18,recording:false}),readFrame:window.readOld,
    snapshot:()=>({through:18,file:new File(['stub'],'test.godotrecord')}),close(){}}
}
`
const controller='http://127.0.0.1:9900'
const creator={actor:'creator',role:'creator'}
const service={actor:'service',role:'service'}
const agent={actor:'test',role:'agent'}
async function fixture(t,{limitStartupDrawing=false,overlapRefresh=false}={}) {
  const errors=[]
  const ledger=new Ledger(':memory:',{projectId:'store-jump',versionId:'v12',sourceDigest:'3'.repeat(64)})
  const browser=await chromium.launch({headless:true,executablePath:process.env.BROWSER_EXECUTABLE||'/usr/bin/chromium'})
  const page=await browser.newPage({viewport:{width:1330,height:830}})
  page.setDefaultTimeout(15000)
  page.on('pageerror',err=>errors.push(err.message))
  const seen=[]
  const items=()=>ledger.call(creator,{kind:'list'}).items
  const status=()=>ledger.call(creator,{kind:'status'})
  t.after(async()=>{
    await browser.close()
    ledger.close()
    assert.deepEqual(errors,[])
  })
  let allowed=false
  await page.route('**/*',async route=>{
    const req=route.request(),{pathname}=new URL(req.url())
    const file=pathname==='/'?'index.html':pathname.slice(1)
    if(pathname==='/game')return route.fulfill({contentType:'text/html',body:'<canvas tabindex="0"></canvas>'})
    if(pathname==='/runtime.js')return route.fulfill({contentType:'text/javascript',body:runtime})
    if(limitStartupDrawing && req.url()===controller+'/player.mjs')
      return route.fulfill({contentType:'text/javascript',body:`
        import {createPlayer as create} from './player.mjs?original'
        export const createPlayer=app=>create(app,{limitStartupDrawing:true})
      `})
    // Start a second journal read just as a new draft is about to render.
    if(overlapRefresh && req.url()===controller+'/feedback.mjs')
      return route.fulfill({contentType:'text/javascript',body:`
        import {createFeedback as create} from './feedback.mjs?original'
        export function createFeedback(app){
          const refresh=app.refreshUI
          app.refreshUI=()=>{const first=refresh(); void refresh(); return first}
          return create(app)
        }
      `})
    if(pathname==='/instance')return route.fulfill({json:{instance:'i1'}})
    if(pathname==='/call'||pathname==='/archive'){
      const send=json=>route.fulfill({json})
      try {
        if(pathname==='/archive'){
          const bytes=req.postDataBuffer()
          const notes=JSON.parse(bytes.subarray(4,4+bytes.readUInt32BE()))
          for(const n of notes) ledger.call(service,{kind:'evidence',opId:randomUUID(),...n,digest:'4'.repeat(64),through:12})
          return send({saved:notes.map(n=>n.noteId)})
        }
        const q=JSON.parse(req.postData())
        seen.push(q)
        if(q.kind==='reuse')return send({saved:[]})
        if(q.kind==='player')return send({base:'/example/'})
        if(q.kind==='permissions')return send({agents:[{actor:'test',allowed}]})
        if(q.kind==='authorize'){allowed=q.allowed;return send({allowed})}
        if(q.kind==='status')return send({...status(),projectPath:'/demo/Store Jump',cli:'studio status',changedFiles:['game/src/App.tsx']})
        return send(ledger.call(q.kind==='capture'?service:creator,q))
      }catch(e){return route.fulfill({status:400,json:{message:e.message,code:e.code||'invalid'}})}
    }
    const contentType=file.endsWith('svg')?'image/svg+xml':file.endsWith('css')?'text/css':file.endsWith('html')?'text/html':'text/javascript'
    const url=new URL(['api.js','capture.mjs'].includes(file)?file:'ui/'+file,import.meta.url)
    const body=await readFile(url)
    return route.fulfill({contentType,body})
  })
  await page.goto(controller)
  await page.locator('#studio-access').setInputFiles({name:'studio-access.json',mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify({origin:controller,instance:'i1',token:'mock'}))})
  await page.waitForSelector('#record:enabled')
  return {page,ledger,items,status,seen}
}

test('an interrupted recording retains its committed prefix without displacing the next run on reload',async t=>{
  const {page,status}=await fixture(t)
  const rows=()=>page.evaluate(async state=>{
    const {openJournal}=await import('./outbox.mjs')
    const journal=await openJournal(state)
    return (await journal.rows()).map(r=>[r.type,r.mark.recordingId,r.mark.step])
  },status())
  await page.click('#record')
  await page.waitForSelector('#mark:visible')
  const first=await page.evaluate(()=>{
    Object.assign(window.fakeRun,{recording:false,error:'录制中断'})
    return window.fakeRun.recordingId
  })
  await page.waitForSelector('#pause',{state:'hidden'})
  await page.click('#finish')
  await page.waitForSelector('#recent:visible')
  assert.deepEqual(await rows(),[['recent',first,4]])
  assert.match(await page.textContent('#notice'),/录制中断/)

  // An error during end() with no committed frames must not erase that prefix.
  await page.click('#record')
  await page.waitForSelector('#mark:visible')
  await page.click('#finish')
  await page.evaluate(()=>{Object.assign(window.fakeRun,{committed:0,error:'保存中断'})})
  await page.getByText('结束并保存',{exact:true}).click()
  await page.waitForSelector('#record:visible')
  assert.deepEqual(await rows(),[['recent',first,4]])
  assert.equal(await page.textContent('#toast'),'保存中断')

  await page.click('#record')
  await page.waitForSelector('#mark:visible')
  const second=await page.evaluate(()=>window.fakeRun.recordingId)
  await page.click('#finish')
  await page.getByText('结束并保存',{exact:true}).click()
  await page.waitForSelector('#record:visible')
  assert.deepEqual(await rows(),[['recent',second,4]])
  await page.reload()
  await page.waitForSelector('#recent:visible')
  assert.deepEqual(await rows(),[['recent',second,4]])
})

test('play, mark twice while moving, one global suggestion, per-note evidence and independent candidate preview',async t=>{
  const {page,ledger,items,status}=await fixture(t)
  await page.click('#record')
  const canvas=page.frameLocator('#stage iframe').locator('canvas')
  await canvas.click()
  await page.keyboard.down('ArrowRight')
  await page.click('#mark')
  await page.click('#mark')
  await page.keyboard.up('ArrowRight')
  assert.equal(await page.evaluate(()=>document.activeElement.tagName),'IFRAME')
  await page.waitForFunction(()=>document.querySelector('#totals').textContent.includes('待补写 2'))
  await page.click('#feedback')
  await page.getByText('暂停游戏再写').click()
  await page.locator('.draft textarea').nth(0).fill('跳台太难')
  await page.locator('.draft textarea').nth(1).fill('第一跳高度别变')
  await page.click('#global')
  await page.locator('.draft textarea').nth(2).fill('背景亮一点')
  await page.keyboard.press('Enter')
  assert.equal(items().length,0)
  await page.locator('#send').evaluate(button=>{button.click();button.click()})
  await page.waitForFunction(()=>document.querySelectorAll('[data-feedback-id]').length===3&&document.querySelector('#queue').innerText.split('现场已送达').length===3)
  assert.equal(items().length,3)
  assert.match(await page.textContent('#totals'),/请通知 Agent/)
  assert.doesNotMatch(await page.textContent('#toast'),/正在同步/)
  const [a,b]=items().filter(v=>v.anchor)
  assert.notEqual(a.noteId,b.noteId)
  assert.equal(a.evidence.anchor.frameId,b.evidence.anchor.frameId)
  assert.equal(items().filter(v=>!v.anchor).length,1)
  await page.click('#return')
  await page.waitForFunction(()=>document.querySelector('#capture').textContent.includes('录制中'))
  const {versionId,generation}=status()
  const batch=ledger.call(agent,{kind:'claim',opId:randomUUID(),versionId,generation,members:[a,b]}).applied
  const {batchId,epoch}=batch
  ledger.call(service,{kind:'verify',opId:randomUUID(),batchId,epoch,targetActor:agent.actor,
    verificationId:'test1',targetVersion:'v13',sourceDigest:'5'.repeat(64),report:{ok:true,
      regression:{cases:1,checks:2},testChangeSummary:'速度提高 <b>60</b>',
      testChanges:[{name:'ground',at:1,field:'/store/player/vx',before:360,after:420}],
      items:[{feedbackId:a.feedbackId,revisionId:a.revisionId,mode:'repair',assertion:'won',targetStep:14,
        assertionValues:{original:false,candidate:true},checks:[{at:12,field:'/store/player/x',before:70,after:71,equals:71}]},
        {feedbackId:b.feedbackId,revisionId:b.revisionId,mode:'manual',verification:'manual',reason:'核对高度'}]}})
  ledger.call(agent,{kind:'submit',opId:randomUUID(),batchId,epoch,verificationId:'test1'})
  await page.click('#candidate')
  await page.waitForSelector('#heading:text("验收 v13")')
  assert.match(await page.innerText('#content'),/回归预期已修改 · 1 项 · 1 个用例/)
  const color=selector=>page.locator('#content>'+selector).first().evaluate(el=>getComputedStyle(el).color)
  assert.equal(new Set(await Promise.all(['.success','.warn','.quiet'].map(color))).size,3)
  assert.match(await page.innerText('#content'),/Agent 说明 · 速度提高 <b>60<[/]b>/)
  assert.doesNotMatch(await page.innerText('#content'),/360 → 420/)
  assert.match(await page.innerText('#content'),/回归预期已修改[\s\S]*核对高度[\s\S]*Agent 说明[\s\S]*完整验证依据/)
  await page.getByText('搁置提案',{exact:true}).click()
  await page.getByText('这批意见将转入搁置。恢复后需要重新验证。').waitFor()
  await page.getByText('取消',{exact:true}).click()
  assert(status().proposal)
  await page.click('#candidate')
  await page.getByRole('button',{name:'试玩',exact:true}).click()
  await page.waitForSelector('#trial iframe')
  assert.equal(await page.locator('#stage iframe').count(),1)
  assert.equal(await page.evaluate(()=>window.covers),undefined)
  assert.equal(await page.locator('#mark').isVisible(),false)
  await page.click('#finish')
  await page.waitForFunction(()=>document.activeElement===document.querySelector('#stage iframe'))
  await page.click('#candidate')
  const cards=page.locator('#content article')
  assert.equal(await cards.first().locator('details').getAttribute('open'),null)
  await cards.first().locator('summary').click()
  assert.match(await cards.nth(0).innerText(),/第 12 步.*player\/x.*70 → 71/)
  assert.match(await cards.nth(0).innerText(),/第 14 步.*won.*false → true/)
  await cards.nth(0).locator('textarea').fill('第二跳延长一点')
  const {proposalId,targetVersion,reviewSeq}=status().proposal
  ledger.call(creator,{kind:'rate',opId:randomUUID(),proposalId,targetVersion,generation,reviewSeq,
    feedbackId:b.feedbackId,rating:'more'})
  await cards.nth(0).getByText('继续改').click()
  await page.waitForSelector('#actionError:text("另一页")')
  assert.equal(await cards.nth(0).locator('textarea').inputValue(),'第二跳延长一点')
  assert.equal(status().proposal.reviewSeq,reviewSeq+1)
  await page.getByRole('button',{name:'试玩',exact:true}).click()
  assert.equal(await page.locator('#trial iframe').count(),0)
  await page.click('#dismiss') // Decline discarding the note.
  assert.equal(await cards.nth(0).locator('textarea').inputValue(),'第二跳延长一点')
  page.once('dialog',d=>d.accept())
  await page.keyboard.press('Escape')
  await page.waitForSelector('#modal',{state:'hidden'})
  await page.click('#candidate')
  await page.waitForSelector('#modal[open]')
  assert.equal(await cards.nth(0).locator('textarea').inputValue(),'')
  await cards.nth(0).locator('textarea').fill('第二跳延长一点')
  await cards.nth(0).getByText('继续改').click()
  await page.waitForSelector('#content article:first-of-type [aria-pressed=true]:text("继续改")')
  assert.match(await cards.first().innerText(),/采纳整版.*下一轮.*退回/)
  await cards.nth(1).getByText('满意').click()
  await page.waitForSelector('#content article:last-of-type [aria-pressed=true]:text("满意")')
  await page.getByText('采纳整版',{exact:true}).click()
  await page.getByText('展开全部预期变更').click()
  assert.match(await page.locator('#content').innerText(),/ground.*player\/vx.*360 → 420/)
  assert.equal(status().versionId,'v12')
  await page.getByText('接受新预期并采纳整版').click()
  await page.waitForFunction(()=>document.querySelector('#version').textContent==='v13')
  await page.waitForFunction(()=>document.querySelector('#totals').textContent.includes('请通知 Agent'))
  assert.equal(status().versionId,'v13')
  assert.match(await page.locator('#playing').textContent(),/v12/)
  assert.equal(items().find(v=>v.feedbackId===b.feedbackId).status,'resolved')
  const followup=items().find(v=>v.feedbackId===a.feedbackId)
  assert.equal(followup.text,a.text)
  assert.equal(followup.lastReview.note,'第二跳延长一点')
  assert.equal(followup.evidence.anchor.frameId,a.evidence.anchor.frameId)
  await page.click('#history')
  await page.getByText('当前版 · 第 2 次采纳').waitFor()
  assert.match(await page.innerText('#content'),/测试变更 · 速度提高 <b>60<[/]b>[\s\S]*初始版/)
  await page.getByText('回退到此版').click()
  await page.getByText('确认回退').click()
  await page.waitForFunction(()=>document.querySelector('#version').textContent==='v12')
  assert.equal(status().generation,3)
  await page.click('#history')
  await page.getByText('当前版 · 第 3 次采纳').waitFor()
  assert.match(await page.locator('#content article').first().innerText(),/回退至第 1 次采纳/)
  await page.click('#dismiss')
  await page.click('#feedback')
  const card=page.locator('[data-feedback-id="'+a.feedbackId+'"]')
  await card.getByText('历史').click()
  await page.getByText('回看此处').waitFor()
  assert.match(await page.innerText('#content'),/v13 · 已采纳 · 继续改[\s\S]*第二跳延长一点/)
  await page.getByText('回看此处').click()
  await page.waitForSelector('#content p:text("第 12 步")')
  assert.equal(await page.getByText('对此版本提建议').count(),0)
  await page.click('#dismiss')
  await page.getByText('回看此处').waitFor()
  await page.click('#dismiss')
  await page.click('#return')
  await page.click('#finish')
  await page.getByText('结束并保存').click()
  await page.waitForSelector('#record:visible')
  assert.equal(await page.locator('#stage iframe').count(),0)
  await page.click('#record')
  await page.waitForSelector('#mark:visible')
})

test('a closed recording reads only the latest requested step and never edits the original position',async t=>{
  const {page,ledger,items,seen}=await fixture(t)
  const anchor={projectId:'store-jump',versionId:'v12',recordingId:'past',runId:'old',captureId:1,timeline:'original',step:12}
  const item=ledger.call(creator,{kind:'add',opId:randomUUID(),feedbackId:randomUUID(),revisionId:randomUUID(),
    sourceVersion:'v12',text:'站定跳',anchor,noteId:randomUUID()}).applied
  ledger.call(service,{kind:'capture',opId:randomUUID(),...anchor,mode:'live',through:0})
  ledger.call(service,{kind:'evidence',opId:randomUUID(),feedbackId:item.feedbackId,revisionId:item.revisionId,
    captureEpoch:1,noteId:item.noteId,anchor:{...anchor,frameId:'frame12'},through:14,digest:'3'.repeat(64)})
  await page.route('**/call',route=>route.request().postDataJSON().kind==='replay'?
    route.fulfill({json:{ok:true,through:14}}):route.fallback())
  await page.evaluate(()=>{
    window.reads=[]
    window.readOld=async ({step})=>{
      reads.push(step)
      if (step===11)await new Promise((resolve,reject)=>{window.release=()=>reject(Error('stale read'))})
      return {step,frameId:'frame'+step,store:{step}}
    }
  })
  await page.click('#feedback')
  await page.getByText(/^回看 /).click()
  const range=page.getByRole('slider')
  const use=page.getByText('用所选位置',{exact:true})
  await page.getByText(/当前可查看至第 18 步/).waitFor()
  assert(await use.isDisabled())
  await range.press('ArrowLeft')
  await page.waitForFunction(()=>window.release)
  for (let i=0;i<5;i++)await range.press('ArrowLeft')
  assert(await use.isDisabled())
  await page.evaluate(()=>window.release())
  await page.getByText(/正在看 第 6 步/).waitFor()
  assert.deepEqual(await page.evaluate(()=>reads),[12,11,6])
  assert(await use.isEnabled())
  // Chromium omits change when a drag ends on the step it started from.
  const {x,y,width,height}=await range.boundingBox()
  await page.mouse.click(x+width/2,y+height/2)
  await page.getByText(/正在看 第 9 步/).waitFor()
  await page.mouse.down()
  await page.mouse.move(x+width/4,y+height/2)
  assert(await use.isDisabled())
  await page.mouse.move(x+width/2,y+height/2)
  await page.mouse.up()
  await page.getByText(/正在看 第 9 步/).waitFor()
  assert(await use.isEnabled())
  assert.deepEqual(await page.evaluate(()=>reads),[12,11,6,9,9])
  await range.evaluate(r=>{r.value=16;r.dispatchEvent(new Event('input'))})
  assert(await use.isDisabled())
  assert.equal(await page.locator('#content details').count(),0)
  await range.dispatchEvent('change')
  await page.getByText(/正在看 第 16 步/).waitFor()
  await page.getByText(/超出本条副本/).waitFor()
  await page.getByText('重演已送达的输入').click()
  await page.getByText(/已核对原输入至第 14 步/).waitFor()
  assert.equal(await range.inputValue(),'16')
  await range.press('Home')
  await page.getByText(/正在看 第 0 步/).waitFor()
  assert(await use.isDisabled())
  await page.locator('#content').getByText('回到标记').click()
  await page.getByText(/正在看 第 12 步/).waitFor()
  assert(await use.isDisabled())
  assert.equal(items()[0].revisionId,item.revisionId)
  assert(!seen.some(q=>q.kind==='edit'))
  await range.press('ArrowLeft')
  await range.press('ArrowLeft')
  await page.keyboard.press('Escape')
  await page.evaluate(()=>window.release())
  assert.deepEqual(await page.evaluate(()=>reads.slice(-1)),[11])
})

test('confirming unchanged feedback preserves the whole proposal and its ratings',async t=>{
  const {page,ledger,items,status,seen}=await fixture(t)
  const write=(who,kind,data)=>ledger.call(who,{kind,opId:randomUUID(),...data}).applied
  const members=['跳高','保留移动'].map(text=>write(creator,'add',{
    sourceVersion:'v12',feedbackId:randomUUID(),revisionId:randomUUID(),text}))
  const {batchId,epoch}=write(agent,'claim',{versionId:'v12',generation:1,members})
  write(service,'verify',{batchId,epoch,targetActor:agent.actor,verificationId:'proof',
    targetVersion:'v13',sourceDigest:'5'.repeat(64),report:{ok:true}})
  const {proposalId,targetVersion,generation,reviewSeq}=write(agent,'submit',{batchId,epoch,verificationId:'proof'})
  write(creator,'rate',{proposalId,targetVersion,generation,reviewSeq,feedbackId:members[1].feedbackId,rating:'yes'})
  const before=items(),proposal=status().proposal
  await page.click('#feedback')
  const card=page.locator('[data-feedback-id="'+members[0].feedbackId+'"]')
  await card.getByText('修改',{exact:true}).click()
  await page.locator('#content textarea').fill('  跳高  ')
  await page.getByText('确认改写').click()
  await page.waitForSelector('#modal',{state:'hidden'})
  const pending=await page.evaluate(async state=>{
    const {openJournal}=await import('./outbox.mjs')
    return (await openJournal(state)).rows()
  },status())
  assert.deepEqual(pending,[])
  assert(!seen.some(q=>q.kind==='edit'))
  assert.deepEqual(items(),before)
  assert.deepEqual(status().proposal,proposal)
})

test('a deliberate position edit only moves one of two comments on the same frame',async t=>{
  const {page,items,seen}=await fixture(t)
  await page.click('#record')
  await page.click('#pause')
  await page.waitForSelector('#pause:text("继续")')
  await page.click('#mark')
  await page.click('#feedback')
  await page.getByText('同处再提').click()
  const drafts=page.locator('.draft textarea')
  await drafts.nth(1).waitFor()
  await drafts.first().fill('跳高')
  await drafts.nth(1).fill('保留目标线')
  await page.getByRole('button',{name:'发送 2 条意见'}).click()
  await page.waitForFunction(()=>document.querySelector('#queue').innerText.split('现场已送达').length===3)
  const [one,other]=items()
  const card=page.locator('[data-feedback-id="'+one.feedbackId+'"]')
  await card.getByText('修改',{exact:true}).click()
  await page.getByLabel('反馈现场').selectOption('current')
  await page.getByText('确认改写').click()
  await page.waitForSelector('#modal',{state:'hidden'})
  await card.getByText(/^回看 /).click()
  await page.waitForSelector('#content input[type=range]:enabled')
  await page.getByRole('slider').press('ArrowLeft')
  await page.getByText('用所选位置').click()
  await page.getByText(/原标记第 12 步 → 所选第 11 步/).waitFor()
  assert.equal(await page.getByLabel('反馈现场').count(),0)
  await page.getByText('确认改写').click()
  await page.locator('#modal').waitFor({state:'hidden'})
  await page.waitForFunction(()=>document.querySelector('#queue').innerText.includes('选定位置'))
  const [changed,sibling]=items()
  assert.equal(seen.filter(q=>q.kind==='edit').length,1)
  assert.equal(changed.anchor.step,11)
  assert.notEqual(changed.revisionId,one.revisionId)
  assert.deepEqual(sibling,other)
})

test('a loading history preview blocks candidate review until its version is known',async t=>{
  const {page,ledger}=await fixture(t)
  ledger.call(service,{kind:'import',opId:randomUUID(),generation:1,targetVersion:'v13',
    sourceDigest:'5'.repeat(64),report:{ok:true,testChanges:[{name:'jump',at:'last',field:'/store/x',before:7,after:8}]}})
  const gate=Promise.withResolvers()
  await page.route('**/call',async route=>{
    if (route.request().postDataJSON().kind==='player')await gate.promise
    await route.fallback()
  })
  await page.click('#history')
  await page.getByRole('button',{name:'试玩',exact:true}).click()
  await page.waitForSelector('#preparing:visible')
  try {
    await page.click('#candidate')
    await page.waitForSelector('#toast:text("正在准备试玩"), #modal[open]')
    assert.equal(await page.isVisible('#modal'),false)
  } finally {gate.resolve()}
  await page.waitForSelector('#playing:text("v12")')
  await page.click('#candidate')
  await page.waitForSelector('#toast:text("请先退出预览")')
  await page.click('#finish')
  await page.waitForSelector('#trial',{state:'hidden'})
  await page.click('#candidate')
  await page.waitForSelector('#heading:text("验收 v13")')
  assert.match(await page.innerText('#content'),/jump.*末步.*7 → 8/)
  await page.getByText('搁置提案',{exact:true}).click()
  await page.getByText('结束本次验收。再次导入时需要重新验证。').waitFor()
})

test('a replaced preview cannot enter a different proposal from the header, card or history',async t=>{
  const {page,ledger,items,status}=await fixture(t)
  const write=(who,kind,data)=>ledger.call(who,{kind,opId:randomUUID(),...data}).applied
  for(const text of ['跳高','保留','眼睛'])write(creator,'add',{
    sourceVersion:'v12',feedbackId:randomUUID(),revisionId:randomUUID(),text})
  const claim=members=>write(agent,'claim',{versionId:'v12',generation:1,members})
  const other=items()[2]
  const ask=claim([other])
  write(agent,'clarify',{batchId:ask.batchId,epoch:ask.epoch,feedbackId:other.feedbackId,question:'什么颜色？'})
  function propose(targetVersion) {
    const {batchId,epoch}=claim(items().slice(0,1))
    const verificationId=randomUUID()
    write(service,'verify',{batchId,epoch,targetActor:agent.actor,verificationId,
      targetVersion,sourceDigest:'5'.repeat(64),report:{ok:true}})
    return write(agent,'submit',{batchId,epoch,verificationId})
  }
  await page.click('#record')
  await page.click('#pause')
  await page.waitForSelector('#pause:text("继续")')
  const {proposalId,generation,targetVersion,reviewSeq}=propose('v13')
  await page.click('#candidate')
  await page.getByRole('button',{name:'试玩',exact:true}).click()
  await page.waitForSelector('#candidate:text("评价此版")')
  await page.click('#candidate')
  await page.getByRole('button',{name:'继续试玩'}).click()
  // The poll supersedes the review request but has not applied v14 yet.
  const review=Promise.withResolvers(),poll=Promise.withResolvers()
  const gates=[review,poll]
  const refresh=req=>req.url().endsWith('/call') && req.postDataJSON().inspect===false
  await page.route('**/call',async route=>{
    if (refresh(route.request()))await gates.shift()?.promise
    await route.fallback()
  })
  await Promise.all([page.waitForRequest(refresh),page.click('#candidate')])
  const updating=page.waitForRequest(refresh)
  write(creator,'reject',{proposalId,generation,targetVersion,reviewSeq})
  propose('v14')
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await updating
  review.resolve()
  await page.waitForSelector('#toast:text("提案正在更新"), #modal[open]')
  assert.equal(await page.isVisible('#modal'),false)
  poll.resolve()
  await page.waitForSelector('#candidate:text("试玩新版")')
  await page.click('#candidate')
  await page.waitForSelector('#toast:text("请先退出预览")')
  await page.evaluate(()=>document.querySelector('#toast').hidden=true)
  await page.click('#feedback')
  await page.getByText('验收',{exact:true}).click()
  await page.waitForSelector('#toast:text("请先退出预览")')
  await page.click('#return')
  await page.click('#history')
  await page.getByText('验收 v14',{exact:true}).click()
  await page.waitForSelector('#actionError:text("请先退出预览")')
  assert.equal(await page.innerText('#heading'),'版本与交付')
  await page.click('#dismiss')
  await page.click('#finish')
  await page.waitForSelector('#pause:text("继续")')
  await page.click('#candidate')
  await page.getByText('采纳整版',{exact:true}).click()
  assert.match(await page.innerText('#content'),/#2 未入批，仍可领取[\s\S]*#3 未入批，待补充/)
  await page.getByText('确认采纳整版',{exact:true}).click()
  await page.waitForFunction(()=>document.querySelector('#version').textContent==='v14')
  assert.equal(status().versionId,'v14')
  assert.deepEqual(ledger.call(agent,{kind:'list',open:true}).items.map(i=>i.number),[1,2])
})

test('notify the agent about an extra item only after the current batch and review finish',async t=>{
  const {page,ledger}=await fixture(t)
  const first=seed(ledger,'调整跳跃')
  const {batchId,epoch}=write(ledger,agent,'claim',{generation:1,versionId:'v12',members:[first]})
  seed(ledger,'补充一条')
  await page.click('#feedback')
  const queue=page.locator('#queue')
  await queue.getByText('补充一条').waitFor()
  assert.doesNotMatch(await page.textContent('#totals'),/请通知 Agent/)
  write(ledger,service,'verify',{batchId,epoch,targetActor:agent.actor,verificationId:'vid',
    targetVersion:'v13',sourceDigest:'5'.repeat(64),report:{ok:true}})
  write(ledger,agent,'submit',{batchId,epoch,verificationId:'vid'})
  await queue.getByText('验收',{exact:true}).waitFor()
  assert.doesNotMatch(await page.textContent('#totals'),/请通知 Agent/)
  await page.click('#candidate')
  await page.getByText('满意',{exact:true}).click()
  await page.waitForSelector('#content [aria-pressed=true]:text("满意")')
  await page.getByText('采纳整版',{exact:true}).click()
  await page.getByText('确认采纳整版',{exact:true}).click()
  await page.waitForFunction(()=>document.querySelector('#totals').textContent.includes('请通知 Agent'))
  await page.selectOption('#filter','archive')
  assert.match(await queue.innerText(),/已解决/)
  assert.doesNotMatch(await queue.innerText(),/Agent/)
  assert.match(await page.textContent('#totals'),/请通知 Agent/)
})

test('a follow-up shows the last review and cannot resolve other feedback against a preview',async t=>{
  const {page,ledger,items,status}=await fixture(t)
  const write=(who,kind,data)=>ledger.call(who,{kind,opId:randomUUID(),...data}).applied
  const [move,other]=['加快地面移动','跳台太难'].map(text=>write(creator,'add',{
    sourceVersion:'v12',feedbackId:randomUUID(),revisionId:randomUUID(),text}))
  function propose(targetVersion) {
    const {versionId,generation}=status()
    const members=items().filter(i=>i.feedbackId===move.feedbackId)
    const {batchId,epoch}=write(agent,'claim',{versionId,generation,members})
    const verificationId=randomUUID()
    write(service,'verify',{batchId,epoch,targetActor:agent.actor,verificationId,
      targetVersion,sourceDigest:'5'.repeat(64),report:{ok:true}})
    return write(agent,'submit',{batchId,epoch,verificationId})
  }
  const {proposalId,generation,targetVersion,reviewSeq}=propose('v13')
  const note='只调起步，保留空中横移速度'
  const rated=write(creator,'rate',{proposalId,generation,targetVersion,reviewSeq,
    feedbackId:move.feedbackId,rating:'more',note})
  write(creator,'adopt',{proposalId,generation,targetVersion,reviewSeq:rated.reviewSeq})
  propose('v14')
  await page.click('#candidate')
  const review=page.locator('#content article')
  await review.getByText(note,{exact:true}).waitFor()
  assert.match(await review.innerText(),/最近一次有记录的评价 · v13 · 继续改/)
  assert.equal(await review.locator('textarea').inputValue(),'')
  await page.getByText('采纳整版',{exact:true}).click()
  await review.getByText(note,{exact:true}).waitFor()
  assert.match(await review.innerText(),/本轮 · 暂不评价/)
  await page.click('#dismiss')
  await page.click('#candidate')
  await page.getByRole('button',{name:'试玩',exact:true}).click()
  await page.waitForSelector('#trial iframe')
  await page.click('#feedback')
  const card=page.locator('[data-feedback-id="'+other.feedbackId+'"]')
  const resolve=card.getByText('已满足',{exact:true})
  await page.getByText(/试玩版本与已采纳版不同/).waitFor()
  assert.equal(await resolve.isDisabled(),true)
  await page.click('#candidate')
  const currentNote='起步已经合适，只把落地减速提前两帧'
  await review.locator('textarea').fill(currentNote)
  await review.getByText('继续改',{exact:true}).click()
  await page.getByText('退回',{exact:true}).click()
  const confirmation=await review.innerText()
  assert.ok(confirmation.includes(note))
  assert.ok(confirmation.includes(currentNote))
  await page.getByText('确认退回重做').click()
  await page.waitForSelector('#candidate',{state:'hidden'})
  assert.equal(items().find(i=>i.feedbackId===other.feedbackId).status,'open')
  assert.equal(await resolve.isDisabled(),true)
  await page.click('#finish')
  await resolve.click()
  assert.match(await page.locator('#heading').innerText(),/已采纳版 v13/)
  await page.getByText('确认解决',{exact:true}).click()
  await card.getByText(/已解决/).waitFor()
})

test('ratings share one sequence and a late response cannot erase newer typing',async t=>{
  const {page,ledger,status}=await fixture(t)
  const {versionId,generation}=status()
  const write=(who,kind,data)=>ledger.call(who,{kind,opId:randomUUID(),...data}).applied
  const members=['地面移动','第一跳'].map(text=>write(creator,'add',{
    sourceVersion:versionId,feedbackId:randomUUID(),revisionId:randomUUID(),text}))
  const {batchId,epoch}=write(agent,'claim',{versionId,generation,members})
  const proof=write(service,'verify',{batchId,epoch,targetActor:agent.actor,verificationId:randomUUID(),
    targetVersion:'v13',sourceDigest:'5'.repeat(64),report:{ok:true}})
  write(agent,'submit',{batchId,epoch,verificationId:proof.verificationId})
  await page.click('#candidate')
  const cards=page.locator('#content article')
  const box=cards.first().locator('textarea')
  const first=cards.first().getByText('继续改')
  const second=cards.last().getByText('满意')
  const adopt=page.getByText('采纳整版',{exact:true})
  const gate=Promise.withResolvers()
  await page.route('**/call',async route=>{
    if (route.request().postDataJSON().kind==='rate')await gate.promise
    await route.fallback()
  })
  await box.fill('加速')
  await first.click()
  try {
    assert.equal(await second.isDisabled(),true)
    assert.equal(await adopt.isDisabled(),true)
    await box.fill('')
    assert(await page.isDisabled('#dismiss'))
    await page.keyboard.press('Escape')
    assert(await page.isVisible('#modal'))
    await box.fill('加速，空中不变')
  } finally {gate.resolve()}
  await second.click()
  await page.waitForSelector('#content article:last-of-type [aria-pressed=true]:text("满意")')
  const proposal=status().proposal
  assert.equal(proposal.reviewSeq,2)
  assert(await page.isEnabled('#dismiss'))
  assert.equal(proposal.notes[members[0].feedbackId],'加速')
  assert.equal(proposal.ratings[members[1].feedbackId],'yes')
  assert.equal(await box.inputValue(),'加速，空中不变')
  assert.match(await cards.first().innerText(),/备注未保存/)
  assert.match(await cards.last().innerText(),/已保存/)
  await adopt.click()
  await page.waitForSelector('#actionError:text("保存补充内容")')
  await first.click()
  await adopt.click()
  await page.getByText('确认采纳整版').waitFor()
  assert.equal(status().proposal.notes[members[0].feedbackId],'加速，空中不变')
})

test('a short answer hands the full request and clarification to a different agent',async t=>{
  const {page,ledger,status}=await fixture(t)
  const {versionId,generation}=status()
  const feedbackId=randomUUID()
  const text='第二跳加高一点，第一跳高度别动'
  const question='第二跳加高一成还是两成？'
  const item=ledger.call(creator,{kind:'add',opId:randomUUID(),sourceVersion:versionId,
    feedbackId,revisionId:randomUUID(),text}).applied
  const {batchId,epoch}=ledger.call(agent,{kind:'claim',opId:randomUUID(),versionId,generation,members:[item]}).applied
  ledger.call(agent,{kind:'clarify',opId:randomUUID(),batchId,epoch,feedbackId,question})
  await page.click('#feedback')
  await page.getByText('答复',{exact:true}).click()
  const content=page.locator('#content')
  assert.ok((await content.innerText()).includes(text))
  assert.ok((await content.innerText()).includes(question))
  assert.equal(await content.locator('textarea').inputValue(),'')
  await content.locator('textarea').fill('高'.repeat(2048))
  await page.getByText('确认回答开发问题').click()
  await page.waitForSelector('#actionError:text("合并后超出")')
  assert.equal(await content.locator('textarea').inputValue(),'高'.repeat(2048))
  await content.locator('textarea').fill('一成')
  await page.getByText('确认回答开发问题').click()
  await page.locator('#queue').getByText(/待处理/).waitFor()
  const [answer]=ledger.call({role:'agent',actor:'next'},{kind:'list',open:true}).items
  assert.equal(answer.text,text+'\n开发问题：'+question+'\n答复：一成')
  assert.equal(answer.feedbackId,feedbackId)
  assert.equal(answer.question,undefined)
})

test('restoring an edited note retries its original recording revision and preserves the new text',async t=>{
  const {page,items}=await fixture(t)
  const attempts=[]
  await page.route('**/archive',async route=>{
    const bytes=route.request().postDataBuffer()
    const [note]=JSON.parse(bytes.subarray(4,4+bytes.readUInt32BE()))
    attempts.push(note)
    if (attempts.length===1)return route.fulfill({status:400,json:{code:'wrong_frame',message:'现场未送达'}})
    await route.fallback()
  })
  await page.click('#record')
  await page.click('#mark')
  await page.click('#feedback')
  await page.locator('.draft textarea').fill('落地提示')
  await page.click('#send')
  const card=page.locator('[data-feedback-id]')
  await card.getByText('重试取证').waitFor()
  await card.getByText('修改',{exact:true}).click()
  await page.locator('#content textarea').fill('提前显示落地提示')
  await page.getByText('确认改写').click()
  await card.getByText('提前显示落地提示',{exact:true}).waitFor()
  await card.getByText('重试取证').waitFor()
  await card.getByText('撤回',{exact:true}).click()
  await page.getByText('确认撤回').click()
  await card.getByText('恢复待办').click()
  await page.getByText('确认恢复').click()
  await card.getByText(/现场已送达/).waitFor()
  assert.equal(attempts.length,2)
  assert.deepEqual(attempts[1],attempts[0])
  const [current]=items()
  assert.notEqual(current.revisionId,current.noteRevisionId)
  assert.equal(current.text,'提前显示落地提示')
  assert.equal(current.evidence.revisionId,current.noteRevisionId)
})

test('draft survives refresh, no HTML interpretation, controls work on mobile',async t=>{
  const {page}=await fixture(t)
  await page.setViewportSize({width:390,height:760})
  await page.click('#feedback')
  await page.click('#global')
  const message='<button id="unsafe">read</button>'
  await page.locator('textarea').fill(message)
  await page.getByRole('heading',{name:'草稿 · 1'}).waitFor()
  assert.equal(await page.evaluate(async()=>{
    const {openJournal}=await import('./outbox.mjs')
    const {call}=await import('/api.js')
    const db=await openJournal(await call({kind:'status'}))
    return (await db.rows()).find(r=>r.type==='draft').text
  }),message)
  await page.reload()
  await page.waitForSelector('#record:enabled')
  await page.click('#feedback')
  assert.equal(await page.locator('textarea').inputValue(),message)
  await page.click('#send')
  await page.waitForSelector('[data-feedback-id]')
  assert.equal(await page.locator('#unsafe').count(),0)
  assert.equal(await page.evaluate(()=>document.body.scrollWidth<=innerWidth),true)
  await page.click('#return')
  await page.click('#access')
  await page.getByText('允许访问',{exact:true}).click()
  await page.getByText('允许访问',{exact:true}).click()
  await page.waitForSelector('button:text("撤销授权")')
})

test('a conflicting draft stays editable without blocking independent feedback or deleting the other copy',async t=>{
  const {page,items}=await fixture(t)
  await page.click('#feedback')
  await page.click('#global')
  const drafts=page.locator('.draft textarea')
  const collide=async text=>{
    await drafts.first().focus()
    await page.evaluate(async()=>{
      const {openJournal}=await import('./outbox.mjs')
      const {call}=await import('/api.js')
      const db=await openJournal(await call({kind:'status'}))
      await db.changeDraft((await db.rows()).find(r=>r.type==='draft'),{text:'另一页的版本'})
    })
    await drafts.first().fill(text)
    await page.getByText('另存为新意见',{exact:true}).waitFor()
  }
  await collide('本页未保存')
  await page.click('#global')
  await drafts.nth(1).fill('独立意见')
  await page.click('#send')
  await page.getByRole('heading',{name:'已发送 · 1'}).waitFor()
  assert.deepEqual(items().map(i=>i.text),['独立意见'])
  assert.equal(await drafts.first().inputValue(),'本页未保存')
  await page.locator('.draft').getByText('放弃',{exact:true}).click()
  await page.locator('#actions').getByText('放弃',{exact:true}).click()
  await page.waitForSelector('#modal',{state:'hidden'})
  // The discard dialog closes before the journal refresh replaces the stale editor.
  await page.getByText('另存为新意见',{exact:true}).waitFor({state:'hidden'})
  assert.equal(await drafts.first().inputValue(),'另一页的版本')
  await collide('保留本页新意见')
  await page.getByText('另存为新意见',{exact:true}).click()
  await drafts.nth(1).waitFor()
  assert.deepEqual(await drafts.evaluateAll(nodes=>nodes.map(n=>n.value)),['另一页的版本','保留本页新意见'])
})

test('a token change during submission only skips the stale draft',async t=>{
  const {page}=await fixture(t)
  const result=await page.evaluate(async()=>{
    const {openJournal}=await import('./outbox.mjs')
    const db=await openJournal({projectId:'submit-race',historyId:'separate'})
    const first=await db.draft('v12',null,'初稿')
    const second=await db.draft('v12',null,'独立意见')
    await db.changeDraft(first,{text:'新稿'})
    const {count,conflicts}=await db.submit([first,second])
    const rows=await db.rows()
    return [count,conflicts.length,conflicts[0]===first.id,rows.find(r=>r.type==='draft').text,rows.find(r=>r.type==='job').q.text]
  })
  assert.deepEqual(result,[1,1,true,'新稿','独立意见'])
})

test('IndexedDB queues only one copy, receipt loss is idempotent and a conflicting ancestor blocks withdrawal',async t=>{
  const {page}=await fixture(t)
  const result=await page.evaluate(async()=>{
    const {openJournal,flushJobs}=await import('./outbox.mjs')
    const {call}=await import('/api.js')
    const db=await openJournal({projectId:'queue-test',historyId:'separate'})
    const draft=await db.draft('v12',null,'保留高度')
    const counts=await Promise.all([db.submit([draft]),db.submit([draft])])
    const initial=(await db.rows()).find(r=>r.type==='job')
    await db.enqueue('edit',initial.q,{text:'保留第一跳'},initial.id)
    const pending=await db.rows()
    if (pending.length!==1 || pending[0].q.kind!=='add' || pending[0].q.text!=='保留第一跳') throw Error('unsent edits should collapse')
    const missing=await flushJobs(db,async q=>{await call(q);throw Error('response lost')})
    const retry=await flushJobs(db,call)
    const first=(await call({kind:'list'})).items[0]
    await db.enqueue('edit',first,{text:'offline edit'})
    const edit=(await db.rows()).at(-1)
    await db.enqueue('withdraw',first,null,edit.id)
    await call({kind:'edit',feedbackId:first.feedbackId,head:first.head,impact:null,revisionId:crypto.randomUUID(),opId:crypto.randomUUID(),text:'other tab'})
    const d2=await db.draft('v12',null,'separate')
    await db.submit([d2])
    const report=await flushJobs(db,call)
    await flushJobs(db,call)
    const items=(await call({kind:'list'})).items
    const rows=await db.rows()
    return {counts,retried:retry.sent,failed:!!missing.transient,conflicts:report.conflicts,items,rows}
  })
  assert.deepEqual(result.counts.map(r=>r.count).sort(),[0,1])
  assert.ok(result.failed)
  assert.equal(result.retried,1)
  assert.equal(result.conflicts,1)
  assert.deepEqual(result.items.map(i=>[i.text,i.status]),[['other tab','open'],['separate','open']])
  assert.equal(result.rows.length,2)
  assert.ok(result.rows.some(r=>r.after))
})

for (const choice of ['keep','remove'])
test(`saving a conflicting edit as a new draft respects the recording choice: ${choice}`,async t=>{
  const {page,ledger,items}=await fixture(t)
  await page.click('#record')
  await page.click('#mark')
  await page.click('#feedback')
  await page.locator('.draft textarea').fill('跳台太难')
  await page.click('#send')
  await page.getByText(/现场已送达/).waitFor()
  await page.reload()
  await page.waitForSelector('#record:enabled')
  await page.click('#feedback')
  await page.getByText('修改',{exact:true}).click()
  await page.locator('#content textarea').fill('所有跳台都降低一点')
  await page.getByLabel('反馈现场').selectOption(choice)
  const [original]=ledger.call(agent,{kind:'list',open:true}).items
  ledger.call(agent,{kind:'claim',opId:randomUUID(),numbers:[original.number]})
  await page.getByText('确认改写',{exact:true}).click()
  await page.getByText('核对冲突').click()
  await page.waitForSelector('#heading:text("意见已经变化")')
  if (choice==='remove')assert.match(await page.innerText('#modal'),/本机未同步内容 · 全局/)
  assert.match(await page.innerText('#modal'),/服务当前内容 · 附近 · 第 12 步/)
  await page.getByText('另存为新意见',{exact:true}).click()
  assert.equal(await page.locator('.draft textarea').inputValue(),'所有跳台都降低一点')
  await page.click('#send')
  await page.getByRole('heading',{name:'已发送 · 2'}).waitFor()
  const [claimed,saved]=items()
  assert.deepEqual(claimed.evidence,original.evidence)
  if (choice==='keep') {
    assert.deepEqual(saved.evidence,original.evidence)
    assert.notEqual(saved.noteId,original.noteId)
  } else assert.equal(saved.anchor,null)
})

test('a missing local recording stops automatic retries and lets the creator send text only',async t=>{
  const {page,ledger,items}=await fixture(t)
  const anchor={projectId:'store-jump',versionId:'v12',recordingId:'missing',runId:'old',captureId:1,timeline:'original',step:12}
  ledger.call(creator,{kind:'add',opId:randomUUID(),feedbackId:randomUUID(),revisionId:randomUUID(),
    sourceVersion:'v12',text:'原现场未上传',anchor,noteId:randomUUID()})
  await page.click('#feedback')
  await page.getByText('同处再提',{exact:true}).click()
  await page.locator('.draft textarea').fill('提示更明显')
  await page.click('#send')
  const card=page.locator('article').filter({hasText:'提示更明显'})
  await card.getByText('重试取证').waitFor()
  assert.match(await card.innerText(),/此浏览器没有原录制/)
  await card.getByText('修改',{exact:true}).click()
  await page.getByLabel('反馈现场').selectOption('remove')
  await page.getByText('确认改写',{exact:true}).click()
  await card.getByText(/全局/).waitFor()
  assert.equal(items()[1].anchor,null)
})

test('return from review to the same candidate recording, running or paused',async t=>{
  const {page,ledger,seen}=await fixture(t)
  propose(ledger,[seed(ledger)])
  await page.click('#candidate')
  await page.getByText(/要逐步回看/).waitFor()
  await page.getByRole('button',{name:'录制新版',exact:true}).click()
  await page.waitForSelector('#candidate:text("评价此版")')
  const run=await page.evaluate(()=>{
    Object.assign(window.fakeRun,{received:0,committed:0})
    return window.fakeRun.runId
  })
  await page.waitForSelector('#capture:text("等待首步")')
  for(const id of ['mark','replayCurrent'])assert(await page.isDisabled('#'+id))
  await page.click('#pause')
  await page.waitForSelector('#capture:text("已暂停")')
  await page.click('#pause')
  await page.waitForSelector('#capture:text("等待首步")')
  await page.evaluate(()=>window.fakeRun.received=1)
  await page.waitForSelector('#capture:text("录制中 00:00")')
  for(const id of ['mark','replayCurrent'])assert(await page.isEnabled('#'+id))
  const canvas=page.frameLocator('#stage iframe').locator('canvas')
  await canvas.focus()
  await canvas.evaluate(c=>window.addEventListener('keydown',e=>c.dataset.key=e.code))
  await page.click('#candidate')
  await page.click('#dismiss')
  await page.keyboard.press('Space')
  assert.equal(await canvas.getAttribute('data-key'),'Space')
  assert(await page.isHidden('#modal'))
  await page.click('#pause')
  await page.click('#candidate')
  await page.getByText(/关闭验收卡即可返回本局/).waitFor()
  await page.getByRole('button',{name:'从头重录'}).click()
  await page.getByRole('button',{name:'取消',exact:true}).click()
  await page.click('#candidate')
  await page.click('#dismiss')
  assert.deepEqual(await page.evaluate(()=>[window.fakeRun.runId,window.fakeRun.paused]),[run,true])
  assert.equal(seen.filter(q=>q.kind==='player').length,1)
})

test('recording switch dismisses confirmation immediately and preserves the run if the proposal expires',async t=>{
  const {page,ledger}=await fixture(t)
  await page.click('#record')
  await page.waitForSelector('#mark:enabled')
  const original=await page.evaluate(()=>window.fakeRun.recordingId)
  const {proposalId,generation,targetVersion,reviewSeq}=propose(ledger,[seed(ledger)])
  await page.click('#candidate')
  await page.getByText('录制新版',{exact:true}).click()
  await page.getByText('取消',{exact:true}).click()
  assert(await page.isHidden('#modal'))
  assert.equal(await page.evaluate(()=>window.fakeRun.recordingId),original)

  await page.click('#candidate')
  await page.getByText('录制新版',{exact:true}).click()
  const gate=Promise.withResolvers()
  const player=req=>req.url()===controller+'/call' && req.postDataJSON().kind==='player'
  await page.route('**/call',async route=>{
    if (player(route.request()))await gate.promise
    await route.fallback()
  })
  try {
    await Promise.all([page.waitForRequest(player),page.getByText('确认切换并录制').click()])
    assert(await page.isHidden('#modal'))
    assert(await page.isVisible('#preparing'))
    assert(await page.isDisabled('#finish'))
    write(ledger,creator,'reject',{proposalId,generation,targetVersion,reviewSeq})
  } finally {gate.resolve()}
  await page.waitForSelector('#toast:text("提案或当前试玩已变化")')
  assert(await page.isHidden('#preparing'))
  assert(await page.isEnabled('#mark'))
  assert.equal(await page.evaluate(()=>window.fakeRun.recordingId),original)
})

test('partial evidence receipts only retry the missing note and recording a proposal requires switching runs',async t=>{
  const {page,ledger,items,status,seen}=await fixture(t)
  const attempts=[]
  await page.route('**/archive',async route=>{
    const bytes=route.request().postDataBuffer()
    const notes=JSON.parse(bytes.subarray(4,4+bytes.readUInt32BE()))
    attempts.push(notes.map(n=>n.noteId))
    const [one]=notes
    ledger.call(service,{kind:'evidence',opId:randomUUID(),...one,digest:'4'.repeat(64),through:12})
    await route.fulfill({json:{saved:[one.noteId]}})
  })
  await page.click('#record')
  await page.click('#mark')
  await page.click('#feedback')
  await page.getByText('同处再提').click()
  const box=page.locator('.draft textarea')
  await box.nth(1).waitFor()
  await box.first().fill('加快跑动')
  await box.last().fill('保留高度')
  await page.click('#send')
  await page.waitForFunction(()=>document.querySelector('#queue').innerText.split('现场已送达').length===3)
  assert.equal(attempts.length,2)
  assert.deepEqual(attempts[1],[attempts[0][1]])
  await page.click('#return')
  const {versionId,generation}=status()
  const {batchId,epoch}=ledger.call(agent,{kind:'claim',opId:randomUUID(),versionId,generation,members:items()}).applied
  ledger.call(service,{kind:'verify',opId:randomUUID(),batchId,epoch,targetActor:agent.actor,
    verificationId:'test2',targetVersion:'v14',sourceDigest:'6'.repeat(64),report:{ok:true}})
  ledger.call(agent,{kind:'submit',opId:randomUUID(),batchId,epoch,verificationId:'test2'})
  await page.click('#candidate')
  await page.getByRole('button',{name:'录制新版',exact:true}).click()
  assert.match(await page.locator('#playing').textContent(),/v12/)
  await page.getByText('确认切换并录制').click()
  await page.waitForFunction(()=>document.querySelector('#playing').textContent.includes('v14'))
  assert.equal(seen.filter(q=>q.kind==='player' && q.versionId==='v14').length,1)
  assert.equal(status().versionId,'v12')
  await page.click('#mark')
  await page.click('#feedback')
  await page.waitForSelector('.draft .meta:text("v14")')
})

test('unknown export survives refresh without an automatic second write, then resumes the identical request',async t=>{
  const {page}=await fixture(t)
  const writes=[]
  await page.route('**/call',async route=>{
    const q=JSON.parse(route.request().postData())
    if (q.kind!=='export') return route.fallback()
    writes.push(q)
    if (writes.length===1)return route.abort()
    return route.fulfill({json:{path:q.destination}})
  })
  await page.click('#history')
  await page.getByText('导出工程').click()
  await page.getByLabel('导出到新目录').fill('/game/delivery')
  await page.getByText('导出工程').click()
  await page.waitForSelector('#actionError:visible')
  await page.reload()
  await page.waitForSelector('#record:enabled')
  await page.click('#history')
  await page.getByText('核对未确认操作',{exact:false}).click()
  assert.equal(writes.length,1)
  await page.getByText('核对并继续').click()
  await page.waitForSelector('#heading:text("导出已确认")')
  assert.equal(writes.length,2)
  assert.deepEqual(writes[1],writes[0])
  await page.click('#dismiss')
  await page.click('#history')
  await page.waitForSelector('#content p:text("本机曾导出至 /game/delivery")')
})
const write=(ledger,actor,kind,q)=>ledger.call(actor,{opId:randomUUID(),kind,...q}).applied
function propose(ledger,members) {
  const {batchId,epoch}=write(ledger,agent,'claim',{generation:1,versionId:'v12',members})
  write(ledger,service,'verify',{batchId,epoch,targetActor:agent.actor,verificationId:'vid',targetVersion:'v13',sourceDigest:'5'.repeat(64),report:{ok:true}})
  return write(ledger,agent,'submit',{batchId,epoch,verificationId:'vid'})
}
function seed(ledger,text='跳高',anchor=null){
 return write(ledger,creator,'add',{text,sourceVersion:'v12',feedbackId:randomUUID(),revisionId:randomUUID(),...(anchor&&{anchor,noteId:randomUUID()})})
}
const anchor={projectId:'store-jump',versionId:'v12',recordingId:'past',runId:'old',captureId:1,timeline:'original',step:12}

async function replayFixture(t,options) {
  const setup=await fixture(t,options)
  await setup.page.evaluate(()=>{window.renderReplay=true})
  await setup.page.click('#record')
  await setup.page.waitForSelector('#replayCurrent:enabled')
  return setup
}

for (const path of ['review','filter','reopen','pause'])
test('the latest edit survives '+path+' and sends with the global suggestion',async t=>{
  const {page,items}=await replayFixture(t)
  const boxes=page.locator('.draft textarea')
  await page.click('#feedback')
  await page.click('#global')
  await boxes.fill('整体柔和')
  await page.click('#mark')
  await boxes.nth(1).fill('跳高一点')
  await page.click('#return')
  if (path!=='pause') {
    await page.click('#replayCurrent')
    await page.waitForSelector('#replay')
  }
  await page.click('#feedback')
  await boxes.last().fill('不要跳高，只调整宽度')
  if (path==='pause')await page.getByText('暂停游戏再写').click()
  else if (path==='filter') {
    await page.focus('#filter')
    await page.selectOption('#filter','all')
  } else {
    if (path==='reopen') {
      await page.click('#return')
      await page.click('#feedback')
    }
    assert.equal(await boxes.inputValue(),'不要跳高，只调整宽度')
    await page.getByText('查看全部待发的 2 条').click()
  }
  await page.getByRole('heading',{name:'草稿 · 2'}).waitFor()
  await boxes.nth(1).waitFor()
  assert.deepEqual(await boxes.evaluateAll(nodes=>nodes.map(n=>n.value)),['整体柔和','不要跳高，只调整宽度'])
  assert.equal(items().length,0)
  await page.getByText('发送 2 条意见').click()
  await page.getByRole('heading',{name:'已发送 · 2'}).waitFor()
  const sent=items()
  assert.equal(sent.length,2)
  assert.equal(sent.find(i=>!i.anchor).text,'整体柔和')
  assert.equal(sent.find(i=>i.anchor?.step===12).text,'不要跳高，只调整宽度')
})

test('replay keeps same-frame pins while feedback is queued and after delivery',async t=>{
  const {page}=await replayFixture(t)
  await page.evaluate(()=>{window.fakeRun.committed=12})
  await page.click('#replayCurrent')
  await page.waitForSelector('#toggleReplay:text("从头播放")')
  assert.equal(await page.evaluate(()=>window.covers),undefined)
  for (const text of ['颜色再亮些','落地轻一点']) {
    await page.click('#atFrame')
    await page.locator('.draft textarea:focus').fill(text)
  }
  const pins=()=>page.locator('#pins button').allTextContents()
  assert.deepEqual(await pins(),['2'])
  const first=Promise.withResolvers(),gate=Promise.withResolvers()
  await page.route('**/call',async route=>{
    const q=route.request().postDataJSON()
    if (q.kind==='add')await (q.text==='颜色再亮些'?gate:first).promise
    await route.fallback()
  })
  try {
    await page.click('#send')
    await page.getByRole('heading',{name:'待同步 · 2'}).waitFor()
    assert.deepEqual(await pins(),['2'])
    assert.match(await page.innerText('#scope'),/此处 2 条 · 现场已送达 0 条/)
    first.resolve()
    await page.getByRole('heading',{name:'已发送 · 1'}).waitFor()
    assert.equal(await page.locator('#queue article').count(),2)
    assert.deepEqual(await pins(),['2'])
    await page.click('#atFrame')
    await page.locator('.draft textarea:focus').waitFor()
    assert.deepEqual(await pins(),['3'])
    assert.equal(await page.locator('#queue article').count(),3)
  } finally {first.resolve();gate.resolve()}
  await page.waitForSelector('#scope:text("现场已送达 2 条")')
  assert.deepEqual(await pins(),['3'])
})

test('an acknowledged opinion delivers its replay while a sibling is still retrying',async t=>{
  const {page,items}=await replayFixture(t,{overlapRefresh:true})
  await page.click('#mark')
  await page.click('#feedback')
  await page.locator('.draft textarea').fill('改形状')
  await page.getByText('查看位置').click()
  await page.click('#atFrame')
  await page.locator('.draft textarea:focus').fill('改颜色')
  let offline=true
  await page.route('**/call',async route=>{
    const q=route.request().postDataJSON()
    if (offline && q.kind==='add' && q.text==='改颜色')
      return route.fulfill({status:503,json:{code:'unavailable',message:'暂时无法发送'}})
    await route.fallback()
  })
  await page.click('#send')
  await page.getByRole('heading',{name:'待同步 · 1'}).waitFor()
  await page.waitForSelector('#scope:text("意见 #1 · 现场已送达")')
  assert.deepEqual(items().map(i=>i.text),['改形状'])
  assert.equal(items()[0].evidence.through,12)
  assert.match(await page.innerText('#notice'),/自动重试/)
  assert.equal(await page.innerText('#connection'),'本机已连接')
  assert.equal(await page.locator('#queue article').count(),2)
  assert.equal(await page.innerText('#pins'),'2')
  assert.match(await page.innerText('#queue'),/已发送 · 1[\s\S]*改形状/)
  offline=false
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await page.waitForFunction(()=>document.querySelector('#queue').innerText.split('现场已送达').length===3)
  assert.deepEqual(items().map(i=>i.text),['改形状','改颜色'])
  assert.doesNotMatch(await page.innerText('#notice'),/自动重试/)
  assert.equal(await page.innerText('#pins'),'2')
})

test('a stalled write response releases other evidence and retries by receipt',async t=>{
  const {page,ledger,items,seen}=await replayFixture(t)
  await page.click('#mark')
  await page.click('#feedback')
  await page.locator('.draft textarea').fill('改形状')
  await page.click('#global')
  await page.locator('.draft textarea:focus').fill('改颜色')
  const gate=Promise.withResolvers()
  let stalled
  await page.route('**/call',async route=>{
    const q=route.request().postDataJSON()
    if (q.kind!=='add' || q.text!=='改颜色')return route.fallback()
    stalled=q.opId
    const json=ledger.call(creator,q)
    await gate.promise
    await route.fulfill({json})
  })
  try {
    await page.click('#send')
    await page.getByText(/现场已送达/).waitFor({timeout:6000})
    assert.equal(items().find(i=>i.text==='改形状').evidence.through,12)
    await page.click('#global')
    await page.locator('.draft textarea:focus').fill('加声音')
    await page.click('#send')
    await page.getByRole('heading',{name:'已发送 · 3'}).waitFor()
    assert(seen.some(q=>q.kind==='operation' && q.opId===stalled))
    assert.deepEqual(items().map(i=>i.text).sort(),['改形状','改颜色','加声音'].sort())
  } finally {gate.resolve()}
})

test('marking a live game keeps the displayed frame in place',async t=>{
  const {page}=await fixture(t)
  await page.click('#record')
  await page.waitForSelector('#mark:enabled')
  const bounds=()=>page.locator('#stage iframe').evaluate(async frame=>{
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    return frame.getBoundingClientRect().toJSON()
  })
  await page.locator('#toast').waitFor({state:'hidden'})
  const before=await bounds()
  await page.click('#mark')
  await page.waitForSelector('#toast:text("已标记")')
  assert.deepEqual(await bounds(),before)
  await page.locator('#toast').waitFor({state:'hidden'})
  assert.deepEqual(await bounds(),before)
})

test('sending a replay opinion leaves a blank global note editable in the same panel',async t=>{
  const {page,items}=await replayFixture(t)
  await page.click('#feedback')
  await page.click('#global')
  await page.click('#return')
  await page.click('#replayCurrent')
  await page.click('#atFrame')
  await page.locator('.draft textarea').fill('起跳提前')
  await page.getByText('发送 1 条意见').click()
  await page.getByRole('heading',{name:'已发送 · 1'}).waitFor()
  await page.selectOption('#filter','all')
  await page.getByRole('heading',{name:'草稿 · 1'}).waitFor()
  assert.equal(await page.locator('.draft textarea').inputValue(),'')
  assert(await page.isDisabled('#send'))
  assert.deepEqual(items().map(item=>item.text),['起跳提前'])
})

test('cancelling a pending player request releases the drawing limit and restores the live game',async t=>{
  const {page}=await replayFixture(t,{limitStartupDrawing:true})
  const gate=Promise.withResolvers()
  await page.evaluate(()=>{window.fakeRun.committed=12})
  const player=req=>req.url()===controller+'/call' && req.postDataJSON().kind==='player'
  await page.route('**/call',async route=>{
    if (player(route.request()))await gate.promise
    await route.fallback()
  })
  try {
    await Promise.all([page.waitForRequest(player),page.click('#replayCurrent')])
    assert(await page.evaluate(()=>window.fakeRun.paused))
    await page.click('#cancelReplay')
    await page.waitForSelector('#pause:enabled',{timeout:3000})
    assert(!await page.evaluate(()=>window.fakeRun.paused))
    assert.deepEqual(await page.evaluate(()=>window.covers),[true,false])
    assert(await page.isHidden('#preparing'))
  } finally {gate.resolve()}
})

test('cancelling replay while an archive uploads leaves the upload running',async t=>{
  const {page,items,seen}=await replayFixture(t)
  await page.evaluate(()=>{window.readOld=({step})=>({step,frameId:'frame'+step})})
  await page.click('#mark')
  await page.click('#finish')
  await page.getByText('结束并保存').click()
  await page.waitForSelector('#recent:visible')
  await page.click('#feedback')
  await page.locator('.draft textarea').fill('灯光')
  const gate=Promise.withResolvers()
  await page.route('**/archive',async route=>{
    await gate.promise
    await route.fallback()
  })
  try {
    await Promise.all([page.waitForRequest('**/archive'),page.click('#send')])
    await page.click('#recent')
    await page.click('#cancelReplay')
    await page.waitForSelector('#record:enabled',{timeout:3000})
    assert(await page.isHidden('#preparing'))
    assert(!items()[0].evidence)
  } finally {gate.resolve()}
  await page.getByText(/现场已送达/).waitFor()
  assert.equal(items()[0].evidence.anchor.step,12)
  assert.equal(seen.filter(q=>q.kind==='player').length,1)
})

test('drafts stay editable but cannot be sent until replay is ready',async t=>{
  const {page,items}=await replayFixture(t)
  await page.click('#mark')
  await page.click('#feedback')
  const box=page.locator('.draft textarea')
  await box.fill('灯光')
  const gate=Promise.withResolvers()
  await page.route('**/call',async route=>{
    if (route.request().postDataJSON().kind==='player')await gate.promise
    await route.fallback()
  })
  try {
    await page.getByText('查看位置').click()
    await page.waitForSelector('#cancelReplay')
    assert.equal(await box.inputValue(),'灯光')
    assert(await page.isDisabled('#send'))
    await box.fill('灯光再亮一点')
    assert(await page.isDisabled('#send'))
  } finally {gate.resolve()}
  await page.waitForSelector('#replay')
  await page.click('#send')
  await page.waitForSelector('#scope:text("已送达")')
  assert.deepEqual(items().map(i=>i.text),['灯光再亮一点'])
})

test('starting a draft cancels a delayed play-around request',async t=>{
  const {page}=await replayFixture(t)
  await page.click('#mark')
  await page.click('#feedback')
  await page.getByText('查看位置').click()
  await page.click('#previousFrame')
  await page.evaluate(()=>{window.rangeReady=new Promise(resolve=>{window.releaseRange=resolve})})
  await page.click('#around')
  await page.click('#atFrame')
  const box=page.locator('.draft textarea').nth(1)
  await box.fill('停在这里')
  await page.evaluate(()=>window.releaseRange())
  await page.waitForSelector('#around:not([data-busy])')
  assert.equal(await page.inputValue('#seek'),'11')
  assert.equal(await page.innerText('#toggleReplay'),'播放')
  assert(await box.evaluate(node=>node===document.activeElement))
  await page.click('#around')
  await page.waitForSelector('#toggleReplay:text("从头播放")')
})

test('fallback inspection creates global feedback for the inspected version',async t=>{
  const {page,ledger,items}=await fixture(t)
  const {proposalId,reviewSeq,generation,targetVersion}=propose(ledger,[seed(ledger,'灯光',anchor)])
  write(ledger,creator,'adopt',{proposalId,reviewSeq,generation,targetVersion})
  await page.evaluate(()=>{window.readOld=({step})=>({step,frameId:'frame'+step,store:{step}})})
  await page.click('#feedback')
  await page.getByText(/^回看 /).click()
  await page.getByText('正在看 第 12 步').waitFor()
  assert.equal(await page.textContent('#version'),'v13')
  const suggest=page.getByText('对此版本提建议',{exact:true})
  assert(await suggest.isVisible())
  await suggest.click()
  const box=page.locator('.draft textarea')
  await box.waitFor()
  assert(await box.evaluate(node=>node===document.activeElement))
  await box.fill('旧版整体偏暗')
  await page.click('#send')
  await page.waitForSelector('#queue [data-feedback-id]:has-text("旧版整体偏暗"):has-text("待处理")')
  const added=items().find(i=>i.text==='旧版整体偏暗')
  assert.equal(added.sourceVersion,'v12')
  assert.equal(added.anchor,null)
})

test('a replay can switch back to the draft that opened it and move only that draft',async t=>{
  const {page}=await replayFixture(t)
  await page.click('#mark')
  await page.click('#mark')
  await page.click('#feedback')
  const view=page.getByText('查看位置')
  await view.first().click()
  await page.click('#previousFrame')
  await view.nth(1).click()
  await page.click('#previousFrame')
  await view.first().click()
  assert.equal(await page.inputValue('#seek'),'12')
  await page.click('#previousFrame')
  await page.click('#replaceMark')
  await page.getByText('确认更换').click()
  await page.waitForSelector('#modal',{state:'hidden'})
  assert.deepEqual(await page.locator('.draft .time').allInnerTexts(),['选定位置 · 第 11 步','附近 · 第 12 步'])
})

test('replay follows a moved draft through submission, but never edits a different revision',async t=>{
  const {page,ledger,items}=await replayFixture(t)
  await page.click('#mark')
  await page.click('#feedback')
  await page.locator('.draft textarea').fill('起跳慢')
  await page.getByText('查看位置').click()
  await page.click('#previousFrame')
  await page.click('#replaceMark')
  await page.getByText('确认更换').click()
  await page.click('#previousFrame')
  await page.click('#toMark')
  assert.equal(await page.inputValue('#seek'),'11')
  assert.match(await page.innerText('#scope'),/待发送/)
  const gate=Promise.withResolvers()
  await page.route('**/call',async route=>{
    if (route.request().postDataJSON().kind==='add')await gate.promise
    await route.fallback()
  })
  try {
    await page.click('#send')
    await page.waitForSelector('#queue :text("待同步")')
    assert.match(await page.innerText('#scope'),/待同步/)
    assert(await page.isHidden('#replaceMark'))
  } finally {gate.resolve()}
  await page.waitForSelector('#scope:text("已送达")')
  const [item]=items()
  assert.equal(item.anchor.step,11)
  await page.click('#previousFrame')
  await page.click('#replaceMark')
  assert.match(await page.innerText('#heading'),/改写.*#1/)
  await page.click('#dismiss')
  write(ledger,creator,'edit',{feedbackId:item.feedbackId,head:item.head,impact:null,text:'新要求',revisionId:randomUUID()})
  await page.waitForSelector('#scope:text("原修订已变化")')
  assert(await page.isHidden('#replaceMark'))
})

test('adding feedback at another recording keeps the new draft visible in replay',async t=>{
  const {page,ledger}=await replayFixture(t)
  seed(ledger,'灯光',anchor)
  await page.click('#replayCurrent')
  await page.waitForSelector('#replay')
  await page.click('#feedback')
  await page.selectOption('#filter','all')
  await page.getByText('同处再提').click()
  await page.locator('.draft textarea:focus').waitFor()
  assert.equal(await page.locator('.draft, [data-feedback-id]').count(),2)
  assert.equal(await page.inputValue('#filter'),'all')
  assert(await page.locator('.draft textarea').evaluate(box=>document.activeElement===box))
})

test('clearing a note during save remains unsaved until the empty value is acknowledged',async t=>{
  const {page,ledger,status}=await fixture(t)
  const item=seed(ledger)
  propose(ledger,[item])
  await page.click('#candidate')
  const gate=Promise.withResolvers()
  await page.route('**/call',async route=>{
    if (route.request().postDataJSON().kind==='rate')await gate.promise
    await route.fallback()
  })
  const box=page.locator('#content textarea')
  const rate=page.getByText('继续改',{exact:true})
  await box.fill('加速')
  await rate.click()
  try {await box.fill('')} finally {gate.resolve()}
  await page.waitForSelector('#content [aria-pressed=true]:enabled')
  assert.equal(status().proposal.notes[item.feedbackId],'加速')
  assert.match(await page.innerText('#content'),/备注未保存/)
  await page.getByText('采纳整版',{exact:true}).click()
  await page.waitForSelector('#actionError:text("保存补充内容")')
  await rate.click()
  await page.waitForSelector('#content [role=status]:text("已保存")')
  assert.equal(status().proposal.notes[item.feedbackId],undefined)
})

test('an open inspection follows delivery and claim without moving the selected frame',async t=>{
  const {page,ledger}=await fixture(t)
  const item=seed(ledger,'灯光',anchor)
  await page.evaluate(()=>{window.readOld=({step})=>({step,frameId:'frame'+step,store:{step}})})
  await page.click('#feedback')
  await page.getByText(/^回看 /).click()
  await page.getByRole('slider').press('ArrowRight')
  await page.getByText(/正在看 第 13 步/).waitFor()
  write(ledger,service,'capture',{...anchor,mode:'live',through:0})
  write(ledger,service,'evidence',{feedbackId:item.feedbackId,revisionId:item.revisionId,captureEpoch:1,noteId:item.noteId,
    anchor:{...anchor,frameId:'frame12'},through:12,digest:'3'.repeat(64)})
  write(ledger,agent,'claim',{versionId:'v12',generation:1,members:[item]})
  await page.getByText(/这条意见只送达至第 12 步/).waitFor()
  assert.equal(await page.getByRole('slider').inputValue(),'13')
  assert.match(await page.innerText('#modal'),/换点将作废整批/)
  await page.getByText('用所选位置').click()
  assert.match(await page.innerText('#modal'),/开发批次.*作废/)
})

for (const change of ['move','withdraw'])
test('a claim during '+change+' keeps the conflict and its positions visible in this recording',async t=>{
  const {page,ledger,items,status}=await replayFixture(t)
  await page.click('#replayCurrent')
  await page.waitForSelector('#toggleReplay:text("从头播放")')
  await page.click('#atFrame')
  await page.locator('.draft textarea:focus').fill('提高跳跃')
  await page.click('#send')
  const queue=page.locator('#queue')
  await queue.getByText(/现场已送达/).waitFor()
  if (change==='move') {
    await queue.getByText(/^回看 /).click()
    await page.click('#previousFrame')
    await page.click('#replaceMark')
  } else await queue.getByText('撤回',{exact:true}).click()
  const batch=write(ledger,agent,'claim',{generation:1,versionId:'v12',members:items()})
  await page.getByText(change==='move'?'确认改写':'确认撤回').click()
  await queue.getByText('核对冲突').click()
  await page.waitForSelector('#heading:text("意见已经变化")')
  assert.equal(await page.inputValue('#filter'),'session')
  const modal=await page.innerText('#modal')
  assert.match(modal,/服务当前内容 · 选定位置 · 第 12 步/)
  assert(modal.includes('本机未同步内容 · 选定位置 · 第 '+(change==='move'?11:12)+' 步'))
  assert.match(modal,/开发批次.*作废/)
  await page.getByText('放弃本机更改').click()
  await queue.getByText(/现场已送达/).waitFor()
  assert.equal(status().batch.batchId,batch.batchId)
  assert.equal(items()[0].anchor.step,12)
})

test('failed evidence and a successful retry update the card, replay and open details together',async t=>{
  const {page}=await replayFixture(t)
  await page.route('**/archive',route=>route.fulfill({status:400,json:{code:'wrong_frame',message:'现场未送达'}}),{times:1})
  await page.click('#mark')
  await page.click('#feedback')
  await page.locator('.draft textarea').fill('改形状')
  await page.getByText('查看位置').click()
  await page.waitForSelector('#seek:enabled')
  await page.click('#send')
  await page.waitForSelector('#queue :text("需补现场")')
  await page.waitForSelector('#scope:text("需补现场")')
  assert.doesNotMatch(await page.textContent('#totals'),/请通知 Agent/)
  await page.click('#frameDetails')
  await page.waitForSelector('#content :text("需补现场")')
  await page.click('#dismiss')
  await page.getByText('重试取证').click()
  await page.click('#frameDetails')
  await page.waitForSelector('#content :text("本条副本已送达至第 12 步")')
  assert.equal(await page.innerText('#scope'),'意见 #1 · 现场已送达')
  assert.match(await page.textContent('#totals'),/请通知 Agent/)
  assert.match(await page.innerText('#queue'),/现场已送达/)
})

test('confirming an identical conflict keeps the submitted candidate and rating',async t=>{
  const {page,ledger,items,status,seen}=await fixture(t)
  const original=seed(ledger)
  await page.click('#feedback')
  await page.getByText('修改',{exact:true}).click()
  await page.locator('#content textarea').fill('跳更高')
  const newer=write(ledger,creator,'edit',{feedbackId:original.feedbackId,head:original.head,impact:null,text:'跳更高',revisionId:randomUUID()})
  const proposal=propose(ledger,[newer])
  write(ledger,creator,'rate',{proposalId:proposal.proposalId,targetVersion:'v13',generation:1,
    reviewSeq:proposal.reviewSeq,feedbackId:original.feedbackId,rating:'yes'})
  await page.getByText('确认改写').click()
  await page.getByText('核对冲突').click()
  await page.getByText('确认内容一致').click()
  await page.getByText('核对冲突').waitFor({state:'hidden'})
  assert.equal(status().proposal.ratings[original.feedbackId],'yes')
  assert.equal(items()[0].revisionId,newer.revisionId)
  assert.equal(seen.filter(q=>q.kind==='edit').length,1)
})

test('zero is view-only and the drawer scales the game without resizing its viewport',async t=>{
  const {page}=await fixture(t)
  const atZero=runtime.replace('received:12,committed:4','received:0,committed:0').replace('step:12,precision','step:0,precision')
  await page.route('**/runtime.js',r=>r.fulfill({contentType:'text/javascript',body:atZero}))
  await page.reload()
  await page.click('#record')
  await page.waitForSelector('#mark:disabled')
  const frame=page.locator('#stage iframe')
  const width=await frame.evaluate(f=>f.clientWidth)
  await page.click('#feedback')
  await page.waitForFunction(()=>document.querySelector('#stage iframe').getBoundingClientRect().width<innerWidth)
  assert.equal(await frame.evaluate(f=>f.clientWidth),width)
  await page.setViewportSize({width:390,height:844})
  const drawer=await page.locator('#drawer').boundingBox()
  assert(drawer.y>250)
  assert.equal(await page.locator('.draft').count(),0)
})

test('loading a preview locks the old controls and respects a closed writing drawer',async t=>{
  const {page,ledger}=await fixture(t)
  await page.click('#record')
  await page.click('#feedback')
  await page.getByText('暂停游戏再写').click()
  await page.waitForSelector('#pause:text("继续")')
  propose(ledger,[seed(ledger)])
  const gate=Promise.withResolvers()
  await page.route('**/call',async r=>{
    if(r.request().postDataJSON().kind==='player')await gate.promise
    await r.fallback()
  })
  await page.click('#candidate')
  await page.getByRole('button',{name:'试玩',exact:true}).click()
  try {
    await page.waitForSelector('#preparing:visible')
    for(const id of ['pause','mark','finish','replayCurrent','global'])assert(await page.locator('#'+id).isDisabled(),id)
    await page.click('#return')
  } finally {gate.resolve()}
  await page.waitForSelector('#trial iframe')
  const canvas=page.frameLocator('#trial iframe').locator('canvas')
  await canvas.focus()
  await canvas.evaluate(c=>window.addEventListener('keydown',e=>c.dataset.key=e.code))
  await page.click('#feedback')
  await page.click('#global')
  assert.match(await page.innerText('.draft .meta'),/v13/)
  await page.locator('.draft textarea').fill('调整移动速度')
  await page.click('#return')
  await page.keyboard.press('ArrowLeft')
  assert.equal(await canvas.getAttribute('data-key'),'ArrowLeft')
  await page.click('#finish')
  await page.waitForSelector('#capture:text("录制中")')
})

test('the optional drawing limit ends when the candidate is ready',async t=>{
  const {page,ledger}=await fixture(t,{limitStartupDrawing:true})
  await page.click('#record')
  await page.waitForSelector('#pause:enabled')
  await page.evaluate(()=>{window.fakeRun.committed=12})
  propose(ledger,[seed(ledger)])
  await page.click('#candidate')
  await page.getByRole('button',{name:'试玩',exact:true}).click()
  await page.waitForSelector('#finish:enabled:text("返回原局 v12")')
  assert.deepEqual(await page.evaluate(()=>window.covers),[true,false])
})

test('replay skips unsaved steps, releases at ready and keeps a manual pause even if the hint fails',async t=>{
  const {page}=await replayFixture(t,{limitStartupDrawing:true})
  await page.click('#pause')
  for(const mode of ['uncommitted','normal','failed']) {
    await page.evaluate(mode=>{
      window.covers=[]
      window.failCover=mode==='failed'
      if(mode!=='uncommitted')window.fakeRun.committed=12
    },mode)
    await page.click('#replayCurrent')
    await page.waitForSelector('#seek:enabled')
    assert.deepEqual(await page.evaluate(()=>window.covers),mode==='uncommitted'?[]:[true,false])
    await page.click('#leaveReplay')
    await page.waitForSelector('#pause:enabled:text("继续")')
  }
})

test('a read-only delivered replay restores the drawer as it was before review',async t=>{
  const {page,ledger}=await fixture(t)
  const mark={...anchor,recordingId:'missing'}
  const item=seed(ledger,'灯光',mark)
  const {captureEpoch}=write(ledger,service,'capture',{...mark,mode:'live',through:12})
  write(ledger,service,'evidence',{feedbackId:item.feedbackId,revisionId:item.revisionId,noteId:item.noteId,
    anchor:{...mark,frameId:'frame12'},captureEpoch,digest:'4'.repeat(64),through:12})
  propose(ledger,[item])
  await page.evaluate(()=>{
    window.renderReplay=true
    window.readOld=({step})=>({step,frameId:'frame'+step,store:{step}})
  })
  await page.route('**/replay',route=>route.fulfill({body:'stub'}))
  for (const expanded of [false,true]) {
    if (expanded)await page.click('#feedback')
    await page.click('#candidate')
    await page.getByText('回看原问题').click()
    await page.waitForSelector('#scope:text("只读历史")')
    assert(await page.isHidden('#drawer'))
    await page.click('#frameDetails')
    await page.getByText('当前可查看至第 12 步').waitFor()
    assert.match(await page.innerText('#content'),/本条副本已送达至第 12 步/)
    await page.click('#dismiss')
    await page.click('#leaveReplay')
    await page.waitForSelector('#heading:text("验收 v13")')
    await page.click('#dismiss')
    assert.equal(await page.isVisible('#drawer'),expanded)
    assert.equal(await page.getAttribute('#feedback','aria-expanded'),String(expanded))
  }
})

test('reviewing the original issue never warns about moving a mark in either viewer',async t=>{
  const {page,ledger}=await fixture(t)
  propose(ledger,[seed(ledger,'灯光',anchor)])
  await page.evaluate(()=>{window.readOld=({step})=>({step,frameId:'frame'+step,store:{step}})})
  await page.click('#candidate')
  await page.getByText('回看原问题').click()
  await page.getByText('正在看 第 12 步').waitFor()
  assert.doesNotMatch(await page.innerText('#modal'),/换点将作废整批|用所选位置/)
  await page.click('#dismiss')
  await page.evaluate(()=>{window.renderReplay=true})
  await page.getByText('回看原问题').click()
  await page.waitForSelector('#seek:enabled')
  assert(await page.isHidden('#replaceMark'))
  assert.doesNotMatch(await page.innerText('#scope'),/换点将作废整批/)
})

test('only a saved, non-empty run clears the interruption notice',async t=>{
  const {page}=await fixture(t)
  await page.click('#record')
  await page.waitForSelector('#mark:visible')
  await page.reload()
  await page.waitForSelector('#notice:text("上次试玩已中断")')
  for (const committed of [0,4]) {
    await page.click('#record')
    await page.waitForSelector('#mark:visible')
    await page.evaluate(n=>{window.fakeRun.committed=n},committed)
    await page.click('#finish')
    await page.getByText('结束并保存',{exact:true}).click()
    await page.waitForSelector('#recent:visible')
    assert.equal((await page.textContent('#notice')).includes('上次试玩已中断'),committed===0)
  }
})

test('first key goes to the game, but a delayed launch leaves the editor alone',async t=>{
  const {page}=await fixture(t)
  await page.click('#play')
  await page.waitForSelector('#stage iframe')
  await page.waitForFunction(()=>document.activeElement===document.querySelector('#stage iframe'))
  const canvas=page.frameLocator('#stage iframe').locator('canvas')
  await canvas.evaluate(c=>window.addEventListener('keydown',e=>c.dataset.key=e.code))
  await page.keyboard.press('Space')
  assert.equal(await canvas.getAttribute('data-key'),'Space')
  assert.equal(await page.innerText('#capture'),'本次未录制')
  await page.click('#finish')
  await page.click('#feedback')
  await page.click('#global')
  const gate=Promise.withResolvers()
  await page.route('**/call',async route=>{
    if (route.request().postDataJSON().kind==='player')await gate.promise
    await route.fallback()
  })
  try {
    await page.click('#record')
    await page.locator('.draft textarea').fill('正在写')
  } finally { gate.resolve() }
  await page.waitForSelector('#mark:visible')
  await page.keyboard.type('123')
  assert.equal(await page.inputValue('.draft textarea'),'正在写123')
})

test('a rejected candidate remains playable without being called an older release',async t=>{
  const {page,ledger,seen}=await fixture(t)
  propose(ledger,[seed(ledger)])
  await page.click('#candidate')
  await page.getByText('录制新版',{exact:true}).click()
  await page.waitForSelector('#stage iframe')
  await page.waitForFunction(()=>document.activeElement===document.querySelector('#stage iframe'))
  await page.click('#candidate')
  const box=page.locator('#content textarea')
  await box.fill('😀'.repeat(1025))
  await page.getByText('满意',{exact:true}).click()
  assert.equal(await page.getByText(/超出 2 个字符单位/).count(),1)
  assert(await page.isHidden('#actionError'))
  assert.equal((await box.inputValue()).length,2050)
  assert(!seen.some(q=>q.kind==='rate'))
  await box.fill('')
  assert.doesNotMatch(await page.innerText('#modal'),/超出/)
  await page.getByText('退回',{exact:true}).click()
  await page.getByText('确认退回重做',{exact:true}).click()
  await page.waitForSelector('#candidate',{state:'hidden'})
  assert.equal(await page.innerText('#playing'),'试玩 v13')
  assert.equal(await page.innerText('#context'),'当前采纳 v12')
  for (const width of [820,390]) {
    await page.setViewportSize({width,height:800})
    assert(await page.isVisible('#context'))
  }
})

test('a hidden overlong global draft does not ask for corrections in the current game',async t=>{
  const {page}=await fixture(t)
  await page.click('#record')
  await page.waitForSelector('#mark:enabled')
  await page.click('#feedback')
  await page.click('#global')
  await page.locator('.draft textarea').fill('字'.repeat(2049))
  await page.selectOption('#filter','session')
  assert(await page.isHidden('#send'))
  assert.match(await page.textContent('#totals'),/超长 1/)
  await page.click('#mark')
  await page.getByRole('heading',{name:'草稿 · 2'}).waitFor()
  await page.selectOption('#filter','session')
  await page.locator('.draft textarea').fill('把跳台调低')
  assert.equal(await page.innerText('#send'),'发送 1 条意见')
  await page.selectOption('#filter','all')
  assert.equal(await page.innerText('#send'),'发送其余 1 条意见')
})

test('mixed drafts send only valid text and keep the full UTF-16 overflow after reload',async t=>{
  const {page,items,seen}=await fixture(t)
  const long='😀'.repeat(1024)+'保留原速'
  await page.click('#record')
  await page.click('#mark')
  await page.click('#feedback')
  await page.click('#global')
  await page.locator('.draft textarea:focus').fill(long)
  await page.getByText(/超出 4 个字符单位/).waitFor()
  await page.click('#global')
  await page.locator('.draft textarea:focus').fill('有效意见')
  await page.click('#global')
  assert.match(await page.innerText('#send'),/发送其余 1/)
  await page.click('#send')
  await page.getByRole('heading',{name:'已发送 · 1'}).waitFor()
  assert.deepEqual(items().map(i=>i.text),['有效意见'])
  assert.equal(seen.filter(q=>q.kind==='add').length,1)
  await page.reload()
  await page.waitForSelector('#record:enabled')
  assert.match(await page.textContent('#totals'),/超长 1 · 待补写 1/)
  await page.click('#feedback')
  const box=page.locator('.draft textarea').nth(1)
  assert.equal(await box.inputValue(),long)
  await box.fill('字'.repeat(2049))
  assert(await page.isDisabled('#send'))
  await box.fill('字'.repeat(2047))
  assert(await page.isEnabled('#send'))
  await box.fill(' '+long.slice(0,2048)+' ')
  await page.click('#send')
  await page.getByRole('heading',{name:'已发送 · 2'}).waitFor()
  assert.equal(items()[1].text,long.slice(0,2048))
  await page.getByText('修改',{exact:true}).first().click()
  await page.fill('#content textarea',long)
  await page.getByText('确认改写').click()
  await page.waitForSelector('#actionError:text("超出 4")')
  assert.equal(await page.inputValue('#content textarea'),long)
  assert(!seen.some(q=>q.kind==='edit'))
})

test('the journal checks saved text before moving a draft into the queue',async t=>{
  const {page,status}=await fixture(t)
  const rows=await page.evaluate(async state=>{
    const {openJournal}=await import('./outbox.mjs')
    const db=await openJournal(state)
    const drafts=await Promise.all([2049,2048].map(n=>db.draft('v12',null,'文'.repeat(n))))
    await db.submit(drafts)
    return (await db.rows()).map(r=>[r.type,(r.text??r.q.text).length]).sort()
  },status())
  assert.deepEqual(rows,[['draft',2049],['job',2048]])
})

test('project notification survives filters but not a queued withdrawal or disconnect',async t=>{
  const {page,ledger}=await fixture(t)
  seed(ledger)
  const notify=()=>page.waitForFunction(()=>document.querySelector('#totals').textContent.includes('请通知 Agent'))
  await notify()
  await page.click('#feedback')
  await page.selectOption('#filter','archive')
  await page.click('#return')
  assert.match(await page.textContent('#totals'),/请通知 Agent/)
  await page.route('**/instance',route=>route.abort())
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await page.waitForSelector('#connection.offline')
  assert.doesNotMatch(await page.textContent('#totals'),/请通知 Agent/)
  await page.unroute('**/instance')
  await page.evaluate(()=>window.dispatchEvent(new Event('online')))
  await notify()
  const gate=Promise.withResolvers()
  await page.route('**/call',async route=>{
    if (route.request().postDataJSON().kind==='withdraw')await gate.promise
    await route.fallback()
  })
  try {
    await page.click('#feedback')
    await page.getByText('撤回',{exact:true}).click()
    await page.getByText('确认撤回',{exact:true}).click()
    await page.getByRole('heading',{name:'待同步 · 1'}).waitFor()
    assert.doesNotMatch(await page.textContent('#totals'),/请通知 Agent/)
  } finally {gate.resolve()}
  await page.waitForSelector('#queue :text("已撤回")')
})
