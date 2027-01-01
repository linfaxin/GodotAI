import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStaticServer } from '../apps/playground/scripts/serve.mjs';
import { candidateFeedback, candidatePlan, candidateTarget } from '../apps/playground/src/playtest-candidate.ts';
import { comparePlaytestRender } from '../apps/playground/src/workbench/playtest-render-comparison.ts';
import { PlaytestArchive, PlaytestHeadChangedError, playtestDigest, playtestObservationJSON, playtestRuntimeAssets } from '../packages/engine/dist/playtest/archive.js';
import { MAX_PLAYTEST_STEPS, playtestDifferences, playtestJSON, validPlaytestCheckpoint, validPlaytestStorage } from '../packages/engine/dist/playtest/game.js';
import { choosePlaytestCheckpoint, createPlaytestRecoveryEvidence, playtestParkedFrame, retainedPlaytestSource } from '../packages/engine/dist/playtest/recovery.js';
import { checkPlaytestAdvances, playtestMissingField, precheckPlaytestSteps, requiresCommitComparison } from '../packages/engine/dist/playtest/session.js';
import { snapshotFiles } from '../packages/project-tools/dist/build-plan.js';
import { compileProject, compileResultMetadata } from '../packages/project-tools/dist/compiler.js';
import { prepareNodeProject } from '../packages/project-tools/dist/node/compiler.js';
import { verificationBrowser } from './studio/browser.mjs';
import { resolveBrowserExecutable } from './test/browser-launch.mjs';
import { candidateArgumentError, playtestArgumentError, playtestClickTarget, readCandidateChecks, readPlaytestActions, readPlaytestInputJSON, validatePreparedInput,
  validPlaytestLocator } from './playtest-action-script.mjs';
import { stepSceneQuery, verifiedScene } from './playtest-render.mjs';
import {
  assertNoPlaytestSwap, assertPlaytestDryRunSnapshot, dryRunOutput, hasPlaytestSwap, markPlaytestDryRun, playtestSwapPath, readPlaytestDryRun,
  requireFreshPlaytestDryRun, resolvePlaytestWriteTarget, withPlaytestTargetLock,
} from './playtest-dry-run.mjs';
import { materializePlaytest, publishPlaytestArchive, publishPlaytestCopy, publishPlaytestRecording, requireNewPlaytestOutput,
  withPlaytestArchiveCopy, writePlaytestArchive } from './playtest-record-output.mjs';

import { buildPlaytestBrowserEntry, requirePlaytestDependency } from './playtest-browser-build.mjs';
const origin = server => 'http://127.0.0.1:' + server.address().port;
const json = (response, value) => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
const listen = server => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const close = server => new Promise(resolve => server.close(resolve));

function interruptible(task, signal) {
  if (!signal) return task;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    task.then(resolve, reject).then(() => signal.removeEventListener('abort', abort));
  });
}

async function launchBrowser(signal) {
  // Agent Kit must set its persistent cache before Playwright loads its registry.
  const managed = import.meta.agentKit && await verificationBrowser(signal);
  const { chromium } = requirePlaytestDependency('playwright');
  const executablePath = managed || resolveBrowserExecutable(chromium, 'chromium').executablePath;
  return chromium.launch({ executablePath, headless: true, chromiumSandbox: true,
    ...(signal && { handleSIGINT: false, handleSIGTERM: false }),
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
}

async function withPreview(site, input, execute, browser, signal) {
  const script = await buildPlaytestBrowserEntry('cli');
  const viewer = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    try {
      if (url.pathname === '/') {
        response.writeHead(200, { 'Content-Type': 'text/html' }).end(
          '<!doctype html><title>GodotAI playtest</title><div id="viewport" style="width:960px;height:540px"></div><script type="module" src="/app.js"></script>');
      } else if (url.pathname === '/app.js') {
        response.writeHead(200, { 'Content-Type': 'application/javascript' }).end(script);
      } else if (url.pathname === '/build') {
        json(response, input.initialStorage === undefined ? input.header : { ...input.header, initial: { storage: input.initialStorage } });
      } else if (url.pathname === '/frames' && input.readFrames) {
        const first = Number(url.searchParams.get('first')), last = Number(url.searchParams.get('last'));
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first || last > first + 31)
          throw Error('Invalid playtest source range');
        json(response, input.readFrames(first, last));
      } else {
        const pack = /^\/packs\/([a-f0-9]{64})\.pck$/.exec(url.pathname);
        if (!pack || !input.header.packs.includes(pack[1])) response.writeHead(404).end();
        else {
          const bytes = await input.loadPack(pack[1]);
          response.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(bytes);
        }
      }
    } catch (error) { response.writeHead(422).end(String(error)); }
  });
  const preview = createStaticServer(site);
  let ownedBrowser;
  let context;
  let page;
  let failed = false;
  try {
    await Promise.all([listen(viewer), listen(preview)]);
    signal?.throwIfAborted();
    if (!browser) ownedBrowser = await launchBrowser(signal);
    signal?.throwIfAborted();
    const chromium = browser ?? ownedBrowser;
    context = await chromium.newContext({ viewport: { width: 1000, height: 600 },
      ...(input.archived ? { serviceWorkers: 'block' } : {}) });
    const externalOrigins = new Set();
    if (input.archived) {
      const roots = [origin(viewer) + '/', origin(preview) + '/', 'blob:'];
      await context.route('**/*', route => {
        const url = route.request().url();
        if (roots.some(root => url.startsWith(root))) return route.continue();
        externalOrigins.add(new URL(url).origin);
        return route.abort();
      });
    }
    page = await context.newPage();
    // Playwright resolves key names on keyup too. Probe once per key on about:blank, before loading the game.
    if (input.keyboardActions) {
      const checked = new Set();
      for (const [index, { key }] of input.keyboardActions.entries()) {
        if (checked.has(key)) continue;
        try { await interruptible(page.keyboard.up(key), signal); }
        catch (error) {
          if (!error.message?.includes('Unknown key:')) throw error;
          throw playtestArgumentError('Unknown keyboard key ' + JSON.stringify(key), '/actions/' + index + '/key');
        }
        checked.add(key);
      }
    }
    await interruptible(page.goto(origin(viewer)), signal);
    await interruptible(page.waitForFunction(() => !!globalThis.godotPlaytestCLI, undefined, { timeout: 10_000 }), signal);
    const run = await interruptible(page.evaluate(({ root, archived, capture, inputHandoff }) =>
      globalThis.godotPlaytestCLI.open(root, archived, capture, inputHandoff),
      { root: origin(preview) + '/', archived: !!input.archived, capture: input.capture === true, inputHandoff: input.inputHandoff }), signal);
    const result = await execute(page, run);
    return input.archived ? { ...result, externalOrigins: [...externalOrigins] } : result;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      if (page) await interruptible(page.evaluate(() => globalThis.godotPlaytestCLI?.close()), AbortSignal.timeout(5_000)).catch(() => {});
      await context?.close();
    } catch (error) {
      if (!failed) throw error;
    } finally {
      const cleanup = await Promise.allSettled([ownedBrowser?.close(), close(viewer), close(preview)]);
      if (!failed) {
        const rejected = cleanup.find(result => result.status === 'rejected');
        if (rejected) throw rejected.reason;
      }
    }
  }
}

export async function readBuild(project, site, entry, captureSource = false, artifactSet = false) {
  const request = await prepareNodeProject({ project, release: path.join(site, 'engine-release.json'),
    ...(entry ? { launch: { kind: 'script', module: entry, export: 'start' } } : {}) },
  { skipPlaytestOutputs: true });
  let source;
  try {
    if (request.plan.compatibility) throw Error('Use a Godot directory or a schema 4 project with an explicit playtest startup');
    if (captureSource) source = JSON.stringify({
      schemaVersion: 4, runtime: 'engine', engineProfile: request.plan.inputs.engineProfile,
      launch: request.plan.launch, files: snapshotFiles(request.plan.snapshot),
      ...(request.preparation.resourceImports ? { resourceImports: request.preparation.resourceImports } : {}),
      ...(request.preparation.storedImportReceipts ? { importReceipts: request.preparation.storedImportReceipts } : {}),
      ...(request.preparation.importCacheObservations ? { importCacheObservations: request.preparation.importCacheObservations } : {}),
    });
  } catch (error) { request.releaseSnapshot(); throw error; }
  const result = await compileProject({ ...request, artifactSet });
  const compiled = compileResultMetadata(result);
  if (result.variant === 'pack-set') {
    const { manifest, packs } = result.artifactSet;
    return { source, header: { compiled, artifactSet: manifest, packs: [...packs.keys()] }, loadPack: hash => packs.get(hash) };
  }
  const pack = result.pack;
  return { source, header: { compiled, packs: [compiled.packSha256] }, loadPack: () => pack };
}

async function writeRuntime(archive, site, target, shared) {
  const add = async (name, sha256) => archive.addAsset({ path: name, sha256, bytes: await readFile(path.join(site, name)) }, shared);
  const release = JSON.parse(await readFile(path.join(site, 'engine-release.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(path.join(site, 'manifest.json'), 'utf8'));
  await add('engine-release.json', target.descriptorSha256);
  await add('manifest.json', target.candidateId);
  for (const asset of playtestRuntimeAssets(release, manifest)) await add(asset.path, asset.sha256);
}

function recordingHeader(build, { target, contract, initial, identity, releaseContext, storeHistoryDurationMs }) {
  const { compiled } = build.header;
  return { ...build.header, buildKey: compiled.buildKey, artifactId: compiled.artifactId,
    releaseId: target.releaseId, descriptorHash: target.descriptorSha256, candidateId: target.candidateId,
    sourceRevision: 0, recordingRun: identity, contract, initial, compiled: { ...compiled, releaseContext },
    ...(storeHistoryDurationMs !== undefined && { storeHistoryDurationMs }) };
}

async function storeRecordingBuild(archive, build, site, { target }, shared = false) {
  archive.setProject(build.source);
  await writeRuntime(archive, site, target, shared);
  for (const sha256 of build.header.packs)
    await archive.addAsset({ path: 'packs/' + sha256 + '.pck', sha256, bytes: build.loadPack(sha256) });
}

function recordingStart(script, store) {
  if (script.kind !== 'manual') return { index: 0 };
  const { index, missing } = precheckPlaytestSteps(script.steps, store);
  if (!missing && index < script.steps.length) return { index };
  return { index, empty: { empty: true, ok: !missing, reason: missing ? 'state-condition-not-met' : 'complete',
    ...(missing && { diagnostics: playtestMissingField(index, script.steps[index].until.path) }) } };
}

const settledRecording = reason => reason === 'complete' || reason === 'state-condition-not-met';

export function confirmedRecording(capture, through) {
  return Number.isSafeInteger(through) && through > 0 && capture?.reason === 'complete' && capture.observedThrough === through
    && capture.acceptedThrough === through && capture.committedThrough === through;
}

export async function runRecordingScript(page, script, tickRate, signal, archive, firstScene, start = 0) {
  const wait = task => interruptible(task, signal);
  const advance = step => wait(page.evaluate(step => globalThis.godotPlaytestCLI.stepRecording(step), step));
  const committed = () => wait(page.evaluate(() => globalThis.godotPlaytestCLI.commitRecording()));
  if (script.kind === 'manual') {
    for (let index = start; index < script.steps.length; index++) {
      const step = script.steps[index];
      signal.throwIfAborted();
      if (step.click !== undefined) {
        const before = await committed();
        const source = archive.frameTarget('original', before);
        const position = playtestClickTarget(source.frame, step.click);
        const expected = step.expectHit ?? step.click;
        let through = before, frameId = source.frameId, actual;
        if (position) {
          const pointer = { device: 'mouse', id: 0, ...position };
          const outcome = await advance({ steps: 1, pointers: [
            { ...pointer, phase: 'down' }, { ...pointer, phase: 'up' },
          ] });
          if (!outcome) return { reason: 'capture-ended' };
          through = await committed();
          const target = archive.frameTarget('original', through);
          frameId = target.frameId;
          const { native } = target.frame;
          const hit = native.uiHit;
          // Only an explicit null reports no receiver. IDs use the same syntax as expectHit.
          if (Object.hasOwn(native, 'uiHit') && (hit === null || validPlaytestLocator(hit))) actual = hit;
        }
        const passed = !!position && actual === expected;
        archive.addObservation('original', through, 'test-ui-click', { locator: step.click, beforeFrameId: source.frameId,
          position: position ?? null, hitSource: 'project', expected, ...(actual !== undefined && { actual }), passed }, frameId);
        if (!passed) {
          const message = !position ? 'No valid target for ' + step.click + '. No click was sent.'
            : actual === undefined ? 'Project did not report a valid native.uiHit for ' + step.click
            : actual === null ? 'Project reported no receiver for ' + step.click
            : 'Project reported ' + actual + ' for ' + step.click + ', expected ' + expected;
          if (through > 0) archive.addFeedback('original', through, message, frameId);
          return { reason: position ? 'ui-hit-mismatch' : 'ui-target-unavailable' };
        }
        continue;
      }
      const outcome = firstScene && index === script.steps.length - 1
        ? await wait(page.evaluate(({ step, firstScene }) => globalThis.godotPlaytestCLI.stepRecording(step, firstScene), { step, firstScene }))
        : await advance(step);
      if (!outcome) return { reason: 'capture-ended' };
      if (outcome === 'missing' || outcome === 'exhausted') return { reason: 'state-condition-not-met',
        ...(outcome === 'missing' && { diagnostics: playtestMissingField(index, step.until.path) }) };
      if (outcome !== 'complete') throw Error('Unconfirmed manual playtest step');
    }
  } else {
    await wait(page.frameLocator('#viewport iframe').locator('canvas').focus());
    const through = () => wait(page.evaluate(() => globalThis.godotPlaytestCLI.recordingThrough()));
    const reached = async (start, steps) => {
      const result = await wait(page.waitForFunction(step => globalThis.godotPlaytestCLI.recordingProgress(step),
        start + steps, { timeout: 7_000 + Math.ceil(steps * 1000 / tickRate) }));
      try { return await result.jsonValue() === 'reached'; }
      finally { await result.dispose(); }
    };
    for (const { key, holdSteps, waitSteps } of script.actions) {
      signal.throwIfAborted();
      await wait(page.keyboard.down(key));
      let held;
      try { held = await reached(await through(), holdSteps); }
      finally {
        if (signal.aborted) void page.keyboard.up(key).catch(() => {});
        else await page.keyboard.up(key);
      }
      if (!held || !await reached(await through(), waitSteps)) return { reason: 'capture-ended' };
    }
  }
  return { reason: 'complete' };
}

async function recordWithGodot(build, site, { godot, script, initialStorage, output, feedbackNote, signal, sharedEngine }) {
  if (script.kind !== 'manual' || script.steps.some(item => item.click !== undefined))
    throw Error('Native recording requires a controlled steps script');
  const [descriptor, manifest] = await Promise.all([
    readFile(path.join(site, 'engine-release.json')), readFile(path.join(site, 'manifest.json')),
  ]);
  const release = JSON.parse(descriptor), siteManifest = JSON.parse(manifest);
  const target = { releaseId: release.id, descriptorSha256: await playtestDigest(descriptor), candidateId: await playtestDigest(manifest) };
  if (release.id !== build.header.compiled.engineReleaseId || release.id !== siteManifest.engineReleaseId)
    throw Error('Native recording build does not match the release assets');
  const releaseContext = { engineProfile: release.runtimeProfile, engineReleaseId: release.id, descriptorHash: target.descriptorSha256,
    candidateId: target.candidateId, demoDescriptorHash: siteManifest.payloads['demo-release.json'].sha256,
    ...(siteManifest.publicAssets === true && { publicAssets: true }) };
  const { recordNativePlaytest } = await import('./playtest-native-run.mjs');
  return recordNativePlaytest(build.loadPack(), { godot, advances: script.steps, initialStorage, signal }, async (run, capture) => {
    const identity = { runId: 'native-' + randomUUID(), workerId: 'native-godot', runConfigurationHash: run.execution.binarySha256 };
    const header = recordingHeader(build, { ...run, target, releaseContext, identity });
    let report;
    await publishPlaytestArchive(output, async database => {
      const archive = PlaytestArchive.create(database, header);
      await storeRecordingBuild(archive, build, site, { target }, sharedEngine);
      await archive.validateExecution({ assetsAlreadyVerified: true });
      const committedThrough = await capture(frames => archive.append('original', frames));
      const { reason } = run;
      const ok = reason === 'complete';
      const { frameId } = archive.frameTarget('original', committedThrough);
      archive.finish('original', reason);
      if (feedbackNote) archive.addObservation('original', committedThrough, 'feedback', feedbackNote);
      report = { ok, out: output, schemaVersion: archive.schemaVersion, standalone: !sharedEngine, execution: run.execution,
        buildKey: header.buildKey, artifactId: header.artifactId, releaseId: header.releaseId, run: identity, committedThrough, frameId,
        acceptedThrough: committedThrough, reason, ...(run.diagnostics && { diagnostics: run.diagnostics }), firstMissing: ok ? null : committedThrough + 1 };
      if (!ok) archive.addObservation('original', committedThrough, 'recording-result', report);
      report.sourceTimelineSha256 = await archive.timelineDigest('original', committedThrough, () => signal.throwIfAborted());
    }, signal);
    return report;
  });
}

async function readInitialStorage(storage) {
  if (storage === undefined) return;
  const initial = await readPlaytestInputJSON(storage);
  if (!validPlaytestStorage(initial)) throw playtestArgumentError('Invalid initial playtest storage', '/storage');
  return initial;
}

export async function createPlaytest(project, { site, entry, storage, out, sharedEngine = false }) {
  const output = path.resolve(out);
  await requireNewPlaytestOutput(output);
  const initialStorage = await readInitialStorage(storage);
  const build = await readBuild(project, site, entry, true);
  // Opening for capture validates the controlled baseline without starting a recording.
  const run = await withPreview(site, { ...build, capture: true, initialStorage }, async (_page, opened) => opened);
  const header = recordingHeader(build, run);
  let report;
  await publishPlaytestArchive(output, async database => {
    const archive = PlaytestArchive.create(database, header);
    await storeRecordingBuild(archive, build, site, run, sharedEngine);
    archive.finish('original', 'complete');
    await archive.validatePortable({ assetsAlreadyVerified: true });
    const { timeline, step, frameId } = archive.frameTarget('original', 0);
    report = { ok: true, out: output, schemaVersion: archive.schemaVersion, standalone: !sharedEngine, timeline, step, frameId,
      buildKey: header.buildKey, artifactId: header.artifactId, releaseId: header.releaseId,
      sourceTimelineSha256: await archive.timelineDigest(timeline, step) };
  });
  return report;
}

// One test command, one fixed site. Only the last build is retained. Every
// recording and archived replay still goes through a fresh withPreview context.
export function withProjectTest(site, verify, run) {
  return withPlaytestSignal('test', undefined, async signal => {
    let browser, last;
    async function prepare(project, entry) {
      if (!last || last.project !== project || last.entry !== entry) {
        last = undefined;
        const build = await readBuild(project, site, entry, true);
        last = { project, entry, build };
      }
      signal.throwIfAborted();
      browser ??= await launchBrowser(signal);
      return { build: last.build, browser };
    }
    try {
      return await run({ signal,
        record: (project, options) => recordGame(project, options, signal, prepare),
        execute: (_operation, file) => verify(file, { browser, signal }) });
    } finally { await browser?.close(); }
  });
}

export function recordPlaytest(project, options) {
  return withPlaytestSignal('recording', undefined, signal => recordGame(project, options, signal));
}

async function recordGame(project, { site, entry, input, script: preparedInput, out, feedback, storage, godot, artifactSet = false, sharedEngine = false }, signal, prepare) {
  const output = path.resolve(out);
  const feedbackNote = feedback ? { text: feedback } : undefined;
  if (feedbackNote) playtestObservationJSON(feedbackNote);
  let outputSession;
  try {
    const script = preparedInput === undefined ? await readPlaytestActions(input) : validatePreparedInput(preparedInput, { ui: true });
    await requireNewPlaytestOutput(output);
    const initialStorage = await readInitialStorage(storage);
    signal.throwIfAborted();
    const { build, browser } = prepare ? await prepare(project, entry)
      : { build: await readBuild(project, site, entry, true, !godot && artifactSet) };
    signal.throwIfAborted();
    if (godot) return await recordWithGodot(build, site, { godot, script, initialStorage, output, feedbackNote, signal, sharedEngine });
    let capture, diagnostics;
    let failure;
    let termination = 'complete';
    try {
      const empty = await withPreview(site, { ...build, capture: true, initialStorage, keyboardActions: script.actions }, async (page, run) => {
        if (script.kind === 'manual') checkPlaytestAdvances(script.steps, run.contract);
        const start = recordingStart(script, run.initial.store);
        if (start.empty) return start.empty;
        outputSession = await publishPlaytestRecording(output, recordingHeader(build, run),
          archive => storeRecordingBuild(archive, build, site, run, sharedEngine), signal);
        try {
          signal.throwIfAborted();
          await interruptible(page.exposeBinding('commitPlaytestFrames', ({ frame }, frames) => {
            if (frame !== page.mainFrame()) throw Error('Only the playtest host can commit frames');
            return outputSession.archive.append('original', frames);
          }), signal);
          await interruptible(page.evaluate(manual => globalThis.godotPlaytestCLI.beginRecording(manual), script.kind === 'manual'), signal);
          ({ reason: termination, diagnostics } = await runRecordingScript(page, script, run.contract.tickRate, signal,
            outputSession.archive, undefined, start.index));
        } catch (error) {
          failure = error;
          termination = signal.aborted ? 'signal-interrupted' : 'recording-failed';
        }
        if (signal.aborted) {
          failure ??= signal.reason;
          termination = 'signal-interrupted';
        }
        try {
          capture = await interruptible(page.evaluate(({ reason, error }) => globalThis.godotPlaytestCLI.endRecording(reason, error),
            { reason: settledRecording(termination) ? 'complete' : termination, error: failure && String(failure) }), AbortSignal.timeout(5_000));
        } catch (error) {
          failure ??= error;
          if (settledRecording(termination)) termination = 'recording-unconfirmed';
        }
      }, browser, signal);
      if (empty) return { ...empty, ok: false, reason: empty.ok ? 'no-new-frames' : empty.reason };
    } catch (error) {
      if (!outputSession) {
        if (error.recoverableOutput === output)
          return { ok: false, out: output, reason: 'start-failed', error: String(error), committedThrough: 0, firstMissing: 1 };
        throw error;
      }
      failure ??= error;
      if (settledRecording(termination)) termination = 'recording-failed';
    }

    const { archive } = outputSession;
    const { header } = archive;
    const { through: committedThrough } = archive.paths().find(timeline => timeline.id === 'original');
    const interrupted = signal.aborted;
    const captureReason = capture?.reason === 'complete' ? undefined : capture?.reason;
    let reason = captureReason ?? (interrupted ? 'signal-interrupted' : termination);
    if (settledRecording(reason) && (!committedThrough || !confirmedRecording(capture, committedThrough)))
      reason = 'recording-unconfirmed';
    const firstMissing = reason === 'complete' ? null : committedThrough + 1;
    const report = { ok: reason === 'complete', out: output, schemaVersion: archive.schemaVersion, buildKey: header.buildKey,
      artifactId: header.artifactId, releaseId: header.releaseId, run: header.recordingRun, reason, committedThrough, firstMissing,
      ...(reason === 'state-condition-not-met' && diagnostics && { diagnostics }),
      ...(capture && { acceptedThrough: capture.acceptedThrough, confirmedThrough: capture.confirmedThrough,
        publishedThrough: capture.publishedThrough }),
      ...(capture?.budget && { budget: capture.budget }),
      ...(capture?.observedHead !== undefined && { observedHead: capture.observedHead }),
      ...(capture?.publicationError && { publicationError: capture.publicationError }),
      ...(capture?.observedThrough !== undefined && { observedThrough: capture.observedThrough }),
      ...(interrupted && { signal: signal.reason.signal }),
      ...(capture?.sourceReason && { sourceReason: capture.sourceReason }),
      ...((capture?.error || failure || interrupted) && { error: capture?.error ?? String(failure ?? signal.reason) }),
    };
    try {
      // Capture the owned head while the timeline is still recording.
      report.frameId = archive.frameTarget('original', committedThrough).frameId;
      archive.finish('original', reason);
      if (feedbackNote && committedThrough) archive.addObservation('original', committedThrough, 'feedback', feedbackNote);
      if (!report.ok) archive.addObservation('original', committedThrough, 'recording-result', report);
      report.sourceTimelineSha256 = await archive.timelineDigest('original', committedThrough);
    } catch (error) {
      if (settledRecording(report.reason)) { report.ok = false; report.reason = 'finalize-failed'; }
      report.finalizationError = String(error);
    }
    try {
      outputSession.close();
      report.standalone = !sharedEngine;
    } catch (error) {
      if (settledRecording(report.reason)) { report.ok = false; report.reason = 'recording-unconfirmed'; }
      report.standalone = false;
      report.exportError = String(error);
    } finally {
      outputSession = undefined;
    }
    return report;
  } catch (error) {
    if (!outputSession && error === signal.reason)
      return { ok: false, reason: 'signal-interrupted', signal: error.signal, error: String(error), committedThrough: 0, firstMissing: 1 };
    throw error;
  } finally {
    outputSession?.close();
  }
}

async function withPlaytestSignal(operation, timeout, execute) {
  const interruption = new AbortController();
  const signal = timeout === undefined ? interruption.signal : AbortSignal.any([interruption.signal, AbortSignal.timeout(timeout)]);
  const stop = name => interruption.abort(Object.assign(Error('Playtest ' + operation + ' interrupted by ' + name), { signal: name }));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try { return await execute(signal); }
  finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

function continuationResult(reason, committedThrough) {
  const ok = reason === 'complete';
  return { ok, reason, committedThrough, acceptedThrough: committedThrough,
    firstMissing: ok ? null : committedThrough + 1 };
}

function checkInputHandoff(inputHandoff, script, cut) {
  if (inputHandoff !== undefined && (inputHandoff !== 'script' || script.kind !== 'manual' || cut === 0))
    throw Error('--input-handoff script requires manual steps from a nonzero frame');
}

function continuationFailure({ event, reason, differences = event?.differences }) {
  const step = event?.step === undefined ? '' : ' at step ' + event.step;
  return Error('Parent timeline could not be verified' + step + ': ' + (reason ?? event?.reason ?? event?.kind ?? 'unconfirmed')
    + (differences?.length ? ' (' + differences.join(', ') + ')' : ''));
}

async function captureContinuation(archive, parent, cut, timeline, script, { timeout, signal, appendFirst, replayPrefix, window, prune = false, godot, render, inputHandoff }) {
  const { header } = archive;
  checkInputHandoff(inputHandoff, script, cut);
  const compareCommits = requiresCommitComparison(header.contract);
  const budget = script.kind === 'manual'
    ? script.steps.reduce((total, item) => total + item.steps, 0)
    : script.actions.reduce((total, item) => total + item.holdSteps + item.waitSteps, 0);
  const replayStart = archive.replayStartFor(parent.id);
  const checkpointBacked = window > 0 || replayStart > 0 || archive.strictRolling;
  if (budget > (checkpointBacked ? Number.MAX_SAFE_INTEGER : MAX_PLAYTEST_STEPS) - cut)
    throw Error('Script exceeds the remaining playtest step budget');
  if (script.kind === 'manual') checkPlaytestAdvances(script.steps, header.contract);

  const check = () => signal.throwIfAborted();
  if (replayPrefix && replayStart) throw Error('Playtest input before step ' + replayStart + ' was pruned');
  const anchor = cut && header.contract.checkpointTakeover && !replayPrefix ? archive.frameTarget(parent.id, cut) : undefined;
  const requested = anchor && validPlaytestCheckpoint(anchor.frame, header.contract) ? anchor.frame : undefined;
  const { fallback } = choosePlaytestCheckpoint(replayStart, requested?.step);
  if (godot) {
    if (script.kind !== 'manual' || script.steps.some(item => item.click !== undefined))
      throw Error('Native continuation requires a controlled steps script');
    const { verifyNativePlaytest } = await import('./playtest-native-run.mjs');
    const run = { runId: 'native-' + randomUUID(), workerId: 'native-godot' };
    const captureId = 1;
    let first = true;
    const native = await verifyNativePlaytest(archive, {
      godot, timeline: parent.id, step: cut, timeout, signal, advances: script.steps, inputHandoff, rolling: checkpointBacked,
      takeoverCheckpoint: requested !== undefined, allowCheckpointFallback: fallback !== null,
      acceptFrames(frames, execution, restoredFrom) {
        if (first && appendFirst) {
          appendFirst(frames[0], { run: { ...run, runConfigurationHash: execution.binarySha256 }, captureId, restoredFrom });
          frames = frames.slice(1);
        }
        first = false;
        if (frames.length) archive.append(timeline, frames, prune ? window : 0);
      },
    });
    if (!native.ok) throw continuationFailure(native.original);
    const { committedThrough, captureReason, execution, sourceTimelineSha256, diagnostics } = native;
    if (native.empty) return { empty: true, execution, ok: captureReason === 'complete', reason: captureReason, ...(diagnostics && { diagnostics }) };
    const restoredFrom = native.original.restoredFrom;
    archive.finish(timeline, captureReason, prune ? window : 0);
    const timelineSha256 = await archive.timelineDigest(timeline, committedThrough, check);
    return { ...continuationResult(captureReason, committedThrough), sourceTimelineSha256, timelineSha256, ...(diagnostics && { diagnostics }),
      run: { ...run, runConfigurationHash: execution.binarySha256 }, captureId, execution, recoveryEvidence: native.recoveryEvidence,
      ...(restoredFrom !== undefined && { restoredFrom }) };
  }

  const sourceTimelineSha256 = await archive.timelineDigest(parent.id, cut, check);
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'godotai-playtest-continuation-'));
  try {
    const preview = path.join(scratch, 'preview');
    await materializePlaytest(archive, preview, false, signal);
    const captureFrom = ({ frame: checkpoint, frameId: expectedFrameId, history } = {}) => withPreview(preview, { header, archived: true, capture: true, inputHandoff,
      keyboardActions: script.actions,
      readFrames: (first, last) => compareCommits ? archive.checkedReplayFrames(parent.id, first, last) : archive.replayFrames(parent.id, first, last),
      loadPack: sha => readFile(path.join(preview, 'packs', sha + '.pck')),
    }, async (page, run) => {
      const rolling = checkpointBacked && run.rollingCapture === true;
      if (!rolling && budget > MAX_PLAYTEST_STEPS - cut)
        throw Error('Script exceeds the remaining playtest step budget of the archived driver');
      if (!cut || checkpoint || render) {
        if (playtestJSON(run.contract) !== playtestJSON(header.contract) || playtestJSON(run.initial) !== playtestJSON(header.initial))
          throw Error('Initial state or contract differs from the playtest archive');
      }
      let sourceReplay;
      if (cut) {
        sourceReplay = await interruptible(page.evaluate(({ header, steps, cut, options }) =>
          globalThis.godotPlaytestCLI.replay(header, steps, cut, options),
        { header, steps: parent.through, cut, options: { timeout, checkpoint, expectedFrameId, history } }), signal);
        const { event } = sourceReplay;
        if (checkpoint && checkpoint === requested && fallback !== null && event.kind === 'rejected'
          && event.command === 'restore-checkpoint' && ['checkpoint-history-insufficient', 'checkpoint-unavailable'].includes(event.reason))
          return { retryFromArchive: true };
        const parked = checkpoint?.step === cut
          ? event.kind === 'ack' && event.command === 'restore-checkpoint'
          : !!playtestParkedFrame(event, cut);
        if (sourceReplay.restoredFrom !== checkpoint?.step || event.step !== cut || !parked)
          throw continuationFailure(sourceReplay);
      }
      const restoredFrom = checkpoint?.step;
      const position = !cut ? run.initial : restoredFrom === cut ? checkpoint : sourceReplay.event.frame;
      const start = recordingStart(script, position.store);
      if (start.empty) return start.empty;
      let captureId;
      await interruptible(page.exposeBinding('commitPlaytestFrames', ({ frame }, frames, id) => {
        if (frame !== page.mainFrame()) throw Error('Only the playtest host can commit frames');
        check();
        if (!Number.isSafeInteger(id) || id < 1 || captureId !== undefined && captureId !== id)
          throw Error('Unexpected playtest continuation capture identity');
        if (captureId === undefined && cut && frames.length !== 1) throw Error('Expected one initial continuation frame');
        const receipt = captureId === undefined && appendFirst
          ? appendFirst(frames[0], { run: run.identity, captureId: id, restoredFrom })
          : archive.append(timeline, frames, prune ? window : 0);
        captureId = id;
        return receipt;
      }), signal);
      await interruptible(page.evaluate(({ manual, timeline, cut, rolling, inputHandoff }) =>
        globalThis.godotPlaytestCLI.beginRecording(manual, cut === 0 ? undefined : { timeline, cut }, rolling, inputHandoff),
        { manual: script.kind === 'manual', timeline, cut, rolling, inputHandoff }), signal);
      const firstScene = render && !script.steps.some(step => step.until) ? { runId: run.identity.runId, query: render } : undefined;
      const { reason: termination, diagnostics } = await runRecordingScript(page, script, header.contract.tickRate, signal,
        undefined, firstScene, start.index);
      const settled = settledRecording(termination);
      let sample;
      if (render && settled) {
        // This is the last acknowledged manual step, before end-recording changes
        // the driver mode. A probe failure must not discard the captured input.
        try {
          sample = await interruptible(page.evaluate(cut => {
            const cli = globalThis.godotPlaytestCLI;
            if (cli.recordingThrough() > cut) return cli.recordingScene();
          }, cut), signal);
        } catch (error) { sample = { error: String(error) }; }
      }
      // A predicate miss still completes the engine step. Require the same stop and write receipts as a successful run.
      const capture = await interruptible(page.evaluate(reason => globalThis.godotPlaytestCLI.endRecording(reason),
        settled ? 'complete' : termination), signal);
      if (!settled || capture?.reason !== 'complete')
        throw Error('Playtest continuation failed: ' + (capture?.reason ?? 'recording-unconfirmed'));
      const committedThrough = archive.paths().find(path => path.id === timeline)?.through;
      if (captureId === undefined || committedThrough === undefined || committedThrough <= cut
        || !confirmedRecording(capture, committedThrough))
        throw Error('Playtest continuation has an incomplete frame sequence');
      archive.finish(timeline, termination, prune ? window : 0);
      const timelineSha256 = await archive.timelineDigest(timeline, committedThrough, check);
      const recoveryEvidence = createPlaytestRecoveryEvidence({ host: 'browser', checkpoint: checkpoint?.step, target: cut,
        terminal: sourceReplay?.event, targetFrame: playtestParkedFrame(sourceReplay?.event, cut),
        checkpointReadback: sourceReplay?.restoredFrom, baselineReadback: cut === 0, takeover: 'eligible' });
      return { ...continuationResult(termination, committedThrough), sourceTimelineSha256, timelineSha256,
        ...(diagnostics && { diagnostics }), ...(render && { sample }),
        run: run.identity, captureId, recoveryEvidence, ...(restoredFrom === undefined ? {} : { restoredFrom }) };
    }, undefined, signal);
    if (requested) {
      const result = await captureFrom({ frame: requested, frameId: anchor.frameId,
        history: archive.checkpointStoreHistory(parent.id, cut, anchor.frameId) });
      if (!result.retryFromArchive) return result;
    }
    return await captureFrom(retainedPlaytestSource(archive, parent.id, cut, false));
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export async function branchPlaytest(source, { timeline: requestedTimeline, step, frameId, name = 'branch-' + randomUUID(),
  input, out, timeout = 90_000, replayPrefix = false, retentionSeconds, godot, inputHandoff }) {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(name) || name === 'original') throw Error('Invalid playtest branch name');
  const output = path.resolve(out);
  const script = await readPlaytestActions(input);
  checkInputHandoff(inputHandoff, script, step);
  let skipped;
  const result = await withPlaytestSignal('branch', timeout, signal =>
    publishPlaytestCopy(source, output, async archive => {
      archive.requireContinuable();
      const window = archive.branchWindow(retentionSeconds === undefined ? undefined : retentionSeconds * archive.header.contract.tickRate);
      const timeline = archive.resolveTimeline(requestedTimeline);
      const { branches: paths } = archive.branchState();
      const parent = paths.find(path => path.id === timeline);
      const cut = frameId === undefined ? step ?? parent?.through : archive.frameTarget(timeline, step, frameId).step;
      if (!parent || !Number.isSafeInteger(cut) || cut < Math.max(1, archive.visibleStartFor(timeline)) || cut > parent.through)
        throw Error('Branch step is outside the committed timeline');
      if (archive.strictRolling && parent.state !== 'complete')
        throw Error('Strict rolling requires a completed parent timeline');
      if (paths.some(path => path.id === name || path.label === name)) throw Error('Playtest branch already exists: ' + name);
      if (paths.length >= 128) throw Error('Branch exceeds capacity');
      const capture = await captureContinuation(archive, parent, cut, name, script, { timeout, signal, replayPrefix,
        appendFirst: (frame, origin) => archive.forkAndAppendFirst(name, timeline, cut, frame, origin, frameId, window),
        window, prune: true, godot, inputHandoff,
      });
      if (capture.empty) {
        skipped = { ok: false, parent: timeline, cut, reason: capture.ok ? 'no-new-frames' : capture.reason,
          ...(capture.execution && { execution: capture.execution }),
          ...(capture.diagnostics && { diagnostics: capture.diagnostics }) };
        return false;
      }
      if (capture.restoredFrom === undefined && cut >= archive.visibleStartFor(name)) archive.addObservation(name, cut, 'branch-prefix-verified', {
        path: timeline, through: cut, sha256: capture.sourceTimelineSha256, run: capture.run,
      });
      if (!capture.ok) archive.addObservation(name, capture.committedThrough, 'recording-result',
        continuationResult(capture.reason, capture.committedThrough));
      return { out: output, schemaVersion: archive.schemaVersion, parent: timeline, cut, timeline: name,
        ...(frameId === undefined ? {} : { frameId }), ...capture };
    }, signal));
  return result === false ? skipped : result;
}

export async function checkStepRender(filename, { header, timeline, start, capture, sample, committed, render, timeout, signal, verify }) {
  const { committedThrough: step, run, captureId } = capture;
  if (step <= start) return { status: 'skipped', reason: 'no-new-frames' };
  const { committedFrameId: frameId, committedRevision: expectedRevision } = committed;
  const scope = { step, tree: render.tree, props: render.props };
  try {
    if (sample?.error) throw Error(sample.error);
    if (!frameId || !expectedRevision || !captureId || sample?.captureId !== captureId)
      throw Error('Missing or mismatched recording identity');
    const before = verifiedScene(render, sample.render, { step, run, header });
    if (before.mode !== 'rendered' || sample.clock?.source !== 'worker'
      || !(before.frame.renderSerial > sample.clock.rendersBeforeStep && before.frame.iteration >= sample.clock.iteration))
      throw Error('Recording first draw unavailable');
    // The CLI supplies its verifier to avoid importing its awaiting entry point.
    const replay = verify ?? (await import('./playtest-archive.mjs')).verifyPlaytestArchive;
    const report = await replay(filename, { timeline, step, frameId, expectedRevision, render, timeout, signal });
    if (!report.ok || report.timeline !== timeline || report.through !== step || report.frameId !== frameId)
      throw Error(report.original?.event?.reason ?? 'Replay did not reach the committed frame');
    const after = verifiedScene(render, report.original.render, { step, run: report.original.run, header });
    const receipt = report.original.event;
    if (report.original.restoredFrom !== step || receipt?.kind !== 'ack' || receipt.command !== 'restore-checkpoint'
      || receipt.step !== step || receipt.iteration !== after.frame.iteration || receipt.renderSerial !== after.frame.renderSerial
      || receipt.geometryEpoch !== after.viewport.epoch) throw Error('Restored first draw unavailable');
    return { ...scope, replayRunId: after.run.runId, ...comparePlaytestRender(before, after, true) };
  } catch (error) {
    return { ...scope, status: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  }
}

export async function stepPlaytest(source, { timeline: requestedTimeline, from, frameId, expectHead, input, script: preparedInput, timeout = 90_000,
  dryRun = false, replayPrefix = false, retentionSeconds, godot, checkRender = false, renderProps, verify, inputHandoff }) {
  const script = preparedInput === undefined ? await readPlaytestActions(input) : validatePreparedInput(preparedInput);
  checkInputHandoff(inputHandoff, script, from);
  const { main, trialRequested, directSwap } = await resolvePlaytestWriteTarget(source, dryRun);
  if (renderProps !== undefined && !checkRender) throw Error('--render-props requires --check-render');
  if (checkRender && (script.kind !== 'manual' || godot)) throw Error('--check-render requires manual Web steps');
  const requestedScene = renderProps === undefined ? undefined : stepSceneQuery({}, renderProps);
  return withPlaytestSignal('step', timeout, async signal => {
    const check = () => signal.throwIfAborted();
    if (!trialRequested) assertNoPlaytestSwap(main);
    const trial = trialRequested && (directSwap || hasPlaytestSwap(main)) ? readPlaytestDryRun(main, { check }) : undefined;
    if (trial) requireFreshPlaytestDryRun(trial);
    const firstTrial = trialRequested && !trial;
    const filename = trialRequested ? playtestSwapPath(main) : main;
    const scratch = await mkdtemp(path.join(os.tmpdir(), 'godotai-playtest-step-'));
    try {
      return await withPlaytestArchiveCopy(trial?.effectivePath ?? main, path.join(scratch, 'capture.sqlite'), async (archive, db) => {
        if (trial) assertPlaytestDryRunSnapshot(trial, db);
        const sourceVersion = archive.schemaVersion;
        const timeline = archive.resolveTimeline(requestedTimeline);
        const window = archive.branchWindow(retentionSeconds === undefined ? undefined : retentionSeconds * archive.header.contract.tickRate);
        const { head, start, baseSha256 } = await archive.prepareContinuationCapture(timeline, { from, frameId, expectHead, check, window });
        const render = checkRender && (requestedScene ?? stepSceneQuery(archive.header.contract));
        const { sample, empty, ...capture } = await captureContinuation(archive, { ...head, through: start }, start, timeline, script,
          { timeout, signal, replayPrefix, window, godot, render, inputHandoff });
        if (empty) return { ...capture, timeline, previousHead: head.through, from: start, replacedSteps: 0,
          ...(frameId === undefined ? {} : { frameId }),
          ...(render && { renderCheck: { status: 'skipped', reason: 'no-new-frames' } }),
          ...(trialRequested && { dryRun: true, archivePath: main, swapCreated: false }),
          ...(trial && dryRunOutput(trial)) };
        const { run, captureId, restoredFrom, sourceTimelineSha256, committedThrough } = capture;
        const append = async live => {
          if (live.resolveTimeline(requestedTimeline) !== timeline) throw new PlaytestHeadChangedError('Active playtest branch changed');
          if (live.schemaVersion !== sourceVersion) throw new PlaytestHeadChangedError('Playtest archive format changed');
          const { committedFrameId, committedRevision } = await live.appendAtHead(head, baseSha256 ?? sourceTimelineSha256, committedThrough,
            (first, last) => archive.frames(timeline, first, last), { run, captureId, restoredFrom }, check, start, frameId, window, capture.reason);
          return { schemaVersion: live.schemaVersion, committedFrameId, committedRevision,
            timelineSha256: window > 0 ? await live.timelineDigest(timeline, committedThrough) : capture.timelineSha256 };
        };
        const committed = await withPlaytestTargetLock(main, async () => {
          if (trial) {
            const current = readPlaytestDryRun(main, { check });
            requireFreshPlaytestDryRun(current);
            if (current.session !== trial.session) throw new PlaytestHeadChangedError('Dry-run archive changed');
          } else assertNoPlaytestSwap(main);
          if (!firstTrial) return writePlaytestArchive(filename, append);
          // Mark the unmodified main snapshot. Never publish the trimmed capture copy.
          return publishPlaytestCopy(main, filename, async (live, copy) => {
            markPlaytestDryRun(copy, check);
            const receipt = await append(live);
            await live.validatePortable({ check });
            return receipt;
          }, signal);
        }, signal);
        const renderCheck = render && await checkStepRender(filename,
          { header: archive.header, timeline, start, capture, sample, committed, render, timeout, signal, verify });
        return { out: filename, timeline, previousHead: head.through,
          ...(renderCheck && { renderCheck }),
          ...(from === undefined && frameId === undefined ? {} : { from: start, replacedSteps: head.through - start }),
          ...(frameId === undefined ? {} : { frameId }),
          ...capture, ...committed, ...(trialRequested && { dryRun: true, archivePath: main, effectivePath: filename,
            stale: false, swapCreated: firstTrial }) };
      }, signal);
    } finally { await rm(scratch, { recursive: true, force: true }); }
  });
}

export async function verifyPlaytest(archive, preview, { timeline: requestedTimeline, step, frameId, single, timeout = 90_000,
  candidate, site, entry, assertion, preserveThrough = 0, candidateMode = 'regression', checks, feedbackId, browser, restoreFrom, candidateOutput,
  screenshot, hit, hitField, render, expectedRevision, expectedFrame, signal }) {
  const { header } = archive;
  const timeline = archive.resolveTimeline(requestedTimeline);
  const first = archive.visibleStartFor(timeline);
  const replayStart = archive.replayStartFor(timeline);
  const track = archive.paths().find(item => item.id === timeline);
  const through = frameId === undefined ? step ?? track?.through : archive.frameTarget(timeline, step, frameId).step;
  const observeInitial = through === 0 && (hit || screenshot) && !candidate && restoreFrom === undefined && !render?.screenshot;
  if (observeInitial) archive.frameTarget(timeline, through, frameId);
  if (!track || !Number.isSafeInteger(through) || through < Math.max(first, observeInitial ? 0 : 1) || through > track.through)
    throw Error('Replay step is outside the committed timeline');
  if (expectedFrame !== undefined && playtestJSON(archive.frameTarget(timeline, through, frameId).frame) !== expectedFrame)
    throw Error('Frame changed before replay');
  if (expectedRevision !== undefined) {
    const at = { timeline, step: through, frameId };
    const [receipt] = archive.storePlan([{ taskId: 'render', op: 'query', at }], undefined, { expectedRevision }).results;
    if (!receipt.ok || receipt.timeline !== requestedTimeline || receipt.step !== step || receipt.frameId !== frameId)
      throw Error('Frame position changed before replay');
  }
  if (!candidate && checks !== undefined) throw playtestArgumentError('Checks require a candidate', '/checks');
  if (candidate && replayStart) throw Error('Candidate verification requires a complete playtest prefix');
  if (candidate && (through !== track.through || archive.header.contract.assertions[assertion] !== 'target'
    || !Number.isSafeInteger(preserveThrough) || preserveThrough < 0 || preserveThrough > through))
    throw Error('Candidate verification requires the full source timeline, a declared target assertion and a valid preserved prefix');
  if (candidateMode !== 'regression' && candidateMode !== 'repair') throw Error('Candidate mode must be regression or repair');
  // readPlaytestArchive holds one read-only snapshot for both replays.
  let plan;
  if (candidate) {
    const criteria = { assertion, preserveThrough, mode: candidateMode, feedbackId,
      checks: readCandidateChecks(candidateMode, checks, through),
      feedbackStep: feedbackId ? archive.feedbackById(timeline, feedbackId).step : undefined,
      targetStep: step ?? (frameId ? through : undefined) };
    const id = candidateTarget(header, through, criteria);
    const target = archive.frameTarget(timeline, through, frameId);
    const feedbackStep = header.clip?.feedbackTarget?.step ?? criteria.feedbackStep ?? through;
    const note = id && await candidateFeedback(cursor => archive.feedbackAt(timeline, feedbackStep, cursor), id);
    const digest = await archive.timelineDigest(timeline, through);
    try { plan = await candidatePlan(header, timeline, through, target.frameId, digest, criteria, note); }
    catch (error) { throw candidateArgumentError(error); }
  }
  const firstDraw = render?.screenshot === true;
  const retained = firstDraw ? archive.frameTarget(timeline, through, frameId) : retainedPlaytestSource(archive, timeline, through, true);
  const retainedCheckpoint = retained?.frame;
  if (firstDraw && (header.contract.checkpointVersion !== 1 || header.contract.version === 2 && !header.contract.checkpointTakeover
    || !validPlaytestCheckpoint(retainedCheckpoint, header.contract))) throw Error('Render target cannot be restored directly');
  let qualification;
  if (restoreFrom !== undefined) {
    if (candidate || retainedCheckpoint || header.clip || header.contract.checkpointVersion !== 1
      || !Number.isSafeInteger(restoreFrom) || restoreFrom < 1 || restoreFrom >= through)
      throw Error('Checkpoint qualification requires a full archive and an earlier recorded step');
    qualification = archive.frameTarget(timeline, restoreFrom);
    if (!validPlaytestCheckpoint(qualification.frame, header.contract)) throw Error('Invalid qualification checkpoint');
  }
  const reachedTarget = ({ event, restoredFrom }) => observeInitial
    ? event.kind === 'ack' && event.command === 'view-frame' && event.step === 0 && event.renderSerial > 0
    : !!playtestParkedFrame(event, through)
    || (event.kind === 'ack' && event.command === 'restore-checkpoint' && event.step === through && restoredFrom === through);
  const compareCommits = header.contract.version === 2 && requiresCommitComparison(header.contract);
  const readFrames = (first, last) => compareCommits
    ? archive.checkedReplayFrames(timeline, first, last) : archive.replayFrames(timeline, first, last);
  const execute = (root, input, options) => withPreview(root, { ...input, readFrames }, async (page, run) => {
    const { frame: checkpoint, frameId: expectedFrameId, history: retainedHistory } = options?.checkpoint ?? {};
    if ((observeInitial || checkpoint || hit || render) && (playtestJSON(run.contract) !== playtestJSON(header.contract) || playtestJSON(run.initial) !== playtestJSON(header.initial)))
      throw Error('Initial state differs from the playtest archive');
    const identity = { run: run.identity, releaseId: run.target.releaseId,
      buildKey: input.header.compiled.buildKey, artifactId: input.header.compiled.artifactId };
    if (observeInitial) {
      const deadline = AbortSignal.timeout(timeout);
      const sample = await interruptible(page.evaluate(
        ({ runId, initial, hit, hitField, render }) => globalThis.godotPlaytestCLI.observeInitial(runId, initial, hit, hitField, render),
        { runId: run.identity.runId, initial: run.initial, hit, hitField, render }),
      signal ? AbortSignal.any([signal, deadline]) : deadline);
      const receipt = hit ? sample.hit : sample.image;
      if (!reachedTarget(sample) || receipt?.step !== 0 || receipt.releaseId !== header.releaseId || receipt.runId !== run.identity.runId)
        throw Error('Initial observation build or position differs');
      return { ...sample, ...identity };
    }
    const candidate = options?.candidate && { ...options.candidate, initial: run.initial };
    if (checkpoint && header.contract.version === 2 && !header.contract.checkpointTakeover)
      throw Error('This project requires replay from its initial state');
    const history = checkpoint && (retainedHistory ?? archive.checkpointStoreHistory(timeline, checkpoint.step, expectedFrameId));
    const replay = async save => {
      const result = await interruptible(page.evaluate(({ header, steps, through, options }) =>
        globalThis.godotPlaytestCLI.replay(header, steps, through, options),
      { header, steps: track.through, through, options: { timeout, single, candidate, checkpoint, expectedFrameId, history, save,
        ...(firstDraw && { firstScene: { runId: run.identity.runId, query: render } }) } }), signal);
      return { ...result, ...identity };
    };
    if (!options?.output) {
      const result = await replay(false);
      if (result.event.kind === 'rejected' || firstDraw || !screenshot && !hit && !render) return result;
      if (!reachedTarget(result)) throw Error('Frame observation requires a verified replay boundary');
      if (hit) {
        const { runtimeStore, render: scene, ...sample } = await page.evaluate(
          ({ runId, step, point, field, render }) => globalThis.godotPlaytestCLI.hit(runId, step, point, field, render),
          { runId: run.identity.runId, step: through, point: hit, field: hitField, render });
        if (sample.step !== through || sample.releaseId !== header.releaseId || sample.runId !== run.identity.runId)
          throw Error('Hit build or position differs');
        return { ...result, hit: sample, ...(scene && { render: scene }), ...(runtimeStore && { runtimeStore }) };
      }
      if (render) {
        const scene = await interruptible(page.evaluate(({ runId, step, render }) => globalThis.godotPlaytestCLI.parkedScene(runId, step, render),
          { runId: run.identity.runId, step: through, render }), signal);
        return { ...result, ...scene };
      }
      const image = await page.evaluate(({ runId, step }) => globalThis.godotPlaytestCLI.screenshot(runId, step),
        { runId: run.identity.runId, step: through });
      if (image.step !== through || image.releaseId !== header.releaseId) throw Error('Screenshot build or position differs');
      return { ...result, image };
    }

    let result;
    await publishPlaytestArchive(options.output, async database => {
      const saved = PlaytestArchive.create(database, recordingHeader(input, run));
      await page.exposeBinding('commitPlaytestFrames', ({ frame }, frames) => {
        if (frame !== page.mainFrame()) throw Error('Only the playtest host can commit frames');
        return saved.append('original', frames);
      });
      result = await replay(true);
      if (!result.comparison?.passed) return false;
      if (saved.paths()[0].through !== through) throw Error('Verified candidate frames did not commit through the target');
      await storeRecordingBuild(saved, input, root, run);
      saved.finish('original', 'complete');
      await saved.validatePortable({ assetsAlreadyVerified: true });
    });
    return result;
  }, browser, signal);
  const archived = { header, archived: true, loadPack: sha => readFile(path.join(preview, 'packs', sha + '.pck')) };
  const original = await execute(preview, archived, { checkpoint: retained });
  const verified = reachedTarget(original);
  const digestThrough = header.contract.version === 2 || header.clip || replayStart
    ? (verified ? through : Math.max(replayStart, Math.min(through, original.event.verifiedThrough ?? 0)))
    : Math.min(through, original.event.step ?? original.event.verifiedThrough ?? 0);
  const sourceTimelineSha256 = plan && digestThrough === through
    ? plan.sourceTimelineSha256 : await archive.timelineDigest(timeline, digestThrough);
  const source = { schemaVersion: archive.schemaVersion, path: timeline, digestThrough, sha256: sourceTimelineSha256,
    buildKey: header.buildKey, artifactId: header.artifactId, releaseId: header.releaseId, recordingRun: header.recordingRun,
    ...((header.clip || replayStart) && { digestFrom: replayStart }), ...(header.clip && { clip: header.clip }) };
  const evidence = (checkpoint, result) => createPlaytestRecoveryEvidence({ host: 'browser', checkpoint, target: through,
    baselineReadback: observeInitial && verified,
    terminal: result.event, targetFrame: playtestParkedFrame(result.event, through),
    checkpointReadback: result.restoredFrom, takeover: header.clip ? 'ineligible' : 'unconfirmed',
    visual: result.image ? { kind: 'browser-image', renderSerial: result.image.renderSerial } : undefined });
  const report = { ok: verified, sourceTimelineSha256, timeline, through, source, original,
    ...(plan && { plan, verification: 'insufficient-evidence', evidenceSaved: false, canAdopt: false,
      adopted: false, canRollback: false, rollback: { status: 'not-checked' } }),
    recoveryEvidence: evidence(retainedCheckpoint?.step, original),
    ...(hit ? { frameId: archive.frameTarget(timeline, through, frameId).frameId } : frameId === undefined ? {} : { frameId }) };
  if (!verified) return report;
  if (qualification) {
    try {
      const replay = await execute(preview, archived, { checkpoint: qualification });
      const sourceFrame = playtestParkedFrame(original.event, through);
      const frame = playtestParkedFrame(replay.event, through);
      const matched = !!sourceFrame && !!frame && playtestDifferences(sourceFrame, frame).length === 0;
      return { ...report, ok: matched, checkpoint: { from: restoreFrom, matched, replay,
        recoveryEvidence: evidence(qualification.step, replay), ...(!matched && replay.event.reason && { reason: replay.event.reason }) } };
    } catch (error) {
      return { ...report, ok: false, checkpoint: { from: restoreFrom, matched: false, reason: String(error) } };
    }
  }
  if (!candidate) return report;
  const build = await readBuild(candidate, site, entry, !!candidateOutput);
  const compared = await execute(site, { ...build, header: { ...build.header, contract: header.contract }, initialStorage: header.initial.storage }, {
    candidate: { assertion: plan.assertion, preserveThrough: plan.preserveThrough, mode: plan.mode, checks: plan.checks }, output: candidateOutput,
  });
  return { ...report, ok: compared.comparison?.passed === true, candidate: compared,
    verification: compared.comparison?.outcome ?? 'insufficient-evidence',
    candidateArchiveSaved: !!candidateOutput && compared.comparison?.passed === true };
}
