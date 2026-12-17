import { CAPTURE_FRAME_BYTES, CaptureEventReceiver } from '../../playtest/capture-frame-parts.js';
import { PLAYTEST_CHANNEL } from '../../playtest/game.js';
import { createSessionFacts, isSessionFacts, sessionExitReason, type SessionFacts, type SessionExitReason } from '../../session-facts.js';
import {isScriptDiagnosticWatermark, readScriptDiagnostic, ScriptDiagnosticBuffer, SCRIPT_DIAGNOSTICS_VERSION,
  type RuntimeScriptDiagnostics} from './worker-script-diagnostics.js';
export type {RuntimeScriptDiagnostic, RuntimeScriptDiagnostics} from './worker-script-diagnostics.js';
import { DEFAULT_DEADLINES, RUN_PHASES, isIdentity, isPreviewDiagnostic, isProjectData, normalizedOrigin, previewDiagnostic,
  type BrowserArtifact, type ExitReport, type PhaseDeadlines, type RunnerEvent, type RunnerState } from '../protocol.js';
import { resolveVerifiedRelease, type VerifiedRelease } from '../verified-loader.js';
import { WORKER_PROTOCOL, prepareWorkerRunConfiguration, isWorkerEnvelope, sameWorkerRun,
  type WorkerRunIdentity, type WorkerRunConfiguration } from './worker-protocol.js';
import { isWorkerEngineOutcome, isWorkerHostCleanupOutcome,
  type WorkerEngineOutcome, type WorkerHostCleanupOutcome } from './worker-session.js';
import { WorkerProjectCommandCredits, workerProjectCommandBytes, projectEventCharge } from './worker-project-channel.js';
import { WorkerLogBudget } from './worker-log.js';
import { presentationPixelRatio } from './worker-presentation.js';
import {LIVE_STORE_CHANNEL, MAX_LIVE_STORE_TIMEOUT_MS, liveStoreError, liveStoreSequence, readLiveStoreCommand, readLiveStoreReply,
  type LiveStoreCommand, type LiveStoreInput, type LiveStoreResult} from '../../playtest/live.js';
export type {LiveStoreCommand, LiveStoreInput, LiveStoreResult} from '../../playtest/live.js';
import {probeStableLiveStore as readStableLiveStoreProbe, type LiveGameProbeInput} from './worker-live-probe.js';
import {readParkedDrawProof, validParkedProbeStep} from './worker-parked-probe.js';
export type {LiveGameProbeInput, LiveGameProbeResult} from './worker-live-probe.js';
import {captureBrowserArtifact,browserArtifactTransfers} from '../artifact-input.js';
import {
  INPUT_RECEIPT_MS, INPUT_START_MS, INTERACTION_VERSION, inputStatus, interactionError, interactionNow,
  interactionOk, isCapturedFrame, readGesture, readInputEvidence, undispatched, validInteractionId,
  type GameInput, type GameScreenshot, type InputEvidence, type InputReceipt, type InteractionError,
  type InteractionResult, type ScreenshotInput, type WaitForInput,
} from './worker-interaction.js';
import {
  RUNTIME_OBSERVATION_VERSION, observationError, observationOk, prepareRuntimeObservation, readRuntimeObservationReply,
  supportsWorkerObservation, type ObservationResult, type RuntimeNodeInput, type RuntimeNodeSnapshot,
  type RuntimeObservationQuery, type RuntimeObservationState, type RuntimeTreeInput, type RuntimeTreeSnapshot,
} from './worker-runtime-observation.js';
import {prepareRuntimeSet, readRuntimeWriteResult, RUNTIME_WRITE_VERSION, runtimeWriteError, runtimeWriteUnconfirmed,
  supportsWorkerRuntimeWrite, type RuntimeSetInput, type RuntimeSetResult, type RuntimeWriteResult,
  type RuntimeWriteState, type RuntimeWriteUnconfirmed} from './worker-runtime-write.js';
import {readRuntimeWriteId, sameRuntimeWrite, scheduleRuntimeWriteDeadline, type RuntimeWriteId} from './worker-runtime-write-transport.js';
import {snapshotRuntimePropertyData, prepareRuntimeProperties, readNativePropertyResult, runtimePropertiesError, runtimePropertiesUnconfirmed,
  supportsWorkerRuntimeProperties, RUNTIME_PROPERTIES_VERSION, type DescribeInput, type ReadInput, type WriteInput,
  type PropertyKind, type PropertyCommand, type PropertyResult, type ResultByKind, type NativeResult,
  type RuntimePropertiesState, type AccessReason, type Correlation} from './worker-runtime-properties.js';
import {readAccessId} from './worker-runtime-access-transport.js';
import {prepareRuntimeMethod, publicMethodResult, readNativeMethodResult, RUNTIME_CALL_VERSION, runtimeMethodError, supportsWorkerRuntimeCall, uncertainMethod,
  type CallMethodInput, type DescribeMethodsInput, type MethodCallResult, type MethodDescriptionResult,
  type MethodKind, type MethodReceipt, type MethodUncertainReason, type NativeMethodResult, type RuntimeCallState} from './worker-runtime-call.js';
import {attachGameProbeReceipt, gameProbeError, GAME_PROBE_VERSION, prepareGameProbe, readGameProbeWireResult, supportsGameProbe,
  type GameProbeInput, type GameProbeQuery, type GameProbeReceipt, type GameProbeResult, type GameProbeState} from './worker-game-probe.js';
export {gameProbeError, prepareGameProbe, readGameProbeQuery} from './worker-game-probe.js';
export type {GameProbeInput, GameProbeResult, GameProbeState} from './worker-game-probe.js';
import {INPUT_SCRIPT_DRAIN_MS, INPUT_SCRIPT_VERSION, inputScriptFailure, inputScriptRequestId, matchesInputScript,
  prepareInputScript, readInputScriptKey, readInputScriptTerminal, supportsInputScript,
  type InputScriptCommand, type InputScriptInput, type InputScriptReceipt, type InputScriptResult, type InputScriptState}
  from './worker-input-script.js';
export {inputScriptFailure, readInputScriptCommand, supportsInputScript} from './worker-input-script.js';
export type {InputScriptCommand, InputScriptInput, InputScriptResult, InputScriptState} from './worker-input-script.js';

export * from './worker-runtime-properties.js';
export * from './worker-runtime-call.js';
export {supportsWorkerInteraction} from './worker-interaction.js';
export type {GameGesture, GameInput, GameScreenshot, InputReceipt, InteractionResult, ScreenshotInput, WaitForInput} from './worker-interaction.js';
export {prepareRuntimeObservation, supportsWorkerObservation} from './worker-runtime-observation.js';
export type {ObservationError, ObservationResult, PreparedRuntimeObservation, RuntimeNodeInput, RuntimeNodeSnapshot,
  RuntimeObservationState, RuntimeObservedNode, RuntimeObservedProperty, RuntimePropertySample,
  RuntimeTreeInput, RuntimeTreeSnapshot} from './worker-runtime-observation.js';
export {prepareRuntimeSet, runtimeWriteError, supportsWorkerRuntimeWrite} from './worker-runtime-write.js';
export type {RuntimeSetInput, RuntimeSetResult, RuntimeWriteState} from './worker-runtime-write.js';
const now = () => performance.now();
const MAX_WAIT_MS = 60_000;
const MAX_RECEIPTS = 32;
const MAX_INPUT_WAITERS = 16;
const readAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;

interface InputRecord {
  receipt: InputReceipt;
  deadline: number;
  timer: ReturnType<typeof setTimeout>;
  waiters: Set<() => void>;
}
interface CaptureRequest {
  id: string;
  deadline: number;
  finish(result: InteractionResult<GameScreenshot>): void;
}
type ObservationSnapshot = RuntimeTreeSnapshot | RuntimeNodeSnapshot;
interface ObservationRequest {
  id: string;
  deadline: number;
  query: RuntimeObservationQuery;
  finish(result: ObservationResult<ObservationSnapshot>): boolean;
}
interface PendingRuntimeProperty {
  requestId: string;
  accessSequence: number;
  kind: PropertyKind;
  expire(): void;
  reply(value: unknown): void;
  retire(reason: 'run_ended' | 'transport_lost'): void;
}
interface PendingRuntimeMethod extends Omit<PendingRuntimeProperty, 'kind'> {
  kind: MethodKind;
}
interface PendingRuntimeWrite extends RuntimeWriteId {
  expire(): void;
  reply(value: unknown): void;
  retire(reason: RuntimeWriteUnconfirmed): void;
}

export interface WorkerPreviewRunnerOptions {
  container: HTMLElement;
  previewUrl: string;
  release: VerifiedRelease;
  configuration?: Partial<WorkerRunConfiguration>;
  editorOrigin?: string;
  deadlines?: Partial<PhaseDeadlines>;
}
export interface WorkerRunResult extends WorkerRunIdentity { state: 'running'; releaseId: string }
export type WorkerObservedExit = Omit<ExitReport, 'reason' | 'cleanup' | 'sessionFacts'> & WorkerRunIdentity & {
  reason: SessionExitReason;
  engineOutcome: Readonly<WorkerEngineOutcome>;
  hostCleanup: Readonly<WorkerHostCleanupOutcome>;
  sessionFacts: SessionFacts;
  /** Provenance of the existing diagnostic, or confirmation of an empty capture. */
  runtimeFailureCapture?: 'observed' | 'settled_empty';
};
export type WorkerLocalExit = Omit<ExitReport, 'reason' | 'cleanup' | 'sessionFacts' | 'code'> & WorkerRunIdentity & {
  reason: 'crashed' | 'forced-frame-disposal';
  code?: never;
  engineOutcome?: never;
  hostCleanup?: never;
  sessionFacts?: never;
  runtimeFailureCapture?: never;
};
export type WorkerRunnerExit = WorkerObservedExit | WorkerLocalExit;
export type WorkerRunnerEvent =
  | (Exclude<RunnerEvent, {type: 'exit'}> & WorkerRunIdentity)
  | {type: 'exit'; report: WorkerRunnerExit};
interface Session {
  identity: WorkerRunIdentity; frame: HTMLIFrameElement; port: MessagePort; peer?: MessagePort;
  maxDpr: number;
  state: RunnerState; epoch: number; settled: boolean; lastWorkerBeat: number;
  beatSequence: number; resumeEpoch: number; logs: WorkerLogBudget;
  projectQueue: Array<{ data: Record<string, unknown>; projectSequence?: number }>; projectBytes: number; projectFragmentBytes: number;
  commands:WorkerProjectCommandCredits;commandSequence:number;
  liveStoreVersion?: number; liveStoreSequence: number;
  liveStore?: {id:number;command:LiveStoreCommand;deadline:number;finish(result:LiveStoreResult):void};
  interactionVersion?: number;
  capture?: CaptureRequest;
  probeSequence: number;
  probe?: {id: string; query: GameProbeQuery; deadline: number; receipt: GameProbeReceipt; parkedStep?:number; finish(result: GameProbeResult): void};
  observation?: ObservationRequest;
  observationSampleSeq: number;
  runtimeWrite?: PendingRuntimeWrite;
  accessSequence: number;
  runtimeProperties?: PendingRuntimeProperty;
  runtimeMethod?: PendingRuntimeMethod;
  input?: InputRecord;
  inputSequence: number;
  inputScriptSequence: number;
  inputScriptDevices?: true;
  inputScriptHoldMilliseconds?: true;
  inputScript?: {receipt: InputScriptReceipt; command: InputScriptCommand; deadline: number; retire(result: InputScriptResult): void};
  failure?: ReturnType<typeof previewDiagnostic>;
  timer?: ReturnType<typeof setTimeout>; watchdog?: ReturnType<typeof setInterval>;
  onVisibility?: () => void;
  onEditorFocus?: () => void;
  resolveRun(value: WorkerRunResult): void; rejectRun(error: Error): void;
  exit: Promise<WorkerRunnerExit>; resolveExit(value: WorkerRunnerExit): void; report?: WorkerRunnerExit;
}

/** Protocol 2 never accepts a protocol 1 frame. The iframe owns termination;
 * removing an unreachable iframe is reported separately from Worker termination. */
export class WorkerPreviewRunner {
  readonly editorOrigin: string;
  readonly previewOrigin: string;
  private readonly deadlines: PhaseDeadlines;
  private readonly listeners = new Set<(event: WorkerRunnerEvent) => void>();
  private readonly scriptDiagnostics = new Map<string, {run: WorkerRunIdentity; buffer: ScriptDiagnosticBuffer}>();
  private readonly inputRecords = new Map<string, InputRecord>();
  private readonly interactionVersions = new Map<string, boolean | null>();
  private readonly observationVersions = new Map<string, boolean | null>();
  private readonly runtimeWriteVersions = new Map<string, boolean | null>();
  private readonly runtimePropertiesVersions = new Map<string, boolean | null>();
  private readonly gameProbeVersions = new Map<string, boolean | null>();
  private readonly inputScriptVersions = new Map<string, boolean | null>();
  private readonly runtimeCallVersions = new Map<string, boolean | null>();
  private inputWaiters = 0;
  private active?: Session;
  private sequence = 0;
  private disposed = false;
  private currentState: RunnerState = 'idle';
  private readonly release: VerifiedRelease;
  private readonly previewUrl: string;
  constructor(private readonly options: WorkerPreviewRunnerOptions) {
    this.editorOrigin = normalizedOrigin(options.editorOrigin ?? options.container.ownerDocument.location.origin);
    this.previewOrigin = normalizedOrigin(options.previewUrl);
    if (this.editorOrigin === this.previewOrigin) throw Error('E_PREVIEW_REQUIRES_SEPARATE_ORIGIN');
    const release = resolveVerifiedRelease(options.release, options.previewUrl);
    if (!options.release.runtimeAbi || !options.release.runtimeWorker || !options.release.runtimeAudioWorklet) throw Error('E_WORKER_RELEASE_ABI');
    this.release = structuredClone(release);
    this.previewUrl = options.previewUrl;
    this.deadlines = { ...DEFAULT_DEADLINES, ...options.deadlines };
    for (const [phase, value] of Object.entries(this.deadlines)) {
      if (!Number.isFinite(value) || value < 0 || (phase !== 'running' && value === 0)) throw Error(`E_RUNNER_DEADLINE: ${phase}`);
    }
  }
  get state(): RunnerState { return this.currentState; }
  subscribe(listener: (event: WorkerRunnerEvent) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private emit(event: WorkerRunnerEvent): void { for (const listener of [...this.listeners]) { try { listener(event); } catch { /* UI isolation. */ } } }
  private live(s: Session): boolean { return this.active === s && !s.settled; }
  private transition(s: Session, state: RunnerState): boolean {
    if (!this.live(s)) return false;
    clearTimeout(s.timer);
    const epoch = ++s.epoch;
    this.currentState = s.state = state;
    this.emit({ type: 'state', state, ...s.identity });
    if (!this.live(s) || epoch !== s.epoch) return false;
    const delay = state === 'idle' || state === 'exited' ? 0 : this.deadlines[state];
    if (delay) s.timer = setTimeout(() => {
      if (!this.live(s) || epoch !== s.epoch) return;
      // Give the live host its own bounded termination window before removal.
      if (state !== 'stopping') this.beginStop(s, 'unresponsive', `Deadline exceeded during ${state}`);
      else this.finishLocal(s, 'forced-frame-disposal', 'Host termination receipt unavailable; frame removed.');
    }, delay);
    return true;
  }
  private finishLocal(s: Session, reason: WorkerLocalExit['reason'], detail?: string): WorkerRunnerExit {
    return this.finish(s, { ...s.identity, reason, ...(detail ? { detail: detail.slice(0, 4096) } : {}), ...(s.failure ? { diagnostic: s.failure } : {}) });
  }
  private finish(s: Session, report: WorkerRunnerExit): WorkerRunnerExit {
    if (s.report) return s.report;
    this.scriptDiagnostics.get(s.identity.runId)?.buffer.interrupt();
    s.report = report; s.settled = true; ++s.epoch;
    s.capture?.finish(interactionError('run_ended'));
    if (s.probe) s.probe.finish(gameProbeError('run_ended', undefined, s.probe.receipt));
    if (s.inputScript) s.inputScript.retire(inputScriptFailure(
      report.reason === 'forced-frame-disposal' || report.reason === 'crashed' ? 'transport_lost' : 'run_ended',
      s.inputScript.receipt, 'outcome_unknown'));
    s.observation?.finish(observationError('run_ended'));
    s.liveStore?.finish(liveStoreError('run_ended'));
    s.runtimeWrite?.retire(report.reason === 'forced-frame-disposal' || report.reason === 'crashed' ? 'transport_lost' : 'run_ended');
    s.runtimeProperties?.retire(report.reason === 'forced-frame-disposal' || report.reason === 'crashed' ? 'transport_lost' : 'run_ended');
    s.runtimeMethod?.retire(report.reason === 'forced-frame-disposal' || report.reason === 'crashed' ? 'transport_lost' : 'run_ended');
    if (s.input) this.settleInput(s.input, {down: 'unconfirmed', up: 'unconfirmed', reason: 'run_ended'});
    s.projectQueue.length=0;s.projectBytes=s.projectFragmentBytes=0;s.commands.clear();
    clearTimeout(s.timer); clearInterval(s.watchdog);
    if(s.onVisibility)this.options.container.ownerDocument.removeEventListener?.('visibilitychange',s.onVisibility);
    if(s.onEditorFocus)for(const type of ['blur','focus'])this.options.container.ownerDocument.defaultView?.removeEventListener?.(type,s.onEditorFocus);
    s.port.onmessage = null; s.port.close(); s.peer?.close();
    s.frame.onload = s.frame.onerror = null; s.frame.remove();
    if (this.active === s) { this.active = undefined; this.currentState = 'exited'; }
    s.rejectRun(Error(`E_RUN_ENDED: ${report.reason}${report.detail ? ': ' + report.detail : ''}`));
    s.resolveExit(report);
    this.emit({ type: 'state', state: 'exited', ...s.identity }); this.emit({ type: 'exit', report });
    return report;
  }
  /** Aborting launch preparation has no effect on an already created session. */
  async run(artifact: BrowserArtifact, {signal,playtestPurpose}: {signal?: AbortSignal;playtestPurpose?:WorkerRunConfiguration['playtestPurpose']} = {}): Promise<WorkerRunResult> {
    if (this.disposed) throw Error('E_RUNNER_DISPOSED');
    if (signal?.aborted) throw new DOMException('Superseded', 'AbortError');
    if (!artifact.artifactSet&&(!(artifact.pack instanceof Uint8Array) || !artifact.pack.byteLength || artifact.pack.byteLength > 64 * 1024 * 1024)) throw Error('E_ARTIFACT_PACK');
    if (!isIdentity({ runId: 'validate', ...artifact }) || !artifact.manifest || typeof artifact.manifest !== 'object' || (artifact.manifest as { generation?: unknown }).generation !== artifact.generation) throw Error('E_ARTIFACT_GENERATION');
    const manifest = artifact.manifest as { engineReleaseId?: unknown; engineProfile?: unknown };
    if (manifest.engineReleaseId !== undefined && manifest.engineReleaseId !== this.release.releaseId) throw Error('E_ARTIFACT_ENGINE_RELEASE');
    if (manifest.engineProfile !== undefined && manifest.engineProfile !== this.release.profile) throw Error('E_ARTIFACT_ENGINE_PROFILE');
    const sequence = ++this.sequence;
    const snapshot = await captureBrowserArtifact(artifact,this.release,this.release.artifactReceiptVersion!==2);
    const frozen = await prepareWorkerRunConfiguration({...this.options.configuration,...(playtestPurpose?{playtestPurpose}:{})});
    // A slower, superseded hash must never stop the newer active session.
    if (signal?.aborted || sequence !== this.sequence || this.disposed) throw new DOMException('Superseded', 'AbortError');
    await this.stopActive();
    if (signal?.aborted || sequence !== this.sequence || this.disposed) throw new DOMException('Superseded', 'AbortError');
    const identity: WorkerRunIdentity = { runId: crypto.randomUUID(), revision: snapshot.revision, buildKey: snapshot.buildKey, generation: snapshot.generation,
      documentId: crypto.randomUUID(), workerId: crypto.randomUUID(), runConfigurationHash: frozen.hash };
    const frame = this.options.container.ownerDocument.createElement('iframe');
    frame.title = 'Godot Worker preview';
    // The host bridges still enforce user activation and resource budgets.
    // Delegate their browser permissions across the separate preview origin.
    const verification = playtestPurpose === 'verify';
    frame.setAttribute('sandbox', verification ? 'allow-scripts allow-same-origin' : 'allow-scripts allow-same-origin allow-pointer-lock allow-downloads allow-popups');
    if (verification) frame.tabIndex = -1;
    const features = ['autoplay', 'fullscreen', 'microphone', 'midi', 'xr-spatial-tracking', 'clipboard-read', 'clipboard-write'];
    const policy = (frame as HTMLIFrameElement & { featurePolicy?: { features?(): string[] } }).featurePolicy;
    const recognized = policy?.features?.();
    const userAgent = frame.ownerDocument?.defaultView?.navigator.userAgent ?? '';
    // Gecko has no policy introspection and ignores these other declarations
    // with console warnings. Omitting ignored tokens preserves its API behavior.
    const delegated = recognized ? features.filter(feature => recognized.includes(feature))
      : /\bFirefox\/\d/.test(userAgent) ? ['fullscreen', 'microphone'] : features;
    frame.setAttribute('allow', (verification ? delegated.map(feature => feature + " 'none'") : delegated).join('; '));
    frame.setAttribute('referrerpolicy', 'no-referrer');
    const url = new URL(this.previewUrl); url.searchParams.set('editorOrigin', this.editorOrigin); frame.src = url.href;
    const channel = new MessageChannel();
    let resolveRun!: Session['resolveRun'], rejectRun!: Session['rejectRun'], resolveExit!: Session['resolveExit'];
    const promise = new Promise<WorkerRunResult>((resolve, reject) => { resolveRun = resolve; rejectRun = reject; }); void promise.catch(() => {});
    const exit = new Promise<WorkerRunnerExit>(resolve => { resolveExit = resolve; });
    const s: Session = { identity, frame, port: channel.port1, peer: channel.port2, state: 'loading-frame', epoch: 0, settled: false,
      maxDpr: frozen.configuration.budgets.maxDpr,
      lastWorkerBeat: now(), beatSequence: -1, resumeEpoch: 0, logs: new WorkerLogBudget(frozen.configuration.budgets), projectQueue: [], projectBytes: 0, projectFragmentBytes: 0,
      commands:new WorkerProjectCommandCredits(frozen.configuration.budgets.maxProjectEvents!,frozen.configuration.budgets.maxProjectBytes!),commandSequence:0,
      liveStoreSequence: 0, inputSequence: 0, inputScriptSequence: 0, observationSampleSeq: 0, accessSequence: 0, probeSequence: 0, resolveRun, rejectRun, exit, resolveExit };
    this.active = s;
    this.interactionVersions.set(identity.runId, null);
    if (this.interactionVersions.size > MAX_RECEIPTS) this.interactionVersions.delete(this.interactionVersions.keys().next().value!);
    if (this.release.runtimeAbi?.scriptDiagnostics === SCRIPT_DIAGNOSTICS_VERSION && frozen.configuration.presentationBackend === 'direct') {
      this.scriptDiagnostics.set(identity.runId, {run: identity, buffer: new ScriptDiagnosticBuffer()});
      if (this.scriptDiagnostics.size > MAX_RECEIPTS) this.scriptDiagnostics.delete(this.scriptDiagnostics.keys().next().value!);
    }
    this.observationVersions.set(identity.runId, null);
    if (this.observationVersions.size > MAX_RECEIPTS) this.observationVersions.delete(this.observationVersions.keys().next().value!);
    this.runtimeWriteVersions.set(identity.runId, null);
    if (this.runtimeWriteVersions.size > MAX_RECEIPTS) this.runtimeWriteVersions.delete(this.runtimeWriteVersions.keys().next().value!);
    this.runtimePropertiesVersions.set(identity.runId, null);
    this.runtimeCallVersions.set(identity.runId, null);
    this.gameProbeVersions.set(identity.runId, null);
    this.inputScriptVersions.set(identity.runId, null);
    if (this.inputScriptVersions.size > MAX_RECEIPTS) this.inputScriptVersions.delete(this.inputScriptVersions.keys().next().value!);
    if (this.gameProbeVersions.size > MAX_RECEIPTS) this.gameProbeVersions.delete(this.gameProbeVersions.keys().next().value!);
    if (this.runtimeCallVersions.size > MAX_RECEIPTS) this.runtimeCallVersions.delete(this.runtimeCallVersions.keys().next().value!);
    if (this.runtimePropertiesVersions.size > MAX_RECEIPTS) this.runtimePropertiesVersions.delete(this.runtimePropertiesVersions.keys().next().value!);
    s.onVisibility=()=>{if(this.live(s)&&this.options.container.ownerDocument.visibilityState!=='hidden')s.lastWorkerBeat=now();};
    this.options.container.ownerDocument.addEventListener?.('visibilitychange',s.onVisibility);
    const editorDocument=this.options.container.ownerDocument;
    s.onEditorFocus=()=>{
      if(!this.live(s)||s.state!=='running')return;
      const focused=editorDocument.visibilityState!=='hidden' && editorDocument.hasFocus?.()===true;
      s.port.postMessage({...identity,protocolVersion:WORKER_PROTOCOL,type:'editor-focus',focused});
    };
    for(const type of ['blur','focus'])editorDocument.defaultView?.addEventListener?.(type,s.onEditorFocus);
    const fragments = new CaptureEventReceiver();
    const emitProject = (data: Record<string, unknown>) => this.emit({ type: 'project', ...identity, data });
    const receiveProject = (data: Record<string, unknown>) => {
      if (data.channel !== PLAYTEST_CHANNEL) return emitProject(data);
      if (!fragments.deliver(s, data, emitProject)) this.beginStop(s, 'project-backpressure', 'Invalid playtest capture transfer');
    };
    s.port.onmessage = event => {
      if (!this.live(s) || !isWorkerEnvelope(event.data) || !sameWorkerRun(event.data, identity)) return;
      const m: any = event.data;
      if (m.type === 'editor-focus-request') { s.onEditorFocus?.(); return; }
      if (m.type === 'input-script-terminal') {
        const current = s.inputScript;
        if (!current || !matchesInputScript(current.receipt, readInputScriptKey(m, identity.runId, this.release.releaseId))) return;
        const terminal = readInputScriptTerminal(m.terminal, current.command);
        if (!terminal) return;
        current.retire(interactionNow() >= current.deadline ? inputScriptFailure('timeout', current.receipt, 'outcome_unknown') :
          terminal.kind === 'completed' ? {ok: true, receipt: current.receipt, result: terminal} :
            inputScriptFailure(terminal.reason, current.receipt, terminal.kind, terminal));
        return;
      }
      if (m.type === 'runtime-write-result') {
        const id = readRuntimeWriteId(m, identity.runId);
        if (id && sameRuntimeWrite(s.runtimeWrite, id)) s.runtimeWrite?.reply(m.result);
        return;
      }
      if (m.type === 'runtime-property-result') {
        const id = readAccessId('property', m, identity.runId);
        const current = s.runtimeProperties;
        if (id && current?.requestId === id.requestId && current.accessSequence === id.sequence && current.kind === m.kind)
          current.reply(m.result);
        return;
      }
      if (m.type === 'runtime-method-result') {
        const id = readAccessId('method', m, identity.runId);
        const current = s.runtimeMethod;
        if (id && current?.requestId === id.requestId && current.accessSequence === id.sequence && current.kind === m.kind)
          current.reply(m.result);
        return;
      }
      if (m.type === 'live-store-result') {
        const current = s.liveStore;
        if (!current || m.request !== current.id) return;
        if (s.state !== 'running') current.finish(liveStoreError('run_ended'));
        else if (interactionNow() >= current.deadline) current.finish(liveStoreError('timeout'));
        else current.finish(readLiveStoreReply(current.command, m.result, m.owner) ?? liveStoreError('not_ready'));
        return;
      }
      if (m.type === 'runtime-observation-result') {
        const current = s.observation;
        if (!current || m.requestId !== current.id) return;
        if (s.state !== 'running') { current.finish(observationError('run_ended')); return; }
        if (interactionNow() >= current.deadline) { current.finish(observationError('timeout')); return; }
        const response = readRuntimeObservationReply(current.query, m);
        if (!response.ok) { current.finish(response); return; }
        if (response.result.sampleSeq <= s.observationSampleSeq) {
          current.finish(observationError('observation_failed'));
          return;
        }
        s.observationSampleSeq = response.result.sampleSeq;
        current.finish(observationOk({...response.result, requestId: current.id, run: {...s.identity}, releaseId: this.release.releaseId}));
        return;
      }
      if (m.type === 'game-probe-result' && s.probe && m.requestId === s.probe.id) {
        const current = s.probe;
        s.probe = undefined;
        if (s.state !== 'running') { current.finish(gameProbeError('run_ended', undefined, current.receipt)); return; }
        if (interactionNow() >= current.deadline) { current.finish(gameProbeError('timeout', undefined, current.receipt)); return; }
        const response = readGameProbeWireResult(current.query, m.result) ?? gameProbeError('probe_failed', 'invalid_result');
        const result = attachGameProbeReceipt(response.ok && current.parkedStep !== undefined
          && !readParkedDrawProof(m.firstParkedDraw, current.parkedStep, response.result)
          ? gameProbeError('not_ready', 'parked_draw_unconfirmed') : response, current.receipt);
        current.finish(interactionNow() >= current.deadline ? gameProbeError('timeout', undefined, current.receipt) : result);
        return;
      }
      if (m.type === 'capture-result' && s.capture && m.requestId === s.capture.id) {
        const current = s.capture;
        s.capture = undefined;
        if (s.state !== 'running') current.finish(interactionError('run_ended'));
        else if (interactionNow() >= current.deadline) current.finish(interactionError('timeout'));
        else if (isCapturedFrame(m.frame)) current.finish(interactionOk({...m.frame, requestId: current.id,
          run: {...s.identity}, releaseId: this.release.releaseId}));
        else {
          const error: InteractionError = ['timeout', 'cancelled', 'unsupported', 'not_ready', 'busy', 'run_ended'].includes(m.error) ? m.error : 'capture_failed';
          current.finish(interactionError(error));
        }
        return;
      }
      if (m.type === 'input-result' && s.input && m.operationId === s.input.receipt.operationId) {
        const evidence = readInputEvidence(m.evidence);
        if (evidence) {
          this.expireInput(s.input);
          this.settleInput(s.input, evidence);
          s.input = undefined;
        }
        return;
      }
      if(m.type==='project-command-receipt'&&Number.isSafeInteger(m.commandSequence)){s.commands.release(m.commandSequence);return;}
      if (m.type === 'script-diagnostic') {
        const entry = readScriptDiagnostic(m.entry);
        if (entry && Number.isSafeInteger(m.omitted) && m.omitted >= 0)
          this.scriptDiagnostics.get(identity.runId)?.buffer.accept(entry, m.omitted);
        return;
      }
      if (m.type === 'worker-heartbeat') {
        if (!Number.isSafeInteger(m.sequence) || m.sequence < 0 || m.resumeEpoch !== s.resumeEpoch || m.sequence <= s.beatSequence) return;
        s.resumeEpoch = m.resumeEpoch; s.beatSequence = m.sequence; s.lastWorkerBeat = now(); return;
      }
      if (m.type === 'visibility' && m.visible === true && Number.isSafeInteger(m.resumeEpoch) && m.resumeEpoch > s.resumeEpoch) {
        s.resumeEpoch = m.resumeEpoch; s.beatSequence = -1; s.lastWorkerBeat = now(); return;
      }
      if (m.type === 'connected' && s.state === 'handshaking') {
        if (!this.transition(s, 'downloading')) return;
        s.port.postMessage({ ...identity, protocolVersion: WORKER_PROTOCOL, type: 'run', release: this.release,
          configuration: frozen.configuration, artifact: snapshot, stopTimeoutMs: Math.max(1, Math.floor(this.deadlines.stopping * 0.6)),
          cleanupTimeoutMs: Math.max(1, Math.min(frozen.configuration.budgets.cleanupTimeoutMs, Math.floor(this.deadlines.stopping * 0.3))) }, browserArtifactTransfers(snapshot));
      } else if (m.type === 'worker-closing') {
        this.beginStop(s, 'stopped', 'Native exit is preparing project cleanup');
      } else if (m.type === 'phase' && RUN_PHASES.includes(s.state as typeof RUN_PHASES[number])) {
        if (RUN_PHASES.indexOf(m.phase) !== RUN_PHASES.indexOf(s.state as typeof RUN_PHASES[number]) + 1) return;
        if (m.phase === 'running') {
          if (m.liveStoreVersion === 1) s.liveStoreVersion = 1;
          const observationVersion = supportsWorkerObservation(this.release) ? RUNTIME_OBSERVATION_VERSION : undefined;
          if (m.observationVersion !== observationVersion) {
            this.beginStop(s, 'runtime-failed', 'Runtime observation ABI does not match the release');
            return;
          }
          this.observationVersions.set(identity.runId, observationVersion !== undefined);
          const capture = this.scriptDiagnostics.get(identity.runId);
          if (m.scriptDiagnosticsVersion !== (capture ? SCRIPT_DIAGNOSTICS_VERSION : undefined)) {
            this.beginStop(s, 'runtime-failed', 'Script diagnostics ABI does not match the release');
            return;
          }
          capture?.buffer.open();
          const writeVersion = supportsWorkerRuntimeWrite(this.release, frozen.configuration.presentationBackend)
            ? RUNTIME_WRITE_VERSION : undefined;
          if (m.runtimeWriteVersion !== writeVersion) {
            this.beginStop(s, 'runtime-failed', 'Runtime write ABI does not match the release');
            return;
          }
          this.runtimeWriteVersions.set(identity.runId, writeVersion !== undefined);
          const propertiesVersion = supportsWorkerRuntimeProperties(this.release, frozen.configuration.presentationBackend)
            ? RUNTIME_PROPERTIES_VERSION : undefined;
          if (m.runtimePropertiesVersion !== propertiesVersion) {
            this.beginStop(s, 'runtime-failed', 'Runtime properties ABI does not match the release');
            return;
          }
          this.runtimePropertiesVersions.set(identity.runId, propertiesVersion !== undefined);
          const callVersion = supportsWorkerRuntimeCall(this.release, frozen.configuration.presentationBackend) ? RUNTIME_CALL_VERSION : undefined;
          if (m.runtimeCallVersion !== callVersion) {
            this.beginStop(s, 'runtime-failed', 'Runtime call ABI does not match the release');
            return;
          }
          this.runtimeCallVersions.set(identity.runId, callVersion !== undefined);
          if (m.interactionVersion === INTERACTION_VERSION && frozen.configuration.presentationBackend === 'direct')
            s.interactionVersion = INTERACTION_VERSION;
          this.interactionVersions.set(identity.runId, s.interactionVersion === INTERACTION_VERSION);
          const probeVersion = s.interactionVersion && supportsGameProbe(this.release, frozen.configuration.presentationBackend) ?
            GAME_PROBE_VERSION : undefined;
          if (m.gameProbeVersion !== probeVersion) {
            this.beginStop(s, 'runtime-failed', 'Game probe ABI does not match the release');
            return;
          }
          this.gameProbeVersions.set(identity.runId, probeVersion !== undefined);
          const inputVersion = supportsInputScript(this.release, frozen.configuration.presentationBackend,
            this.options.container.ownerDocument.defaultView?.navigator.userAgent ?? '') ? INPUT_SCRIPT_VERSION : undefined;
          if (m.inputScriptVersion !== inputVersion) {
            this.beginStop(s, 'runtime-failed', 'Input script ABI does not match the release');
            return;
          }
          this.inputScriptVersions.set(identity.runId, inputVersion !== undefined);
          if (inputVersion !== undefined && m.inputScriptDevices === true) s.inputScriptDevices = true;
          if (inputVersion !== undefined && m.inputScriptHoldMilliseconds === true) s.inputScriptHoldMilliseconds = true;
        }
        if (!this.transition(s, m.phase)) return;
        if (m.phase === 'running') {
          s.lastWorkerBeat = now();
          s.watchdog = setInterval(() => {
            if (this.live(s) && s.state === 'running' && this.options.container.ownerDocument.visibilityState !== 'hidden' && now() - s.lastWorkerBeat > this.deadlines.heartbeat)
              this.beginStop(s, 'unresponsive', 'Worker heartbeat stopped');
          }, Math.max(10, Math.min(500, this.deadlines.heartbeat / 2)));
          s.resolveRun({ ...identity, state: 'running', releaseId: this.release.releaseId });
          for(const queued of s.projectQueue.splice(0)){
            if(!this.live(s)||s.state!=='running')break;
            receiveProject(queued.data);
            if(this.live(s)&&s.state==='running'&&queued.projectSequence!==undefined)s.port.postMessage({...identity,protocolVersion:WORKER_PROTOCOL,type:'project-receipt',projectSequence:queued.projectSequence});
          }
          s.projectBytes=s.projectFragmentBytes=0;
        }
      } else if (m.type === 'log') {
        if (!['log', 'warn', 'error'].includes(m.level) || typeof m.text !== 'string' || m.text.length > 4096 || !s.logs.admit(m.text)) return;
        this.emit({ type: 'log', ...identity, level: m.level, text: m.text, untrusted: true });
      } else if (m.type === 'project' && isProjectData(m.data)) {
        if(s.state==='running'){
          receiveProject(m.data);
          if(this.live(s)&&Number.isSafeInteger(m.projectSequence))s.port.postMessage({...identity,protocolVersion:WORKER_PROTOCOL,type:'project-receipt',projectSequence:m.projectSequence});
        } else if(RUN_PHASES.includes(s.state as typeof RUN_PHASES[number])){
          // Large ready.initial events can be queued before the run is published.
          const {maxProjectEvents, maxProjectBytes} = frozen.configuration.budgets;
          const charge = projectEventCharge(m.data, JSON.stringify(m.data), maxProjectBytes);
          if (s.projectQueue.length >= maxProjectEvents || s.projectBytes + charge.bytes > maxProjectBytes
            || s.projectFragmentBytes + charge.fragmentBytes > CAPTURE_FRAME_BYTES) {
            this.beginStop(s,'project-backpressure','Startup project event budget exceeded');
            return;
          }
          s.projectBytes += charge.bytes;
          s.projectFragmentBytes += charge.fragmentBytes;
          s.projectQueue.push({data:m.data,projectSequence:Number.isSafeInteger(m.projectSequence)?m.projectSequence:undefined});
        }
      }
      else if (m.type === 'exit-report') {
        const outcome = m.engineOutcome, cleanup = m.hostCleanup, facts=m.sessionFacts;
        if (m.detail !== undefined && (typeof m.detail !== 'string' || m.detail.length > 4096)) return;
        if (!isWorkerEngineOutcome(outcome) || !isWorkerHostCleanupOutcome(cleanup) || !isSessionFacts(facts)) return;
        // Outer projections cannot contradict the sealed terminal facts.
        if(cleanup.status!==facts.hostCleanup || (outcome.kind==='native-exit' ? facts.nativeExit?.code!==outcome.code : facts.nativeExit!==undefined) || (outcome.kind==='terminate-issued')!==facts.forcedTerminationIssued)return;
        const retained=createSessionFacts({...facts,...(s.failure?{failure:facts.failure??{kind:'runtime',message:s.failure.message,...(s.failure.stack?{stack:s.failure.stack}:{})}}:{})});
        const diagnostic = isPreviewDiagnostic(m.diagnostic) ? m.diagnostic : undefined;
        const reported=diagnostic??(retained.failure?{source:'godotjs' as const,message:retained.failure.message,...(retained.failure.stack?{stack:retained.failure.stack}:{})}:undefined);
        const reason = sessionExitReason(retained);
        const capture = m.runtimeFailureCapture;
        const runtimeFailureCapture = (capture === 'observed' && diagnostic?.source === 'godotjs') ||
          (capture === 'settled_empty' && reason === 'clean-exit' && !reported) ? capture : undefined;
        if (outcome.kind === 'native-exit' && isScriptDiagnosticWatermark(m.scriptDiagnostics))
          this.scriptDiagnostics.get(identity.runId)?.buffer.seal(m.scriptDiagnostics);
        this.finish(s,{...s.identity,reason,...(retained.nativeExit?{code:retained.nativeExit.code}:{}),...(m.detail?{detail:m.detail}:{}),
          engineOutcome:Object.freeze({...outcome}),hostCleanup:Object.freeze({...cleanup}),sessionFacts:retained,...(reported?{diagnostic:reported}:{}),
          ...(runtimeFailureCapture ? {runtimeFailureCapture} : {})});
      }
    };
    s.port.start();
    frame.onload = () => {
      if (!this.live(s) || s.state !== 'loading-frame' || !this.transition(s, 'handshaking')) return;
      try {
        if (!frame.contentWindow || !s.peer) throw Error('E_PREVIEW_WINDOW');
        frame.contentWindow.postMessage({ ...identity, protocolVersion: WORKER_PROTOCOL, type: 'connect', editorOrigin: this.editorOrigin }, this.previewOrigin, [s.peer]); s.peer = undefined;
      } catch { this.finishLocal(s, 'crashed', 'Could not connect to the Worker host'); }
    };
    frame.onerror = () => this.finishLocal(s, 'crashed', 'Worker host document failed to load');
    if (this.transition(s, 'loading-frame')) { try { this.options.container.append(frame); } catch { this.finishLocal(s, 'crashed', 'Could not attach Worker host'); } }
    return promise;
  }
  private beginStop(s: Session, cause = 'stopped', detail?: string): void {
    if (!this.live(s) || s.state === 'stopping') return;
    if(cause!=='stopped')s.failure=previewDiagnostic(detail??cause);
    const before = s.state;
    s.observation?.finish(observationError('run_ended'));
    s.liveStore?.finish(liveStoreError('run_ended'));
    s.runtimeWrite?.retire(cause === 'unresponsive' ? 'transport_lost' : 'run_ended');
    s.runtimeProperties?.retire(cause === 'unresponsive' ? 'transport_lost' : 'run_ended');
    s.runtimeMethod?.retire(cause === 'unresponsive' ? 'transport_lost' : 'run_ended');
    if (!this.transition(s, 'stopping')) return;
    s.capture?.finish(interactionError('run_ended'));
    if (s.probe) s.probe.finish(gameProbeError('run_ended', undefined, s.probe.receipt));
    if (before === 'loading-frame' || before === 'handshaking') { this.finishLocal(s, 'forced-frame-disposal', 'Cancelled before host connection'); return; }
    try { s.port.postMessage({ ...s.identity, protocolVersion: WORKER_PROTOCOL, type: 'stop', cause, detail }); }
    catch { this.finishLocal(s, 'forced-frame-disposal', 'Worker host stop channel unavailable'); }
  }
  private stopActive(): Promise<WorkerRunnerExit | undefined> { const s = this.active; if (!s) return Promise.resolve(undefined); this.beginStop(s); return s.exit; }
  async stop(): Promise<WorkerRunnerExit | undefined> { ++this.sequence; return this.stopActive(); }
  stopRun(runId: string): Promise<WorkerRunnerExit> | undefined {
    const session = this.active;
    if (!session || session.identity.runId !== runId) return undefined;
    this.beginStop(session);
    return session.exit;
  }
  interactionSupport(runId: string): 'available' | 'not_ready' | 'unsupported' | 'run_ended' | 'not_found' {
    const s = this.active;
    if (s?.identity.runId !== runId) return this.interactionVersions.has(runId) ? 'run_ended' : 'not_found';
    if (s.state === 'stopping' || s.report) return 'run_ended';
    if (s.state !== 'running') return 'not_ready';
    return s.interactionVersion === INTERACTION_VERSION ? 'available' : 'unsupported';
  }
  interactionState(runId: string): {supported: boolean | null; ready: boolean} {
    return {supported: this.interactionVersions.get(runId) ?? null, ready: this.interactionSupport(runId) === 'available'};
  }
  readScriptDiagnostics(runId: string, {maxErrors = 50, includeStack = false} = {}): RuntimeScriptDiagnostics | undefined {
    if (!Number.isSafeInteger(maxErrors) || maxErrors < 1 || maxErrors > 200 || typeof includeStack !== 'boolean') return;
    const record = this.scriptDiagnostics.get(runId);
    return record?.buffer.read(record.run, this.release.releaseId, maxErrors, includeStack);
  }

  private observationSupport(runId: string): 'available' | 'not_ready' | 'unsupported' | 'run_ended' | 'not_found' {
    const session = this.active;
    if (session?.identity.runId !== runId) return this.observationVersions.has(runId) ? 'run_ended' : 'not_found';
    if (session.state === 'stopping' || session.settled) return 'run_ended';
    if (session.state !== 'running') return 'not_ready';
    return this.observationVersions.get(runId) === true ? 'available' : 'unsupported';
  }
  observationState(runId: string): RuntimeObservationState {
    const supported = this.observationVersions.get(runId) ?? null;
    return {supported, ready: this.observationSupport(runId) === 'available',
      ...(supported ? {version: RUNTIME_OBSERVATION_VERSION} : {})};
  }
  getRuntimeTree(input: RuntimeTreeInput, signal?: AbortSignal, absoluteDeadline?: number): Promise<ObservationResult<RuntimeTreeSnapshot>> {
    return this.observeRuntime('tree', input, signal, absoluteDeadline);
  }
  inspectRuntimeNode(input: RuntimeNodeInput, signal?: AbortSignal): Promise<ObservationResult<RuntimeNodeSnapshot>> {
    return this.observeRuntime('node', input, signal);
  }
  private runtimeWriteSupport(runId: string): 'available' | 'not_ready' | 'unsupported' | 'run_ended' | 'not_found' {
    const session = this.active;
    if (session?.identity.runId !== runId) return this.runtimeWriteVersions.has(runId) ? 'run_ended' : 'not_found';
    if (session.state === 'stopping' || session.settled) return 'run_ended';
    if (session.state !== 'running') return 'not_ready';
    return this.runtimeWriteVersions.get(runId) === true ? 'available' : 'unsupported';
  }
  runtimeWriteState(runId: string): RuntimeWriteState {
    const supported = this.runtimeWriteVersions.get(runId) ?? null;
    return {supported, ready: this.runtimeWriteSupport(runId) === 'available',
      ...(supported ? {version: RUNTIME_WRITE_VERSION} : {})};
  }
  setRuntimeProperty(input: RuntimeSetInput, signal?: AbortSignal): Promise<RuntimeSetResult> {
    const prepared = prepareRuntimeSet(input, signal);
    if (!prepared.ok) return Promise.resolve(prepared);
    const {runId, timeoutMs, command} = prepared.result;
    const support = this.runtimeWriteSupport(runId);
    if (support !== 'available') return Promise.resolve(runtimeWriteError(support));
    const session = this.active!;
    session.runtimeWrite?.expire();
    session.runtimeProperties?.expire();
    session.runtimeMethod?.expire();
    if (session.runtimeWrite || session.runtimeProperties || session.runtimeMethod || session.accessSequence >= Number.MAX_SAFE_INTEGER) return Promise.resolve(runtimeWriteError('busy'));
    const writeSequence = ++session.accessSequence, requestId = runId + ':' + writeSequence;
    const deadline = interactionNow() + timeoutMs;
    const envelope = {...session.identity, protocolVersion: WORKER_PROTOCOL, writeSequence, requestId};
    const {value: requestedValue, ...target} = command;
    // Follow the signal's abort state, independently of events on the caller's signal.
    const cancellation = signal === undefined ? undefined : AbortSignal.any([signal]);
    return new Promise(resolve => {
      let settled = false;
      const finish = (value: RuntimeWriteResult, release: boolean) => {
        if (release) {
          if (session.runtimeWrite === pending) session.runtimeWrite = undefined;
          cancelTimer();
        }
        if (settled) return;
        settled = true;
        cancellation?.removeEventListener('abort', onAbort);
        if (!value.ok) resolve({...value, requestId});
        else resolve({ok: true, result: {...value.result, ...target, requestedValue, requestId,
          run: {...session.identity}, releaseId: this.release.releaseId}});
      };
      const onAbort = () => {
        finish(runtimeWriteUnconfirmed('cancelled'), false);
        try { session.port.postMessage({...envelope, type: 'runtime-write-cancel'}); }
        catch { /* The Worker can still retire the request at its deadline. */ }
      };
      const timeout = () => finish(runtimeWriteUnconfirmed('timeout'), true);
      const pending: PendingRuntimeWrite = {requestId, writeSequence,
        expire: () => { if (interactionNow() >= deadline) timeout(); },
        retire: reason => finish(runtimeWriteUnconfirmed(reason), true),
        reply: value => {
          if (interactionNow() >= deadline) { timeout(); return; }
          const result = readRuntimeWriteResult(value);
          if (result) finish(result, true);
        },
      };
      const cancelTimer = scheduleRuntimeWriteDeadline(deadline, timeout);
      session.runtimeWrite = pending;
      cancellation?.addEventListener('abort', onAbort, {once: true});
      try { session.port.postMessage({...envelope, type: 'runtime-write-request', command, deadline}); }
      catch { finish(runtimeWriteError('dispatch_failed'), true); }
    });
  }
  private runtimePropertiesSupport(runId: string): 'available' | 'not_ready' | 'unsupported' | 'run_ended' | 'not_found' {
    const session = this.active;
    if (session?.identity.runId !== runId) return this.runtimePropertiesVersions.has(runId) ? 'run_ended' : 'not_found';
    if (session.state === 'stopping' || session.settled) return 'run_ended';
    if (session.state !== 'running') return 'not_ready';
    return this.runtimePropertiesVersions.get(runId) === true ? 'available' : 'unsupported';
  }
  runtimePropertiesState(runId: string): RuntimePropertiesState {
    const supported = this.runtimePropertiesVersions.get(runId) ?? null;
    return {supported, ready: this.runtimePropertiesSupport(runId) === 'available', ...(supported ? {
      version: RUNTIME_PROPERTIES_VERSION, supportedExportTypes: ['bool', 'int', 'float', 'string'] as const,
      supportedNativeProperties: ['Node2D.position', 'Node2D.rotation', 'CanvasItem.visible'],
    } : {})};
  }
  describeRuntimeProperties(input: DescribeInput, signal?: AbortSignal): Promise<PropertyResult<'describe'>> {
    return this.accessRuntimeProperties('describe', input, signal);
  }
  readRuntimeProperties(input: ReadInput, signal?: AbortSignal): Promise<PropertyResult<'read'>> {
    return this.accessRuntimeProperties('read', input, signal);
  }
  writeRuntimeProperty(input: WriteInput, signal?: AbortSignal): Promise<PropertyResult<'write'>> {
    return this.accessRuntimeProperties('write', input, signal);
  }
  private accessRuntimeProperties<K extends PropertyKind>(kind: K, input: unknown, signal?: AbortSignal): Promise<PropertyResult<K>> {
    const prepared = prepareRuntimeProperties(kind, input, signal);
    if (!prepared.ok) return Promise.resolve(prepared);
    const {runId, timeoutMs, command} = prepared.result;
    const support = this.runtimePropertiesSupport(runId);
    if (support !== 'available') return Promise.resolve(runtimePropertiesError(support));
    const session = this.active!;
    session.runtimeWrite?.expire(); session.runtimeProperties?.expire(); session.runtimeMethod?.expire();
    if (session.runtimeWrite || session.runtimeProperties || session.runtimeMethod || session.accessSequence >= Number.MAX_SAFE_INTEGER)
      return Promise.resolve(runtimePropertiesError('busy'));
    const accessSequence = ++session.accessSequence, requestId = runId + ':' + accessSequence;
    const deadline = interactionNow() + timeoutMs;
    const envelope = {...session.identity, protocolVersion: WORKER_PROTOCOL, accessSequence, requestId};
    const receipt: Correlation = {requestId, accessSequence, run: {...session.identity}, releaseId: this.release.releaseId,
      path: command.path, expectedInstanceId: command.expectedInstanceId};
    const cancellation = signal === undefined ? undefined : AbortSignal.any([signal]);
    return new Promise(resolve => {
      let settled = false;
      const finish = (value: NativeResult<ResultByKind[K]>, release: boolean) => {
        if (release) {
          if (session.runtimeProperties === pending) session.runtimeProperties = undefined;
          cancelTimer();
        }
        if (settled) return;
        settled = true; cancellation?.removeEventListener('abort', onAbort);
        let result: PropertyResult<K> = value.ok ? {ok: true, receipt, result: value.result} : {...value, receipt};
        if (new TextEncoder().encode(JSON.stringify(result)).byteLength > 65536) {
          const unknown = kind === 'describe' ? runtimePropertiesError('dispatch_failed', 'sdk') : runtimePropertiesUnconfirmed(kind, 'transport_lost', command);
          result = unknown.ok ? {ok: true, receipt, result: unknown.result} : {...unknown, receipt};
        }
        resolve(result);
      };
      const uncertain = (reason: AccessReason, release: boolean) => finish(kind === 'describe' ?
        runtimePropertiesError(reason === 'transport_lost' ? 'dispatch_failed' : reason as 'timeout' | 'cancelled' | 'run_ended', 'sdk') :
        runtimePropertiesUnconfirmed(kind, reason, command), release);
      const onAbort = () => {
        uncertain('cancelled', false);
        try {session.port.postMessage({...envelope, type: 'runtime-property-cancel'});} catch { /* Deadline still applies. */ }
      };
      const timeout = () => uncertain('timeout', true);
      const pending: PendingRuntimeProperty = {requestId, accessSequence, kind,
        expire: () => {if (interactionNow() >= deadline) timeout();},
        retire: reason => uncertain(reason, true),
        reply: value => {
          if (interactionNow() >= deadline) {timeout(); return;}
          const result = readNativePropertyResult(command, value);
          if (result) finish(result, true);
        },
      };
      const cancelTimer = scheduleRuntimeWriteDeadline(deadline, timeout);
      session.runtimeProperties = pending;
      cancellation?.addEventListener('abort', onAbort, {once: true});
      try {session.port.postMessage({...envelope, type: 'runtime-property-request', command, deadline});}
      catch {finish(runtimePropertiesError('dispatch_failed'), true);}
    });
  }
  runtimeCallState(runId: string): RuntimeCallState {
    const supported = this.runtimeCallVersions.get(runId) ?? null;
    const ready = supported === true && this.active?.identity.runId === runId && this.active.state === 'running' && !this.active.settled;
    return {supported, ready, ...(supported ? {version: RUNTIME_CALL_VERSION} : {})};
  }

  describeRuntimeMethods(input: DescribeMethodsInput, signal?: AbortSignal, absoluteDeadline?: number): Promise<MethodDescriptionResult> {
    return this.accessRuntimeMethod('describe', input, signal, absoluteDeadline) as Promise<MethodDescriptionResult>;
  }

  callRuntimeMethod(input: CallMethodInput, signal?: AbortSignal, absoluteDeadline?: number): Promise<MethodCallResult> {
    return this.accessRuntimeMethod('invoke', input, signal, absoluteDeadline) as Promise<MethodCallResult>;
  }

  private accessRuntimeMethod(kind: MethodKind, input: unknown, signal?: AbortSignal, absoluteDeadline?: number):
    Promise<MethodDescriptionResult | MethodCallResult> {
    const prepared = prepareRuntimeMethod(kind, input, this.release.releaseId, signal, absoluteDeadline);
    if (!prepared.ok) return Promise.resolve(prepared);
    const {runId, deadline, command} = prepared.result;
    const session = this.active;
    if (session?.identity.runId !== runId) return Promise.resolve(runtimeMethodError(this.runtimeCallVersions.has(runId) ? 'run_ended' : 'not_found'));
    if (session.state === 'stopping' || session.settled) return Promise.resolve(runtimeMethodError('run_ended'));
    if (session.state !== 'running') return Promise.resolve(runtimeMethodError('not_ready'));
    if (!this.runtimeCallState(runId).ready) return Promise.resolve(runtimeMethodError('unsupported'));
    if (interactionNow() >= deadline) return Promise.resolve(runtimeMethodError('timeout'));
    session.runtimeWrite?.expire(); session.runtimeProperties?.expire(); session.runtimeMethod?.expire();
    if (session.runtimeWrite || session.runtimeProperties || session.runtimeMethod || session.accessSequence >= Number.MAX_SAFE_INTEGER)
      return Promise.resolve(runtimeMethodError('busy'));
    const accessSequence = ++session.accessSequence, requestId = runId + ':' + accessSequence;
    const envelope = {...session.identity, protocolVersion: WORKER_PROTOCOL, accessSequence, requestId};
    const receipt: MethodReceipt = {requestId, accessSequence, run: {...session.identity}, releaseId: this.release.releaseId,
      path: command.path, expectedInstanceId: command.expectedInstanceId, ...(command.method === undefined ? {} : {method: command.method})};
    const cancellation = signal === undefined ? undefined : AbortSignal.any([signal]);
    return new Promise(resolve => {
      let settled = false, sent = false;
      const finish = (value: NativeMethodResult, release: boolean) => {
        if (release) {
          if (session.runtimeMethod === pending) session.runtimeMethod = undefined;
          cancelTimer();
        }
        if (settled) return;
        settled = true;
        cancellation?.removeEventListener('abort', onAbort);
        const output = publicMethodResult(value, receipt);
        resolve(new TextEncoder().encode(JSON.stringify(output)).byteLength <= 65_536 ? output :
          publicMethodResult(uncertainMethod(command, 'transport_lost', 'sdk'), receipt));
      };
      const uncertain = (reason: MethodUncertainReason, release: boolean) =>
        finish(sent ? uncertainMethod(command, reason, 'sdk') : runtimeMethodError(reason === 'transport_lost' ? 'dispatch_failed' : reason), release);
      const timeout = () => uncertain('timeout', true);
      const onAbort = () => {
        if (interactionNow() >= deadline) {timeout(); return;}
        uncertain('cancelled', !sent);
        if (sent) {
          try {session.port.postMessage({...envelope, type: 'runtime-method-cancel'});} catch { /* Original deadline still applies. */ }
        }
      };
      const pending: PendingRuntimeMethod = {requestId, accessSequence, kind,
        expire: () => {if (interactionNow() >= deadline) timeout();},
        retire: reason => uncertain(reason, true),
        reply: raw => {
          if (interactionNow() >= deadline) {timeout(); return;}
          const result = readNativeMethodResult(command, raw, true);
          if (result) finish(result, true);
        },
      };
      const cancelTimer = scheduleRuntimeWriteDeadline(deadline, timeout);
      session.runtimeMethod = pending;
      if (cancellation?.aborted) {onAbort(); return;}
      cancellation?.addEventListener('abort', onAbort, {once: true});
      if (interactionNow() >= deadline) {timeout(); return;}
      try {
        session.port.postMessage({...envelope, type: 'runtime-method-request', command, deadline});
        sent = true;
      } catch {finish(runtimeMethodError('dispatch_failed'), true);}
    });
  }

  private observeRuntime(kind: 'tree', input: RuntimeTreeInput, signal?: AbortSignal, absoluteDeadline?: number): Promise<ObservationResult<RuntimeTreeSnapshot>>;
  private observeRuntime(kind: 'node', input: RuntimeNodeInput, signal?: AbortSignal): Promise<ObservationResult<RuntimeNodeSnapshot>>;
  private observeRuntime(kind: RuntimeObservationQuery['kind'], input: RuntimeTreeInput | RuntimeNodeInput, signal?: AbortSignal, absoluteDeadline?: number):
    Promise<ObservationResult<ObservationSnapshot>> {
    const prepared = prepareRuntimeObservation(kind, input, signal);
    if (!prepared.ok) return Promise.resolve(prepared);
    const {runId, query, timeoutMs} = prepared.result;
    const support = this.observationSupport(runId);
    if (support !== 'available') return Promise.resolve(observationError(support));
    const session = this.active!;
    if (session.observation) return Promise.resolve(observationError('busy'));
    const id = crypto.randomUUID(), started = interactionNow(), deadline = absoluteDeadline ?? started + timeoutMs;
    if (!Number.isFinite(deadline) || deadline > started + 30_000) return Promise.resolve(observationError('invalid_input'));
    if (deadline <= started) return Promise.resolve(observationError('timeout'));
    const envelope = {...session.identity, protocolVersion: WORKER_PROTOCOL, requestId: id};
    return new Promise(resolve => {
      const finish = (result: ObservationResult<ObservationSnapshot>): boolean => {
        if (session.observation?.id !== id) return false;
        session.observation = undefined;
        clearTimeout(timer);
        if (signal) EventTarget.prototype.removeEventListener.call(signal, 'abort', onAbort);
        resolve(result);
        return true;
      };
      const onAbort = () => {
        if (!finish(observationError('cancelled'))) return;
        try { session.port.postMessage({...envelope, type: 'runtime-observation-cancel'}); }
        catch { /* Host and Worker still retire the expired request independently. */ }
      };
      const timer = setTimeout(() => finish(observationError('timeout')), Math.max(0, deadline - interactionNow()));
      session.observation = {id, deadline, query, finish};
      if (signal) EventTarget.prototype.addEventListener.call(signal, 'abort', onAbort, {once: true});
      try { session.port.postMessage({...envelope, type: 'runtime-observation-request', query, deadline}); }
      catch { finish(observationError('observation_failed')); }
    });
  }
  gameProbeState(runId: string): GameProbeState {
    const supported = this.gameProbeVersions.get(runId) ?? null;
    return {supported, ready: supported === true && this.active?.identity.runId === runId && this.active.state === 'running',
      ...(supported ? {version: GAME_PROBE_VERSION} : {})};
  }

  previewViewport(runId: string) {
    const session = this.active;
    if (session?.identity.runId !== runId || session.state !== 'running') return;
    const {clientWidth: width, clientHeight: height} = session.frame;
    if (width > 0 && height > 0)
      return {width, height, dpr: presentationPixelRatio(globalThis.devicePixelRatio, session.maxDpr)};
  }

  gameProbe(input: GameProbeInput, signal?: AbortSignal, parkedStep?: number): Promise<GameProbeResult> {
    const prepared = prepareGameProbe(input, signal);
    if (!prepared.ok) return Promise.resolve(prepared);
    const {runId, query, timeoutMs} = prepared.result;
    if (parkedStep !== undefined && (!query.screenshot || !validParkedProbeStep(parkedStep)))
      return Promise.resolve(gameProbeError('invalid_input'));
    const session = this.active;
    if (session?.identity.runId !== runId)
      return Promise.resolve(gameProbeError(this.gameProbeVersions.has(runId) ? 'run_ended' : 'not_found'));
    if (session.state === 'stopping' || session.settled) return Promise.resolve(gameProbeError('run_ended'));
    if (session.state !== 'running') return Promise.resolve(gameProbeError('not_ready'));
    if (!this.gameProbeState(runId).ready) return Promise.resolve(gameProbeError('unsupported'));
    if (session.probe || query.screenshot && session.capture) return Promise.resolve(gameProbeError('busy'));
    if (session.probeSequence === Number.MAX_SAFE_INTEGER) return Promise.resolve(gameProbeError('busy'));
    const id = runId + ':probe:' + ++session.probeSequence, deadline = interactionNow() + timeoutMs;
    const receipt = {run: {...session.identity}, requestId: id, releaseId: this.release.releaseId};
    const envelope = {...session.identity, protocolVersion: WORKER_PROTOCOL, requestId: id};
    return new Promise(resolve => {
      let settled = false;
      const finish = (result: GameProbeResult) => {
        if (settled) return;
        settled = true;
        stopTimer();
        if (signal) EventTarget.prototype.removeEventListener.call(signal, 'abort', abort);
        resolve(result);
      };
      const cancel = (code: 'cancelled' | 'timeout') => {
        finish(gameProbeError(code, undefined, receipt));
        if (session.probe?.id !== id) return;
        try { session.port.postMessage({...envelope, type: 'game-probe-cancel'}); }
        catch { /* The original deadline also bounds the Worker request. */ }
      };
      const abort = () => cancel(interactionNow() >= deadline ? 'timeout' : 'cancelled');
      const stopTimer = scheduleRuntimeWriteDeadline(deadline, () => cancel('timeout'));
      if (signal) EventTarget.prototype.addEventListener.call(signal, 'abort', abort, {once: true});
      if (signal && readAborted.call(signal)) { finish(gameProbeError('cancelled')); return; }
      session.probe = {id, query, deadline, receipt, finish, parkedStep};
      try { session.port.postMessage({...envelope, type: 'game-probe-request', query, deadline, firstParkedStep: parkedStep}); }
      catch { session.probe = undefined; finish(gameProbeError('probe_failed', 'dispatch_failed')); }
    });
  }
  screenshot(input: ScreenshotInput, signal?: AbortSignal): Promise<InteractionResult<GameScreenshot>> {
    const {runId, timeoutMs = 5000} = input ?? {};
    if (!validInteractionId(runId) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_WAIT_MS)
      return Promise.resolve(interactionError('invalid_input'));
    try { if (signal !== undefined && readAborted.call(signal)) return Promise.resolve(interactionError('cancelled')); }
    catch { return Promise.resolve(interactionError('invalid_input')); }
    const support = this.interactionSupport(runId);
    if (support !== 'available') return Promise.resolve(interactionError(support));
    const s = this.active!;
    if (s.capture || s.probe?.query.screenshot) return Promise.resolve(interactionError('busy'));
    const id = crypto.randomUUID(), deadline = interactionNow() + timeoutMs;
    return new Promise(resolve => {
      const onAbort = () => {
        finish(interactionError('cancelled'));
        if (s.capture?.id !== id) return;
        try { s.port.postMessage({...s.identity, protocolVersion: WORKER_PROTOCOL, type: 'capture-cancel', requestId: id}); }
        catch { /* The capture deadline bounds work after a lost cancellation. */ }
      };
      const timer = setTimeout(() => finish(interactionError('timeout')), timeoutMs);
      let settled = false;
      const finish = (result: InteractionResult<GameScreenshot>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (signal) EventTarget.prototype.removeEventListener.call(signal, 'abort', onAbort);
        resolve(result);
      };
      s.capture = {id, deadline, finish};
      if (signal) EventTarget.prototype.addEventListener.call(signal, 'abort', onAbort, {once: true});
      try { s.port.postMessage({...s.identity, protocolVersion: WORKER_PROTOCOL, type: 'capture-request', requestId: id, deadline}); }
      catch { s.capture = undefined; finish(interactionError('capture_failed')); }
    });
  }
  inputScriptState(runId: string): InputScriptState {
    const supported = this.inputScriptVersions.get(runId) ?? null;
    const session = this.active?.identity.runId === runId ? this.active : undefined;
    return {supported, ready: supported === true && session?.state === 'running',
      ...(session?.inputScriptDevices ? {devices: true} : {}),
      ...(session?.inputScriptHoldMilliseconds ? {holdMilliseconds: true} : {})};
  }

  runGameInputScript(input: InputScriptInput, signal?: AbortSignal): Promise<InputScriptResult> {
    const prepared = prepareInputScript(input, signal);
    if (!prepared.ok) return Promise.resolve(prepared);
    const {runId, command, deadline} = prepared;
    const session = this.active;
    if (!session || session.identity.runId !== runId)
      return Promise.resolve(inputScriptFailure(this.inputScriptVersions.has(runId) ? 'run_ended' : 'not_found'));
    if (session.state === 'stopping' || session.settled) return Promise.resolve(inputScriptFailure('run_ended'));
    if (session.state !== 'running') return Promise.resolve(inputScriptFailure('not_ready'));
    if (!this.inputScriptState(runId).ready) return Promise.resolve(inputScriptFailure('unsupported'));
    if (!('actionName' in command) && !session.inputScriptDevices) return Promise.resolve(inputScriptFailure('unsupported'));
    if ('requireUnscaled60Hz' in command && !session.inputScriptHoldMilliseconds) return Promise.resolve(inputScriptFailure('unsupported'));
    if (this.options.container.ownerDocument.visibilityState === 'hidden') return Promise.resolve(inputScriptFailure('hidden'));
    if (session.inputScript || session.inputScriptSequence === 0xffffffff) return Promise.resolve(inputScriptFailure('busy'));
    const sequence = ++session.inputScriptSequence;
    const receipt: InputScriptReceipt = {run: {...session.identity}, releaseId: this.release.releaseId,
      requestId: inputScriptRequestId(runId, sequence), sequence};
    const envelope = {...session.identity, protocolVersion: WORKER_PROTOCOL,
      releaseId: receipt.releaseId, sequence, requestId: receipt.requestId};
    return new Promise(resolve => {
      let settled = false;
      let stopTimer: (() => void) | undefined;
      let drain: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: InputScriptResult) => {
        if (settled) return;
        settled = true;
        stopTimer?.();
        if (signal) EventTarget.prototype.removeEventListener.call(signal, 'abort', abort);
        resolve(result);
      };
      const pending: NonNullable<Session['inputScript']> = {receipt, command, deadline, retire: result => {
        if (session.inputScript !== pending) return;
        session.inputScript = undefined;
        clearTimeout(drain);
        finish(result);
      }};
      const cancel = (reason: 'timeout' | 'cancelled') => {
        if (settled || session.inputScript !== pending) return;
        finish(inputScriptFailure(reason, receipt, 'outcome_unknown'));
        drain = setTimeout(() => {
          if (this.live(session) && session.inputScript === pending)
            this.beginStop(session, 'runtime-failed', 'Input script cleanup was not confirmed');
        }, Math.max(0, Math.min(deadline, interactionNow()) + INPUT_SCRIPT_DRAIN_MS - interactionNow()));
        try { session.port.postMessage({...envelope, type: 'input-script-cancel'}); }
        catch { /* Only the original session can be stopped by the drain timer. */ }
      };
      const abort = () => cancel(interactionNow() >= deadline ? 'timeout' : 'cancelled');
      session.inputScript = pending;
      if (signal) EventTarget.prototype.addEventListener.call(signal, 'abort', abort, {once: true});
      if (signal && readAborted.call(signal)) { pending.retire(inputScriptFailure('cancelled')); return; }
      if (interactionNow() >= deadline) { pending.retire(inputScriptFailure('timeout')); return; }
      try {
        session.port.postMessage({...envelope, type: 'input-script-request', command, deadline});
        stopTimer = scheduleRuntimeWriteDeadline(deadline, () => cancel('timeout'));
      } catch { pending.retire(inputScriptFailure('dispatch_failed', receipt)); }
    });
  }

  gameInput(input: GameInput): InteractionResult<{operationId: string}> {
    const gesture = readGesture(input?.gesture);
    if (!gesture || !validInteractionId(input?.runId)) return interactionError('invalid_input');
    const support = this.interactionSupport(input.runId);
    if (support !== 'available') return interactionError(support);
    const s = this.active!;
    if (s.input) return interactionError('busy');
    const operationId = crypto.randomUUID(), started = interactionNow();
    const receipt: InputReceipt = {operationId, run: {...s.identity}, status: 'pending',
      down: 'unconfirmed', up: 'unconfirmed', nativeConsumption: 'unconfirmed'};
    const record: InputRecord = {receipt, deadline: started + INPUT_RECEIPT_MS, waiters: new Set(),
      timer: setTimeout(() => this.expireInput(record), INPUT_RECEIPT_MS)};
    s.input = record;
    this.inputRecords.set(operationId, record);
    try {
      s.port.postMessage({...s.identity, protocolVersion: WORKER_PROTOCOL, type: 'input-request',
        operationId, sequence: ++s.inputSequence, gesture, deadline: started + INPUT_START_MS});
    } catch {
      s.input = undefined;
      this.settleInput(record, undispatched('transport'));
    }
    return interactionOk({operationId});
  }
  waitForInput(input: WaitForInput, signal?: AbortSignal): Promise<InteractionResult<{outcome: 'settled' | 'pending' | 'timeout'; operation: InputReceipt}>> {
    const {runId, operationId, timeoutMs = 5000} = input ?? {};
    if (!validInteractionId(runId) || !validInteractionId(operationId) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_WAIT_MS)
      return Promise.resolve(interactionError('invalid_input'));
    try { if (signal !== undefined && readAborted.call(signal)) return Promise.resolve(interactionError('cancelled')); }
    catch { return Promise.resolve(interactionError('invalid_input')); }
    const record = this.inputRecords.get(operationId);
    if (!record || record.receipt.run.runId !== runId) return Promise.resolve(interactionError('not_found'));
    this.expireInput(record);
    const status = () => ({outcome: record.receipt.status === 'pending' ? 'pending' as const : 'settled' as const,
      operation: {...record.receipt, run: {...record.receipt.run}}});
    if (timeoutMs === 0 || record.receipt.status !== 'pending') return Promise.resolve(interactionOk(status()));
    if (this.inputWaiters >= MAX_INPUT_WAITERS) return Promise.resolve(interactionError('busy'));
    return new Promise(resolve => {
      const finish = (result: Awaited<ReturnType<WorkerPreviewRunner['waitForInput']>>) => {
        if (!record.waiters.delete(onSettlement)) return;
        this.inputWaiters--;
        clearTimeout(timer);
        if (signal) EventTarget.prototype.removeEventListener.call(signal, 'abort', onAbort);
        resolve(result);
      };
      const onSettlement = () => finish(interactionOk(status()));
      const onAbort = () => finish(interactionError('cancelled'));
      const timer = setTimeout(() => {
        this.expireInput(record);
        const snapshot = status();
        finish(interactionOk({...snapshot, outcome: snapshot.outcome === 'pending' ? 'timeout' : 'settled'}));
      }, timeoutMs);
      this.inputWaiters++;
      record.waiters.add(onSettlement);
      if (signal) EventTarget.prototype.addEventListener.call(signal, 'abort', onAbort, {once: true});
    });
  }
  private expireInput(record: InputRecord) {
    if (interactionNow() >= record.deadline)
      this.settleInput(record, {down: 'unconfirmed', up: 'unconfirmed'});
  }
  private settleInput(record: InputRecord, evidence: InputEvidence) {
    if (record.receipt.status !== 'pending') return;
    clearTimeout(record.timer);
    record.receipt = {...record.receipt, ...evidence, status: inputStatus(evidence)};
    for (const notify of record.waiters) notify();
    while (this.inputRecords.size > MAX_RECEIPTS) {
      const oldest = this.inputRecords.keys().next().value;
      if (oldest === undefined) break;
      this.inputRecords.delete(oldest);
    }
  }
  probeStableLiveStore(input:LiveGameProbeInput,signal?:AbortSignal) {
    return readStableLiveStoreProbe(this,input,signal);
  }

  readLiveStore(input: Omit<LiveStoreInput<Extract<LiveStoreCommand,{kind:'read'}>>,'kind'>, signal?:AbortSignal) {
    return this.requestLiveStore(input, signal, 'read');
  }

  readLiveStoreHistory(input: Omit<LiveStoreInput<Extract<LiveStoreCommand,{kind:'history'}>>,'kind'>,signal?:AbortSignal) {
    return this.requestLiveStore(input, signal, 'history');
  }

  controlLivePlaytest(input: LiveStoreInput<Exclude<LiveStoreCommand,{kind:'read'|'history'|'operation'}>>, signal?:AbortSignal) {
    return this.requestLiveStore(input, signal);
  }

  getLivePlaytestOperation(input: {runId:string;owner:number;operationId:number;timeoutMs?:number}, signal?:AbortSignal) {
    return this.requestLiveStore(input, signal, 'operation');
  }

  private requestLiveStore(input:unknown, signal?:AbortSignal, kind?:'read'|'history'|'operation'):Promise<LiveStoreResult> {
    let runId:unknown, timeoutMs:unknown, command:LiveStoreCommand|undefined;
    try {
      const sanitized = snapshotRuntimePropertyData(input);
      if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) return Promise.resolve(liveStoreError('invalid_input'));
      const {runId:target, timeoutMs:timeout=5000, ...request} = sanitized as Record<string,unknown>;
      runId = target;
      timeoutMs = timeout;
      if (kind && Object.hasOwn(request,'kind')) return Promise.resolve(liveStoreError('invalid_input'));
      command = readLiveStoreCommand(kind ? {...request,kind} : request);
      if (!command || kind === undefined && (command.kind === 'read' || command.kind === 'history' || command.kind === 'operation') ||
        !validInteractionId(runId) || !liveStoreSequence(timeoutMs) || timeoutMs > MAX_LIVE_STORE_TIMEOUT_MS)
        return Promise.resolve(liveStoreError('invalid_input'));
      if (signal && readAborted.call(signal)) return Promise.resolve(liveStoreError('cancelled'));
    } catch { return Promise.resolve(liveStoreError('invalid_input')); }

    const target = this.active;
    if (target?.identity.runId !== runId) return Promise.resolve(liveStoreError('not_found'));
    if (target.state === 'stopping' || target.settled) return Promise.resolve(liveStoreError('run_ended'));
    if (target.state !== 'running') return Promise.resolve(liveStoreError('not_ready'));
    if (target.liveStoreVersion !== 1) return Promise.resolve(liveStoreError('unsupported'));
    if (target.liveStore || target.liveStoreSequence >= Number.MAX_SAFE_INTEGER) return Promise.resolve(liveStoreError('busy'));

    const id = ++target.liveStoreSequence, deadline = interactionNow() + timeoutMs;
    const request = command;
    return new Promise(resolve => {
      const finish = (result:LiveStoreResult) => {
        if (target.liveStore?.id !== id) return;
        target.liveStore = undefined;
        clearTimeout(timer);
        if (signal) EventTarget.prototype.removeEventListener.call(signal,'abort',abort);
        resolve(result);
      };
      const abort = () => {
        finish(liveStoreError('cancelled'));
        this.sendProjectCommand(target,{channel:LIVE_STORE_CHANNEL,kind:'cancel',request:id});
      };
      const timer = setTimeout(() => finish(liveStoreError('timeout')), timeoutMs);
      target.liveStore = {id,command:request,deadline,finish};
      if (signal) EventTarget.prototype.addEventListener.call(signal,'abort',abort,{once:true});
      if (signal && readAborted.call(signal)) { abort(); return; }
      if (!this.sendProjectCommand(target,{channel:LIVE_STORE_CHANNEL,request:id,deadline,command:request}))
        finish(liveStoreError('busy'));
    });
  }

  command(data: Record<string, unknown>): boolean {
    return this.active ? this.sendProjectCommand(this.active,data) : false;
  }

  private sendProjectCommand(s:Session,data:Record<string,unknown>):boolean {
    if (!this.live(s) || s.state !== 'running' || !isProjectData(data)) return false;
    let snapshot:Record<string,unknown>,bytes:number;
    try{snapshot=structuredClone(data);bytes=workerProjectCommandBytes(snapshot);}catch{return false;}
    const commandSequence=s.commandSequence+1;if(!s.commands.reserve(commandSequence,bytes))return false;
    s.commandSequence=commandSequence;
    try{s.port.postMessage({...s.identity,protocolVersion:WORKER_PROTOCOL,type:'project-command',commandSequence,data:snapshot});return true;}
    catch{s.commands.release(commandSequence);return false;}
  }
  async dispose(): Promise<void> { this.disposed = true; await this.stop(); this.listeners.clear(); }
}
