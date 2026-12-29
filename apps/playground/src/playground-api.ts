import type {CandidateOptions} from './playtest-candidate';
import {candidateChecks} from '@godot-js/engine/playtest/session';
import type {LifecycleQuery, WaitLifecycleEvents} from './lifecycle-events.ts';
import { listOnlinePlaytestFeedback, listOnlinePlaytestReleases, validPlaytestVersion,
  type PlaytestInbox, type PlaytestPublishedProject } from './playtest-online-feedback.ts';
import type {FacadeReply, SelectedRuntimeMethod, SummerMethodBackend} from './summer-adapter';
import {SUMMER_OPERATION_SPECS, type SummerOperation} from './summer-operation-spec.ts';
import type {
  createDebugRecorder, DebugBuild, DebugCheck, DebugRun, DebugContext, DebugExit, ReadRunEventsOptions,
} from './debug-api';
import type {WorkerRunIdentity} from '@godot-js/engine/browser/dedicated/worker-protocol';
import {MAX_PLAYTEST_EXCERPT_POSITIONS, MAX_PLAYTEST_FILE_BYTES, MAX_PLAYTEST_STORE_TASKS, PlaytestArchiveError, isPlaytestFeedbackId, isPlaytestFrameId,
  type PlaytestArchive, type PlaytestCaptureShareSelection, type PlaytestClipAddress, type PlaytestFeedbackShareSelection, type PlaytestFrameSelector,
  type PlaytestLiveCaptureShareSelection, type PlaytestStoreTask, type StorePlanOptions, correlateStoreResults} from '@godot-js/engine/playtest/archive';
import {MAX_PLAYTEST_STEPS, isPlaytestReplayRate, validPlaytestStep, type PlaytestStepRequest} from '@godot-js/engine/playtest/game';
import type {createPlaytestPanel, PlaytestCaptureIdentity, PlaytestCaptureObserver, PlaytestContinuationInput, PlaytestRenderEvidenceInput, PlaytestReplayInput, PlaytestReplayObserver, PlaytestResumeReplayInput, PlaytestScrubInput, PlaytestSeekReplayInput, PlaytestStepReplayInput, PlaytestStopReplayInput} from './workbench/playtest-panel';
import {PlaytestWriteUnconfirmedError} from '@godot-js/engine/playtest/recording';
import {snapshotRuntimePropertyData, prepareRuntimeProperties, runtimePropertiesError, type DescribeInput, type ReadInput, type WriteInput, type PropertyKind, type PropertyResult, prepareRuntimeObservation, prepareRuntimeSet, runtimeWriteError, type GameInput, type GameScreenshot, type InteractionResult,
  type ObservationResult, type PreparedRuntimeObservation, type RuntimeNodeInput, type RuntimeTreeInput, type ScreenshotInput,
  type RuntimeSetInput, type RuntimeSetResult, type WaitForInput, type WorkerPreviewRunner,
  gameProbeError, prepareGameProbe, type GameProbeInput, type GameProbeResult, runtimeMethodError, type DescribeMethodsInput, type CallMethodInput,
  inputScriptFailure, type InputScriptInput, type RuntimeScriptDiagnostics, type LiveStoreResult, type LiveGameProbeInput, type LiveGameProbeResult} from '@godot-js/engine/browser/dedicated/worker-runner';

type Recorder = ReturnType<typeof createDebugRecorder>;
type ErrorCode = 'invalid_input' | 'not_found' | 'invalid_cursor' | 'revision_conflict' |
  'not_ready' | 'unsupported' | 'busy' | 'cancelled' | 'write_unconfirmed';
type ToolError = {ok: false; error: {code: ErrorCode; message: string}};
type ProjectInput = {projectId: string; expectedEditorRevision: number};
type DiagnosticInput = {projectId: string; editorRevision: number; checkId?: string; attemptId?: string; runId?: string; path?: string};
type DiagnosticRecordsInput = Pick<DiagnosticInput, 'projectId' | 'editorRevision' | 'checkId' | 'attemptId'>;
type ExitDiagnostic = Pick<NonNullable<DebugExit['report']['diagnostic']>, 'source' | 'message' | 'name' | 'filename' | 'line' | 'column'>;
export interface SummerDiagnosticsData {
  projectId: string;
  editorRevision: number;
  check: Pick<DebugCheck, 'checkId' | 'status' | 'sourceHash' | 'diagnostics' | 'error'> | null;
  build: Pick<DebugBuild, 'attemptId' | 'status' | 'sourceHash' | 'diagnostics' | 'error' | 'artifact' | 'preview'> | null;
  run: null | {availability: 'unavailable'; runId: string; attemptId: string} |
    {availability: 'retained'; identity: WorkerRunIdentity; attemptId: string; releaseId: string; artifactId: string;
      state: DebugRun['state']; exit: null | {evidence: DebugExit['evidence']; reason: DebugExit['report']['reason']; diagnostic: ExitDiagnostic | null}};
}
type DebuggerErrorEntry = {source: 'runtime-binding' | 'godotjs-script'; diagnostic: NonNullable<DebugExit['report']['diagnostic']>};
type ScriptDiagnosticQuery = {runId: string; maxErrors?: number; includeStack?: boolean};

export type SummerDebuggerErrorsData = {
  projectId: string;
  editorRevision: number;
  build?: Pick<DebugBuild, 'attemptId' | 'sourceHash'>;
  runId?: string;
  capture?: Pick<RuntimeScriptDiagnostics, 'capture' | 'accepted' | 'omitted' | 'truncated'>;
} & (
  | {status: 'observed'; entries: DebuggerErrorEntry[]}
  | {status: 'pending' | 'no_reported_error'; entries: []}
  | {status: 'no_session'; entries: []; reason: 'no_retained_attempt' | 'attempt_ended_without_session'}
  | {status: 'unavailable'; entries: []; reason: 'run_evicted' | 'capture_unconfirmed'}
);
export type SummerScriptErrorsData = DebugCheck & {path: string};
type WaitInput = ({attemptId: string; runId?: never} | {runId: string; attemptId?: never}) & {
  until: 'running' | 'exited';
  timeoutMs?: number;
};
type WaitResult = {
  outcome: 'reached' | 'no_session' | 'exited_before_condition' | 'timeout';
  build?: DebugBuild;
  run?: DebugRun;
};
type Capability = 'available' | 'not_ready' | 'unsupported';
export interface ProjectContextData extends DebugContext {
  capabilities: {check: Capability; play: Capability; wait_for_event: 'available'; stop: Capability};
}
export interface SummerProjectContextData extends ProjectContextData {
  capabilityDetails?: {
    operations: SummerOperation[];
    pendingAttemptId: string | null;
    run: null | Pick<DebugRun, 'runId' | 'projectId' | 'revision' | 'state'> & {
      releaseId: string;
      capabilities: ReturnType<typeof runtimeCapabilities>;
    };
  };
}
export type StopResult = ToolError | {ok: true; result:
  {status: 'stopping'; runId: string} | {status: 'exited'; runId: string; exit: DebugExit}};
type Observation = Pick<WorkerPreviewRunner, 'observationState' | 'getRuntimeTree' | 'inspectRuntimeNode'>;
type ObservationKind = PreparedRuntimeObservation['query']['kind'];
type ObservationInput<Kind extends ObservationKind> = Pick<PreparedRuntimeObservation, 'runId' | 'timeoutMs'> &
  Extract<PreparedRuntimeObservation['query'], {kind: Kind}>;

interface Actions {
  supportsProject(): boolean;
  check(path?: string): Promise<DebugCheck> | undefined;
  hasScript(path: string): boolean;
  play(): string | undefined;
  stopRun(runId: string): Promise<unknown> | undefined;
  interaction?(): Pick<WorkerPreviewRunner, 'interactionState' | 'screenshot' | 'gameInput' | 'waitForInput'> | undefined;
  observation?(): Observation | undefined;
  scriptDiagnostics?(): Pick<WorkerPreviewRunner, 'readScriptDiagnostics'> | undefined;
  runtimeWrite?(): Pick<WorkerPreviewRunner, 'runtimeWriteState' | 'setRuntimeProperty'> | undefined;
  runtimeProperties?(): Pick<WorkerPreviewRunner, 'runtimePropertiesState' | 'describeRuntimeProperties' | 'readRuntimeProperties' | 'writeRuntimeProperty'> | undefined;
  gameProbe?(): Pick<WorkerPreviewRunner, 'gameProbe' | 'gameProbeState' | 'probeStableLiveStore'> | undefined;
  inputScript?(): Pick<WorkerPreviewRunner, 'runGameInputScript' | 'inputScriptState'> | undefined;
  liveStore?(): Pick<WorkerPreviewRunner, 'readLiveStore' | 'readLiveStoreHistory' | 'controlLivePlaytest' | 'getLivePlaytestOperation'> | undefined;
  playtestArchive?(): ReturnType<typeof createPlaytestPanel> | undefined;
  runtimeCall?(): Pick<WorkerPreviewRunner, 'runtimeCallState' | 'describeRuntimeMethods' | 'callRuntimeMethod' | 'getRuntimeTree'> | undefined;
  summerCall?(input: unknown, signal?: AbortSignal, selected?: SelectedRuntimeMethod): Promise<FacadeReply>;
}

export interface PlaygroundApiCall {
  name: string;
  input: unknown;
  result: unknown;
}

const ok = <T>(result: T) => ({ok: true as const, result});
const fail = (code: ErrorCode, message: string): ToolError => ({ok: false, error: {code, message}});
const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;
const isRevision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const MAX_WAITERS = 16;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 60_000;
const readAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')!.get!;

function runtimeCapabilities(actions: Actions, runId: string) {
  return {
    interaction: actions.interaction?.()?.interactionState(runId) ?? {supported: false, ready: false},
    observation: actions.observation?.()?.observationState(runId) ?? {supported: false, ready: false},
    runtimeWrite: actions.runtimeWrite?.()?.runtimeWriteState(runId) ?? {supported: false, ready: false},
    runtimeProperties: actions.runtimeProperties?.()?.runtimePropertiesState(runId) ?? {supported: false, ready: false},
    runtimeCall: actions.runtimeCall?.()?.runtimeCallState(runId) ?? {supported: false, ready: false},
    gameProbe: actions.gameProbe?.()?.gameProbeState(runId) ?? {supported: false, ready: false},
    inputScript: actions.inputScript?.()?.inputScriptState(runId) ?? {supported: false, ready: false},
  };
}

function runtimeIdentity(run: DebugRun): WorkerRunIdentity {
  const {runId, revision, buildKey, generation, documentId, workerId, runConfigurationHash} = run;
  return {runId, revision, buildKey, generation, documentId, workerId, runConfigurationHash};
}

function projectDiagnosticRun(run: DebugRun): Extract<SummerDiagnosticsData['run'], {availability: 'retained'}> {
  const {state, attemptId} = run;
  const exit = run.exit;
  const diagnostic = exit?.report.diagnostic;
  return {
    availability: 'retained',
    identity: runtimeIdentity(run),
    attemptId, state, releaseId: run.release.releaseId, artifactId: run.artifact.artifactId,
    exit: exit ? {evidence: exit.evidence, reason: exit.report.reason, diagnostic: diagnostic ? {
      source: diagnostic.source, message: diagnostic.message, name: diagnostic.name,
      filename: diagnostic.filename, line: diagnostic.line, column: diagnostic.column,
    } : null} : null,
  };
}

export function createPlaygroundApi(recorder: Recorder, actions: Actions) {
  const debug = recorder.api;
  const observers = new Set<(call: PlaygroundApiCall) => void>();
  const waiting = new Set<() => void>();
  let waitsDisposed = false;

  function cancelWaits() {
    for (const cancel of waiting) cancel();
  }

  const invalidCursor = () => fail('invalid_cursor', '游标不属于当前页面事件流或超出范围');

  function recentLifecycleEvents(query: LifecycleQuery) {
    return recorder.lifecycle.accepts(query) ? ok(recorder.lifecycle.recent(query)) : invalidCursor();
  }

  function waitLifecycleEvents(query: LifecycleQuery, timeoutMs: number, signal?: AbortSignal):
    Promise<ReturnType<typeof ok<WaitLifecycleEvents>> | ToolError> {
    const log = recorder.lifecycle;
    if (!log.accepts(query)) return Promise.resolve(invalidCursor());
    if (waitsDisposed || (signal && readAborted.call(signal)))
      return Promise.resolve(fail('cancelled', '已取消等待'));
    if (waiting.size >= MAX_WAITERS) return Promise.resolve(fail('busy', '等待操作已达上限'));
    const since = query.since ?? log.head();
    const start = performance.now();
    return new Promise(resolve => {
      let settled = false;

      function finish(reply: ReturnType<typeof ok<WaitLifecycleEvents>> | ToolError) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        waiting.delete(cancel);
        if (signal) EventTarget.prototype.removeEventListener.call(signal, 'abort', cancel);
        resolve(reply);
      }

      const cancel = () => finish(fail('cancelled', '已取消等待'));
      function scan(timedOut = false) {
        if (settled) return;
        const page = log.read(since, query.kinds, query.limit);
        const matched = page.events.length > 0;
        if (matched || timedOut) finish(ok({
          ...page, matched, timed_out: !matched, waited_ms: performance.now() - start,
        }));
      }

      const unsubscribe = recorder.subscribe(scan);
      const timer = setTimeout(() => scan(true), timeoutMs);
      waiting.add(cancel);
      if (signal) EventTarget.prototype.addEventListener.call(signal, 'abort', cancel, {once: true});
      scan();
    });
  }

  function publish(name: string, input: unknown, result: unknown) {
    for (const observer of observers) {
      try { observer({name, input, result}); } catch { /* Diagnostics cannot change tool execution. */ }
    }
  }

  function tool<Args extends unknown[], Result>(name: string, execute: (...args: Args) => Result,
    projectResult?: (value: Awaited<Result>) => unknown, projectInput?: (input: unknown) => unknown) {
    return (...args: Args): Result => {
      const result = execute(...args);
      if (observers.size) {
        // Snapshot parameters at submission. Invalid or excessive inputs need no full UI copy.
        let input: unknown;
        try {
          const json = JSON.stringify(snapshotRuntimePropertyData(projectInput ? projectInput(args[0]) : args[0]));
          input = json === undefined ? {} : json.length <= 4096 ? JSON.parse(json) : {omitted: true};
        } catch { input = {omitted: true}; }
        const observed = (value: Awaited<Result>) => publish(name, input, projectResult ? projectResult(value) : value);
        if (result instanceof Promise) void result.then(observed, () => {});
        else observed(result as Awaited<Result>);
      }
      return result;
    };
  }

  function getProjectContext(): {ok: true; result: ProjectContextData} {
    const context = debug.getContext().result;
    const check: Capability = context.release.status === 'unsupported' ||
      context.projectId !== null && !actions.supportsProject() ? 'unsupported' :
      context.release.status === 'available' && context.projectId !== null ? 'available' : 'not_ready';
    const play: Capability = check !== 'available' ? check :
      context.preview.status === 'available' ? 'available' :
      context.preview.status === 'unsupported' ? 'unsupported' : 'not_ready';
    return ok({...context, capabilities: {check, play, wait_for_event: 'available' as const, stop: context.activeRunId ? 'available' as const : play}});
  }

  function getSummerProjectContext(includeCapabilities: boolean, pendingAttemptId: string | null): {ok: true; result: SummerProjectContextData} {
    const context = getProjectContext();
    if (!includeCapabilities) return context;
    const {activeRunId} = context.result;
    const observed = activeRunId ? debug.getRun(activeRunId) : undefined;
    const run = observed?.ok ? observed.result : null;
    return ok({...context.result, capabilityDetails: {
      operations: Object.keys(SUMMER_OPERATION_SPECS) as SummerOperation[],
      pendingAttemptId,
      run: run ? {runId: run.runId, projectId: run.projectId, revision: run.revision, state: run.state,
        releaseId: run.release.releaseId, capabilities: runtimeCapabilities(actions, run.runId)} : null,
    }});
  }

  function admit(input: ProjectInput, action: 'check' | 'play') {
    if (!isId(input?.projectId) || !isRevision(input.expectedEditorRevision)) {
      return fail('invalid_input', '需要项目 ID 和有效的编辑版本');
    }
    const {projectId, editorRevision, capabilities} = getProjectContext().result;
    if (projectId !== input.projectId || editorRevision !== input.expectedEditorRevision) {
      return fail('revision_conflict', '项目或编辑版本已变化，请重新读取项目上下文');
    }
    return capabilities[action] === 'available' ? undefined :
      fail(capabilities[action], '当前项目的执行环境不可用');
  }

  function diagnosticRecords({projectId, editorRevision, checkId, attemptId}: DiagnosticRecordsInput) {
    const queriedBuild = attemptId === undefined ? undefined : debug.getBuild(attemptId);
    if (queriedBuild && !queriedBuild.ok) return queriedBuild;
    const build = queriedBuild?.result ?? recorder.getBuildForRevision(projectId, editorRevision);
    const check = checkId === undefined ? recorder.getCheckForRevision(projectId, editorRevision) : recorder.getCheck(checkId);
    if (checkId !== undefined && !check) return fail('not_found', '检查记录不可用');
    if ([check, build].some(item => item && (item.projectId !== projectId || item.editorRevision !== editorRevision))) {
      return fail('revision_conflict', '诊断记录不属于同一项目版本或构建');
    }
    return ok({check, build});
  }

  function diagnostics(input: DiagnosticInput) {
    if (!isId(input?.projectId) || !isRevision(input.editorRevision) ||
        [input.checkId, input.attemptId, input.runId].some(id => id !== undefined && !isId(id)) ||
        input.path !== undefined && (typeof input.path !== 'string' || !input.path.length || input.path.length > 2048)) {
      return fail('invalid_input', '需要项目 ID、编辑版本及有效的诊断范围');
    }
    const {projectId, editorRevision, checkId, attemptId, runId} = input;
    const queriedRun = runId === undefined ? undefined : debug.getRun(runId);
    if (queriedRun && !queriedRun.ok) return queriedRun;
    const run = queriedRun?.result;
    const records = diagnosticRecords({projectId, editorRevision, checkId, attemptId: attemptId ?? run?.attemptId});
    if (!records.ok) return records;
    const {check, build} = records.result;
    if (run && (run.projectId !== projectId || run.revision !== editorRevision || run.attemptId !== build?.attemptId)) {
      return fail('revision_conflict', '诊断记录不属于同一项目版本或构建');
    }
    const path = input.path?.replace(/^res:\/\//, '/');
    for (const item of [check, build]) {
      if (item && path) item.diagnostics.items = item.diagnostics.items.filter(diagnostic => diagnostic.location?.file === path);
    }
    const report = run?.exit?.report;
    const diagnostic = report?.diagnostic;
    const runtime = diagnostic && (!path || diagnostic.filename?.replace(/^res:\/\//, '/') === path) ? diagnostic : undefined;
    return ok({
      projectId, editorRevision, ...(path ? {path} : {}), check: check ?? null, build: build ?? null,
      run: run ? {runId: run.runId, attemptId: run.attemptId, state: run.state, evidence: run.exit?.evidence,
        observed: report?.sessionFacts !== undefined || diagnostic !== undefined,
        ...(runtime ? {diagnostic: runtime} : {})} : null,
    });
  }

  function buildRun(build: DebugBuild | undefined) {
    if (build?.preview?.status !== 'session-created') return ok(null);
    const {runId} = build.preview;
    const found = debug.getRun(runId);
    if (!found.ok) return found.error.code === 'not_found' ? ok({runId, recorded: null}) : found;
    const recorded = found.result;
    if (recorded.runId !== runId || recorded.projectId !== build.projectId || recorded.revision !== build.editorRevision ||
        recorded.attemptId !== build.attemptId || recorded.buildKey !== build.artifact?.buildKey ||
        recorded.artifact.artifactId !== build.artifact?.artifactId) {
      return fail('revision_conflict', '运行记录不属于本次诊断的构建');
    }
    return ok({runId, recorded});
  }

  function getSummerDiagnostics() {
    const {projectId, editorRevision} = debug.getContext().result;
    if (projectId === null || editorRevision === null) return fail('not_ready', '当前编辑项目或版本尚未就绪');
    const records = diagnosticRecords({projectId, editorRevision});
    if (!records.ok) return records;
    const {check, build} = records.result;
    const linked = buildRun(build);
    if (!linked.ok) return linked;
    let run: SummerDiagnosticsData['run'] = null;
    if (linked.result && build) {
      const {runId, recorded} = linked.result;
      run = recorded ? projectDiagnosticRun(recorded) : {availability: 'unavailable', runId, attemptId: build.attemptId};
    }
    return ok<SummerDiagnosticsData>({
      projectId, editorRevision,
      check: check ? {checkId: check.checkId, status: check.status, sourceHash: check.sourceHash,
        diagnostics: check.diagnostics, error: check.error} : null,
      build: build ? {attemptId: build.attemptId, status: build.status, sourceHash: build.sourceHash,
        diagnostics: build.diagnostics, error: build.error, artifact: build.artifact, preview: build.preview} : null,
      run,
    });
  }

  function getSummerDebuggerErrors(includeStack: boolean, pendingAttemptId: string | null, maxErrors = 50) {
    const {projectId, editorRevision} = debug.getContext().result;
    if (projectId === null || editorRevision === null) return fail('not_ready', '当前编辑项目或版本尚未就绪');
    const scope = {projectId, editorRevision};
    const build = recorder.getBuildForRevision(projectId, editorRevision);
    if (!build) return ok<SummerDebuggerErrorsData>({...scope, status: 'no_session', reason: 'no_retained_attempt', entries: []});
    const {attemptId, status, preview, sourceHash} = build;
    const compiled = {...scope, build: {attemptId, ...(sourceHash === undefined ? {} : {sourceHash})}};
    const linked = buildRun(build);
    if (!linked.ok) return linked;
    if (!linked.result) {
      return ok<SummerDebuggerErrorsData>(status === 'pending' || preview?.status === 'preparing' || attemptId === pendingAttemptId ?
        {...compiled, status: 'pending', entries: []} :
        {...compiled, status: 'no_session', reason: 'attempt_ended_without_session', entries: []});
    }
    const {runId, recorded} = linked.result;
    const running = {...compiled, runId};
    if (!recorded) return ok<SummerDebuggerErrorsData>({...running, status: 'unavailable', reason: 'run_evicted', entries: []});
    const live = actions.scriptDiagnostics?.()?.readScriptDiagnostics(runId, {includeStack, maxErrors});
    const report = recorded.exit?.evidence === 'host-report' ? recorded.exit.report : undefined;
    const fatal = report?.runtimeFailureCapture === 'observed' ? report.diagnostic : undefined;
    const entries: DebuggerErrorEntry[] = [];
    if (fatal) {
      const {stack, ...diagnostic} = fatal;
      entries.push({source: 'runtime-binding', diagnostic: includeStack && stack !== undefined ? {...diagnostic, stack} : diagnostic});
    }
    if (live) {
      const scripts = live.entries.slice(0, maxErrors - entries.length);
      for (const {sequence: _sequence, ...diagnostic} of scripts)
        entries.push({source: 'godotjs-script', diagnostic: {source: 'godotjs', ...diagnostic}});
      const coverage = {...running, capture: {capture: live.capture, accepted: live.accepted, omitted: live.omitted,
        truncated: live.truncated + live.entries.length - scripts.length}};
      if (entries.length) return ok<SummerDebuggerErrorsData>({...coverage, status: 'observed', entries});
      if (!recorded.exit) return ok<SummerDebuggerErrorsData>({...coverage, status: 'pending', entries: []});
      if (live.capture === 'sealed' && live.omitted === 0 && report?.runtimeFailureCapture === 'settled_empty' &&
          report.reason === 'clean-exit')
        return ok<SummerDebuggerErrorsData>({...coverage, status: 'no_reported_error', entries: []});
      return ok<SummerDebuggerErrorsData>({...coverage, status: 'unavailable', reason: 'capture_unconfirmed', entries: []});
    }
    if (entries.length) return ok<SummerDebuggerErrorsData>({...running, status: 'observed', entries});
    if (!recorded.exit) return ok<SummerDebuggerErrorsData>({...running, status: 'pending', entries: []});
    return ok<SummerDebuggerErrorsData>(report?.runtimeFailureCapture === 'settled_empty' && report.reason === 'clean-exit' ?
      {...running, status: 'no_reported_error', entries: []} :
      {...running, status: 'unavailable', reason: 'capture_unconfirmed', entries: []});
  }

  function getRuntimeScriptDiagnostics(input: ScriptDiagnosticQuery) {
    const {runId, maxErrors = 50, includeStack = false} = input ?? {};
    if (!isId(runId) || !Number.isSafeInteger(maxErrors) || maxErrors < 1 || maxErrors > 200 || typeof includeStack !== 'boolean')
      return fail('invalid_input', '需要运行 ID、1 至 200 条诊断及有效的堆栈选项');
    const run = debug.getRun(runId);
    if (!run.ok) return run;
    const diagnostics = actions.scriptDiagnostics?.()?.readScriptDiagnostics(runId, {maxErrors, includeStack});
    return diagnostics ? ok(diagnostics) : fail('unsupported', '该运行没有可读取的实时脚本诊断');
  }

  async function getScriptErrors(path: string) {
    const {projectId, editorRevision, capabilities} = getProjectContext().result;
    if (projectId === null || editorRevision === null) return fail('not_ready', '当前编辑项目或版本尚未就绪');
    if (capabilities.check !== 'available') return fail(capabilities.check, '当前项目的执行环境不可用');
    if (!actions.hasScript(path)) return fail('not_found', '当前项目没有此脚本');
    const pending = actions.check(path);
    if (!pending) return fail('busy', '检查操作已达上限');
    const check = await pending;
    return ok<SummerScriptErrorsData>({...check, path: 'res:/' + path});
  }

  function waitFor(input: WaitInput, signal?: AbortSignal): Promise<ReturnType<typeof ok<WaitResult>> | ToolError> {
    const {attemptId, runId: initialRunId, until, timeoutMs = DEFAULT_TIMEOUT_MS} = input ?? {};
    if ((attemptId === undefined) === (initialRunId === undefined) ||
        (attemptId !== undefined ? !isId(attemptId) : !isId(initialRunId)) ||
        until !== 'running' && until !== 'exited' ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
      return Promise.resolve(fail('invalid_input', '需要一个尝试或运行 ID、目标状态及 1 至 60000 毫秒的等待时间'));
    }
    if (signal !== undefined) {
      // The native getter checks the signal's brand across browser realms.
      try {
        if (readAborted.call(signal)) return Promise.resolve(fail('cancelled', '已取消等待'));
      } catch {
        return Promise.resolve(fail('invalid_input', '取消等待需要有效的 AbortSignal'));
      }
    }
    if (waitsDisposed) return Promise.resolve(fail('cancelled', '已取消等待'));
    if (waiting.size >= MAX_WAITERS) return Promise.resolve(fail('busy', '等待操作已达上限'));
    const releaseBuild = attemptId === undefined ? undefined : recorder.retainBuild(attemptId);
    if (attemptId !== undefined && !releaseBuild) return Promise.resolve(fail('not_found', '构建记录不可用'));
    let runId = initialRunId;
    let releaseRun = runId === undefined ? undefined : recorder.retainRun(runId);
    if (runId !== undefined && !releaseRun) return Promise.resolve(fail('not_found', '运行记录不可用'));
    return new Promise(resolve => {
      let completed = false;
      const finish = (value: ReturnType<typeof ok<WaitResult>> | ToolError) => {
        if (completed) return;
        completed = true;
        clearTimeout(timer);
        unsubscribe();
        waiting.delete(cancel);
        releaseRun?.();
        releaseBuild?.();
        if (signal) EventTarget.prototype.removeEventListener.call(signal, 'abort', cancel);
        resolve(value);
      };
      const cancel = () => finish(fail('cancelled', '已取消等待'));
      function read(timedOut = false) {
        let build: DebugBuild | undefined;
        let run: DebugRun | undefined;
        if (attemptId !== undefined) {
          const result = debug.getBuild(attemptId);
          if (!result.ok) return finish(result);
          build = result.result;
          if (build.status === 'failed' || build.status === 'cancelled' ||
              build.preview?.status === 'skipped' || build.preview?.status === 'rejected') {
            return finish(ok({outcome: 'no_session', build}));
          }
          if (!runId && build.preview?.status === 'session-created') {
            runId = build.preview.runId;
            releaseRun = recorder.retainRun(runId);
          }
        }
        if (runId !== undefined) {
          const result = debug.getRun(runId);
          if (!result.ok) return finish(result);
          run = result.result;
          if (run.exit) return finish(ok({outcome: until === 'exited' ? 'reached' : 'exited_before_condition', build, run}));
          if (until === 'running' && run.state === 'running') return finish(ok({outcome: 'reached', build, run}));
        }
        if (timedOut) finish(ok({outcome: 'timeout', build, run}));
      }
      const unsubscribe = recorder.subscribe(read);
      const timer = setTimeout(() => read(true), timeoutMs);
      waiting.add(cancel);
      if (signal) EventTarget.prototype.addEventListener.call(signal, 'abort', cancel, {once: true});
      read();
    });
  }

  async function observeRuntime<Kind extends ObservationKind, Result>(kind: Kind, input: unknown, signal: AbortSignal | undefined,
    read: (runner: Observation, request: ObservationInput<Kind>) => Promise<ObservationResult<Result>>): Promise<ObservationResult<Result>> {
    const prepared = prepareRuntimeObservation(kind, input, signal);
    if (!prepared.ok) return prepared;
    const {runId, timeoutMs, query} = prepared.result;
    const run = debug.getRun(runId);
    if (!run.ok) return {ok: false, error: {code: 'not_found', message: run.error.message}};
    if (run.result.exit || run.result.state === 'stopping' || run.result.state === 'exited') {
      return {ok: false, error: {code: 'run_ended', message: '指定运行已结束或正在停止'}};
    }
    const runner = actions.observation?.();
    return runner ? read(runner, {runId, timeoutMs, ...query} as ObservationInput<Kind>) :
      {ok: false, error: {code: 'unsupported', message: '当前预览不支持运行时观察'}};
  }

  async function accessProperties<K extends PropertyKind>(kind: K, input: unknown, signal?: AbortSignal): Promise<PropertyResult<K>> {
    const prepared = prepareRuntimeProperties(kind, input, signal);
    if (!prepared.ok) return prepared;
    const {runId, timeoutMs, command} = prepared.result;
    const run = debug.getRun(runId);
    if (!run.ok) return runtimePropertiesError('not_found');
    if (run.result.exit || run.result.state === 'stopping' || run.result.state === 'exited') return runtimePropertiesError('run_ended');
    const runner = actions.runtimeProperties?.();
    if (!runner) return runtimePropertiesError('unsupported');
    const request = {runId, timeoutMs, ...command};
    // The kind discriminator belongs to the Worker command, not the public input.
    const {kind: _kind, ...value} = request;
    if (kind === 'describe') return runner.describeRuntimeProperties(value as DescribeInput, signal) as Promise<PropertyResult<K>>;
    if (kind === 'read') return runner.readRuntimeProperties(value as ReadInput, signal) as Promise<PropertyResult<K>>;
    return runner.writeRuntimeProperty(value as WriteInput, signal) as Promise<PropertyResult<K>>;
  }

  const methodBackend: SummerMethodBackend = {
    context() {
      const context = debug.getContext().result;
      return {projectId: context.projectId, editorRevision: context.editorRevision ?? 0,
        activeRunId: context.activeRunId, pendingAttemptId: context.latestBuildAttemptId};
    },
    run(runId) {
      const run = debug.getRun(runId);
      if (!run.ok) return run;
      return ok({...run.result, releaseId: run.result.release.releaseId,
        runtimeCall: actions.runtimeCall?.()?.runtimeCallState(runId) ?? {supported: false, ready: false}});
    },
    tree: (input, signal, deadline) => actions.runtimeCall?.()?.getRuntimeTree(input, signal, deadline) ??
      Promise.resolve(runtimeMethodError('unsupported')),
    describe: (input, signal, deadline) => actions.runtimeCall?.()?.describeRuntimeMethods(input, signal, deadline) ??
      Promise.resolve(runtimeMethodError('unsupported')),
    invoke: (input, signal, deadline) => actions.runtimeCall?.()?.callRuntimeMethod(input, signal, deadline) ??
      Promise.resolve(runtimeMethodError('unsupported')),
  };

  const summerCall = tool('summer_call', (input: unknown, signal?: AbortSignal, selected?: SelectedRuntimeMethod): Promise<FacadeReply> =>
    actions.summerCall?.(input, signal, selected) ??
    Promise.resolve({ok: false, error: {code: 'unsupported', message: 'Summer adapter is unavailable', retry: 'no', details: {godotai: {compatibility: {input: 'subset', semantics: 'partial', payload: 'godotai-typed-v1', summerNativeFixture: false}}}}}));

  const validAddress = (input: {step?: unknown; frameId?: unknown} | undefined) => !!input
    && (input.frameId === undefined ? isRevision(input.step) : isPlaytestFrameId(input.frameId) && (input.step === undefined || isRevision(input.step)));
  const validPosition = (input: {timeline?: unknown; step?: unknown; frameId?: unknown} | undefined) => isId(input?.timeline) && validAddress(input);
  const validRecordedPosition = (input: { archiveId: string; timeline?: string; step?: number; frameId?: string }) => validPosition(input) && isId(input?.archiveId)
    && input.step !== 0 && !input.frameId?.startsWith('initial:');
  const validCaptureIdentity = (input: {runId?: unknown; captureId?: unknown} | undefined) =>
    isId(input?.runId) && isRevision(input?.captureId) && input?.captureId !== 0;
  const validCaptureWrite = (input: PlaytestCaptureIdentity, fields: string[]) =>
    !!input && typeof input === 'object' && !Array.isArray(input)
    && Object.keys(input).every(key => key === 'archiveId' || key === 'runId' || key === 'captureId' || fields.includes(key))
    && isId(input.archiveId) && validCaptureIdentity(input);
  const validCurrentReplayPosition = (input: PlaytestResumeReplayInput | undefined) => !!input && isId(input.archiveId) && isId(input.timeline)
    && input.runId === undefined && input.step === undefined && input.frameId === undefined;
  function validReplayStepOrigin(input: PlaytestStepReplayInput) {
    if (input?.capture !== undefined) return isId(input.archiveId) && validCaptureIdentity(input.capture)
      && input.timeline === undefined && input.replayId === undefined
      && input.runId === undefined && input.step === undefined && input.frameId === undefined;
    return input?.runId === undefined
      ? validCurrentReplayPosition(input) && (input?.replayId === undefined || isId(input.replayId))
      : input.replayId === undefined && validRecordedPosition(input) && isId(input.runId);
  }
  const validPlaytestFile = (file: unknown): file is File => file instanceof File && file.size >= 512 && file.size <= MAX_PLAYTEST_FILE_BYTES;
  function summarizeFileExport<T extends {file: File}>(reply: ToolError | {ok: true; result: T}) {
    if (!reply.ok) return reply;
    const {file, ...metadata} = reply.result;
    return ok({...metadata, file: {name: file.name, byteLength: file.size}});
  }
  function summarizeFileInput(input: unknown) {
    const value = input as {file?: unknown; startAt?: PlaytestClipAddress} | undefined;
    const file = value?.file;
    return file instanceof File ? {file: {name: file.name, byteLength: file.size}, startAt: value?.startAt} : {omitted: true};
  }
  function validInbox(input: PlaytestInbox | undefined) {
    return typeof input?.origin === 'string' && input.origin.length <= 512
      && typeof input.authorToken === 'string' && input.authorToken.length >= 24 && input.authorToken.length <= 512;
  }
  const summarizeInboxInput = () => ({ authorization: 'omitted' });
  function summarizeImage<T extends {bytes: ArrayBuffer}>({bytes, ...metadata}: T) {
    return {...metadata, byteLength: bytes.byteLength};
  }
  async function archivedEvidence<T>(read: () => Promise<T | undefined> | undefined, signal?: AbortSignal,
    committed?: (result: T) => boolean) {
    try {
      signal?.throwIfAborted();
      const result = await read();
      if (result === undefined || !committed?.(result)) signal?.throwIfAborted();
      return result === undefined ? fail('not_found', '请先打开指定的试玩归档') : ok(result);
    } catch (error) {
      const archiveError = error instanceof PlaytestArchiveError ? error.code : undefined;
      const code = signal?.aborted || error instanceof DOMException && error.name === 'AbortError' ? 'cancelled'
        : error instanceof PlaytestWriteUnconfirmedError ? 'write_unconfirmed'
        : archiveError === 'busy' || archiveError === 'not_ready' || archiveError === 'unsupported' ? archiveError
        : archiveError === 'frame_unavailable' || archiveError === 'feedback_unavailable' ? 'not_found' : 'invalid_input';
      return fail(code, error instanceof Error ? error.message : String(error));
    }
  }

  function controlCapture(input: PlaytestCaptureIdentity, paused: boolean, signal?: AbortSignal) {
    if (!isId(input?.archiveId) || !validCaptureIdentity(input))
      return fail('invalid_input', '需要归档 ID、预览运行 ID 和录制代次');
    if (signal?.aborted) return fail('cancelled', '操作已取消');
    return archivedEvidence(() => actions.playtestArchive?.()?.controlCapture(input, paused, signal));
  }

  const summarizeLiveStore = (reply:LiveStoreResult) => {
    if (!reply.ok || reply.result.kind === 'operation') return reply;
    if (reply.result.kind === 'history') return ok({kind:reply.result.kind,owner:reply.result.owner,next:reply.result.next,
      length:reply.result.length,entries:reply.result.entries.length});
    return ok({kind:reply.result.kind,owner:reply.result.owner,step:reply.result.step,
      storeRevision:reply.result.storeRevision,found:reply.result.found});
  };
  const summarizeLiveInput = (input:unknown) => {
    if (!input || typeof input !== 'object') return {};
    const runId = Object.getOwnPropertyDescriptor(input,'runId')?.value;
    const kind = Object.getOwnPropertyDescriptor(input,'kind')?.value;
    const operationId = Object.getOwnPropertyDescriptor(input,'operationId')?.value;
    return {...(isId(runId) && {runId}), ...(['pause','resume','step'].includes(kind) && {kind}),
      ...(isRevision(operationId) && {operationId})};
  };
  const unsupportedLiveStore = ():Promise<LiveStoreResult> => Promise.resolve({ok:false,error:{code:'unsupported'}});

  const api = Object.freeze({
    schemaVersion: 1 as const,
    read_live_store: tool('read_live_store', (input:Parameters<WorkerPreviewRunner['readLiveStore']>[0], signal?:AbortSignal) =>
      actions.liveStore?.()?.readLiveStore(input,signal) ?? unsupportedLiveStore(), summarizeLiveStore, summarizeLiveInput),
    read_live_store_history: tool('read_live_store_history', (input:Parameters<WorkerPreviewRunner['readLiveStoreHistory']>[0], signal?:AbortSignal) =>
      actions.liveStore?.()?.readLiveStoreHistory(input,signal) ?? unsupportedLiveStore(), summarizeLiveStore, summarizeLiveInput),
    control_live_playtest: tool('control_live_playtest', (input:Parameters<WorkerPreviewRunner['controlLivePlaytest']>[0], signal?:AbortSignal) =>
      actions.liveStore?.()?.controlLivePlaytest(input,signal) ?? unsupportedLiveStore(), summarizeLiveStore, summarizeLiveInput),
    get_live_playtest_operation: tool('get_live_playtest_operation', (input:Parameters<WorkerPreviewRunner['getLivePlaytestOperation']>[0], signal?:AbortSignal) =>
      actions.liveStore?.()?.getLivePlaytestOperation(input,signal) ?? unsupportedLiveStore(), summarizeLiveStore, summarizeLiveInput),
    probe_stable_live_store: tool('probe_stable_live_store', (input:LiveGameProbeInput,signal?:AbortSignal):Promise<LiveGameProbeResult> =>
      actions.gameProbe?.()?.probeStableLiveStore?.(input,signal) ?? Promise.resolve(gameProbeError('unsupported')),
      result => result.ok ? ok({requestId:result.result.requestId, frame:result.result.frame, image:summarizeImage(result.result.image),
        store:{association:result.result.store.association, presentation:result.result.store.presentation,
          snapshot:summarizeLiveStore({ok:true,result:result.result.store.snapshot})}}) : result, summarizeLiveInput),
    describe_runtime_methods: tool('describe_runtime_methods', (input: DescribeMethodsInput, signal?: AbortSignal) =>
      actions.runtimeCall?.()?.describeRuntimeMethods(input, signal) ?? Promise.resolve(runtimeMethodError('unsupported'))),
    call_runtime_method: tool('call_runtime_method', (input: CallMethodInput, signal?: AbortSignal) =>
      actions.runtimeCall?.()?.callRuntimeMethod(input, signal) ?? Promise.resolve(runtimeMethodError('unsupported'))),
    describe_runtime_properties: tool('describe_runtime_properties', (input: DescribeInput, signal?: AbortSignal) => accessProperties('describe', input, signal)),
    read_runtime_properties: tool('read_runtime_properties', (input: ReadInput, signal?: AbortSignal) => accessProperties('read', input, signal)),
    write_runtime_property: tool('write_runtime_property', (input: WriteInput, signal?: AbortSignal) => accessProperties('write', input, signal)),
    game_probe: tool('game_probe', async (input: GameProbeInput, signal?: AbortSignal): Promise<GameProbeResult> => {
      const prepared = prepareGameProbe(input, signal);
      if (!prepared.ok) return prepared;
      const {runId, query, timeoutMs} = prepared.result;
      const run = debug.getRun(runId);
      if (!run.ok) return gameProbeError('not_found');
      if (run.result.exit || run.result.state === 'stopping' || run.result.state === 'exited')
        return gameProbeError('run_ended');
      const runner = actions.gameProbe?.();
      return runner?.gameProbe({runId, ...query, timeoutMs}, signal) ?? gameProbeError('unsupported');
    }, result => {
      if (!result.ok || !result.result.image) return result;
      return ok({...result.result, image: summarizeImage(result.result.image)});
    }),
    summer_call: (input: unknown, signal?: AbortSignal) => summerCall(input, signal),
    run_game_input_script: tool('run_game_input_script', (input: InputScriptInput, signal?: AbortSignal) =>
      actions.inputScript?.()?.runGameInputScript(input, signal) ?? Promise.resolve(inputScriptFailure('unsupported'))),
    get_playtest_archive: tool('get_playtest_archive', () => {
      const context = actions.playtestArchive?.()?.context();
      return context ? ok(context) : fail('not_ready', '尚未打开试玩归档');
    }),
    get_playtest_replay_state: tool('get_playtest_replay_state', (input: {archiveId: string}) => {
      if (!isId(input?.archiveId)) return fail('invalid_input', '需要归档 ID');
      const state = actions.playtestArchive?.()?.getReplayState(input.archiveId);
      return state === undefined ? fail('not_found', '请先打开指定的试玩归档') : ok(state);
    }),
    get_playtest_replay_rate: tool('get_playtest_replay_rate', (input: {archiveId: string}) => {
      if (!isId(input?.archiveId)) return fail('invalid_input', '需要归档 ID');
      const state = actions.playtestArchive?.()?.getReplayState(input.archiveId);
      return state === undefined ? fail('not_found', '请先打开指定的试玩归档') : ok({archiveId: input.archiveId,
        replayId: state?.replayId ?? null, rate: state?.rate ?? 1, supported: state?.rateSupported ?? null});
    }),
    set_playtest_replay_rate: tool('set_playtest_replay_rate', async (input: {archiveId: string; replayId: string; rate: number}, signal?: AbortSignal) => {
      if (!isId(input?.archiveId) || !isId(input.replayId) || !isPlaytestReplayRate(input.rate))
        return fail('invalid_input', '需要归档 ID、续播 ID 及 0.25–4× 倍率');
      if (signal?.aborted) return fail('cancelled', '操作已取消');
      return archivedEvidence(() => actions.playtestArchive?.()?.setReplayRate(input));
    }),
    subscribe_playtest_replay_state: tool('subscribe_playtest_replay_state',
      (input: {archiveId: string}, observer: PlaytestReplayObserver, signal?: AbortSignal) => {
        if (!isId(input?.archiveId) || typeof observer !== 'function') return fail('invalid_input', '需要归档 ID 和状态回调');
        if (signal?.aborted) return fail('cancelled', '操作已取消');
        const unsubscribe = actions.playtestArchive?.()?.subscribeReplayState(input.archiveId, observer, signal);
        return unsubscribe ? ok({unsubscribe}) : fail('not_found', '请先打开指定的试玩归档');
      }, result => result.ok ? ok({subscribed: true}) : result),
    read_playtest_frame: tool('read_playtest_frame', async (input: {archiveId: string} & PlaytestFrameSelector, signal?: AbortSignal) =>
      !validPosition(input) || !isId(input?.archiveId) ? fail('invalid_input', '需要归档、时间线及步号或帧 ID')
        : archivedEvidence(() => actions.playtestArchive?.()?.frame(input, signal), signal)),
    read_playtest_render_evidence: tool('read_playtest_render_evidence', async (input: PlaytestRenderEvidenceInput, signal?: AbortSignal) =>
      !validRecordedPosition(input) || !isId(input.runId) || input.source !== undefined && !['current','first-parked'].includes(input.source)
        || input.geometryHit !== undefined && (input.source === 'first-parked'
          || !prepareGameProbe({runId: input.runId, geometryHit: input.geometryHit}).ok)
        ? fail('invalid_input', '需要归档、时间线、录制帧及停帧运行 ID。几何查询仅适用于当前停帧画面')
        : archivedEvidence(() => actions.playtestArchive?.()?.readRenderEvidence(input, signal), signal), result => {
      if (!result.ok) return result;
      const {recordedStore: _store, image, ...data} = result.result;
      return ok({...data, image: summarizeImage(image)});
    }),
    compare_playtest_render_evidence: tool('compare_playtest_render_evidence', async (input: PlaytestReplayInput & {runId: string;source?:'current'|'first-parked'}, signal?: AbortSignal) =>
      !validRecordedPosition(input) || !isId(input.runId) || input.source !== undefined && !['current','first-parked'].includes(input.source) ? fail('invalid_input', '需要归档、时间线、录制帧及停帧运行 ID')
        : archivedEvidence(() => actions.playtestArchive?.()?.compareRenderEvidence(input, signal), signal)),
    diff_playtest_frames: tool('diff_playtest_frames', async (input: StorePlanOptions & {archiveId: string; from: PlaytestFrameSelector; to: PlaytestFrameSelector; field?: string}, signal?: AbortSignal) =>
      !isId(input?.archiveId) || !validPosition(input.from) || !validPosition(input.to)
        || input.field !== undefined && (typeof input.field !== 'string' || input.field.length > 512)
        ? fail('invalid_input', '需要归档及有效的起始和目标位置')
        : archivedEvidence(() => actions.playtestArchive?.()?.diff(input, signal), signal)),
    read_playtest_history_page: tool('read_playtest_history_page', async (input: {archiveId: string; timeline: string}
      & Parameters<PlaytestArchive['storeCommitPage']>[1], signal?: AbortSignal) => {
      const cursor = input?.cursor;
      if (!isId(input?.archiveId) || !isId(input.timeline) || [input.from, input.to].some(step => step !== undefined && !isRevision(step))
        || input.from !== undefined && input.to !== undefined && input.to < input.from
        || input.limit !== undefined && (!isRevision(input.limit) || input.limit < 1 || input.limit > 128)
        || input.direction !== undefined && !['forward', 'backward'].includes(input.direction)
        || input.expectedRevision !== undefined && !isId(input.expectedRevision)
        || cursor !== undefined && (!cursor || cursor.timeline !== input.timeline || !isId(cursor.revision) || !isId(cursor.recordingRunId) || !isId(cursor.checksum)
          || !isRevision(cursor.from) || !isRevision(cursor.to) || !isRevision(cursor.step) || !isPlaytestFrameId(cursor.frameId)
          || !Number.isSafeInteger(cursor.index) || cursor.index < -1 || !['forward', 'backward'].includes(cursor.direction)))
        return fail('invalid_input', '需要归档、时间线和有效的历史分页参数');
      return archivedEvidence(() => actions.playtestArchive?.()?.historyPage(input, signal), signal);
    }),
    read_playtest_store_plan: tool('read_playtest_store_plan', async (input: StorePlanOptions & {archiveId: string; tasks: readonly PlaytestStoreTask[]}, signal?: AbortSignal) => {
      if (!isId(input?.archiveId) || !Array.isArray(input.tasks) || input.tasks.length < 1 || input.tasks.length > MAX_PLAYTEST_STORE_TASKS)
        return fail('invalid_input', '需要归档 ID 及 1–' + MAX_PLAYTEST_STORE_TASKS + ' 项 Store 查询或比较任务');
      const response = await archivedEvidence(async () => {
        const request = structuredClone(input);
        const reply = await actions.playtestArchive?.()?.storePlan(request, signal);
        if (!reply) return undefined;
        if (reply.archiveId !== request.archiveId || request.expectedRevision !== undefined && reply.revision !== request.expectedRevision)
          throw Error('归档或修订已变化，请重新读取');
        return { ...reply, ...correlateStoreResults(request.tasks, reply.results, request) };
      }, signal);
      // Legacy positional plans keep their transport-level success for existing UI consumers.
      if (response.ok && !response.result.ok && response.result.correlation === 'taskId')
        return { ...fail('invalid_input', '部分 Store 任务失败，请按 taskId 查看分项结果'), result: response.result };
      return response;
    }),
    seek_playtest_frame: tool('seek_playtest_frame', async (input: PlaytestSeekReplayInput, signal?: AbortSignal) => {
      if (!validRecordedPosition(input) || (input.capture === undefined
        ? input.replayId !== undefined && !isId(input.replayId) || input.captureFirstDraw !== undefined && input.captureFirstDraw !== true
        : input.captureFirstDraw !== undefined || input.replayId !== undefined || !validCaptureIdentity(input.capture)))
        return fail('invalid_input', '需要归档、时间线及录制帧地址。续播 ID 和录制身份只能选用一个');
      if (signal?.aborted) return fail('cancelled', '操作已取消');
      return archivedEvidence(() => actions.playtestArchive?.()?.seekFrame(input, signal), input.capture ? undefined : signal, result => !!result.parked);
    }),
    restore_playtest_checkpoint: tool('restore_playtest_checkpoint',
      (input: {archiveId: string} & PlaytestFrameSelector, signal?: AbortSignal) =>
        !isId(input?.archiveId) || !validRecordedPosition(input)
          ? fail('invalid_input', '需要归档 ID、时间线及录制帧地址')
          : archivedEvidence(() => actions.playtestArchive?.()?.restoreCheckpoint(input, signal), signal, result => !!result.parked)),
    scrub_playtest_replay: tool('scrub_playtest_replay', async (input: PlaytestScrubInput, signal?: AbortSignal) => {
      if (!isId(input?.archiveId) || !isId(input.timeline) || !Number.isFinite(input.step)
        || input.capture !== undefined && !validCaptureIdentity(input.capture))
        return fail('invalid_input', '需要归档、时间线及有限步号。提供的录制身份必须有效');
      if (signal?.aborted) return fail('cancelled', '操作已取消');
      return archivedEvidence(() => actions.playtestArchive?.()?.scrubReplay(input, signal), input.capture ? undefined : signal, result => !!result.parked);
    }),
    resume_playtest_replay: tool('resume_playtest_replay', async (input: PlaytestResumeReplayInput, signal?: AbortSignal) =>
      !(validCurrentReplayPosition(input) || validRecordedPosition(input) && isId(input.runId))
        || input.rate !== undefined && !isPlaytestReplayRate(input.rate)
        ? fail('invalid_input', '需要归档及时间线。固定停帧时需要有效的运行和帧地址')
        : archivedEvidence(() => actions.playtestArchive?.()?.resumeReplay(input, signal), signal)),
    pause_playtest_replay: tool('pause_playtest_replay', async (input: {archiveId: string; replayId: string}, signal?: AbortSignal) => {
      if (!isId(input?.archiveId) || !isId(input.replayId)) return fail('invalid_input', '需要归档 ID 和续播 ID');
      if (signal?.aborted) return fail('cancelled', '操作已取消');
      return archivedEvidence(() => actions.playtestArchive?.()?.pauseReplay(input, signal));
    }),
    stop_playtest_replay: tool('stop_playtest_replay', async (input: PlaytestStopReplayInput, signal?: AbortSignal) => {
      if (!isId(input?.archiveId) || (input.capture === undefined
        ? !isId(input.timeline) || input.frameId !== undefined || input.replayId !== undefined && !isId(input.replayId)
        : !validCaptureIdentity(input.capture) || input.replayId !== undefined || 'step' in input || 'target' in input
          || (input.timeline !== undefined || input.frameId !== undefined) && !validRecordedPosition(input)))
        return fail('invalid_input', '需要归档 ID 及有效的时间线或录制身份。指定停录位置时需同时提供时间线和录制帧 ID');
      if (signal?.aborted) return fail('cancelled', '操作已取消');
      return archivedEvidence(() => actions.playtestArchive?.()?.stopReplay(input, signal), input.capture ? undefined : signal, result => !!result.parked);
    }),
    step_playtest_replay: tool('step_playtest_replay', async (input: PlaytestStepReplayInput, signal?: AbortSignal) => {
      if (!validReplayStepOrigin(input) || !Number.isSafeInteger(input.delta) || input.delta === 0)
        return fail('invalid_input', '需要归档、非零整数步数及有效的停帧、续播或录制身份');
      if (signal?.aborted) return fail('cancelled', '操作已取消');
      return archivedEvidence(() => actions.playtestArchive?.()?.stepReplay(input, signal), input.capture ? undefined : signal, result => !!result.parked);
    }),
    continue_playtest_from_frame: tool('continue_playtest_from_frame', async (input: PlaytestContinuationInput, signal?: AbortSignal) => {
      const initialFork = input?.mode === 'fork' && validPosition(input) && isId(input.archiveId)
        && (input.step === 0 || input.step === undefined) && (input.frameId === undefined || input.frameId.startsWith('initial:'));
      if (!initialFork && !validRecordedPosition(input)
        || input.mode !== 'fork' && input.mode !== 'replace'
        || input.checkpointPolicy !== undefined && input.checkpointPolicy !== 'declared' && input.checkpointPolicy !== 'replay-required'
        || input.retentionSeconds !== undefined && ![0, 10, 30, 60].includes(input.retentionSeconds))
        return fail('invalid_input', '需要归档 ID、录制帧、接管方式及有效的保留时长');
      if (signal?.aborted) return fail('cancelled', '操作已取消');
      return archivedEvidence(() => actions.playtestArchive?.()?.continueFromFrame(input, signal));
    }),
    get_playtest_capture_state: tool('get_playtest_capture_state', async (input: PlaytestCaptureIdentity, signal?: AbortSignal) =>
      !isId(input?.archiveId) || !validCaptureIdentity(input)
        ? fail('invalid_input', '需要归档 ID、预览运行 ID 和录制代次')
        : archivedEvidence(() => actions.playtestArchive?.()?.getCaptureState(input, signal), signal)),
    subscribe_playtest_capture_state: tool('subscribe_playtest_capture_state',
      async (input: PlaytestCaptureIdentity, observer: PlaytestCaptureObserver, signal?: AbortSignal) =>
        !isId(input?.archiveId) || !validCaptureIdentity(input) || typeof observer !== 'function'
          ? fail('invalid_input', '需要录制身份和状态回调')
          : archivedEvidence(() => actions.playtestArchive?.()?.subscribeCapture(input, observer, signal), signal)),
    pause_playtest_capture: tool('pause_playtest_capture', (input: PlaytestCaptureIdentity, signal?: AbortSignal) =>
      controlCapture(input, true, signal)),
    resume_playtest_capture: tool('resume_playtest_capture', (input: PlaytestCaptureIdentity, signal?: AbortSignal) =>
      controlCapture(input, false, signal)),
    capture_playtest_input_frame: tool('capture_playtest_input_frame',
      (input: PlaytestCaptureIdentity & Pick<PlaytestStepRequest, 'input' | 'inputTimeMs' | 'pointers' | 'storage'>, signal?: AbortSignal) => {
        if (!validCaptureWrite(input, ['input', 'pointers', 'inputTimeMs', 'storage']))
          return fail('invalid_input', '需要录制身份及有效的输入帧字段');
        const advance = { steps: 1, inputOnly: true,
          ...(input.input !== undefined && { input: input.input }), ...(input.pointers !== undefined && { pointers: input.pointers }),
          ...(input.inputTimeMs !== undefined && { inputTimeMs: input.inputTimeMs }),
          ...(input.storage !== undefined && { storage: input.storage }) } as const;
        if (!validPlaytestStep(advance))
          return fail('invalid_input', '需要录制身份和输入时间、输入事件或存档变更');
        if (signal?.aborted) return fail('cancelled', '操作已取消');
        return archivedEvidence(() => actions.playtestArchive?.()?.captureInputFrame(input, advance, signal));
      }),
    write_playtest_storage: tool('write_playtest_storage',
      (input: PlaytestCaptureIdentity & { changes: NonNullable<PlaytestStepRequest['storage']> }, signal?: AbortSignal) => {
        if (!validCaptureWrite(input, ['changes']) || !validPlaytestStep({ steps: 1, inputOnly: true, storage: input.changes }))
          return fail('invalid_input', '需要录制身份及有效的分域存档写入');
        if (signal?.aborted) return fail('cancelled', '操作已取消');
        return archivedEvidence(() => actions.playtestArchive?.()?.writeStorage(input, input.changes, signal));
      }),
    read_playtest_storage: tool('read_playtest_storage',
      (input: { archiveId: string; runId: string; scope: string; key?: string }, signal?: AbortSignal) =>
        !isId(input?.archiveId) || !isId(input.runId) || !isId(input.scope) || input.key !== undefined && !isId(input.key)
          ? fail('invalid_input', '需要归档、预览运行 ID 和存档域')
          : archivedEvidence(() => actions.playtestArchive?.()?.readStorage(input, signal), signal)),
    finish_playtest_capture: tool('finish_playtest_capture', async (input: PlaytestCaptureIdentity, signal?: AbortSignal) => {
      if (!isId(input?.archiveId) || !validCaptureIdentity(input))
        return fail('invalid_input', '需要归档 ID、预览运行 ID 和录制代次');
      if (signal?.aborted) return fail('cancelled', '操作已取消');
      return archivedEvidence(() => actions.playtestArchive?.()?.finishCapture(input, signal));
    }),
    list_playtest_branches: tool('list_playtest_branches', async (input: {archiveId: string}, signal?: AbortSignal) =>
      !isId(input?.archiveId) ? fail('invalid_input', '需要归档 ID')
        : archivedEvidence(() => actions.playtestArchive?.()?.branches(input.archiveId, signal), signal)),
    fork_playtest_from_current_frame: tool('fork_playtest_from_current_frame',
      (input: {archiveId: string; timeline: string; step: number; frameId: string; runId: string; positionId?: number; name?: string; expectedRevision?: string},
        signal?: AbortSignal) =>
        !validRecordedPosition(input) || !isRevision(input.step) || !isPlaytestFrameId(input.frameId) || !isId(input.runId)
          || input.positionId !== undefined && !isRevision(input.positionId)
          || input.name !== undefined && !isId(input.name) || input.expectedRevision !== undefined && !isId(input.expectedRevision)
          ? fail('invalid_input', '需要归档、时间线、停帧步数、帧 ID 和运行 ID')
          : archivedEvidence(() => actions.playtestArchive?.()?.forkFromCurrentFrame(input, signal), signal, () => true)),
    create_playtest_branch: tool('create_playtest_branch',
      (input: {archiveId: string; name: string; timeline: string; step?: number; frameId?: string; checkout?: boolean; expectedRevision?: string}, signal?: AbortSignal) =>
        !isId(input?.archiveId) || !isId(input.name) || !isId(input.timeline)
          || input.checkout !== undefined && typeof input.checkout !== 'boolean'
          || input.expectedRevision !== undefined && (!input.checkout || !isId(input.expectedRevision))
          || (input.step !== undefined || input.frameId !== undefined) && !validAddress(input)
          ? fail('invalid_input', '需要归档 ID、分支名和有效的来源位置')
          : archivedEvidence(() => actions.playtestArchive?.()?.createBranch(input, signal), signal, () => input.checkout === true)),
    checkout_playtest_branch: tool('checkout_playtest_branch', async (input: {archiveId: string; timeline: string}, signal?: AbortSignal) =>
      !isId(input?.archiveId) || !isId(input.timeline) ? fail('invalid_input', '需要归档 ID 和时间线')
        : archivedEvidence(() => actions.playtestArchive?.()?.checkoutBranch(input.archiveId, input.timeline, signal), signal)),
    plan_playtest_branch_deletion: tool('plan_playtest_branch_deletion',
      async (input: {archiveId: string; timeline: string}, signal?: AbortSignal) =>
        !isId(input?.archiveId) || !isId(input.timeline) ? fail('invalid_input', '需要归档 ID 和时间线')
          : archivedEvidence(() => actions.playtestArchive?.()?.planBranchDeletion(input.archiveId, input.timeline, signal), signal)),
    delete_playtest_branch: tool('delete_playtest_branch',
      async (input: {archiveId: string; plan: ReturnType<PlaytestArchive['planBranchDeletion']>}, signal?: AbortSignal) => {
        const plan = input?.plan;
        if (!isId(input?.archiveId) || !plan || !isId(plan.timeline) || !isRevision(plan.through)
          || plan.frameId !== null && !isPlaytestFrameId(plan.frameId) || !isRevision(plan.frames) || !isRevision(plan.observations))
          return fail('invalid_input', '需要归档 ID 和有效的分支删除预览');
        return archivedEvidence(() => actions.playtestArchive?.()?.deleteBranch(input.archiveId, plan, signal), signal);
      }),
    plan_playtest_branch_truncation: tool('plan_playtest_branch_truncation',
      (input: {archiveId: string; timeline: string; step: number}, signal?: AbortSignal) =>
        !isId(input?.archiveId) || !isId(input.timeline) || !isRevision(input.step)
          ? fail('invalid_input', '需要归档 ID、时间线和目标步')
          : archivedEvidence(() => actions.playtestArchive?.()?.planBranchTruncation(input.archiveId, input.timeline, input.step, signal), signal)),
    truncate_playtest_branch: tool('truncate_playtest_branch',
      (input: {archiveId: string; plan: ReturnType<PlaytestArchive['planBranchTruncation']>}, signal?: AbortSignal) => {
        const plan = input?.plan;
        if (!isId(input?.archiveId) || !plan || !isId(plan.timeline) || !isRevision(plan.step) || !isRevision(plan.head)
          || !isRevision(plan.removed) || plan.frameId !== undefined && !isPlaytestFrameId(plan.frameId)
          || plan.headFrameId !== undefined && !isPlaytestFrameId(plan.headFrameId))
          return fail('invalid_input', '需要归档 ID 和有效的截断预览');
        return archivedEvidence(() => actions.playtestArchive?.()?.truncateBranch(input.archiveId, plan, signal), signal);
      }),
    verify_playtest_candidate: tool('verify_playtest_candidate',
      async (input: {archiveId: string; timeline: string} & CandidateOptions,
        signal?: AbortSignal) => {
        if (!isId(input?.archiveId) || !isId(input.timeline) || !isId(input.assertion) || !isRevision(input.preserveThrough)
          || input.targetStep !== undefined && (!isRevision(input.targetStep) || !input.targetStep)
          || input.feedbackId !== undefined && !isPlaytestFeedbackId(input.feedbackId)
          || input.feedbackStep !== undefined && (!input.feedbackId || !isRevision(input.feedbackStep) || !input.feedbackStep)
          || input.mode !== 'repair' && input.mode !== 'regression')
          return fail('invalid_input', '需要归档、时间线、目标断言、保持不变的步数和候选模式');
        const reply = await archivedEvidence(() => {
          const options = { ...input, checks: candidateChecks(input.mode, input.checks, input.targetStep) };
          return actions.playtestArchive?.()?.verifyCandidate(input.archiveId, input.timeline, options, signal);
        }, signal);
        // The archived report describes the run. Eligibility can change while the evidence is being written.
        return reply.ok ? {...ok(reply.result.result), ...reply.result.eligibility} : reply;
      }),
    adopt_playtest_candidate: tool('adopt_playtest_candidate',
      async (input: {archiveId: string; artifactId: string; runId: string; planSha256?: string; rollbackArchiveId?: string;
        inbox?: PlaytestInbox; requireRollback?: boolean}, signal?: AbortSignal) => {
        if (!isId(input?.archiveId) || !isId(input.artifactId) || !isId(input.runId)
          || input.planSha256 !== undefined && (typeof input.planSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.planSha256))
          || input.rollbackArchiveId !== undefined && !isId(input.rollbackArchiveId)
          || input.inbox !== undefined && (!validInbox(input.inbox) || input.rollbackArchiveId !== undefined)
          || input.requireRollback !== undefined && typeof input.requireRollback !== 'boolean')
          return fail('invalid_input', '需要原归档 ID、已验证的候选产物 ID 和运行 ID');
        return archivedEvidence(() => actions.playtestArchive?.()?.adoptCandidate(input, signal), signal, receipt => receipt.adopted);
      }, undefined, summarizeInboxInput),
    rollback_playtest_candidate: tool('rollback_playtest_candidate',
      async (input: {archiveId: string; rollbackArchiveId?: string; inbox?: PlaytestInbox}, signal?: AbortSignal) => {
        if (!isId(input?.archiveId) || input.rollbackArchiveId !== undefined && !isId(input.rollbackArchiveId)
          || input.inbox !== undefined && (!validInbox(input.inbox) || input.rollbackArchiveId !== undefined))
          return fail('invalid_input', '需要已采纳的候选归档 ID，可提供完整原归档 ID 或反馈收件箱');
        return archivedEvidence(() => actions.playtestArchive?.()?.rollbackCandidate(input, signal));
      }, undefined, summarizeInboxInput),
    list_online_playtest_feedback: tool('list_online_playtest_feedback', async (input: PlaytestInbox & {before?: number}, signal?: AbortSignal) =>
      !validInbox(input) ? fail('invalid_input', '需要反馈服务地址和作者密钥')
        : archivedEvidence(() => listOnlinePlaytestFeedback(input, signal), signal), undefined, summarizeInboxInput),
    list_online_playtest_releases: tool('list_online_playtest_releases', async (input: PlaytestInbox, signal?: AbortSignal) =>
      !validInbox(input) ? fail('invalid_input', '需要反馈服务地址和作者密钥')
        : archivedEvidence(() => listOnlinePlaytestReleases(input, signal), signal), undefined, summarizeInboxInput),
    restore_online_playtest_project: tool('restore_online_playtest_project',
      async (input: PlaytestPublishedProject, signal?: AbortSignal) => {
        if (!validInbox(input) || (input.version === undefined ? !isPlaytestFeedbackId(input.feedbackId)
          : !validPlaytestVersion(input.version) || input.feedbackId !== undefined))
          return fail('invalid_input', '需要反馈服务地址、作者密钥以及发布版本或反馈 ID');
        return archivedEvidence(() => actions.playtestArchive?.()?.restoreOnlineProject(input, signal));
      }, undefined, summarizeInboxInput),
    open_online_playtest_feedback: tool('open_online_playtest_feedback',
      async (input: PlaytestInbox & {feedbackId: string}, signal?: AbortSignal) => {
        if (!validInbox(input) || !isPlaytestFeedbackId(input.feedbackId))
          return fail('invalid_input', '需要反馈服务地址、作者密钥和反馈 ID');
        return archivedEvidence(() => actions.playtestArchive?.()?.openOnlineFeedback(input, signal), signal);
      }, undefined, summarizeInboxInput),
    export_playtest_archive: tool('export_playtest_archive', async (input: {archiveId: string}, signal?: AbortSignal) =>
      !isId(input?.archiveId) ? fail('invalid_input', '需要归档 ID')
        : archivedEvidence(() => actions.playtestArchive?.()?.exportFullArchive(input.archiveId, signal), signal), summarizeFileExport),
    open_playtest_archive: tool('open_playtest_archive', async (input: {file: File}, signal?: AbortSignal) => {
      const file = input?.file;
      if (!validPlaytestFile(file)) return fail('invalid_input', '需要有效大小的试玩 File');
      const archive = actions.playtestArchive?.();
      if (!archive) return fail('not_ready', '试玩归档尚未就绪');
      return archivedEvidence(() => archive.openFullArchive(file, signal), signal);
    }, undefined, summarizeFileInput),
    export_playtest_feedback_clip: tool('export_playtest_feedback_clip',
      async (input: {archiveId: string} & PlaytestFeedbackShareSelection, signal?: AbortSignal) => {
        if (!isId(input?.archiveId) || !isId(input.timeline) || !isPlaytestFeedbackId(input.feedbackId)
          || input.feedbackScope !== undefined && input.feedbackScope !== 'single' && input.feedbackScope !== 'window'
          || input.expectedFeedbackDigest !== undefined && (!input.feedbackScope || !/^[a-f0-9]{64}$/.test(input.expectedFeedbackDigest))
          || input.endAtFeedback !== undefined && (input.endAtFeedback !== true || input.after !== 0)
          || ![input.before, input.after].every(size => isRevision(size) && size < MAX_PLAYTEST_EXCERPT_POSITIONS)
          || input.step !== undefined && (!isRevision(input.step) || input.step === 0)
          || input.frameId !== undefined && (!isPlaytestFrameId(input.frameId) || input.frameId.startsWith('initial:'))
          || input.replayPrefix !== undefined && typeof input.replayPrefix !== 'boolean')
          return fail('invalid_input', '需要归档 ID、时间线、反馈 ID 及有效的前后步数');
        return archivedEvidence(() => actions.playtestArchive?.()?.exportFeedbackShare(input, signal), signal);
      }, summarizeFileExport),
    export_playtest_capture_clip: tool('export_playtest_capture_clip',
      async (input: {archiveId: string} & PlaytestCaptureShareSelection, signal?: AbortSignal) => {
        if (!isId(input?.archiveId) || !isId(input.timeline) || !validAddress(input.from) || !validAddress(input.to)
          || input.replayPrefix !== undefined && typeof input.replayPrefix !== 'boolean')
          return fail('invalid_input', '需要归档 ID、时间线及有效的起止帧');
        return archivedEvidence(() => actions.playtestArchive?.()?.exportCaptureShare(input, signal), signal);
      }, summarizeFileExport),
    export_playtest_live_capture_clip: tool('export_playtest_live_capture_clip',
      async (input: {archiveId: string} & PlaytestLiveCaptureShareSelection, signal?: AbortSignal) => {
        if (!isId(input?.archiveId)
          || input.recentSteps !== undefined && (!isRevision(input.recentSteps) || input.recentSteps < 1 || input.recentSteps > MAX_PLAYTEST_STEPS)
          || input.recentSeconds !== undefined && (input.recentSteps !== undefined || !isRevision(input.recentSeconds) || input.recentSeconds < 1)
          || input.replayPrefix !== undefined && typeof input.replayPrefix !== 'boolean')
          return fail('invalid_input', '需要归档 ID 及有效的录制快照窗口');
        return archivedEvidence(() => actions.playtestArchive?.()?.exportLiveCaptureShare(input, signal), signal);
      }, summarizeFileExport),
    open_playtest_feedback_clip: tool('open_playtest_feedback_clip',
      async (input: {file: File}, signal?: AbortSignal) => {
        const file = input?.file;
        if (!validPlaytestFile(file))
          return fail('invalid_input', '需要有效大小的试玩 File');
        const archive = actions.playtestArchive?.();
        if (!archive) return fail('not_ready', '试玩归档尚未就绪');
        return archivedEvidence(() => archive.openFeedbackClip(file, signal), signal);
      }, undefined, summarizeFileInput),
    open_playtest_capture_clip: tool('open_playtest_capture_clip',
      async (input: {file: File; startAt?: PlaytestClipAddress}, signal?: AbortSignal) => {
        const {file, startAt} = input ?? {};
        if (!validPlaytestFile(file) || startAt !== undefined && (!validAddress(startAt) || startAt.step === 0 || startAt.frameId?.startsWith('initial:')))
          return fail('invalid_input', '需要有效大小的试玩 File 和可选的录制帧位置');
        const archive = actions.playtestArchive?.();
        if (!archive) return fail('not_ready', '试玩归档尚未就绪');
        return archivedEvidence(() => archive.openCaptureClip(file, startAt, signal), signal);
      }, undefined, summarizeFileInput),
    get_project_context: tool('get_project_context', getProjectContext),
    check: tool('check', async (input: ProjectInput) => {
      const rejected = admit(input, 'check');
      if (rejected) return rejected;
      const result = actions.check();
      return result ? ok(await result) : fail('busy', '检查操作已达上限');
    }),
    get_diagnostics: tool('get_diagnostics', diagnostics),
    play: tool('play', (input: ProjectInput) => {
      const rejected = admit(input, 'play');
      if (rejected) return rejected;
      const attemptId = actions.play();
      return attemptId ? ok({attemptId}) : fail('busy', '构建操作已达上限');
    }),
    wait_for_event: tool('wait_for_event', waitFor),
    stop: tool('stop', (input: {runId: string}): StopResult => {
      const result = debug.getRun(input?.runId);
      if (!result.ok) return result;
      if (result.result.exit) return ok({status: 'exited' as const, runId: input.runId, exit: result.result.exit});
      if (!actions.stopRun(input.runId)) return fail('not_found', '指定运行已不可用');
      const observed = debug.getRun(input.runId);
      return observed.ok && observed.result.exit ? ok({status: 'exited' as const, runId: input.runId, exit: observed.result.exit}) :
        ok({status: 'stopping' as const, runId: input.runId});
    }),
    get_runtime_script_diagnostics: tool('get_runtime_script_diagnostics', getRuntimeScriptDiagnostics),
    get_build: tool('get_build', (input: {attemptId: string}) => debug.getBuild(input?.attemptId)),
    get_run: tool('get_run', (input: {runId: string}) => {
      const run = debug.getRun(input?.runId);
      if (!run.ok) return run;
      return ok({...run.result, ...runtimeCapabilities(actions, run.result.runId)});
    }),
    read_run_events: tool('read_run_events', (input: {runId: string} & ReadRunEventsOptions) => {
      const {runId, ...options} = input ?? {};
      return debug.readRunEvents(runId, options);
    }),
    screenshot: tool('screenshot', (input: ScreenshotInput, signal?: AbortSignal): Promise<InteractionResult<GameScreenshot>> =>
      actions.interaction?.()?.screenshot(input, signal) ?? Promise.resolve({ok: false, error: {code: 'unsupported', message: '当前预览不支持截图'}}), result => {
      if (!result.ok) return result;
      const {bytes, ...metadata} = result.result;
      return ok({...metadata, byteLength: bytes.byteLength});
    }),
    game_input: tool('game_input', (input: GameInput) =>
      actions.interaction?.()?.gameInput(input) ?? fail('unsupported', '当前预览不支持自动输入')),
    wait_for_input: tool('wait_for_input', (input: WaitForInput, signal?: AbortSignal) =>
      actions.interaction?.()?.waitForInput(input, signal) ?? Promise.resolve(fail('unsupported', '当前预览不支持输入回执'))),
    get_runtime_tree: tool('get_runtime_tree', (input: RuntimeTreeInput, signal?: AbortSignal) =>
      observeRuntime('tree', input, signal, (runner, request) => runner.getRuntimeTree(request, signal))),
    inspect_runtime_node: tool('inspect_runtime_node', (input: RuntimeNodeInput, signal?: AbortSignal) =>
      observeRuntime('node', input, signal, (runner, request) => runner.inspectRuntimeNode(request, signal))),
    runtime_set: tool('runtime_set', async (input: RuntimeSetInput, signal?: AbortSignal): Promise<RuntimeSetResult> => {
      const prepared = prepareRuntimeSet(input, signal);
      if (!prepared.ok) return prepared;
      const {runId, timeoutMs, command} = prepared.result;
      const run = debug.getRun(runId);
      if (!run.ok) return runtimeWriteError('not_found');
      if (run.result.exit || run.result.state === 'stopping' || run.result.state === 'exited') return runtimeWriteError('run_ended');
      const runner = actions.runtimeWrite?.();
      return runner ? runner.setRuntimeProperty({runId, timeoutMs, ...command}, signal) : runtimeWriteError('unsupported');
    }, undefined, input => {
      const prepared = prepareRuntimeSet(input);
      if (!prepared.ok) return {omitted: true};
      const {runId, timeoutMs, command} = prepared.result;
      return {runId, timeoutMs, ...command};
    }),
  });

  return {
    api, methodBackend, summerCall, getSummerProjectContext, getSummerDiagnostics, getSummerDebuggerErrors, getScriptErrors,
    subscribe(observer: (call: PlaygroundApiCall) => void) {
      observers.add(observer);
      return () => { observers.delete(observer); };
    },
    recentLifecycleEvents, waitLifecycleEvents, cancelWaits,
    disposeWaits() {
      waitsDisposed = true;
      cancelWaits();
    },
  };
}

export type PlaygroundApi = ReturnType<typeof createPlaygroundApi>['api'];
