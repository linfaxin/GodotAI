import { prepareWorkerRelease } from '@godot-js/engine/browser/release-adapter';
import { assertCurrentWorkerRelease } from './release-context';
import { WorkerPreviewRunner, type GameProbeInput } from '@godot-js/engine/browser/dedicated/worker-runner';
import type { ArtifactSetManifest } from '@godot-js/engine/artifact-set';
import type { PlaytestHeader, PlaytestSiteDocument } from '@godot-js/engine/playtest/archive';
import type { PlaytestFrame, PlaytestState, PlaytestStepRequest } from '@godot-js/engine/playtest/game';
import { PlaytestRecording } from '@godot-js/engine/playtest/recording';
import { playtestCondition, playtestStepHasAction } from '@godot-js/engine/playtest/game';
import { playtestStepOutcome, PlaytestCandidateComparison, PlaytestCommandRejected, PlaytestSession, requiresCommitComparison, type PlaytestCandidateCheck, type PlaytestCandidateMode, type PlaytestSessionEvent } from '@godot-js/engine/playtest/session';
import { prepareArchivedPlaytest, prepareBrowserArtifact } from '@godot-js/project-tools/browser';
import { readPlaytestBaseline } from './playtest-preview-context';

async function request(path: string) {
  const response = await fetch(path);
  if (!response.ok) throw Error('Playtest resource unavailable: ' + path + ' (' + response.status + ')');
  return response;
}

const bytes = async (path: string) => new Uint8Array(await (await request(path)).arrayBuffer());

let runner: WorkerPreviewRunner | undefined;
let session: PlaytestSession;
let recorder: PlaytestRecording | undefined;
let manualStep: { captureId: number; step?: number; takeoverRequest?: number;
  last?: PlaytestFrame; draw?: ReturnType<typeof firstScene> } | undefined;
let write: { contractVersion: PlaytestHeader['contract']['version']; compareCommits: boolean; inputHandoff?: 'script' } | undefined;

type SceneQuery = Pick<GameProbeInput, 'props' | 'tree'>;
type FirstScene = { runId: string; query: SceneQuery };

// The runner checks the draw proof, including its geometry epoch, before returning
// the sample. Keep the PNG small and preserve its bytes across page.evaluate.
async function firstScene({ runId, query }: FirstScene, step: number, signal?: AbortSignal) {
  const capture = await runner?.gameProbe({ runId, tree: query.tree, props: query.props,
    screenshot: true, maxDimension: 16, timeoutMs: 15_000 }, signal, step);
  if (!capture?.ok || capture.result.mode !== 'rendered' || capture.result.run.runId !== runId) return;
  const { image } = capture.result;
  return { ...capture.result, step, image: { ...image, bytes: Array.from(new Uint8Array(image.bytes)) } };
}

// State probes do not imply a draw. Bind the sample to the same settled step on
// both sides of the request, including any accompanying live Store read.
async function readScene(runId: string, step: number, query: SceneQuery,
  point?: GameProbeInput['hit'], field?: string) {
  const current = session;
  const active = runner;
  const check = async () => {
    // observeInitial already guards the complete sample, including the Store read.
    if (step === 0) return;
    const state = await current.send('describe');
    if (session !== current || runner !== active || state.mode !== 'parked' || state.step !== step)
      throw Error('Scene probe position changed');
  };
  await check();
  const capture = await active?.gameProbe({ runId, tree: query.tree, props: query.props, ...(point && { hit: point }), screenshot: false });
  if (!capture?.ok) throw Error('Scene probe unavailable: ' + (capture?.error.code ?? 'no-run'));
  if (capture.result.run.runId !== runId || capture.result.mode !== 'state' || !capture.result.viewport)
    throw Error('Missing or mismatched scene probe');
  const runtimeStore = field === undefined ? undefined : await readFrameStore(runId, step, field);
  await check();
  return { render: { ...capture.result, step }, ...(runtimeStore && { runtimeStore }) };
}

async function readFrameStore(runId: string, step: number, field: string) {
  const read = await runner?.readLiveStore({ runId, path: field });
  if (!read?.ok) throw Error('Frame Store read failed: ' + (read?.error.code ?? 'no-run'));
  const snapshot = read.result;
  if (snapshot.kind !== 'snapshot' || snapshot.step !== step || snapshot.path !== field)
    throw Error('Store read does not match the selected frame');
  return { field, found: snapshot.found, storeRevision: snapshot.storeRevision,
    ...(snapshot.found && { value: snapshot.value }) };
}

async function sampleHit(runId: string, step: number, point: { x: number; y: number }, field?: string, query?: SceneQuery) {
  if (query) {
    const sample = await readScene(runId, step, query, point, field);
    if (!sample.render.hit) throw Error('Missing frame hit');
    return { ...sample, hit: { step, releaseId: sample.render.releaseId, runId, ...sample.render.hit } };
  }
  const capture = await runner?.gameProbe({ runId, hit: point, screenshot: false });
  if (!capture?.ok || !capture.result.hit)
    throw Error('Frame hit requires a matching Web runtime with viewport hit support: ' +
      (capture?.ok ? 'missing_result' : capture?.error.code ?? 'no-run'));
  if (capture.result.run.runId !== runId) throw Error('Frame hit does not match the current run');
  const hit = { step, releaseId: capture.result.releaseId, runId, ...capture.result.hit };
  if (field === undefined) return { hit };
  return { hit, runtimeStore: await readFrameStore(runId, step, field) };
}

async function sampleScreenshot(runId: string, step: number, drawn: PlaytestSessionEvent) {
  const capture = await runner?.screenshot({ runId });
  if (!capture?.ok) throw Error('Frame screenshot unavailable: ' + (capture?.error.code ?? 'no-run'));
  const image = capture.result;
  if (image.run.runId !== runId || image.renderSerial < drawn.renderSerial! ||
      (step === 0 ? image.geometry.epoch !== drawn.geometryEpoch : image.geometry.epoch < drawn.geometryEpoch!))
    throw Error('Frame screenshot does not match the selected frame');
  const dataURL = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(new Blob([image.bytes], { type: image.mimeType }));
  });
  return { step, releaseId: image.releaseId, runId, renderSerial: image.renderSerial,
    width: image.width, height: image.height, png: dataURL.slice('data:image/png;base64,'.length) };
}

const commitFrames = (frames: readonly PlaytestFrame[], captureId?: number) =>
  (globalThis as typeof globalThis & {
    commitPlaytestFrames: (batch: readonly PlaytestFrame[], id?: number) => Promise<{ through: number }>;
  }).commitPlaytestFrames(frames, captureId);

const playtestCLI = {
  async open(root: string, archived: boolean, capture = false, inputHandoff?: 'script') {
    write = undefined;
    const [descriptorBytes, siteManifestBytes, header] = await Promise.all([
      bytes(root + 'engine-release.json'),
      bytes(root + 'manifest.json'),
      request('/build').then(response => response.json()) as Promise<PlaytestHeader>,
    ]);
    const prepared = await prepareWorkerRelease({ descriptorBytes, siteManifestBytes, previewBaseUrl: root,
      presentationBackend: 'direct', allowedOrigins: [new URL(root).origin], cachePolicy: 'revalidate' });
    const site = JSON.parse(new TextDecoder().decode(siteManifestBytes)) as PlaytestSiteDocument;
    const { facts } = prepared;
    if (!archived) assertCurrentWorkerRelease(facts);
    const releaseContext = { engineProfile: facts.engineProfile, engineReleaseId: facts.releaseId,
      descriptorHash: facts.descriptorSha256, candidateId: facts.candidateId, releaseRoot: root,
      demoDescriptorHash: site.payloads['demo-release.json'].sha256, ...(site.publicAssets === true ? { publicAssets: true } : {}) };
    const loadPack = (sha: string) => bytes('/packs/' + sha + '.pck');
    const artifact = archived
      ? await prepareArchivedPlaytest(header, prepared.facts, loadPack)
      : await prepareBrowserArtifact({
        target: prepared.facts, revision: 0, generation: crypto.randomUUID(),
        output: header.artifactSet ? {
          variant: 'pack-set', manifest: header.compiled, artifactSet: { schemaVersion: 1, manifest: header.artifactSet as unknown as ArtifactSetManifest,
            packs: new Map(await Promise.all(header.packs.map(async sha => [sha, await loadPack(sha)] as const))) },
        } : { variant: 'single-pack', pack: await loadPack(header.packs[0]), manifest: header.compiled },
      });
    const release = { ...prepared.release, releaseContext };
    runner = new WorkerPreviewRunner({
      container: document.querySelector<HTMLElement>('#viewport')!, previewUrl: root + 'preview.html',
      release, deadlines: { starting: 30_000 },
    });
    const recent: string[] = [];
    const unsubscribe = runner.subscribe(event => {
      if (event.type === 'log') recent.push(event.text.slice(0, 1024));
      if (event.type === 'exit') recent.push((event.report.diagnostic?.message ?? JSON.stringify(event.report)).slice(0, 2048));
      if (recent.length > 12) recent.shift();
    });
    try {
      const manifest = artifact.manifest as Record<string, unknown>;
      const run = await runner.run({ ...artifact, manifest: { ...manifest, releaseContext } },
        capture ? { playtestPurpose: 'capture' } : undefined);
      session = new PlaytestSession(runner, run.runId);
      const { contract, initial, controlled, recording, rollingCapture, storeHistoryDurationMs, takeoverValidation, compareCommits } =
        await readPlaytestBaseline(session, undefined, capture, header.initial?.storage,
          capture ? { mode: 'write', header: archived ? header : undefined, inputHandoff }
            : archived ? { mode: 'park', header } : header.contract ? { mode: 'candidate', contract: header.contract } : undefined);
      if (capture) write = { contractVersion: contract.version, compareCommits, inputHandoff };
      if (!controlled) throw Error('Playtest requires a controlled 60 Hz project and a matching Direct preview');
      const { runId, workerId, runConfigurationHash } = run;
      return { contract, initial, recording, rollingCapture, storeHistoryDurationMs, takeoverValidation, compareCommits, inputHandoff,
        identity: { runId, workerId, runConfigurationHash }, target: facts, releaseContext };
    } catch (error) {
      if (!recent.length) throw error;
      throw Error(String(error) + '\n' + recent.join('\n'), { cause: error });
    } finally { unsubscribe(); }
  },

  async beginRecording(manual = false, branch?: { timeline: string; cut: number }, rolling = false, inputHandoff?: 'script') {
    if (!write || write.inputHandoff !== inputHandoff || inputHandoff && (!manual || !branch?.cut))
      throw Error('Recording input handoff was not negotiated');
    if (branch && write.compareCommits && !session.comparingCommits) throw Error('store-commit-comparison-unconfirmed');
    const command = branch ? 'takeover' : 'record';
    let captureId: number | undefined;
    const commit = (frames: readonly PlaytestFrame[]) => commitFrames(frames, captureId);
    const capture = new PlaytestRecording({
      contractVersion: write.contractVersion,
      chunked: true,
      append: (_, frames) => commit(frames),
      ...(branch && { appendInitial: (_timeline, _cut, frame) => commit([frame]) }),
      finish: async () => {},
    }, branch?.timeline ?? 'original', branch?.cut);
    recorder = capture;
    manualStep = undefined;
    const unsubscribe = session.subscribe(event => {
      if (event.kind === 'ack' && event.command === command) captureId = event.captureId;
      if (event.kind === 'frame' && event.frame && captureId !== undefined && event.captureId === captureId) {
        capture.frame(event.frame);
        if (manualStep?.captureId === captureId && recorder === capture)
          manualStep.last = event.frame;
      }
      if (event.kind === 'run-exited' || event.kind === 'capture-ended' && captureId !== undefined && event.captureId === captureId)
        void capture.end(event.reason ?? event.kind, undefined, event.budget);
    });
    void capture.result.then(unsubscribe);
    try {
      const receipt = await session.send(command, { manual, rolling,
        ...(write.compareCommits && { compareCommits: true }),
        ...(branch && { step: branch.cut, positionId: 0 }), ...(inputHandoff && { inputHandoff }) });
      if (branch && (write.compareCommits || inputHandoff) && (receipt.step !== branch.cut || receipt.positionId !== 0))
        throw Error('takeover-position-unconfirmed');
      if (inputHandoff && !receipt.request) throw Error('input-handoff-unconfirmed');
      if (receipt.command !== command || !receipt.captureId || receipt.captureId !== captureId || manual && receipt.manual !== true || branch && manual && receipt.step !== branch.cut)
        throw Error('Recording did not receive the requested input capture identity');
      if (manual) manualStep = { captureId: receipt.captureId,
        ...(inputHandoff && { step: branch!.cut, takeoverRequest: receipt.request }) };
    } catch (error) {
      await capture.end('recording-unconfirmed', String(error));
      throw error;
    }
  },

  async stepRecording(advance: PlaytestStepRequest, first?: FirstScene) {
    const capture = recorder, position = manualStep;
    if (!capture || capture.stopping || !position) return;
    // The host checked all leading waits before takeover. After a real advance,
    // check the subscribed frame, even while its archive write is pending.
    if (position.last && advance.until && !playtestStepHasAction(advance)) {
      const state = playtestCondition(position.last.store, advance.until);
      if (state !== 'wait') return state === 'matched' ? 'complete' : 'missing';
    }
    const from = capture.receivedThrough;
    const script = position.takeoverRequest ? { takeoverRequest: position.takeoverRequest, fromStep: from } : undefined;
    // Both requests go through the same control port. Do not await the probe here.
    position.draw = first && !advance.until
      ? firstScene(first, from + advance.steps).catch(() => undefined) : undefined;
    const receipt = await session.captureStep(advance, script).catch(error => {
      // The correlated rejection can reach the CLI before capture-ended. Preserve
      // the controller's failure before the outer script finalizes the recording.
      if (error instanceof PlaytestCommandRejected && error.budget && recorder === capture && manualStep === position
        && error.budget.step === capture.receivedThrough + 1)
        void capture.end(error.message, undefined, error.budget);
      throw error;
    });
    if (capture.stopping || recorder !== capture || manualStep !== position) return;
    const outcome = playtestStepOutcome(advance, from, receipt.step, position.last);
    position.step = receipt.step;
    return outcome;
  },

  async recordingScene() {
    const capture = recorder, position = manualStep;
    const step = position?.step;
    if (!capture || !position?.draw || !step || capture.stopping || capture.receivedThrough !== step || position.last?.step !== step)
      throw Error('No settled manual step');
    const { clock } = position.last;
    const render = await position.draw;
    if (!render || render.step !== step || clock.source !== 'worker' || render.frame.iteration < clock.iteration
      || render.frame.renderSerial <= clock.rendersBeforeStep) throw Error('Recording first draw unavailable');
    const through = await playtestCLI.commitRecording();
    if (recorder !== capture || capture.stopping || manualStep !== position || position.step !== step || through !== step)
      throw Error('Recording changed during scene probe');
    return { render, captureId: position.captureId, clock };
  },

  recordingThrough() { return recorder?.receivedThrough ?? 0; },

  async commitRecording() {
    const capture = recorder;
    const through = capture?.receivedThrough ?? 0;
    if (!capture || !await capture.waitForCommit(through)) throw Error('Recording did not commit the selected frame');
    return through;
  },

  recordingProgress(target: number) {
    return recorder?.stopping ? 'ended' : (recorder?.receivedThrough ?? 0) >= target ? 'reached' : false;
  },

  async endRecording(reason = 'complete', error?: string) {
    const capture = recorder;
    if (!capture) return undefined;
    if (capture.stopping || reason !== 'complete') return capture.end(reason, error);
    try {
      const takeoverRequest = manualStep?.takeoverRequest;
      const receipt = await session.send('end-recording', takeoverRequest ? { takeoverRequest } : {});
      if (receipt.command !== 'end-recording' || receipt.reason !== undefined || receipt.step !== capture.receivedThrough
        || manualStep && receipt.captureId !== undefined && receipt.captureId !== manualStep.captureId)
        return capture.end('recording-unconfirmed');
      return { ...await capture.end(), observedThrough: receipt.step };
    } catch (error) {
      if (manualStep?.takeoverRequest && error instanceof PlaytestCommandRejected && error.message === 'capture-input-pending') throw error;
      return capture.end('recording-unconfirmed', String(error));
    }
  },

  async replay(header: PlaytestHeader, steps: number, target: number, options: {
    timeout: number;
    single?: boolean;
    checkpoint?: PlaytestFrame;
    expectedFrameId?: string;
    firstScene?: FirstScene;
    history?: string;
    save?: boolean;
    candidate?: { assertion: string; preserveThrough: number; mode: PlaytestCandidateMode; checks?: readonly PlaytestCandidateCheck[]; initial: PlaytestState };
  }) {
    const plan = options.candidate;
    const compareCommits = !plan && (write?.compareCommits === true
      || header.contract.version === 2 && requiresCommitComparison(header.contract));
    const frames: PlaytestFrame[] = [];
    const flush = async () => {
      if (frames.length) await commitFrames(frames.splice(0));
    };
    const comparison = plan && new PlaytestCandidateComparison(plan.assertion, plan.preserveThrough, plan.mode, plan.checks);
    if (plan && comparison) comparison.compareInitial(header.initial, plan.initial);
    const operation = new AbortController();
    const signal = AbortSignal.any([operation.signal, AbortSignal.timeout(options.timeout)]);
    let dispose = () => {};
    let checkpointRejection: PlaytestSessionEvent | undefined;
    const settled = new Promise<PlaytestSessionEvent>(resolve => {
      const unsubscribe = session.subscribe(event => {
        if (event.kind === 'frame' && event.frame) {
          comparison?.receive(event.frame);
          if (options.save) frames.push(event.frame);
        }
        if (event.kind === 'rejected' && event.command === 'restore-checkpoint') checkpointRejection = event;
        if (['parked', 'replay-ended', 'run-exited'].includes(event.kind)) resolve(event);
      });
      const abort = () => resolve({ channel: 'godotai.playtest/1', kind: 'replay-ended', reason: 'timeout' });
      signal.addEventListener('abort', abort, { once: true });
      dispose = () => { unsubscribe(); signal.removeEventListener('abort', abort); };
    });
    const readFrames = async (first: number, last: number) => {
      // The driver requests the next window only after emitting the current window's frames.
      await flush();
      const response = await fetch('/frames?first=' + first + '&last=' + last, { signal });
      if (!response.ok) throw Error(await response.text());
      const frames = await response.json() as PlaytestFrame[];
      comparison?.expect(frames);
      return frames;
    };
    let restoredFrom: number | undefined;
    try {
      if (options.checkpoint) {
        const draw = options.firstScene && options.checkpoint.step === target
          ? firstScene(options.firstScene, target, signal).catch(() => undefined) : undefined;
        const receipt = await session.restore(options.checkpoint, target, readFrames, { signal, history: options.history, expectedFrameId: options.expectedFrameId, compareCommits });
        restoredFrom = options.checkpoint.step;
        if (draw) {
          const render = await draw;
          if (!render || receipt.step !== target || render.frame.iteration !== receipt.iteration
            || render.frame.renderSerial !== receipt.renderSerial || render.image.geometry.epoch !== receipt.geometryEpoch)
            throw Error('Restored first draw unavailable');
          return { event: receipt, restoredFrom, render };
        }
        if (target === restoredFrom) return { event: receipt, restoredFrom };
        await session.send('resume');
      } else await session.prepare(header, target, target, readFrames, { candidate: !!comparison, signal, single: options.single, compareCommits });
      const resultEvent = await settled;
      const event = resultEvent.kind === 'parked' ? { ...resultEvent, sourceEnd: resultEvent.step === steps } : resultEvent;
      const result = comparison?.report(target, event.kind === 'parked' ? event.step : undefined);
      if (result?.passed) await flush();
      return { event, ...(restoredFrom === undefined ? {} : { restoredFrom }),
        ...(result && { comparison: result }) };
    } catch (error) {
      if (checkpointRejection) return { event: checkpointRejection };
      if (options.checkpoint && restoredFrom === undefined && error instanceof PlaytestCommandRejected)
        return { event: { kind: 'rejected', command: 'restore-checkpoint', reason: error.message } };
      throw error;
    } finally {
      dispose();
      operation.abort();
    }
  },

  async parkedScene(runId: string, step: number, query: SceneQuery) {
    await session.confirmParkedDraw(step);
    return readScene(runId, step, query);
  },

  async observeInitial(runId: string, initial: PlaytestState, point?: GameProbeInput['hit'], field?: string, query?: SceneQuery) {
    const current = session, active = runner;
    const check = async (mode: 'idle' | 'viewing') => {
      const state = await current.send('describe');
      if (current !== session || active !== runner || !state.controlled || state.mode !== mode || state.step !== 0)
        throw Error('Initial observation position changed');
    };
    await check('idle');
    const event = await current.view(0, initial.store, initial.native);
    await check('viewing');
    const sample = point ? await sampleHit(runId, 0, point, field, query) : { image: await sampleScreenshot(runId, 0, event) };
    await check('viewing');
    return { event, ...sample };
  },

  async hit(runId: string, step: number, point: { x: number; y: number }, field?: string, query?: SceneQuery) {
    await session.confirmParkedDraw(step);
    const { hit, ...sample } = await sampleHit(runId, step, point, field, query);
    return { ...hit, ...sample };
  },

  async screenshot(runId: string, step: number) {
    return sampleScreenshot(runId, step, await session.confirmParkedDraw(step));
  },

  async close() {
    if (recorder) await recorder.end('cancelled');
    session?.close();
    write = undefined;
    manualStep = undefined;
    await runner?.dispose();
  },
};

Object.assign(globalThis, { godotPlaytestCLI: playtestCLI });
