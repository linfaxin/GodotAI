import { BrowserPlaytestStore, type PlaytestArchiveOpenResult, type PlaytestArchiveSummary, type PlaytestFrameLinkResult,
  type PlaytestCaptureWriteLease } from '@godot-js/engine/playtest/browser-store';
import type { PlaytestArchiveVersion, PlaytestAsset, PlaytestAssetBlob, PlaytestCaptureShareSelection, PlaytestClipAddress, PlaytestFeedbackShareSelection,
  PlaytestLiveCaptureShareSelection, PlaytestArchive, PlaytestContinuationExpectation } from '@godot-js/engine/playtest/archive';
import { isStrictRolling, PLAYTEST_EXTENSION, PLAYTEST_SCHEMA_VERSION, PlaytestArchiveError, isPlaytestFeedbackId, isPlaytestFrameId, playtestRuntimeAssets, supportsPlaytestRetention, type PlaytestHeader, type PlaytestPath, type PlaytestRunIdentity, type PlaytestReleaseDocument, type PlaytestSiteDocument, type PlaytestExcerpt, type PlaytestFeedback, type PlaytestFeedbackLinkTarget, type PlaytestFrameSelector, type PlaytestFrameTarget, type PlaytestStoreTask, type StorePlanOptions } from '@godot-js/engine/playtest/archive';
import { MAX_PLAYTEST_STEPS, PLAYTEST_CHANNEL, PLAYTEST_TRIAL_STATE_VERSION, compatiblePlaytestCandidate, isPlaytestReplayRate, playtestJSON, readPlaytestStoreField, validPlaytestCheckpoint, type PlaytestFrame, type PlaytestStepRequest } from '@godot-js/engine/playtest/game';
import { PlaytestRecording, PlaytestWriteUnconfirmedError, type PlaytestRecordingResult } from '@godot-js/engine/playtest/recording';
import { choosePlaytestCheckpoint, createPlaytestRecoveryEvidence, playtestParkedFrame } from '@godot-js/engine/playtest/recovery';
import { candidateChecks, requiresCommitComparison, checkPlaytestWrite, PlaytestCandidateComparison, PlaytestCheckpointRolledBack, PlaytestCommandRejected, PlaytestSession, type PlaytestSessionEvent, type PlaytestTransport } from '@godot-js/engine/playtest/session';
import type { GameProbeInput, GameProbeResult } from '@godot-js/engine/browser/dedicated/worker-runner';
import type { ArtifactSetManifest } from '@godot-js/engine/artifact-set';
import { confirmsPlaytestPosition, readPlaytestBaseline, type PlaytestReleaseInputs } from '../playtest-preview-context';
import { listOnlinePlaytestFeedback, readOnlinePlaytestFeedback, readOnlinePlaytestProject,
  type PlaytestInbox, type PlaytestPublishedProject } from '../playtest-online-feedback';
import { createPlaytestReplayHtml, type PlaytestReplayImage } from './playtest-replay';
import { createViewTimeline, lastDueStep, pagedDueStep, viewTimeMs, type ViewState } from './playtest-view-timeline.ts';
import { comparePlaytestRender } from './playtest-render-comparison';
import { playtestDigest } from '@godot-js/engine/playtest/archive';
import { candidateEvidenceJSON, candidateFeedback, candidatePlan, candidateTarget, readCandidateAdoption,
  type CandidateEvidence, type CandidateOptions, type CandidatePlan, type CandidateRollback } from '../playtest-candidate';
import { parseProject } from '../project-model';
import { loadTrialBuilds } from '../playtest-trial-build';

export interface PlaytestRun {
  runId: string;
  identity: PlaytestRunIdentity;
  probe(input: Omit<GameProbeInput, 'runId'>, signal?: AbortSignal, parkedStep?: number): Promise<GameProbeResult>;
  viewport(): {width: number; height: number; dpr: number} | undefined;
  transport: PlaytestTransport;
  stop(): Promise<unknown>;
}

export interface PlaytestBuildRun extends PlaytestRun {
  releaseRoot: string;
  context: Pick<PlaytestHeader, 'releaseId' | 'descriptorHash' | 'candidateId'>;
  sourceRevision: number;
  compiled: Record<string, unknown>;
  project: string;
  manifest?: ArtifactSetManifest;
  packs: ReadonlyMap<string, Uint8Array>;
  assertCurrent?(): void;
}

interface PlaytestBindings {
  captureHistoryEnabled(): boolean;
  checkpointSeekEnabled(): boolean | undefined;
  newProject(project: unknown): Promise<unknown>;
  startCapture(signal: AbortSignal): Promise<PlaytestBuildRun>;
  prepareCandidate(): { start(signal: AbortSignal): Promise<PlaytestBuildRun>; viewport: { width: number; height: number } };
  startArchive(header: PlaytestHeader, inputs: PlaytestReleaseInputs,
    loadPack: (sha256: string) => Promise<Uint8Array>, signal: AbortSignal, beforeLaunch: () => Promise<void>,
    isolated?: boolean, viewport?: { width: number; height: number }, captureInitial?: boolean): Promise<PlaytestRun>;
}

function captureHeader(build: PlaytestBuildRun,
  { initial, contract, storeHistoryDurationMs }: Pick<PlaytestHeader, 'initial' | 'contract' | 'storeHistoryDurationMs'>): PlaytestHeader {
  return { ...build.context, contract, initial, recordingRun: build.identity, sourceRevision: build.sourceRevision,
    ...(storeHistoryDurationMs !== undefined && { storeHistoryDurationMs }),
    buildKey: String(build.compiled.buildKey), artifactId: String(build.compiled.artifactId), compiled: build.compiled,
    packs: [...build.packs.keys()], ...(build.manifest ? { artifactSet: { ...build.manifest } } : {}) };
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type FrameAnchor = Pick<PlaytestFrameTarget, 'step' | 'frameId'>;
type ReplayPark = FrameAnchor & { runId: string; positionId?: number };
type ReplayPhase = 'seek' | 'resume' | 'resume-recovery' | 'takeover' | 'pause' | 'step' | 'stop';
type ReplayStatus = 'preparing' | 'playing' | 'buffering' | 'pausing' | 'paused' | 'stopped' | 'ended' | 'failed' | 'cancelled';
export type PlaytestReplayState = Readonly<{
  archiveId: string; replayId: string; timeline: string; status: ReplayStatus;
  runId: string | null; fromStep: number; targetStep: number; verifiedThrough: number | null;
  rate: number; rateSupported: boolean;
  parked: Readonly<ReplayPark> | null; reason?: string;
}>;
export type PlaytestReplayObserver = (state: PlaytestReplayState | null) => void;
type ReplayProgress = Partial<Pick<PlaytestReplayState, 'status' | 'runId' | 'verifiedThrough' | 'rate'>>;
type CheckpointFailure = { step: number; reason: string };
type HistoryCoverage = Awaited<ReturnType<BrowserPlaytestStore['checkpointStoreHistoryReceipt']>>['coverage'];
type ReplayCheckpoint = { step?: number; restoredFrom?: number; end?: FrameAnchor; failure?: CheckpointFailure;
  inPlace?: boolean; historyCoverage?: HistoryCoverage };
type ReplayControl = { signal?: AbortSignal; from: number; initial?: FrameAnchor; realTime?: boolean; report: (change: ReplayProgress) => void;
  rate?: { bind: (owner: PlaytestSession) => Promise<void>; release: (owner: PlaytestSession) => void } };
export type PlaytestReplayInput = { archiveId: string } & PlaytestFrameSelector;
export type PlaytestRenderEvidenceInput = PlaytestReplayInput & Pick<GameProbeInput, 'geometryHit'> & {
  runId: string; source?: 'current' | 'first-parked';
};
type RenderedProbe = Extract<Extract<GameProbeResult, { ok: true }>['result'], { mode: 'rendered' }>;
const playtestSceneTree = { depth: 4 };
type ReplayTimeline = Pick<PlaytestReplayInput, 'archiveId' | 'timeline'>;
type CurrentReplayPosition = ReplayTimeline & { runId?: never; step?: never; frameId?: never };
export type PlaytestResumeReplayInput = ((PlaytestReplayInput & { runId: string }) | CurrentReplayPosition) & { rate?: number };
export type PlaytestSeekReplayInput = PlaytestReplayInput & (
  { replayId?: string; capture?: never; captureFirstDraw?: true }
  | { replayId?: never; capture: Omit<PlaytestCaptureIdentity, 'archiveId'>; captureFirstDraw?: never }
);
export type PlaytestScrubInput = { archiveId: string; timeline: string; step: number; capture?: Omit<PlaytestCaptureIdentity, 'archiveId'> };
export type PlaytestStepReplayInput = { delta: number } & (
  (PlaytestReplayInput & { runId: string; replayId?: never; capture?: never })
  | (CurrentReplayPosition & { replayId?: string; capture?: never })
  | { archiveId: string; capture: Omit<PlaytestCaptureIdentity, 'archiveId'>;
    timeline?: never; replayId?: never; runId?: never; step?: never; frameId?: never }
);
export type PlaytestStopReplayInput = { archiveId: string } & (
  { timeline: string; replayId?: string; capture?: never; frameId?: never }
  | { replayId?: never; capture: Omit<PlaytestCaptureIdentity, 'archiveId'> } & (
    { timeline?: never; frameId?: never } | { timeline: string; frameId: string }
  )
);
type ReplayPositionInput = ({ kind: 'seek' } & PlaytestSeekReplayInput)
  | ({ kind: 'step' } & PlaytestStepReplayInput)
  | ({ kind: 'stop' } & PlaytestStopReplayInput);
type ReplayPositionOrigin = { timeline: string; from: ReplayPark };
export type PlaytestContinuationInput = { archiveId: string; mode: 'fork' | 'replace'; retentionSeconds?: 0 | 10 | 30 | 60;
  checkpointPolicy?: 'declared' | 'replay-required' } & PlaytestFrameSelector;
export type PlaytestCaptureIdentity = { archiveId: string; runId: string; captureId: number };
export type PlaytestCaptureState = Readonly<PlaytestCaptureIdentity & {
  schema: 'godotai.playtest.capture-state/1';
  timeline: string | null;
  status: NonNullable<PlaytestSessionEvent['captureStatus']>;
  liveAdvancing: boolean;
  step: number;
  receivedThrough: number;
  committedThrough: number;
  pendingEventCount: number;
}>;
export type PlaytestCaptureObserver = (state: PlaytestCaptureState | null) => void;
type FirstContinuationWrite = { path: string; through: number; retainedFrom: number; visibleStart?: number; runId: string };
type FinishedRecording = { result: PlaytestRecordingResult; archive?: PlaytestArchiveSummary };
type CommittedCapture = PlaytestCaptureIdentity & { timeline: string; range: { first: number; last: number }; recording: PlaytestRecordingResult };
type RecordingTarget = {
  path: () => string | undefined;
  parent?: { path: string; frameId?: string };
  firstCaptureStep: number;
  hasCommitted: boolean;
  committedThrough: number;
  visibleStart?: number;
  paused?: boolean;
  cancelBeforeStep?: number;
  runtimeStopped?: boolean;
  finished: Promise<FinishedRecording>;
};
const unavailableFrame = (error: unknown) => error instanceof PlaytestArchiveError && error.code === 'frame_unavailable';
const operationError = (error: unknown) => unavailableFrame(error) ? '此帧已失效或不在所选时间线'
  : error instanceof PlaytestArchiveError && error.code === 'feedback_unavailable' ? '此反馈已失效或不在所选时间线'
  : error instanceof Error ? error.message : String(error);

async function fetchBytes(url: URL, signal?: AbortSignal) {
  const response = await fetch(url, { cache: 'no-cache', redirect: 'error', signal });
  if (!response.ok) throw Error('无法读取试玩资产 ' + url.pathname);
  return new Uint8Array(await response.arrayBuffer());
}

async function storeBuild(store: BrowserPlaytestStore, build: PlaytestBuildRun, signal: AbortSignal, retainAssets = false, sharedEngine = false) {
  const root = new URL(build.releaseRoot);
  const get = (name: string) => fetchBytes(new URL(name, root), signal);
  let retained: PlaytestAssetBlob[] | undefined = retainAssets ? [] : undefined;
  const save = async (asset: PlaytestAsset) => {
    await store.putAsset(asset, sharedEngine && !asset.path.startsWith('packs/'));
    if (retained) {
      try { retained.push({ path: asset.path, sha256: asset.sha256, blob: new Blob([asset.bytes as Uint8Array<ArrayBuffer>]) }); }
      catch { retained = undefined; }
    }
  };
  const [releaseBytes, manifestBytes] = await Promise.all([get('engine-release.json'), get('manifest.json')]);
  const release = JSON.parse(new TextDecoder().decode(releaseBytes)) as PlaytestReleaseDocument;
  const site = JSON.parse(new TextDecoder().decode(manifestBytes)) as PlaytestSiteDocument;
  await save({ path: 'engine-release.json', sha256: build.context.descriptorHash, bytes: releaseBytes });
  await save({ path: 'manifest.json', sha256: build.context.candidateId, bytes: manifestBytes });
  for (const asset of playtestRuntimeAssets(release, site)) {
    signal.throwIfAborted();
    await save({ path: asset.path, sha256: asset.sha256, bytes: await get(asset.path) });
  }
  for (const [sha256, bytes] of build.packs) {
    signal.throwIfAborted();
    await save({ path: 'packs/' + sha256 + '.pck', sha256, bytes });
  }
  return retained;
}

export function createPlaytestPanel(bindings: PlaytestBindings) {
  const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const dialog = get<HTMLDialogElement>('playtest-dialog');
  const toggle = get<HTMLButtonElement>('playtest-toggle');
  const trialButton = get<HTMLButtonElement>('playtest-trial');
  type TrialPosition = { archiveId: string; revision: PlaytestArchiveSummary['revision']; timeline: string; step: number; frameId: string };
  let trial: TrialPosition | undefined;
  let trialBuilds: Awaited<ReturnType<typeof loadTrialBuilds>>;
  let loadingTrialBuilds: Promise<void> | 'failed' | undefined;
  const status = get('playtest-status');
  const evidence = get('playtest-evidence');
  const pathControl = get<HTMLSelectElement>('playtest-path');
  const stepControl = get<HTMLInputElement>('playtest-step');
  const frameIdControl = get<HTMLInputElement>('playtest-frame-id');
  const comparePath = get<HTMLSelectElement>('playtest-diff-path');
  const compareStep = get<HTMLInputElement>('playtest-diff-step');
  const stateField = get<HTMLInputElement>('playtest-state-field');
  const retentionWindow = get<HTMLSelectElement>('playtest-retention');
  const continuationRetention = get<HTMLSelectElement>('playtest-continuation-retention');
  const continuationRetentionLabel = get('playtest-continuation-retention-label');
  const viewSlider = get<HTMLInputElement>('playtest-view-slider');
  const viewScrubber = get('playtest-view-scrubber');
  const viewPlay = get<HTMLButtonElement>('playtest-view-play');
  const viewStop = get<HTMLButtonElement>('playtest-view-stop');
  const viewNext = get<HTMLButtonElement>('playtest-view-next');
  const viewPrevious = get<HTMLButtonElement>('playtest-view-previous');
  const viewRate = get<HTMLSelectElement>('playtest-view-rate');
  const viewControls = get('playtest-view-controls');
  let browsingRate: string | undefined;
  const viewPosition = get<HTMLOutputElement>('playtest-view-position');
  const feedbackControl = get<HTMLSelectElement>('playtest-replay-feedback');
  const beforeControl = get<HTMLInputElement>('playtest-replay-before');
  const afterControl = get<HTMLInputElement>('playtest-replay-after');
  const replaySection = get('playtest-replay');
  const feedbackPicker = get('playtest-replay-feedback-picker');
  const attachImage = get<HTMLButtonElement>('playtest-replay-attach');
  const imageHint = get('playtest-replay-image-hint');
  const downloadLink = get<HTMLAnchorElement>('playtest-replay-download');
  const replaySummary = get('playtest-replay-summary');
  const replayPreview = get<HTMLDetailsElement>('playtest-replay-preview');
  const replayPreviewFrame = get<HTMLIFrameElement>('playtest-replay-preview-frame');
  const openReplay = get<HTMLButtonElement>('playtest-replay-open');
  const moreFeedback = get<HTMLButtonElement>('playtest-replay-feedback-more');
  const prepareReplay = get<HTMLButtonElement>('playtest-replay-prepare');
  const copyFeedbackLink = get<HTMLButtonElement>('playtest-feedback-link');
  const shareClip = get<HTMLButtonElement>('playtest-replay-share-clip');
  const sharePrefixLabel = get('playtest-replay-share-prefix-label');
  const sharePrefix = get<HTMLInputElement>('playtest-replay-share-prefix');
  const shareLinkText = get<HTMLInputElement>('playtest-replay-share-link-text');
  const liveShareBar = get('playtest-live-share-bar');
  const liveWindows = Array.from(get('playtest-live-windows').querySelectorAll('button'));
  const preview = get('preview');
  const liveShare = get<HTMLButtonElement>('playtest-live-share');
  const liveSharePrefix = get<HTMLButtonElement>('playtest-live-share-prefix');
  const liveShareStatus = get('playtest-live-share-status');
  const finishView = get<HTMLButtonElement>('playtest-finish-view');
  const captureHistory = get<HTMLDetailsElement>('playtest-capture-history');
  const captureHistoryStep = get<HTMLInputElement>('playtest-capture-history-step');
  const captureHistoryStatus = get('playtest-capture-history-status');
  const captureHistoryData = get('playtest-capture-history-data');
  const operations = Array.from(dialog.querySelectorAll<HTMLButtonElement | HTMLInputElement>('[data-playtest-operation]'));
  let store: BrowserPlaytestStore | undefined;
  let summary: PlaytestArchiveSummary | undefined;
  let active: PlaytestRun | undefined;
  let session: PlaytestSession | undefined;
  let recording: PlaytestRecording | undefined;
  const captureObservers = new Set<{ current: PlaytestRecording; refresh: () => void; finish: () => void }>();
  function refreshCaptureObservers() {
    for (const observer of captureObservers) if (observer.current === recording) observer.refresh();
  }
  let recordingOwner: PlaytestSession | undefined;
  let recordingTarget: RecordingTarget | undefined;
  let captureAssets: { archiveId: string; assets: readonly PlaytestAssetBlob[] } | undefined;
  let liveSharing = false;
  let captureId: number | undefined;
  let pending: { id: string; abort: AbortController; dismiss: boolean; selection: number } | undefined;
  type ParkedFrame = FrameAnchor & { positionId: number; archiveId: string; path: string; clock: PlaytestFrame['clock']; checkpoint?: number; end?: FrameAnchor;
    firstDraw?: RenderedProbe }
    & Pick<PlaytestSessionEvent, 'renderSerial' | 'geometryEpoch'>;
  let parked: ParkedFrame | undefined;
  type ViewTarget = { path: string } & FrameAnchor;
  type ViewDraw = ViewTarget & { archiveId: string; timeline: string; runId: string; timeMs: number;
    renderSerial: number; geometryEpoch: number };
  type ArchiveView = { owner: PlaytestSession; archiveId: string; path: string; first: number; last: number;
    abort: AbortController; timeline: ReturnType<typeof createViewTimeline<ViewDraw>>; state?: ViewState<ViewDraw>;
    unresolved?: boolean; dragging?: boolean; baseTime?: number; duration?: number };
  let viewing: ArchiveView | undefined;
  // A pending resume belongs to one panel request, even if a later seek selects the same step.
  let panelSeek: { step?: number } | undefined;
  let resumeAfter: typeof panelSeek;
  function resetPanelSeek() {
    panelSeek = undefined;
    resumeAfter = undefined;
  }
  const resumeButton = get<HTMLButtonElement>('playtest-resume');
  let selection = 0;
  let panelSteps: { capture?: RecordingTarget; abort: AbortController; tail: Promise<PositionReceipt | undefined> } | undefined;
  function invalidateSelection(origin?: 'slider') {
    // A scrub batch already checks its latest target before publishing.
    if (origin !== 'slider' || !scrubBatch) ++selection;
    resetPanelSeek();
    panelSteps?.abort.abort();
  }
  type ReplayVerification = ReturnType<typeof replayVerification> & { evidenceSaveError?: string };
  type ReplayResult = { position: ReplayPark | null; verification: ReplayVerification; recovery?: ReplayVerification; initialPause?: boolean };
  type ReplayPublication = {
    memoryOnly?: boolean;
    canPublish?: () => boolean;
    onPosition: (result: PositionReceipt) => void;
  };
  type HostPlayback = { archiveId: string; replayId: string; timeline: string; pause: AbortController;
    done: Promise<ReplayResult>; waitForRelease: () => Promise<void>;
    report: (change: ReplayProgress) => void; changeRate: (rate: number) => Promise<void>; position?: PositionReceipt };
  let hostPlayback: HostPlayback | undefined;
  let replayControlOwner: AbortController | undefined;
  const replayControls: Array<(owner: AbortController, release: () => void) => void> = [];
  type ScrubBatch = {
    archiveId: string;
    fast: boolean;
    abort: AbortController;
    pending: Set<{ timeline: string; step: number }>;
    done: Promise<PositionReceipt | undefined>;
    published: boolean;
  };
  let scrubBatch: ScrubBatch | undefined;
  let replayState: PlaytestReplayState | null = null;
  const replayObservers = new Set<{ observer: PlaytestReplayObserver; unsubscribe: () => void }>();
  let inboxBefore: number | null = null;
  type CandidateSource = { archiveId: string; path: string; buildKey: string; artifactId: string; releaseId: string;
    digestThrough: number; sha256: string | null; frameId?: string; feedbackId?: string; rollback?: CandidateRollback };
  type AdoptionInput = { archiveId: string; artifactId: string; runId: string; planSha256?: string;
    rollbackArchiveId?: string; inbox?: PlaytestInbox; requireRollback?: boolean };
  let candidateEdit = 0;
  let verifiedCandidate: { build: PlaytestBuildRun; baseline: Awaited<ReturnType<typeof readPlaytestBaseline>>;
    sourceRevision?: string | null;
    result: CandidateEvidence & { source: CandidateSource; plan: CandidatePlan } } | undefined;
  const candidateAssertion = get<HTMLInputElement>('playtest-assertion');
  const candidateMode = get<HTMLSelectElement>('playtest-candidate-mode');
  const checksInput = get<HTMLTextAreaElement>('playtest-checks');
  candidateMode.addEventListener('input', () => { get('playtest-checks-label').hidden = candidateMode.value !== 'repair'; });
  function panelChecks(target: number) {
    if (candidateMode.value !== 'repair') return;
    if (!checksInput.value.trim()) throw Error('请填写修复检查，例如 [{"at":"last","field":"/store/score","equals":2}]');
    let checks: unknown;
    try { checks = JSON.parse(checksInput.value); }
    catch { throw Error('修复检查需要有效的 JSON 数组'); }
    return candidateChecks('repair', checks, target);
  }
  const candidatePreserve = get<HTMLInputElement>('playtest-preserve-through');
  const candidateEnd = get<HTMLInputElement>('playtest-candidate-target');
  const candidateStatus = get<HTMLElement>('playtest-candidate-status');
  function invalidateCandidate() {
    candidateEdit++;
    if (!verifiedCandidate) return;
    verifiedCandidate = undefined;
    candidateStatus.textContent = '验证计划已改变，请重新验证。';
    refreshReplayControls();
  }
  for (const field of [candidateAssertion, candidateMode, checksInput, candidatePreserve, candidateEnd, pathControl, feedbackControl])
    field.addEventListener('input', invalidateCandidate);
  let observationPage: { archiveId: string; path: string; step: number; frameId?: string; payload: Record<string, unknown>;
    items: unknown[]; next: number | null } | undefined;
  let feedbackPage: (FrameAnchor & { useClipRange?: true; archiveId: string; path: string; items: PlaytestFeedback[]; next: number | null }) | undefined;
  let feedbackLinkImport: { hash: string; target: PlaytestFeedbackLinkTarget } | undefined;
  let preparedClip: PlaytestExcerpt | undefined;
  let downloadUrl: string | undefined;
  let historyRead: AbortController | undefined;
  let historyTarget: { archiveId: string; timeline: string; step: number; capture: RecordingTarget } | undefined;
  let historySelection: { capture: RecordingTarget; timeline: string; step: number; frameId?: string } | undefined;
  let historyRequested = false;

  function panelFeedback() {
    if (feedbackPage && feedbackPage.archiveId === summary?.id && feedbackPage.path === pathControl.value)
      return feedbackPage.items[feedbackControl.selectedIndex];
  }
  function selectedCandidate() {
    const source = verifiedCandidate?.result.source;
    if (!source || source.archiveId !== summary?.id || source.path !== pathControl.value) return;
    const feedback = panelFeedback();
    const feedbackId = feedback ? feedback.feedbackId : summary.header.clip?.feedbackTarget?.feedbackId;
    return source.feedbackId === feedbackId ? verifiedCandidate : undefined;
  }
  function panelCandidate() {
    const candidate = selectedCandidate();
    if (!candidate) return;
    const { plan } = candidate.result;
    if (candidateMode.value !== plan.mode || candidateAssertion.value.trim() !== plan.assertion
      || candidatePreserve.valueAsNumber !== plan.preserveThrough || candidateEnd.value && candidateEnd.valueAsNumber !== plan.targetStep) return;
    try {
      if (plan.mode === 'repair' && playtestJSON(panelChecks(plan.targetStep)) !== playtestJSON(plan.checks)) return;
    } catch { return; }
    return candidate;
  }

  function refreshCaptureHistory() {
    const capture = recordingTarget, source = summary;
    const timeline = capture?.hasCommitted ? capture.path() : capture?.parent?.path;
    const first = timeline ? Math.max(1, capture?.visibleStart ?? 0, firstVisibleStep(source, timeline)) : 1;
    const last = capture?.committedThrough ?? 0;
    captureHistory.hidden = !recording || !capture || !bindings.captureHistoryEnabled();
    const wasDisabled = captureHistoryStep.disabled;
    captureHistoryStep.disabled = !source || !timeline || last < first;
    if (captureHistory.hidden || captureHistoryStep.disabled) {
      historySelection = undefined;
      historyRequested = false;
      historyTarget = undefined;
      historyRead?.abort();
      captureHistoryData.textContent = '';
      captureHistoryStatus.textContent = '等待已提交帧…';
      if (captureHistory.hidden) captureHistory.open = false;
      return;
    }
    const previous = captureHistoryStep.valueAsNumber;
    captureHistoryStep.min = String(first);
    captureHistoryStep.max = String(last);
    if (wasDisabled && captureHistory.open) void showCaptureHistory();
    if (previous < first && captureHistoryData.textContent) {
      historySelection = undefined;
      if (historyRequested) finishView.disabled = true;
      historyTarget = undefined;
      historyRead?.abort();
      captureHistoryData.textContent = '';
      captureHistoryStatus.textContent = '所选帧已超出录制保留范围' + (historyRequested ? '，请重新选帧或收起历史以回看末帧' : '');
    }
  }

  async function showCaptureHistory() {
    historyTarget = undefined;
    const capture = recordingTarget, source = summary;
    const timeline = capture?.hasCommitted ? capture.path() : capture?.parent?.path;
    if (captureHistory.hidden || !captureHistory.open || captureHistoryStep.disabled || !recording || !capture || !source || !timeline) return;
    historyTarget = { archiveId: source.id, timeline, step: captureHistoryStep.valueAsNumber, capture };
    if (historyRead) return;
    const request = new AbortController();
    historyRead = request;
    try {
      while (historyTarget && !request.signal.aborted) {
        const target = historyTarget;
        historyTarget = undefined;
        try {
          const result = await archive().captureFrame(target.archiveId, { timeline: target.timeline, step: target.step }, request.signal);
          if (historyTarget || request.signal.aborted || !captureHistory.open || recordingTarget !== target.capture) continue;
          const { store, assertions, input } = result;
          if (historyRequested && result.step === captureHistoryStep.valueAsNumber)
            historySelection = { capture: target.capture, timeline: result.timeline, step: result.step, frameId: result.frameId };
          captureHistoryStatus.textContent = '已提交 · ' + result.timeline + ' · 第 ' + result.step + ' 帧';
          captureHistoryData.textContent = JSON.stringify({ frameId: result.frameId, store, input, assertions }, null, 2);
        } catch (error) {
          if (historyTarget || request.signal.aborted || recordingTarget !== target.capture) continue;
          captureHistoryData.textContent = '';
          captureHistoryStatus.textContent = operationError(error) + (historyRequested ? '，请重新选帧或收起历史以回看末帧' : '');
        }
      }
    } finally {
      historyRead = undefined;
      if (historyTarget) void showCaptureHistory();
      else refreshLiveShareControls();
    }
  }
  captureHistoryStep.oninput = () => {
    historyRequested = true;
    historySelection = undefined;
    void showCaptureHistory();
    refreshLiveShareControls();
  };
  captureHistory.ontoggle = () => {
    if (captureHistory.open) void showCaptureHistory();
    else {
      historyTarget = historySelection = undefined;
      historyRequested = false;
      historyRead?.abort();
      refreshLiveShareControls();
    }
  };

  function clearShareLink() {
    shareLinkText.hidden = true;
    shareLinkText.value = '';
  }
  function clearDownload() {
    preparedClip = undefined;
    sharePrefix.checked = false;
    clearShareLink();
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = undefined;
    downloadLink.hidden = true;
    downloadLink.removeAttribute('href');
    replaySummary.textContent = '';
    replayPreview.hidden = true;
    replayPreview.open = false;
    replayPreviewFrame.removeAttribute('src');
  }
  function readyForImage(clip: PlaytestExcerpt) {
    return !!session && !!active && !!parked && parked.archiveId === summary?.id
      && parked.path === clip.timeline.path && parked.step === clip.range.anchor
      && (!clip.feedback.frameId || clip.feedback.frameId === parked.frameId);
  }
  function refreshLiveShareControls() {
    refreshCaptureHistory();
    liveShareBar.hidden = !recording && !liveSharing;
    const busy = liveSharing || !recording || !!pending || !!recording.stopping;
    finishView.hidden = !recording;
    const chosen = captureHistory.open && historySelection?.capture === recordingTarget ? historySelection : undefined;
    const finishCaption = chosen ? '结束录制并回看第 ' + chosen.step + ' 帧' : '结束录制并回看';
    if (finishView.textContent !== finishCaption) finishView.textContent = finishCaption;
    finishView.disabled = busy || !captureId || !!replayControlOwner
      || captureHistory.open && historyRequested && !historySelection;
    const abandon = get<HTMLButtonElement>('playtest-abandon-takeover');
    abandon.hidden = !recording || !recordingTarget?.parent || recording.receivedThrough >= recordingTarget.firstCaptureStep;
    abandon.disabled = busy || abandon.hidden;
    for (const window of liveWindows) window.disabled = busy;
    liveShare.disabled = liveSharePrefix.disabled = busy
      || !recordingTarget?.hasCommitted || captureAssets?.archiveId !== summary?.id;
  }
  // A scrub can deliver more than 100 targets per second. Keep frame-dependent actions in
  // sync with the draw receipt without rebuilding the inbox, export and capture UI.
  function refreshPositionControls() {
    const busy = !!pending || !!recording || !!panelSeek;
    const clip = summary?.header.clip;
    const hasCheckpoint = summary?.header.contract.checkpointVersion === 1;
    get<HTMLButtonElement>('playtest-view').toggleAttribute('disabled', busy || !!viewing && viewing.state?.status !== 'failed' || !hasCheckpoint);
    const restore = get<HTMLButtonElement>('playtest-restore');
    restore.toggleAttribute('hidden', !hasCheckpoint);
    const frameId = frameIdControl.value.trim();
    restore.toggleAttribute('disabled', busy || !hasCheckpoint || !frameId && !(stepControl.valueAsNumber > 0));
    const position = confirmedPosition();
    const head = summary?.paths.find(path => path.id === pathControl.value);
    const canContinue = !!position && !!head;
    const missingFrameId = canContinue && !position.frameId;
    const canStart = canContinue && !clip && (position.step > 0 || !!position.frameId && includesBaseline(summary!, position.path));
    const strict = !!summary && isStrictRolling(summary.header);
    const strictOriginal = strict && head?.id === 'original';
    const canBranch = !strict || head?.state === 'complete';
    const canFork = canStart && canBranch;
    // Strict children can write their own suffix, including the first frame after the cut.
    const canContinueHere = canStart && position.step > 0 && !!position.frameId
      && (!strict || !strictOriginal && head.state !== 'recording' && position.step >= head.cut
        && (head.state === 'complete' || !summary!.paths.some(child => child.parent === head.id && child.cut > position.step)));
    const seeking = resumeTargetInFlight();
    const caption = resumeAfter ? '取消待播' : '继续原输入';
    if (resumeButton.textContent !== caption) resumeButton.textContent = caption;
    resumeButton.toggleAttribute('disabled', seeking ? !head || seeking.step !== undefined && seeking.step >= head.through
      : busy || !canContinue || position.step >= head.through);
    get('playtest-export').toggleAttribute('disabled', !!pending || !!resumeAfter);
    get<HTMLButtonElement>('playtest-takeover').toggleAttribute('disabled', busy || !canFork);
    trialButton.toggleAttribute('hidden', !isTrialArchive(summary));
    trialButton.toggleAttribute('disabled', !!trialButton.hidden || busy || !!trial || !canStart || !position.frameId);
    get<HTMLButtonElement>('playtest-fork-current').toggleAttribute('disabled',
      busy || !canFork || !!viewing || !position.step || !position.frameId);
    const continueHere = get<HTMLButtonElement>('playtest-continue-here');
    continueHere.toggleAttribute('hidden', strictOriginal);
    continueHere.toggleAttribute('disabled', busy || !canContinueHere);
    const derive = get<HTMLButtonElement>('playtest-derive-clip');
    derive.toggleAttribute('hidden', !clip);
    derive.toggleAttribute('disabled', busy || !clip || !!viewing && !position);
    get<HTMLButtonElement>('playtest-store-history').toggleAttribute('disabled', busy || !summary || !!viewing && !position);
    get('playtest-continue-hint').toggleAttribute('hidden', !missingFrameId || !canFork);
    continuationRetention.toggleAttribute('disabled', busy || !canContinue || strict);
    const unconfirmedView = !!viewing && !position;
    // At step zero only the first input can create a playable strict branch.
    const initial = frameId ? frameId.startsWith('initial:') : stepControl.valueAsNumber === 0;
    const branchDisabled = busy || !summary || !!clip || !canBranch || strict && initial;
    get('playtest-branch-name').toggleAttribute('disabled', branchDisabled);
    get('playtest-branch-switch').toggleAttribute('disabled', branchDisabled);
    get('playtest-create-branch').toggleAttribute('disabled', branchDisabled || unconfirmedView);
    get<HTMLButtonElement>('playtest-note').toggleAttribute('disabled', busy || !summary || unconfirmedView);
    const playback = hostPlayback && replayState?.replayId === hostPlayback.replayId ? replayState : undefined;
    const stepping = !viewing && !playback && !!(recording || panelSteps || position);
    const mode = playback ? '原输入回放' : stepping ? '逐帧定位' : '只读画面回放';
    if (viewControls.getAttribute('aria-label') !== mode) viewControls.setAttribute('aria-label', mode);
    viewControls.toggleAttribute('hidden', !viewing && !playback && !stepping);
    viewPlay.toggleAttribute('hidden', stepping);
    viewRate.toggleAttribute('hidden', stepping);
    viewStop.toggleAttribute('hidden', !viewing || !!playback);
    viewPrevious.toggleAttribute('hidden', !!playback);
    viewNext.toggleAttribute('hidden', !!playback);
    viewPosition.toggleAttribute('hidden', !viewing || !!playback);
    get('playtest-step-warning').toggleAttribute('hidden', !stepping || !recording || !!panelSteps);
    if (playback) {
      if (browsingRate === undefined) {
        browsingRate = viewRate.value;
        viewRate.setAttribute('aria-label', '回放速度');
        for (const option of Array.from(viewRate.options)) option.disabled = !isPlaytestReplayRate(Number(option.value));
      }
      const caption = playback.status === 'pausing' ? '正在暂停…' : '暂停';
      if (viewPlay.textContent !== caption) viewPlay.textContent = caption;
      viewPlay.toggleAttribute('disabled', playback.status === 'pausing');
      viewRate.toggleAttribute('disabled', !playback.rateSupported || playback.status !== 'playing');
      const rate = String(playback.rate);
      if (viewRate.value !== rate) {
        viewRate.querySelector('[data-host-rate]')?.remove();
        if (!Array.from(viewRate.options).some(option => option.value === rate)) {
          const option = new Option(rate + '×', rate);
          option.dataset.hostRate = '';
          viewRate.add(option);
        }
        viewRate.value = rate;
      }
      return;
    }
    if (browsingRate !== undefined) {
      viewRate.querySelector('[data-host-rate]')?.remove();
      for (const option of Array.from(viewRate.options)) option.disabled = false;
      viewRate.setAttribute('aria-label', '浏览速度');
      viewRate.value = browsingRate;
      browsingRate = undefined;
    }
    if (stepping) {
      const blocked = panelSteps ? panelSteps.abort.signal.aborted
        : !!pending || !!replayControlOwner || !!liveSharing || !!recording && (!captureId || !!recording.stopping);
      viewPrevious.disabled = blocked || !panelSteps && !recording && !!position && position.step <= Math.max(1, firstVisibleStep());
      viewNext.disabled = blocked || !panelSteps && !recording && !!position && position.step >= (head?.through ?? 0);
    }
    if (viewing) {
      const { first, last, state, unresolved } = viewing;
      const caption = state?.playing ? '暂停' : state?.status === 'pausing' ? '正在暂停…' : '播放';
      if (viewPlay.textContent !== caption) viewPlay.textContent = caption;
      viewPlay.toggleAttribute('disabled', busy || !!unresolved || first === last || state?.status === 'pausing' || state?.status === 'failed');
      viewPrevious.toggleAttribute('disabled', busy || !!unresolved || (state?.target.step ?? first) <= first);
      viewNext.toggleAttribute('disabled', busy || !!unresolved || (state?.target.step ?? last) >= last);
      viewStop.toggleAttribute('disabled', busy);
      viewRate.toggleAttribute('disabled', busy);
    }
  }
  function refreshReplayControls() {
    refreshLiveShareControls();
    const busy = !!pending || !!recording;
    const clip = summary?.header.clip;
    refreshPositionControls();
    continuationRetentionLabel.hidden = !summary || !!clip || !supportsPlaytestRetention(summary.header.contract)
      || requiresCommitComparison(summary.header.contract) && !isStrictRolling(summary.header);
    get<HTMLButtonElement>('playtest-compare').disabled = busy || !summary || !includesBaseline(summary, pathControl.value);
    get<HTMLButtonElement>('playtest-open-version').disabled = busy || !!clip;
    get<HTMLButtonElement>('playtest-checkout').disabled = busy || !summary || !!clip;
    get<HTMLButtonElement>('playtest-delete-branch').disabled = busy || !summary || !!clip
      || pathControl.value === 'original' || pathControl.value === summary.activeTimeline;
    retentionWindow.disabled = busy;
    get<HTMLButtonElement>('playtest-mark-current').disabled = !!pending || !recording;
    get<HTMLButtonElement>('playtest-observations-more').hidden = !observationPage?.next;
    get<HTMLButtonElement>('playtest-save-candidate').disabled = busy || !panelCandidate();
    for (const field of [candidateAssertion, candidateMode, checksInput, candidatePreserve, candidateEnd]) field.disabled = busy;
    get<HTMLButtonElement>('playtest-inbox-open').disabled = busy || !get<HTMLSelectElement>('playtest-inbox-feedback').value;
    const inboxSelection = get<HTMLSelectElement>('playtest-inbox-feedback').selectedOptions[0];
    get<HTMLButtonElement>('playtest-inbox-restore').disabled = busy || !inboxSelection?.dataset.version;
    get<HTMLButtonElement>('playtest-inbox-more').hidden = inboxBefore === null;
    const canScrubReplay = !!summary && panelCheckpointSeek(summary, pathControl.value) && !recording
      && (parked?.archiveId === summary.id || !!pending && scrubBatch?.archiveId === summary.id);
    viewScrubber.hidden = !viewing && !canScrubReplay;
    pathControl.disabled = stepControl.disabled = frameIdControl.disabled = !!pending;
    viewSlider.disabled = !!pending && !scrubBatch;
    beforeControl.disabled = afterControl.disabled = pending?.id.startsWith('playtest-replay-') ?? false;
    openReplay.disabled = busy || !summary;
    replaySection.hidden = !feedbackPage?.items.length;
    feedbackPicker.hidden = (feedbackPage?.items.length ?? 0) < 2;
    moreFeedback.hidden = !feedbackPage?.next;
    moreFeedback.disabled = busy;
    feedbackControl.disabled = busy;
    prepareReplay.disabled = busy;
    const selectedFeedback = panelFeedback();
    copyFeedbackLink.disabled = busy || !selectedFeedback?.frameId || !selectedFeedback.step;
    copyFeedbackLink.textContent = selectedFeedback?.feedbackId ? '复制反馈分享链接' : '复制本地反馈帧链接';
    const shareable = !!selectedFeedback?.feedbackId && !copyFeedbackLink.disabled && !!preparedClip;
    shareClip.disabled = !shareable;
    get<HTMLButtonElement>('playtest-feedback-verification').disabled = busy || !selectedFeedback?.feedbackId
      || !selectedFeedback.frameId || !selectedFeedback.step || !summary || !includesBaseline(summary, feedbackPage!.path);
    sharePrefixLabel.hidden = !selectedFeedback?.feedbackId || !preparedClip?.range.first || !!retainedStart(summary, feedbackPage?.path)
      || !!(clip && !clip.replayPrefix && clip.first > 1);
    sharePrefix.disabled = busy;
    const canAttach = !!preparedClip && readyForImage(preparedClip);
    attachImage.disabled = busy || !canAttach;
    imageHint.hidden = !preparedClip || canAttach;
  }
  function clearReplaySelection() {
    feedbackPage = undefined;
    feedbackControl.replaceChildren();
    clearDownload();
    refreshReplayControls();
  }

  const archive = () => {
    if (!store?.available) store = new BrowserPlaytestStore(new Worker(new URL('./playtest-archive.worker.js', location.href), { type: 'module' }));
    return store;
  };
  const label = (text: string) => { status.textContent = text; };
  const repositionHint = '定位已取消，请重新定位';
  const show = (value: unknown) => { evidence.textContent = JSON.stringify(value, null, 2); };
  const retainedStart = (source = summary, path = pathControl.value) =>
    source?.paths.find(item => item.id === path)?.retainedFrom ?? source?.retainedFrom ?? 0;
  const includesBaseline = (source: PlaytestArchiveSummary, path: string) =>
    !retainedStart(source, path) && (!source.header.clip?.first || source.header.clip.replayPrefix === true);
  const firstVisibleStep = (source = summary, path = pathControl.value) =>
    Math.max(source?.header.clip?.first ?? source?.header.derivedFrom?.first ?? 0,
      source?.paths.find(item => item.id === path)?.visibleStart ?? retainedStart(source, path));
  // Only panel navigation opts in automatically. Host requests still verify the input prefix by default.
  function panelCheckpointSeek(source: PlaytestArchiveSummary, path: string) {
    return bindings.checkpointSeekEnabled() ?? (source.header.contract.checkpointTakeover === true
      && source.schemaVersion >= PLAYTEST_SCHEMA_VERSION && !source.header.clip
      && (isStrictRolling(source.header) || !source.header.retentionSteps && firstVisibleStep(source, path) === 0));
  }
  function archiveContext() {
    if (!summary) return undefined;
    const { id: archiveId, paths, schemaVersion, header, retainedFrom } = summary;
    const committed = store?.committedUpdatedAt(archiveId);
    const updatedAt = committed && committed > (summary.updatedAt ?? '') ? committed : summary.updatedAt;
    const { buildKey, artifactId, releaseId } = header;
    const capture = recording && active && recordingOwner === session && captureId !== undefined
      ? { runId: active.runId, captureId } : undefined;
    const replay = hostPlayback?.archiveId === archiveId
      ? { replayId: hostPlayback.replayId, timeline: hostPlayback.timeline } : undefined;
    return { archiveId, paths, schemaVersion, build: { buildKey, artifactId, releaseId }, ...(header.clip && { clip: header.clip }),
      ...(header.derivedFrom && { derivedFrom: header.derivedFrom }),
      ...(updatedAt && { updatedAt }),
      ...(capture && { capture, ...(recordingTarget?.paused !== undefined && { capturePaused: recordingTarget.paused }) }),
      ...(replay && { replay }),
      ...(retainedFrom !== undefined && { retainedFrom, visibleStart: summary.visibleStart ?? retainedFrom, retentionSteps: header.retentionSteps ?? 0 }) };
  }

  function notifyReplayObserver(observer: PlaytestReplayObserver, snapshot: PlaytestReplayState | null) {
    try { observer(snapshot); } catch { /* Observers cannot interrupt replay. */ }
  }
  function publishReplayState(snapshot: PlaytestReplayState | null) {
    replayState = snapshot && Object.freeze(snapshot);
    refreshPositionControls();
    for (const entry of [...replayObservers]) {
      if (replayState !== snapshot) break;
      if (replayObservers.has(entry)) notifyReplayObserver(entry.observer, snapshot);
    }
  }
  function getReplayState(archiveId: string) {
    if (summary?.id === archiveId) return replayState;
  }
  function subscribeReplayState(archiveId: string, observer: PlaytestReplayObserver, signal?: AbortSignal) {
    const snapshot = getReplayState(archiveId);
    if (snapshot === undefined) return undefined;
    const entry = { observer, unsubscribe: () => {
      replayObservers.delete(entry);
      signal?.removeEventListener('abort', entry.unsubscribe);
    } };
    replayObservers.add(entry);
    signal?.addEventListener('abort', entry.unsubscribe, { once: true });
    notifyReplayObserver(observer, snapshot);
    return entry.unsubscribe;
  }
  function selected() {
    const item = summary?.paths.find(path => path.id === pathControl.value);
    if (!item) throw Error('请先打开或录制归档');
    return item;
  }
  function boundary(includeInitial = false) {
    const item = selected();
    const step = stepControl.valueAsNumber;
    const first = Math.max(includeInitial ? 0 : 1, firstVisibleStep());
    if (!Number.isSafeInteger(step) || step < first || step > item.through)
      throw Error('已记录范围为 ' + first + '–' + item.through);
    return step;
  }
  function selectedPosition(includeInitial = false): PlaytestFrameSelector {
    const timeline = selected().id, frameId = frameIdControl.value.trim();
    return frameId ? { timeline, frameId } : { timeline, step: boundary(includeInitial) };
  }
  async function readTarget(source: PlaytestArchiveSummary, position: PlaytestFrameSelector, signal?: AbortSignal, includeInitial = false) {
    const { timeline, step, frameId } = position;
    const selector = step === undefined ? { timeline, frameId } : { timeline, step, frameId };
    const target = await archive().frameTarget(source.id, selector, signal);
    signal?.throwIfAborted();
    if (summary?.id !== source.id) throw Error('当前归档已切换');
    if (!includeInitial && target.step === 0) throw Error('请定位到第 1 步或之后');
    return target;
  }
  function pausedReplay() {
    if (!parked || !session || !active || summary?.id !== parked.archiveId)
      throw new PlaytestArchiveError('not_ready', '请先恢复或快进到指定帧');
    return { ...parked, anchor: parked, owner: session, run: active, source: summary };
  }
  function pausedSelection() {
    const current = pausedReplay();
    if (!matchesSelection(current)) throw Error('请先恢复或快进到所选时间线和步数');
    return current;
  }
  function matchesSelection(position: ViewTarget & { archiveId: string }) {
    const frameId = frameIdControl.value.trim();
    return position.archiveId === summary?.id && position.path === pathControl.value
      && (frameId ? position.frameId === frameId : position.step === stepControl.valueAsNumber);
  }
  function confirmedPosition() {
    if (viewing) return confirmedView();
    return parked && session && active && matchesSelection(parked) ? parked : undefined;
  }
  function exportPlayhead() {
    // Reading a different frame does not destroy the parked preview. Only save the current selection.
    const current = confirmedPosition() ?? (!viewing && observationPage && matchesSelection(observationPage)
      ? observationPage : undefined);
    return current ? { timeline: current.path, step: current.step, frameId: current.frameId } : null;
  }
  function update(next?: PlaytestArchiveSummary, selectedId = pathControl.value, savedCapture?: RecordingTarget) {
    if (captureAssets?.archiveId !== next?.id) captureAssets = undefined;
    const changedArchive = summary?.id !== next?.id;
    // The first durable write can resolve a pending fork. Only that capture may
    // move its queued controls to another timeline without a new user selection.
    if (changedArchive || selectedId !== pathControl.value && (!savedCapture || panelSteps && savedCapture !== panelSteps.capture))
      invalidateSelection();
    if (changedArchive) {
      candidateStatus.textContent = '';
      candidateEnd.value = '';
      clearView();
      evidence.textContent = '';
      frameIdControl.value = '';
      continuationRetention.value = 'default';
    }
    if (verifiedCandidate?.result.source.archiveId !== next?.id) verifiedCandidate = undefined;
    observationPage = undefined;
    summary = next;
    if (changedArchive) {
      replayState = null;
      for (const entry of [...replayObservers]) {
        if (!replayObservers.has(entry)) continue;
        entry.unsubscribe();
        notifyReplayObserver(entry.observer, null);
      }
    }
    const retentionSteps = next && isStrictRolling(next.header) ? undefined : next?.header.retentionSteps;
    continuationRetention.options[0].textContent = next && isStrictRolling(next.header) ? '子线保留全部后续帧'
      : retentionSteps === undefined ? '沿用归档默认（全部）'
      : '沿用归档默认（' + retentionSteps / next!.header.contract.tickRate + ' 秒）';
    clearReplaySelection();
    const paths = next?.paths ?? [];
    const previousComparison = comparePath.value;
    pathControl.replaceChildren(...paths.map(path => new Option((path.label ?? path.id) + ' · ' + path.through + ' 步', path.id)));
    comparePath.replaceChildren(...paths.map(path => new Option(path.label ?? path.id, path.id)));
    if (paths.some(path => path.id === previousComparison)) comparePath.value = previousComparison;
    if (!next) {
      stepControl.value = '1';
      stepControl.removeAttribute('max');
      return;
    }
    if (next.paths.some(path => path.id === selectedId)) pathControl.value = selectedId;
    syncStepRange();
    refreshReplayControls();
  }
  function syncStepRange() {
    const through = selected().through;
    const first = firstVisibleStep();
    const compareFirst = firstVisibleStep(summary, comparePath.value);
    stepControl.min = String(first);
    viewSlider.min = String(viewing ? first : Math.max(1, first));
    compareStep.min = String(compareFirst);
    stepControl.max = String(through);
    if (!Number.isSafeInteger(stepControl.valueAsNumber) || stepControl.valueAsNumber > through) stepControl.value = String(through);
    if (stepControl.valueAsNumber < first) {
      stepControl.value = String(first);
      frameIdControl.value = '';
      label('原位置已超出回看范围，已定位到第 ' + first + ' 步');
    }
    if (compareStep.valueAsNumber < compareFirst) compareStep.value = String(compareFirst);
    viewSlider.max = String(through);
    viewSlider.value = stepControl.value;
  }
  async function closeRun() {
    if (recording) await finishRecording('interrupted');
    await stopPreview();
  }

  async function stopPreview() {
    session?.close();
    session = undefined;
    const previous = active;
    active = undefined;
    parked = undefined;
    clearView();
    if (pending?.id === 'playtest-view' && replayState?.parked) publishReplayState(null);
    dialog.classList.remove('playtest-show-frame');
    refreshReplayControls();
    if (previous) await previous.stop();
  }
  function listen(run: PlaytestRun) {
    const next = new PlaytestSession(run.transport, run.runId);
    active = run;
    session = next;
    next.subscribe(event => {
      if (session !== next) return;
      if (recordingOwner === next) {
        if (event.kind === 'ack' && (event.command === 'record' || event.command === 'takeover')) captureId = event.captureId;
        if (captureId !== undefined && event.kind === 'started-branch') clearCapturedPosition();
        if (captureId !== undefined && event.captureId === captureId) {
          if (event.kind === 'frame' && event.frame) {
            const first = recordingTarget?.firstCaptureStep === event.frame.step;
            recording?.frame(event.frame, event.commitBarrier, event.commitProgress);
            if (first) refreshLiveShareControls();
          }
          if (event.kind === 'capture-ended') void recording?.end(event.reason ?? 'capture-ended', undefined, event.budget);
          if (event.kind === 'frame' || event.kind === 'capture-state-changed'
            || event.kind === 'ack' && (event.command === 'pause-capture' || event.command === 'resume-capture'))
            refreshCaptureObservers();
        }
      }
      if (event.kind === 'run-exited') {
        if (replayState?.parked?.runId === run.runId) publishReplayState(null);
        if (parked) label('预览已停止。请重新快进后再续跑或接管。');
        parked = undefined;
        clearView();
        dialog.classList.remove('playtest-show-frame');
        session = undefined;
        active = undefined;
        // An external stop or a new project run owns the viewport now.
        if (trial) {
          clearTrial();
          label('只试玩已结束 · 试玩进度未保存');
        }
        refreshReplayControls();
        if (recording) void recording.end('runtime-exited');
      }
    });
    return next;
  }
  function clearCapturedPosition() {
    parked = undefined;
    if (replayState?.parked) publishReplayState(null);
  }
  function beginRecording(path: string, cut: number, owner: PlaytestSession, archiveId: string, contractVersion: PlaytestHeader['contract']['version'],
    parent?: { path: string; frameId?: string; restoredFrom?: number; head?: PlaytestContinuationExpectation;
      fork?: Awaited<ReturnType<BrowserPlaytestStore['prepareFork']>>;
      onFirstWrite?: (receipt: FirstContinuationWrite) => void }, window = 0) {
    let storage = archive();
    let destination = parent?.head ? undefined : path;
    const recordingRun = active!.identity;
    const generation = BrowserPlaytestStore.nextCaptureGeneration();
    let lease: PlaytestCaptureWriteLease | undefined;
    async function captureWriter(receiptOnly: boolean) {
      if (!lease) {
        if (receiptOnly) throw new PlaytestWriteUnconfirmedError('录制写权未确认');
        if (recording !== current || owner !== recordingOwner || captureId === undefined)
          throw new PlaytestArchiveError('not_ready', '录制写入代次未确认');
        lease = await storage.claimCapture(archiveId, { generation, runId: recordingRun.runId, captureId, requestedPath: path, cut,
          ...(parent ? { parent: parent.path } : { destination: path }) });
      }
      return lease;
    }
    function markCommitted<T extends { through: number; rolling?: { schemaVersion: PlaytestArchiveVersion; path: PlaytestPath } }>(receipt: T) {
      target.committedThrough = receipt.through;
      if (receipt.rolling) target.visibleStart = receipt.rolling.path.visibleStart ?? receipt.rolling.path.retainedFrom;
      if (recordingTarget === target && summary?.id === archiveId && receipt.rolling) {
        const { schemaVersion, path } = receipt.rolling;
        const paths = summary.paths.map(item => item.id === path.id ? path : item);
        summary = { ...summary, schemaVersion, paths,
          ...(path.id === 'original' && { retainedFrom: path.retainedFrom, visibleStart: path.visibleStart }) };
        if (dialog.open && paths.length) syncStepRange();
      }
      if (recordingTarget === target && !target.hasCommitted && Number.isSafeInteger(receipt.through) && receipt.through > cut) {
        target.hasCommitted = true;
        liveShareStatus.textContent = captureAssets?.archiveId === archiveId ? '' : '当前录制的分享资产不可用';
        refreshLiveShareControls();
      }
      if (recordingTarget === target) {
        if (!window && receipt.through >= MAX_PLAYTEST_STEPS - 600 && summary && !isStrictRolling(summary.header))
          label('完整录制还可保存 ' + Math.max(0, MAX_PLAYTEST_STEPS - receipt.through) + ' 步，达到上限时将保留已提交的前缀。');
        refreshCaptureHistory();
        refreshCaptureObservers();
      }
      return receipt;
    }
    let firstWrite: FirstContinuationWrite | undefined;
    const current = new PlaytestRecording({
      chunked: true, contractVersion,
      async publish(frame, barrier, progress) {
        if (recording !== current || recordingOwner !== owner || !lease || lease.captureId !== captureId)
          throw Error('录制已切换，未发布该帧');
        if (barrier) await owner.confirmCapture(lease.captureId, frame.step);
        else if (progress) void owner.send('confirm-capture', { captureId: lease.captureId, step: frame.step, progress: true }).catch(() => {});
        if (firstWrite && frame.step === firstWrite.through) parent?.onFirstWrite?.(firstWrite);
      },
      async append(id, frames, receiptOnly) {
        const capture = await captureWriter(receiptOnly);
        const receipt = await storage.append(destination ?? id, frames, archiveId, window, capture, receiptOnly);
        if (!Number.isSafeInteger(receipt?.through) || receipt.through < frames.at(-1)!.step)
          throw new PlaytestWriteUnconfirmedError('归档提交回执无效');
        if (receipt.through !== frames.at(-1)!.step) return receipt;
        if (receiptOnly) lease = await storage.claimCapture(archiveId, capture, receipt.through);
        return markCommitted(receipt);
      },
      async finish(id, state, through, receiptOnly) {
        return storage.finish(destination ?? id, state, archiveId, window, await captureWriter(receiptOnly), through, receiptOnly);
      },
      async reopen() {
        const stillOwned = () => recording === current && recordingOwner === owner && summary?.id === archiveId;
        if (!stillOwned()) throw new PlaytestWriteUnconfirmedError('归档或录制已切换，提交结果待确认');
        try {
          const replacement = archive();
          await replacement.reopen(archiveId);
          if (!stillOwned()) throw Error('录制已切换');
          storage = replacement;
        } catch (error) { throw new PlaytestWriteUnconfirmedError('归档重开失败，提交结果待确认', { cause: error }); }
      },
      ...(parent ? {
        async appendInitial(id, step, frame, receiptOnly) {
          const capture = await captureWriter(receiptOnly);
          const origin = { run: recordingRun, captureId: capture.captureId, restoredFrom: parent.restoredFrom };
          const receipt = parent.head
            ? await storage.continueAndAppendFirst(archiveId, parent.head, id, frame, origin, window, capture, receiptOnly)
            : { path, ...await storage.forkAndAppendFirst(archiveId, id, parent.path, step, frame, origin, parent.frameId,
              window, capture, parent.fork!, receiptOnly) };
          if ((receipt?.path !== id && (!parent.head || receipt?.path !== parent.path))
            || !Number.isSafeInteger(receipt.through) || receipt.through < step + 1
            || !Number.isSafeInteger(receipt.retainedFrom) || receipt.retainedFrom > receipt.through)
            throw new PlaytestWriteUnconfirmedError('接管首帧回执无效');
          if (receipt.through !== step + 1) return receipt;
          const resolved = { ...capture, destination: receipt.path };
          lease = receiptOnly ? await storage.claimCapture(archiveId, resolved, receipt.through) : resolved;
          destination = receipt.path;
          target.visibleStart = receipt.visibleStart ?? receipt.retainedFrom;
          if (parent.head) {
            if (destination === parent.path) {
              verifiedCandidate = undefined;
            }
            label(destination === parent.path ? '正在续写当前时间线' : '正在录制分支 · 原路线已保留');
          }
          void storage.summary().then(updated => {
            if (recording === current && summary?.id === archiveId && updated.id === archiveId) update(updated, receipt.path, target);
          }).catch(() => {});
          markCommitted(receipt);
          if (receipt.through === cut + 1) firstWrite = { ...receipt, runId: recordingRun.runId };
          return receipt;
        },
      } : {}),
    }, path, cut, () => {
      if (!target.runtimeStopped) void owner.send('end-recording', { captureId, cancelCommit: true }).catch(() => {});
    });
    const finished = current.result.then(async (result): Promise<FinishedRecording> => {
      for (const observer of captureObservers) if (observer.current === current) observer.finish();
      if (lease && storage.available) await storage.releaseCapture(archiveId, generation, lease.epoch).catch(() => {});
      if (recording !== current) return { result };
      recording = undefined;
      recordingOwner = undefined;
      recordingTarget = undefined;
      captureId = undefined;
      refreshLiveShareControls();
      // A refused handoff never owned the parked run or wrote a frame.
      if (result.reason === 'takeover-rejected') return { result };
      if (result.reason !== 'complete' || result.acceptedThrough > cut) clearCapturedPosition();
      if (parent && result.acceptedThrough > cut && !target.hasCommitted && session === owner) {
        // The user has already played past the cut. Never offer the uncommitted state as an execution anchor.
        await stopPreview().catch(() => {});
      }
      if (parent?.head && result.acceptedThrough > cut && destination === undefined) {
        verifiedCandidate = undefined;
      }
      let evidence: object = parent?.head && destination
        ? { ...result, timeline: destination, keptBranch: destination !== parent.path } : result;
      let updatedArchive: PlaytestArchiveSummary | undefined;
      if (storage.available) {
        try {
          const updated = await storage.summary();
          if (updated.id === archiveId && summary?.id === archiveId) {
            update(updated, updated.paths.some(item => item.id === destination) ? destination : parent?.path, target);
            updatedArchive = updated;
          }
        }
        catch (error) { evidence = { ...evidence, archiveSummaryError: String(error) }; }
      }
      const recordedSteps = result.committedThrough - cut;
      const destinationStatus = parent?.head && destination
        ? (destination === parent.path ? ' · 已续写当前时间线' : ' · 已保留原路线并建立分支') : '';
      const captureStatus = '录制结束 · 已写入 ' + recordedSteps + ' 步' + destinationStatus + ' · ' + result.reason;
      label(parent && result.reason === 'write-conflict' ? '接管写入冲突，原时间线已改变。请重新定位'
        : result.reason === 'write-unconfirmed' ? '录制写入结果待确认，请重新打开归档核对'
        : result.reason === 'takeover-cancelled' ? '接管已取消，预览已停止'
        : result.reason === 'takeover-unconfirmed' ? '接管未确认，预览已停止' : captureStatus);
      show(evidence);
      return { result, archive: updatedArchive };
    });
    const target: RecordingTarget = { path: () => destination, firstCaptureStep: cut + 1, hasCommitted: false, committedThrough: cut,
      parent: parent && { path: parent.path, frameId: parent.frameId }, cancelBeforeStep: parent?.head ? cut + 1 : undefined, finished };
    recording = current;
    recordingOwner = owner;
    recordingTarget = target;
    liveSharePrefix.hidden = true;
    liveShareStatus.textContent = '等待写入首帧…';
    captureId = undefined;
    refreshReplayControls();
    return current;
  }
  async function finishRecording(reason = 'complete', stopped?: Pick<PlaytestSessionEvent, 'step'>) {
    const current = recording, target = recordingTarget, owner = recordingOwner;
    if (!current || !target) return;
    let terminal = reason;
    if (owner && !current.stopping) {
      try {
        const reply = stopped ?? await (captureId === undefined ? owner.send('end-recording')
          : owner.endCapture(captureId, current));
        target.runtimeStopped = true;
        if (terminal === 'complete' && reply.step !== current.receivedThrough) terminal = 'sequence-gap';
      }
      catch {
        // The driver may already have stopped. Do not dispatch a second stop
        // while draining accepted frames.
        target.runtimeStopped = true;
        if (terminal === 'complete') terminal = 'runtime-unconfirmed';
      }
    }
    await current.end(terminal);
    if (terminal === 'runtime-unconfirmed' && owner === session) await stopPreview().catch(() => {});
    return target.finished;
  }
  async function runArchive(header: PlaytestHeader, signal: AbortSignal, showFrame = false, checkTarget?: () => Promise<unknown>,
    captureInitial = false, forTrial = false) {
    const source = summary!;
    const storage = archive();
    await storage.requireExecution(source.id, signal);
    await checkTarget?.();
    const checkOwner = () => {
      signal.throwIfAborted();
      if (summary?.id !== source.id || storage !== archive()) throw Error('当前归档已切换');
    };
    checkOwner();
    const loadAsset = async (path: string) => (await storage.asset(path, signal)).bytes;
    const descriptorBytes = await loadAsset('engine-release.json');
    const siteManifestBytes = await loadAsset('manifest.json');
    if (forTrial) {
      requireTrialBuild(header);
      if (await playtestDigest(siteManifestBytes) !== header.candidateId) throw Error('试玩发布版本不匹配');
    }
    return listen(await bindings.startArchive(header, { descriptorBytes, siteManifestBytes },
      sha => loadAsset('packs/' + sha + '.pck'), signal, async () => {
        // startArchive has checked the exact package bytes before invoking this hook.
        if (forTrial) requireTrialBuild(header);
        checkOwner();
        await checkTarget?.();
        checkOwner();
        await closeRun();
        checkOwner();
        if (showFrame) dialog.classList.add('playtest-show-frame');
      }, false, undefined, captureInitial));
  }
  function waitParked(owner: PlaytestSession, signal: AbortSignal,
    progress?: (event: PlaytestSessionEvent) => void): Promise<PlaytestSessionEvent> {
    const unavailable = (reason: string): PlaytestSessionEvent => ({
      channel: PLAYTEST_CHANNEL, kind: 'unavailable', reason,
    });
    if (signal.aborted) return Promise.resolve(unavailable('cancelled'));
    return new Promise(resolve => {
      let timeout: ReturnType<typeof setTimeout>;
      let through = 0;
      const finish = (result: PlaytestSessionEvent) => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
        unbind();
        resolve({ ...result, verifiedThrough: result.verifiedThrough ?? through });
      };
      const restart = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => finish(unavailable('timeout')), 90_000);
      };
      const cancel = () => finish(unavailable('cancelled'));
      const unbind = owner.subscribe(event => {
        if (event.kind === 'source-needed' || event.kind === 'replay-progress') {
          through = event.verifiedThrough ?? through;
          restart();
          progress?.(event);
        }
        if (event.kind === 'ack' && event.command === 'source-ready') progress?.(event);
        if (event.kind === 'parked' || event.kind === 'replay-ended' || event.kind === 'run-exited') finish(event);
      });
      signal.addEventListener('abort', cancel, { once: true });
      restart();
    });
  }

  function terminalError(event: PlaytestSessionEvent) {
    return Error(event.reason ?? '重跑已停止');
  }

  async function playbackTerminal(owner: PlaytestSession, signal: AbortSignal,
    start: () => Promise<unknown>, control?: ReplayControl) {
    if (control?.initial && control.signal?.aborted)
      return { channel: PLAYTEST_CHANNEL, kind: 'pause-rebuild', step: 0, reason: 'paused' } as const;
    const attempt = new AbortController();
    let buffering = false;
    const terminal = waitParked(owner, AbortSignal.any([signal, attempt.signal]), control && (event => {
      buffering = event.kind === 'source-needed';
      control.report({ status: buffering ? 'buffering' : 'playing', verifiedThrough: event.verifiedThrough });
    }));
    let fallback: PlaytestSessionEvent | undefined;
    const requestPause = () => {
      if (!control?.signal || attempt.signal.aborted || signal.aborted) return;
      void owner.send('pause-replay').catch(async () => {
        if (attempt.signal.aborted || signal.aborted) return;
        const status = await owner.send('describe').catch(() => undefined);
        if (attempt.signal.aborted || signal.aborted) return;
        // Older drivers may report a step that is still settling. Rebuild only the confirmed prefix.
        const step = status?.step === undefined || !Number.isSafeInteger(status.step) ? control.from
          : status.mode === 'buffering' || status.mode === 'parked' ? status.step : status.step - 1;
        fallback = { channel: PLAYTEST_CHANNEL, kind: 'pause-rebuild', step };
        attempt.abort();
      });
    };
    try {
      await control?.rate?.bind(owner);
      signal.throwIfAborted();
      await start();
      control?.report({ status: buffering ? 'buffering' : 'playing' });
      control?.signal?.addEventListener('abort', requestPause, { once: true });
      if (control?.signal?.aborted) requestPause();
      const result = await terminal;
      return fallback ?? result;
    } finally {
      control?.rate?.release(owner);
      attempt.abort();
      control?.signal?.removeEventListener('abort', requestPause);
    }
  }

  function replayVerification(source: PlaytestArchiveSummary, item: { id: string; through: number }, run: PlaytestRun | undefined,
    first: number, anchor: FrameAnchor, phase: ReplayPhase, terminal: PlaytestSessionEvent,
    frame: PlaytestFrame | undefined, checkpointAttempt?: ReplayCheckpoint) {
    const { step: target, frameId } = anchor;
    const checkpoint = checkpointAttempt?.restoredFrom;
    const outcome: 'verified' | 'suffix-verified' | 'mismatch' | 'insufficient-evidence' = frame
      ? checkpoint === undefined ? 'verified' : 'suffix-verified'
      : terminal.reason === 'diverged' ? 'mismatch' : 'insufficient-evidence';
    const verifiedThrough = frame?.step ?? Math.max(terminal.verifiedThrough ?? 0, checkpoint ?? 0, first - 1);
    const through = Math.min(item.through, terminal.step ?? verifiedThrough);
    const retainedFrom = retainedStart(source, item.id);
    const suffixOnly = !source.header.clip && checkpoint !== undefined && checkpoint > retainedFrom ? checkpoint : undefined;
    const digestFrom = suffixOnly ?? retainedFrom;
    const canTakeOver = !source.header.clip && (checkpoint === undefined || source.header.contract.checkpointTakeover === true);
    const recoveryEvidence = createPlaytestRecoveryEvidence({ host: 'browser', target, terminal, targetFrame: frame,
      takeover: canTakeOver ? 'unconfirmed' : 'ineligible',
      checkpoint: checkpointAttempt?.step, checkpointReadback: checkpoint,
      baselineReadback: !!frame && target === 0, replayFrom: first - 1 });
    return {
      // Direct installation never verifies the input that produced the checkpoint.
      storeVerification: { scope: source.header.contract.version === 2 && requiresCommitComparison(source.header.contract)
        && run && run === active && session?.comparingCommits ? 'commits' as const : 'frame-end' as const,
        replayed: first <= verifiedThrough && checkpoint !== target ? { first, last: verifiedThrough } : null },
      run: run?.identity ?? null, phase, outcome, input: { first, target, observedThrough: through }, verifiedThrough,
      ...(checkpoint === undefined ? {} : { restoredFrom: checkpoint }),
      ...(frameId === undefined ? {} : { frameId }),
      build: { buildKey: source.header.buildKey, artifactId: source.header.artifactId, releaseId: source.header.releaseId },
      source: { path: item.id, digestThrough: through, sha256: null as string | null,
        ...(digestFrom > 0 && { digestFrom }) },
      ...(terminal.reason ? { reason: terminal.reason } : {}),
      ...(terminal.differences ? { differences: terminal.differences } : {}),
      ...(checkpointAttempt?.failure && { checkpointFailure: checkpointAttempt.failure }),
      ...(checkpointAttempt?.historyCoverage && { historyCoverage: checkpointAttempt.historyCoverage }),
      ...(checkpointAttempt?.inPlace && { inPlace: true }),
      recoveryEvidence,
    };
  }

  // A new summary may describe the very same route. Recheck the original
  // target and end once; don't follow a newly appended suffix or revive a
  // selection that the user changed and then changed back.
  async function recheckSummary(source: PlaytestArchiveSummary, path: string, target: FrameAnchor, end: FrameAnchor | undefined,
    storage: BrowserPlaytestStore, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const next = summary, owner = session, run = active, anchor = parked;
    const current = () => (pending?.selection ?? selection) === selection && store === storage && summary === next
      && owner === session && run === active && parked === anchor;
    const changed = () => new PlaytestArchiveError('not_ready', '归档或回放位置已改变');
    if (!current()) throw changed();
    if (next === source) return source;
    if (!next || next.id !== source.id || next.header.buildKey !== source.header.buildKey
      || pathControl.value !== path || !owner || !run || !target.frameId || !end?.frameId
      || target.step === end.step && target.frameId !== end.frameId
      || !next.paths.some(item => item.id === path && item.through >= end.step)) throw changed();
    await storage.frameTarget(source.id, { timeline: path, step: target.step, frameId: target.frameId }, signal);
    if (target.step !== end.step)
      await storage.frameTarget(source.id, { timeline: path, step: end.step, frameId: end.frameId }, signal);
    signal?.throwIfAborted();
    if (!current() || pathControl.value !== path) throw changed();
    return next;
  }

  async function finishReplay(source: PlaytestArchiveSummary, item: { id: string; through: number }, run: PlaytestRun | undefined,
    first: number, anchor: FrameAnchor, phase: ReplayPhase, terminal: PlaytestSessionEvent,
    signal?: AbortSignal, checkpointAttempt?: ReplayCheckpoint, firstDraw?: Promise<RenderedProbe | undefined>,
    publication?: ReplayPublication): Promise<ReplayResult> {
    const { step: target, frameId } = anchor;
    const frame = playtestParkedFrame(terminal, target);
    const checkpoint = checkpointAttempt?.restoredFrom;
    const end = checkpointAttempt?.end;
    const storage = archive();
    const owner = session;
    if (run && frame) {
      try {
        if (frameId !== undefined) await storage.frameTarget(source.id, { timeline: item.id, step: target, frameId }, signal);
        if (end?.frameId !== undefined && end.step !== target)
          await storage.frameTarget(source.id, { timeline: item.id, ...end }, signal);
        signal?.throwIfAborted();
        source = await recheckSummary(source, item.id, anchor, end, storage, signal);
        if (active !== run || session !== owner || summary !== source) throw new PlaytestArchiveError('not_ready', '预览已切换');
      } catch (error) {
        if (active === run) await stopPreview();
        throw error;
      }
    }
    const evidence = replayVerification(source, item, run, first, anchor, phase, terminal, frame, checkpointAttempt);
    if (publication?.canPublish?.() === false || signal?.aborted) {
      if (run && active === run) await stopPreview();
      signal?.throwIfAborted();
      return { position: null, verification: evidence };
    }
    let position: ReplayPark | null = null;
    let published: ParkedFrame | undefined;
    if (frame && run) {
      const canContinue = active === run && session === owner && !!owner;
      showParked(source, item, frame, !!terminal.sourceEnd, canContinue, evidence.storeVerification, checkpoint, terminal, frameId, end);
      if (canContinue) {
        owner.retainReplaySource();
        published = parked;
        position = { step: target, frameId, runId: run.runId, ...(terminal.positionId && { positionId: terminal.positionId }) };
      }
    } else if (run && active === run) await stopPreview();

    const stillCurrent = () => summary === source && (frame
      ? !!published && active === run && parked === published
      : !signal?.aborted && publication?.canPublish?.() !== false);
    const publish = publication?.onPosition ??
      (phase === 'seek' || phase === 'stop' || phase === 'takeover' ? reportPosition : undefined);
    if (publish && stillCurrent()) {
      publish({ archiveId: source.id, timeline: item.id, target: { step: target, frameId },
        parked: replayParked(position, evidence), verification: evidence });
    }
    const draw = published && firstDraw ? await firstDraw : undefined;
    if (draw && published && stillCurrent()) published.firstDraw = draw;
    const through = evidence.source.digestThrough;
    const digestFrom = evidence.source.digestFrom ?? 0;
    let evidenceSaveError: string | undefined;
    try {
      if (through >= Math.max(firstVisibleStep(source, item.id), digestFrom)) {
        evidence.source.sha256 = await storage.timelineDigest(item.id, through, { expectedArchiveId: source.id,
          ...(digestFrom > retainedStart(source, item.id) && { from: digestFrom }) });
        if (!publication?.memoryOnly && stillCurrent()) {
          await storage.note(item.id, through, 'replay-result', evidence,
            { expectedArchiveId: source.id, frameId: frame ? frameId : undefined });
          if (frame && run) await saveProbe(storage, run, source, item.id, frame, frameId, checkpoint !== undefined, stillCurrent, draw);
        }
      }
      if (!frame && stillCurrent()) show(evidence);
    } catch (error) {
      evidenceSaveError = String(error);
      if (stillCurrent()) {
        show({ ...(frame ?? evidence), frameId, evidenceSaveError });
        if (frame) label(status.textContent + ' · 证据未保存');
      }
    }
    if (!frame && stillCurrent()) label('重跑停止 · ' + terminalError(terminal).message);
    return { position, verification: { ...evidence, ...(evidenceSaveError && { evidenceSaveError }) } };
  }

  async function settleReplay(source: PlaytestArchiveSummary, item: { id: string; through: number }, run: PlaytestRun | undefined,
    first: number, anchor: FrameAnchor, phase: ReplayPhase, terminal: PlaytestSessionEvent,
    signal: AbortSignal, checkpoint?: ReplayCheckpoint, control?: ReplayControl,
    firstDraw?: Promise<RenderedProbe | undefined>, publication?: ReplayPublication): Promise<ReplayResult> {
    if (control?.signal && (terminal.kind === 'pause-rebuild' || terminal.kind === 'parked' && terminal.reason === 'paused')) {
      const step = Math.max(control.from, Math.min(anchor.step, terminal.step ?? control.from));
      if (!step && control.initial) {
        // A read-only initial draw has no executable frame to return. Restore
        // that draw if a new worker already replaced it, including legacy pause.
        const initial = control.initial;
        source = await recheckSummary(source, item.id, initial, anchor, archive(), signal);
        if (confirmedView()?.frameId !== initial.frameId || !confirmedView())
          await startView(source, { timeline: item.id, ...initial }, signal);
        if (terminal.kind === 'pause-rebuild' && !terminal.reason) label('此驱动不支持直接暂停，已返回初始画面');
        return { initialPause: true, position: null, verification:
          replayVerification(source, item, active, 1, initial, 'pause', terminal, undefined) };
      }
      try { anchor = await readTarget(source, { timeline: item.id, step }, signal); }
      catch (error) { if (active === run) await stopPreview(); throw error; }
      phase = 'pause';
      if (terminal.kind === 'pause-rebuild' || terminal.step !== step)
        return seekArchive(source, item, anchor, signal, phase, { ...control, signal: undefined, rate: undefined });
    }
    return finishReplay(source, item, run, first, anchor, phase, terminal, signal, checkpoint, firstDraw, publication);
  }

  async function saveProbe(storage: BrowserPlaytestStore, run: PlaytestRun, source: PlaytestArchiveSummary, path: string, frame: PlaytestFrame,
    frameId: string | undefined, restored: boolean, stillCurrent: () => boolean, firstDraw?: RenderedProbe) {
    if (!source.header.contract.probes?.length || !stillCurrent()) return;
    const observed = firstDraw ? { ok: true as const, result: firstDraw }
      : await run.probe({ props: source.header.contract.probes, screenshot: false });
    if (!stillCurrent()) return;
    const nativeSample = observed.ok && observed.result.run.runId === run.runId
      && observed.result.run.workerId === run.identity.workerId && observed.result.releaseId === source.header.releaseId
      && observed.result.run.runConfigurationHash === run.identity.runConfigurationHash
      && (firstDraw || restored || observed.result.frame.iteration >= frame.clock.iteration)
      ? { status: 'observed', iteration: observed.result.frame.iteration, properties: observed.result.properties, receipt: { run: observed.result.run, releaseId: observed.result.releaseId, requestId: observed.result.requestId } }
      : { status: 'unavailable', reason: observed.ok ? 'probe-frame-mismatch' : observed.error.code };
    await storage.note(path, frame.step, 'native-probe', {
      runId: run.runId, source: 'game-probe', boundary: 'paused-after-step', clock: frame.clock, sample: nativeSample,
    }, { expectedArchiveId: source.id, frameId });
  }

  function showParked(source: PlaytestArchiveSummary, item: { id: string; through: number }, frame: PlaytestFrame, sourceEnd: boolean,
    canContinue: boolean, storeVerification: ReplayVerification['storeVerification'], checkpoint: number | undefined,
    { renderSerial, geometryEpoch, positionId = 0 }: Pick<PlaytestSessionEvent, 'renderSerial' | 'geometryEpoch' | 'positionId'>,
    frameId?: string, end?: FrameAnchor) {
    if (canContinue) {
      if (pathControl.value !== item.id || Number(stepControl.value) !== frame.step) clearReplaySelection();
      parked = { archiveId: source.id, path: item.id, positionId, step: frame.step, frameId, clock: frame.clock, checkpoint, renderSerial, geometryEpoch, end };
      pathControl.value = item.id;
      // A second drag can start before the previous seek finishes.
      if (!viewSlider.matches(':active')) {
        stepControl.value = String(frame.step);
        syncStepRange();
      }
      if (frameIdControl.value.trim() !== frameId) frameIdControl.value = '';
    }
    label(checkpoint !== undefined ? (frame.step === checkpoint ? '已恢复第 ' + frame.step + ' 步' : '已核验第 ' + (checkpoint + 1) + '–' + frame.step + ' 步')
      : !canContinue ? '已核验到第 ' + frame.step + ' 步 · 预览已停止'
      : sourceEnd ? '原记录已核验到末尾' : '已核验并停在第 ' + frame.step + ' 步');
    if (!session?.comparingCommits) label(status.textContent + ' · 仅核对帧末');
    show({ ...frame, frameId, storeVerification, ...(checkpoint === undefined ? {} : { restoredFrom: checkpoint, renderSerial }) });
    refreshReplayControls();
  }

  async function performOperation<T>(id: string, operation: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal) {
    const request = { id, abort: new AbortController(), dismiss: false, selection };
    pending = request;
    operations.forEach(button => { button.disabled = true; });
    refreshReplayControls();
    try {
      const operationSignal = signal ? AbortSignal.any([signal, request.abort.signal]) : request.abort.signal;
      return await operation(operationSignal);
    } finally {
      if (pending === request) pending = undefined;
      operations.forEach(button => { button.disabled = false; });
      refreshReplayControls();
      if (request.dismiss) dialog.close();
    }
  }
  const runOperation = async <T>(id: string, operation: (signal: AbortSignal) => Promise<T>) => {
    if (pending || replayControlOwner) return;
    return performOperation(id, async signal => {
      try { return await operation(signal); }
      catch (error) {
        const positioning = id === 'playtest-seek' || id === 'playtest-restore';
        label(positioning && signal.aborted && !parked ? repositionHint : operationError(error));
      }
    });
  };
  const bind = (id: string, operation: (signal: AbortSignal) => Promise<unknown>) => {
    get<HTMLButtonElement>(id).onclick = () => runOperation(id, operation);
  };
  toggle.onclick = () => {
    if (dialog.open) return;
    if (trial) return void leaveTrial();
    if (loadingTrialBuilds === 'failed') loadingTrialBuilds = undefined;
    if (summary?.retainedFrom !== undefined) syncStepRange();
    refreshReplayControls();
    dialog.showModal();
  };
  function dismiss() {
    if (hostPlayback) { dialog.close(); return; }
    invalidateSelection();
    viewing?.timeline.pause();
    if (pending && (['playtest-trial', 'playtest-record', 'playtest-view', 'playtest-finish-view', 'playtest-abandon-takeover', 'playtest-restore', 'playtest-seek', 'playtest-takeover', 'playtest-continue-here', 'playtest-host-continue'].includes(pending.id)
      || pending.id.startsWith('playtest-replay-'))) {
      // Keep the panel open until the pending operation has settled.
      pending.dismiss = true;
      pending.abort.abort(Error('操作已取消'));
    } else dialog.close();
  }
  get('playtest-close').onclick = dismiss;
  dialog.addEventListener('cancel', event => {
    if (event.target !== dialog) return;
    event.preventDefault();
    dismiss();
  });
  get('playtest-cancel').onclick = () => {
    invalidateSelection();
    refreshPositionControls();
    pending?.abort.abort(Error('操作已取消'));
    if (!pending && recording && recordingTarget?.cancelBeforeStep === recording.receivedThrough + 1) {
      void recording.end('takeover-cancelled');
      void stopPreview().catch(error => label(String(error)));
    }
  };
  async function openTemplate(name: string, instructions = '再用方向键移动、空格键跳跃。') {
    await closeRun();
    const response = await fetch('./playtest/' + name + '.json');
    if (!response.ok) throw Error('无法读取试玩模板');
    await bindings.newProject(await response.json());
    label('模板已打开。先开始录制，' + instructions);
  }
  bind('playtest-template', () => openTemplate('template'));
  bind('playtest-jsx-template', () => openTemplate('jsx-template', '用左右方向键或 A/D 移动，按空格键加分。'));
  bind('playtest-store-template', () => openTemplate('store-template'));
  bind('playtest-joint-template', () => openTemplate('joint-template', '按空格键连接关节，稍等片刻后用右方向键释放刚体。'));
  bind('playtest-jolt-template', () => openTemplate('jolt-template', '按空格键准备关节，再用右方向键释放刚体。'));
  bind('playtest-scroll-template', () => openTemplate('scroll-template', '再滚动原生视口。按空格键切换 Store 切片。'));
  bind('playtest-rigid-body-template', () => openTemplate('rigid-body-template', '按空格键准备，右方向键推动刚体，下方向键切换右刚体的绑定。'));
  bind('playtest-pointer-template', () => openTemplate('pointer-template', '点击或拖动标记，在左右区域松开可保存不同的进度。'));
  bind('playtest-platform-template', () => openTemplate('platform-template', '按空格键开始，落上平台后再按空格跳离。'));
  retentionWindow.onchange = refreshReplayControls;
  get<HTMLButtonElement>('playtest-create-branch').onclick = async () => {
    const archiveId = summary?.id;
    if (!archiveId) return;
    const name = get<HTMLInputElement>('playtest-branch-name');
    if (!name.value.trim()) { name.focus(); return; }
    try {
      const draw = selectedDraw();
      const checkout = get<HTMLInputElement>('playtest-branch-switch').checked;
      const selection = draw ? { timeline: draw.path, step: draw.step, frameId: draw.frameId } : selectedPosition(true);
      if (checkout && !selection.frameId) {
        const selectedFrame = await readTarget(summary!, selection, undefined, true);
        selection.frameId = selectedFrame.frameId;
      }
      const result = await createBranch({ archiveId, name: name.value.trim(), checkout, ...selection });
      if (result) {
        name.value = '';
        label('已在第 ' + result.head.step + (checkout ? ' 步创建并切换到分支 ' : ' 步创建分支 ') +
          (result.branches.find(path => path.id === result.head.timeline)?.label ?? result.head.timeline));
        show(result);
      }
    } catch (error) { label(operationError(error)); }
  };
  get<HTMLButtonElement>('playtest-checkout').onclick = () => {
    const archiveId = summary?.id;
    if (archiveId) void checkoutBranch(archiveId, pathControl.value).then(result => {
      if (result) { label('已切换归档的活动时间线'); show(result); }
    }).catch(error => label(operationError(error)));
  };
  get<HTMLButtonElement>('playtest-delete-branch').onclick = async () => {
    const archiveId = summary?.id;
    if (!archiveId) return;
    try {
      const plan = await planBranchDeletion(archiveId, pathControl.value);
      if (!plan) return;
      show(plan);
      if (!window.confirm('删除时间线「' + plan.timeline + '」？将删除 ' + plan.frames + ' 个独占帧和 ' + plan.observations + ' 条独占观测。')) return;
      await deleteBranch(archiveId, plan);
    } catch (error) { label(operationError(error)); }
  };
  bind('playtest-record', async signal => {
    const seconds = Number(retentionWindow.value);
    label('构建并准备录制…');
    await closeRun();
    let staged: BrowserPlaytestStore | undefined;
    let published: { storage: BrowserPlaytestStore; id: string } | undefined;
    let capture: PlaytestRecording | undefined;
    const previousId = summary?.id;
    try {
      const run = await bindings.startCapture(signal);
      const next = listen(run);
      label('正在确认玩法 Store 和第 0 步…');
      const declaration = await readPlaytestBaseline(next, signal, true, undefined, { mode: 'write' });
      signal.throwIfAborted();
      const header = captureHeader(run, declaration);
      if (seconds) {
        header.retentionSteps = seconds * declaration.contract.tickRate;
        if (!supportsPlaytestRetention(declaration.contract)
          || requiresCommitComparison(declaration.contract) && (!declaration.rollingCapture || !isStrictRolling(header)))
          throw Error('滚动录制需要可恢复的检查点，严格项目还需固定的 Store 历史保留期。可改为从开局录制。');
      }
      const storage = archive();
      await storage.create(header, run.project);
      staged = storage;
      label('正在保存匹配的构建和运行资产…');
      const assets = await storeBuild(storage, run, signal, true, get<HTMLInputElement>('playtest-shared-engine').checked);
      signal.throwIfAborted();
      const document = await storage.completeBuild(signal);
      staged = undefined;
      published = { storage, id: document.id };
      if (session !== next) throw Error('录制启动时预览已停止');
      captureAssets = assets && { archiveId: document.id, assets };
      capture = beginRecording('original', 0, next, document.id, header.contract.version, undefined, header.retentionSteps);
      const receipt = await next.send('record', { ...(declaration.compareCommits && { compareCommits: true }),
        commitBarrier: true, commitProgress: true, rolling: !!seconds && declaration.rollingCapture });
      signal.throwIfAborted();
      if (!receipt.captureId || session !== next) throw Error('录制启动未确认');
      update(document, 'original');
    } catch (error) {
      if (staged) await staged.discardBuild().catch(() => {});
      if (capture && recording === capture) {
        recording = undefined;
        recordingOwner = undefined;
        recordingTarget = undefined;
        captureId = undefined;
      }
      if (published) {
        await stopPreview();
        const result = await capture?.end('recording-unconfirmed');
        if (!result?.acceptedThrough) await published.storage.remove(published.id).catch(() => {});
        if (previousId && published.storage.available) await published.storage.reopen(previousId).catch(() => {});
      }
      await closeRun();
      throw signal.aborted ? signal.reason : error;
    }
    label(seconds ? '正在录制。保留最近 ' + seconds + ' 秒。' : '正在录制。关闭面板后试玩，结束时重新打开面板。');
    dialog.close();
  });
  bind('playtest-finish', async () => { await finishRecording(); });
  finishView.addEventListener('mousedown', event => {
    // The first takeover press can still be waiting for the next native tick.
    if (event.button === 0 && document.activeElement === preview.querySelector('iframe')) event.preventDefault();
  });
  bind('playtest-finish-view', async signal => {
    if (!recordingTarget || !active || !summary || !captureId || liveSharing)
      throw new PlaytestArchiveError('not_ready', '当前没有可结束的录制');
    const selection = historySelection?.capture === recordingTarget && captureHistory.open ? historySelection : undefined;
    if (captureHistory.open && historyRequested && !selection) throw Error('请等待选中帧读取完成');
    const input = { archiveId: summary.id, runId: active.runId, captureId };
    const { source, item, result, emptyBranch } = await closeCaptureForReplay(input, signal);
    const last = result.committedThrough;
    if (!last && !emptyBranch) {
      if (active?.runId === input.runId) await stopPreview();
      label('录制已结束，尚未录到可回看的帧');
      return;
    }
    // A first write may have created a new path since the user inspected its inherited prefix.
    const first = firstVisibleStep(source, item.id);
    const selectedStep = selection && selection.step <= last
      && (selection.timeline === item.id || selection.frameId && item.parent === selection.timeline && selection.step <= item.cut);
    if (!emptyBranch && selectedStep && selection.step < first) {
      await reviewClosedCapture(source, { timeline: item.id, step: first }, signal, '所选帧已过期，已移至第 ' + first + ' 步');
      return;
    }
    if (!emptyBranch && selection && !selectedStep) {
      label('已保存至第 ' + last + ' 步 · 所选帧已不可用，请重新选帧');
      return;
    }
    const position = emptyBranch ? { timeline: emptyBranch.path, step: last, frameId: emptyBranch.frameId }
      : selectedStep
        ? { timeline: item.id, step: selection.step, frameId: selection.frameId }
        : { timeline: item.id, step: last };
    await reviewClosedCapture(source, position, signal, emptyBranch ? '没有新录制，已保留原时间线' : '已保存至第 ' + last + ' 步');
  });
  bind('playtest-abandon-takeover', async signal => {
    const target = recordingTarget, current = recording, run = active, source = summary;
    signal.throwIfAborted();
    if (!target?.parent || !current || !run || !source || current.stopping || liveSharing ||
      current.receivedThrough >= target.firstCaptureStep)
      throw new PlaytestArchiveError('not_ready', '首帧已接收或接管已结束，请结束录制');
    // Do not await between the last admission check and sealing the empty queue.
    await current.end('takeover-cancelled');
    const finished = await target.finished;
    if (active === run) await stopPreview();
    if (summary?.id !== source.id || finished.result.reason !== 'takeover-cancelled') return;
    await reviewClosedCapture(finished.archive ?? summary,
      { timeline: target.parent.path, step: target.firstCaptureStep - 1, frameId: target.parent.frameId },
      signal, '已取消接管，原时间线未变');
  });
  async function reviewClosedCapture(source: PlaytestArchiveSummary, position: PlaytestFrameSelector, signal: AbortSignal, saved: string) {
    // Saving has completed. A cancelled or failed presentation must not undo or obscure its result.
    if (summary?.id !== source.id) return;
    if (replayState?.parked) publishReplayState(null);
    pathControl.value = position.timeline;
    frameIdControl.value = position.frameId ?? '';
    stepControl.value = String(position.step);
    syncStepRange();
    try {
      signal.throwIfAborted();
      if (source.header.contract.checkpointVersion !== 1) {
        await readTarget(source, position, signal, true);
        label(saved + ' · 此驱动不支持只读浏览，可查看归档或重放输入');
        return;
      }
      await startView(source, position, signal);
      label(saved + ' · ' + status.textContent);
    } catch (error) {
      if (summary?.id === source.id)
        label(saved + (signal.aborted ? ' · 回看已取消' : ' · 回看失败，可重新定位 · ' + operationError(error)));
    }
  }
  function downloadArchive(file: File, name: string) {
    const url = URL.createObjectURL(file);
    const button = document.createElement('a');
    button.href = url;
    button.download = name + PLAYTEST_EXTENSION;
    button.click();
    setTimeout(() => URL.revokeObjectURL(url), 120_000);
  }
  liveShareBar.addEventListener('mousedown', event => {
    // Clicking a share control while playing should leave gameplay focus in the canvas.
    if (event.button === 0 && event.target instanceof HTMLButtonElement
      && document.activeElement === preview.querySelector('iframe')) event.preventDefault();
  });
  for (const window of liveWindows) window.onclick = () => {
    for (const option of liveWindows) option.setAttribute('aria-pressed', String(option === window));
    liveSharePrefix.hidden = true;
    liveShareStatus.textContent = '';
  };
  async function shareRecentPlay(replayPrefix = false) {
    const source = summary;
    const window = liveWindows.find(option => option.getAttribute('aria-pressed') === 'true');
    if (!source || !window || liveShare.disabled) return;
    const target = recordingTarget;
    const recentSeconds = Number(window.value);
    liveSharePrefix.hidden = true;
    liveShareStatus.textContent = '正在生成片段…';
    try {
      const result = await exportLiveCaptureShare({ archiveId: source.id, recentSeconds, replayPrefix });
      if (!result) throw Error('当前试玩归档已切换');
      const { first, last } = result.range;
      downloadArchive(result.file, 'playtest-' + first + '-' + last);
      if (target === recordingTarget) liveShareStatus.textContent = '已下载第 ' + first + '–' + last + ' 步';
    } catch (error) {
      if (target !== recordingTarget) return;
      if (!replayPrefix && error instanceof PlaytestArchiveError && error.code === 'checkpoint_unavailable') {
        liveShareStatus.textContent = '此选区缺少检查点，回放需要选区前的输入。';
        liveSharePrefix.hidden = false;
      } else liveShareStatus.textContent = operationError(error);
    }
  }
  liveShare.onclick = () => { void shareRecentPlay(); };
  liveSharePrefix.onclick = () => { void shareRecentPlay(true); };
  bind('playtest-export', async signal => {
    await finishRecording();
    const source = summary;
    const playhead = exportPlayhead();
    const file = source && !source.header.clip && playhead
      ? (await archive().exportSnapshot(source.id, playhead, signal)).file
      : await archive().export(signal, (done, total) => label('导出中 ' + Math.floor(done * 100 / total) + '%'));
    downloadArchive(file, 'playtest');
    label(source && firstVisibleStep(source) > retainedStart(source) ? '已导出试玩归档，含恢复所需的隐藏前缀' : '已导出试玩归档');
  });
  async function selectOpenedArchive(source: PlaytestArchiveSummary, signal: AbortSignal, target?: PlaytestFrameTarget) {
    const timeline = target?.timeline ?? source.activeTimeline ?? 'original';
    const step = target?.step ?? source.paths.find(path => path.id === timeline)?.through;
    frameIdControl.value = '';
    if (step !== undefined) stepControl.value = String(step);
    update(source, timeline);
    // Step zero is the initial state. There are no recorded inputs to verify.
    if (step === 0) {
      const initial = target ?? await readTarget(source, { timeline, step }, signal, true);
      frameIdControl.value = initial.frameId ?? '';
      const payload = { timeline, step, frameId: initial.frameId, initialState: initial.frame.store };
      observationPage = { archiveId: source.id, path: timeline, step, frameId: initial.frameId, payload, items: [], next: null };
      show(payload);
    }
  }
  async function presentArchive(imported: PlaytestArchiveOpenResult, signal: AbortSignal) {
    if (imported.target?.step) return showFrameLink({ ...imported, target: imported.target }, signal,
      { restorePlayhead: !imported.feedback && isStrictRolling(imported.summary.header) });
    await selectOpenedArchive(imported.summary, signal, imported.target);
    await closeRun();
    label('归档已打开');
  }
  bind('playtest-open', async signal => {
    const file = get<HTMLInputElement>('playtest-file').files?.[0];
    if (!file) throw Error('请先选择试玩文件');
    const progress = (done: number, total: number) => label('导入中 ' + Math.floor(done * 100 / total) + '%');
    if (feedbackLinkImport?.hash === location.hash) {
      if (recording) throw Error('请先完成当前试玩操作');
      const result = await archive().importFeedbackLink(file, feedbackLinkImport.target, signal, progress);
      feedbackLinkImport = undefined;
      return showFrameLink(result, signal);
    }
    if (recording) await closeRun();
    return presentArchive(await archive().openWithFeedback(file, signal, progress), signal);
  });
  const local = get<HTMLSelectElement>('playtest-local');
  async function refreshLocalArchives() {
    const values = await archive().list();
    const selectedId = local.value;
    local.replaceChildren(...values.map(name => new Option(name.slice(1), name)));
    if (values.includes(selectedId)) local.value = selectedId;
    return values.length;
  }
  bind('playtest-recover-list', async () => {
    label(await refreshLocalArchives() ? '请选择本地归档' : '没有本地试玩归档');
  });
  bind('playtest-recover', async signal => {
    await closeRun();
    const reopened = await archive().reopen(local.value);
    const state = await archive().branches(reopened.id, signal);
    if (state.needsRepair || !state.activeTimeline) {
      update(reopened);
      label('活动时间线已失效，请选择要回看的时间线');
      return;
    }
    await selectOpenedArchive(reopened, signal);
    label('已打开最后一次提交的数据');
  });
  bind('playtest-remove', async () => {
    const name = local.value;
    if (!name) throw Error('请先选择本地归档');
    if (!window.confirm('删除所选本地归档副本？')) return;
    const isCurrent = summary?.id === name;
    if (isCurrent) await closeRun();
    await archive().remove(name);
    if (isCurrent) {
      update();
    }
    await refreshLocalArchives();
    label('已删除本地归档副本');
  });
  bind('playtest-project', async () => {
    const source = await archive().project();
    if (!source) throw Error('此归档未保存项目源码');
    await closeRun();
    await bindings.newProject(JSON.parse(source));
    label('已打开归档中的项目副本');
  });
  bind('playtest-open-version', async signal => {
    const source = summary;
    if (!source) throw Error('请先打开归档');
    if (source.header.clip) throw Error('试玩原版本需要打开片段的源归档');
    const owner = await runArchive(source.header, signal);
    try { await checkArchiveRun(source, owner, signal); }
    catch (error) { if (session === owner) await stopPreview(); throw error; }
    label('正在试玩归档中的固定构建');
    dialog.close();
  });
  async function checkedProject(original: PlaytestArchiveSummary, source: CandidateSource | undefined, signal: AbortSignal) {
    if (original.header.clip || source && (original.header.buildKey !== source.buildKey
      || original.header.artifactId !== source.artifactId || original.header.releaseId !== source.releaseId))
      throw new PlaytestArchiveError('not_ready', '回退需要与原构建、产物和发行版本匹配的完整工程归档');
    const storage = archive();
    await storage.requireExecution(original.id, signal);
    const json = await storage.project();
    if (!json) throw new PlaytestArchiveError('not_ready', '归档缺少可编辑的工程快照');
    const document = JSON.parse(json);
    parseProject(document);
    const projectSha256 = await playtestDigest(new TextEncoder().encode(json));
    if (source?.rollback?.status === 'ready' && source.rollback.projectSha256 !== projectSha256)
      throw new PlaytestArchiveError('not_ready', '原工程快照已改变，无法使用这份归档回退');
    signal.throwIfAborted();
    return {document, projectSha256};
  }

  async function inspectCurrentProject(original: PlaytestArchiveSummary, source: CandidateSource, signal: AbortSignal): Promise<CandidateRollback> {
    try {
      const {projectSha256} = await checkedProject(original, source, signal);
      return {status: 'ready', archiveId: original.id, projectSha256};
    } catch (error) {
      signal.throwIfAborted();
      return {status: 'unavailable', reason: operationError(error)};
    }
  }

  async function checkRollback(input: AdoptionInput, source: CandidateSource, signal: AbortSignal): Promise<CandidateRollback> {
    const storage = archive();
    if (!input.inbox && !input.rollbackArchiveId) return inspectCurrentProject(await storage.summary(), source, signal);
    let opened: PlaytestArchiveSummary | undefined;
    let version: string | undefined;
    let keep = false;
    try {
      if (input.inbox) {
        if (!source.feedbackId) throw new PlaytestArchiveError('not_ready', '当前验证缺少反馈来源');
        const checkpoint = await readOnlinePlaytestProject({...input.inbox, feedbackId: source.feedbackId}, signal);
        if (checkpoint.buildKey !== source.buildKey || checkpoint.artifactId !== source.artifactId)
          throw new PlaytestArchiveError('not_ready', '反馈来源与回退工程不匹配');
        version = checkpoint.version;
        opened = (await storage.openFullArchive(checkpoint.file, signal, undefined, source)).summary;
      } else opened = await storage.reopen(input.rollbackArchiveId!);
      const {projectSha256} = await checkedProject(opened, source, signal);
      keep = true;
      return {status: 'ready', archiveId: opened.id, projectSha256, ...(version && {version})};
    } finally {
      if (opened && opened.id !== source.archiveId) {
        await storage.reopen(source.archiveId);
        if (input.inbox && !keep) await storage.remove(opened.id);
      }
    }
  }

  async function saveCandidate(input: AdoptionInput, signal: AbortSignal) {
    const candidate = verifiedCandidate;
    const source = candidate?.result.source;
    if (!candidate || !source?.sha256 || source.archiveId !== input.archiveId || source.archiveId !== summary?.id
      || candidate.build.compiled.artifactId !== input.artifactId || candidate.build.runId !== input.runId
      || input.planSha256 !== undefined && input.planSha256 !== candidate.result.plan.planSha256)
      throw new PlaytestArchiveError('not_ready', '请先验证指定的候选');
    const storage = archive();
    const plan = candidate.result.plan;
    const assertSource = async () => {
      try {
        const current = await storage.summary();
        if (current.id !== source.archiveId || !source.frameId ||
          current.paths.find(path => path.id === source.path)?.through !== source.digestThrough)
          throw Error('原时间线已改变');
        const target = await readTarget(current, { timeline: source.path, step: source.digestThrough, frameId: source.frameId }, signal);
        const digest = current.revision && current.revision === candidate.sourceRevision
          ? plan.sourceTimelineSha256 : await storage.timelineDigest(source.path, source.digestThrough, { expectedArchiveId: source.archiveId });
        const activePlan = await readCandidatePlan(current, source.path, target, digest, {
          assertion: plan.assertion, preserveThrough: plan.preserveThrough, mode: plan.mode, checks: plan.checks, targetStep: plan.targetStep,
          feedbackId: plan.feedback?.feedbackId, feedbackStep: plan.feedback?.step,
        }, signal);
        if (candidate !== verifiedCandidate || activePlan.planSha256 !== plan.planSha256) throw Error('原时间线、反馈或验证计划已改变');
        candidate.sourceRevision = current.revision;
        signal.throwIfAborted();
        candidate.build.assertCurrent?.();
      } catch (error) {
        verifiedCandidate = undefined;
        candidateStatus.textContent = '采纳资格已失效，请重新验证。';
        throw new PlaytestArchiveError('not_ready', operationError(error) + '，请重新验证候选');
      }
    };
    await assertSource();
    await closeRun();
    const rollback = await checkRollback(input, source, signal);
    if (rollback.status === 'unavailable' && input.requireRollback) throw new PlaytestArchiveError('not_ready', rollback.reason);
    signal.throwIfAborted();
    let evidence: string;
    try { evidence = candidateEvidenceJSON({...candidate.result, rollback}); }
    catch {
      invalidateCandidate();
      candidateStatus.textContent = '采纳证据超过 64 KiB，请缩短检查内容后重新验证。';
      throw new PlaytestArchiveError('not_ready', candidateStatus.textContent);
    }
    await storage.create(captureHeader(candidate.build, candidate.baseline), candidate.build.project);
    try {
      await storeBuild(storage, candidate.build, signal);
      await assertSource();
      const saved = await storage.completeBuild(signal, JSON.parse(evidence));
      // The editor can change while the Worker validates the staged archive.
      try {
        if (candidate !== verifiedCandidate) throw Error('验证计划已改变');
        candidate.build.assertCurrent?.();
      } catch (error) {
        verifiedCandidate = undefined;
        await storage.reopen(source.archiveId);
        await storage.remove(saved.id);
        candidateStatus.textContent = '采纳时工程已变化，请重新验证。';
        throw new PlaytestArchiveError('not_ready', operationError(error));
      }
      update(saved, 'original');
      candidateStatus.textContent = rollback.status === 'ready' ? '已采纳 · 已检查原工程副本' : '候选已另存 · 回退需要完整原项目';
      label('已保存候选归档与采纳证据');
      return { schema: 'godotai.playtest.candidate-adoption/1' as const, archiveId: saved.id,
        planSha256: plan.planSha256, evidenceSaved: true, adopted: true, canRollback: rollback.status === 'ready', rollback,
        artifactId: saved.header.artifactId, buildKey: saved.header.buildKey, runId: input.runId, source };
    } catch (error) {
      await storage.discardBuild().catch(() => {});
      throw error;
    }
  }
  bind('playtest-save-candidate', async signal => {
    const candidate = panelCandidate();
    if (!candidate) throw Error('请先验证候选');
    const receipt = await saveCandidate({ archiveId: candidate.result.source.archiveId,
      planSha256: candidate.result.plan.planSha256,
      rollbackArchiveId: get<HTMLInputElement>('playtest-rollback-source').value.trim() || undefined,
      artifactId: String(candidate.build.compiled.artifactId), runId: candidate.build.runId }, signal);
    show(receipt);
  });
  async function reopenCandidateSource(archiveId: string, rollbackArchiveId: string | undefined,
    restoreProject: boolean, signal: AbortSignal) {
    const candidate = summary;
    if (candidate?.id !== archiveId) throw Error('请先打开已保存的候选归档');
    const storage = archive();
    const source = await readCandidateAdoption(cursor => storage.observationsAt(candidate.id, 'original', 0, cursor, signal), candidate.header);
    const originalId = rollbackArchiveId ?? (restoreProject && source?.rollback?.status === 'ready'
      ? source.rollback.archiveId : source?.archiveId);
    if (!source?.archiveId || !originalId || originalId === candidate.id) throw Error('此归档没有候选验证来源');
    if (originalId !== source.archiveId && (!source.artifactId || !source.releaseId))
      throw Error('原验证证据缺少构建身份');
    if (!(await storage.list()).includes(originalId)) throw Error('本地没有保存本次验证的原归档');
    await closeRun();
    signal.throwIfAborted();
    const original = await storage.reopen(originalId);
    try {
      if (original.header.buildKey !== source.buildKey || source.artifactId && original.header.artifactId !== source.artifactId
        || source.releaseId && original.header.releaseId !== source.releaseId)
        throw Error('原归档的构建身份不匹配');
      if (restoreProject) {
        const {document} = await checkedProject(original, source, signal);
        await bindings.newProject(document);
      } else signal.throwIfAborted();
    } catch (error) {
      await storage.reopen(candidate.id);
      throw error;
    }
    update(original, original.paths.some(path => path.id === source.path) ? source.path : 'original');
    label(restoreProject ? '已恢复原构建的可编辑项目副本' : '已打开本次验证的原归档');
    return { schema: 'godotai.playtest.candidate-rollback/1' as const, archiveId: original.id, fromArchiveId: candidate.id,
      projectRestored: restoreProject,
      artifactId: original.header.artifactId, buildKey: original.header.buildKey };
  }
  bind('playtest-open-source', async signal => {
    if (!summary) throw Error('请先打开已保存的候选归档');
    await reopenCandidateSource(summary.id, undefined, false, signal);
  });
  bind('playtest-rollback-candidate', async signal => {
    if (!summary) throw Error('请先打开已保存的候选归档');
    const originalId = get<HTMLInputElement>('playtest-rollback-source').value.trim() || undefined;
    show(await reopenCandidateSource(summary.id, originalId, true, signal));
  });
  bind('playtest-store-history', async signal => {
    const source = replayReady(), draw = selectedDraw();
    const at = await readTarget(source, draw ? { timeline: draw.path, step: draw.step, frameId: draw.frameId } : selectedPosition(true), signal, true);
    if (!at.step) {
      show({ step: 0, initialState: at.frame.store });
      label('初始 Store，尚无录制提交');
      return;
    }
    const { timeline, step, frameId } = at;
    const { history, coverage } = await archive().checkpointStoreHistoryReceipt(source.id, { timeline, step, frameId }, signal);
    signal.throwIfAborted();
    const frames = history ? JSON.parse(history).frames : [];
    const limits = { gap: '缺少提交', retention: '过保留期', entry_limit: '条数上限', byte_limit: '字节上限' };
    const suffix = coverage.reasons.map(key => limits[key]).join('、');
    // Avoid rendering an entire multi-megabyte history in the panel.
    show({ timeline, step, frameId, coverage, recent: frames.slice(-10) });
    label('Store 历史 · ' + ({ complete: '完整', partial: '部分', unavailable: '不可用' })[coverage.status]
      + ' · 第 ' + coverage.fromStep + '–' + coverage.toStep + ' 步，共 ' + coverage.entries + ' 条，显示最近 10 条'
      + (suffix ? ' · ' + suffix : ''));
  });
  bind('playtest-derive-clip', async signal => {
    const source = replayReady(), item = selected(), draw = selectedDraw();
    if (!source.header.clip) throw Error('请先打开回放片段');
    const anchor = await readTarget(source, draw ? { timeline: draw.path, step: draw.step, frameId: draw.frameId }
      : selectedPosition(true), signal, true);
    const verify = anchor.step ? anchor : await readTarget(source, { timeline: item.id, step: 1 }, signal);
    label('正在用片段的原构建验证执行能力…');
    await withIsolatedSource(source, item, verify, signal, run => run.identity);
    await closeRun();
    signal.throwIfAborted();
    const derived = await archive().deriveClip(source.id, signal);
    update(derived, 'original');
    stepControl.value = String(anchor.step);
    syncStepRange();
    show({ archiveId: derived.id, derivedFrom: derived.header.derivedFrom });
    label('已创建可续玩副本，原片段保持只读');
    if (derived.header.contract.checkpointVersion === 1)
      await startView(derived, { timeline: 'original', step: anchor.step }, signal);
  });
  bind('playtest-read', async signal => {
    await viewing?.timeline.pause();
    const source = summary!, position = selectedPosition(true);
    const { frame, frameId, timeline, step, ownerPath, observations, nextObservationId } =
      await archive().frameEvidence(source.id, position.timeline, position.step, signal, position.frameId);
    signal.throwIfAborted();
    stepControl.value = String(step);
    viewSlider.value = stepControl.value;
    if (viewing) await queueView(viewing, { path: timeline, step, frameId }, signal);
    const { buildKey, artifactId, releaseId } = source.header;
    const field = stateField.value.trim();
    const value = field ? readPlaytestStoreField(frame.store, field) : undefined;
    const payload = { ...frame, frameId, archiveId: source.id, build: { buildKey, artifactId, releaseId }, timeline, ownerPath,
      ...(field && { projection: { field, found: value !== undefined, value } }) };
    observationPage = { archiveId: source.id, path: timeline, step, frameId, payload, items: observations, next: nextObservationId };
    show({ ...payload, observations, nextObservationId });
    label('正在查看第 ' + step + ' 步的记录');
  });
  bind('playtest-observations-more', async signal => {
    const page = observationPage;
    if (!page?.next) return;
    const { items, next } = await archive().observationsAt(page.archiveId, page.path, page.step, page.next, signal, page.frameId);
    if (observationPage !== page) return;
    page.items.push(...items);
    page.next = next;
    show({ ...page.payload, observations: page.items, nextObservationId: next });
  });
  bind('playtest-diff', async signal => {
    const to = selectedPosition(true);
    const from = { timeline: comparePath.value, step: compareStep.valueAsNumber };
    observationPage = undefined;
    show(await archive().frameDiff(summary!.id, from, to, stateField.value.trim(), signal));
    label('已比较两处玩法状态');
  });
  bind('playtest-note', async signal => {
    const field = get<HTMLInputElement>('playtest-feedback');
    if (!field.value.trim()) throw Error('请先填写反馈');
    const drawn = confirmedView();
    if (viewing && !drawn) throw Error('请等待所选帧绘制完成后再保存反馈');
    const source = summary!, position = selectedPosition(true), page = observationPage;
    const frameId = drawn?.frameId ?? position.frameId ?? (page?.archiveId === source.id && page.path === position.timeline && page.step === position.step
      ? page.frameId : undefined);
    const target = await readTarget(source, frameId ? { ...position, frameId } : position, signal, true);
    if (drawn && (confirmedView() !== drawn || target.timeline !== drawn.path || target.step !== drawn.step
      || target.frameId !== drawn.frameId)) throw Error('已绘制的反馈帧已改变，请重新定位');
    await archive().addFeedback(source.id, target, field.value.trim(), signal);
    stepControl.value = String(target.step);
    field.value = '';
    clearReplaySelection();
    label('已保存该帧反馈');
  });
  bind('playtest-mark-current', async () => {
    const field = get<HTMLInputElement>('playtest-feedback');
    if (!field.value.trim()) throw Error('请先填写反馈');
    const source = summary, target = recordingTarget;
    if (!recording || !source || !target) throw Error('当前没有录制');
    await finishRecording();
    const path = target.path();
    if (!path) throw Error('尚未提交录制帧，没有可绑定的录制步');
    const current = await archive().summary();
    if (current.id !== source.id) throw Error('当前归档已切换');
    const item = current.paths.find(timeline => timeline.id === path);
    if (!item) throw Error('分支尚未提交，没有可绑定的录制步');
    await archive().addFeedback(source.id, { timeline: path, step: item.through }, field.value.trim());
    field.value = '';
    update(current, path);
    stepControl.value = String(item.through);
    syncStepRange();
    label('已保存反馈到最后提交的第 ' + item.through + ' 步');
  });
  replayPreview.addEventListener('toggle', () => {
    if (replayPreview.open && downloadUrl) replayPreviewFrame.src = downloadUrl;
    else replayPreviewFrame.removeAttribute('src');
  });
  pathControl.addEventListener('change', () => {
    frameIdControl.value = '';
    if (summary) syncStepRange();
    changeStep();
  });
  comparePath.addEventListener('change', syncStepRange);
  stepControl.addEventListener('input', () => {
    frameIdControl.value = '';
    viewSlider.value = stepControl.value;
    changeStep();
  });
  viewSlider.addEventListener('input', () => {
    frameIdControl.value = '';
    stepControl.value = viewSlider.value;
    changeStep('slider');
  });
  viewSlider.addEventListener('pointerdown', () => {
    invalidateSelection('slider');
    if (viewing) {
      viewing.dragging = true;
      viewing.timeline.pause();
    }
    refreshPositionControls();
  });
  const finishDrag = () => {
    if (viewing?.dragging) {
      viewing.dragging = false;
      refreshReplayControls();
    }
  };
  window.addEventListener('pointerup', finishDrag);
  window.addEventListener('pointercancel', finishDrag);
  window.addEventListener('blur', finishDrag);
  // Replacing the preview changes the slider's bounds. Wait for the drag to finish.
  viewSlider.addEventListener('change', () => {
    if (!viewing && summary && panelCheckpointSeek(summary, pathControl.value)) void seekPanel(true);
  });
  function changeStep(origin?: 'slider') {
    invalidateSelection(origin);
    const hadSelection = observationPage || feedbackPage || preparedClip || downloadUrl;
    observationPage = undefined;
    if (hadSelection || !viewing || pending || pathControl.value !== viewing.path) clearReplaySelection();
    if (!pending && viewing) {
      if (!frameIdControl.value.trim() && stepControl.validity.valid && Number.isSafeInteger(stepControl.valueAsNumber))
        void queueView(viewing, { path: selected().id, step: boundary(true) }).catch(() => {});
      else invalidateViewSelection();
    }
  }
  function invalidateViewSelection() {
    if (!viewing) return;
    viewing.unresolved = true;
    viewing.timeline.pause();
    refreshReplayControls();
  }
  frameIdControl.addEventListener('input', () => {
    invalidateSelection();
    observationPage = undefined;
    invalidateViewSelection();
    clearReplaySelection();
    if (!frameIdControl.value.trim()) changeStep();
  });
  function changeReplayRange() {
    if (feedbackPage) delete feedbackPage.useClipRange;
    clearDownload();
    refreshReplayControls();
  }
  feedbackControl.addEventListener('change', changeReplayRange);
  beforeControl.addEventListener('input', changeReplayRange);
  afterControl.addEventListener('input', changeReplayRange);
  sharePrefix.addEventListener('change', clearShareLink);

  function replayReady() {
    if (recording) throw Error('请先结束录制或继续播放');
    if (!summary) throw Error('请先打开或录制归档');
    return summary;
  }

  async function prepareReplayFile(clip: PlaytestExcerpt, signal: AbortSignal, image?: PlaytestReplayImage) {
    const html = await createPlaytestReplayHtml(clip, image);
    signal.throwIfAborted();
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = URL.createObjectURL(html);
    preparedClip = clip;
    const { first, last, anchor } = clip.range;
    replaySummary.textContent = '第 ' + first + '–' + last + ' 步 · 反馈第 ' + anchor + ' 步 · ' + clip.feedback.text;
    downloadLink.href = downloadUrl;
    downloadLink.textContent = image ? '下载带图回放 HTML' : '下载回放 HTML';
    downloadLink.hidden = false;
    replayPreview.hidden = false;
    if (replayPreview.open) replayPreviewFrame.src = downloadUrl;
    label(image ? parked?.checkpoint === undefined ? '已附带当前核验步的画面' : '已附带当前恢复步的画面' : '回放页面已准备好');
  }

  async function prepareReplayExcerpt(signal: AbortSignal) {
    const source = replayReady();
    const page = feedbackPage;
    const item = page?.items[feedbackControl.selectedIndex];
    if (!page || !item || page.archiveId !== source.id || page.path !== pathControl.value || page.step !== Number(stepControl.value))
      throw Error('请先选择要导出的反馈');
    const range = page.useClipRange ? { useClipRange: true as const } : {
      before: Math.round(beforeControl.valueAsNumber * source.header.contract.tickRate),
      after: Math.round(afterControl.valueAsNumber * source.header.contract.tickRate),
    };
    const clip = await archive().excerpt(source.id, { path: page.path, feedback: item, ...range }, signal);
    signal.throwIfAborted();
    await prepareReplayFile(clip, signal);
  }

  function showReplayFeedback(source: PlaytestArchiveSummary, { timeline, step, frameId }: { timeline: string } & FrameAnchor,
    items: PlaytestFeedback[], next: number | null, preferredId?: string) {
    feedbackPage = { archiveId: source.id, path: timeline, step, frameId, items, next };
    feedbackControl.replaceChildren(...items.map(item => new Option(item.ownerPath + ' · ' + item.text.slice(0, 120))));
    if (preferredId) feedbackControl.selectedIndex = Math.max(0, items.findIndex(item => item.feedbackId === preferredId));
    // Replacing the options does not fire an input event.
    if (verifiedCandidate && !selectedCandidate()) invalidateCandidate();
    return feedbackPage;
  }

  bind('playtest-replay-open', async signal => {
    const source = replayReady();
    const { timeline: path, step, frameId } = await readTarget(source, selectedPosition(true), signal, true);
    const previousId = feedbackPage?.items[feedbackControl.selectedIndex]?.feedbackId;
    const keepRange = feedbackPage?.useClipRange;
    clearReplaySelection();
    stepControl.value = String(step);
    const result = await archive().feedbackAt(source.id, path, step, null, signal, frameId);
    signal.throwIfAborted();
    if (!result.items.length) { label('此步没有已保存的反馈'); return; }
    const page = showReplayFeedback(source, { timeline: path, step, frameId }, result.items, result.next, previousId);
    if (keepRange && previousId === page.items[feedbackControl.selectedIndex]?.feedbackId) page.useClipRange = true;
    await prepareReplayExcerpt(signal);
  });
  bind('playtest-replay-feedback-more', async signal => {
    const source = replayReady(), page = feedbackPage;
    if (!page?.next || page.archiveId !== source.id) return;
    const { items, next } = await archive().feedbackAt(source.id, page.path, page.step, page.next, signal, page.frameId);
    signal.throwIfAborted();
    page.items.push(...items);
    page.next = next;
    for (const item of items) feedbackControl.add(new Option(item.ownerPath + ' · ' + item.text.slice(0, 120)));
  });
  bind('playtest-replay-prepare', prepareReplayExcerpt);
  function feedbackUrl(source: PlaytestArchiveSummary, path: string, frameId: string, feedbackId?: string) {
    const url = new URL(location.href);
    const timeline = feedbackId ? source.header.clip?.timeline ?? path : path;
    url.hash = new URLSearchParams({ 'playtest-archive': source.id, timeline, frameId,
      ...(feedbackId === undefined ? {} : {
        recordingRunId: source.header.recordingRun.runId, feedbackId,
      }) }).toString();
    return url.href;
  }
  bind('playtest-feedback-link', async signal => {
    const source = replayReady(), page = feedbackPage;
    const item = page?.items[feedbackControl.selectedIndex];
    if (!page || page.archiveId !== source.id || !item?.frameId || item.step === 0) throw Error('请先选择已录制帧的反馈');
    await readTarget(source, { timeline: page.path, step: item.step, frameId: item.frameId }, signal);
    await navigator.clipboard.writeText(feedbackUrl(source, page.path, item.frameId, item.feedbackId));
    label(item.feedbackId ? '已复制反馈分享链接' : '已复制本地反馈帧链接');
  });
  bind('playtest-feedback-verification', async signal => {
    const source = replayReady(), page = feedbackPage, item = page?.items[feedbackControl.selectedIndex];
    if (!page || page.archiveId !== source.id || !item?.frameId || !item.feedbackId || !item.step || !includesBaseline(source, page.path))
      throw Error('核验片段需要完整输入前缀和已录制的反馈帧');
    const { step, frameId, feedbackId } = item;
    const share = await archive().exportFeedbackShare(source.id, { timeline: page.path, step, frameId, feedbackId,
      feedbackScope: 'single', before: Math.min(599, 10 * source.header.contract.tickRate), after: 0, replayPrefix: true, endAtFeedback: true }, signal);
    signal.throwIfAborted();
    downloadArchive(share.file, 'playtest-verify-' + step);
    label('已下载核验片段，包含从起点到反馈第 ' + step + ' 步的输入');
  });
  bind('playtest-replay-share-clip', async signal => {
    const source = replayReady(), page = feedbackPage, clip = preparedClip;
    const item = page?.items[feedbackControl.selectedIndex];
    if (!page || page.archiveId !== source.id || !item?.frameId || !item.feedbackId || !clip
      || clip.timeline.path !== page.path || clip.feedback.feedbackId !== item.feedbackId)
      throw Error('请先更新选段');
    clearShareLink();
    const { first, last } = clip.range;
    const { step, frameId, feedbackId } = item;
    const replayPrefix = !sharePrefixLabel.hidden && sharePrefix.checked;
    const feedbackScope = get<HTMLSelectElement>('playtest-feedback-scope').value === 'window' ? 'window' as const : 'single' as const;
    const selection = { timeline: page.path, step, frameId, feedbackId, first, last, replayPrefix, feedbackScope };
    const preview = await archive().previewFeedbackDelivery(source.id, selection, signal);
    signal.throwIfAborted();
    if (preview.notes.find(note => note.feedbackId === feedbackId)?.text !== clip.feedback.text)
      throw Error('反馈内容已改变，请先更新选段');
    if (feedbackScope === 'window') {
      const modal = document.createElement('dialog'), heading = document.createElement('h3');
      heading.textContent = page.path + ' · 第 ' + first + '–' + last + ' 步 · 共 ' + preview.notes.length + ' 条反馈';
      const list = document.createElement('ol');
      list.style.cssText = 'max-height:50vh;overflow:auto;overflow-wrap:anywhere';
      for (const note of preview.notes) {
        const row = document.createElement('li');
        row.textContent = '第 ' + note.step + ' 步 · ' + note.text;
        list.append(row);
      }
      const cancel = document.createElement('button'), confirm = document.createElement('button');
      cancel.type = confirm.type = 'button';
      cancel.textContent = '取消';
      confirm.textContent = '下载包含以上全部反馈的片段';
      cancel.onclick = () => modal.close();
      confirm.onclick = () => modal.close('confirm');
      modal.append(heading, list, cancel, confirm);
      document.body.append(modal);
      const abort = () => modal.close();
      try {
        signal.addEventListener('abort', abort, { once: true });
        modal.showModal();
        await new Promise<void>(resolve => modal.onclose = () => resolve());
        signal.throwIfAborted();
        if (modal.returnValue !== 'confirm') { label('已取消下载'); return; }
      } finally {
        signal.removeEventListener('abort', abort);
        modal.remove();
      }
    }
    label('正在生成回放片段…');
    const file = await archive().exportFeedbackClip(source.id, { ...selection, expectedFeedbackDigest: preview.digest },
      signal, (done, total) => label('正在导出回放片段 ' + Math.floor(done * 100 / total) + '%')).catch(error => {
      if (!(error instanceof PlaytestArchiveError) || error.code !== 'checkpoint_unavailable') throw error;
      throw Error(sharePrefixLabel.hidden ? '选区起点缺少可用检查点，请调整选区或使用原始归档'
        : '选区起点缺少可用检查点，可勾选「包含选区前的帧」后重试');
    });
    signal.throwIfAborted();
    const url = feedbackUrl(source, page.path, frameId, feedbackId);
    downloadArchive(file, 'playtest-' + first + '-' + last);
    try {
      await navigator.clipboard.writeText(url);
      label('已下载回放片段并复制反馈分享链接。接收方可直接打开片段。');
    } catch {
      shareLinkText.value = url;
      shareLinkText.hidden = false;
      shareLinkText.focus();
      shareLinkText.select();
      label('已下载回放片段。也可手动复制选中的反馈分享链接。');
    }
  });
  async function captureParkedRender(paused: ReturnType<typeof pausedReplay>, signal?: AbortSignal,
    options: { includeTree?: boolean; geometryHit?: GameProbeInput['geometryHit'] } = {}) {
    const { source, owner, run, path, step, frameId, clock, renderSerial, geometryEpoch, anchor } = paused;
    const checkCurrent = () => {
      signal?.throwIfAborted();
      if (summary?.id !== source.id || parked !== anchor || session !== owner || active !== run)
        throw new PlaytestArchiveError('not_ready', '指定的回放停帧已不可用');
    };
    checkCurrent();
    const { includeTree, geometryHit } = options;
    const query = { props: source.header.contract.probes, ...(includeTree && { tree: playtestSceneTree }),
      ...(geometryHit && { geometryHit }), screenshot: true, maxDimension: 960, timeoutMs: 6000 };
    let capture = await run.probe(query, signal);
    // The preview may still be retiring a just-cancelled screenshot.
    for (let retry = 0; !capture.ok && capture.error.code === 'busy' && retry < 10; retry++) {
      await delay(50);
      checkCurrent();
      capture = await run.probe(query, signal);
    }
    checkCurrent();
    if (!capture.ok) {
      const { code } = capture.error;
      if (code === 'cancelled') throw new DOMException('操作已取消', 'AbortError');
      throw new PlaytestArchiveError(code === 'busy' || code === 'unsupported' ? code : code === 'invalid_input' ? 'invalid_identity' : 'not_ready',
        '无法读取停帧画面 · ' + code);
    }
    const probe = capture.result;
    const position = await owner.send('describe').catch(() => undefined);
    checkCurrent();
    if (position?.mode !== 'parked' || position.step !== step || probe.mode !== 'rendered'
      || probe.releaseId !== source.header.releaseId || probe.run.runId !== run.runId || probe.run.workerId !== run.identity.workerId
      || probe.run.runConfigurationHash !== run.identity.runConfigurationHash || probe.image.geometry.epoch < (geometryEpoch ?? 0)
      || (renderSerial === undefined ? probe.frame.iteration < clock.iteration || probe.frame.renderSerial <= clock.rendersBeforeStep
        : probe.frame.renderSerial < renderSerial))
      throw new PlaytestArchiveError('not_ready', '画面与指定的回放停帧不匹配');
    await archive().frameTarget(source.id, { timeline: path, step, frameId }, signal).catch(error => {
      checkCurrent();
      throw error;
    });
    checkCurrent();
    return probe;
  }

  bind('playtest-replay-attach', async signal => {
    const clip = preparedClip;
    if (!clip || !readyForImage(clip)) throw Error('请先快进到反馈步');
    const paused = pausedSelection();
    label('正在采集当前预览画面…');
    const probe = await captureParkedRender(paused, signal).catch(error => {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      throw Error('无法附带画面 · ' + operationError(error) + '。可继续下载已准备的回放。');
    });
    await prepareReplayFile(clip, signal, { step: paused.step, runId: paused.run.runId, iteration: probe.frame.iteration,
      renderSerial: probe.frame.renderSerial, properties: probe.properties, width: probe.image.width,
      height: probe.image.height, png: probe.image.bytes });
  });
  async function checkArchiveRun(source: PlaytestArchiveSummary, owner: PlaytestSession, signal: AbortSignal, mode?: 'write' | 'park', forTrial = false) {
    const declaration = await readPlaytestBaseline(owner, signal, false, source.header.initial.storage,
      mode || source.header.contract.version === 2
        ? { mode: mode ?? 'park', header: source.header, ...(forTrial && { trial: true as const }) } : undefined);
    if (!declaration.controlled || playtestJSON(declaration.contract) !== playtestJSON(source.header.contract)
      || playtestJSON(declaration.initial) !== playtestJSON(source.header.initial))
      throw Error('构建的试玩协议或起点不匹配');
    return declaration.compareCommits;
  }
  function clearView() {
    const prior = viewing;
    viewing = undefined;
    prior?.abort.abort();
    const released = prior?.timeline.dispose();
    viewPosition.textContent = '';
    for (const key of Object.keys(viewPosition.dataset)) delete viewPosition.dataset[key];
    return released;
  }
  function selectedDraw() {
    const draw = confirmedView();
    if (viewing && !draw) throw Error('请先暂停浏览，等待所选帧绘制完成');
    return draw;
  }
  function confirmedView() {
    const view = viewing, state = view?.state, draw = state?.visible;
    if (!view || !draw || view.unresolved || view.dragging || view.owner !== session || draw.runId !== active?.runId
      || view.archiveId !== summary?.id || draw.path !== pathControl.value || draw.step !== stepControl.valueAsNumber
      || state.target.step !== draw.step || state.status !== 'paused' && state.status !== 'ended'
      || frameIdControl.value.trim() && draw.frameId !== frameIdControl.value.trim()) return;
    return draw;
  }
  function displayView(view: ArchiveView, state: ViewState<ViewDraw>) {
    const draw = state.visible;
    if (viewPosition.dataset.status !== state.status) viewPosition.dataset.status = state.status;
    if (viewPosition.dataset.target !== String(state.target.step)) viewPosition.dataset.target = String(state.target.step);
    if (draw && (viewPosition.dataset.runId !== draw.runId || viewPosition.dataset.renderSerial !== String(draw.renderSerial))) {
      Object.assign(viewPosition.dataset, { step: String(draw.step), runId: draw.runId, frameId: draw.frameId ?? '',
        renderSerial: String(draw.renderSerial), geometryEpoch: String(draw.geometryEpoch) });
    }
    const seconds = (ms: number) => (ms / 1000).toFixed(3) + ' 秒';
    const elapsed = draw && view.baseTime !== undefined ? seconds(draw.timeMs - view.baseTime) : '';
    const duration = view.duration === undefined ? '' : ' / ' + seconds(view.duration);
    const progress = draw ? '已绘制第 ' + draw.step + ' 步' : '等待绘制';
    viewPosition.textContent = progress + (elapsed ? ' · ' + elapsed + duration : '')
      + (state.target.step === draw?.step ? '' : ' · 目标第 ' + state.target.step + ' 步');
  }
  function openView(source: PlaytestArchiveSummary, owner: PlaytestSession, path: string) {
    const previous = clearView();
    const item = source.paths.find(item => item.id === path);
    if (!item || session !== owner || !active) throw Error('当前浏览已失效');
    const storage = archive(), runId = active.runId, archiveId = source.id;
    const first = firstVisibleStep(source, path), last = item.through;
    const { tickRate, inputFrames } = source.header.contract;
    const abort = new AbortController(), { signal } = abort;
    const constantTime = (step: number) => viewTimeMs({ step }, tickRate);
    const current = () => viewing === view && !signal.aborted && summary?.id === archiveId
      && active?.runId === runId && session === owner && store === storage;
    const dueStep = inputFrames ? pagedDueStep(last, async (start, through, playbackSignal) => {
      const page = await storage.frames(path, start, through, { expectedArchiveId: archiveId,
        anchor: { step: start }, signal: playbackSignal });
      return page.map(frame => viewTimeMs(frame, tickRate));
    }) : (from: number, due: number) => lastDueStep(from, last, due, constantTime);
    const view: ArchiveView = { owner, path, archiveId, first, last, abort,
      timeline: createViewTimeline<ViewDraw>({ first, last, tickRate, dueStep,
        async draw({ step, frameId }) {
          await previous;
          signal.throwIfAborted();
          const target = await storage.frameTarget(archiveId, { timeline: path, step, frameId }, signal);
          if (!current()) throw Error('当前浏览已切换');
          const state = target.frame;
          const receipt = await owner.view(step, state.store, state.native);
          signal.throwIfAborted();
          return { path, timeline: path, step, archiveId, runId, frameId: target.frameId,
            timeMs: viewTimeMs(state, tickRate), renderSerial: receipt.renderSerial!, geometryEpoch: receipt.geometryEpoch! };
        },
        changed(state) {
          if (!current()) return;
          const previous = view.state;
          view.state = state;
          if (resumeAfter && resumeAfter === previous?.target && (state.target !== resumeAfter || state.playing))
            resumeAfter = undefined;
          if (!view.unresolved && state.target !== previous?.target) {
            const step = String(state.target.step);
            if (stepControl.value !== step) stepControl.value = step;
            if (viewSlider.value !== step) viewSlider.value = step;
            if (!state.target.frameId && frameIdControl.value) frameIdControl.value = '';
            if (observationPage || feedbackPage) {
              observationPage = undefined;
              clearReplaySelection();
            }
          }
          const draw = state.visible;
          if (draw && draw !== previous?.visible) {
            show(draw);
            label('正在浏览第 ' + draw.step + ' 步');
          }
          if (state.status === 'failed') label('无法绘制归档画面，可重新浏览 · ' + operationError(state.error));
          if (state.status === 'ended') label('浏览结束 · 第 ' + state.target.step + ' 步');
          displayView(view, state);
          refreshPositionControls();
        },
      }) };
    viewing = view;
    if (!inputFrames) {
      view.baseTime = constantTime(first);
      view.duration = constantTime(last) - view.baseTime;
    } else {
      const timeAt = async (step: number) => step
        ? viewTimeMs((await storage.frameTarget(archiveId, { timeline: path, step }, signal)).frame, tickRate) : 0;
      void Promise.all([timeAt(first), timeAt(last)]).then(([from, through]) => {
        if (!current()) return;
        view.baseTime = from;
        view.duration = through - from;
        if (view.state) displayView(view, view.state);
      }).catch(() => { /* A missing endpoint must not prevent browsing another retained frame. */ });
    }
    return view;
  }
  async function queueView(view: ArchiveView, target: ViewTarget, signal?: AbortSignal) {
    if (view.path !== target.path) view = openView(summary!, view.owner, target.path);
    view.unresolved = false;
    const cancel = () => { if (viewing === view) clearView(); };
    signal?.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const done = view.timeline.seek(target.step, target.frameId);
      if (view.state?.rate !== Number(viewRate.value)) view.timeline.setRate(Number(viewRate.value));
      await done;
      signal?.throwIfAborted();
      if (view.state?.status === 'failed') throw view.state.error;
      if (signal && (viewing !== view || view.state?.visible?.step !== target.step)) throw Error('浏览位置已切换');
    } finally { signal?.removeEventListener('abort', cancel); }
  }
  viewPlay.onclick = () => {
    if (hostPlayback) {
      const { archiveId, replayId } = hostPlayback;
      void pauseReplay({ archiveId, replayId }).catch(error => {
        if (replayState?.replayId === replayId) label(operationError(error));
      });
      return;
    }
    if (!viewing || pending) return;
    if (viewing.state?.playing) void viewing.timeline.pause();
    else viewing.timeline.play();
  };
  function stepPanel(delta: -1 | 1) {
    if (viewing) {
      if (!pending) void viewing.timeline.step(delta);
      return;
    }
    if (!summary || hostPlayback) return;
    const source = summary, archiveId = source.id;
    const advance = async (timeline: string, origin: ReplayPark, signal: AbortSignal) =>
      (await positionReplay({ kind: 'step', archiveId, timeline, ...origin, delta }, signal,
        panelCheckpointSeek(source, timeline)))?.receipt;
    if (!panelSteps) {
      if (pending || replayControlOwner || liveSharing) return;
      const abort = new AbortController();
      const origin = currentPosition();
      let tail: Promise<PositionReceipt | undefined>;
      if (recording && captureId && active && !recording.stopping) {
        // Claim pending synchronously. Don't wait for a summary or a frame before
        // excluding the legacy stop call, and don't enqueue on the host twice.
        tail = stopCaptureAtFrame({ archiveId, runId: active.runId, captureId }, undefined, abort.signal, delta);
      } else if (!recording && origin) tail = advance(origin.timeline, origin.from, abort.signal);
      else return;
      panelSteps = { abort, capture: recordingTarget, tail };
    } else {
      const { abort, tail } = panelSteps;
      if (abort.signal.aborted) return;
      panelSteps.tail = tail.then(previous => {
        if (abort.signal.aborted || !previous?.parked || previous.archiveId !== summary?.id
          || previous.timeline !== pathControl.value) return;
        return advance(previous.timeline, previous.parked, abort.signal);
      });
    }
    const steps = panelSteps, tail = steps.tail;
    resetPanelSeek();
    refreshPositionControls();
    const finish = (message?: string) => {
      if (panelSteps !== steps || tail !== steps.tail) return;
      panelSteps = undefined;
      if (message && !steps.abort.signal.aborted) label(message);
      refreshReplayControls();
    };
    void tail.then(result => finish(result?.parkingError), error => finish(operationError(error)));
  }
  viewPrevious.onclick = () => stepPanel(-1);
  viewNext.onclick = () => stepPanel(1);
  viewStop.onclick = () => {
    if (viewing && !pending) {
      viewing.unresolved = false;
      void viewing.timeline.stop();
    }
  };
  viewRate.onchange = async () => {
    const rate = Number(viewRate.value);
    if (!hostPlayback) { viewing?.timeline.setRate(rate); return; }
    const { archiveId, replayId } = hostPlayback;
    viewRate.disabled = true;
    try { await setReplayRate({ archiveId, replayId, rate }); }
    catch (error) { if (replayState?.replayId === replayId) label(operationError(error)); }
    finally { refreshPositionControls(); }
  };
  async function startView(source: PlaytestArchiveSummary, selection: PlaytestFrameSelector, signal: AbortSignal, forTrial = false) {
    const position = await readTarget(source, selection, signal, true);
    label('正在准备归档画面…');
    let owner: PlaytestSession | undefined;
    try {
      const { timeline, step, frameId } = position;
      owner = await runArchive(source.header, signal, true,
        () => readTarget(source, { timeline, step, frameId }, signal, true), false, forTrial);
      await checkArchiveRun(source, owner, signal, forTrial ? 'park' : undefined, forTrial);
      const view = openView(source, owner, timeline);
      pathControl.value = timeline;
      frameIdControl.value = selection.frameId ?? '';
      stepControl.value = String(step);
      syncStepRange();
      await queueView(view, { path: timeline, step, frameId }, signal);
    } catch (error) {
      if (owner && session === owner) await stopPreview();
      signal.throwIfAborted();
      throw error;
    }
  }
  bind('playtest-view', signal => startView(summary!, selectedPosition(true), signal));
  async function archiveReplayCheckpoint(storage: BrowserPlaytestStore, source: PlaytestArchiveSummary,
    path: string, anchor: FrameAnchor, signal: AbortSignal, preferred?: PlaytestFrame, includeTarget = true) {
    const { clip, contract } = source.header;
    const retained = retainedStart(source, path);
    const executable = contract.version === 1 || contract.checkpointTakeover;
    const requestedCheckpoint = executable && !clip && anchor.step > retained ? preferred : undefined;
    if (!requestedCheckpoint && retained && isStrictRolling(source.header)) {
      // Keep the visible frame as the authority for every read of the hidden prefix.
      // Writing a probe can advance the revision since the panel last loaded its summary.
      const { revision } = await storage.branches(source.id, signal);
      const recovery = await storage.recoveryFor(source.id, { timeline: path, ...anchor }, signal, revision ?? undefined, includeTarget);
      if (!recovery) throw new PlaytestArchiveError('not_ready', '保留范围内没有可执行的恢复起点');
      return { checkpoint: recovery.frame, expectedFrameId: recovery.frameId, fallback: null, recovery: { ...recovery, revision } };
    }
    const replayStart = clip ? clip.replayPrefix ? 0 : clip.first : retained;
    const { from, fallback } = choosePlaytestCheckpoint(replayStart, requestedCheckpoint?.step);
    if (!from || requestedCheckpoint)
      return { checkpoint: requestedCheckpoint, expectedFrameId: anchor.frameId, fallback, recovery: undefined };
    if (!executable) throw new PlaytestArchiveError('not_ready', '该项目仅支持从开局重演');
    // A clip can start before the selected frame. Read its checkpoint and ID together.
    const { frame, frameId } = await readTarget(source, { timeline: path, step: from }, signal);
    if (contract.checkpointVersion !== 1 || !('clock' in frame) || !validPlaytestCheckpoint(frame, contract))
      throw new PlaytestArchiveError('checkpoint_unavailable', '片段起点不可恢复');
    return { checkpoint: frame, expectedFrameId: frameId, fallback, recovery: undefined };
  }

  async function replayArchiveFrame(storage: BrowserPlaytestStore, source: PlaytestArchiveSummary,
    item: { id: string; through: number }, anchor: FrameAnchor, owner: PlaytestSession, signal: AbortSignal,
    { checkpoint, expectedFrameId, recovery }: Awaited<ReturnType<typeof archiveReplayCheckpoint>>,
    { beforePark, onRestore, progress, control, inPlace, compareCommits, sourceEnd }: {
      compareCommits?: boolean; sourceEnd?: FrameAnchor;
      beforePark?: () => void; onRestore?: (step: number, coverage: HistoryCoverage) => void;
      inPlace?: { from: number; beforeCommit(): Promise<void> };
      progress?: (step: number, end: number) => void; control?: ReplayControl;
    } = {}): Promise<PlaytestSessionEvent> {
    const target = anchor.step;
    // The page reader outlives this seek. Pin the end frame as well as the target so
    // observations can advance the document revision without silently following a new suffix.
    const read = (first: number, last: number) => storage.replayFrames(item.id, first, last, {
      expectedArchiveId: source.id, compareCommits,
      expectedRevision: last <= target ? recovery?.revision ?? undefined : undefined,
      anchor: last > target && sourceEnd?.frameId ? sourceEnd : anchor,
    });
    const options = { signal, progress, compareCommits };
    if (!checkpoint) {
      // Preparing a prefix must not reserve the rest of a long, unpruned recording.
      const end = isStrictRolling(source.header) && item.through > MAX_PLAYTEST_STEPS ? target : item.through;
      const result = await playbackTerminal(owner, signal, () => owner.prepare(source.header, end, target, read, {
        ...options, beforeSeek: beforePark, ...((control?.rate || control?.realTime) && { fast: false }),
      }), control);
      return result.kind === 'parked' && end !== item.through ? { ...result, sourceEnd: result.step === item.through } : result;
    }

    // A restored run resumes to its declared end. For a suffix seek that end is the requested step.
    const atCheckpoint = target === checkpoint.step;
    const { history, coverage } = recovery ?? await storage.checkpointStoreHistoryReceipt(source.id, {
      timeline: item.id, step: checkpoint.step, frameId: expectedFrameId,
    }, signal);
    if (atCheckpoint) beforePark?.();
    const receipt = inPlace
      ? await owner.restoreInPlace(inPlace.from, checkpoint, item.through, read,
        { ...options, history, expectedFrameId, beforeCommit: inPlace.beforeCommit })
      : await owner.restore(checkpoint, atCheckpoint ? item.through : target, read, { ...options, history, expectedFrameId });
    onRestore?.(checkpoint.step, coverage);
    if (atCheckpoint) return { ...receipt, kind: 'parked', frame: checkpoint, sourceEnd: target === item.through };
    const result = await playbackTerminal(owner, signal, () => {
      beforePark?.();
      return owner.send('resume');
    }, control);
    return result.kind === 'parked' ? { ...result, sourceEnd: result.step === item.through } : result;
  }

  function captureFirstParkedDraw(source: PlaytestArchiveSummary, run: PlaytestRun, step: number, signal: AbortSignal) {
    return run.probe({ props: source.header.contract.probes, tree: playtestSceneTree, screenshot: true,
      maxDimension: 960, timeoutMs: 30_000 }, signal, step)
      .then(evidence => evidence.ok && evidence.result.mode === 'rendered' ? evidence.result : undefined, () => undefined);
  }

  async function seekArchive(source: PlaytestArchiveSummary, item: { id: string; through: number }, anchor: FrameAnchor, signal: AbortSignal,
    phase: ReplayPhase = 'seek', control?: ReplayControl, restore?: { checkpoint?: PlaytestFrame; end?: FrameAnchor; failure?: CheckpointFailure },
    captureFirstDraw = false, publication?: ReplayPublication): Promise<ReplayResult> {
    const { step: target, frameId } = anchor;
    control?.report({ status: 'preparing', runId: null, verifiedThrough: null });
    const storage = archive();
    const selection = await archiveReplayCheckpoint(storage, source, item.id, anchor, signal, restore?.checkpoint, !restore?.failure);
    const { checkpoint, fallback } = selection;
    const last = restore?.end ?? (item.through === target ? anchor
      : await readTarget(source, { timeline: item.id, step: item.through }, signal));
    const sourceEnd: FrameAnchor = { step: last.step, frameId: last.frameId };
    label(checkpoint ? '正在从第 ' + checkpoint.step + ' 步恢复…' : '正在从起点核验至第 ' + target + ' 步…');
    let run: PlaytestRun | undefined;
    let restoredFrom: number | undefined;
    let historyCoverage: HistoryCoverage | undefined;
    const onRestore = (step: number, coverage: HistoryCoverage) => {
      restoredFrom = step;
      historyCoverage = coverage;
      control?.report({ verifiedThrough: step });
    };
    let attemptedRequestedCheckpoint = false;
    const captureLifetime = captureFirstDraw && frameId !== undefined ? new AbortController() : undefined;
    let firstDraw: Promise<RenderedProbe | undefined> | undefined;
    const armFirstDraw = () => {
      if (!captureLifetime || !run) return;
      firstDraw = captureFirstParkedDraw(source, run, target, AbortSignal.any([signal, captureLifetime.signal]));
    };
    let result: PlaytestSessionEvent;
    const previous = parked, previousRun = active, previousOwner = session;
    const strictProject = requiresCommitComparison(source.header.contract);
    const writing = phase === 'takeover';
    // Interactive checkpoint seeks already resolved the end frame. Explicit restores follow the site setting.
    const checkpointSeek = restore?.end !== undefined || bindings.checkpointSeekEnabled() === true;
    if (!publication?.memoryOnly && checkpointSeek && source.header.contract.checkpointInPlace && !captureFirstDraw
      && !source.header.clip && !source.header.retentionSteps && !retainedStart(source, item.id)
      && !recording && !viewing && !control && checkpoint?.step === target && previousRun && previousOwner
      && (!strictProject || previousOwner.comparingCommits)
      && previous?.archiveId === source.id && previous.path === item.id && previous.frameId && frameId && sourceEnd.frameId) {
      const samePreview = () => active === previousRun && session === previousOwner && parked === previous
        && storage === archive();
      const current = () => samePreview() && summary === source;
      const canCommit = async () => {
        if (!samePreview()) throw new PlaytestArchiveError('not_ready', '预览已切换');
        await readTarget(source, { timeline: item.id, step: previous.step, frameId: previous.frameId }, signal);
        await readTarget(source, { timeline: item.id, step: target, frameId }, signal);
        if (sourceEnd.step !== target) await readTarget(source, { timeline: item.id, ...sourceEnd }, signal);
        source = await recheckSummary(source, item.id, anchor, sourceEnd, storage, signal);
        if (!current()) throw Error('定位目标已改变');
        return publication?.canPublish?.() !== false;
      };
      const superseded = () => {
        const cancelled = { channel: PLAYTEST_CHANNEL, kind: 'unavailable', reason: 'cancelled' } as const;
        return { position: null, verification: replayVerification(source, item, undefined, 1, anchor, phase, cancelled, undefined) };
      };
      if (!await canCommit()) return superseded();
      let replaced: PlaytestSessionEvent | undefined;
      let supersededBeforeCommit = false;
      try {
        replaced = await replayArchiveFrame(storage, source, item, anchor, previousOwner, signal, selection, {
          onRestore, compareCommits: previousOwner.comparingCommits, sourceEnd, inPlace: { from: previous.step, beforeCommit: async () => {
            if (!await canCommit()) {
              supersededBeforeCommit = true;
              throw Error('定位目标已改变');
            }
          } },
        });
      } catch (error) {
        if (error instanceof PlaytestCheckpointRolledBack && current()) {
          previous.renderSerial = error.receipt.renderSerial;
          previous.geometryEpoch = error.receipt.geometryEpoch;
          if (signal.aborted && !viewSlider.matches(':active')) {
            stepControl.value = String(previous.step);
            frameIdControl.value = '';
            syncStepRange();
          }
          // The old position is drawn again. Let the scrub batch try its newer target.
          if (supersededBeforeCommit && !signal.aborted) return superseded();
          if (source.header.contract.version === 2 || strictProject || operationError(error.cause) !== 'checkpoint-failed') throw error;
        } else if (error instanceof PlaytestCommandRejected && error.message !== 'checkpoint-unavailable') {
          if (source.header.contract.version !== 2 || error.message !== 'checkpoint-history-insufficient') throw error;
          // The original run has not installed the rejected checkpoint. Recheck the two frame IDs first.
          if (!await canCommit()) return superseded();
          return seekArchive(source, item, anchor, signal, phase, control,
            { end: restore?.end, failure: { step: target, reason: error.message } }, captureFirstDraw, publication);
        } else if (operationError(error) !== 'checkpoint-unavailable') {
          if (current()) await stopPreview();
          throw error;
        }
        signal.throwIfAborted();
        if (publication?.canPublish?.() === false) return superseded();
        if (!current()) throw error;
      }
      if (replaced) {
        if (current()) parked = undefined;
        const replay = await finishReplay(source, item, previousRun, target, anchor, phase, replaced, signal,
          { step: target, restoredFrom, end: sourceEnd, historyCoverage, inPlace: true }, undefined, publication);
        if (!publication?.memoryOnly && restore && !restore.end && replay.position && session === previousOwner)
          await noteCheckpoint(source, item.id, { step: target, frameId, frame: checkpoint }, replaced, previousOwner);
        return replay;
      }
    }
    try {
      const next = await runArchive(source.header, signal, !!restore || checkpointSeek,
        () => readTarget(source, { timeline: item.id, step: target, frameId }, signal), false, publication?.memoryOnly);
      run = active!;
      const compareCommits = await checkArchiveRun(source, next, signal, writing ? 'write' : source.header.clip ? undefined : 'park', publication?.memoryOnly);
      control?.report({ runId: run.runId });
      attemptedRequestedCheckpoint = !!checkpoint && fallback !== null;
      result = await replayArchiveFrame(storage, source, item, anchor, next, signal, selection, {
        control, compareCommits, sourceEnd, beforePark: captureLifetime ? armFirstDraw : undefined,
        progress: (step, end) => label('已核验 ' + step + ' / ' + end + ' 步'),
        onRestore,
      });
    } catch (error) {
      if (!run && unavailableFrame(error)) throw error;
      attemptedRequestedCheckpoint &&= error instanceof PlaytestCommandRejected && restoredFrom === undefined;
      result = { channel: PLAYTEST_CHANNEL, kind: 'unavailable',
        reason: signal.aborted ? 'cancelled' : operationError(error) };
    }
    try {
      if (attemptedRequestedCheckpoint && checkpoint && result.kind !== 'parked' && !signal.aborted
        && publication?.canPublish?.() !== false
        && restoredFrom === undefined && (result.reason === 'checkpoint-unavailable' || result.reason === 'checkpoint-history-insufficient'
          || source.header.contract.version === 1 && !strictProject && result.reason === 'checkpoint-failed')) {
        if (run && active === run) await stopPreview();
        await readTarget(source, { timeline: item.id, ...anchor }, signal);
        if (restore?.end?.frameId !== undefined)
          await readTarget(source, { timeline: item.id, ...restore.end }, signal);
        return seekArchive(source, item, anchor, signal, phase, control,
          { end: restore?.end, failure: { step: checkpoint.step, reason: result.reason ?? 'checkpoint-failed' } },
          captureFirstDraw, publication);
      }
      const checkpointAttempt = checkpoint ? { step: checkpoint.step, restoredFrom, end: sourceEnd, historyCoverage, failure: restore?.failure }
        : { failure: restore?.failure, end: sourceEnd };
      const replay = await settleReplay(source, item, run, restoredFrom === undefined ? 1 : Math.min(target, restoredFrom + 1),
        anchor, phase, result, signal, checkpointAttempt, control, firstDraw, publication);
      if (!publication?.memoryOnly && restore && !restore.end && checkpoint?.step === target && replay.position && session)
        await noteCheckpoint(source, item.id, { step: target, frameId, frame: checkpoint }, result, session);
      return replay;
    } finally {
      captureLifetime?.abort();
      if (signal.aborted && summary === source && !parked) {
        if (replayState?.parked) {
          publishReplayState({ ...replayState, status: 'cancelled', reason: 'cancelled', parked: null, runId: null });
        }
        label(repositionHint);
      }
    }
  }

  async function seekInteractiveArchive(source: PlaytestArchiveSummary, item: PlaytestPath, anchor: PlaytestFrameTarget, signal: AbortSignal,
    phase: 'seek' | 'step' | 'stop', fast: boolean, captureFirstDraw = false, publication?: ReplayPublication) {
    const { frame, frameId } = anchor;
    let restore: { checkpoint: PlaytestFrame; end: FrameAnchor } | undefined;
    if (fast && source.schemaVersion >= PLAYTEST_SCHEMA_VERSION
      && !source.header.clip && (isStrictRolling(source.header) || !source.header.retentionSteps && !retainedStart(source, item.id)) && frameId !== undefined
      && source.header.contract.checkpointTakeover && 'clock' in frame && validPlaytestCheckpoint(frame, source.header.contract)) {
      const end = anchor.step === item.through ? anchor : await readTarget(source, { timeline: item.id, step: item.through }, signal);
      if (end.frameId !== undefined) restore = { checkpoint: frame, end: { step: end.step, frameId: end.frameId } };
    }
    return seekArchive(source, item, anchor, signal, phase, undefined, restore, captureFirstDraw, publication);
  }

  get('playtest-seek').onclick = () => seekPanel(false);
  async function seekPanel(scrub: boolean) {
    const source = summary, timeline = pathControl.value;
    if (!source) return label('请先打开或录制归档');
    if (!scrub && (pending || replayControlOwner)) return;
    const step = scrub ? viewSlider.valueAsNumber : stepControl.valueAsNumber;
    const request = panelSeek = { step: frameIdControl.value.trim() ? undefined : step };
    resumeAfter = undefined;
    refreshPositionControls();
    let position: ReplayPark | null | undefined;
    try {
      if (scrub) {
        const receipt = await scrubReplay({ archiveId: source.id, timeline, step }, undefined, true);
        if (receipt?.timeline === timeline && receipt.parked?.step === step) position = receipt.parked;
      } else {
        const result = await runOperation('playtest-seek', async signal => {
          const item = selected();
          const anchor = await readTarget(source, selectedPosition(), signal);
          request.step = anchor.step;
          if (request.step === item.through && resumeAfter === request) resumeAfter = undefined;
          refreshPositionControls();
          return seekInteractiveArchive(source, item, anchor, signal, 'seek', panelCheckpointSeek(source, item.id));
        });
        if (result) position = replayParked(result.position, result.verification);
      }
    } catch (error) {
      label(!parked && error instanceof DOMException && error.name === 'AbortError' ? repositionHint : operationError(error));
    }
    if (panelSeek !== request) return;
    const resume = resumeAfter === request;
    resetPanelSeek();
    refreshPositionControls();
    // The parked anchor retains the original end. resumeTarget revalidates
    // both frame IDs, including after a same-archive summary refresh.
    if (resume && position && summary?.id === source.id && pathControl.value === timeline
      && active?.runId === position.runId && isParkedAt(source, timeline, position)) await resumePanel();
  }
  async function showFrameLink({ summary: document, target, feedback }: PlaytestFrameLinkResult, signal: AbortSignal,
    { preparePage = true, restorePlayhead = false } = {}) {
    const item = document.paths.find(path => path.id === target.timeline)!;
    // Opening a link intentionally selects its imported copy. Rebase only
    // this operation's own switch, never a selection changed during import.
    const opening = pending?.selection === selection ? pending : undefined;
    stepControl.value = String(target.step);
    update(document, item.id);
    if (opening) opening.selection = selection;
    frameIdControl.value = target.frameId ?? '';
    signal.throwIfAborted();
    // A long rolling timeline can have its full prefix but exceed the driver's replay limit.
    const replay = restorePlayhead
      ? await seekInteractiveArchive(document, item, target, signal, 'seek', true)
      : await seekArchive(document, item, target, signal);
    if (replay.position && feedback) {
      const page = showReplayFeedback(document, target, [feedback], null);
      const clip = document.header.clip;
      if (clip?.feedbackTarget && clip.feedbackTarget.feedbackId === feedback.feedbackId) {
        // Seconds are for display. Rounding them back to ticks can drop a variable-duration frame.
        page.useClipRange = true;
        const { tickRate } = document.header.contract;
        const time = async (step: number) => step ? viewTimeMs((await readTarget(document, { timeline: item.id, step }, signal)).frame, tickRate) : 0;
        const at = viewTimeMs(target.frame, tickRate);
        beforeControl.value = String((at - await time(clip.first)) / 1000);
        afterControl.value = String((await time(clip.last) - at) / 1000);
      }
      if (preparePage) await prepareReplayExcerpt(signal);
    }
    return replay;
  }

  async function openFrameLink() {
    const hash = location.hash;
    if (feedbackLinkImport?.hash !== hash) feedbackLinkImport = undefined;
    if (!hash.startsWith('#playtest-archive=')) return;
    if (!dialog.open) dialog.showModal();
    if (pending || recording) { label('请先完成当前试玩操作'); return; }
    const link = new URLSearchParams(hash.slice(1));
    await runOperation('playtest-seek', async signal => {
      const id = link.get('playtest-archive'), timeline = link.get('timeline'), frameId = link.get('frameId');
      if (!id || !timeline || !isPlaytestFrameId(frameId)) throw Error('本地反馈帧链接无效');
      const recordingRunId = link.get('recordingRunId'), feedbackId = link.get('feedbackId');
      if (recordingRunId === null) return showFrameLink(await archive().reopenFrame(id, timeline, frameId, signal,
        feedbackId ?? undefined), signal);
      if (!isPlaytestFeedbackId(feedbackId)) throw Error('反馈分享链接无效');
      const target = { recordingRunId, timeline, frameId, feedbackId };
      let result: PlaytestFrameLinkResult;
      try { result = await archive().reopenFeedbackLink(id, target, signal); }
      catch (error) {
        if (location.hash === hash && error instanceof PlaytestArchiveError && error.code === 'feedback_link_unavailable')
          feedbackLinkImport = { hash, target };
        throw error;
      }
      feedbackLinkImport = undefined;
      await showFrameLink(result, signal);
    });
  }
  async function restoreArchive(source: PlaytestArchiveSummary, item: PlaytestPath, anchor: PlaytestFrameTarget, signal: AbortSignal,
    phase: 'seek' | 'takeover' = 'seek') {
    const { frame } = anchor;
    const checkpoint = 'clock' in frame && validPlaytestCheckpoint(frame, source.header.contract) ? frame : undefined;
    return seekArchive(source, item, anchor, signal, phase, undefined, { checkpoint });
  }

  async function noteCheckpoint(source: PlaytestArchiveSummary, timeline: string, anchor: Pick<PlaytestFrameTarget, 'step' | 'frameId' | 'frame'>,
    receipt: PlaytestSessionEvent, owner: PlaytestSession) {
    const { step, frameId, frame } = anchor;
    try {
      await archive().note(timeline, step, 'checkpoint-restored', {
        run: active?.identity, buildKey: source.header.buildKey, artifactId: source.header.artifactId, releaseId: source.header.releaseId,
        renderSerial: receipt.renderSerial, geometryEpoch: receipt.geometryEpoch, ...(frameId === undefined ? {} : { frameId }),
      }, { expectedArchiveId: source.id, frameId });
    } catch (error) {
      if (session === owner) {
        show({ ...frame, frameId, restoredFrom: step, renderSerial: receipt.renderSerial, evidenceSaveError: String(error) });
        label(status.textContent + ' · 证据未保存');
      }
    }
  }
  bind('playtest-restore', async signal => {
    const item = selected(), source = summary!;
    return restoreArchive(source, item, await readTarget(source, selectedPosition(), signal), signal);
  });

  async function restoreCheckpoint(input: { archiveId: string } & PlaytestFrameSelector, signal?: AbortSignal) {
    return hostReplay(input.archiveId, async (source, operationSignal) => {
      const anchor = await readSeekTarget(source, input, operationSignal);
      const item = source.paths.find(path => path.id === input.timeline)!;
      const replay = await restoreArchive(source, item, anchor, operationSignal);
      if (!replay.position || !active || !parked || !isParkedAt(source, item.id, anchor))
        throw new PlaytestArchiveError('not_ready', '无法恢复到指定录制帧');
      const position = { runId: active.runId, step: parked.step, frameId: parked.frameId,
        ...(parked.positionId && { positionId: parked.positionId }) };
      const restoredFrom = parked.checkpoint ?? null;
      const { storeHistoryLength } = await session!.send('describe');
      return { archiveId: source.id, timeline: item.id, restoredFrom,
        ...(replay.verification.historyCoverage && { historyCoverage: replay.verification.historyCoverage }),
        ...(replay.verification.inPlace && { inPlace: true }),
        parked: position, storeHistoryLength, recoveryEvidence: replay.verification.recoveryEvidence };
    }, signal, undefined, result => !!result.parked);
  }
  async function resumeTarget({ path, step, frameId, source, owner, run, anchor, end: sourceEnd }: ReturnType<typeof pausedReplay>, signal: AbortSignal) {
    const item = source.paths.find(timeline => timeline.id === path);
    if (!item) throw new PlaytestArchiveError('not_ready', '当前时间线已失效');
    if (step >= (sourceEnd?.step ?? item.through)) throw new PlaytestArchiveError('not_ready', '已到录制末尾');
    const storage = archive();
    const end = await readTarget(source, { timeline: path, ...(sourceEnd ?? { step: item.through }) }, signal);
    const start = await readTarget(source, { timeline: path, step, frameId }, signal);
    const status = await owner.send('describe');
    source = await recheckSummary(source, path, start, end, storage, signal);
    if (owner !== session || run !== active || parked !== anchor || summary !== source || status.mode !== 'parked'
      || status.step !== step || (status.positionId ?? 0) !== anchor.positionId || !isParkedAt(source, path, { step, frameId }))
      throw new PlaytestArchiveError('not_ready', '当前回放停帧已改变');
    return { item: { ...item, through: end.step }, end, rebuild: owner.replaySourceEnd !== end.step, source, driver: status };
  }
  async function resumeArchive({ step, owner, run, checkpoint, end: sourceEnd }: ReturnType<typeof pausedReplay>,
    { item, end, source, rebuild }: Awaited<ReturnType<typeof resumeTarget>>, signal: AbortSignal, control?: ReplayControl): Promise<ReplayResult> {
    signal.throwIfAborted();
    if (rebuild) return seekArchive(source, item, end, signal, 'resume-recovery', control);
    parked = undefined;
    label('正在继续原输入');
    dialog.close();
    let result: PlaytestSessionEvent;
    try {
      result = await playbackTerminal(owner, signal, () => owner.send('resume'), control);
    } catch (error) {
      result = { channel: PLAYTEST_CHANNEL, kind: 'unavailable', reason: String(error) };
    }
    const playback = await settleReplay(source, item, run, step + 1, end, 'resume', result, signal,
      { step: checkpoint, restoredFrom: checkpoint, end: sourceEnd ?? end }, control);
    if (!requiresCommitComparison(source.header.contract) && !source.header.clip && checkpoint !== undefined && result.kind === 'replay-ended' && result.reason === 'diverged'
      && !signal.aborted && summary?.id === source.id) {
      const recovery = await seekArchive(source, item, end, signal, 'resume-recovery', control);
      if (recovery.position?.step === item.through) label('检查点续跑不一致 · 已从起点重新核验至第 ' + item.through + ' 步');
      return { position: recovery.position, verification: playback.verification, recovery: recovery.verification };
    }
    return playback;
  }
  function resumeTargetInFlight() {
    if (recording) return;
    if (panelSeek) return panelSeek;
    if (!pending && !replayControlOwner && viewing && !viewing.unresolved && !viewing.dragging
      && viewing.state?.status === 'seeking' && !viewing.state.playing) return viewing.state.target;
  }
  resumeButton.onclick = async () => {
    if (resumeAfter) {
      resumeAfter = undefined;
      refreshPositionControls();
      return;
    }
    const target = resumeTargetInFlight();
    if (target) {
      resumeAfter = target;
      refreshPositionControls();
      if (target === panelSeek) return;
      const draw = await viewing!.timeline.settled().catch(() => undefined);
      if (resumeAfter !== target) return;
      resumeAfter = undefined;
      refreshPositionControls();
      if (!draw || draw !== confirmedView()) return;
    }
    await resumePanel();
  };
  async function resumePanel() {
    if (pending || replayControlOwner || hostPlayback) return;
    const choice = selection;
    try {
      const draw = selectedDraw();
      if (draw?.step === 0) {
        const input = { archiveId: draw.archiveId, timeline: draw.path };
        await queueReplayControl(undefined, (owner, release) => startReplay(input, owner, release, undefined, draw));
        return;
      }
      if (draw) {
        // Only preparation owns this operation. Playback must acquire the same
        // lock through resumeReplay after the operation's finally has run.
        const ready = await runOperation('playtest-resume', async signal => {
          const source = replayReady(), head = selected();
          const target = await readTarget(source, { timeline: draw.path, step: draw.step, frameId: draw.frameId }, signal);
          if (draw !== confirmedView() || target.step >= head.through) throw Error('当前帧没有可继续的原输入');
          await prepareExecution(source, head, target, signal, 'resume');
          signal.throwIfAborted();
          return true;
        });
        if (!ready || choice !== selection) return;
      }
      const { archiveId, path, step, frameId, run } = pausedSelection();
      await resumeReplay({ archiveId, timeline: path, step, frameId, runId: run.runId });
    } catch (error) {
      if (choice === selection) label(operationError(error));
    }
  }
  function isParkedAt(source: PlaytestArchiveSummary, path: string, { step, frameId }: FrameAnchor) {
    return parked?.archiveId === source.id && parked.path === path && parked.step === step && parked.frameId === frameId;
  }
  async function initialReplayTarget(source: PlaytestArchiveSummary, draw: ViewDraw, signal: AbortSignal) {
    const item = source.paths.find(path => path.id === draw.path);
    if (!item?.through || firstVisibleStep(source, item.id) > 0 || draw !== confirmedView())
      throw new PlaytestArchiveError('not_ready', '当前时间线没有可从起点续播的输入');
    const owner = session!, run = active!, storage = archive();
    const start = await readTarget(source, { timeline: item.id, step: 0, frameId: draw.frameId }, signal, true);
    const end = await readTarget(source, { timeline: item.id, step: item.through }, signal);
    const driver = await owner.send('describe');
    source = await recheckSummary(source, item.id, start, end, storage, signal);
    if (draw !== confirmedView() || owner !== session || run !== active) throw Error('初始画面已切换');
    return { item, end, driver, source, rebuild: true };
  }

  async function prepareExecution(source: PlaytestArchiveSummary, head: PlaytestPath, target: PlaytestFrameTarget,
    signal: AbortSignal, intent: 'resume' | 'takeover', policy?: PlaytestContinuationInput['checkpointPolicy']) {
    const path = head.id;
    if (target.timeline !== path || target.step < Math.max(1, firstVisibleStep(source, path)))
      throw new PlaytestArchiveError('frame_unavailable', '目标已不在可用范围');
    const replayOnly = policy === 'replay-required';
    if (replayOnly && !includesBaseline(source, path))
      throw new PlaytestArchiveError('not_ready', '原始输入已过保留期，无法从起点重放后接管');
    const checkpointAllowed = !replayOnly && (source.header.contract.checkpointTakeover === true
      || source.header.contract.version === 1 && intent === 'resume');
    const owner = session, run = active, selectedPark = parked;
    if (!replayOnly && owner && run && selectedPark && isParkedAt(source, path, target)
      && (intent !== 'takeover' || !requiresCommitComparison(source.header.contract) || owner.comparingCommits)
      && (selectedPark.checkpoint === undefined || checkpointAllowed)) {
      const status = await owner.send('describe');
      signal.throwIfAborted();
      if (owner !== session || run !== active || parked !== selectedPark || summary !== source
        || status.mode !== 'parked' || status.step !== target.step || status.pendingPosition !== undefined
        || (status.positionId ?? 0) !== selectedPark.positionId
        // A new branch inherits the parent's parked frame, but never consumes its suffix.
        || status.pendingEventCount || owner.replaySourceEnd === undefined || owner.replaySourceEnd < target.step)
        throw new PlaytestArchiveError('not_ready', '当前回放停帧已改变');
      return;
    }
    const result = checkpointAllowed && !source.header.clip
      ? await restoreArchive(source, head, target, signal, intent === 'takeover' ? 'takeover' : 'seek')
      : await seekArchive(source, head, target, signal, intent === 'takeover' ? 'takeover' : 'seek');
    if (!result.position || !isParkedAt(source, path, target) || !checkpointAllowed && parked?.checkpoint !== undefined) {
      const message = intent === 'takeover' && !checkpointAllowed
        ? '无法核验接管所需的原输入' : '无法恢复到可执行的目标帧';
      const reason = result.verification.reason;
      throw new PlaytestArchiveError('not_ready', reason ? message + ' · ' + reason : message);
    }
  }
  function requireTakeoverValidation(source: PlaytestArchiveSummary, driver: PlaytestSessionEvent) {
    const compareCommits = checkPlaytestWrite(driver, source.header);
    if (compareCommits && driver.mode === 'parked' && !session?.comparingCommits)
      throw new PlaytestArchiveError('not_ready', '当前停帧仅核对帧末，请重新定位后再接管');
    return compareCommits;
  }

  async function startTakeover(source: PlaytestArchiveSummary, head: PlaytestPath, anchor: FrameAnchor, signal: AbortSignal,
    { replace, window, onFirstWrite, checkpointPolicy, fromPanel }: { fromPanel?: true; replace?: PlaytestContinuationExpectation; window: number;
      onFirstWrite?: (receipt: FirstContinuationWrite) => void; checkpointPolicy?: PlaytestContinuationInput['checkpointPolicy'] }) {
    const path = head.id;
    if (source.header.clip) throw new PlaytestArchiveError('clip_read_only', '接管需要打开片段的源归档');
    const target = await readTarget(source, { timeline: path, step: anchor.step, frameId: anchor.frameId }, signal, true);
    const { step, frameId } = target;
    if (step < firstVisibleStep(source, path) || step === 0 && (replace || !includesBaseline(source, path) || !frameId))
      throw new PlaytestArchiveError('not_ready', '仅支持从完整归档的真实起点新建分支');
    checkContinuationWindow(source, window);
    const checkpointBacked = window > 0 || retainedStart(source, path) > 0 || isStrictRolling(source.header);
    if (step >= (checkpointBacked ? Number.MAX_SAFE_INTEGER : MAX_PLAYTEST_STEPS)) throw Error('该时间线已达到录制步数上限');
    const fork = replace ? undefined : await archive().prepareFork(source.id, { timeline: path, step, frameId }, signal);
    if (step) await prepareExecution(source, head, target, signal, 'takeover', checkpointPolicy);
    if (captureAssets?.archiveId !== source.id) {
      try {
        const assets = await archive().prepareLiveAssets(source.id, signal);
        signal.throwIfAborted();
        captureAssets = { archiveId: source.id, assets };
      } catch {
        signal.throwIfAborted();
        // A capture may continue even if its optional sharing assets could not be retained.
        captureAssets = undefined;
      }
    }
    signal.throwIfAborted();
    if (step === 0) {
      const initial = await runArchive(source.header, signal, false,
        () => readTarget(source, { timeline: path, step, frameId }, signal, true), true);
      try { await checkArchiveRun(source, initial, signal, 'write'); }
      catch (error) { if (session === initial) await stopPreview(); throw error; }
    }
    const owner = session, run = active, selectedPark = parked, restoredFrom = selectedPark?.checkpoint;
    if (!owner || !run || step > 0 && !isParkedAt(source, path, target))
      throw new PlaytestArchiveError('not_ready', '请先恢复或快进到指定帧');
    const status = await owner.send('describe');
    await readTarget(source, { timeline: path, step, frameId }, signal, true);
    signal.throwIfAborted();
    if (owner !== session || run !== active || parked !== selectedPark || summary?.id !== source.id
      || status.mode !== (step ? 'parked' : 'idle') || status.step !== step || status.recording !== 'eligible'
      || status.pendingPosition !== undefined || step && (status.positionId ?? 0) !== selectedPark?.positionId)
      throw new PlaytestArchiveError('not_ready', '接管录制需要已就绪的玩法 Store');
    const compareCommits = requireTakeoverValidation(source, status);
    if (checkpointPolicy === 'replay-required' && restoredFrom !== undefined)
      throw new PlaytestArchiveError('not_ready', '指定接管需要完整输入重放');
    const rolling = checkpointBacked && status.rollingCapture === true;
    if (!rolling && step >= MAX_PLAYTEST_STEPS) throw Error('归档中的旧试玩驱动已达到录制步数上限');
    const id = 'branch-' + crypto.randomUUID();
    const current = beginRecording(id, step, owner, source.id, source.header.contract.version,
      { path, frameId, restoredFrom, head: replace, fork, onFirstWrite }, window);
    try {
      signal.throwIfAborted();
      const receipt = await owner.send(step ? 'takeover' : 'record', { rolling, commitBarrier: true, commitProgress: true,
        ...(compareCommits && { compareCommits }), ...(step && { step, positionId: selectedPark!.positionId }) });
      if (receipt.command !== (step ? 'takeover' : 'record') || !receipt.captureId || receipt.captureId !== captureId
        || step && !confirmsPlaytestPosition(status, receipt))
        throw Error('接管未取得输入代次');
      if (current.receivedThrough === step) signal.throwIfAborted();
    } catch (error) {
      const target = recordingTarget;
      if (error instanceof PlaytestCommandRejected && recording === current && target && owner === recordingOwner
        && captureId === undefined && current.receivedThrough === step && !current.stopping) {
        target.runtimeStopped = true;
        await current.end('takeover-rejected');
        await target.finished;
        const hint = fromPanel && step > 0 && error.message === 'checkpoint-history-insufficient'
          ? '当前帧的历史不足，无法接管。请重新选帧。' : '未进入录制，请核对停帧和历史';
        throw new PlaytestArchiveError('not_ready', hint + ' · ' + error.message);
      }
      const reason = signal.aborted ? 'takeover-cancelled' : 'takeover-unconfirmed';
      await Promise.all([current.end(reason), active === run ? stopPreview() : undefined]);
      signal.throwIfAborted();
      throw new PlaytestArchiveError('not_ready', '接管未确认，预览已停止');
    }
    continuationRetention.value = 'default';
    label(replace?.intent === 'fork' ? '续玩已就绪。输入新操作后将保留原记录并新建分支。'
      : replace ? '续玩已就绪。聚焦游戏并输入新操作，或取消操作。'
      : '分支已就绪。聚焦游戏，输入游戏支持的新操作以接管。');
    dialog.close();
    return { current, run, recovery: {
      basis: step === 0 ? 'initial' as const : restoredFrom === undefined ? 'full-input-replay' as const : 'declared-checkpoint' as const,
      coverage: 'declared-runtime-state' as const, step, ...(restoredFrom !== undefined && { restoredFrom }),
    } };
  }
  function checkContinuationWindow(source: PlaytestArchiveSummary, window: number) {
    if (!window) return;
    if (requiresCommitComparison(source.header.contract))
      throw new PlaytestArchiveError('not_ready', '严格归档的分支必须保留全部后续帧');
    if (!supportsPlaytestRetention(source.header.contract))
      throw new PlaytestArchiveError('not_ready', '滚动保留需要可独立恢复的检查点');
  }
  function defaultContinuationWindow(source: PlaytestArchiveSummary) {
    return isStrictRolling(source.header) ? 0 : source.header.retentionSteps ?? 0;
  }
  function selectedContinuationWindow(source: PlaytestArchiveSummary) {
    return continuationRetention.value === 'default' ? defaultContinuationWindow(source)
      : Number(continuationRetention.value) * source.header.contract.tickRate;
  }
  async function takeOver(signal: AbortSignal, continueHere: boolean) {
    const draw = selectedDraw();
    const { path, step, frameId, source } = draw ? { ...draw, source: replayReady() } : pausedSelection();
    const window = selectedContinuationWindow(source);
    const replace = continueHere ? await archive().continuationExpectation(source.id, { timeline: path, step, frameId }, signal) : undefined;
    if (draw && draw !== confirmedView()) throw Error('浏览帧已改变，请重新定位');
    if (replace?.intent === 'replace' && !globalThis.confirm('时间线「' + path + '」将从第 ' + (step + 1) + ' 步起替换 '
      + (replace.head.through - step) + ' 帧，删除 ' + replace.suffixFeedbackCount + ' 条后续反馈。首个新帧保存后生效。确认继续？')) {
      label('已取消替换，原记录保留');
      return;
    }
    if (replace?.intent === 'fork') label('将保留原记录并新建分支');
    await startTakeover(source, source.paths.find(timeline => timeline.id === path)!, { step, frameId }, signal,
      { replace, window, fromPanel: true });
  }
  bind('playtest-takeover', signal => takeOver(signal, false));
  bind('playtest-continue-here', signal => takeOver(signal, true));

  function isTrialArchive(source?: PlaytestArchiveSummary) {
    const header = source?.header;
    if (!header || header.clip || ![PLAYTEST_TRIAL_STATE_VERSION, 'counter-v1'].includes(header.contract.stateVersion))
      return false;
    loadingTrialBuilds ??= loadTrialBuilds().then(check => {
      trialBuilds = check;
      refreshReplayControls();
    }).catch(() => { loadingTrialBuilds = 'failed'; });
    return trialBuilds?.(header) === true;
  }

  function requireTrialBuild(header: PlaytestHeader) {
    if (!trialBuilds?.(header)) throw Error('当前站点未核准该构建的隔离试玩');
  }

  async function prepareTrialPosition(position: TrialPosition, signal: AbortSignal, returning: boolean) {
    const source = summary;
    const { archiveId, timeline, step, frameId } = position;
    const item = source?.paths.find(path => path.id === timeline);
    if (!source || source.id !== archiveId || !item) throw Error('原归档或时间线已切换');
    if (returning && (await archive().branches(archiveId, signal)).revision !== position.revision) throw Error('原归档已变更，请重新定位');
    const target = await readTarget(source, { timeline, step, frameId }, signal, true);
    if (step === 0) {
      // A read-only initial view is in view mode. Admission requires a fresh idle run.
      if (returning) return startView(source, target, signal, true);
      const owner = await runArchive(source.header, signal, true,
        () => readTarget(source, { timeline, step, frameId }, signal, true), false, true);
      await checkArchiveRun(source, owner, signal, 'park', true);
    } else {
      const replay = await seekInteractiveArchive(source, item, target, signal, 'seek',
        panelCheckpointSeek(source, timeline), false, { memoryOnly: true, onPosition() {} });
      if (replay.position?.frameId !== frameId || !isParkedAt(source, timeline, target))
        throw Error('无法恢复所选试玩帧');
    }
  }

  function clearTrial() {
    trial = undefined;
    toggle.textContent = '试玩归档';
  }

  async function returnFromTrial(position: TrialPosition) {
    clearTrial();
    await stopPreview();
    // Cancellation of entry must not cancel recovery of the original view.
    try {
      await prepareTrialPosition(position, new AbortController().signal, true);
      label('已返回第 ' + position.step + ' 步 · 试玩进度未保存');
    } catch (error) {
      await stopPreview().catch(() => {});
      throw Error('无法返回原帧，请重新选择 · ' + operationError(error));
    }
  }

  function leaveTrial() {
    const origin = trial;
    if (!origin || pending) return;
    if (!dialog.open) dialog.showModal();
    return runOperation('playtest-return-from-trial', () => returnFromTrial(origin));
  }

  bind('playtest-trial', async signal => {
    if (recording || trial || hostPlayback) throw Error('请先结束当前录制或播放');
    const source = replayReady();
    const draw = selectedDraw();
    const { path: timeline, step, frameId } = draw ?? pausedSelection();
    if (!frameId) throw Error('只试玩需要稳定的帧 ID');
    requireTrialBuild(source.header);
    // A prior ordinary replay can have recorded observations since the summary was loaded.
    const { revision } = await archive().branches(source.id, signal);
    const position = { archiveId: source.id, revision, timeline, step, frameId };
    signal.throwIfAborted();
    if (recording || summary !== source || (draw ? draw !== confirmedView() : !isParkedAt(source, timeline, position)))
      throw Error('当前停帧已改变');
    const preview = get('preview');
    const wasInert = preview.inert;
    preview.inert = true;
    try {
      if (replayState) publishReplayState(null);
      await prepareTrialPosition(position, signal, false);
      const owner = session;
      if (!owner || !active) throw Error('试玩运行未就绪');
      const deadline = performance.now() + 8000;
      for (;;) {
        signal.throwIfAborted();
        const state = await owner.send('describe');
        if (!state.trial || !state.controlled || state.step !== step || state.mode !== (step ? 'parked' : 'idle'))
          throw Error('当前驱动不支持此位置的隔离试玩');
        if (state.trialReady) break;
        if (performance.now() >= deadline) throw Error('等待试玩画面超时');
        await delay(50);
      }
      await readTarget(source, { timeline, step, frameId }, signal, true);
      if ((await archive().branches(source.id, signal)).revision !== revision) throw Error('原归档已变更，请重新定位');
      if (session !== owner || recording) throw Error('试玩运行已切换');
      await owner.send('trial', { step });
      signal.throwIfAborted();
      if (session !== owner || summary?.id !== source.id) throw Error('试玩运行已切换');
      trial = position;
      parked = undefined;
      toggle.textContent = '结束试玩并返回原帧';
      label('只试玩 · 不录制，不保存进度');
      dialog.close();
    } catch (error) {
      // Recovery starts after cancel invalidated the trial entry.
      if (signal.aborted && pending) pending.selection = selection;
      await returnFromTrial(position);
      throw error;
    } finally {
      preview.inert = wasInert;
    }
  });
  async function readCandidatePlan(source: PlaytestArchiveSummary, timeline: string, anchor: FrameAnchor,
    digest: string, criteria: CandidateOptions, signal: AbortSignal) {
    const id = candidateTarget(source.header, anchor.step, criteria);
    const step = source.header.clip?.feedbackTarget?.step ?? criteria.feedbackStep ?? anchor.step;
    const feedback = id ? await candidateFeedback(cursor => archive().feedbackAt(source.id, timeline, step, cursor, signal), id) : undefined;
    return candidatePlan(source.header, timeline, anchor.step, anchor.frameId, digest, criteria, feedback, source.id);
  }

  async function withIsolatedSource<T>(source: PlaytestArchiveSummary, item: PlaytestPath, anchor: FrameAnchor, signal: AbortSignal,
    use: (run: PlaytestRun, owner: PlaytestSession, signal: AbortSignal) => T | Promise<T>, { viewport, beforePark }: {
      viewport?: { width: number; height: number }; beforePark?: (run: PlaytestRun, signal: AbortSignal) => void;
    } = {}) {
    const storage = archive(), lifetime = new AbortController();
    const operationSignal = AbortSignal.any([signal, lifetime.signal]);
    const assertSource = () => {
      operationSignal.throwIfAborted();
      if (summary?.id !== source.id || storage !== archive()) throw Error('当前归档已切换');
    };
    await storage.requireExecution(source.id, operationSignal);
    const load = async (path: string) => (await storage.asset(path, operationSignal)).bytes;
    const descriptorBytes = await load('engine-release.json'), siteManifestBytes = await load('manifest.json');
    const run = await bindings.startArchive(source.header, { descriptorBytes, siteManifestBytes },
      sha => load('packs/' + sha + '.pck'), operationSignal, async () => {
        assertSource();
        await readTarget(source, { timeline: item.id, ...anchor }, operationSignal);
      }, true, viewport);
    const owner = new PlaytestSession(run.transport, run.runId);
    try {
      const compareCommits = await checkArchiveRun(source, owner, operationSignal);
      const selection = await archiveReplayCheckpoint(storage, source, item.id, anchor, operationSignal);
      const result = await replayArchiveFrame(storage, source, item, anchor, owner, operationSignal, selection, {
        compareCommits,
        beforePark: beforePark && (() => beforePark(run, operationSignal)),
      });
      assertSource();
      if (!playtestParkedFrame(result, anchor.step)) throw terminalError(result);
      return await use(run, owner, operationSignal);
    } finally {
      lifetime.abort();
      owner.close();
      await run.stop();
    }
  }

  async function compareCandidate(source: PlaytestArchiveSummary, item: PlaytestPath,
    options: CandidateOptions, signal: AbortSignal) {
    verifiedCandidate = undefined;
    candidateStatus.textContent = '';
    const edit = candidateEdit;
    if (!includesBaseline(source, item.id)) throw Error('候选验证需要从第 0 步开始的输入');
    candidateTarget(source.header, item.through, options);
    const criteria = { ...options, checks: candidateChecks(options.mode, options.checks, item.through) };
    const comparison = new PlaytestCandidateComparison(criteria.assertion, criteria.preserveThrough, criteria.mode, criteria.checks);
    const storage = archive();
    const operation = new AbortController();
    const operationSignal = AbortSignal.any([signal, operation.signal]);
    let candidate: PlaytestBuildRun | undefined;
    let candidateOwner: PlaytestSession | undefined;
    let verifiedSource: PlaytestRunIdentity | undefined;
    let anchor: FrameAnchor | undefined;
    let sourceRevision: string | null | undefined;
    let originalDigest: string | null = null;
    let plan: CandidatePlan | undefined;
    let declaration: Awaited<ReturnType<typeof readPlaytestBaseline>> | undefined;
    let parked: number | undefined;
    let reason: string | undefined;
    let unbind = () => {};
    try {
      const { start: startCandidate, viewport } = bindings.prepareCandidate();
      const originalFrame = anchor = await readTarget(source, { timeline: item.id, step: item.through }, operationSignal);
      sourceRevision = (await storage.summary()).revision;
      originalDigest = await storage.timelineDigest(item.id, item.through, { expectedArchiveId: source.id });
      plan = await readCandidatePlan(source, item.id, originalFrame, originalDigest, criteria, operationSignal);
      candidateStatus.textContent = describePlan(plan);
      label('正在独立核验原构建…');
      verifiedSource = await withIsolatedSource(source, item, originalFrame, operationSignal, run => run.identity, { viewport });
      label('正在构建和验证候选…');
      candidate = await startCandidate(operationSignal);
      const owner = candidateOwner = new PlaytestSession(candidate.transport, candidate.runId);
      unbind = owner.subscribe(event => {
        if (event.kind === 'frame' && event.frame) comparison.receive(event.frame);
      });
      declaration = await readPlaytestBaseline(owner, operationSignal, false, source.header.initial.storage,
        { mode: 'candidate', contract: source.header.contract });
      if (!declaration.controlled || !compatiblePlaytestCandidate(source.header.contract, declaration.contract))
        throw Error('候选输入或断言契约不兼容');
      comparison.compareInitial(source.header.initial, declaration.initial);
      const terminal = waitParked(owner, operationSignal);
      await owner.prepare(source.header, item.through, item.through, async (first, end) => {
        const selection = { expectedArchiveId: source.id, anchor: originalFrame };
        const frames = await storage.replayFrames(item.id, first, end, selection);
        comparison.expect(frames);
        return frames;
      }, { candidate: true, signal: operationSignal, progress: (step, end) => label('正验证候选第 ' + step + ' / ' + end + ' 步') });
      const result = await terminal;
      operationSignal.throwIfAborted();
      candidate.assertCurrent?.();
      if (result.kind !== 'parked') throw terminalError(result);
      parked = result.step;
    } catch (error) {
      if (!plan && error instanceof Error && 'path' in error && error.path === '/checks') throw error;
      reason = signal.aborted ? 'cancelled' : error instanceof Error ? error.message : String(error);
    } finally {
      operation.abort();
      unbind();
      candidateOwner?.close();
      try { await candidate?.stop(); }
      catch (error) { reason ??= operationError(error); }
    }
    const compared = comparison.report(item.through, parked);
    const sourceIdentity = {
      archiveId: source.id, schemaVersion: source.schemaVersion, path: item.id, digestThrough: item.through,
      sourceTimeline: source.header.clip?.timeline ?? source.header.derivedFrom?.timeline ?? item.id, localTimeline: item.id,
      buildKey: source.header.buildKey, artifactId: source.header.artifactId, releaseId: source.header.releaseId,
      recordingRun: source.header.recordingRun, sha256: null as string | null,
      ...(anchor?.frameId && { frameId: anchor.frameId }),
      ...(plan?.feedback && { feedbackId: plan.feedback.feedbackId }),
    };
    const checkSource = async () => {
      const currentSource = await storage.summary();
      if (summary?.id !== source.id || currentSource.id !== source.id
        || currentSource.paths.find(path => path.id === item.id)?.through !== item.through) throw Error('候选验证期间原时间线已改变');
      // Evidence writes advance the archive revision. Reuse a digest only for the same version.
      const digest = currentSource.revision && currentSource.revision === sourceRevision
        ? originalDigest : await storage.timelineDigest(item.id, item.through, { expectedArchiveId: source.id });
      if (!digest || digest !== originalDigest) throw Error('候选验证期间原时间线已改变');
      if (anchor?.frameId) await readTarget(currentSource, { timeline: item.id, ...anchor }, signal);
      if (plan && anchor && (await readCandidatePlan(currentSource, item.id, anchor, digest, criteria, signal)).planSha256 !== plan.planSha256)
        throw Error('候选验证期间反馈或验证计划已改变');
      sourceRevision = currentSource.revision;
      return digest;
    };
    let evidenceSaveError: string | undefined;
    try { sourceIdentity.sha256 = await checkSource(); }
    catch (error) { evidenceSaveError = String(error); }

    if (!reason && !evidenceSaveError) {
      try { candidate?.assertCurrent?.(); }
      catch (error) { reason = operationError(error); }
    }
    const report = {
      sourceTimelineSha256: sourceIdentity.sha256, source: sourceIdentity,
      ...(plan && {plan}),
      buildKey: candidate?.compiled.buildKey ?? null, artifactId: candidate?.compiled.artifactId ?? null,
      releaseId: candidate?.context.releaseId ?? null, runId: candidate?.runId ?? null, run: candidate?.identity ?? null,
      ...compared, ...((reason || evidenceSaveError) && { outcome: 'insufficient-evidence' as const, passed: false }),
      ...(reason && { reason }),
      verificationRun: verifiedSource ?? null,
      takeover: { status: 'unverified' as const, reason: 'checkpoint-coverage-and-egress-unverified' as const },
    };
    if (!evidenceSaveError && !signal.aborted) {
      try {
        candidateEvidenceJSON(report);
        const notedStep = Math.max(firstVisibleStep(source, item.id), compared.through);
        await storage.note(item.id, notedStep, 'candidate-result', report,
          { expectedArchiveId: source.id, ...(anchor?.step === notedStep && anchor.frameId && { frameId: anchor.frameId }) });
      } catch (error) { evidenceSaveError = String(error); }
    }
    let adoptionError: string | undefined;
    let rollback: CandidateRollback = {status: 'unavailable', reason: '尚未验证完整原项目'};
    if (!evidenceSaveError && !signal.aborted && report.outcome === 'verified' && candidate && declaration && anchor?.frameId && plan) {
      try {
        await checkSource();
        rollback = await inspectCurrentProject(source, sourceIdentity, signal);
        if (candidateEdit !== edit) throw Error('验证计划已改变，请重新验证');
        signal.throwIfAborted();
        candidate.assertCurrent?.();
        // Keep the commit record independent from the caller's mutable tool response.
        verifiedCandidate = { build: candidate, baseline: declaration, sourceRevision, result: { ...structuredClone(report), plan } };
      } catch (error) { adoptionError = operationError(error); }
    }
    const eligibility = {
      verification: report.outcome, evidenceSaved: !evidenceSaveError && !signal.aborted,
      canAdopt: !!verifiedCandidate, adopted: false, canRollback: rollback.status === 'ready', rollback,
      ...(adoptionError && {adoptionError}),
    };
    const result = { ...report, evidenceSaveError };
    show({ ...result, ...eligibility });
    if (plan) candidateStatus.textContent = describePlan(plan) + (panelCandidate()
      ? eligibility.canRollback ? ' · 可采纳，原项目可回退' : ' · 可另存候选，回退需要完整原项目'
      : eligibility.canAdopt ? ' · 当前选择与验证计划不符，请重新验证' : ' · 暂不可采纳');
    const detail = reason ?? (compared.failure === 'original-checks-already-met' ? '原版已满足全部检查'
      : compared.failure === 'original-target-not-met' ? '原版未达成目标，请使用修复验证'
      : compared.failure === 'candidate-checks-not-met' ? '候选未满足检查 ' + compared.checks?.candidate.mismatched.join(', ')
      : compared.failure === 'check-field-missing' ? '检查字段缺失，请查看证据中的 missing 索引'
      : compared.failure);
    const outcomeLabel = report.outcome === 'verified'
      ? '候选验证通过 · ' + (criteria.mode === 'repair' ? '指定状态符合预期' : '既有目标保持通过') + '，画面待核对'
      : (report.outcome === 'mismatch' ? '候选验证未通过' : '候选证据不足') + (detail ? ' · ' + detail : '');
    label(outcomeLabel + (evidenceSaveError ? ' · 证据未保存' : adoptionError ? ' · ' + adoptionError : ''));
    return {result, eligibility};
  }
  function describePlan(plan: CandidatePlan) {
    const goal = plan.mode === 'repair' ? '修复' : '回归';
    return goal + ' · ' + plan.assertion + ' · ' + plan.sourceTimeline
      + (plan.feedback ? ' · 反馈步 ' + plan.feedback.step : '')
      + ' · 验证末步 ' + plan.targetStep + ' · 保护结算状态到 ' + plan.preserveThrough;
  }
  bind('playtest-compare', signal => {
    const item = selected(), source = summary!;
    const feedback = panelFeedback();
    const input: CandidateOptions = {
      assertion: candidateAssertion.value.trim(), preserveThrough: candidatePreserve.valueAsNumber,
      mode: candidateMode.value === 'repair' ? 'repair' : 'regression', checks: panelChecks(item.through),
      ...(candidateEnd.value && {targetStep: candidateEnd.valueAsNumber}),
      ...(feedback && {feedbackId: feedback.feedbackId, feedbackStep: feedback.step}),
    };
    return compareCandidate(source, item, input, signal);
  });
  function verifyCandidate(archiveId: string, timeline: string, input: CandidateOptions, signal?: AbortSignal) {
    return hostReplay(archiveId, async (source, operationSignal) => {
      const localTimeline = source.header.clip?.timeline === timeline ? 'original' : timeline;
      const item = source.paths.find(path => path.id === localTimeline);
      if (!item?.through) throw new PlaytestArchiveError('frame_unavailable', '需要已录制的源时间线');
      return compareCandidate(source, item, input, operationSignal);
    }, signal);
  }
  function requireIdlePlaytest(owner?: AbortController) {
    if (pending || recording || trial
      || (replayControlOwner && replayControlOwner !== owner))
      throw new PlaytestArchiveError('busy', '请先完成当前试玩操作');
  }

  function startReplayControl() {
    if (replayControlOwner || !replayControls.length) return;
    const owner = replayControlOwner = new AbortController();
    const release = () => {
      if (replayControlOwner !== owner) return;
      replayControlOwner = undefined;
      startReplayControl();
      // A host seek releases the queue after performOperation clears pending.
      if (!replayControlOwner && !pending) refreshPositionControls();
    };
    replayControls.shift()!(owner, release);
  }

  function queueReplayControl<T>(signal: AbortSignal | undefined,
    execute: (owner: AbortController, release: () => void) => Promise<T>) {
    signal?.throwIfAborted();
    scrubBatch = undefined;
    return new Promise<T>((resolve, reject) => {
      const start = (owner: AbortController, release: () => void) => {
        signal?.removeEventListener('abort', cancel);
        void Promise.resolve().then(() => {
          signal?.throwIfAborted();
          return execute(owner, release);
        }).finally(release).then(resolve, reject);
      };
      const cancel = () => {
        const index = replayControls.indexOf(start);
        if (index >= 0) replayControls.splice(index, 1);
        reject(new DOMException('操作已取消', 'AbortError'));
      };
      replayControls.push(start);
      signal?.addEventListener('abort', cancel, { once: true });
      startReplayControl();
    });
  }

  async function hostReplay<T>(archiveId: string, replay: (source: PlaytestArchiveSummary, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal, owner?: AbortController, committed?: (result: T) => boolean) {
    const source = summary;
    if (!source || source.id !== archiveId) return undefined;
    requireIdlePlaytest(owner);
    return performOperation('playtest-replay-host', async operationSignal => {
      try {
        operationSignal.throwIfAborted();
        const result = await replay(source, operationSignal);
        if (!committed?.(result)) operationSignal.throwIfAborted();
        return result;
      } catch (error) {
        if (operationSignal.aborted) throw new DOMException('操作已取消', 'AbortError');
        throw error;
      }
    }, signal);
  }

  function replayParked(position: FrameAnchor | null, verification: ReplayVerification) {
    return position && verification.run ? { ...position, runId: verification.run.runId } : null;
  }

  function readSeekTarget(source: PlaytestArchiveSummary, selector: PlaytestFrameSelector, signal?: AbortSignal) {
    const { timeline, step } = selector;
    const item = source.paths.find(path => path.id === timeline);
    if (!item || (step !== undefined && (step < firstVisibleStep(source, timeline) || step > item.through)))
      throw new PlaytestArchiveError('frame_unavailable', '指定帧不在时间线当前保留范围内');
    return readTarget(source, selector, signal);
  }

  function clampPosition(source: PlaytestArchiveSummary, timeline: string, step: number) {
    const item = source.paths.find(path => path.id === timeline);
    if (!item) throw new PlaytestArchiveError('frame_unavailable', '指定的时间线不存在');
    const first = Math.max(1, firstVisibleStep(source, timeline));
    if (item.through < first) throw new PlaytestArchiveError('not_ready', '该时间线还没有录制帧');
    return Math.max(first, Math.min(item.through, step));
  }

  type PositionReceipt = {
    archiveId: string; timeline: string; target: FrameAnchor | null; parked: ReplayPark | null;
    verification: ReplayVerification | null; capture?: CommittedCapture;
    parkingError?: string;
  };

  function currentPosition(): ReplayPositionOrigin | undefined {
    if (!parked || parked.archiveId !== summary?.id || !active || !session) return undefined;
    return { timeline: parked.path, from: { step: parked.step, frameId: parked.frameId, runId: active.runId,
      ...(parked.positionId && { positionId: parked.positionId }) } };
  }

  async function parkReplay(source: PlaytestArchiveSummary, target: PlaytestFrameSelector, phase: 'seek' | 'step' | 'stop',
    signal: AbortSignal, interactive?: ReplayPublication & {
      origin?: ReplayPositionOrigin; captureFirstDraw?: boolean; fast: boolean;
    }): Promise<PositionReceipt> {
    const origin = interactive?.origin;
    const anchor = await readSeekTarget(source, target, signal);
    const item = source.paths.find(path => path.id === target.timeline)!;
    const details = { archiveId: source.id, timeline: item.id, target: { step: anchor.step, frameId: anchor.frameId } };
    if (phase === 'step' && origin?.timeline === item.id && origin.from.step === anchor.step && isParkedAt(source, item.id, anchor))
      return { ...details, parked: origin.from, verification: null };
    const replay = interactive
      ? await seekInteractiveArchive(source, item, anchor, signal, phase, interactive.fast, interactive.captureFirstDraw, interactive)
      : await seekArchive(source, item, anchor, signal, phase);
    return { ...details, parked: replayParked(replay.position, replay.verification), verification: replay.verification };
  }

  function reportPosition(result: PositionReceipt, playback?: HostPlayback) {
    const previous = replayState;
    const { archiveId, timeline, parked, target, verification } = result;
    if (!target || !verification || previous?.archiveId !== archiveId
      || playback && previous.replayId !== playback.replayId) return;
    const previousPosition = currentPosition();
    if (previous.timeline !== timeline) {
      // A replay ID belongs to one timeline. Keep it only if the old preview survived.
      if (previousPosition?.timeline !== previous.timeline) publishReplayState(null);
      return;
    }
    if (playback) playback.position = result;
    const actual = parked ?? (previousPosition?.timeline === previous.timeline ? previousPosition.from : null);
    publishReplayState({ ...previous,
      status: !parked ? 'failed' : verification.phase === 'stop' ? 'stopped' : 'paused',
      // A replacement starts a new input clock even when the Worker stays mounted.
      rate: parked && (parked.runId !== previous.runId || verification.inPlace) ? 1 : previous.rate,
      targetStep: target.step, runId: actual?.runId ?? verification.run?.runId ?? null,
      verifiedThrough: actual && !parked ? previous.verifiedThrough : verification.verifiedThrough,
      parked: actual && Object.freeze({ ...actual }), reason: verification.reason });
  }

  async function positionReplay(input: ReplayPositionInput, signal?: AbortSignal, fast = bindings.checkpointSeekEnabled() === true) {
    signal?.throwIfAborted();
    if (summary?.id !== input.archiveId) return undefined;
    if (input.capture) {
      if (input.kind !== 'stop') throw new PlaytestArchiveError('busy', '请先结束录制，再定位回放');
      const receipt = await stopCaptureAtFrame({ ...input.capture, archiveId: input.archiveId },
        input.timeline === undefined ? undefined : { timeline: input.timeline, frameId: input.frameId }, signal);
      return receipt && { receipt, from: undefined, fromTimeline: undefined, stopReplayId: null };
    }

    const admittedPlayback = hostPlayback;
    return queueReplayControl(signal, async owner => {
      const source = summary;
      if (source?.id !== input.archiveId) return undefined;
      const live = hostPlayback;
      const playback = live ?? (admittedPlayback?.replayId === replayState?.replayId ? admittedPlayback : undefined);
      const stopReplayId = input.kind === 'stop' && replayState?.archiveId === source.id && replayState.timeline === input.timeline
        ? replayState.replayId : null;
      if (live && (live.archiveId !== source.id || live.timeline !== input.timeline)
        || input.replayId !== undefined && (input.kind === 'stop' ? input.replayId !== stopReplayId
          : playback?.archiveId !== source.id || playback.replayId !== input.replayId || playback.timeline !== input.timeline))
        throw new PlaytestArchiveError('not_ready', '指定的续播已不可用');
      if (live && input.kind === 'step' && input.runId !== undefined)
        throw new PlaytestArchiveError('not_ready', '指定的回放停帧已不可用');
      if (!live) requireIdlePlaytest(owner);

      const operation = signal ? AbortSignal.any([signal, owner.signal]) : owner.signal;
      // Validate explicit targets before interrupting a running playback.
      const exact = input.kind === 'seek' ? await readSeekTarget(source, input, operation) : undefined;
      if (input.kind === 'stop') clampPosition(source, input.timeline, 1);
      if (live) await waitForReplayPause(live, operation);
      const origin = currentPosition();
      const from = origin?.from;
      let target: PlaytestFrameSelector;
      if (exact) target = exact;
      else if (input.kind === 'step') {
        if (!from || origin?.timeline !== input.timeline || input.runId !== undefined &&
          (from.runId !== input.runId || input.step !== undefined && from.step !== input.step
            || input.frameId !== undefined && from.frameId !== input.frameId))
          throw new PlaytestArchiveError('not_ready', '指定的回放停帧已不可用');
        target = { timeline: input.timeline, step: clampPosition(source, input.timeline, from.step + input.delta) };
      } else target = { timeline: input.timeline, step: clampPosition(source, input.timeline, 1) };
      const receipt = await hostReplay(source.id, (current, replaySignal) =>
        parkReplay(current, target, input.kind, replaySignal, {
          origin, fast, captureFirstDraw: input.kind === 'seek' && input.captureFirstDraw,
          onPosition: result => reportPosition(result, playback),
        }), operation, owner, result => !!result.parked);
      if (!receipt) return undefined;
      return { receipt, from, fromTimeline: origin?.timeline, stopReplayId };
    });
  }

  async function seekFrame(input: PlaytestSeekReplayInput, signal?: AbortSignal) {
    const result = await positionReplay({ ...input, kind: 'seek' }, signal);
    if (!result?.receipt.target) return undefined;
    return { ...result.receipt, target: result.receipt.target, schema: 'godotai.playtest.replay-seek/1' as const,
      ...(input.replayId && { replayId: input.replayId }) };
  }

  async function scrubReplay(input: PlaytestScrubInput, signal?: AbortSignal, fast = bindings.checkpointSeekEnabled() === true) {
    signal?.throwIfAborted();
    const source = summary;
    if (source?.id !== input.archiveId) return undefined;
    if (input.capture || recording) throw new PlaytestArchiveError('busy', '请先结束录制，再拖动回放');
    const timeline = input.timeline;
    const step = clampPosition(source, timeline, Math.round(input.step));
    // A batch shares its final receipt, so a full replay must never join a checkpoint seek.
    if (scrubBatch?.archiveId !== source.id || scrubBatch.fast !== fast || scrubBatch.abort.signal.aborted) {
      const abort = new AbortController();
      const requests = new Set<{ timeline: string; step: number }>();
      const latest = () => Array.from(requests).at(-1);
      const admittedPlayback = hostPlayback;
      const done = queueReplayControl(abort.signal, async owner => {
        if (summary?.id !== source.id) return undefined;
        const live = hostPlayback;
        if (live) await waitForReplayPause(live, abort.signal);
        return hostReplay(source.id, async (current, operationSignal) => {
          for (let request = latest(); request; request = latest()) {
            const target = request;
            const canPublish = () => {
              const next = latest();
              return next?.timeline === target.timeline && next.step === target.step;
            };
            const result = await parkReplay(current, target, 'seek', operationSignal, {
              fast, canPublish, onPosition: result => {
                // Retire this batch before notifying subscribers that may enqueue another scrub.
                batch.published = true;
                if (scrubBatch === batch) scrubBatch = undefined;
                reportPosition(result, live ?? admittedPlayback);
              },
            });
            if (result.parked || canPublish()) return result;
          }
        }, abort.signal, owner, result => !!result?.parked);
      }).finally(() => { if (scrubBatch === batch) scrubBatch = undefined; });
      const batch: ScrubBatch = { archiveId: source.id, fast, abort, pending: requests, done, published: false };
      scrubBatch = batch;
    }
    const batch = scrubBatch;
    const request = { timeline, step };
    batch.pending.add(request);
    const result = await new Promise<PositionReceipt | undefined>((resolve, reject) => {
      const cancel = () => {
        if (batch.published) return;
        batch.pending.delete(request);
        if (!batch.pending.size) batch.abort.abort();
        else reject(new DOMException('操作已取消', 'AbortError'));
      };
      signal?.addEventListener('abort', cancel, { once: true });
      void batch.done.then(resolve, reject).finally(() => signal?.removeEventListener('abort', cancel));
    });
    if (!result?.target) return undefined;
    return { ...result, target: result.target, schema: 'godotai.playtest.replay-seek/1' as const };
  }

  async function stepReplay(input: PlaytestStepReplayInput, signal?: AbortSignal) {
    const result = await positionReplay({ ...input, kind: 'step' }, signal);
    if (!result) return undefined;
    const { receipt, from, fromTimeline } = result;
    if (!from || !receipt.target) throw new PlaytestArchiveError('not_ready', '指定的续播未停在已核验帧');
    const moved = !!receipt.parked && (fromTimeline !== receipt.timeline || from.step !== receipt.parked.step);
    return { ...receipt, target: receipt.target, schema: 'godotai.playtest.replay-step/1' as const, from, moved,
      ...(input.replayId && { replayId: input.replayId }) };
  }

  function expectReplayPosition(input: PlaytestResumeReplayInput) {
    const paused = pausedReplay();
    if (input.runId !== undefined && input.runId !== paused.run.runId || input.timeline !== paused.path
      || input.step !== undefined && input.step !== paused.step || input.frameId !== undefined && input.frameId !== paused.frameId)
      throw new PlaytestArchiveError('not_ready', '指定的回放停帧已不可用');
    return paused;
  }

  async function readRenderEvidence(input: PlaytestRenderEvidenceInput, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (summary?.id !== input.archiveId) return undefined;
    const paused = expectReplayPosition(input);
    const first = input.source === 'first-parked';
    const frozen = first ? paused.anchor.firstDraw : undefined;
    if (first && input.geometryHit !== undefined) throw new PlaytestArchiveError('invalid_identity', '首次停帧证据不接受事后指定的几何查询');
    if (first && !frozen) throw new PlaytestArchiveError('not_ready', '未能取得与已停帧状态同次绘制的证据');
    const probe = frozen ? structuredClone(frozen)
      : await captureParkedRender(paused, signal, { includeTree: true, geometryHit: input.geometryHit });
    const recorded = await archive().frameTarget(paused.archiveId, {
      timeline: paused.path, step: paused.step, frameId: paused.frameId,
    }, signal);
    signal?.throwIfAborted();
    if (expectReplayPosition(input).anchor !== paused.anchor)
      throw new PlaytestArchiveError('not_ready', '指定的回放停帧已不可用');
    const { buildKey, artifactId, releaseId } = paused.source.header;
    return { schema: 'godotai.playtest.render-evidence/1' as const, archiveId: paused.archiveId,
      timeline: paused.path, step: paused.step, frameId: paused.frameId, build: { buildKey, artifactId, releaseId }, ...probe,
      provenance: {
        store: 'recorded-frame' as const,
        render: first ? 'first-parked-draw' as const : 'current-parked-draw' as const,
        recordedClock: 'clock' in recorded.frame ? recorded.frame.clock : null,
        presentation: frozen ? { ...frozen.frame, geometryEpoch: frozen.image.geometry.epoch } : null,
      },
      recordedStore: recorded.frame.store,
    };
  }

  function compareRenderEvidence(input: PlaytestRenderEvidenceInput, signal?: AbortSignal) {
    return hostReplay(input.archiveId, async (source, operationSignal) => {
      const paused = expectReplayPosition(input);
      const { anchor, run: mountedRun, owner: mountedOwner, path: timeline, step, frameId } = paused;
      const frozen = input.source === 'first-parked' ? anchor.firstDraw : undefined;
      if (input.source === 'first-parked' && !frozen)
        throw new PlaytestArchiveError('not_ready', '未能取得首次停帧证据');
      const item = source.paths.find(path => path.id === timeline);
      if (!item) throw new PlaytestArchiveError('frame_unavailable', '指定帧不在所选时间线');

      async function sampleScene(run: PlaytestRun, owner: PlaytestSession, signal: AbortSignal) {
        const fallbackViewport = run.viewport();
        const probe = await run.probe({ screenshot: false, tree: playtestSceneTree, props: source.header.contract.probes }, signal);
        const state = await owner.send('describe');
        if (!probe.ok || probe.result.mode !== 'state' || probe.result.run.runId !== run.runId
          || probe.result.run.workerId !== run.identity.workerId || probe.result.releaseId !== source.header.releaseId
          || state.mode !== 'parked' || state.step !== step)
          throw new PlaytestArchiveError('not_ready', '无法读取指定停帧的场景');
        if (probe.result.viewport) return { ...probe.result, viewport: probe.result.viewport };
        // Historical preview workers returned scene samples without geometry.
        const currentViewport = run.viewport();
        if (!fallbackViewport || !currentViewport || fallbackViewport.width !== currentViewport.width
          || fallbackViewport.height !== currentViewport.height || fallbackViewport.dpr !== currentViewport.dpr)
          throw new PlaytestArchiveError('not_ready', '采样期间的视口已改变');
        return { ...probe.result, viewport: fallbackViewport };
      }

      const mounted = frozen ? { ...frozen, viewport: frozen.image.geometry } : await sampleScene(mountedRun, mountedOwner, operationSignal);
      const { width, height } = mounted.viewport;
      let firstDraw: Promise<RenderedProbe | undefined> | undefined;
      const remounted = await withIsolatedSource(source, item, anchor, operationSignal, async (run, owner, signal) => {
        if (!frozen) return sampleScene(run, owner, signal);
        const draw = await firstDraw;
        signal.throwIfAborted();
        if (!draw) throw new PlaytestArchiveError('not_ready', '未能取得隔离重放的首次停帧证据');
        return { ...draw, viewport: draw.image.geometry };
      }, {
        viewport: { width, height },
        beforePark: frozen ? (run, signal) => { firstDraw = captureFirstParkedDraw(source, run, step, signal); } : undefined,
      });
      if (expectReplayPosition(input).anchor !== anchor)
        throw new PlaytestArchiveError('not_ready', '指定的回放停帧已不可用');
      await readTarget(source, { timeline, step, frameId }, operationSignal);
      const { buildKey, artifactId, releaseId } = source.header;
      return { schema: 'godotai.playtest.render-comparison/1' as const, archiveId: source.id, timeline,
        step, frameId, build: { buildKey, artifactId, releaseId }, runId: mounted.run.runId,
        remountedRunId: remounted.run.runId, treeDepth: playtestSceneTree.depth, ...comparePlaytestRender(mounted, remounted, !!frozen) };
    }, signal);
  }

  function playbackReceipt({ position, verification, recovery, initialPause }: ReplayResult) {
    const final = recovery ?? verification;
    return { parked: replayParked(position, final), paused: final.phase === 'pause' && (!!position || !!initialPause),
      verification, ...(recovery && { recovery }) };
  }

  function playbackState(previous: PlaytestReplayState, receipt: ReturnType<typeof playbackReceipt>): PlaytestReplayState {
    const verification = receipt.recovery ?? receipt.verification;
    return { ...previous, status: receipt.paused ? 'paused' : receipt.parked ? 'ended' : 'failed',
      runId: verification.run?.runId ?? previous.runId, verifiedThrough: verification.verifiedThrough,
      parked: receipt.parked && Object.freeze({ ...receipt.parked }), reason: verification.reason };
  }

  async function resumeReplay(input: PlaytestResumeReplayInput, signal?: AbortSignal) {
    if (summary?.id !== input.archiveId) return undefined;
    const position = { ...input };
    return queueReplayControl(signal, (owner, release) => startReplay(position, owner, release, signal));
  }

  async function startReplay(input: PlaytestResumeReplayInput, owner: AbortController, release: () => void,
    signal?: AbortSignal, initial?: ViewDraw) {
    const operation = hostReplay(input.archiveId, async (source, operationSignal) => {
      // A read-only initial draw is not an executable host position.
      const paused = initial ? undefined : expectReplayPosition(input);
      const target = paused ? await resumeTarget(paused, operationSignal) : await initialReplayTarget(source, initial!, operationSignal);
      operationSignal.throwIfAborted();
      if (paused) expectReplayPosition(input);
      else if (initial !== confirmedView()) throw Error('初始画面已切换');
      if (target.source !== summary) throw new PlaytestArchiveError('not_ready', '当前归档已切换');
      const { step, path, frameId } = paused ?? initial!;
      const runId = active!.runId;
      const rateSupported = isPlaytestReplayRate(target.driver.playbackRate);
      let rate = input.rate ?? 1;
      if (!rateSupported && rate !== 1) throw new PlaytestArchiveError('unsupported', '归档中的回放驱动仅支持 1×');
      const replayId = crypto.randomUUID(), pause = new AbortController();
      const current = () => replayState?.replayId === replayId && summary?.id === source.id ? replayState : null;
      const report = (change: ReplayProgress) => {
        const previous = current();
        if (!previous) return;
        const status = pause.signal.aborted ? 'pausing' : change.status ?? previous.status;
        const runId = change.runId === undefined ? previous.runId : change.runId;
        const playbackRate = change.rate ?? previous.rate;
        let verifiedThrough = previous.verifiedThrough;
        if (change.verifiedThrough === null) verifiedThrough = null;
        else if (change.verifiedThrough !== undefined && Number.isSafeInteger(change.verifiedThrough)
          && change.verifiedThrough >= 0 && change.verifiedThrough <= target.end.step)
          verifiedThrough = Math.max(verifiedThrough ?? 0, change.verifiedThrough);
        if (previous.status !== status || previous.runId !== runId || previous.verifiedThrough !== verifiedThrough || previous.rate !== playbackRate)
          publishReplayState({ ...previous, status, runId, verifiedThrough, rate: playbackRate });
      };
      let rateOwner: PlaytestSession | undefined;
      let changingRate = false;
      const applyRate = async (owner: PlaytestSession, next: number) => {
        const receipt = await owner.send('set-replay-rate', { rate: next });
        if (receipt.playbackRate !== next) throw new PlaytestArchiveError('not_ready', '回放倍率未确认');
      };
      const rateControl = rateSupported ? {
        async bind(owner: PlaytestSession) {
          await applyRate(owner, rate);
          rateOwner = owner;
        },
        release(owner: PlaytestSession) {
          if (rateOwner === owner) rateOwner = undefined;
        },
      } : undefined;
      const control = { signal: pause.signal, from: step, report, rate: rateControl, realTime: !!initial,
        initial: initial && { step: 0, frameId: initial.frameId } };
      const done = Promise.resolve().then(() => {
        if (paused) return resumeArchive(paused, target, operationSignal, control);
        dialog.close();
        return seekArchive(target.source, target.item, target.end, operationSignal, 'resume', control);
      });
      const playback: HostPlayback = { archiveId: source.id, replayId, timeline: path, pause, done, report,
        waitForRelease: async () => { await operation.catch(() => {}); },
        async changeRate(next: number) {
          if (!rateSupported) {
            if (next === 1) return;
            throw new PlaytestArchiveError('unsupported', '归档中的回放驱动仅支持 1×');
          }
          const owner = rateOwner;
          if (!owner || owner !== session || pause.signal.aborted || operationSignal.aborted)
            throw new PlaytestArchiveError('not_ready', '当前回放无法调整倍率');
          if (changingRate) throw new PlaytestArchiveError('busy', '正在调整回放倍率');
          if (next === rate) return;
          changingRate = true;
          try {
            await applyRate(owner, next);
            if (rateOwner !== owner || session !== owner || hostPlayback?.replayId !== replayId)
              throw new PlaytestArchiveError('not_ready', '回放已切换或结束');
            rate = next;
            report({ rate });
          } finally { changingRate = false; }
        },
      };
      hostPlayback = playback;
      publishReplayState({ archiveId: source.id, replayId, timeline: path, runId,
        status: 'preparing', fromStep: step, targetStep: target.end.step, verifiedThrough: step, rate, rateSupported, parked: null });
      // The next control can now address this playback while its result is still pending.
      release();
      let terminal: PlaytestReplayState | undefined;
      try {
        const replay = await done;
        operationSignal.throwIfAborted();
        const receipt = playbackReceipt(replay);
        const previous = current();
        if (previous) terminal = playbackState(previous, receipt);
        return { schema: 'godotai.playtest.replay-resume/1' as const, archiveId: source.id, replayId, timeline: path,
          from: { step, frameId, runId },
          target: { step: target.end.step, frameId: target.end.frameId }, rate, ...receipt };
      } catch (error) {
        const previous = current();
        const cancelled = operationSignal.aborted;
        if (previous) terminal = { ...previous, status: cancelled ? 'cancelled' : 'failed', reason: cancelled ? 'cancelled' : operationError(error) };
        throw error;
      } finally {
        if (hostPlayback === playback) hostPlayback = undefined;
        if (terminal && current()) publishReplayState(terminal);
      }
    }, signal, owner);
    return operation;
  }

  async function setReplayRate({ archiveId, replayId, rate }: { archiveId: string; replayId: string; rate: number }) {
    if (summary?.id !== archiveId) return undefined;
    const playback = hostPlayback;
    if (!playback || playback.archiveId !== archiveId || playback.replayId !== replayId)
      throw new PlaytestArchiveError('not_ready', '指定的续播已不可用');
    await playback.changeRate(rate);
    return { archiveId, replayId, rate };
  }

  function requestReplayPause(playback: HostPlayback) {
    playback.pause.abort();
    playback.report({ status: 'pausing' });
  }

  async function waitForReplayPause(playback: HostPlayback, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (hostPlayback === playback) requestReplayPause(playback);
    await playback.waitForRelease();
    signal?.throwIfAborted();
  }

  async function pauseReplay({ archiveId, replayId }: { archiveId: string; replayId: string }, signal?: AbortSignal) {
    if (summary?.id !== archiveId) return undefined;
    const playback = hostPlayback;
    if (!playback || playback.archiveId !== archiveId || playback.replayId !== replayId)
      throw new PlaytestArchiveError('not_ready', '指定的续播已不可用');
    return queueReplayControl(signal, async () => {
      if (summary?.id !== archiveId || replayState?.replayId !== replayId)
        throw new PlaytestArchiveError('not_ready', '指定的续播已不可用');
      if (hostPlayback === playback) requestReplayPause(playback);
      const replay = await playback.done;
      await playback.waitForRelease();
      const position = playback.position;
      return { schema: 'godotai.playtest.replay-pause/1' as const, archiveId, replayId, timeline: playback.timeline,
        ...(position?.verification ? { parked: position.parked, paused: Boolean(position.parked), verification: position.verification }
          : playbackReceipt(replay)) };
    });
  }

  async function stopReplay(input: PlaytestStopReplayInput, signal?: AbortSignal) {
    const result = await positionReplay({ ...input, kind: 'stop' }, signal);
    return result && { ...result.receipt, schema: 'godotai.playtest.replay-stop/1' as const,
      ...(input.capture === undefined && { replayId: result.stopReplayId }) };
  }

  async function continueFromFrame(input: PlaytestContinuationInput, signal?: AbortSignal) {
    const source = summary;
    if (!source || source.id !== input.archiveId) return undefined;
    requireIdlePlaytest();
    if (liveSharing) throw new PlaytestArchiveError('busy', '请先完成当前试玩分享');
    return performOperation('playtest-host-continue', async operationSignal => {
      const { tickRate } = source.header.contract;
      const window = input.retentionSeconds === undefined ? defaultContinuationWindow(source) : input.retentionSeconds * tickRate;
      const cancelled = () => new DOMException('操作已取消', 'AbortError');
      let resolveFirstWrite!: (receipt: FirstContinuationWrite) => void;
      const firstWrite = new Promise<FirstContinuationWrite>(resolve => { resolveFirstWrite = resolve; });
      const { target, current, run, recovery } = await (async () => {
        try {
          operationSignal.throwIfAborted();
          if (source.header.clip) throw new PlaytestArchiveError('clip_read_only', '接管需要打开片段的源归档');
          const target = await readTarget(source, input, operationSignal, true);
          if (!target.step && input.mode !== 'fork')
            throw new PlaytestArchiveError('not_ready', '第 0 步仅允许新建分支');
          const head = source.paths.find(item => item.id === target.timeline)!;
          const replace = input.mode === 'replace' ? await archive().continuationExpectation(source.id, target, operationSignal) : undefined;
          const capture = await startTakeover(source, head, target, operationSignal,
            { replace, window, onFirstWrite: resolveFirstWrite, checkpointPolicy: input.checkpointPolicy });
          return { ...capture, target };
        } catch (error) {
          if (operationSignal.aborted) throw cancelled();
          throw error;
        }
      })();
      const cancel = () => {
        // Once input is admitted, wait for the archive's write result even if the caller aborts.
        if (current.receivedThrough !== target.step) return;
        void current.end('takeover-cancelled');
        if (active === run) void stopPreview().catch(error => label(operationError(error)));
      };
      operationSignal.addEventListener('abort', cancel, { once: true });
      if (operationSignal.aborted) cancel();
      try {
        const receipt = await Promise.race([firstWrite, current.result.then(result => {
          if (result.reason === 'write-unconfirmed')
            throw new PlaytestWriteUnconfirmedError('归档写入结果待确认');
          if (result.reason === 'write-conflict')
            throw new PlaytestArchiveError('not_ready', result.error ?? '归档状态已变更，请重新定位接管');
          if (result.reason === 'takeover-cancelled') throw cancelled();
          throw new PlaytestArchiveError('not_ready', '未取得首帧提交回执 · ' + result.reason);
        })]);
        return { schema: 'godotai.playtest.continuation/1' as const, archiveId: source.id, runId: receipt.runId,
          source: { timeline: target.timeline, step: target.step, ...(target.frameId === undefined ? {} : { frameId: target.frameId }) },
          mode: input.mode, recovery, timeline: receipt.path, keptBranch: receipt.path !== target.timeline, retentionSeconds: window / tickRate,
          range: { first: receipt.visibleStart ?? receipt.retainedFrom, last: receipt.through } };
      } finally { operationSignal.removeEventListener('abort', cancel); }
    }, signal);
  }

  function expectCapture({ runId, captureId: requestedCaptureId }: PlaytestCaptureIdentity) {
    const target = recordingTarget, owner = recordingOwner;
    if (!target || !recording || !owner || owner !== session || active?.runId !== runId || captureId !== requestedCaptureId)
      throw new PlaytestArchiveError('not_ready', '指定的试玩录制已不可用');
    return { target, owner, current: recording };
  }

  async function getCaptureState(input: PlaytestCaptureIdentity, signal?: AbortSignal): Promise<PlaytestCaptureState | undefined> {
    const { archiveId, runId, captureId } = input;
    signal?.throwIfAborted();
    if (summary?.id !== archiveId) return undefined;
    const { target, owner, current } = expectCapture(input);
    if (current.stopping) throw new PlaytestArchiveError('not_ready', '指定的试玩录制正在结束');
    let reply: PlaytestSessionEvent;
    try { reply = await owner.send('capture-state', { captureId }); }
    catch (error) {
      if (operationError(error) === 'unsupported-command')
        throw new PlaytestArchiveError('unsupported', '当前录制驱动不支持读取录制状态');
      throw new PlaytestArchiveError('not_ready', '录制状态未确认');
    }
    signal?.throwIfAborted();
    expectCapture(input);
    if (current.stopping) throw new PlaytestArchiveError('not_ready', '指定的试玩录制正在结束');
    const { step, captureStatus: status, pendingEventCount } = reply;
    if (reply.command !== 'capture-state' || reply.captureId !== captureId
      || !status || !['waiting-input', 'recording', 'pausing', 'paused'].includes(status)
      || typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0
      || typeof pendingEventCount !== 'number' || !Number.isSafeInteger(pendingEventCount) || pendingEventCount < 0)
      throw new PlaytestArchiveError('not_ready', '录制状态回执无效');
    const committedThrough = current.writtenThrough;
    const timeline = committedThrough < target.firstCaptureStep ? target.parent?.path ?? target.path() : target.path();
    return { schema: 'godotai.playtest.capture-state/1' as const, archiveId, runId, captureId, timeline: timeline ?? null,
      status, liveAdvancing: status === 'recording', step, receivedThrough: current.receivedThrough, committedThrough, pendingEventCount };
  }

  async function subscribeCapture(input: PlaytestCaptureIdentity, notify: PlaytestCaptureObserver, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (summary?.id !== input.archiveId) return undefined;
    const { current } = expectCapture(input);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let querying = true;
    let dirty = false;
    let active = true;
    let last: string | undefined;
    const deliver = (state: PlaytestCaptureState | null) => {
      if (!active) return;
      const encoded = JSON.stringify(state);
      if (encoded === last) return;
      last = encoded;
      try { notify(state && Object.freeze(state)); } catch { /* An observer cannot interrupt recording. */ }
    };
    const unsubscribe = () => {
      active = false;
      clearTimeout(timer);
      captureObservers.delete(observer);
      signal?.removeEventListener('abort', unsubscribe);
    };
    const observer = {
      current,
      refresh() {
        dirty = true;
        if (!active || querying || timer !== undefined) return;
        timer = setTimeout(async () => {
          timer = undefined;
          querying = true;
          dirty = false;
          try {
            const state = await getCaptureState(input, signal);
            if (state) deliver(state);
          } catch { /* A later event can confirm the state. */ }
          finally {
            querying = false;
            if (dirty) observer.refresh();
          }
        }, 40);
      },
      finish() { deliver(null); unsubscribe(); },
    };
    captureObservers.add(observer);
    signal?.addEventListener('abort', unsubscribe, { once: true });
    try {
      const state = await getCaptureState(input, signal);
      if (!state) { unsubscribe(); return undefined; }
      deliver(state);
      return { unsubscribe };
    } catch (error) {
      unsubscribe();
      throw error;
    } finally {
      querying = false;
      if (dirty) observer.refresh();
    }
  }

  async function controlCapture(input: PlaytestCaptureIdentity, paused: boolean, signal?: AbortSignal) {
    const { archiveId, runId, captureId } = input;
    if (summary?.id !== archiveId) return undefined;
    if (pending || liveSharing || replayControlOwner)
      throw new PlaytestArchiveError('busy', '请先完成当前试玩操作');
    const { target, owner, current } = expectCapture(input);
    return performOperation('playtest-host-capture-control', async operationSignal => {
      const checkCancellation = () => {
        if (operationSignal.aborted) throw new DOMException('操作已取消', 'AbortError');
      };
      checkCancellation();
      const driver = await owner.send('describe').finally(checkCancellation);
      if (driver.capturePause !== true) throw new PlaytestArchiveError('unsupported', '当前录制驱动不支持暂停和恢复');
      expectCapture(input);
      if (current.stopping) throw new PlaytestArchiveError('not_ready', '指定的试玩录制正在结束');
      const command = paused ? 'pause-capture' : 'resume-capture';
      let reply: PlaytestSessionEvent;
      try { reply = await owner.send(command, { captureId }); }
      catch (error) {
        const reason = operationError(error);
        if (reason === 'capture-pause-pending' || reason === 'step-settling')
          throw new PlaytestArchiveError('busy', '请等待当前录制停稳');
        target.paused = undefined;
        throw new PlaytestArchiveError('not_ready', '录制暂停或恢复未确认，请重试');
      }
      expectCapture(input);
      const { step } = reply;
      if (reply.command !== command || reply.captureId !== captureId || reply.capturePaused !== paused
        || typeof step !== 'number' || !Number.isSafeInteger(step) || step < 0) {
        target.paused = undefined;
        throw new PlaytestArchiveError('not_ready', '录制暂停或恢复回执无效');
      }
      target.paused = paused;
      if (paused && (current.receivedThrough !== step || !await current.waitForCommit(step)))
        throw new PlaytestWriteUnconfirmedError('暂停帧的写入未确认');
      expectCapture(input);
      label(paused ? '录制已暂停 · 第 ' + step + ' 步' : '正在录制。');
      return { schema: 'godotai.playtest.capture-control/1' as const, archiveId, runId, captureId, paused, step,
        ...(paused && { committedThrough: step }) };
    }, signal);
  }

  async function captureInputFrame(input: PlaytestCaptureIdentity, advance: PlaytestStepRequest, signal?: AbortSignal) {
    if (summary?.id !== input.archiveId) return undefined;
    if (!summary.header.contract.inputFrames) throw new PlaytestArchiveError('unsupported', '当前项目未启用独立输入帧');
    if (pending || liveSharing || replayControlOwner)
      throw new PlaytestArchiveError('busy', '请先完成当前试玩操作');
    return performOperation('playtest-host-input-frame', async operationSignal => {
      const { owner, current, target } = expectCapture(input);
      operationSignal.throwIfAborted();
      if (!target.paused || current.stopping) throw new PlaytestArchiveError('not_ready', '请先暂停当前录制');
      const reply = await owner.send('capture-input-frame', { captureId: input.captureId, advance });
      const step = reply.step;
      if (reply.captureId !== input.captureId || typeof step !== 'number' || !Number.isSafeInteger(step)
        || step < 1 || current.receivedThrough !== step || !await current.waitForCommit(step))
        throw new PlaytestWriteUnconfirmedError('独立输入帧的写入未确认');
      return { ...input, step, committedThrough: step, paused: true as const };
    }, signal);
  }

  async function writeStorage(input: PlaytestCaptureIdentity, changes: NonNullable<PlaytestStepRequest['storage']>, signal?: AbortSignal) {
    const source = summary;
    if (source?.id !== input.archiveId) return undefined;
    if (!source.header.contract.scopedStorage || !source.header.contract.inputFrames)
      throw new PlaytestArchiveError('unsupported', '当前项目未启用独立分域存档');
    if (pending || liveSharing || replayControlOwner)
      throw new PlaytestArchiveError('busy', '请先完成当前试玩操作');
    const { owner, target } = expectCapture(input);
    const driver = await owner.send('describe');
    signal?.throwIfAborted();
    if (driver.captureStorage !== true) {
      if (target.paused) return captureInputFrame(input, { steps: 1, inputOnly: true, storage: changes }, signal);
      throw new PlaytestArchiveError('unsupported', '当前录制驱动需要暂停后才能写入存档');
    }
    return performOperation('playtest-host-storage-write', async operationSignal => {
      const capture = expectCapture(input);
      if (capture.owner !== owner || capture.current.stopping) throw new PlaytestArchiveError('not_ready', '当前录制已切换');
      operationSignal.throwIfAborted();
      const reply = await owner.send('capture-storage', { captureId: input.captureId, changes });
      const step = reply.step;
      if (reply.captureId !== input.captureId || typeof step !== 'number' || !Number.isSafeInteger(step)
        || step < 1 || capture.current.receivedThrough < step || !await capture.current.waitForCommit(step))
        throw new PlaytestWriteUnconfirmedError('存档写入未确认');
      return { ...input, step, committedThrough: step, paused: reply.capturePaused === true };
    }, signal);
  }

  async function readStorage(input: { archiveId: string; runId: string; scope: string; key?: string }, signal?: AbortSignal) {
    if (summary?.id !== input.archiveId) return undefined;
    if (!summary.header.contract.scopedStorage) throw new PlaytestArchiveError('unsupported', '当前项目未启用分域存档');
    const owner = session;
    if (!owner || active?.runId !== input.runId || (!recordingTarget && !parked))
      throw new PlaytestArchiveError('not_ready', '请在录制或回放停帧时读取存档');
    const current = recording, target = recordingTarget;
    if (target && current && !target.paused) {
      const step = current.writtenThrough;
      const timeline = step < target.firstCaptureStep ? target.parent?.path ?? target.path() : target.path();
      if (!timeline) throw new PlaytestArchiveError('not_ready', '当前录制时间线尚未提交');
      const { frame } = await archive().frameTarget(input.archiveId, { timeline, step }, signal);
      if (recording !== current || session !== owner || active?.runId !== input.runId)
        throw new PlaytestArchiveError('not_ready', '当前录制已切换');
      const storage = frame.storage ?? {};
      const values = Object.hasOwn(storage, input.scope) ? storage[input.scope] as typeof storage : {};
      if (input.key === undefined) return { ...input, step, keys: Object.keys(values).sort() };
      const found = Object.hasOwn(values, input.key);
      return { ...input, step, found, ...(found && { value: values[input.key] }) };
    }
    signal?.throwIfAborted();
    const result = await owner.send('read-storage', { scope: input.scope, ...(input.key === undefined ? {} : { key: input.key }) });
    signal?.throwIfAborted();
    if (session !== owner || active?.runId !== input.runId) throw new PlaytestArchiveError('not_ready', '试玩预览已切换');
    return { ...input, step: result.step, ...(input.key === undefined ? { keys: result.keys } : {
      found: result.found, ...(result.found ? { value: result.value } : {}),
    }) };
  }

  async function commitCapture(target: RecordingTarget, runId: string, stopped?: Pick<PlaytestSessionEvent, 'step'>) {
    label('正在写入剩余录制帧…');
    const finished = await finishRecording('complete', stopped) ?? (stopped ? await target.finished : undefined);
    if (!finished) throw new PlaytestArchiveError('not_ready', '指定预览已结束录制');
    const { archive: source, result } = finished;
    const { committedThrough, reason } = result;
    const emptyBranch = target.parent && committedThrough < target.firstCaptureStep ? target.parent : undefined;
    const item = source?.paths.find(path => path.id === (emptyBranch?.path ?? target.path()));
    if (!source || !item || reason === 'write-unconfirmed' || reason === 'write-conflict'
      || reason === 'finalize-failed' || result.publicationError || result.finalizationError
      || !emptyBranch && (item.through !== committedThrough || item.state !== reason)) {
      if (active?.runId === runId) await stopPreview().catch(() => {});
      throw new PlaytestWriteUnconfirmedError('归档最终写入或时间线状态待确认');
    }
    return { source, result, item, emptyBranch, range: { first: firstVisibleStep(source, item.id), last: item.through } };
  }

  async function closeCaptureForReplay(input: PlaytestCaptureIdentity, operationSignal: AbortSignal,
    at?: { timeline: string; frameId: string }) {
    const { archiveId, runId } = input;
    const { target, owner } = expectCapture(input);
    let selected: FrameAnchor | undefined;
    try {
      operationSignal.throwIfAborted();
      if (at) {
        const path = target.hasCommitted ? target.path() : target.parent?.path;
        if (at.timeline !== path) throw new PlaytestArchiveError('frame_unavailable', '指定帧不属于当前录制路线');
        const frame = await archive().captureFrame(archiveId, at, operationSignal);
        if (!frame.step || frame.step > target.committedThrough || frame.frameId !== at.frameId)
          throw new PlaytestArchiveError('frame_unavailable', '请选择当前录制已提交的帧');
        selected = { step: frame.step, frameId: frame.frameId };
      }
      const current = await archive().summary();
      if (current.id !== archiveId || summary?.id !== archiveId) throw new PlaytestArchiveError('not_ready', '当前归档已切换');
      const driver = await owner.send('describe');
      if (driver.captureSeek !== true) throw new PlaytestArchiveError('unsupported', '当前录制驱动不支持安全定位');
      expectCapture(input);
      if (recording?.stopping) throw new PlaytestArchiveError('not_ready', '指定的试玩录制正在结束');
      operationSignal.throwIfAborted();
    } catch (error) {
      if (operationSignal.aborted) throw new DOMException('操作已取消', 'AbortError');
      throw error;
    }

    let stopped: PlaytestSessionEvent;
    try {
      stopped = await owner.endCapture(input.captureId, expectCapture(input).current, true);
      expectCapture(input);
    } catch (error) {
      const reason = error instanceof PlaytestCommandRejected ? error.message : '';
      if (reason === 'capture-input-pending' || reason === 'step-settling') {
        const state = await getCaptureState(input).catch(() => undefined);
        const hint = state?.status === 'paused' ? '请先恢复录制，再重试'
          : state?.status === 'waiting-input' && target.parent ? '请继续操作，或取消接管并返回原帧'
            : '请等待当前录制消费已接收的输入后重试';
        throw new PlaytestArchiveError('busy', '录制尚未结束 · ' + hint);
      }
      if (reason === 'capture-not-active') throw new PlaytestArchiveError('not_ready', '指定的试玩录制已不可用');
      // The stop could have run. Drain accepted writes, but do not let the
      // recorder's stopSource callback send a second end-recording command.
      if (recording && recordingTarget === target && recordingOwner === owner && captureId === input.captureId) {
        target.runtimeStopped = true;
        await recording.end('runtime-unconfirmed');
        await target.finished;
        if (session === owner) await stopPreview().catch(() => {});
      }
      throw new PlaytestWriteUnconfirmedError('停录回执未确认 · 已确认至第 ' + target.committedThrough + ' 步，请从归档重新定位', { cause: error });
    }

    // The driver has closed this capture. Confirm its writes and report the outcome even after caller cancellation.
    const closed = await commitCapture(target, runId, stopped);
    const { result } = closed;
    if (result.reason !== 'complete' || result.acceptedThrough !== stopped.step || result.committedThrough !== stopped.step
      || result.publishedThrough !== stopped.step) {
      if (session === owner) await stopPreview().catch(() => {});
      throw new PlaytestWriteUnconfirmedError('录制写入或发布未确认 · 已写至第 ' + result.committedThrough + ' 步');
    }
    return { ...closed, selected };
  }

  async function stopCaptureAtFrame(input: PlaytestCaptureIdentity, at?: { timeline: string; frameId: string },
    signal?: AbortSignal, delta?: -1 | 1): Promise<PositionReceipt | undefined> {
    const { archiveId, runId } = input;
    if (delta !== undefined && at) throw new PlaytestArchiveError('not_ready', '不能同时指定帧和单步方向');
    if (summary?.id !== archiveId) return undefined;
    if (pending || liveSharing) throw new PlaytestArchiveError('busy', '请先完成当前试玩操作');
    return performOperation('playtest-replay-seek-capture', async operationSignal => {
      const { source, item, range, result, selected } = await closeCaptureForReplay(input, operationSignal, at);
      const capture = { ...input, timeline: item.id, range, recording: result };
      const receipt = { archiveId, timeline: item.id, target: null, parked: null, verification: null, capture };
      if (!result.committedThrough) {
        if (active?.runId === runId) await stopPreview();
        return receipt;
      }
      // The first write can create a branch. Resolve the same frame on the route actually saved.
      const target = selected ?? { step: clampPosition(source, item.id,
        delta === undefined ? 1 : result.committedThrough + delta) };
      try {
        const position = await parkReplay(source, { timeline: item.id, ...target }, 'stop', new AbortController().signal,
          delta !== undefined && panelCheckpointSeek(source, item.id) ? { fast: true, onPosition: reportPosition } : undefined);
        return { ...position, capture, ...(!position.parked && { parkingError: position.verification?.reason ?? '未能恢复指定帧' }) };
      } catch (error) {
        if (active?.runId === runId) await stopPreview().catch(() => {});
        label('录制已写入 · ' + operationError(error));
        return { ...receipt, target, parkingError: operationError(error) };
      }
    }, signal);
  }

  async function finishCapture(input: PlaytestCaptureIdentity, signal?: AbortSignal) {
    const { archiveId, runId, captureId: requestedCaptureId } = input;
    if (summary?.id !== archiveId) return undefined;
    if (pending) throw new PlaytestArchiveError('busy', '请先完成当前试玩操作');
    const { target } = expectCapture(input);
    return performOperation('playtest-host-finish', async operationSignal => {
      if (operationSignal.aborted) throw new DOMException('操作已取消', 'AbortError');
      const { source, result, item, emptyBranch, range } = await commitCapture(target, runId);
      const { committedThrough } = result;

      // The owned capture is already closed. Finish restoring the committed frame even if the caller aborts.
      const replaySignal = new AbortController().signal;
      let position: ReplayPark | null = null;
      let parkingError: string | undefined;
      try {
        if (committedThrough > 0) {
          const anchor = await readTarget(source, { timeline: item.id, step: committedThrough, frameId: emptyBranch?.frameId }, replaySignal);
          if (!isParkedAt(source, item.id, anchor)) {
            const ready = source.header.contract.checkpointTakeover
              ? !!(await restoreArchive(source, item, anchor, replaySignal)).position
              : !!(await seekArchive(source, item, anchor, replaySignal)).position;
            if (!ready) throw Error('无法恢复最后提交的录制帧');
          }
          if (!active || !isParkedAt(source, item.id, anchor)) throw Error('停帧预览已失效');
          position = { step: anchor.step, ...(anchor.frameId === undefined ? {} : { frameId: anchor.frameId }), runId: active.runId,
            ...(parked?.positionId && { positionId: parked.positionId }) };
          label('录制结束 · 已停在第 ' + anchor.step + ' 步');
        } else if (active?.runId === runId) await stopPreview();
      } catch (error) {
        if (active?.runId === runId) await stopPreview().catch(() => {});
        parkingError = operationError(error);
        label('录制已写入 · 无法停在最后提交的帧');
      }
      return { schema: 'godotai.playtest.capture-finish/1' as const, archiveId, runId, captureId: requestedCaptureId, timeline: item.id,
        range, recording: result, parked: position,
        ...(parkingError === undefined ? {} : { parkingError }) };
    }, signal);
  }

  function clipAddress(address: PlaytestClipAddress): PlaytestClipAddress {
    return address.step === undefined ? { frameId: address.frameId } : { step: address.step, frameId: address.frameId };
  }

  async function exportFullArchive(archiveId: string, signal?: AbortSignal) {
    if (recording) {
      const snapshot = await shareRecording(archiveId, selection => archive().exportLiveSnapshot(archiveId, selection, signal));
      return snapshot && { schema: 'godotai.playtest.archive-export/1' as const, archiveId, ...snapshot };
    }
    return hostReplay(archiveId, async (source, operationSignal) => {
      const snapshot = await archive().exportSnapshot(source.id, exportPlayhead(), operationSignal);
      return { schema: 'godotai.playtest.archive-export/1' as const, archiveId: source.id, ...snapshot };
    }, signal);
  }

  async function forkFromCurrentFrame(input: { archiveId: string; timeline: string; step: number; frameId: string;
    runId: string; positionId?: number; name?: string; expectedRevision?: string }, signal?: AbortSignal, retentionSteps?: number) {
    const { archiveId, timeline, step, frameId, runId, positionId = 0, name, expectedRevision } = input;
    return hostReplay(archiveId, async (source, operationSignal) => {
      const { anchor, owner, run, checkpoint } = pausedReplay();
      const window = retentionSteps ?? defaultContinuationWindow(source);
      checkContinuationWindow(source, window);
      if (viewing || liveSharing || source.header.clip || step < 1 || !frameId || run.runId !== runId || positionId !== anchor.positionId
        || !isParkedAt(source, timeline, { step, frameId })
        || checkpoint !== undefined && !source.header.contract.checkpointTakeover)
        throw new PlaytestArchiveError('not_ready', '当前停帧不可接管，请先完整回放或恢复到目标帧');
      await readTarget(source, { timeline, step, frameId }, operationSignal);
      const status = await owner.send('describe');
      if (status.recording !== 'eligible' || status.mode !== 'parked' || status.step !== step || status.pendingPosition !== undefined
        || (status.positionId ?? 0) !== positionId || owner.replaySourceEnd === undefined || owner.replaySourceEnd < step
        || step >= (status.rollingCapture && (window || retainedStart(source, timeline) || isStrictRolling(source.header))
          ? Number.MAX_SAFE_INTEGER : MAX_PLAYTEST_STEPS))
        throw new PlaytestArchiveError('not_ready', '停帧驱动尚未就绪');
      const compareCommits = requireTakeoverValidation(source, status);
      const verified = await owner.send('verify-parked-fork', { step, positionId, ...(compareCommits && { compareCommits }) });
      operationSignal.throwIfAborted();
      if (verified.command !== 'verify-parked-fork' || verified.mode !== 'parked' || verified.step !== step
        || !confirmsPlaytestPosition(status, verified) || owner !== session || active !== run
        || parked !== anchor || summary !== source)
        throw new PlaytestArchiveError('not_ready', '回放停帧已改变');
      // Don't abandon a dispatched write if the panel closes while SQLite commits.
      const state = await archive().createAndCheckoutBranch(archiveId, name, { timeline, step, frameId, expectedRevision, parked: true });
      const next = state.head.timeline;
      const published = { ...state, archiveId, runId };
      if (summary?.id !== archiveId) return { ...published, ready: false, reason: '归档已切换' };
      const updated = { ...source, paths: state.branches, activeTimeline: next, revision: state.revision };
      update(updated, next);
      if (replayState) publishReplayState(null);
      if (owner !== session || active !== run || parked !== anchor) return { ...published, ready: false, reason: '预览已停止' };
      parked = { ...anchor, path: next, end: { step, frameId } };
      try {
        operationSignal.throwIfAborted();
        const replace = await archive().continuationExpectation(archiveId, state.head, operationSignal);
        if (replace.intent !== 'append') throw new PlaytestArchiveError('not_ready', '新分支已改变');
        await startTakeover(updated, state.branches.find(branch => branch.id === next)!, state.head,
          operationSignal, { replace, window });
        return { ...published, ready: true };
      } catch (error) {
        // The branch is durable even when the preview cannot enter input mode.
        return { ...published, ready: false, reason: operationError(error) };
      }
    }, signal, undefined, () => true);
  }

  get<HTMLButtonElement>('playtest-fork-current').onclick = async () => {
    const name = get<HTMLInputElement>('playtest-branch-name');
    try {
      const { run, source, path, step, frameId, positionId } = pausedSelection();
      if (!frameId) throw Error('需要稳定的停帧 ID');
      const result = await forkFromCurrentFrame({ archiveId: source.id, timeline: path, step, frameId, positionId, runId: run.runId,
        name: name.value.trim() || undefined }, undefined, selectedContinuationWindow(source));
      if (result) {
        name.value = '';
        label('已建立分支「' + result.label + '」' + ('reason' in result ? '，未接管。' + result.reason : '，可输入操作。'));
        show(result);
      }
    } catch (error) { label(operationError(error)); }
  };

  async function createBranch(input: { archiveId: string; name: string; checkout?: boolean; expectedRevision?: string }
    & Parameters<PlaytestArchive['createBranch']>[1], signal?: AbortSignal) {
    return hostReplay(input.archiveId, async (source, operationSignal) => {
      const { name, timeline, step, frameId, checkout, expectedRevision } = input;
      if (!checkout) {
        const state = await archive().createBranch(source.id, name, { timeline, step, frameId }, operationSignal);
        update({ ...source, paths: state.branches }, timeline);
        return { ...state, archiveId: source.id };
      }
      operationSignal.throwIfAborted();
      const state = await archive().createAndCheckoutBranch(source.id, name, { timeline, step, frameId, expectedRevision });
      // Preserve the current preview on rollback. Only release it after durable checkout.
      if (viewing || parked) await closeRun().catch(error => label(operationError(error)));
      if (replayState) publishReplayState(null);
      stepControl.value = String(state.head.step);
      frameIdControl.value = '';
      update({ ...source, paths: state.branches, activeTimeline: state.head.timeline }, state.head.timeline);
      return { ...state, archiveId: source.id };
    }, signal, undefined, () => input.checkout === true);
  }

  async function checkoutBranch(archiveId: string, timeline: string, signal?: AbortSignal) {
    return hostReplay(archiveId, async (source, operationSignal) => {
      const branch = source.paths.find(item => item.id === timeline);
      if (!branch) throw new PlaytestArchiveError('frame_unavailable', '指定的时间线不存在');
      const target = await readTarget(source, { timeline, step: branch.through }, operationSignal, true);
      let replay: ReplayResult | undefined;
      if (target.step > 0) {
        replay = await seekInteractiveArchive(source, branch, target, operationSignal, 'seek', isStrictRolling(source.header));
        if (!replay.position) throw new PlaytestArchiveError('not_ready', '无法恢复时间线末帧');
      } else {
        await closeRun();
        if (replayState) publishReplayState(null);
      }
      operationSignal.throwIfAborted();
      const state = await archive().checkoutBranch(source.id, timeline, operationSignal);
      const updated = { ...source, activeTimeline: timeline };
      if (target.step === 0) {
        await selectOpenedArchive(updated, operationSignal, target);
        label('已切换到第 0 步（初始状态）');
      } else update(updated, timeline);
      return { ...state, archiveId, parked: replay && replayParked(replay.position, replay.verification) };
    }, signal);
  }

  async function planBranchDeletion(archiveId: string, timeline: string, signal?: AbortSignal) {
    return hostReplay(archiveId, (source, operationSignal) => archive().planBranchDeletion(source.id, timeline, operationSignal), signal);
  }

  async function updateAfterTimelineEdit(updated: PlaytestArchiveSummary, timeline: string, selectedId: string, message: string) {
    if (viewing || parked?.path === timeline) await closeRun();
    frameIdControl.value = '';
    evidence.textContent = '';
    label(message);
    update(updated, selectedId);
    if (replayState?.timeline === timeline) publishReplayState(null);
  }

  async function deleteBranch(archiveId: string, plan: ReturnType<PlaytestArchive['planBranchDeletion']>, signal?: AbortSignal) {
    return hostReplay(archiveId, async (source, operationSignal) => {
      const updated = await archive().deleteBranch(source.id, plan, operationSignal);
      await updateAfterTimelineEdit(updated, plan.timeline, updated.activeTimeline ?? 'original', '已删除时间线 ' + plan.timeline);
      return updated;
    }, signal);
  }

  async function openFullArchive(file: File, signal?: AbortSignal) {
    requireIdlePlaytest();
    return performOperation('playtest-replay-open-archive', async operationSignal => {
      try {
        const imported = await archive().openFullArchive(file, operationSignal,
          (done, total) => label('导入中 ' + Math.floor(done * 100 / total) + '%'));
        const replay = await presentArchive(imported, operationSignal);
        operationSignal.throwIfAborted();
        const { id: archiveId, header, schemaVersion, paths } = imported.summary;
        const playhead = imported.target && { timeline: imported.target.timeline, step: imported.target.step, frameId: imported.target.frameId };
        return { schema: 'godotai.playtest.archive-open/1' as const, archiveId, schemaVersion, paths,
          recordingRunId: header.recordingRun.runId, playhead: playhead ?? null,
          parked: replay ? replayParked(replay.position, replay.verification) : null, verification: replay?.verification ?? null };
      } catch (error) {
        if (operationSignal.aborted) throw new DOMException('操作已取消', 'AbortError');
        throw error;
      }
    }, signal);
  }

  async function planBranchTruncation(archiveId: string, timeline: string, step: number, signal?: AbortSignal) {
    return hostReplay(archiveId, (source, operationSignal) => archive().planBranchTruncation(source.id, timeline, step, operationSignal), signal);
  }

  async function truncateBranch(archiveId: string, plan: ReturnType<PlaytestArchive['planBranchTruncation']>, signal?: AbortSignal) {
    return hostReplay(archiveId, async (source, operationSignal) => {
      const updated = await archive().truncateBranch(source.id, plan, operationSignal);
      if (plan.removed) await updateAfterTimelineEdit(updated, plan.timeline, plan.timeline, '时间线已截断至第 ' + plan.step + ' 步');
      else update(updated, plan.timeline);
      return updated;
    }, signal);
  }

  async function exportSharedClip<T>(archiveId: string, exportClip: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal) {
    if (summary?.id !== archiveId) return undefined;
    requireIdlePlaytest();
    return performOperation('playtest-replay-export-clip', async operationSignal => {
      try {
        const result = await exportClip(operationSignal);
        operationSignal.throwIfAborted();
        return result;
      } catch (error) {
        if (operationSignal.aborted) throw new DOMException('操作已取消', 'AbortError');
        throw error;
      }
    }, signal);
  }

  async function openSharedClip<T extends PlaytestFrameLinkResult>(
    open: (signal: AbortSignal, progress: (done: number, total: number) => void) => Promise<T>, signal?: AbortSignal) {
    requireIdlePlaytest();
    return performOperation('playtest-replay-open-clip', async operationSignal => {
      let document: PlaytestArchiveSummary | undefined;
      try {
        const imported = await open(operationSignal, (done, total) => label('导入中 ' + Math.floor(done * 100 / total) + '%'));
        document = imported.summary;
        const { position, verification } = await showFrameLink(imported, operationSignal, { preparePage: false });
        operationSignal.throwIfAborted();
        const clip = document.header.clip!;
        return { imported, clip, receipt: {
          archiveId: document.id, recordingRunId: document.header.recordingRun.runId, timeline: clip.timeline,
          sourceTimeline: clip.timeline, localTimeline: imported.target.timeline,
          replayStart: clip.replayPrefix ? 0 : clip.first,
          range: { first: clip.first, last: clip.last }, replayPrefix: clip.replayPrefix === true, parked: position, verification,
        } };
      } catch (error) {
        if (operationSignal.aborted) {
          if (document && summary?.id === document.id) await stopPreview().catch(() => {});
          label('操作已取消');
          throw new DOMException('操作已取消', 'AbortError');
        }
        label(operationError(error));
        throw error;
      }
    }, signal);
  }

  async function openFeedbackClip(file: File | ((signal: AbortSignal) => Promise<File>), signal?: AbortSignal, feedbackId?: string) {
    const { imported, clip, receipt } = await openSharedClip(
      async (operationSignal, progress) => archive().openFeedbackClip(
        typeof file === 'function' ? await file(operationSignal) : file, operationSignal, progress, feedbackId), signal);
    return { schema: 'godotai.playtest.feedback-replay/1' as const, ...receipt,
      feedback: { ...clip.feedbackTarget!, text: imported.feedback.text } };
  }

  function openOnlineFeedback(input: PlaytestInbox & { feedbackId: string }, signal?: AbortSignal) {
    return openFeedbackClip(operationSignal => readOnlinePlaytestFeedback(input, operationSignal), signal, input.feedbackId);
  }

  async function restoreOnlineCheckpoint(input: PlaytestPublishedProject, signal: AbortSignal, source?: CandidateSource) {
    const checkpoint = await readOnlinePlaytestProject(input, signal);
    if (source && (checkpoint.buildKey !== source.buildKey || checkpoint.artifactId !== source.artifactId))
      throw new PlaytestArchiveError('invalid_identity', '发布归档与候选验证来源不匹配');
    await closeRun();
    signal.throwIfAborted();
    const storage = archive();
    const previous = summary;
    const { summary: restored } = await storage.openFullArchive(checkpoint.file, signal, undefined,
      { buildKey: checkpoint.buildKey, artifactId: checkpoint.artifactId });
    try {
      const {document} = await checkedProject(restored, source, signal);
      await bindings.newProject(document);
    } catch (error) {
      if (previous) await storage.reopen(previous.id);
      throw error;
    }
    const timeline = restored.paths.find(path => path.id === source?.path)?.id ?? restored.activeTimeline ?? 'original';
    update(restored, timeline);
    label('已恢复发布版本 ' + checkpoint.version + ' 的可编辑项目副本');
    return { archiveId: restored.id, version: checkpoint.version, artifactId: checkpoint.artifactId, buildKey: checkpoint.buildKey };
  }

  const inboxSettings = () => ({
    origin: get<HTMLInputElement>('playtest-inbox-origin').value.trim(),
    authorToken: get<HTMLInputElement>('playtest-inbox-token').value,
  });
  const inboxFeedback = get<HTMLSelectElement>('playtest-inbox-feedback');
  inboxFeedback.onchange = refreshReplayControls;
  for (const id of ['playtest-inbox-origin', 'playtest-inbox-token']) {
    get<HTMLInputElement>(id).oninput = () => {
      inboxBefore = null;
      inboxFeedback.replaceChildren();
      refreshReplayControls();
    };
  }
  async function loadInbox(signal: AbortSignal, before?: number) {
    const settings = inboxSettings();
    const { items, nextBefore } = await listOnlinePlaytestFeedback({ ...settings, before }, signal);
    signal.throwIfAborted();
    const current = inboxSettings();
    if (settings.origin !== current.origin || settings.authorToken !== current.authorToken) return;
    if (before === undefined) inboxFeedback.replaceChildren();
    for (const item of items) {
      const option = new Option(`${item.version ? item.version + ' · ' : ''}第 ${item.step} 步 · ${item.message}`, item.id);
      if (item.version) option.dataset.version = item.version;
      inboxFeedback.add(option);
    }
    inboxBefore = nextBefore;
    label(inboxFeedback.length ? '已读取 ' + inboxFeedback.length + ' 条反馈' : '暂无在线反馈');
  }
  bind('playtest-inbox-list', signal => loadInbox(signal));
  bind('playtest-inbox-more', signal => {
    if (inboxBefore !== null) return loadInbox(signal, inboxBefore);
    return Promise.resolve();
  });
  get('playtest-inbox-open').onclick = () => {
    void openOnlineFeedback({ ...inboxSettings(), feedbackId: inboxFeedback.value }).catch(error => label(operationError(error)));
  };
  bind('playtest-inbox-restore', async signal => {
    show(await restoreOnlineCheckpoint({ ...inboxSettings(), feedbackId: inboxFeedback.value }, signal));
  });

  async function shareRecording<T>(archiveId: string, share: (selection: { timeline: string; firstCaptureStep: number }) => Promise<T>) {
    if (summary?.id !== archiveId) return undefined;
    const target = recordingTarget;
    const timeline = target?.path();
    if (!recording || recording.stopping || !target || !timeline)
      throw new PlaytestArchiveError('not_ready', '当前录制尚未提交可分享的帧');
    if (pending || liveSharing) throw new PlaytestArchiveError('busy', '请先完成当前试玩操作');
    liveSharing = true;
    refreshLiveShareControls();
    try {
      return await share({ timeline, firstCaptureStep: target.firstCaptureStep });
    } finally {
      liveSharing = false;
      refreshLiveShareControls();
    }
  }

  async function exportLiveCaptureShare(input: { archiveId: string } & PlaytestLiveCaptureShareSelection, signal?: AbortSignal) {
    const { archiveId, recentSteps, recentSeconds, replayPrefix } = input;
    return shareRecording(archiveId, selection => {
      if (captureAssets?.archiveId !== archiveId)
        throw new PlaytestArchiveError('not_ready', '当前录制的快照资产不可用');
      return archive().exportLiveCaptureShare(archiveId, { ...selection, recentSteps, recentSeconds, replayPrefix }, captureAssets.assets, signal);
    });
  }

  refreshReplayControls();
  return {
    context: archiveContext,
    getReplayState,
    subscribeReplayState,
    seekFrame,
    readRenderEvidence,
    compareRenderEvidence,
    scrubReplay,
    resumeReplay,
    pauseReplay,
    stopReplay,
    setReplayRate,
    stepReplay,
    continueFromFrame,
    getCaptureState,
    subscribeCapture,
    controlCapture,
    captureInputFrame,
    readStorage,
    writeStorage,
    finishCapture,
    openFrameLink,
    exportFullArchive,
    openFullArchive,
    branches(archiveId: string, signal?: AbortSignal) {
      return summary?.id === archiveId ? archive().branches(archiveId, signal) : undefined;
    },
    createBranch,
    forkFromCurrentFrame,
    checkoutBranch,
    planBranchDeletion,
    planBranchTruncation,
    truncateBranch,
    restoreCheckpoint,
    verifyCandidate,
    adoptCandidate(input: AdoptionInput, signal?: AbortSignal) {
      requireIdlePlaytest();
      const request = {...input, inbox: input.inbox && {...input.inbox}};
      return performOperation('playtest-save-candidate', operationSignal => saveCandidate(request, operationSignal), signal);
    },
    rollbackCandidate(input: { archiveId: string; rollbackArchiveId?: string; inbox?: PlaytestInbox }, signal?: AbortSignal) {
      requireIdlePlaytest();
      return performOperation('playtest-rollback-candidate', async operationSignal => {
        if (!input.inbox) return reopenCandidateSource(input.archiveId, input.rollbackArchiveId, true, operationSignal);
        if (summary?.id !== input.archiveId) throw Error('请先打开已保存的候选归档');
        const source = await readCandidateAdoption(cursor => archive().observationsAt(input.archiveId, 'original', 0, cursor, operationSignal), summary.header);
        if (!source || !isPlaytestFeedbackId(source.feedbackId)) throw Error('候选归档没有在线反馈来源');
        const restored = await restoreOnlineCheckpoint({ ...input.inbox, feedbackId: source.feedbackId }, operationSignal, source);
        return { schema: 'godotai.playtest.candidate-rollback/1' as const, fromArchiveId: input.archiveId, projectRestored: true, ...restored };
      }, signal);
    },
    restoreOnlineProject(input: PlaytestPublishedProject, signal?: AbortSignal) {
      requireIdlePlaytest();
      return performOperation('playtest-inbox-restore', async operationSignal => ({
        schema: 'godotai.playtest.published-project/1' as const, ...await restoreOnlineCheckpoint(input, operationSignal),
      }), signal);
    },
    deleteBranch,
    async frame(input: { archiveId: string } & PlaytestFrameSelector, signal?: AbortSignal) {
      const current = archiveContext();
      if (!current || current.archiveId !== input.archiveId) return undefined;
      return { archiveId: input.archiveId, build: current.build,
        ...await archive().frameEvidence(input.archiveId, input.timeline, input.step, signal, input.frameId) };
    },
    async diff(input: StorePlanOptions & { archiveId: string; from: PlaytestFrameSelector; to: PlaytestFrameSelector; field?: string }, signal?: AbortSignal) {
      if (summary?.id !== input.archiveId) return undefined;
      return archive().frameDiff(input.archiveId, input.from, input.to, input.field, signal,
        { compatibility: input.compatibility, expectedRevision: input.expectedRevision });
    },
    async historyPage(input: { archiveId: string; timeline: string } & Parameters<PlaytestArchive['storeCommitPage']>[1], signal?: AbortSignal) {
      const { archiveId, timeline, ...options } = input;
      const current = archiveContext();
      if (!current || current.archiveId !== archiveId) return undefined;
      return { archiveId, build: current.build, ...await archive().storeCommitPage(archiveId, timeline, options, signal) };
    },
    async storePlan(input: StorePlanOptions & { archiveId: string; tasks: readonly PlaytestStoreTask[] }, signal?: AbortSignal) {
      const current = archiveContext();
      if (!current || current.archiveId !== input.archiveId) return undefined;
      return { archiveId: input.archiveId, build: current.build,
        ...await archive().storePlan(input.archiveId, input.tasks, signal,
          { compatibility: input.compatibility, expectedRevision: input.expectedRevision }) };
    },
    async exportFeedbackShare(input: { archiveId: string } & PlaytestFeedbackShareSelection, signal?: AbortSignal) {
      const { archiveId, timeline, feedbackId, before, after, step, frameId, replayPrefix, endAtFeedback,
        feedbackScope, expectedFeedbackDigest } = input;
      return exportSharedClip(archiveId, operationSignal =>
        archive().exportFeedbackShare(archiveId, { timeline, feedbackId, before, after, step, frameId, replayPrefix, endAtFeedback,
          feedbackScope, expectedFeedbackDigest }, operationSignal), signal);
    },
    async exportCaptureShare(input: { archiveId: string } & PlaytestCaptureShareSelection, signal?: AbortSignal) {
      const { archiveId, timeline, from, to, replayPrefix } = input;
      return exportSharedClip(archiveId, operationSignal =>
        archive().exportCaptureShare(archiveId, { timeline, from: clipAddress(from), to: clipAddress(to), replayPrefix }, operationSignal), signal);
    },
    exportLiveCaptureShare,
    openFeedbackClip,
    openOnlineFeedback,
    async openCaptureClip(file: File, startAt?: PlaytestClipAddress, signal?: AbortSignal) {
      const { receipt } = await openSharedClip(
        (operationSignal, progress) => archive().openCaptureClip(file, startAt && clipAddress(startAt), operationSignal, progress), signal);
      return { schema: 'godotai.playtest.capture-replay/1' as const, ...receipt };
    },
  };
}
