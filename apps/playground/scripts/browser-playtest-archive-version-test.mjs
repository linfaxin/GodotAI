import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { samePlaytestRuntime } from '@godot-js/engine/playtest/archive';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const file = option('--archive');
if (!file) throw Error('Pass --archive with a feedback clip whose runtime differs from --site');
const site = path.resolve(option('--site') ?? defaultTestDirectory());
const output = path.resolve(option('--out') ?? '.artifacts/playtest-archive-version');
const scratch = await mkdtemp(path.join(tmpdir(), 'playtest-archive-version-'));
const origin = server => 'http://127.0.0.1:' + server.address().port;
let browser;
const servers = [];
try {
  await mkdir(output, { recursive: true });
  const runtime = path.join(scratch, 'runtime');
  const { archive, close } = await readPlaytestArchive(file, { extractTo: runtime, executionOnly: true });
  const { header } = archive;
  close();
  assert(header.clip?.feedbackTarget);
  const readRuntime = root => Promise.all(['engine-release.json', 'manifest.json'].map(async name =>
    JSON.parse(await readFile(path.join(root, name), 'utf8'))));
  assert.equal(samePlaytestRuntime(...await readRuntime(runtime), ...await readRuntime(site)), false,
    'Use a pair of different runtime releases');

  const prefix = '/releases/' + header.descriptorHash + '/' + header.candidateId + '/';
  const editor = createStaticServer(site), current = createStaticServer(site);
  const historical = createStaticServer(runtime, { urlPrefix: prefix });
  servers.push(editor, current, historical);
  let corrupt = false, historicalRequests = 0;
  const serveHistorical = historical.listeners('request')[0];
  historical.removeAllListeners('request');
  historical.on('request', (request, response) => {
    historicalRequests++;
    if (corrupt && request.url === prefix + 'manifest.json') {
      return response.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }).end('{}');
    }
    return serveHistorical(request, response);
  });
  const serveEditor = editor.listeners('request')[0];
  editor.removeAllListeners('request');
  editor.on('request', (request, response) => {
    if (request.url !== '/preview-config.json') return serveEditor(request, response);
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      previewOrigin: origin(current), playtestArchivePreviewBase: origin(historical) + '/releases/',
    }));
  });
  await Promise.all(servers.map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
  browser = await launchBrowser({ headless: true, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  await page.goto(origin(editor));
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await page.evaluate(() => Object.assign(document.body.appendChild(document.createElement('input')), {
    id: 'archive-version-input', type: 'file',
  }));
  const input = page.locator('#archive-version-input');
  await input.setInputFiles(file);
  const open = () => input.evaluate(element => globalThis.godotPlayground.open_playtest_feedback_clip({ file: element.files[0] }));
  corrupt = true;
  const failure = await open();
  assert.equal(failure.ok, true, JSON.stringify(failure));
  assert.equal(failure.result.parked, null);
  assert.match(failure.result.verification.reason, /历史预览发行身份与归档不符/);
  corrupt = false;
  const match = await open();
  assert.equal(match.ok, true, JSON.stringify(match));
  assert.deepEqual(match.result.parked, {
    step: header.clip.feedbackTarget.step, frameId: header.clip.feedbackTarget.frameId,
  }, JSON.stringify(match.result.verification));
  assert(historicalRequests > 4);
  await writeFile(path.join(output, 'result.json'), JSON.stringify({ checkedCorruptManifest: true, historicalRequests,
    releaseId: header.releaseId, historicalCandidateId: header.candidateId, parked: match.result.parked }, null, 2));
} finally {
  await browser?.close();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  await rm(scratch, { recursive: true, force: true });
}
