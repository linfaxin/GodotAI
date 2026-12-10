import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { defaultTestDirectory, launchBrowser, withAcceptanceContext } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const { values } = parseArgs({ options: { site: { type: 'string' }, out: { type: 'string' } } });
const site = path.resolve(values.site ?? defaultTestDirectory());
const output = path.resolve(values.out ?? '.artifacts/playtest-live');
await mkdir(output, { recursive: true });

const marker = 'live-store-acceptance';
const origin = server => 'http://127.0.0.1:' + server.address().port;
const unwrap = reply => {
  assert.equal(reply?.ok, true, JSON.stringify(reply));
  return reply.result;
};
const rejected = (reply, code) => {
  assert.equal(reply?.ok, false, JSON.stringify(reply));
  assert.equal(reply.error.code, code);
  return code;
};

function replace(text, source, replacement) {
  assert(text.includes(source), 'Expected live fixture anchor: ' + source);
  return text.replace(source, replacement);
}

function instrumentProject(project, runtime) {
  const files = project.files;
  files['/src/Counter.ts'] = replace(replace(files['/src/Counter.ts'], '{ count: 0 }',
    `{ count: 0, 'field/name~': null, largeField: '界'.repeat(14_000) }`),
  '  readonly reader = this.store.reader;', '  readonly reader = this.store.reader;\n  readonly proofStore = this.store;');
  const send = (host, fields) => `${host}?.emitProjectEvent({type:'${marker}', ${fields}})`;
  const view = 'counter.proofStore.viewSnapshot({ ...counter.proofStore.value, count: 99 });';
  let entry = files['/src/start.ts'];
  if (runtime === 'native') {
    entry = replace(entry, 'entry?: PlaytestEntry',
      'entry?: PlaytestEntry & { host: { emitProjectEvent(value: PlaytestObject): boolean } }');
    entry = replace(entry, '  return unsubscribe;', `  const unsubscribeProof = counter.reader.subscribe(() => {
    ${send('entry?.host', `presented: counter.reader.getSnapshot().count,
      committed: label.text.endsWith(' · ' + counter.reader.getSnapshot().count)`)};
  });
  ${view}
  return () => { unsubscribeProof(); unsubscribe(); };`);
  } else {
    entry = replace(entry, 'function Screen({ counter, binding }: { counter: Counter; binding: PlaytestBinding }) {',
      'function Screen({ counter, binding, onCommit }: { counter: Counter; binding: PlaytestBinding; onCommit(count: number): void }) {');
    entry = replace(entry, '  usePlaytestPresentation(binding);',
      '  usePlaytestPresentation(binding);\n  React.useLayoutEffect(() => { onCommit(count); }, [count, onCommit]);');
    entry = replace(entry, '  root.render(React.createElement(Screen, { counter, binding }));',
      `  const onCommit = (count: number) => ${send('ctx.host', 'presented: count, committed: true')};
  root.render(React.createElement(Screen, { counter, binding, onCommit }));`);
    entry = replace(entry, '  counter.playtest.ready({ pause: false });',
      `  counter.playtest.ready({ pause: false });\n  ${view}\n  await binding.present();`);
  }
  files['/src/start.ts'] = entry;
  return project;
}

async function poll(read, condition, message, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let result;
  do {
    result = await read();
    if (condition(result)) return result;
    await delay(50);
  } while (Date.now() < deadline);
  throw Error(message + ' ' + JSON.stringify(result));
}

async function runCase(browser, editor, preview, runtime) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  const archiveWorkers = [];
  const checkpoints = {};
  page.setDefaultTimeout(35_000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('worker', worker => {
    const pathname = new URL(worker.url()).pathname;
    if (pathname.endsWith('/playtest-archive.worker.js')) archiveWorkers.push(pathname);
  });
  const call = (method, args) => page.evaluate(({ method, args }) => globalThis.godotPlayground[method](...(args === undefined ? [] : [args])), { method, args });
  const current = () => call('get_project_context');
  const presented = count => page.waitForFunction(({ marker, count }) => globalThis.__playgroundWorkbench.inspect().events
    .some(event => event.type === marker && event.presented === count && event.committed), { marker, count }, { timeout: 45_000 });
  try {
    await page.goto(origin(editor) + '/?project=react&presentationBackend=direct&previewOrigin=' + encodeURIComponent(origin(preview)),
      { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available', null, { timeout: 75_000 });
    let project;
    if (runtime === 'native') {
      project = JSON.parse(await readFile(path.join(site, 'playtest', 'native-template.json'), 'utf8'));
    } else {
      const previous = unwrap(await current()).projectId;
      await page.locator('#project-menu summary').click();
      await page.locator('#new-react-project').click();
      await page.waitForFunction(id => {
        const workbench = globalThis.__playgroundWorkbench.inspect();
        return workbench.projectId !== id && !!workbench.project.files['/src/App.tsx'];
      }, previous);
      project = await page.evaluate(() => globalThis.__playgroundWorkbench.inspect().project);
    }
    const previous = unwrap(await current()).projectId;
    await page.locator('#import').setInputFiles({ name: `playtest-live-${runtime}.json`, mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(instrumentProject(project, runtime))) });
    await page.waitForFunction(id => {
      const workbench = globalThis.__playgroundWorkbench.inspect();
      return workbench.projectId !== id && workbench.project.files['/src/Counter.ts']?.includes('proofStore');
    }, previous);
    const importedProject = unwrap(await current()).projectId;
    await presented(99);

    const runId = await poll(async () => {
      const { projectId, activeRunId } = unwrap(await current());
      if (projectId !== importedProject || !activeRunId) return null;
      const run = await call('get_run', { runId: activeRunId });
      return run.ok && run.result.state === 'running' ? activeRunId : null;
    }, Boolean, 'The imported fixture did not reach a published running preview.', 60_000);
    checkpoints.launch = { runId, projectId: importedProject };
    const read = (fields = {}) => call('read_live_store', { runId, path: '/count', ...fields });
    const initial = unwrap(await poll(() => read(), reply => reply?.ok && reply.result.capabilities.pause,
      'Controlled live preview did not become available.'));
    const run = unwrap(await call('get_run', { runId }));
    assert.equal(run.state, 'running');
    assert.equal(run.configuration.executionBackend, 'worker');
    assert.equal(run.configuration.presentationBackend, 'direct');
    const { owner } = initial;
    const getOperation = operationId => call('get_live_playtest_operation', { runId, owner, operationId });
    const control = fields => call('control_live_playtest', { runId, owner, ...fields });
    const operation = async input => {
      const first = unwrap(await control(input));
      return first.status === 'pending' ? unwrap(await poll(() => getOperation(input.operationId),
        reply => reply?.ok && reply.result.status !== 'pending', 'Live operation did not settle.')) : first;
    };

    assert.equal(initial.kind, 'snapshot');
    assert.equal(initial.value, 0, 'Live read must use the gameplay Store while the Reader presents 99');
    assert.equal(initial.found, true);
    assert.deepEqual(initial.capabilities, { interpreted: true, pause: true, physics: true, inputOnly: true });
    const escaped = unwrap(await read({ owner, path: '/field~1name~0' }));
    assert.equal(escaped.found, true);
    assert.equal(escaped.value, null);
    const missing = unwrap(await read({ owner, path: '/missing' }));
    assert.equal(missing.found, false);
    assert(!Object.hasOwn(missing, 'value'));
    const storeBudget = rejected(await read({ owner, path: '' }), 'too_large');
    rejected(await read({ owner, path: '/largeField' }), 'too_large');
    rejected(await read({ owner, path: '/invalid~2escape' }), 'invalid_input');
    rejected(await read({ owner: owner + 1 }), 'owner_changed');
    assert.equal((await call('get_playtest_archive')).ok, false);
    checkpoints.initial = { ...initial, missingPath: missing.path, storeBudget };

    const canvas = page.frameLocator('#preview iframe').locator('canvas');
    await canvas.focus();
    assert(await canvas.evaluate(element => document.activeElement === element));
    await page.keyboard.press('Space', { delay: 45 });
    await presented(1);
    const afterKeyboard = unwrap(await read({ owner }));
    assert.equal(afterKeyboard.value, 1);
    assert(afterKeyboard.storeRevision > initial.storeRevision);

    rejected(await call('probe_stable_live_store', { runId, storePath: '/count' }), 'not_ready');
    const paused = await operation({ kind: 'pause', operationId: 1 });
    assert.equal(paused.status, 'paused');
    assert.equal(paused.paused, true);
    const parked = unwrap(await read({ owner }));
    assert.equal(parked.step, paused.through);
    assert.equal(parked.simulationStep, paused.simulationStep);
    assert.equal(parked.paused, true);
    checkpoints.paused = paused;
    await canvas.focus();
    await page.keyboard.press('Space', { delay: 45 });
    const afterPausedKey = unwrap(await read({ owner }));
    assert.deepEqual(afterPausedKey, parked, 'Physical keystrokes must not advance the paused preview');

    const already = await operation({ kind: 'step', operationId: 2, steps: 3, until: { path: '/count', equals: 1 } });
    assert.equal(already.status, 'matched');
    assert.equal(already.from, already.through);
    const absent = await operation({ kind: 'step', operationId: 3, steps: 3, until: { path: '/missing', equals: 1 } });
    assert.equal(absent.status, 'path_missing');
    assert.equal(absent.through, already.through);
    assert.equal(absent.simulationStep, already.simulationStep);

    assert(Number.isSafeInteger(parked.inputTimeMs));
    const inputTimeMs = parked.inputTimeMs + 750;
    const inputOnly = { kind: 'step', operationId: 4, steps: 1, inputOnly: true, inputTimeMs,
      input: [{ action: 'increment', pressed: true }, { action: 'increment', pressed: false }],
      until: { path: '/count', equals: 2 } };
    const input = await operation(inputOnly);
    assert.equal(input.status, 'matched');
    assert.equal(input.through, absent.through + 1);
    assert.equal(input.simulationStep, parked.simulationStep);
    assert.equal(input.paused, true);
    assert.deepEqual(unwrap(await getOperation(input.operationId)), input);
    assert.deepEqual(unwrap(await control(inputOnly)), input, 'Retry must return the original settlement');
    rejected(await control({ ...inputOnly, until: { path: '/count', equals: 3 } }), 'operation_conflict');
    await presented(2);
    const changed = unwrap(await read({ owner }));
    assert.equal(changed.value, 2);
    assert.equal(changed.inputTimeMs, inputTimeMs);
    assert(changed.storeRevision > parked.storeRevision);

    const physical = await operation({ kind: 'step', operationId: 5, steps: 2, until: { path: '/count', equals: 9 } });
    assert.equal(physical.status, 'condition_not_met');
    assert.equal(physical.through, input.through + 2);
    assert.equal(physical.simulationStep, input.simulationStep + 2);
    assert.equal(physical.paused, true);
    const onePhysical = await operation({ kind: 'step', operationId: 6, steps: 5,
      input: [{ action: 'increment', pressed: true }, { action: 'increment', pressed: false }],
      until: { path: '/count', equals: 3 } });
    assert.equal(onePhysical.status, 'matched');
    assert.equal(onePhysical.through, physical.through + 1, 'The host must stop after the first matching physical tick');
    assert.equal(onePhysical.simulationStep, physical.simulationStep + 1);
    await presented(3);
    assert.equal(unwrap(await read({ owner })).inputTimeMs, inputTimeMs);
    checkpoints.operations = { already, absent, input, physical, onePhysical };

    const history = fields => call('read_live_store_history', { runId, owner, path: '/count', limit: 2, ...fields });
    const first = unwrap(await history());
    assert.equal(first.kind, 'history');
    assert.deepEqual(first.entries.map(entry => entry.value), [0, 1]);
    assert.equal(first.next.index, 2);
    const second = unwrap(await history({ cursor: first.next }));
    assert.deepEqual(second.entries.map(entry => entry.value), [2, 3]);
    assert(second.entries.every(entry => !entry.operationsAvailable));
    assert.equal(second.next.index, second.length);
    rejected(await history({ cursor: { ...second.next, pruneEpoch: second.next.pruneEpoch + 1 } }), 'invalid_cursor');
    checkpoints.history = [first, second];

    const cancelled = await page.evaluate(({ runId, owner }) => {
      const controller = new AbortController();
      controller.abort();
      return globalThis.godotPlayground.control_live_playtest({ runId, owner, kind: 'resume', operationId: 7 }, controller.signal);
    }, { runId, owner });
    rejected(cancelled, 'cancelled');
    rejected(await getOperation(7), 'not_found');
    const resumed = await operation({ kind: 'resume', operationId: 7 });
    assert.equal(resumed.status, 'resumed');
    assert.equal(resumed.paused, false);
    await canvas.focus();
    await page.keyboard.press('Space', { delay: 45 });
    await presented(4);
    checkpoints.final = unwrap(await read({ owner }));
    assert.equal(checkpoints.final.value, 4);
    assert.equal((await call('get_playtest_archive')).ok, false);
    assert.deepEqual(archiveWorkers, []);

    unwrap(await call('stop', { runId }));
    await page.waitForFunction(id => globalThis.godotPlayground.get_project_context().result.activeRunId !== id, runId);
    const retired = await read({ owner });
    assert.equal(retired.ok, false);
    assert(['not_found', 'run_ended'].includes(retired.error.code), JSON.stringify(retired));
    await page.locator('#run').click();
    const nextRun = await poll(async () => {
      const active = unwrap(await current()).activeRunId;
      if (!active || active === runId) return null;
      const running = await call('get_run', { runId: active });
      return running.ok && running.result.state === 'running' ? active : null;
    }, Boolean, 'Replacement live preview did not reach the running phase.', 60_000);
    const replacement = unwrap(await poll(() => call('read_live_store', { runId: nextRun, path: '/count' }),
      reply => reply?.ok, 'Replacement live Store binding did not become available.'));
    assert.equal(replacement.value, 0);
    rejected(await call('get_live_playtest_operation', { runId: nextRun, owner: replacement.owner, operationId: 4 }), 'not_found');
    checkpoints.replacement = { ...replacement, runId: nextRun };
    unwrap(await call('stop', { runId: nextRun }));
    assert.deepEqual(errors, []);
    return { runtime, runId, runConfigurationHash: run.runConfigurationHash, checkpoints, retired: retired.error.code, archiveWorkers, errors };
  } catch (error) {
    const diagnostic = await page.evaluate(() => {
      const view = globalThis.__playgroundWorkbench?.inspect();
      return { diagnostics: view?.diagnostics, events: view?.events.filter(event => event.type === 'live-store-acceptance'),
        status: document.querySelector('#status')?.textContent, logs: document.querySelector('#logs')?.textContent?.slice(-2500) };
    }).catch(() => null);
    await writeFile(path.join(output, `${runtime}-failed.json`), JSON.stringify({ runtime, checkpoints, errors, diagnostic }, null, 2) + '\n');
    throw Error(runtime + ' live preview: ' + error.message, { cause: error });
  } finally {
    await context.close();
  }
}

const editor = createStaticServer(site);
const preview = createStaticServer(site);
const servers = [editor, preview];
let browser;
const cases = {};
try {
  await Promise.all(servers.map(server => new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))));
  browser = await launchBrowser({ browser: 'chromium', args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader', '--disable-dev-shm-usage'] });
  for (const runtime of ['native', 'react']) cases[runtime] = await runCase(browser, editor, preview, runtime);
  const report = await withAcceptanceContext({ test: 'playtest-live', status: 'passed', cases }, { directory: site, browser });
  for (const proof of Object.values(cases)) {
    const actual = report.sessions.find(session => session.runId === proof.runId);
    assert.equal(actual?.runConfigurationHash, proof.runConfigurationHash);
    assert.equal(actual.runConfiguration.playtestPurpose, undefined, 'Live controls must execute in an ordinary preview');
  }
  await writeFile(path.join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify({ status: report.status, releaseId: report.releaseId, runtimes: Object.keys(cases) }) + '\n');
} catch (error) {
  await writeFile(path.join(output, 'result.json'), JSON.stringify({ test: 'playtest-live', status: 'failed', cases,
    error: { message: error.message, stack: error.stack, cause: error.cause?.stack } }, null, 2) + '\n');
  throw error;
} finally {
  await browser?.close();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
}
