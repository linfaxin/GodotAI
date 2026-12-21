import { factsFromRuntimeSummary, isRuntimeSummary, sessionExitReason, type RuntimeSummary } from '../../session-facts.js';
import {validPlaytestInputMap} from '../../playtest/input-lifecycle.js';
import {PLAYTEST_CHANNEL} from '../../playtest/game.js';
import {readParkedDrawProof, validParkedProbeStep, type ParkedDrawProof} from './worker-parked-probe.js';
import {isScriptDiagnosticWatermark, readScriptDiagnostic, SCRIPT_DIAGNOSTICS_VERSION, type ScriptDiagnosticWatermark} from './worker-script-diagnostics.js';
import { isPreviewDiagnostic, isProjectData, previewDiagnostic, type PreviewDiagnostic,type BrowserArtifact } from '../protocol.js';
import { WORKER_PROTOCOL, isWorkerEnvelope, prepareWorkerRunConfiguration, sameWorkerRun, type WorkerRunIdentity, type WorkerRunConfiguration } from './worker-protocol.js';
import { WorkerSessionLease, WorkerExitLedger, WorkerHeartbeat, boundedWorkerCleanup, canSettleEmptyRuntimeFailureCapture,
  type WorkerEngineOutcome } from './worker-session.js';
import { fetchVerifiedAsset, loadVerifiedRuntimeWorker, type VerifiedRelease } from '../verified-loader.js';
import { createPresentationHost, presentationPixelRatio, type CanvasGeometry } from './worker-presentation.js';
import { createInputHost } from './worker-dom-host.js';
import { WorkerAudioHost } from './worker-audio-host.js';
import { createWorkerBrowserHost } from './worker-browser.js';
import { createWorkerXRHost } from './worker-xr-host.js';
import { WorkerProjectCommandCredits,workerProjectCommandBytes } from './worker-project-channel.js';
import {assertArtifactSet,artifactSetTransfers} from '../../artifact-set.js';
import {assertArtifactSetTarget} from '../artifact-input.js';
import {createInteractionResultSender, INTERACTION_VERSION, interactionNow, isCapturedFrame, readGesture, readInputEvidence, undispatched,
  validInteractionId, validInteractionSequence, type CapturedFrame, type InteractionError} from './worker-interaction.js';
import {
  RUNTIME_OBSERVATION_VERSION, observationError, supportsWorkerObservation,
} from './worker-runtime-observation.js';
import {createRuntimeObservationRelay, readRuntimeObservationRequest} from './worker-runtime-observation-transport.js';
import {RUNTIME_WRITE_VERSION, supportsWorkerRuntimeWrite} from './worker-runtime-write.js';
import {createRuntimeAccessRelay, readAccessId, runtimeAccessFamily} from './worker-runtime-access-transport.js';
import {RUNTIME_PROPERTIES_VERSION, supportsWorkerRuntimeProperties} from './worker-runtime-properties.js';
import {RUNTIME_CALL_VERSION, supportsWorkerRuntimeCall} from './worker-runtime-call.js';

import {GAME_PROBE_VERSION, gameProbeError, readGameProbeRequest, readGameProbeSequence, readGameProbeWireResult, supportsGameProbe} from './worker-game-probe.js';
import {INPUT_SCRIPT_VERSION, matchesInputScript, noInputScript, readInputScriptKey, readInputScriptRequest,
  readInputScriptTerminal, supportsInputScript, type InputScriptKey, type InputScriptRequest,
  type InputScriptTerminal} from './worker-input-script.js';

export interface WorkerPreviewHostOptions {
  canvas: HTMLCanvasElement;
  /** App policy may verify a mirrored release before any runtime resource loads. */
    verifyRelease?(release: VerifiedRelease, manifest: unknown, signal: AbortSignal,artifact?:BrowserArtifact): Promise<void>;
  onSnapshot?(snapshot: Readonly<Record<string, unknown>>): void;
}

/** One iframe owns exactly one Worker run. Revocation is independent of channel
 * FIFO, and hard termination does not depend on cooperative native shutdown. */
export function startWorkerPreviewHost(identity: WorkerRunIdentity, editorPort: MessagePort, options: WorkerPreviewHostOptions) {
  const lease = new WorkerSessionLease(), loaderAbort = new AbortController(), ledger = new WorkerExitLedger(identity);
  const heartbeat = new WorkerHeartbeat(performance.now());
  let started = false, ending = false, finalized = false, running = false;
  let managedClose = false;
  let interactionReady = false;
  let observationReady = false;
  let scriptDiagnosticsReady = false;
  let runtimeWriteReady = false;
  let runtimePropertiesReady = false;
  let runtimeCallReady = false;
  let gameProbeReady = false;
  let inputScriptReleaseId = '';
  let inputScriptReady = false;
  let lastInputScriptSequence = 0;
  let inputScript: InputScriptRequest | undefined;
  let inputScriptCancelled = false;
  let lastProbeSequence = 0;
  let probe: (NonNullable<ReturnType<typeof readGameProbeRequest>> & {minGeometryEpoch: number; parkedStep?:number}) | undefined;
  let captureRequest: string | undefined, inputOperation: string | undefined;
  let configuration: Readonly<WorkerRunConfiguration> | undefined;
  let playtestInputGeneration:number|undefined;
  let pendingTrial:{request:number;step:number}|undefined;
  let runtime: Awaited<ReturnType<typeof loadVerifiedRuntimeWorker>> | undefined;
  let control: MessagePort | undefined, data: MessagePort | undefined;
  let presentation: ReturnType<typeof createPresentationHost> | undefined;
  let input: ReturnType<typeof createInputHost> | undefined, browser: ReturnType<typeof createWorkerBrowserHost> | undefined;
  let inputCleanup:Promise<void>|undefined;
  let audio: WorkerAudioHost | undefined;
  let xr: ReturnType<typeof createWorkerXRHost> | undefined, xrCleanup: Promise<void> | undefined;
  let workletUrl: string | undefined;
  let stopTimeoutMs = 1800, cleanupTimeoutMs = 900, stopTimer: ReturnType<typeof setTimeout> | undefined;
  let workerClosing = false, cleanupDeadline = Infinity;
  let observer: ResizeObserver | undefined, geometryEpoch = 0;
  let diagnostic: PreviewDiagnostic | undefined, memory: unknown = null, workerState = 'uncreated';
  let projectRuntime: 'godot' | 'react' | null = null, dataSequence = 0;
  const pendingData = new Set<number>();
  const pendingCleanupData = new Set<number>();
  const pendingPresentationData = new Set<number>();
  let projectCommands:WorkerProjectCommandCredits|undefined;
  const workerErrors: string[] = [], glErrors: string[] = [];
  let snapshot: Readonly<Record<string, unknown>>;
  let terminalReport: Readonly<Record<string, unknown>> | undefined;
  let cleanupFault: unknown;
  let runtimeSummary: RuntimeSummary | undefined;
  let runtimeFailure: PreviewDiagnostic | null | undefined;
  let scriptDiagnostics: ScriptDiagnosticWatermark | undefined;
  const disposeSafely = (action: () => void) => { try { action(); } catch (error) { cleanupFault ??= error; } };
  const closeInput=()=>{
    if(inputCleanup||!input)return;
    try{inputCleanup=Promise.resolve(input.dispose());}catch(error){cleanupFault??=error;inputCleanup=Promise.reject(error);}
    void inputCleanup.catch(error=>{cleanupFault??=error;});
  };
  const closeXR = () => {
    if(xrCleanup || !xr)return;
    try { xrCleanup=xr.dispose(); } catch(error){cleanupFault??=error;xrCleanup=Promise.reject(error);}
    void xrCleanup.catch(error=>{cleanupFault??=error;});
  };
  const ownedPorts = new Set<MessagePort>();
  const post = (fields: object, transfer: Transferable[] = []) => {
    if (!finalized) editorPort.postMessage({ ...identity, protocolVersion: WORKER_PROTOCOL, ...fields }, transfer);
  };
  const sendInteractionResult = createInteractionResultSender(post, fail);
  function postCapture(requestId: string, frame: CapturedFrame | undefined, error: InteractionError | undefined) {
    sendInteractionResult({type: 'capture-result', requestId, frame, error},
      {error: error ?? 'capture_failed'}, frame ? [frame.bytes] : []);
  }
  function postProbe(requestId: string, result: NonNullable<ReturnType<typeof readGameProbeWireResult>>, parkedDraw?: ParkedDrawProof) {
    const image = result.ok ? result.result.image : null;
    sendInteractionResult({type: 'game-probe-result', requestId, result, ...(parkedDraw && {firstParkedDraw: parkedDraw})},
      {result: result.ok ? gameProbeError('probe_failed', 'dispatch_failed') : result}, image ? [image.bytes] : []);
  }
  const toWorker = (fields: object) => control?.postMessage({ ...identity, protocolVersion: WORKER_PROTOCOL, ...fields });
  function postInputScript(key: InputScriptKey, terminal: InputScriptTerminal) {
    try { post({type: 'input-script-terminal', releaseId: key.releaseId, requestId: key.requestId, sequence: key.sequence, terminal}); }
    catch (error) { fail(error); }
  }
  function cancelInputScript(hidden = false) {
    if (!inputScript || !control || inputScriptCancelled) return;
    const {releaseId, requestId, sequence} = inputScript;
    inputScriptCancelled = true;
    try { toWorker({type: 'input-script-cancel', releaseId, requestId, sequence, hidden}); }
    catch { /* The original execution and drain deadlines still apply. */ }
  }
  function receiveInputScript(message: Record<string, unknown>) {
    const key = readInputScriptKey(message, identity.runId, inputScriptReleaseId);
    if (!key) return;
    if (message.type === 'input-script-cancel') {
      if (inputScript && matchesInputScript(inputScript, key)) cancelInputScript();
      return;
    }
    if (key.sequence <= lastInputScriptSequence) return;
    lastInputScriptSequence = key.sequence;
    const request = readInputScriptRequest(message, key);
    const reason = !request ? 'invalid_input' : !lease.active ? 'run_ended' : !running ? 'not_ready' :
      !inputScriptReady ? 'unsupported' : document.hidden ? 'hidden' :
      request.deadline <= interactionNow() ? 'timeout' : inputScript ? 'busy' : undefined;
    if (reason || !request || !control) {
      postInputScript(key, noInputScript('host', reason ?? 'dispatch_failed'));
      return;
    }
    try {
      toWorker({type: 'input-script-request', ...request});
      inputScript = request;
      inputScriptCancelled = false;
    } catch { postInputScript(key, noInputScript('host', 'dispatch_failed')); }
  }
  const toData = (fields: object, optional = false): boolean => {
    const packet=fields as {type?:string;state?:{requestId?:unknown}};
    const cleanup=managedClose&&ending&&(['host-command-receipt','present-ack'].includes(packet.type??'')||(packet.type==='host-state'&&packet.state?.requestId!==undefined));
    if ((!lease.active&&!cleanup) || !data || finalized) return false;
    const pending=cleanup?pendingCleanupData.size:pendingData.size-pendingCleanupData.size;
    if (pending >= (configuration?.budgets.maxInputEvents ?? 1024)) {
      if (!optional) workerFailure(Error(cleanup?'E_WORKER_CLEANUP_BACKPRESSURE':'E_WORKER_INPUT_BACKPRESSURE'));
      return false;
    }
    const sequence = ++dataSequence; pendingData.add(sequence);if(cleanup)pendingCleanupData.add(sequence);
    const type=(fields as {type?:unknown}).type;if(type==='geometry'||type==='present-ack')pendingPresentationData.add(sequence);
    try{data.postMessage({ ...identity, protocolVersion: WORKER_PROTOCOL, dataSequence: sequence, ...fields });}
    catch(error){pendingData.delete(sequence);pendingCleanupData.delete(sequence);pendingPresentationData.delete(sequence);throw error;}
    return true;
  };
  // Both relays bound their own credits independently of input and rendering.
  const postRuntimeData = (packet: object): number | undefined => {
    if (!lease.active || !data || finalized) return;
    const sequence = ++dataSequence;
    data.postMessage({...identity, protocolVersion: WORKER_PROTOCOL, dataSequence: sequence, ...packet});
    return sequence;
  };
  const observation = createRuntimeObservationRelay(postRuntimeData,
    response => post({type: 'runtime-observation-result', ...response}),
  );
  const runtimeAccess = createRuntimeAccessRelay(postRuntimeData, response => {
    const {family, sequence, ...payload} = response;
    post(family === 'write' ? {type: 'runtime-write-result', ...payload, writeSequence: sequence} :
      {type: 'runtime-' + family + '-result', ...payload, accessSequence: sequence});
  });
  function publish(): void {
    snapshot = Object.freeze({ schemaVersion: 1, ...identity, executionBackend: 'worker', presentationBackend: configuration?.presentationBackend ?? null,
      workerState, runtime: projectRuntime, runConfiguration: configuration ?? null, closing: ending, memory,
      workerErrors: [...workerErrors], glErrors: [...glErrors], errorObservationScope: 'engine-logs-and-worker-events',
      audio: audio?.snapshot() ?? null, presentationHost: presentation?.stats?.() ?? null,
      projectCommands:projectCommands?.snapshot()??null,
      xr: xr?.snapshot() ?? null, exit: terminalReport ?? ledger.report ?? null });
    try { options.onSnapshot?.(snapshot); } catch { /* Observers do not own lifecycle control. */ }
  }
  function geometry(refresh = false): CanvasGeometry {
    const rect = (options.canvas.parentElement ?? options.canvas).getBoundingClientRect();
    const dpr = presentationPixelRatio(devicePixelRatio, configuration?.budgets.maxDpr);
    const current = presentation?.geometry;
    if (refresh && current && current.width === rect.width && current.height === rect.height &&
        current.left === rect.left && current.top === rect.top && current.dpr === dpr) return current;
    return { width: Math.max(0, rect.width), height: Math.max(0, rect.height), left: rect.left, top: rect.top, dpr, epoch: geometryEpoch + 1 };
  }
  function applyGeometry(next: CanvasGeometry): boolean {
    if (!presentation) return false;
    try {
      if (!presentation.resize(next)) return false;
      geometryEpoch = next.epoch;
      input?.resize(next);
      return toData({type: 'geometry', geometry: next});
    }
    catch (error) { fail(error); return false; }
  }
  const resize = () => { if (lease.active && presentation && !xr?.active) applyGeometry(geometry()); };
  function refreshInteractionGeometry(): boolean {
    if (!lease.active || !data || !presentation || xr?.active) return false;
    const next = geometry(true);
    const changed = next.epoch !== presentation.geometry.epoch;
    // A resize publishes a screen state and a geometry packet before the interaction.
    const required = changed ? (input ? 3 : 2) : 1;
    if (pendingData.size + required > (configuration?.budgets.maxInputEvents ?? 1024)) return false;
    if (changed && !applyGeometry(next)) return false;
    return lease.active;
  }
  function fail(error: unknown): void {
    if (finalized || ending) return;
    diagnostic = previewDiagnostic(error);
    stop('runtime-failed', diagnostic.message);
  }
  function workerFailure(error: unknown): void {
    if(finalized)return;
    const observed=previewDiagnostic(error);diagnostic??=observed;
    if(workerErrors.length<64)workerErrors.push(observed.message);
    // Retain unexpected shutdown failures even after actions were revoked.
    fail(error);
  }
  async function finalize(outcome: WorkerEngineOutcome, terminationDetail?: string): Promise<void> {
    if (finalized) return;
    // Mark finalization before awaits. Multiple native/errors/deadline paths
    // cannot create a second cleanup or adoption window.
    finalized = true; ending = true; running = false; lease.cancel(); heartbeat.close();
    observation.dispose();
    runtimeAccess.dispose();
    projectCommands?.clear();
    pendingData.clear();pendingCleanupData.clear();pendingPresentationData.clear();
    clearTimeout(stopTimer); clearInterval(watchdog); observer?.disconnect();
    removeEventListener('resize', resize); removeEventListener('visibilitychange', visibility);
    removeEventListener('pagehide', pagehide);
    loaderAbort.abort(new DOMException('Worker host closed', 'AbortError'));
    disposeSafely(()=>audio?.mute()); closeInput(); disposeSafely(()=>browser?.dispose()); disposeSafely(()=>presentation?.dispose());
    closeXR();
    if (runtime) { disposeSafely(()=>runtime!.dispose()); runtime = undefined; workerState = outcome.kind === 'native-exit' ? 'native-exited' : 'terminated'; }
    else workerState = 'uncreated';
    ledger.recordEngine(outcome); publish();
    const cleanup = await boundedWorkerCleanup(async () => {
      try {
        const results=await Promise.allSettled([outcome.kind === 'native-exit' && outcome.code === 0 ? audio?.close() : audio?.forceClose(), xrCleanup,inputCleanup]);
        const rejected=results.find((result):result is PromiseRejectedResult=>result.status==='rejected');
        if(cleanupFault)throw cleanupFault;if(rejected)throw rejected.reason;
      }
      finally {
        for (const port of ownedPorts) { port.onmessage = null; port.close(); } ownedPorts.clear();
        if (workletUrl) { URL.revokeObjectURL(workletUrl); workletUrl = undefined; }
      }
    }, Math.max(1, Math.min(cleanupTimeoutMs, cleanupDeadline - performance.now())));
    // Closing MessagePorts/Blob URLs remains safe when audio close timed out.
    for (const port of ownedPorts) { port.onmessage = null; port.close(); } ownedPorts.clear();
    if (workletUrl) { URL.revokeObjectURL(workletUrl); workletUrl = undefined; }
    const outcomeReport = ledger.recordCleanup(cleanup)!;
    const sessionFacts = factsFromRuntimeSummary(runtimeSummary, {
      ...(outcome.kind === 'native-exit' ? { nativeExit: {code:outcome.code} } : {}),
      forcedTerminationIssued: outcome.kind === 'terminate-issued',
      ...(diagnostic ? {failure: {kind:'runtime',message:diagnostic.message,...(diagnostic.stack?{stack:diagnostic.stack}:{})}} : outcome.kind==='startup-failed'||outcome.kind==='runtime-failed'||outcome.kind==='host-lost' ? {failure:{kind:'runtime',message:outcome.detail??outcome.kind}} : {}),
      hostCleanup: cleanup.status,
    });
    const report = { ...outcomeReport, reason: sessionExitReason(sessionFacts), sessionFacts,
      ...(terminationDetail ? { detail: terminationDetail } : {}) };
    const reported = runtimeFailure ?? diagnostic;
    terminalReport = report; publish();
    editorPort.postMessage({ ...identity, protocolVersion: WORKER_PROTOCOL, type: 'exit-report', ...report,
      ...(reported ? {diagnostic: reported} : {}),
      ...(scriptDiagnostics ? {scriptDiagnostics} : {}),
      ...(runtimeFailure !== undefined ? {runtimeFailureCapture: runtimeFailure ? 'observed' : 'settled_empty'} : {}) });
    editorPort.onmessage = null; editorPort.close();
  }
  function terminate(failure?: string, terminationDetail?: string): void {
    if (finalized) return;
    const existed = !!runtime;
    if (runtime) { runtime.worker.terminate(); workerState = 'terminated'; }
    if (failure && !diagnostic) diagnostic = previewDiagnostic(failure);
    void finalize(existed ? { kind: 'terminate-issued' } : { kind: 'startup-failed', detail: failure }, terminationDetail);
  }
  function stop(cause = 'stopped', detail?: string): void {
    if (ending || finalized) return;
    ending = true; lease.cancel(); heartbeat.close(); disposeSafely(()=>audio?.mute());
    disposeSafely(()=>observation.stop());
    disposeSafely(()=>runtimeAccess.stop());
    if (runtime) {
      const budget = stopTimeoutMs + cleanupTimeoutMs;
      // A native exit can be delivered before an overdue timer runs.
      cleanupDeadline = performance.now() + budget;
      const expire = (ms: number) => terminate(detail, `Worker did not exit within ${ms} ms`);
      stopTimer = setTimeout(() => {
        // Managed shutdown drains host resources before native exit. Share the
        // remaining cleanup time only after the Worker has acknowledged closing.
        if (!managedClose || !workerClosing || cause !== 'stopped' || diagnostic) return expire(stopTimeoutMs);
        const remaining = cleanupDeadline - performance.now();
        if (remaining <= 0) return expire(budget);
        stopTimer = setTimeout(() => expire(budget), remaining);
      }, stopTimeoutMs);
    }
    // Browser requests cease at the fence; audio is muted synchronously before
    // asking the Worker to quit. stop() also flushes the old audio epoch.
    if(managedClose){disposeSafely(()=>input?.beginDrain?.());disposeSafely(()=>browser?.beginDrain?.());disposeSafely(()=>audio?.beginDrain());}
    else {closeInput();disposeSafely(()=>browser?.dispose());disposeSafely(()=>presentation?.dispose());}
    observer?.disconnect();
    closeXR();
    if(!managedClose)void audio?.stop().catch(() => {});
    publish();
    if (!runtime) { loaderAbort.abort(new DOMException('Stopped', 'AbortError')); void finalize({ kind: 'startup-failed', detail: detail ?? cause }); return; }
    try { toWorker({ type: 'stop', cause, detail }); }
    catch { terminate(detail, 'Failed to send stop to Worker'); }
  }
  const watchdog = setInterval(() => {
    if (!ending && running && heartbeat.timedOut(performance.now(), 5000)) stop('unresponsive', 'Worker heartbeat stopped');
  }, 250);
  function visibility(): void {
    if (!lease.active) return;
    if (document.hidden) { heartbeat.suspend(); cancelInputScript(true); }
    else {
      const resumeEpoch = heartbeat.beginResume(performance.now());
      post({ type: 'visibility', visible: true, resumeEpoch }); toWorker({ type: 'resume', resumeEpoch });
    }
    toData({ type: 'host-state', state: { type: 'dom-state', visible: !document.hidden } });
  }
  function pagehide(): void { audio?.mute(); runtime?.worker.terminate(); workerState = runtime ? 'terminated' : 'uncreated'; stop('host-pagehide'); }
  addEventListener('pagehide', pagehide); addEventListener('visibilitychange', visibility); addEventListener('resize', resize);
  editorPort.onmessage = event => {
    const raw = event.data;
    if (!isWorkerEnvelope(raw) || !sameWorkerRun(raw, identity)) return;
    const m: any = raw;
    if (m.type === 'stop') { stop(m.cause, m.detail); return; }
    if (m.type === 'editor-focus' && typeof m.focused==='boolean') { input?.editorFocus(m.focused); return; }
    if (m.type === 'input-script-request' || m.type === 'input-script-cancel') { receiveInputScript(raw); return; }
    if(m.type==='project-receipt'&&Number.isSafeInteger(m.projectSequence)){if(!finalized)toWorker({type:'project-receipt',projectSequence:m.projectSequence});return;}
    if (m.type === 'runtime-observation-request' && validInteractionId(m.requestId)) {
      const request = readRuntimeObservationRequest(m);
      if (!request || !lease.active || !running || !observationReady) {
        const error = !request ? 'invalid_input' : !lease.active ? 'run_ended' : !running ? 'not_ready' : 'unsupported';
        post({type: 'runtime-observation-result', requestId: m.requestId, result: observationError(error)});
      } else observation.request(request);
      return;
    }
    if (m.type === 'runtime-observation-cancel' && validInteractionId(m.requestId)) {
      observation.cancel(m.requestId);
      return;
    }
    const family = runtimeAccessFamily(m.type);
    if (family && !m.type.endsWith('-result')) {
      const id = readAccessId(family, m, identity.runId);
      if (id && m.type.endsWith('-cancel')) runtimeAccess.cancel(id);
      else if (id) runtimeAccess.request(id, m, !lease.active ? 'run_ended' : !running ? 'not_ready' :
        !(family === 'write' ? runtimeWriteReady : family === 'method' ? runtimeCallReady : runtimePropertiesReady) ? 'unsupported' : undefined);
      return;
    }
    if (m.type === 'game-probe-cancel' && probe && m.requestId === probe.requestId) {
      const packet = {type: m.type, requestId: probe.requestId};
      try {
        if (probe.parkedStep !== undefined) toWorker(packet);
        else toData(packet, true);
      } catch { /* Original deadline remains active. */ }
      return;
    }
    if (m.type === 'game-probe-request') {
      const sequence = readGameProbeSequence(m.requestId, identity.runId);
      if (sequence === undefined || sequence <= lastProbeSequence) return;
      lastProbeSequence = sequence;
      const request = readGameProbeRequest(m);
      const parkedStep = m.firstParkedStep;
      const failProbe = (code: Parameters<typeof gameProbeError>[0]) =>
        postProbe(m.requestId, gameProbeError(code));
      if (!request || parkedStep !== undefined && (!request.query.screenshot || !validParkedProbeStep(parkedStep))) { failProbe('invalid_input'); return; }
      if (!lease.active) { failProbe('run_ended'); return; }
      if (!running) { failProbe('not_ready'); return; }
      if (!gameProbeReady) { failProbe('unsupported'); return; }
      if (request.deadline <= interactionNow()) { failProbe('timeout'); return; }
      if (probe || request.query.screenshot && captureRequest) { failProbe('busy'); return; }
      if (request.query.screenshot && (xr?.active || document.hidden)) { failProbe('not_ready'); return; }
      if (request.query.screenshot && !refreshInteractionGeometry()) { failProbe('busy'); return; }
      const minGeometryEpoch = request.query.screenshot ? geometryEpoch : 0;
      const packet = {type: m.type, ...request, minGeometryEpoch, firstParkedStep: parkedStep};
      try {
        // Arm the first-draw probe ahead of the replay command on the same port.
        if (parkedStep !== undefined) toWorker(packet);
        else if (!toData(packet, true)) { failProbe('busy'); return; }
        probe = {...request, minGeometryEpoch, parkedStep};
      } catch { failProbe('probe_failed'); return; }
      return;
    }
    if (m.type === 'capture-request' && validInteractionId(m.requestId)) {
      if (captureRequest === m.requestId) return;
      const requestId = m.requestId;
      const error = !lease.active ? 'run_ended' : !interactionReady ? 'unsupported' :
        xr?.active || document.hidden ? 'not_ready' : captureRequest || probe?.query.screenshot ? 'busy' :
        !Number.isFinite(m.deadline) || m.deadline <= interactionNow() ? 'timeout' : undefined;
      if (error) { postCapture(requestId, undefined, error); return; }
      if (!refreshInteractionGeometry()) { postCapture(requestId, undefined, 'busy'); return; }
      try {
        if (toData({type: m.type, requestId, deadline: m.deadline}, true)) { captureRequest = requestId; return; }
      } catch { /* A failed send has no Worker side effects. */ }
      postCapture(requestId, undefined, 'busy');
      return;
    }
    if (m.type === 'capture-cancel' && captureRequest && m.requestId === captureRequest) {
      try { toData({type: m.type, requestId: captureRequest}, true); } catch { /* Worker deadline releases the request. */ }
      return;
    }
    if (m.type === 'input-request' && validInteractionId(m.operationId)) {
      const operationId = m.operationId, gesture = readGesture(m.gesture);
      const reason = !lease.active ? 'run_ended' : !interactionReady || xr?.active || document.hidden ||
        !gesture || !validInteractionSequence(m.sequence) ? 'not_ready' :
        !Number.isFinite(m.deadline) || m.deadline <= interactionNow() ? 'expired' :
        inputOperation ? 'busy' :
        input?.conflictsWithGesture(gesture) ? 'input_conflict' : undefined;
      if (reason) { post({type: 'input-result', operationId, evidence: undispatched(reason)}); return; }
      if (gesture?.kind === 'primary_click') {
        const rejection = !refreshInteractionGeometry() ? 'busy' :
          gesture.geometryEpoch !== presentation?.geometry.epoch ? 'geometry_conflict' : undefined;
        if (rejection) { post({type: 'input-result', operationId, evidence: undispatched(rejection)}); return; }
      }
      try {
        if (toData({type: m.type, operationId, gesture, sequence: m.sequence, deadline: m.deadline}, true)) {
          inputOperation = operationId;
          return;
        }
      } catch { /* A failed send has no Worker side effects. */ }
      post({type: 'input-result', operationId, evidence: undispatched('busy')});
      return;
    }
    if (!lease.active) return;
    if (m.type === 'project-command' && running && isProjectData(m.data)) {
      if(!projectCommands?.reserve(m.commandSequence,workerProjectCommandBytes(m.data))){fail(Error('E_WORKER_PROJECT_COMMAND_BACKPRESSURE'));return;}
      if(m.data.channel===PLAYTEST_CHANNEL && (m.data.command==='record'||m.data.command==='takeover')
        && m.data.manual!==true && typeof m.data.request==='number') input?.physicalInput?.begin(m.data.request);
      if(m.data.channel===PLAYTEST_CHANNEL && m.data.command==='trial' && !pendingTrial &&
        playtestInputGeneration===undefined && typeof m.data.request==='number' && typeof m.data.step==='number')
        pendingTrial={request:m.data.request,step:m.data.step};
      try{toWorker({type:'project-command',commandSequence:m.commandSequence,data:m.data});publish();}catch(error){projectCommands.release(m.commandSequence);fail(error);}return;
    }
    if (m.type !== 'run' || started) return;
    started = true; void boot(m);
  };
  editorPort.start(); post({ type: 'connected' }); publish();
  async function boot(message: any): Promise<void> {
    try {
      const frozen = await prepareWorkerRunConfiguration(message.configuration); lease.assertActive();
      configuration = frozen.configuration;
      projectCommands=new WorkerProjectCommandCredits(configuration.budgets.maxProjectEvents!,configuration.budgets.maxProjectBytes!);
      projectRuntime = message.artifact?.manifest?.runtime === 'godot' ? 'godot' : message.artifact?.manifest?.runtime === 'react' ? 'react' : null;
      if (frozen.hash !== identity.runConfigurationHash) throw Error('E_WORKER_CONFIGURATION_HASH');
      const release = message.release as VerifiedRelease;
      inputScriptReleaseId = release.releaseId;
      managedClose=release.runtimeAbi?.lifecycle===1||release.execution?.lifecycleAbi===1;
      if (!release.runtimeAbi || !release.runtimeWorker || !release.runtimeAudioWorklet) throw Error('E_WORKER_RELEASE_ABI');
      if (release.runtimeAbi.host !== configuration.hostAbiVersion || release.runtimeAbi.audio !== configuration.audioAbiVersion || release.runtimeAbi.presentation !== configuration.presentationAbiVersion) throw Error('E_WORKER_RELEASE_ABI');
      if (!message.artifact?.artifactSet&&(!(message.artifact?.pack instanceof Uint8Array) || !message.artifact.pack.byteLength || message.artifact.pack.byteLength > 64 * 1024 * 1024)) throw Error('E_ARTIFACT_PACK');
      const artifactSet=message.artifact?.artifactSet?await assertArtifactSet(message.artifact.artifactSet):undefined;
      if(artifactSet)assertArtifactSetTarget(artifactSet,release);
      lease.assertActive();
      stopTimeoutMs = Number.isFinite(message.stopTimeoutMs) ? Math.max(1, Math.min(10000, message.stopTimeoutMs)) : 2500;
      cleanupTimeoutMs = Number.isFinite(message.cleanupTimeoutMs) ? Math.max(1, Math.min(configuration.budgets.cleanupTimeoutMs, message.cleanupTimeoutMs)) : Math.max(1, configuration.budgets.cleanupTimeoutMs);
      if (options.verifyRelease) { await options.verifyRelease(release, message.artifact.manifest, loaderAbort.signal,message.artifact); lease.assertActive(); }
      const worklet = await fetchVerifiedAsset(release.runtimeAudioWorklet, { signal: loaderAbort.signal, maxBytes: release.maxAssetBytes, cachePolicy: release.cachePolicy }); lease.assertActive();
      workletUrl = URL.createObjectURL(new Blob([worklet.slice().buffer], { type: 'text/javascript' }));
      const verification = configuration.playtestPurpose === 'verify';
      runtime = await lease.retain(loadVerifiedRuntimeWorker(release.runtimeWorker, { signal: loaderAbort.signal,
        maxBytes: release.maxAssetBytes, allowedOrigins: release.allowedOrigins, cachePolicy: release.cachePolicy }),
        resource => resource.dispose()); lease.assertActive();
      workerState = 'created';
      const channels = Array.from({ length: 6 }, () => new MessageChannel());
      for (const channel of channels) { ownedPorts.add(channel.port1); ownedPorts.add(channel.port2); }
      control = channels[0].port1; data = channels[1].port1;
      const initial = geometry();
      geometryEpoch = initial.epoch;
      presentation = createPresentationHost({ runId: identity.runId, canvas: options.canvas, geometry: initial, mode: configuration.presentationBackend,
        limits: { maxDimension: configuration.budgets.maxCanvasDimension, maxPixels: configuration.budgets.maxCanvasPixels, maxAggregateBytes: configuration.budgets.maxPresentationBytes },
        sendAck: ack => toData(ack), onFatal: fail,benchmarkTimings:configuration.budgets.benchmarkTimingSamples>0 });
      audio = new WorkerAudioHost(channels[2].port1, channels[3].port1, { runId: identity.runId, audioEpoch: 1, workletUrl, silent: verification,
        limits: { sampleBytes: configuration.budgets.audioSampleBytes, pcmBytes: configuration.budgets.audioPcmBytes }, timeoutMs: configuration.budgets.hostSetupTimeoutMs, onError: fail });
      browser = createWorkerBrowserHost({ port: channels[4].port1, allowConnections: !verification, onError: fail });
      xr = createWorkerXRHost(channels[5].port1, { identity, allowSessions: !verification, buttonRoot: options.canvas.parentElement ?? undefined,
        limits: { maxPixels: configuration.budgets.maxCanvasPixels, maxDimension: configuration.budgets.maxCanvasDimension,
          maxBytes: configuration.budgets.maxPresentationBytes, setupTimeoutMs: configuration.budgets.hostSetupTimeoutMs },
        onGesture: () => { if(lease.active)void audio?.resumeFromGesture().catch(fail); },
        onActiveChange: active => { if (!lease.active) return; if (!active) resize(); publish(); }, onError: fail });
      if(configuration.playtestPurpose)playtestInputGeneration=0;
      if (!verification) input = createInputHost({ canvas: options.canvas, geometry: initial, sendInput: packet => {
        if(playtestInputGeneration===0)return;
        toData({ type: 'input', packet,...(playtestInputGeneration===undefined?{}:{playtestInputGeneration}) });
      },
        requestEditorFocus: () => post({type:'editor-focus-request'}),
        sendPhysicalInput: batch => {
          if (playtestInputGeneration===batch.captureId) toData({type:'playtest-input',playtestInputGeneration,batch});
        },
        sendState: state => toData({ type: 'host-state', state }), onGesture: () => { if(lease.active)void audio?.resumeFromGesture().catch(fail); }, onError: fail,benchmarkTimings:configuration.budgets.benchmarkTimingSamples>0 });
      control.onmessage = event => {
        const raw = event.data;
        if (!isWorkerEnvelope(raw) || !sameWorkerRun(raw, identity) || finalized) return;
        const m: any = raw;
        if (m.type === 'input-script-terminal') {
          const key = readInputScriptKey(raw, identity.runId, inputScriptReleaseId);
          if (!inputScript || !matchesInputScript(inputScript, key)) return;
          const terminal = readInputScriptTerminal(raw.terminal, inputScript.command);
          if (terminal && terminal.source !== 'host') {
            const request = inputScript;
            inputScript = undefined;
            postInputScript(request, terminal);
          }
          return;
        }
        if (m.type === 'runtime-observation-result') {
          observation.reply(m);
          return;
        }
        const family = runtimeAccessFamily(m.type);
        if (family && m.type.endsWith('-result')) {
          const id = readAccessId(family, m, identity.runId);
          if (id) runtimeAccess.reply(id, m.result, m.kind);
          return;
        }
        if (m.type === 'input-result' && inputOperation && m.operationId === inputOperation) {
          const evidence = readInputEvidence(m.evidence);
          if (evidence) { inputOperation = undefined; post({type: m.type, operationId: m.operationId, evidence}); }
          return;
        }
        if (m.type === 'game-probe-result' && probe && m.requestId === probe.requestId) {
          const current = probe;
          probe = undefined;
          const result = (!lease.active ? gameProbeError('run_ended') :
            interactionNow() >= current.deadline ? gameProbeError('timeout') :
              readGameProbeWireResult(current.query, m.result, current.minGeometryEpoch)) ??
            gameProbeError('probe_failed', 'invalid_result');
          const proof = result.ok && current.parkedStep !== undefined
            ? readParkedDrawProof(m.firstParkedDraw, current.parkedStep, result.result) : undefined;
          postProbe(current.requestId, result.ok && current.parkedStep !== undefined && !proof
            ? gameProbeError('not_ready', 'parked_draw_unconfirmed') : result, proof);
          return;
        }
        if (m.type === 'capture-result' && captureRequest && m.requestId === captureRequest) {
          captureRequest = undefined;
          const frame = lease.active && isCapturedFrame(m.frame) ? m.frame : undefined;
          postCapture(m.requestId, frame, frame ? undefined : !lease.active ? 'run_ended' :
            ['timeout', 'cancelled', 'busy', 'not_ready', 'run_ended'].includes(m.error) ? m.error : 'capture_failed');
          return;
        }
        if (m.type === 'live-store-result') {
          if (lease.active && running && Number.isSafeInteger(m.request) && m.request > 0) post(m);
          return;
        }
        if(m.type==='project-command-receipt'&&Number.isSafeInteger(m.commandSequence)){
          if(projectCommands?.release(m.commandSequence)){post({type:'project-command-receipt',commandSequence:m.commandSequence});publish();}return;
        }
        if(m.type==='runtime-summary'){
          if(!isRuntimeSummary(m.runtimeSummary)){fail(Error('E_RUNTIME_SUMMARY'));return;}
          runtimeSummary=m.runtimeSummary;return;
        }
        if (m.type === 'worker-closing') {
          workerClosing = true;
          post({type:'worker-closing'}); stop('stopped'); return;
        }
        if (m.type === 'script-diagnostic' && scriptDiagnosticsReady) {
          const entry = readScriptDiagnostic(m.entry);
          if (entry && Number.isSafeInteger(m.omitted) && m.omitted >= 0)
            post({type: 'script-diagnostic', entry, omitted: m.omitted});
          return;
        }
        if (m.type === 'native-exit' && Number.isSafeInteger(m.code)) {
          if(m.runtimeSummary!==undefined&&!isRuntimeSummary(m.runtimeSummary)){fail(Error('E_RUNTIME_SUMMARY'));return;}
          if (scriptDiagnosticsReady && isScriptDiagnosticWatermark(m.scriptDiagnostics))
            scriptDiagnostics = m.scriptDiagnostics;
          if (m.runtimeFailureCapture === 'settled_empty' && runtimeFailure === undefined &&
              !diagnostic && canSettleEmptyRuntimeFailureCapture(m.runtimeSummary, m.code)) runtimeFailure = null;
          runtimeSummary=m.runtimeSummary??runtimeSummary;
          if(runtimeSummary?.failure)diagnostic??={source:'godotjs',message:runtimeSummary.failure.message,...(runtimeSummary.failure.stack?{stack:runtimeSummary.failure.stack}:{})};
          memory = m.memory ?? memory; void finalize({ kind: 'native-exit', code: m.code }); return;
        }
        if (m.type === 'worker-termination-required') { terminate('Native startup cannot be cooperatively cleaned'); return; }
        if (m.type === 'worker-fatal') {
          const incoming = isPreviewDiagnostic(m.diagnostic) ? m.diagnostic : undefined;
          if (m.runtimeFailureCapture === 'observed' && incoming?.source === 'godotjs') runtimeFailure ??= incoming;
          const reported = incoming ?? previewDiagnostic(m.detail);
          diagnostic ??= reported;
          if(workerErrors.length<64)workerErrors.push(reported.message);
          stop('runtime-failed', m.detail); return;
        }
        // Closing revokes actions and project data, but retains bounded native
        // shutdown diagnostics until the genuine exit/termination receipt.
        if (m.type === 'log' && ['log', 'warn', 'error'].includes(m.level) && typeof m.text === 'string' && m.text.length <= 4096) {
          if (/\b(?:WebGL|OpenGL|INVALID_OPERATION|INVALID_FRAMEBUFFER_OPERATION|GL_INVALID)\b/i.test(m.text) && m.level !== 'log' && glErrors.length < 64) glErrors.push(m.text);
          post(m); return;
        }
        if(m.type==='project'){
          if(lease.active&&isProjectData(m.data)&&(!verification||m.data.channel===PLAYTEST_CHANNEL)){
            const message=m.data;
            if(message.channel===PLAYTEST_CHANNEL&&message.kind==='ack'&&(message.command==='record'||message.command==='takeover')&&
              typeof message.captureId==='number'&&Number.isSafeInteger(message.captureId)&&message.captureId>(playtestInputGeneration??0)){
              if (message.manual!==true && typeof message.request==='number' && validPlaytestInputMap(message.inputMap)) {
                playtestInputGeneration=message.captureId;
                if (input?.physicalInput?.activate(message.request,message.captureId,message.inputMap)===false) {
                  fail(Error('E_WORKER_INPUT_BACKPRESSURE'));
                  return;
                }
              } else {
                input?.physicalInput?.retire();
                input?.releaseHeld();
                playtestInputGeneration=message.captureId;
              }
            } else if (message.channel===PLAYTEST_CHANNEL) {
              if(message.kind==='trial-ended')input?.setTrial(false);
              if(pendingTrial && message.command==='trial' && message.request===pendingTrial.request &&
                (message.kind==='ack'||message.kind==='rejected')){
                input?.setTrial(message.kind==='ack' && message.trial===true && message.step===pendingTrial.step &&
                  message.captureId===undefined && playtestInputGeneration===undefined);
                pendingTrial=undefined;
              }
              if (message.kind==='rejected' && typeof message.request==='number') input?.physicalInput?.reject(message.request);
              if (message.kind==='capture-ended' && message.captureId===playtestInputGeneration ||
                message.kind==='ack' && message.command==='end-recording') input?.physicalInput?.retire();
            }
            post(m);
          }
          else if(Number.isSafeInteger(m.projectSequence)&&m.projectSequence>0)toWorker({type:'project-receipt',projectSequence:m.projectSequence});
          return;
        }
        if (!lease.active) return;
        if (m.type === 'worker-heartbeat' || m.type === 'worker-resume-ack') {
          const accepted = m.type === 'worker-resume-ack' ? heartbeat.acknowledgeResume(m, performance.now()) : heartbeat.accept(m, performance.now());
          if (accepted) { memory = m.memory ?? memory; post({ type: 'worker-heartbeat', sequence: m.sequence, resumeEpoch: m.resumeEpoch }); publish(); }
        } else if (m.type === 'worker-metrics') { memory = m.memory; publish(); }
        else if (m.type === 'phase') {
          if (m.phase === 'running') {
            const observationVersion = supportsWorkerObservation(release) ? RUNTIME_OBSERVATION_VERSION : undefined;
            if (m.observationVersion !== observationVersion) {
              fail(Error('E_RUNTIME_OBSERVATION_ABI'));
              return;
            }
            observationReady = observationVersion !== undefined;
            const scriptVersion = configuration!.presentationBackend === 'direct' ? release.runtimeAbi?.scriptDiagnostics : undefined;
            if (m.scriptDiagnosticsVersion !== scriptVersion) { fail(Error('E_SCRIPT_DIAGNOSTICS_ABI')); return; }
            scriptDiagnosticsReady = scriptVersion === SCRIPT_DIAGNOSTICS_VERSION;
            const writeVersion = supportsWorkerRuntimeWrite(release, configuration!.presentationBackend) ? RUNTIME_WRITE_VERSION : undefined;
            if (m.runtimeWriteVersion !== writeVersion) {
              fail(Error('E_RUNTIME_WRITE_ABI'));
              return;
            }
            runtimeWriteReady = writeVersion !== undefined;
            const propertiesVersion = supportsWorkerRuntimeProperties(release, configuration!.presentationBackend) ? RUNTIME_PROPERTIES_VERSION : undefined;
            if (m.runtimePropertiesVersion !== propertiesVersion) {
              fail(Error('E_RUNTIME_PROPERTIES_ABI'));
              return;
            }
            runtimePropertiesReady = propertiesVersion !== undefined;
            const callVersion = supportsWorkerRuntimeCall(release, configuration!.presentationBackend) ? RUNTIME_CALL_VERSION : undefined;
            if (m.runtimeCallVersion !== callVersion) {
              fail(Error('E_RUNTIME_CALL_ABI'));
              return;
            }
            runtimeCallReady = callVersion !== undefined;
            // Startup can block the Worker event loop. Match the Runner's first heartbeat window.
            if (!running) heartbeat.startMonitoring(performance.now());
            running = true; workerState = 'running';
            interactionReady = configuration?.presentationBackend === 'direct' && m.interactionVersion === INTERACTION_VERSION;
            const version = interactionReady && supportsGameProbe(release, configuration!.presentationBackend) ? GAME_PROBE_VERSION : undefined;
            if (m.gameProbeVersion !== version) { fail(Error('E_GAME_PROBE_ABI')); return; }
            gameProbeReady = version !== undefined;
            const inputVersion = supportsInputScript(release, configuration!.presentationBackend, navigator.userAgent) ?
              INPUT_SCRIPT_VERSION : undefined;
            if (m.inputScriptVersion !== inputVersion) { fail(Error('E_INPUT_SCRIPT_ABI')); return; }
            inputScriptReady = inputVersion !== undefined;
          }
          post({type: 'phase', phase: m.phase, ...(interactionReady ? {interactionVersion: INTERACTION_VERSION} : {}),
            ...(m.phase === 'running' && m.liveStoreVersion === 1 ? {liveStoreVersion: 1} : {}),
            ...(scriptDiagnosticsReady ? {scriptDiagnosticsVersion: SCRIPT_DIAGNOSTICS_VERSION} : {}),
            ...(observationReady ? {observationVersion: RUNTIME_OBSERVATION_VERSION} : {}),
            ...(runtimeWriteReady ? {runtimeWriteVersion: RUNTIME_WRITE_VERSION} : {}),
            ...(runtimePropertiesReady ? {runtimePropertiesVersion: RUNTIME_PROPERTIES_VERSION} : {}),
            ...(runtimeCallReady ? {runtimeCallVersion: RUNTIME_CALL_VERSION} : {}),
            ...(gameProbeReady ? {gameProbeVersion: GAME_PROBE_VERSION} : {}),
            ...(inputScriptReady ? {inputScriptVersion: INPUT_SCRIPT_VERSION,
              ...(m.inputScriptDevices === true ? {inputScriptDevices: true} : {}),
              ...(m.inputScriptHoldMilliseconds === true ? {inputScriptHoldMilliseconds: true} : {})} : {})});
          publish();
        }
      };
      data.onmessage = event => {
        const raw = event.data;
        if (!isWorkerEnvelope(raw) || !sameWorkerRun(raw, identity)) { (raw?.bitmap as ImageBitmap | undefined)?.close?.(); return; }
        const m: any = raw;
        if (m.type === 'data-receipt') {
          if (Number.isSafeInteger(m.dataSequence)) {
            observation.receipt(m.dataSequence);
            runtimeAccess.receipt(m.dataSequence);
          }
          pendingCleanupData.delete(m.dataSequence);
          if(Number.isSafeInteger(m.dataSequence)&&pendingData.delete(m.dataSequence)&&pendingPresentationData.delete(m.dataSequence))presentation?.observeWorkerCheckpoint(m.presentationCheckpoint,m.dataSequence);
          return;
        }
        if (!lease.active && !(managedClose&&ending&&!finalized&&['host-command','present-frame'].includes(m.type))) { m.bitmap?.close?.(); return; }
        if (m.type === 'present-frame') presentation?.consume(m);
        else if (m.type === 'host-command') {
          try { if (m.command?.type === 'dom-command') input?.command(m.command); }
          catch (error) { fail(error); }
          finally { toData({ type: 'host-command-receipt', commandSequence: m.commandSequence }); }
        }
      };
      runtime.worker.onerror = event => { event.preventDefault(); workerFailure(event.error ?? event.message); };
      runtime.worker.onmessageerror = () => workerFailure(Error('E_WORKER_MESSAGE_DECODE'));
      control.start(); data.start();
      observer = new ResizeObserver(resize); observer.observe(options.canvas);
      if(options.canvas.parentElement)observer.observe(options.canvas.parentElement);
      lease.assertActive();
      const pack: Uint8Array = artifactSet?artifactSet.packs.get(artifactSet.manifest.bootstrap.sha256)!:message.artifact.pack;
      runtime.worker.postMessage({ ...identity, protocolVersion: WORKER_PROTOCOL, type: 'worker-connect', configuration, release,
        documentUrl: globalThis.location?.href, pack,...(artifactSet?{artifactSet}:{}), canvas: presentation.offscreen, geometry: initial, controlPort: channels[0].port2, dataPort: channels[1].port2,
        audioCommandPort: channels[2].port2, audioPcmPort: channels[3].port2, browserPort: channels[4].port2, xrPort: channels[5].port2 },
      [...(artifactSet?artifactSetTransfers(artifactSet):[pack.buffer as ArrayBuffer]), presentation.offscreen, ...channels.map(channel => channel.port2)]);
      for (const channel of channels) ownedPorts.delete(channel.port2);
      workerState = 'booting'; visibility(); publish();
    } catch (error) { if (lease.active) { diagnostic = previewDiagnostic(error); void finalize({ kind: 'startup-failed', detail: diagnostic.message }); } }
  }
  return { stop, get snapshot() { return snapshot; } };
}
