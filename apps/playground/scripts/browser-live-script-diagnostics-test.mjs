import assert from 'node:assert/strict';
import path from 'node:path';
import {sameWorkerRun} from '@godot-js/engine/browser/dedicated/worker-protocol';
import {defaultTestDirectory, launchBrowser, withAcceptanceContext} from './browser-harness.mjs';
import {createStaticServer} from './serve.mjs';
import {runReportedBrowserTest, listenBrowserTestServer as listen, closeBrowserTestServer as close} from './browser-contract-report.mjs';
import {consoleElement, invokeConsole, openConsoleOperation, summerResult, consoleResult} from './api-console-browser-helpers.mjs';
import {verifyCleanExit} from './verify-worker-exit.mjs';
import {createLiveScriptDiagnosticsDemo, LIVE_SCRIPT_DIAGNOSTICS_ERROR, LIVE_SCRIPT_DIAGNOSTICS_SOURCE} from '../src/live-script-diagnostics-demo.ts';
import {exportProject} from '../src/project-model.ts';

const legacy = process.env.PLAYGROUND_LIVE_DIAGNOSTICS_CASE === 'legacy';
const origin = server => 'http://127.0.0.1:' + server.address().port;
const reportFile = path.resolve(process.env.PLAYGROUND_LIVE_DIAGNOSTICS_REPORT ?? 'work/live-script-diagnostics/report.json');

await runReportedBrowserTest({scope: 'live-script-diagnostics', reportFile, run: async test => {
  const directory = defaultTestDirectory();
  assert(process.env.PLAYGROUND_ACCEPTANCE_CONTEXT, 'Prepare the candidate using seal-site-acceptance --begin');
  const {site, release, candidateId} = await test.preflight(directory);
  assert.equal(site.schemaVersion, 3);
  assert.equal(site.runtime?.executionBackend, 'worker');
  assert.equal(site.engineTarget, 'template_debug');
  assert(['engine-2d-v1', 'full-engine-v1'].includes(release.runtimeProfile));
  assert.equal(release.runtimeAbi?.observation, 1);
  assert.equal(release.runtimeAbi?.scriptDiagnostics, legacy ? undefined : 1);
  const prefix = site.publicAssets ? '/releases/' + candidateId + '/' : '/';
  const editor = createStaticServer(directory, {urlPrefix: prefix}), preview = createStaticServer(directory, {urlPrefix: prefix});
  test.defer(() => close(editor));
  test.defer(() => close(preview));
  await Promise.all([listen(editor), listen(preview)]);
  const browser = await launchBrowser({browser: 'chromium', headless: true, args: [
    '--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-dev-shm-usage',
  ]});
  test.defer(() => browser.close());
  const page = await browser.newPage({viewport: {width: 1440, height: 1000}});
  page.setDefaultTimeout(90_000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(String(error)));
  const call = (key, input) => page.evaluate(({key, input}) => window.godotPlayground[key](input), {key, input});
  async function ready() {
    await page.waitForFunction(() => window.godotPlayground?.get_project_context().result?.capabilities.play === 'available');
  }
  async function play() {
    const context = consoleResult(await call('get_project_context'));
    return waitRun(consoleResult(await call('play', {projectId: context.projectId, expectedEditorRevision: context.editorRevision})).attemptId);
  }
  async function waitRun(attemptId) {
    const result = consoleResult(await call('wait_for_event', {attemptId, until: 'running', timeoutMs: 60_000}));
    assert.equal(result.outcome, 'reached', JSON.stringify(result));
    return result.run;
  }
  async function stop(run) {
    consoleResult(await call('stop', {runId: run.runId}));
    const result = consoleResult(await call('wait_for_event', {runId: run.runId, until: 'exited', timeoutMs: 25_000}));
    assert.equal(result.outcome, 'reached');
    verifyCleanExit(run, result.run.exit);
    return result.run.exit;
  }
  async function progress(run) {
    const tree = consoleResult(await call('get_runtime_tree', {runId: run.runId}));
    const node = tree.nodes.find(candidate => candidate.name === 'LiveDiagnostics');
    assert(node, JSON.stringify(tree));
    const query = {runId: run.runId, path: node.path, properties: ['position']};
    const first = consoleResult(await call('inspect_runtime_node', query));
    const handle = await page.waitForFunction(async ({query, first}) => {
      const sample = await window.godotPlayground.inspect_runtime_node(query);
      return sample.ok && sample.result.properties[0]?.value?.x !== first.properties[0]?.value?.x && sample.result;
    }, {query, first}, {timeout: 10_000, polling: 150});
    const second = await handle.jsonValue();
    assert(sameWorkerRun(first.run, run) && sameWorkerRun(second.run, run));
    assert.equal(first.releaseId, release.id);
    assert.equal(second.releaseId, first.releaseId);
    assert.equal(first.node.instanceId, node.instanceId);
    assert.equal(second.node.instanceId, node.instanceId);
    assert(second.sampleSeq > first.sampleSeq);
    return {first, second};
  }
  async function waitConsoleLog(runId) {
    try {
      await page.waitForFunction(({runId, marker}) =>
        window.godotPlayground.read_run_events({runId, kinds: ['log']}).result?.items.some(({event}) => event.text?.includes(marker)),
      {runId, marker: LIVE_SCRIPT_DIAGNOSTICS_ERROR}, {timeout: 12_000, polling: 100});
    } catch (error) {
      const events = await call('read_run_events', {runId, kinds: ['log'], limit: 30});
      throw Error('Missing callback log for ' + runId + ' ' + JSON.stringify(events), {cause: error});
    }
  }

  await page.goto(origin(editor) + prefix + '?project=native&presentationBackend=direct&previewOrigin=' + encodeURIComponent(origin(preview) + prefix));
  test.stage = 'run';
  await ready();
  const current = consoleResult(await call('get_project_context'));
  let run;
  if (legacy) {
    const document = exportProject(createLiveScriptDiagnosticsDemo(release.runtimeProfile));
    await page.locator('#import').setInputFiles({name: 'legacy-script-diagnostics.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(document))});
    const attempt = await page.waitForFunction(previous => {
      const {latestBuildAttemptId} = window.godotPlayground.get_project_context().result;
      return latestBuildAttemptId && latestBuildAttemptId !== previous && latestBuildAttemptId;
    }, current.latestBuildAttemptId);
    run = await waitRun(await attempt.jsonValue());
  } else {
    await openConsoleOperation(page, 'engine.get_debugger_errors');
    const open = consoleElement(page, 'open-example');
    assert.equal(await open.textContent(), '打开实时诊断示例');
    await open.click();
    await page.waitForFunction(previous => window.godotPlayground.get_project_context().result.projectId !== previous, current.projectId);
    await ready();
    run = await play();
  }
  await waitConsoleLog(run.runId);

  const exactQuery = {runId: run.runId, includeStack: true, maxErrors: 1};
  let observed;
  if (legacy) {
    assert.equal((await call('get_runtime_script_diagnostics', exactQuery)).error.code, 'unsupported');
    const reply = await call('summer_call', {op: 'engine.get_debugger_errors'});
    assert.equal(summerResult(reply).status, 'pending');
  } else {
    await page.waitForFunction(query => window.godotPlayground.get_runtime_script_diagnostics(query).result?.entries.length === 1, exactQuery);
    const exact = consoleResult(await call('get_runtime_script_diagnostics', exactQuery));
    assert.equal(exact.capture, 'open');
    assert(sameWorkerRun(exact.run, run));
    assert.equal(exact.releaseId, release.id);
    observed = summerResult((await invokeConsole(page, 'engine.get_debugger_errors', {include_stack: true, max_errors: 1})).reply);
    assert.equal(observed.status, 'observed');
    assert.equal(observed.runId, run.runId);
    assert.equal(observed.entries.length, 1, 'Console logging must remain independent of native script errors');
    const {source, diagnostic} = observed.entries[0];
    assert.equal(source, 'godotjs-script');
    assert.match(diagnostic.message, /Example gameplay callback failed/);
    assert.equal(diagnostic.filename, 'res:/' + LIVE_SCRIPT_DIAGNOSTICS_SOURCE);
    assert(diagnostic.line > 0);
    assert.match(diagnostic.stack, /LiveDiagnostics\.ts/);
    const withoutStack = summerResult(await call('summer_call', {op: 'engine.get_debugger_errors'}));
    assert.equal(withoutStack.entries[0].diagnostic.stack, undefined);
    assert.equal(consoleResult(await call('get_run', {runId: run.runId})).state, 'running');
  }

  const samples = await progress(run);
  let exit;
  let repaired;
  if (!legacy) {
    const readScript = async () => summerResult(await call('summer_call',
      {op: 'engine.read_file', input: {path: 'res:/' + LIVE_SCRIPT_DIAGNOSTICS_SOURCE}}));
    const writeScript = async (read, content) => summerResult(await call('summer_call', {op: 'engine.write_file', input: {
      path: read.path, content, expected_sha256: read.sha256, projectId: read.projectId,
      expectedEditorRevision: read.editorRevision,
    }}));
    const read = await readScript();
    const content = read.content.replace('const breakCallback = true;', 'const breakCallback = false;');
    assert.notEqual(content, read.content);
    await writeScript(read, content + '\nconst invalidRevision: number = "build must fail";\n');
    assert.equal(summerResult(await call('summer_call', {op: 'engine.get_debugger_errors'})).status, 'no_session');
    const context = consoleResult(await call('get_project_context'));
    const failedAttemptId = consoleResult(await call('play', {projectId: context.projectId,
      expectedEditorRevision: context.editorRevision})).attemptId;
    await page.waitForFunction(attemptId => window.godotPlayground.get_build({attemptId}).result?.status === 'failed', failedAttemptId);
    const failed = summerResult(await call('summer_call', {op: 'engine.get_debugger_errors'}));
    assert.equal(failed.status, 'no_session');
    assert.equal(failed.build.attemptId, failedAttemptId);
    const oldLive = consoleResult(await call('get_runtime_script_diagnostics', exactQuery));
    assert.equal(oldLive.capture, 'open');
    assert.equal(oldLive.entries.length, 1);
    assert(sameWorkerRun(oldLive.run, run));
    await writeScript(await readScript(), content);
    exit = await stop(run);
    assert.equal(consoleResult(await call('get_runtime_script_diagnostics', exactQuery)).capture, 'sealed');
    const newRun = await play();
    assert.notEqual(newRun.runId, run.runId);
    await progress(newRun);
    await waitConsoleLog(newRun.runId);
    const after = consoleResult(await call('get_runtime_script_diagnostics', {runId: newRun.runId}));
    assert.equal(after.capture, 'open');
    assert.deepEqual(after.entries, []);
    assert.equal(consoleResult(await call('get_runtime_script_diagnostics', exactQuery)).entries.length, 1);
    const stopped = await stop(newRun);
    const empty = summerResult(await call('summer_call', {op: 'engine.get_debugger_errors'}));
    assert.equal(empty.status, 'no_reported_error');
    repaired = {failed, run: newRun, stopped, empty};
  } else {
    exit = await stop(run);
    const result = summerResult(await call('summer_call', {op: 'engine.get_debugger_errors'}));
    assert.equal(result.status, 'no_reported_error');
    assert.equal(result.capture, undefined);
  }
  assert.deepEqual(pageErrors, []);
  return withAcceptanceContext({status: 'passed', engineExecuted: true, legacy, run, samples, exit, observed, repaired}, {directory, browser});
}});
