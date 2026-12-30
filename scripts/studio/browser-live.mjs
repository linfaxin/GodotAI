// Usage: node scripts/studio/browser-live.mjs /path/to/extracted/kit [--five-minutes]
import { requirePlaytestDependency } from '../playtest-browser-build.mjs';
import assert from 'node:assert/strict';
import { opened } from './engine.mjs';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const { chromium } = requirePlaytestDependency('playwright');
const kit = path.resolve(process.argv[2]);
const root = fs.mkdtempSync(path.join(os.tmpdir(),'studio-live-'));
const cli = path.join(kit,'tools/node_modules/.bin/godotai-studio');
const project = path.join(root,'Store Jump');
fs.cpSync(path.join(kit,'starter'),project,{recursive:true});
const opts = ['--project',project,'--state',path.join(root,'state'),'--agent','demo','--json'];
const agent=(...args)=>{
  const result=spawnSync(cli,[...opts,...args],{encoding:'utf8',timeout:180000});
  if(result.status) throw Error(result.stderr);
  return JSON.parse(result.stdout);
};
const server=spawn(cli,['start',...opts],{stdio:['ignore','pipe','inherit']});
const lines=createInterface({input:server.stdout});
let browser, page;
try {
  const line=await Promise.race([once(lines,'line'),once(server,'exit').then(()=>{throw Error('server stopped');})]);
  const {origin,accessFile}=JSON.parse(line[0]);
  console.log(root,origin);
  assert.throws(()=>agent('status'),/unauthorized/);
  browser=await chromium.launch({executablePath:process.env.BROWSER_EXECUTABLE||'/usr/bin/chromium',headless:true,
    args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-dev-shm-usage']});
  page=await browser.newPage({viewport:{width:1440,height:920}});
  page.setDefaultTimeout(30000);
  page.on('pageerror',e=>console.error('pageerror',e.message.slice(-420)));
  page.on('console',m=>{ if(m.type()==='error') console.error(m.text().slice(-300)); });
  page.on('response',async r=>{if(r.status()>=400)console.error(r.url(),r.status(),(await r.text().catch(()=>'')).slice(-350));});
  await page.goto(origin);
  await page.locator('#studio-access').setInputFiles(accessFile);
  const click=id=>page.locator('#'+id).click();
  const button=t=>page.getByRole('button',{name:t,exact:true}).last().click();
  await page.waitForSelector('#connection.online');
  await page.screenshot({path:path.join(root,'start.png')});
  await click('access');
  await button('允许访问');
  await button('允许访问');
  await page.waitForTimeout(400);
  if (await page.locator('#modal').isVisible()) await click('dismiss');
  console.log('authorized',agent('status').versionId);
  await click('record');
  await page.waitForFunction(()=>!document.querySelector('#mark').hidden||document.querySelector('#startError').textContent,null,{timeout:120000});
  assert.equal(await page.locator('#startError').textContent(),'');
  const t=Date.now();
  const canvas=page.locator('#stage iframe').contentFrame().locator('canvas');
  await canvas.focus();
  await page.keyboard.down('ArrowRight');
  const waitStep=async n=>{
    await page.waitForFunction(n=>Number(document.querySelector('#capture').title.match(/已接收 (\d+)/)?.[1])>=n,n);
    return Number((await page.locator('#capture').getAttribute('title')).match(/已接收 (\d+)/)[1]);
  };
  const firstStep=await waitStep(4);
  await click('mark');
  assert(await page.evaluate(()=>document.activeElement.tagName==='IFRAME'),'focus changed');
  await page.keyboard.press('Space',{delay:60});
  await waitStep(firstStep+45);
  await click('mark');
  await page.keyboard.up('ArrowRight');
  await click('feedback');
  const drafts=page.locator('.draft textarea');
  await drafts.nth(1).waitFor();
  await button('同处再提');
  await drafts.nth(2).waitFor();
  for(const [i,text] of ['地面向右快一点','跳台太难','第一跳高度别变'].entries()) await drafts.nth(i).fill(text);
  await click('send');
  async function waitNotes(count) {
    for(let attempt=0;attempt<135;attempt++){
      await page.waitForTimeout(800);
      const result=agent('feedback','list');
      if (attempt%15===4) console.log("waiting",await page.locator("#notice").textContent(),await page.locator("#capture").getAttribute("title"));
      if (result.items.filter(x=>x.evidence).length===count) return result;
    }
    throw Error('Missing evidence');
  }
  const first=await waitNotes(3);
  console.log('captured',first.items.map(i=>i.anchor.step),await page.locator('#capture').textContent());
  assert.equal(new Set(first.items.map(i=>i.evidence.anchor.frameId)).size,2);
  await page.screenshot({path:path.join(root,'play.png')});
  await click('return');
  const earliest=first.items.toSorted((a,b)=>a.anchor.step-b.anchor.step)[0];
  const firstFrame=agent('feedback','show',String(earliest.number),'--evidence').frame;
  console.log('frame',firstFrame.frameId,firstFrame.through,firstFrame.store.player.x);
  await page.waitForTimeout(process.argv.includes('--five-minutes')?105000:1000);
  await canvas.focus();
  await page.keyboard.down('ArrowLeft');
  await page.waitForTimeout(270);
  await click('mark');
  await page.keyboard.up('ArrowLeft');
  await click('feedback');
  await drafts.first().fill('落地前给提示');
  await click('global');
  await drafts.nth(1).fill('背景亮一点');
  await click('send');
  await waitNotes(4);
  await click('return');
  if (process.argv.includes('--five-minutes')) await page.waitForTimeout(Math.max(0,t+300000-Date.now()));
  await click('mark');
  await click('feedback');
  await drafts.first().fill('贴墙后有点卡');
  await click('send');
  const last=await waitNotes(5);
  assert.equal(last.items.length,6);
  assert.equal(last.items.filter(i=>i.anchor===null).length,1);
  assert.equal(new Set(last.items.filter(i=>i.anchor).map(i=>i.anchor.runId)).size,1);
  assert(last.items[5].anchor.step>firstFrame.through);
  console.log('all six',last.items.map(i=>i.anchor?.step),Date.now()-t);
  await click('return');
  await click('finish');
  await button('结束并保存');
  await page.waitForSelector('#modal',{state:'hidden'});
  await page.waitForSelector('#record:visible');
  await page.reload();
  await page.waitForSelector('#connection.online');
  assert.equal(agent('feedback','list').items.length,6);
  // A burst of inputs recovering one closed archive should land on the last step.
  await click('feedback');
  const recent=last.items[5];
  await page.locator('[data-feedback-id="'+recent.feedbackId+'"]').getByText(/^回看/).click();
  const range=page.locator('#content input[type=range]');
  await page.waitForSelector('#content input[type=range]:enabled');
  for(let i=0;i<12;i++)await range.press('ArrowLeft');
  await page.getByText('正在看 第 '+(recent.anchor.step-12)+' 步').waitFor();
  await button('回到标记');
  await page.getByText('正在看 第 '+recent.anchor.step+' 步').waitFor();
  assert(await page.getByText('用所选位置',{exact:true}).isDisabled());
  await click('dismiss');
  // A different browser profile has no local archive. Editing text must not
  // require the original writer, and the next Agent must still be able to clip it.
  await page.close();
  page=await browser.newPage();
  await page.goto(origin);
  await page.locator('#studio-access').setInputFiles(accessFile);
  await page.waitForSelector('#connection.online');
  await click('feedback');
  const card=page.locator('[data-feedback-id="'+earliest.feedbackId+'"]');
  await card.getByText(/^回看/).click();
  await page.getByText(/仅显示已核验的原标记/).waitFor();
  assert(await page.locator('#content input[type=range]').isDisabled());
  await click('dismiss');
  await card.getByText('修改',{exact:true}).click();
  await page.locator('#content textarea').fill('地面向右快一点，空中不变');
  await button('确认改写');
  await card.getByText('地面向右快一点，空中不变',{exact:true}).waitFor();
  await card.getByText(/现场可读/).waitFor();
  const edited=agent('feedback','show',String(earliest.number),'--evidence');
  assert.notEqual(edited.revisionId,earliest.revisionId);
  assert.equal(edited.evidence.digest,earliest.evidence.digest);
  assert.equal(edited.frame.frameId,firstFrame.frameId);
  await card.getByText('同处再提',{exact:true}).click();
  const text='保留起步时的方向';
  await page.locator('.draft textarea').fill(text);
  await click('send');
  const extra=page.locator('[data-feedback-id]').filter({hasText:text});
  await extra.getByText(/现场可读/).waitFor();
  const added=agent('feedback','list').items.find(i=>i.text===text);
  assert.notEqual(added.noteId,earliest.noteId);
  assert.equal(added.evidence.digest,earliest.evidence.digest);
  const {frame,clip}=agent('feedback','show',String(added.number),'--evidence','--clip');
  assert.equal(frame.frameId,firstFrame.frameId);
  await opened(clip.file,archive=>{
    assert.equal(archive.feedbackById('original',added.noteId).text,text);
    assert.throws(()=>archive.feedbackById('original',earliest.noteId),{code:'feedback_unavailable'});
  });
  await extra.getByText('撤回',{exact:true}).click();
  await button('确认撤回');
  await extra.getByText(/已撤回/).waitFor();
  assert.equal(agent('feedback','list').items.length,6);
  console.log('Fresh browser retained the frame and exported an independent single-note clip');
} catch(error) {
  if (page) {
    console.error((await page.locator('body').innerText()).slice(-820));
    await page.screenshot({path:path.join(root,'failure.png')});
  }
  throw error;
} finally {
  await browser?.close();
  server.kill('SIGTERM');
  lines.close();
}
