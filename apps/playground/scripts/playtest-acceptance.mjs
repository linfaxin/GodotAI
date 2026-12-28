import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';
import { siteIdentity } from './site-evidence.mjs';

// New React projects launch a background preview. Let it finish before taking ownership for capture.
export function waitForStarterPreview(page) {
  return page.waitForFunction(() => {
    const api = globalThis.godotPlayground;
    const { projectId, activeRunId } = api.get_project_context().result;
    if (!activeRunId) return false;
    const run = api.get_run({runId:activeRunId}).result;
    return run?.projectId === projectId && run.state === 'running';
  });
}

// Exercise the copyable score example in both the Driver fixture and the real project importer.
export function styledScore(source, readme) {
  function scoreTag(code, file) {
    const labels = (code.match(/<Text\b[\s\S]*?\/>/g) ?? []).filter(tag => tag.includes('`Score ${score}`'));
    assert.equal(labels.length, 1, 'Expected one score label in ' + file);
    return labels[0];
  }
  const snippets = [...readme.matchAll(/```tsx\r?\n([\s\S]*?)\r?\n```/g)].map(match => match[1]);
  return source.replace(scoreTag(source, 'App.tsx'), scoreTag(snippets.join('\n'), 'README.md'));
}

// The native observer exposes CanvasItem visibility. Label text is not an exported property.
export async function assertVisibleLabels(call, count) {
  const { activeRunId: runId } = await call('get_project_context');
  const { nodes } = await call('get_runtime_tree', { runId, depth: 6 });
  const labels = nodes.filter(node => node.type === 'Label');
  assert(labels.length > 0, 'Expected a visible label');
  if (count !== undefined) assert.equal(labels.length, count);
  for (const { path } of labels) {
    const { properties } = await call('inspect_runtime_node', { runId, path, properties: ['visible'] });
    assert.deepEqual(properties, [{ name: 'visible', value: true }]);
  }
  return labels.length;
}

/** Isolated editor and preview origins. Always write the failing candidate and diagnostics as well. */
export async function runStoreCase({ site, out, name, hasTouch = false }, run) {
  await mkdir(out, {recursive:true});
  const { payloads, ...release } = await siteIdentity(site);
  const report = { name, release, status: 'failed', errors: [] };
  const editor = createStaticServer(site), preview = createStaticServer(site);
  const origin = server => 'http://127.0.0.1:' + server.address().port;
  const serve = editor.listeners('request')[0];
  editor.removeAllListeners('request');
  editor.on('request', (request, response) => {
    if (request.url !== '/preview-config.json') return serve(request, response);
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ previewOrigin: origin(preview) }));
  });
  let browser, page;
  try {
    await Promise.all([editor, preview].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
    browser = await launchBrowser({ browser:'chromium', args:['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
    report.browser = browser.version();
    page = await browser.newPage({viewport:{width:1440, height:960}, hasTouch});
    page.on('pageerror', error => report.errors.push(error.message));
    page.setDefaultTimeout(90_000);
    const control = id => page.locator('#playtest-' + id);
    const press = id => control(id).click();
    const panel = async () => { if (!await control('dialog').evaluate(dialog => dialog.open)) await press('toggle'); };
    const status = text => page.waitForFunction(text => document.querySelector('#playtest-status').textContent.includes(text), text);
    const canvas = page.frameLocator('#preview iframe').locator('canvas');
    const pixels = async filename => createHash('sha256').update(await canvas.screenshot({
      path:path.join(out, filename + '.png'), style:'#playtest-dialog, #playtest-dialog::backdrop { visibility: hidden }',
    })).digest('hex');
    const call = async (method, input) => {
      const reply = await page.evaluate(({method,input}) => globalThis.godotPlayground[method](input), {method,input});
      assert.equal(reply.ok, true, JSON.stringify(reply));
      return reply.result;
    };
    const open = async file => {
      await panel();
      await control('file').setInputFiles(file);
      const result = await control('file').evaluate(el => globalThis.godotPlayground.open_playtest_archive({file:el.files[0]}));
      assert.equal(result.ok, true, JSON.stringify(result));
      return { archiveId:(await call('get_playtest_archive')).archiveId, timeline:'original' };
    };
    const download = async filename => {
      const event = page.waitForEvent('download');
      await press('export');
      await (await event).saveAs(filename);
      await status('已导出试玩归档');
    };
    const start = async (flags = '') => {
      await page.goto(origin(editor) + '/' + flags);
      await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
    };
    const checkArchive = ({header}) => {
      for (const key of ['releaseId','descriptorHash','candidateId'])
        assert.equal(header[key], release[key], 'Wrong archive ' + key);
    };
    await run({ page, start, report, control, press, panel, status, canvas, pixels, call, open, download, checkArchive });
    assert.deepEqual(report.errors, []);
    report.status = 'passed';
  } catch (error) {
    report.failure = String(error.stack ?? error);
    report.diagnostic = await page?.evaluate(() => ({
      status:document.querySelector('#playtest-status')?.textContent,
      logs:document.querySelector('#logs')?.textContent.slice(-2500),
    })).catch(() => null);
    console.error(report.diagnostic);
    throw error;
  } finally {
    await browser?.close();
    await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
    await writeFile(path.join(out, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  }
}
