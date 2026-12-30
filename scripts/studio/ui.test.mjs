import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { chromium } from '../../apps/playground/node_modules/playwright/index.mjs'
import { Ledger } from './ledger.mjs'

// Exercise real DOM, keyboard input, IndexedDB, HTTP adapter and project ledger.
// Stub only the game and transfer at the browser boundary. The Kit's end-to-end
// run separately checks the engine, archive, filesystem and authentication.
const runtime = `
export function startStudioRuntime({container,versionId,projectId,record}){
  const frame=document.createElement('iframe')
  frame.src='http://127.0.0.1:9901/game'
  container.replaceChildren(frame)
  const state={projectId,versionId,runId:crypto.randomUUID(),received:12,committed:4,recording:record,paused:false,
    ...(record&&{recordingId:crypto.randomUUID(),captureId:1,archiveId:crypto.randomUUID()})}
  return {
    status:()=>({...state}),mark:()=>({...state,step:12,precision:'near',timeline:'original'}),
    saveNote(mark,noteId){state.committed=12;return {...mark,frameId:'frame'+mark.step,noteId}},
    snapshot:()=>({through:12,file:new File(['stub'],'test.godotrecord')}),
    readFrame:({step})=>({step,frameId:'frame'+step,store:{x:7},assertions:{won:false}}),
    pause(){state.paused=true},resume(){state.paused=false},end(){state.recording=false},
    close(){frame.remove()},focus(){frame.focus()}
  }
}
export function recoverStudioRecording(mark){
  if(mark.recordingId==='missing') throw Object.assign(Error('此浏览器没有原录制'),{code:'missing_archive'})
  return {status:()=>({...mark,committed:18,recording:false}),readFrame:window.readOld,close(){}}
}
`
const controller='http://127.0.0.1:9900'
const creator={actor:'creator',role:'creator'}
const service={actor:'service',role:'service'}
const agent={actor:'test',role:'agent'}
async function fixture(t) {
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
        if(q.kind==='player')return send({base:'/example/'})
        if(q.kind==='permissions')return send({agents:[{actor:'test',allowed}]})
        if(q.kind==='authorize'){allowed=q.allowed;return send({allowed})}
        if(q.kind==='status')return send({...status(),projectPath:'/demo/Store Jump',cli:'studio status',changedFiles:['game/src/App.tsx']})
        return send(ledger.call(q.kind==='capture'?service:creator,q))
      }catch(e){return route.fulfill({status:400,json:{message:e.message,code:e.code||'invalid'}})}
    }
    const contentType=file.endsWith('svg')?'image/svg+xml':file.endsWith('css')?'text/css':file.endsWith('html')?'text/html':'text/javascript'
    const url=new URL(['api.js','capture.mjs'].includes(file)?file:'ui/'+file,import.meta.url)
    return route.fulfill({contentType,body:await readFile(url)})
  })
  await page.goto(controller)
  await page.locator('#studio-access').setInputFiles({name:'studio-access.json',mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify({origin:controller,instance:'i1',token:'mock'}))})
  await page.waitForSelector('#record:enabled')
  return {page,ledger,items,status,seen}
}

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
  await page.waitForFunction(()=>document.querySelector('#count').textContent==='2')
  await page.click('#feedback')
  await page.getByText('暂停书写').click()
  await page.locator('.draft textarea').nth(0).fill('跳台太难')
  await page.locator('.draft textarea').nth(1).fill('第一跳高度别变')
  await page.click('#global')
  await page.locator('.draft textarea').nth(2).fill('背景亮一点')
  await page.keyboard.press('Enter')
  assert.equal(items().length,0)
  await page.locator('#send').evaluate(button=>{button.click();button.click()})
  await page.waitForFunction(()=>document.querySelectorAll('[data-feedback-id]').length===3&&document.querySelector('#queue').innerText.split('现场可读').length===3)
  assert.equal(items().length,3)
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
      testChanges:[{name:'ground',at:1,field:'/store/player/vx',before:360,after:420}],
      items:[{feedbackId:a.feedbackId,revisionId:a.revisionId,mode:'repair',assertion:'won',targetStep:14,
        assertionValues:{original:false,candidate:true},checks:[{at:12,field:'/store/player/x',before:70,after:71,equals:71}]},
        {feedbackId:b.feedbackId,revisionId:b.revisionId,mode:'manual',verification:'manual',reason:'核对高度'}]}})
  ledger.call(agent,{kind:'submit',opId:randomUUID(),batchId,epoch,verificationId:'test1'})
  await page.click('#candidate')
  await page.getByRole('button',{name:'试玩',exact:true}).click()
  await page.waitForSelector('#trial iframe')
  assert.equal(await page.locator('#stage iframe').count(),1)
  assert.equal(await page.locator('#mark').isVisible(),false)
  await page.click('#finish')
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
  await page.click('#dismiss')
  await page.click('#candidate')
  assert.equal(await cards.nth(0).locator('textarea').inputValue(),'第二跳延长一点')
  await cards.nth(0).getByText('继续改').click()
  await page.waitForSelector('#content article:first-of-type [aria-pressed=true]:text("继续改")')
  await cards.nth(1).getByText('满意').click()
  await page.waitForSelector('#content article:last-of-type [aria-pressed=true]:text("满意")')
  await page.getByText('采纳整版',{exact:true}).click()
  assert.match(await page.locator('#content').innerText(),/ground.*player\/vx.*360 → 420/)
  assert.equal(status().versionId,'v12')
  await page.getByText('接受新预期并采纳整版').click()
  await page.waitForFunction(()=>document.querySelector('#version').textContent==='v13')
  assert.equal(status().versionId,'v13')
  assert.match(await page.locator('#playing').textContent(),/v12/)
  assert.equal(items().find(v=>v.feedbackId===b.feedbackId).status,'resolved')
  const followup=items().find(v=>v.feedbackId===a.feedbackId)
  assert.equal(followup.text,a.text)
  assert.equal(followup.lastReview.note,'第二跳延长一点')
  assert.equal(followup.evidence.anchor.frameId,a.evidence.anchor.frameId)
  await page.click('#history')
  await page.getByText('回退到此版').click()
  await page.getByText('确认回退').click()
  await page.waitForFunction(()=>document.querySelector('#version').textContent==='v12')
  assert.equal(status().generation,3)
  await page.click('#feedback')
  const card=page.locator('[data-feedback-id="'+a.feedbackId+'"]')
  await card.getByText('历史').click()
  await page.getByText('回看此处').waitFor()
  assert.match(await page.innerText('#content'),/v13 · 已采纳 · 继续改[\s\S]*第二跳延长一点/)
  await page.getByText('回看此处').click()
  await page.waitForSelector('#content p:text("第 12 步")')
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
  await page.getByText(/本机保存至第 18 步/).waitFor()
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
  await page.getByText('回到标记').click()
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
  await drafts.first().fill('跳高')
  await drafts.nth(1).fill('保留目标线')
  await page.click('#send')
  await page.waitForFunction(()=>document.querySelector('#queue').innerText.split('现场可读').length===3)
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
    sourceDigest:'5'.repeat(64),report:{ok:true}})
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
  write(creator,'reject',{proposalId,generation,targetVersion,reviewSeq})
  propose('v14')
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
  await page.waitForSelector('#version:text("v14")')
  assert.equal(status().versionId,'v14')
  assert.deepEqual(ledger.call(agent,{kind:'list',open:true}).items.map(i=>i.number),[1,2])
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
    await box.fill('加速，空中不变')
  } finally {gate.resolve()}
  await second.click()
  await page.waitForSelector('#content article:last-of-type [aria-pressed=true]:text("满意")')
  const proposal=status().proposal
  assert.equal(proposal.reviewSeq,2)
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
  await content.locator('textarea').fill('一成')
  await page.getByText('确认回答开发问题').click()
  await page.getByText(/等待读取/).waitFor()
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
  await card.getByText(/现场可读/).waitFor()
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
  await page.waitForFunction(()=>document.querySelector('#totals').textContent.includes('待发 1'))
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
    await page.getByText('另存草稿',{exact:true}).waitFor()
  }
  await collide('本页未保存')
  await page.click('#global')
  await drafts.nth(1).fill('独立意见')
  await page.click('#send')
  await page.locator('#delivery').filter({hasText:'已送达 1'}).waitFor()
  assert.deepEqual(items().map(i=>i.text),['独立意见'])
  assert.equal(await drafts.first().inputValue(),'本页未保存')
  await page.locator('.draft').getByText('放弃',{exact:true}).click()
  await page.locator('#actions').getByText('放弃',{exact:true}).click()
  await page.waitForSelector('#modal',{state:'hidden'})
  assert.equal(await drafts.first().inputValue(),'另一页的版本')
  await collide('保留本页新意见')
  await page.getByText('另存草稿',{exact:true}).click()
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
  await page.getByText(/现场可读/).waitFor()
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
  await page.getByText('另存草稿',{exact:true}).click()
  assert.equal(await page.locator('.draft textarea').inputValue(),'所有跳台都降低一点')
  await page.click('#send')
  await page.locator('#delivery').filter({hasText:'已送达 2'}).waitFor()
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

test('partial evidence receipts only retry the missing note and recording a proposal requires switching runs',async t=>{
  const {page,ledger,items,status}=await fixture(t)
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
  await page.waitForFunction(()=>document.querySelector('#queue').innerText.split('现场可读').length===3)
  assert.equal(attempts.length,2)
  assert.deepEqual(attempts[1],[attempts[0][1]])
  await page.click('#return')
  const {versionId,generation}=status()
  const {batchId,epoch}=ledger.call(agent,{kind:'claim',opId:randomUUID(),versionId,generation,members:items()}).applied
  ledger.call(service,{kind:'verify',opId:randomUUID(),batchId,epoch,targetActor:agent.actor,
    verificationId:'test2',targetVersion:'v14',sourceDigest:'6'.repeat(64),report:{ok:true}})
  ledger.call(agent,{kind:'submit',opId:randomUUID(),batchId,epoch,verificationId:'test2'})
  await page.click('#candidate')
  await page.getByText('录制新版').click()
  assert.match(await page.locator('#playing').textContent(),/v12/)
  await page.getByText('确认切换并录制').click()
  await page.waitForFunction(()=>document.querySelector('#playing').textContent.includes('v14'))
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
