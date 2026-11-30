import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { playtestDifferences } from '../../../packages/engine/dist/playtest/game.js';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { createStaticServer } from './serve.mjs';

/** The only game inputs to this viewer come from the exported archive. */
export async function verifyIndependentPlaytest(browser, filename) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'godot-playtest-'));
  const site = path.join(temporary, 'preview');
  let closeArchive;
  let context;
  let viewer;
  let preview;
  const location = server => 'http://127.0.0.1:' + server.address().port;
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  try {
    const { archive, close } = await readPlaytestArchive(filename, { extractTo: site });
    closeArchive = close;
    const timeline = archive.paths().find(item => item.id === 'original');
    assert(timeline && timeline.through > 0);
    const source = `
      import {prepareWorkerRelease} from '${root}packages/engine/dist/browser/release-adapter.js';
      import {WorkerPreviewRunner} from '${root}packages/engine/dist/browser/dedicated/worker-runner.js';
      import {PlaytestSession} from '${root}packages/engine/dist/playtest/session.js';
      import {prepareArchivedPlaytest} from '${root}packages/project-tools/dist/browser/playtest.js';
      const get=async url=>{const response=await fetch(url); if(!response.ok)throw Error('Fetch '+url);return response;};
      const bytes=async url=>new Uint8Array(await (await get(url)).arrayBuffer());
      window.verifyPlaytest=async (root, through, target, single)=>{
        const [descriptorBytes, siteManifestBytes, info]=await Promise.all([
          bytes(root+'engine-release.json'), bytes(root+'manifest.json'), get('/header').then(r=>r.json())
        ]);
        const prepared=await prepareWorkerRelease({descriptorBytes,siteManifestBytes,previewBaseUrl:root,
          presentationBackend:'direct',allowedOrigins:[new URL(root).origin],cachePolicy:'revalidate'});
        const artifact=await prepareArchivedPlaytest(info,prepared.facts,
          sha=>bytes(root+'packs/'+sha+'.pck'));
        const container=document.querySelector('#viewport');
        const releaseContext={...artifact.manifest.releaseContext,releaseRoot:root};
        const runner=new WorkerPreviewRunner({container,previewUrl:root+'preview.html',
          release:{...prepared.release,releaseContext},deadlines:{starting:30000}});
        const recent=[];
        runner.subscribe(event=>{recent.push(event);if(recent.length>12)recent.shift();});
        let session;
        try{
          const run=await runner.run({...artifact,manifest:{...artifact.manifest,releaseContext}});
          session=new PlaytestSession(runner,run.runId);
          let ready=false;
          for(let i=0;i<24;i++){
            try{const declaration=await session.send('describe',{},300);ready=Boolean(declaration.contract);if(ready)break;}
            catch{}
            await new Promise(resolve=>setTimeout(resolve,40));
          }
          if(!ready)throw Error('Playtest project did not declare its baseline');
          const completed=new Promise((resolve,reject)=>{
            const timer=setTimeout(()=>reject(Error('Playtest timeout')),35000);
            session.subscribe(event=>{
              if(event.kind==='parked'||event.kind==='replay-ended'){
                clearTimeout(timer);
                if(event.kind==='parked')resolve(event);else reject(Error(event.reason));
              }
            });
          });
          await session.prepare(info,through,target,
            (first,last)=>get('/frames?first='+first+'&last='+last).then(r=>r.json()),{single});
          const parked=await completed;
          return {step:parked.step,frame:parked.frame,worker:run.workerId};
        } catch(error){throw Error(error.message+' '+JSON.stringify(recent));}
        finally {session?.close();await runner.dispose();}
      };
    `;
    const result = await build({ stdin: { contents: source, resolveDir: root }, write: false, format: 'esm', platform: 'browser', bundle: true });
    const application = result.outputFiles[0].contents;
    viewer = createServer((request, response) => {
      const url = new URL(request.url, 'http://localhost');
      try {
        if (url.pathname === '/') {
          response.writeHead(200, { 'Content-Type': 'text/html' });
          response.end('<!doctype html><title>Independent playtest viewer</title><div id="viewport" style="width:900px;height:500px"></div><script type="module" src="/app.js"></script>');
        } else if (url.pathname === '/app.js') {
          response.writeHead(200, { 'Content-Type': 'application/javascript' }).end(application);
        } else if (url.pathname === '/header' || url.pathname === '/frames') {
          const payload = url.pathname === '/header' ? archive.header : archive.frames('original', Number(url.searchParams.get('first')), Number(url.searchParams.get('last')));
          response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
        } else response.writeHead(404).end();
      } catch (error) { response.writeHead(422).end(String(error)); }
    });
    preview = createStaticServer(site);
    await Promise.all([viewer, preview].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
    context = await browser.newContext();
    const external = [];
    await context.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith(location(viewer) + '/') || url.startsWith(location(preview) + '/') || url.startsWith('blob:'))
        return route.continue();
      external.push(url);
      return route.abort();
    });
    const page = await context.newPage();
    const faults=[];
    page.on('response',response=>{if(response.status()>=400&& !response.url().endsWith('favicon.ico'))faults.push([response.status(),response.url()]);});
    page.on('pageerror',error=>faults.push(error.message));
    await page.goto(location(viewer));
    await page.waitForFunction(() => globalThis.verifyPlaytest);
    async function verify(target, single) {
      const reply = await page.evaluate(({ root, through, target, single }) => globalThis.verifyPlaytest(root, through, target, single),
        { root: location(preview) + '/', through: timeline.through, target, single }).catch(error => {
          throw Error(error.message + ' ' + JSON.stringify({ faults, external }));
        });
      assert.equal(reply.step, target);
      assert.deepEqual(playtestDifferences(archive.frames('original', target, target)[0], reply.frame), []);
      return reply;
    }
    const single = await verify(Math.min(60, timeline.through), true);
    const reply = await verify(timeline.through, false);
    assert.notEqual(single.worker, reply.worker);
    assert.deepEqual(external, []);
    return { matchedThrough: reply.step, singleStepThrough: single.step, worker: reply.worker };
  } finally {
    closeArchive?.();
    await context?.close();
    await Promise.all([viewer, preview].filter(Boolean).map(server => new Promise(resolve => server.close(resolve))));
    await rm(temporary, { recursive: true, force: true });
  }
}
