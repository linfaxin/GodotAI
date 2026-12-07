import { BrowserPlaytestStore, type PlaytestArchiveOpenResult, type PlaytestArchiveSummary, type PlaytestFrameLinkResult } from '@godot-js/engine/playtest/browser-store';
import type { PlaytestArchiveVersion, PlaytestAsset, PlaytestAssetBlob, PlaytestCaptureShareSelection, PlaytestClipAddress, PlaytestFeedbackShareSelection,
  PlaytestLiveCaptureShareSelection } from '@godot-js/engine/playtest/archive';
import { PLAYTEST_EXTENSION, PLAYTEST_ROLLING_VERSION, PLAYTEST_STORE_DELTA_VERSION, PlaytestArchiveError, isPlaytestFeedbackId, isPlaytestFrameId, playtestRuntimeAssets, supportsPlaytestRetention, type PlaytestHeader, type PlaytestPath, type PlaytestRunIdentity, type PlaytestReleaseDocument, type PlaytestSiteDocument, type PlaytestExcerpt, type PlaytestFeedback, type PlaytestFeedbackLinkTarget, type PlaytestFrameSelector, type PlaytestFrameTarget, type PlaytestStoreTask } from '@godot-js/engine/playtest/archive';
import { MAX_PLAYTEST_STEPS, PLAYTEST_CHANNEL, compatiblePlaytestCandidate, isPlaytestReplayRate, playtestJSON, readPlaytestStoreField, validPlaytestCheckpoint, type PlaytestFrame } from '@godot-js/engine/playtest/game';
import { PlaytestRecording, PlaytestWriteUnconfirmedError, type PlaytestRecordingResult } from '@godot-js/engine/playtest/recording';
import { PlaytestCandidateComparison, PlaytestSession, type PlaytestSessionEvent, type PlaytestTransport } from '@godot-js/engine/playtest/session';
import type { GameProbeInput, GameProbeResult } from '@godot-js/engine/browser/dedicated/worker-runner';
import type { ArtifactSetManifest } from '@godot-js/engine/artifact-set';
import { readPlaytestBaseline, type PlaytestReleaseInputs } from '../playtest-preview-context';
import { createPlaytestReplayHtml, type PlaytestReplayImage } from './playtest-replay';

export interface PlaytestRun {
  runId: string;
  identity: PlaytestRunIdentity;
  probe(input: Omit<GameProbeInput, 'runId'>, signal?: AbortSignal): Promise<GameProbeResult>;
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
}

interface PlaytestBindings {
  newProject(project: unknown): Promise<unknown>;
  startCurrent(signal: AbortSignal, purpose: 'capture' | 'verify'): Promise<PlaytestBuildRun>;
  startArchive(header: PlaytestHeader, inputs: PlaytestReleaseInputs,
    loadPack: (sha256: string) => Promise<Uint8Array>, signal: AbortSignal): Promise<PlaytestRun>;
}

function captureHeader(build: PlaytestBuildRun, baseline: PlaytestHeader['initial'], contract: PlaytestHeader['contract']): PlaytestHeader {
  return { ...build.context, contract, initial: baseline, recordingRun: build.identity, sourceRevision: build.sourceRevision,
    buildKey: String(build.compiled.buildKey), artifactId: String(build.compiled.artifactId), compiled: build.compiled,
    packs: [...build.packs.keys()], ...(build.manifest ? { artifactSet: { ...build.manifest } } : {}) };
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type FrameAnchor = Pick<PlaytestFrameTarget, 'step' | 'frameId'>;
type ReplayPark = FrameAnchor & { runId: string };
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
type ReplayControl = { signal?: AbortSignal; from: number; report: (change: ReplayProgress) => void;
  rate?: { bind: (owner: PlaytestSession) => Promise<void>; release: (owner: PlaytestSession) => void } };
export type PlaytestReplayInput = { archiveId: string } & PlaytestFrameSelector;
export type PlaytestSeekReplayInput = PlaytestReplayInput & (
  { replayId?: string; capture?: never } | { replayId?: never; capture: Omit<PlaytestCaptureIdentity, 'archiveId'> }
);
export type PlaytestScrubInput = { archiveId: string; timeline: string; step: number; capture?: Omit<PlaytestCaptureIdentity, 'archiveId'> };
export type PlaytestStepReplayInput = { delta: number } & (
  (PlaytestReplayInput & { runId: string; replayId?: never; capture?: never })
  | { archiveId: string; timeline: string; replayId: string; runId?: never; step?: never; frameId?: never; capture?: never }
  | { archiveId: string; capture: Omit<PlaytestCaptureIdentity, 'archiveId'>;
    timeline?: never; replayId?: never; runId?: never; step?: never; frameId?: never }
);
export type PlaytestStopReplayInput = { archiveId: string } & (
  { timeline: string; replayId?: string; capture?: never }
  | { timeline?: never; replayId?: never; capture: Omit<PlaytestCaptureIdentity, 'archiveId'> }
);
type QueuedReplaySeek = { timeline?: string; step?: number };
export type PlaytestContinuationInput = { archiveId: string; mode: 'fork' | 'replace'; retentionSeconds?: 0 | 10 | 30 | 60 } & PlaytestFrameSelector;
export type PlaytestCaptureIdentity = { archiveId: string; runId: string; captureId: number };
type FirstContinuationWrite = { path: string; through: number; retainedFrom: number; runId: string };
type FinishedRecording = { result: PlaytestRecordingResult; archive?: PlaytestArchiveSummary };
type CommittedCapture = PlaytestCaptureIdentity & { timeline: string; range: { first: number; last: number }; recording: PlaytestRecordingResult };
type RecordingTarget = {
  path: () => string | undefined;
  parent?: { path: string; frameId?: string };
  firstCaptureStep: number;
  hasCommitted: boolean;
  cancelBeforeStep?: number;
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

async function storeBuild(store: BrowserPlaytestStore, build: PlaytestBuildRun, signal: AbortSignal, retainAssets = false) {
  const root = new URL(build.releaseRoot);
  const get = (name: string) => fetchBytes(new URL(name, root), signal);
  let retained: PlaytestAssetBlob[] | undefined = retainAssets ? [] : undefined;
  const save = async (asset: PlaytestAsset) => {
    await store.putAsset(asset);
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
  const status = get('playtest-status');
  const evidence = get('playtest-evidence');
  const pathControl = get<HTMLSelectElement>('playtest-path');
  const stepControl = get<HTMLInputElement>('playtest-step');
  const frameIdControl = get<HTMLInputElement>('playtest-frame-id');
  const comparePath = get<HTMLSelectElement>('playtest-diff-path');
  const compareStep = get<HTMLInputElement>('playtest-diff-step');
  const stateField = get<HTMLInputElement>('playtest-state-field');
  const storeDelta = get<HTMLInputElement>('playtest-store-delta');
  const retentionWindow = get<HTMLSelectElement>('playtest-retention');
  const continuationRetention = get<HTMLSelectElement>('playtest-continuation-retention');
  const continuationRetentionLabel = get('playtest-continuation-retention-label');
  const viewSlider = get<HTMLInputElement>('playtest-view-slider');
  const viewScrubber = get('playtest-view-scrubber');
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
  const operations = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[data-playtest-operation]'));
  let store: BrowserPlaytestStore | undefined;
  let summary: PlaytestArchiveSummary | undefined;
  let active: PlaytestRun | undefined;
  let session: PlaytestSession | undefined;
  let recording: PlaytestRecording | undefined;
  let recordingOwner: PlaytestSession | undefined;
  let recordingTarget: RecordingTarget | undefined;
  let captureAssets: { archiveId: string; assets: readonly PlaytestAssetBlob[] } | undefined;
  let liveSharing = false;
  let captureId: number | undefined;
  let pending: { id: string; abort: AbortController; dismiss: boolean } | undefined;
  type ParkedFrame = FrameAnchor & { archiveId: string; path: string; clock: PlaytestFrame['clock']; checkpoint?: number }
    & Pick<PlaytestSessionEvent, 'renderSerial' | 'geometryEpoch'>;
  let parked: ParkedFrame | undefined;
  type ViewTarget = { path: string } & FrameAnchor;
  let viewing: { owner: PlaytestSession; initial: PlaytestHeader['initial']; target?: ViewTarget; drawing?: Promise<void> } | undefined;
  let continuation: { abort: AbortController; done: Promise<void> } | undefined;
  type ReplayVerification = Awaited<ReturnType<typeof finishReplay>>;
  type ReplayResult = { position: FrameAnchor | null; verification: ReplayVerification; recovery?: ReplayVerification };
  let hostPlayback: { archiveId: string; replayId: string; timeline: string; pause: AbortController;
    done: Promise<ReplayResult>; waitForRelease: () => Promise<void>;
    report: (change: ReplayProgress) => void; changeRate: (rate: number) => Promise<void> } | undefined;
  let replayScrub: ReturnType<typeof startScrub> | ReturnType<typeof startCaptureScrub> | undefined;
  let replaySteps: ReturnType<typeof startSteps> | undefined;
  let replayHandoff = false;
  let replayState: PlaytestReplayState | null = null;
  const replayObservers = new Set<{ observer: PlaytestReplayObserver; unsubscribe: () => void }>();
  let verified: { id: string; path: string; through: number } | undefined;
  let verifiedCandidate: { build: PlaytestBuildRun; baseline: PlaytestHeader['initial']; contract: PlaytestHeader['contract'];
    result: { source: { archiveId: string }; [field: string]: unknown } } | undefined;
  let observationPage: { archiveId: string; path: string; step: number; frameId?: string; payload: Record<string, unknown>;
    items: unknown[]; next: number | null } | undefined;
  let feedbackPage: (FrameAnchor & { archiveId: string; path: string; items: PlaytestFeedback[]; next: number | null }) | undefined;
  let feedbackLinkImport: { hash: string; target: PlaytestFeedbackLinkTarget } | undefined;
  let preparedClip: PlaytestExcerpt | undefined;
  let downloadUrl: string | undefined;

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
    liveShareBar.hidden = !recording && !liveSharing;
    const busy = liveSharing || !recording || !!pending || !!recording.stopping;
    for (const window of liveWindows) window.disabled = busy;
    liveShare.disabled = liveSharePrefix.disabled = busy
      || !recordingTarget?.hasCommitted || captureAssets?.archiveId !== summary?.id;
  }
  function refreshReplayControls() {
    refreshLiveShareControls();
    const busy = !!pending || !!recording || !!continuation;
    const clip = summary?.header.clip;
    const hasCheckpoint = summary?.header.contract.checkpointVersion === 1;
    get<HTMLButtonElement>('playtest-view').disabled = busy || !!viewing || !hasCheckpoint;
    const restore = get<HTMLButtonElement>('playtest-restore');
    restore.hidden = !hasCheckpoint;
    const frameId = frameIdControl.value.trim();
    restore.disabled = busy || !hasCheckpoint || !frameId && !(stepControl.valueAsNumber > 0);
    const canContinue = !!parked && parked.archiveId === summary?.id && parked.path === pathControl.value
      && (frameId ? parked.frameId === frameId : parked.step === stepControl.valueAsNumber);
    get<HTMLButtonElement>('playtest-resume').disabled = busy || !canContinue;
    get<HTMLButtonElement>('playtest-takeover').disabled = busy || !canContinue || !!clip;
    get<HTMLButtonElement>('playtest-continue-here').disabled = busy || !canContinue || !!clip;
    continuationRetentionLabel.hidden = !summary || !!clip || !supportsPlaytestRetention(summary.header.contract);
    continuationRetention.disabled = busy || !canContinue;
    get<HTMLButtonElement>('playtest-compare').disabled = busy || !!clip || !!retainedStart();
    get<HTMLButtonElement>('playtest-open-version').disabled = busy || !!clip;
    retentionWindow.disabled = busy;
    storeDelta.closest('label')!.hidden = retentionWindow.value !== '0';
    storeDelta.disabled = busy;
    get<HTMLButtonElement>('playtest-mark-current').disabled = !!pending || !recording;
    get<HTMLButtonElement>('playtest-observations-more').hidden = !observationPage?.next;
    get<HTMLButtonElement>('playtest-save-candidate').disabled = busy || !verifiedCandidate
      || verifiedCandidate.result.source.archiveId !== summary?.id;
    viewScrubber.hidden = !viewing;
    pathControl.disabled = stepControl.disabled = viewSlider.disabled = frameIdControl.disabled = !!pending;
    beforeControl.disabled = afterControl.disabled = pending?.id.startsWith('playtest-replay-') ?? false;
    openReplay.disabled = busy || !summary;
    replaySection.hidden = !feedbackPage?.items.length;
    feedbackPicker.hidden = (feedbackPage?.items.length ?? 0) < 2;
    moreFeedback.hidden = !feedbackPage?.next;
    moreFeedback.disabled = busy;
    feedbackControl.disabled = busy;
    prepareReplay.disabled = busy;
    const selectedFeedback = feedbackPage?.items[feedbackControl.selectedIndex];
    copyFeedbackLink.disabled = busy || !selectedFeedback?.frameId || !selectedFeedback.step;
    copyFeedbackLink.textContent = selectedFeedback?.feedbackId ? '复制反馈分享链接' : '复制本地反馈帧链接';
    const shareable = !!selectedFeedback?.feedbackId && !copyFeedbackLink.disabled && !!preparedClip;
    shareClip.disabled = !shareable;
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
  const show = (value: unknown) => { evidence.textContent = JSON.stringify(value, null, 2); };
  const retainedStart = (source = summary, path = pathControl.value) =>
    source?.paths.find(item => item.id === path)?.retainedFrom ?? source?.retainedFrom ?? 0;
  const firstVisibleStep = (source = summary, path = pathControl.value) => source?.header.clip?.first ?? retainedStart(source, path);
  function archiveContext() {
    if (!summary) return undefined;
    const { id: archiveId, paths, schemaVersion, header, retainedFrom } = summary;
    const { buildKey, artifactId, releaseId } = header;
    const capture = recording && active && recordingOwner === session && captureId !== undefined
      ? { runId: active.runId, captureId } : undefined;
    const replay = hostPlayback?.archiveId === archiveId
      ? { replayId: hostPlayback.replayId, timeline: hostPlayback.timeline } : undefined;
    return { archiveId, paths, schemaVersion, build: { buildKey, artifactId, releaseId }, ...(header.clip && { clip: header.clip }),
      ...(capture && { capture }),
      ...(replay && { replay }),
      ...(retainedFrom !== undefined && { retainedFrom, retentionSteps: header.retentionSteps ?? 0 }) };
  }

  function notifyReplayObserver(observer: PlaytestReplayObserver, snapshot: PlaytestReplayState | null) {
    try { observer(snapshot); } catch { /* Observers cannot interrupt replay. */ }
  }
  function publishReplayState(snapshot: PlaytestReplayState) {
    replayState = Object.freeze(snapshot);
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
  const readSource = (source: PlaytestArchiveSummary, path: string, { step, frameId }: FrameAnchor) => (first: number, last: number) =>
    archive().frames(path, first, last, { expectedArchiveId: source.id, anchor: { step, frameId } });

  function pausedReplay() {
    if (!parked || !session || !active || summary?.id !== parked.archiveId)
      throw new PlaytestArchiveError('not_ready', '请先恢复或快进到指定帧');
    return { ...parked, anchor: parked, owner: session, run: active, source: summary };
  }
  function pausedSelection() {
    const current = pausedReplay();
    const frameId = frameIdControl.value.trim();
    if (current.path !== pathControl.value || (frameId ? current.frameId !== frameId : current.step !== stepControl.valueAsNumber))
      throw Error('请先恢复或快进到所选时间线和步数');
    return current;
  }
  function update(next?: PlaytestArchiveSummary, selectedId = pathControl.value) {
    if (captureAssets?.archiveId !== next?.id) captureAssets = undefined;
    const changedArchive = summary?.id !== next?.id;
    if (changedArchive) {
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
    const retentionSteps = next?.header.retentionSteps;
    continuationRetention.options[0].textContent = retentionSteps === undefined ? '沿用归档默认（全部）'
      : '沿用归档默认（' + retentionSteps / next!.header.contract.tickRate + ' 秒）';
    clearReplaySelection();
    const paths = next?.paths ?? [];
    const previousComparison = comparePath.value;
    pathControl.replaceChildren(...paths.map(path => new Option(path.id + ' · ' + path.through + ' 步', path.id)));
    comparePath.replaceChildren(...paths.map(path => new Option(path.id, path.id)));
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
    stepControl.min = viewSlider.min = String(first);
    compareStep.min = String(compareFirst);
    stepControl.max = String(through);
    if (!Number.isSafeInteger(stepControl.valueAsNumber) || stepControl.valueAsNumber > through) stepControl.value = String(through);
    if (stepControl.valueAsNumber < first) stepControl.value = String(first);
    if (compareStep.valueAsNumber < compareFirst) compareStep.value = String(compareFirst);
    viewSlider.max = String(through);
    viewSlider.value = stepControl.value;
  }
  async function closeRun(restarting?: AbortSignal) {
    const current = continuation;
    if (current && current.abort.signal !== restarting) {
      current.abort.abort(Error('重跑已中断'));
      await current.done.catch(() => {});
    }
    if (recording) await finishRecording('interrupted');
    await stopPreview();
  }

  async function stopPreview() {
    session?.close();
    session = undefined;
    const previous = active;
    active = undefined;
    parked = undefined;
    viewing = undefined;
    dialog.classList.remove('playtest-show-frame');
    refreshReplayControls();
    if (previous) await previous.stop();
  }
  function listen(run: PlaytestRun) {
    active = run;
    const next = new PlaytestSession(run.transport, run.runId);
    session = next;
    next.subscribe(event => {
      if (session !== next) return;
      if (recordingOwner === next) {
        if (event.kind === 'ack' && (event.command === 'record' || event.command === 'takeover')) captureId = event.captureId;
        if (captureId !== undefined && event.kind === 'started-branch') parked = undefined;
        if (captureId !== undefined && event.captureId === captureId) {
          if (event.kind === 'frame' && event.frame) recording?.frame(event.frame);
          if (event.kind === 'capture-ended') void recording?.end(event.reason ?? 'capture-ended');
        }
      }
      if (event.kind === 'run-exited') {
        if (parked) label('预览已停止。请重新快进后再续跑或接管。');
        parked = undefined;
        viewing = undefined;
        dialog.classList.remove('playtest-show-frame');
        session = undefined;
        active = undefined;
        refreshReplayControls();
        if (recording) void recording.end('runtime-exited');
      }
    });
    return next;
  }
  function beginRecording(path: string, cut: number, owner: PlaytestSession, archiveId: string,
    parent?: { path: string; frameId?: string; restoredFrom?: number; head?: PlaytestPath;
      onFirstWrite?: (receipt: FirstContinuationWrite) => void }, window = 0) {
    let storage = archive();
    let destination = parent?.head ? undefined : path;
    const recordingRun = active?.identity;
    function markCommitted<T extends { through: number; rolling?: { schemaVersion: PlaytestArchiveVersion; path: PlaytestPath } }>(receipt: T) {
      if (recordingTarget === target && summary?.id === archiveId && receipt.rolling) {
        const { schemaVersion, path } = receipt.rolling;
        const paths = summary.paths.map(item => item.id === path.id ? path : item);
        summary = { ...summary, schemaVersion, paths,
          ...(path.id === 'original' && { retainedFrom: path.retainedFrom }) };
        if (dialog.open && paths.length) syncStepRange();
      }
      if (recordingTarget === target && !target.hasCommitted && Number.isSafeInteger(receipt.through) && receipt.through > cut) {
        target.hasCommitted = true;
        liveShareStatus.textContent = captureAssets?.archiveId === archiveId ? '' : '当前录制的分享资产不可用';
        refreshLiveShareControls();
      }
      return receipt;
    }
    const current = new PlaytestRecording({
      append: (id, frames) => storage.append(destination ?? id, frames, archiveId, window).then(markCommitted),
      finish: (id, state) => storage.finish(destination ?? id, state, archiveId, window),
      async reopen() {
        if (recording !== current && summary?.id !== archiveId) throw new PlaytestWriteUnconfirmedError('归档已切换，提交结果待确认');
        try {
          const replacement = archive();
          await replacement.reopen(archiveId);
          storage = replacement;
        } catch (error) { throw new PlaytestWriteUnconfirmedError('归档重开失败，提交结果待确认', { cause: error }); }
      },
      ...(parent ? {
        async appendInitial(id, step, frame) {
          if (!recordingRun || captureId === undefined) throw Error('分支录制运行未确认');
          const origin = { run: recordingRun, captureId, restoredFrom: parent.restoredFrom };
          const receipt = parent.head
            ? await storage.continueAndAppendFirst(archiveId, parent.head, id, step, frame, origin, parent.frameId, window)
            : { path, ...await storage.forkAndAppendFirst(archiveId, id, parent.path, step, frame, origin, parent.frameId, window) };
          destination = receipt.path;
          if (parent.head) {
            if (destination === parent.path) {
              verified = undefined;
              verifiedCandidate = undefined;
            }
            label(destination === parent.path ? '正在续写当前时间线' : '正在录制分支 · 原路线已保留');
          }
          void storage.summary().then(updated => {
            if (recording === current && summary?.id === archiveId && updated.id === archiveId) update(updated, receipt.path);
          }).catch(() => {});
          markCommitted(receipt);
          if (receipt.through === cut + 1) parent.onFirstWrite?.({ ...receipt, runId: recordingRun.runId });
          return receipt;
        },
      } : {}),
    }, path, cut, () => {
      void owner.send('end-recording').catch(() => {});
    });
    const finished = current.result.then(async (result): Promise<FinishedRecording> => {
      if (recording !== current) return { result };
      recording = undefined;
      recordingOwner = undefined;
      recordingTarget = undefined;
      captureId = undefined;
      refreshLiveShareControls();
      if (result.reason !== 'complete' || result.acceptedThrough > cut) parked = undefined;
      if (parent?.head && result.acceptedThrough > cut && destination === undefined) {
        verified = undefined;
        verifiedCandidate = undefined;
      }
      let evidence: object = parent?.head && destination
        ? { ...result, timeline: destination, keptBranch: destination !== parent.path } : result;
      let updatedArchive: PlaytestArchiveSummary | undefined;
      if (storage.available) {
        try {
          const updated = await storage.summary();
          if (updated.id === archiveId && summary?.id === archiveId) {
            update(updated, updated.paths.some(item => item.id === destination) ? destination : parent?.path);
            updatedArchive = updated;
          }
        }
        catch (error) { evidence = { ...evidence, archiveSummaryError: String(error) }; }
      }
      const recordedSteps = result.committedThrough - cut;
      const destinationStatus = parent?.head && destination
        ? (destination === parent.path ? ' · 已续写当前时间线' : ' · 已保留原路线并建立分支') : '';
      const captureStatus = '录制结束 · 已写入 ' + recordedSteps + ' 步' + destinationStatus + ' · ' + result.reason;
      label(result.reason === 'takeover-cancelled' ? '接管已取消，预览已停止'
        : result.reason === 'takeover-unconfirmed' ? '接管未确认，预览已停止' : captureStatus);
      show(evidence);
      return { result, archive: updatedArchive };
    });
    const target: RecordingTarget = { path: () => destination, firstCaptureStep: cut + 1, hasCommitted: false,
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
        const reply = stopped ?? await owner.send('end-recording');
        if (terminal === 'complete' && reply.step !== current.receivedThrough) terminal = 'sequence-gap';
      }
      catch { if (terminal === 'complete') terminal = 'runtime-unconfirmed'; }
    }
    await current.end(terminal);
    return target.finished;
  }
  async function runArchive(header: PlaytestHeader, signal: AbortSignal, showFrame = false, checkTarget?: () => Promise<unknown>) {
    const source = summary!;
    const storage = archive();
    await storage.requireExecution(source.id, signal);
    await checkTarget?.();
    // A continuation recovering in a fresh preview must not wait for its own completion.
    await closeRun(signal);
    signal.throwIfAborted();
    if (summary?.id !== source.id || storage !== archive()) throw Error('当前归档已切换');
    const loadAsset = async (path: string) => (await storage.asset(path, signal)).bytes;
    const descriptorBytes = await loadAsset('engine-release.json');
    const siteManifestBytes = await loadAsset('manifest.json');
    // Start with the final canvas geometry so the first drawing receipt matches the displayed frame.
    if (showFrame) dialog.classList.add('playtest-show-frame');
    return listen(await bindings.startArchive(header, { descriptorBytes, siteManifestBytes },
      sha => loadAsset('packs/' + sha + '.pck'), signal));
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

  async function finishReplay(source: PlaytestArchiveSummary, item: { id: string; through: number }, run: PlaytestRun | undefined,
    first: number, anchor: FrameAnchor, phase: ReplayPhase, terminal: PlaytestSessionEvent,
    signal?: AbortSignal, checkpoint?: number) {
    const { step: target, frameId } = anchor;
    const frame = terminal.kind === 'parked' && terminal.step === target ? terminal.frame : undefined;
    if (frame && run) {
      if (frameId !== undefined) {
        try { await archive().frameTarget(source.id, { timeline: item.id, step: target, frameId }, signal); }
        catch (error) { if (active === run) await stopPreview(); throw error; }
      }
      showParked(source, item, frame, !!terminal.sourceEnd, active === run, checkpoint, terminal, frameId);
    }
    else await stopPreview();

    const outcome: 'verified' | 'suffix-verified' | 'mismatch' | 'insufficient-evidence' = frame
      ? checkpoint === undefined ? 'verified' : 'suffix-verified'
      : terminal.reason === 'diverged' ? 'mismatch' : 'insufficient-evidence';
    const verifiedThrough = frame?.step ?? Math.max(terminal.verifiedThrough ?? 0, checkpoint ?? 0, first - 1);
    const through = Math.min(item.through, terminal.step ?? verifiedThrough);
    const digestFrom = retainedStart(source, item.id);
    const evidence = {
      run: run?.identity ?? null, phase, outcome, input: { first, target, observedThrough: through }, verifiedThrough,
      ...(checkpoint === undefined ? {} : { restoredFrom: checkpoint }),
      ...(frameId === undefined ? {} : { frameId }),
      build: { buildKey: source.header.buildKey, artifactId: source.header.artifactId, releaseId: source.header.releaseId },
      source: { path: item.id, digestThrough: through, sha256: null as string | null,
        ...(digestFrom > 0 && { digestFrom }) },
      ...(terminal.reason ? { reason: terminal.reason } : {}),
      ...(terminal.differences ? { differences: terminal.differences } : {}),
    };
    let evidenceSaveError: string | undefined;
    try {
      if (through >= firstVisibleStep(source, item.id)) {
        const storage = archive();
        evidence.source.sha256 = await storage.timelineDigest(item.id, through);
        await storage.note(item.id, through, 'replay-result', evidence,
          { expectedArchiveId: source.id, frameId: frame ? frameId : undefined });
        if (frame && run) await saveProbe(run, source, item.id, frame, signal);
      }
      if (!frame) show(evidence);
    } catch (error) {
      evidenceSaveError = String(error);
      show({ ...(frame ?? evidence), frameId, evidenceSaveError });
      if (frame) label(status.textContent + ' · 证据未保存');
    }
    if (!frame) label('重跑停止 · ' + terminalError(terminal).message);
    return { ...evidence, ...(evidenceSaveError && { evidenceSaveError }) };
  }

  async function settleReplay(source: PlaytestArchiveSummary, item: { id: string; through: number }, run: PlaytestRun | undefined,
    first: number, anchor: FrameAnchor, phase: ReplayPhase, terminal: PlaytestSessionEvent,
    signal: AbortSignal, checkpoint?: number, control?: ReplayControl): Promise<ReplayResult> {
    if (control?.signal && (terminal.kind === 'pause-rebuild' || terminal.kind === 'parked' && terminal.reason === 'paused')) {
      const step = Math.max(control.from, Math.min(anchor.step, terminal.step ?? control.from));
      try { anchor = await readTarget(source, { timeline: item.id, step }, signal); }
      catch (error) { if (active === run) await stopPreview(); throw error; }
      phase = 'pause';
      if (terminal.kind === 'pause-rebuild' || terminal.step !== step)
        return seekArchive(source, item, anchor, signal, phase, { ...control, signal: undefined, rate: undefined });
    }
    const verification = await finishReplay(source, item, run, first, anchor, phase, terminal, signal, checkpoint);
    const position = run && active === run && isParkedAt(source, item.id, anchor)
      ? { step: anchor.step, frameId: anchor.frameId } : null;
    return { position, verification };
  }

  async function saveProbe(run: PlaytestRun, source: PlaytestArchiveSummary, path: string, frame: PlaytestFrame, signal?: AbortSignal) {
    if (!source.header.contract.probes?.length) return;
    const observed = await run.probe({ props: source.header.contract.probes, screenshot: false }, signal);
    const nativeSample = observed.ok && observed.result.frame.iteration >= frame.clock.iteration
      ? { status: 'observed', iteration: observed.result.frame.iteration, properties: observed.result.properties, receipt: { run: observed.result.run, releaseId: observed.result.releaseId, requestId: observed.result.requestId } }
      : { status: 'unavailable', reason: observed.ok ? 'earlier-iteration' : observed.error.code };
    await archive().note(path, frame.step, 'native-probe', {
      runId: run.runId, source: 'game-probe', boundary: 'paused-after-step', clock: frame.clock, sample: nativeSample,
    });
  }

  function showParked(source: PlaytestArchiveSummary, item: { id: string; through: number }, frame: PlaytestFrame, sourceEnd: boolean,
    canContinue: boolean, checkpoint: number | undefined, { renderSerial, geometryEpoch }: Pick<PlaytestSessionEvent, 'renderSerial' | 'geometryEpoch'>,
    frameId?: string) {
    if (canContinue) {
      if (pathControl.value !== item.id || Number(stepControl.value) !== frame.step) clearReplaySelection();
      parked = { archiveId: source.id, path: item.id, step: frame.step, frameId, clock: frame.clock, checkpoint, renderSerial, geometryEpoch };
      pathControl.value = item.id;
      stepControl.max = String(item.through);
      stepControl.value = String(frame.step);
      if (frameIdControl.value.trim() !== frameId) frameIdControl.value = '';
    }
    if (checkpoint === undefined && sourceEnd && !source.header.clip) verified = { id: source.id, path: item.id, through: frame.step };
    label(checkpoint !== undefined ? (frame.step === checkpoint ? '已恢复第 ' + frame.step + ' 步' : '已核验第 ' + (checkpoint + 1) + '–' + frame.step + ' 步')
      : !canContinue ? '已核验到第 ' + frame.step + ' 步 · 预览已停止'
      : sourceEnd ? '原记录已核验到末尾' : '已核验并停在第 ' + frame.step + ' 步');
    show({ ...frame, frameId, ...(checkpoint === undefined ? {} : { restoredFrom: checkpoint, renderSerial }) });
    refreshReplayControls();
  }

  async function performOperation<T>(id: string, operation: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal) {
    const request = { id, abort: new AbortController(), dismiss: false };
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
  const runOperation = async (id: string, operation: (signal: AbortSignal) => Promise<unknown>) => {
    if (pending || replayHandoff || replaySteps || replayScrub) return;
    try { await performOperation(id, operation); }
    catch (error) { label(operationError(error)); }
  };
  const bind = (id: string, operation: (signal: AbortSignal) => Promise<unknown>) => {
    get<HTMLButtonElement>(id).onclick = () => runOperation(id, operation);
  };
  get('playtest-toggle').onclick = () => {
    if (dialog.open) return;
    if (summary?.retainedFrom !== undefined) syncStepRange();
    refreshReplayControls();
    dialog.showModal();
  };
  function dismiss() {
    if (pending && (['playtest-record', 'playtest-view', 'playtest-restore', 'playtest-seek', 'playtest-takeover', 'playtest-continue-here', 'playtest-host-continue'].includes(pending.id)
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
    pending?.abort.abort(Error('操作已取消'));
    if (!pending?.id.startsWith('playtest-replay-')) continuation?.abort.abort(Error('操作已取消'));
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
  bind('playtest-store-template', () => openTemplate('store-template'));
  bind('playtest-native-template', () => openTemplate('native-template', '再按空格键计数。'));
  bind('playtest-joint-template', () => openTemplate('joint-template', '按空格键连接关节，稍等片刻后用右方向键释放刚体。'));
  bind('playtest-scroll-template', () => openTemplate('scroll-template', '再滚动原生视口。按空格键切换 Store 切片。'));
  bind('playtest-rigid-body-template', () => openTemplate('rigid-body-template', '按空格键准备，右方向键推动刚体，下方向键切换右刚体的绑定。'));
  bind('playtest-platform-template', () => openTemplate('platform-template', '按空格键开始，落上平台后再按空格跳离。'));
  retentionWindow.onchange = refreshReplayControls;
  bind('playtest-record', async signal => {
    const seconds = Number(retentionWindow.value);
    const schemaVersion = seconds ? PLAYTEST_ROLLING_VERSION : storeDelta.checked ? PLAYTEST_STORE_DELTA_VERSION : undefined;
    label('构建并准备录制…');
    await closeRun();
    let staged: BrowserPlaytestStore | undefined;
    let published: { storage: BrowserPlaytestStore; id: string } | undefined;
    let capture: PlaytestRecording | undefined;
    const previousId = summary?.id;
    try {
      const run = await bindings.startCurrent(signal, 'capture');
      const next = listen(run);
      label('正在确认玩法 Store 和第 0 步…');
      const declaration = await readPlaytestBaseline(next, signal, true);
      signal.throwIfAborted();
      const header = captureHeader(run, declaration.initial, declaration.contract);
      if (seconds) {
        if (!declaration.contract.checkpointTakeover || !declaration.contract.checkpointRetention)
          throw Error('滚动录制需要项目声明 checkpointTakeover 和 checkpointRetention');
        header.retentionSteps = seconds * declaration.contract.tickRate;
      }
      const storage = archive();
      await storage.create(header, run.project, schemaVersion);
      staged = storage;
      label('正在保存匹配的构建和运行资产…');
      const assets = await storeBuild(storage, run, signal, true);
      signal.throwIfAborted();
      const document = await storage.completeBuild(signal);
      staged = undefined;
      published = { storage, id: document.id };
      if (session !== next) throw Error('录制启动时预览已停止');
      captureAssets = assets && { archiveId: document.id, assets };
      capture = beginRecording('original', 0, next, document.id, undefined, header.retentionSteps);
      const receipt = await next.send('record', { rolling: !!seconds && declaration.rollingCapture });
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
    const recentSteps = Number(window.value) * source.header.contract.tickRate;
    liveSharePrefix.hidden = true;
    liveShareStatus.textContent = '正在生成片段…';
    try {
      const result = await exportLiveCaptureShare({ archiveId: source.id, recentSteps, replayPrefix });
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
    const file = await archive().export(signal, (done, total) => label('导出中 ' + Math.floor(done * 100 / total) + '%'));
    downloadArchive(file, 'playtest');
    label('已导出试玩归档');
  });
  async function presentArchive(imported: PlaytestArchiveOpenResult, signal: AbortSignal) {
    if (imported.target) return showFrameLink({ ...imported, target: imported.target }, signal);
    update(imported.summary, 'original');
    await closeRun();
    label('归档已打开');
  }
  bind('playtest-open', async signal => {
    const file = get<HTMLInputElement>('playtest-file').files?.[0];
    if (!file) throw Error('请先选择试玩文件');
    const progress = (done: number, total: number) => label('导入中 ' + Math.floor(done * 100 / total) + '%');
    if (feedbackLinkImport?.hash === location.hash) {
      if (recording || continuation) throw Error('请先完成当前试玩操作');
      const result = await archive().importFeedbackLink(file, feedbackLinkImport.target, signal, progress);
      feedbackLinkImport = undefined;
      return showFrameLink(result, signal);
    }
    if (recording || continuation) await closeRun();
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
  bind('playtest-recover', async () => {
    await closeRun();
    update(await archive().reopen(local.value), 'original');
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
      verified = undefined;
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
  bind('playtest-save-candidate', async signal => {
    const candidate = verifiedCandidate;
    if (!candidate || candidate.result.source.archiveId !== summary?.id) throw Error('请先验证候选');
    await closeRun();
    signal.throwIfAborted();
    const storage = archive();
    await storage.create(captureHeader(candidate.build, candidate.baseline, candidate.contract), candidate.build.project);
    try {
      await storeBuild(storage, candidate.build, signal);
      const saved = await storage.completeBuild(signal, JSON.parse(playtestJSON(candidate.result)));
      update(saved, 'original');
      label('已保存候选归档');
    } catch (error) {
      await storage.discardBuild().catch(() => {});
      throw error;
    }
  });
  bind('playtest-open-source', async signal => {
    const candidate = summary;
    if (!candidate) throw Error('请先打开已保存的候选归档');
    const storage = archive();
    const { items } = await storage.observationsAt(candidate.id, 'original', 0, null, signal);
    const saved = items.find(item => item.kind === 'saved-candidate' || item.kind === 'accepted-version');
    type Source = { archiveId: string; buildKey: string; path: string };
    const result = saved?.kind === 'accepted-version' ? (saved.data as { report?: unknown })?.report : saved?.data;
    const source = (result as { source?: Source } | undefined)?.source;
    if (!source?.archiveId || source.archiveId === candidate.id) throw Error('此归档没有候选验证来源');
    if (!(await storage.list()).includes(source.archiveId)) throw Error('本地没有保存本次验证的原归档');
    await closeRun();
    signal.throwIfAborted();
    const original = await storage.reopen(source.archiveId);
    if (original.header.buildKey !== source.buildKey) {
      await storage.reopen(candidate.id);
      throw Error('原归档的构建身份不匹配');
    }
    update(original, source.path);
    label('已打开本次验证的原归档');
  });
  bind('playtest-read', async signal => {
    const source = summary!, position = selectedPosition(true);
    const { frame, frameId, timeline, step, ownerPath, observations, nextObservationId } =
      await archive().frameEvidence(source.id, position.timeline, position.step, signal, position.frameId);
    signal.throwIfAborted();
    stepControl.value = String(step);
    viewSlider.value = stepControl.value;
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
    const source = summary!, position = selectedPosition(true), page = observationPage;
    const frameId = position.frameId ?? (page?.archiveId === source.id && page.path === position.timeline && page.step === position.step
      ? page.frameId : undefined);
    const target = await readTarget(source, frameId ? { ...position, frameId } : position, signal, true);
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
    changeStep();
  });
  function changeStep() {
    observationPage = undefined;
    clearReplaySelection();
    if (!pending && viewing && !frameIdControl.value.trim() && stepControl.validity.valid && Number.isSafeInteger(stepControl.valueAsNumber))
      void queueView(viewing, { path: selected().id, step: boundary(true) }).catch(() => {});
  }
  frameIdControl.addEventListener('input', () => {
    observationPage = undefined;
    clearReplaySelection();
  });
  function changeReplayRange() {
    clearDownload();
    refreshReplayControls();
  }
  feedbackControl.addEventListener('change', changeReplayRange);
  beforeControl.addEventListener('input', changeReplayRange);
  afterControl.addEventListener('input', changeReplayRange);
  sharePrefix.addEventListener('change', clearShareLink);

  function replayReady() {
    if (recording || continuation) throw Error('请先结束录制或继续播放');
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
    const clip = await archive().excerpt(source.id, { path: page.path, feedback: item,
      before: Math.round(beforeControl.valueAsNumber * source.header.contract.tickRate),
      after: Math.round(afterControl.valueAsNumber * source.header.contract.tickRate) }, signal);
    signal.throwIfAborted();
    await prepareReplayFile(clip, signal);
  }

  function showReplayFeedback(source: PlaytestArchiveSummary, { timeline, step, frameId }: { timeline: string } & FrameAnchor,
    items: PlaytestFeedback[], next: number | null) {
    feedbackPage = { archiveId: source.id, path: timeline, step, frameId, items, next };
    feedbackControl.replaceChildren(...items.map(item => new Option(item.ownerPath + ' · ' + item.text.slice(0, 120))));
  }

  bind('playtest-replay-open', async signal => {
    const source = replayReady();
    const { timeline: path, step, frameId } = await readTarget(source, selectedPosition(true), signal, true);
    clearReplaySelection();
    stepControl.value = String(step);
    const result = await archive().feedbackAt(source.id, path, step, null, signal, frameId);
    signal.throwIfAborted();
    if (!result.items.length) { label('此步没有已保存的反馈'); return; }
    showReplayFeedback(source, { timeline: path, step, frameId }, result.items, result.next);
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
    label('正在生成回放片段…');
    const file = await archive().exportFeedbackClip(source.id, { timeline: page.path, step, frameId, feedbackId, first, last, replayPrefix },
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
  async function captureParkedRender(paused: ReturnType<typeof pausedReplay>, signal?: AbortSignal, includeTree = false) {
    const { source, owner, run, path, step, frameId, clock, renderSerial, geometryEpoch, anchor } = paused;
    const checkCurrent = () => {
      signal?.throwIfAborted();
      if (summary?.id !== source.id || parked !== anchor || session !== owner || active !== run)
        throw new PlaytestArchiveError('not_ready', '指定的回放停帧已不可用');
    };
    checkCurrent();
    const query = { props: source.header.contract.probes, ...(includeTree && { tree: { depth: 4 } }), screenshot: true, maxDimension: 960, timeoutMs: 6000 };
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
      throw new PlaytestArchiveError(code === 'busy' || code === 'unsupported' ? code : 'not_ready', '无法读取停帧画面 · ' + code);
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
  async function checkArchiveRun(source: PlaytestArchiveSummary, owner: PlaytestSession, signal: AbortSignal) {
    const declaration = await readPlaytestBaseline(owner, signal);
    if (!declaration.controlled || playtestJSON(declaration.contract) !== playtestJSON(source.header.contract)
      || playtestJSON(declaration.initial) !== playtestJSON(source.header.initial))
      throw Error('构建的试玩协议或起点不匹配');
  }
  function queueView(view: NonNullable<typeof viewing>, target: ViewTarget, signal?: AbortSignal) {
    view.target = target;
    return view.drawing ??= (async () => {
      while (viewing === view && view.target) {
        const position = view.target;
        view.target = undefined;
        const state = position.step ? (await readSource(summary!, position.path, position)(position.step, position.step))[0] : view.initial;
        if (viewing !== view || signal?.aborted) return;
        if (view.target) continue;
        if (!state) throw Error('所选画面缺失');
        const receipt = await view.owner.view(position.step, state.store, state.native);
        if (viewing !== view || view.target) continue;
        if (position.path !== pathControl.value || position.step !== stepControl.valueAsNumber) continue;
        label('正在浏览第 ' + position.step + ' 步');
        show({ ...position, renderSerial: receipt.renderSerial, geometryEpoch: receipt.geometryEpoch });
      }
    })().catch(async error => {
      if (viewing === view) {
        await stopPreview();
        label('无法绘制归档画面 · ' + (error instanceof Error ? error.message : String(error)));
      }
      throw error;
    }).finally(() => { view.drawing = undefined; });
  }
  bind('playtest-view', async signal => {
    const source = summary!, position = await readTarget(source, selectedPosition(true), signal, true);
    label('正在准备归档画面…');
    let owner: PlaytestSession | undefined;
    try {
      const { timeline, step, frameId } = position;
      owner = await runArchive(source.header, signal, true,
        () => readTarget(source, { timeline, step, frameId }, signal, true));
      await checkArchiveRun(source, owner, signal);
      viewing = { owner, initial: source.header.initial };
      stepControl.value = String(position.step);
      await queueView(viewing, { path: position.timeline, step: position.step, frameId: position.frameId }, signal);
      signal.throwIfAborted();
    } catch (error) {
      if (owner || !unavailableFrame(error)) await stopPreview();
      throw error;
    }
  });
  async function seekArchive(source: PlaytestArchiveSummary, item: { id: string; through: number }, anchor: FrameAnchor, signal: AbortSignal,
    phase: ReplayPhase = 'seek', control?: ReplayControl): Promise<ReplayResult> {
    const { step: target, frameId } = anchor;
    const clip = source.header.clip;
    control?.report({ status: 'preparing', runId: null, verifiedThrough: null });
    const checkpoint = clip || retainedStart(source, item.id) ? await archive().clipCheckpoint(source.id, signal, item.id) : undefined;
    label(checkpoint ? '正在从第 ' + checkpoint.step + ' 步恢复…' : '正在从起点核验至第 ' + target + ' 步…');
    let run: PlaytestRun | undefined;
    let restoredFrom: number | undefined;
    let result: PlaytestSessionEvent;
    try {
      const next = await runArchive(source.header, signal, false,
        () => readTarget(source, { timeline: item.id, step: target, frameId }, signal));
      run = active!;
      await checkArchiveRun(source, next, signal);
      control?.report({ runId: run.runId });
      const read = clip ? (first: number, last: number) =>
        archive().replayFrames(item.id, first, last, { expectedArchiveId: source.id, anchor }) : readSource(source, item.id, anchor);
      const options = { signal, progress: (step: number, end: number) => label('已核验 ' + step + ' / ' + end + ' 步') };
      if (checkpoint) {
        // Recorded runtimes resume to their declared source end. Set that end to the requested step for a suffix seek.
        const atCheckpoint = target === checkpoint.step;
        const receipt = await next.restore(checkpoint, atCheckpoint ? item.through : target, read, options);
        restoredFrom = checkpoint.step;
        control?.report({ verifiedThrough: checkpoint.step });
        if (atCheckpoint) result = { ...receipt, kind: 'parked', frame: checkpoint, sourceEnd: target === item.through };
        else {
          result = await playbackTerminal(next, signal, () => next.send('resume'), control);
          if (result.kind === 'parked') result = { ...result, sourceEnd: result.step === item.through };
        }
      } else {
        result = await playbackTerminal(next, signal,
          () => next.prepare(source.header, item.through, target, read, { ...options, ...(control?.rate && { fast: false }) }), control);
      }
    } catch (error) {
      if (!run && unavailableFrame(error)) throw error;
      result = { channel: PLAYTEST_CHANNEL, kind: 'unavailable',
        reason: signal.aborted ? 'cancelled' : operationError(error) };
    }
    return settleReplay(source, item, run, restoredFrom === undefined ? 1 : Math.min(target, restoredFrom + 1),
      anchor, phase, result, signal, restoredFrom, control);
  }
  bind('playtest-seek', async signal => {
    const source = summary!, item = selected();
    const anchor = await readTarget(source, selectedPosition(), signal);
    return seekArchive(source, item, anchor, signal);
  });
  async function showFrameLink({ summary: document, target, feedback }: PlaytestFrameLinkResult, signal: AbortSignal,
    { preparePage = true } = {}) {
    const item = document.paths.find(path => path.id === target.timeline)!;
    update(document, item.id);
    frameIdControl.value = target.frameId ?? '';
    signal.throwIfAborted();
    const replay = await seekArchive(document, item, target, signal);
    if (replay.position && feedback) {
      showReplayFeedback(document, target, [feedback], null);
      const clip = document.header.clip;
      if (clip?.feedbackTarget && clip.feedbackTarget.feedbackId === feedback.feedbackId) {
        const { tickRate } = document.header.contract;
        beforeControl.value = String((target.step - clip.first) / tickRate);
        afterControl.value = String((clip.last - target.step) / tickRate);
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
    if (pending || recording || continuation) { label('请先完成当前试玩操作'); return; }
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
  async function restoreArchive(source: PlaytestArchiveSummary, item: PlaytestPath, anchor: PlaytestFrameTarget, signal: AbortSignal) {
    if (source.header.clip) return !!(await seekArchive(source, item, anchor, signal)).position;
    const { step, frameId, frame } = anchor;
    const read = readSource(source, item.id, anchor);
    if (!('clock' in frame) || !validPlaytestCheckpoint(frame, source.header.contract))
      return !!(await seekArchive(source, item, anchor, signal)).position;
    label('正在从第 ' + step + ' 步恢复…');
    let owner: PlaytestSession | undefined;
    try {
      owner = await runArchive(source.header, signal, true,
        () => readTarget(source, { timeline: item.id, step, frameId }, signal));
      await checkArchiveRun(source, owner, signal);
      let receipt: PlaytestSessionEvent;
      try { receipt = await owner.restore(frame, item.through, read, { signal }); }
      catch {
        signal.throwIfAborted();
        return !!(await seekArchive(source, item, anchor, signal)).position;
      }
      if (frameId !== undefined) await readTarget(source, { timeline: item.id, step, frameId }, signal);
      showParked(source, item, frame, false, true, step, receipt, frameId);
      try {
        await archive().note(item.id, step, 'checkpoint-restored', {
          run: active?.identity, buildKey: source.header.buildKey, artifactId: source.header.artifactId, releaseId: source.header.releaseId,
          renderSerial: receipt.renderSerial, geometryEpoch: receipt.geometryEpoch, ...(frameId === undefined ? {} : { frameId }),
        }, { expectedArchiveId: source.id, frameId });
      } catch (error) {
        if (session === owner) {
          show({ ...frame, frameId, restoredFrom: step, renderSerial: receipt.renderSerial, evidenceSaveError: String(error) });
          label(status.textContent + ' · 证据未保存');
        }
      }
      return true;
    } catch (error) {
      if (owner || !unavailableFrame(error)) await stopPreview();
      throw error;
    }
  }
  bind('playtest-restore', async signal => {
    const item = selected(), source = summary!;
    return restoreArchive(source, item, await readTarget(source, selectedPosition(), signal), signal);
  });
  async function resumeTarget({ path, step, frameId, source, owner, checkpoint }: ReturnType<typeof pausedReplay>, signal: AbortSignal) {
    const item = source.paths.find(timeline => timeline.id === path)!;
    if (step >= item.through) throw new PlaytestArchiveError('not_ready', '已到录制末尾');
    const end = await readTarget(source, { timeline: path, step: item.through }, signal);
    await readTarget(source, { timeline: path, step, frameId }, signal);
    if (owner !== session || !isParkedAt(source, path, { step, frameId }))
      throw new PlaytestArchiveError('not_ready', '当前回放停帧已改变');
    return { item, end, rebuild: !!(source.header.clip || retainedStart(source, path)) && checkpoint !== undefined && step > checkpoint };
  }
  async function resumeArchive({ step, source, owner, run, checkpoint }: ReturnType<typeof pausedReplay>,
    { item, end, rebuild }: Awaited<ReturnType<typeof resumeTarget>>, signal: AbortSignal, control?: ReplayControl): Promise<ReplayResult> {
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
    const playback = await settleReplay(source, item, run, step + 1, end, 'resume', result, signal, checkpoint, control);
    if (!source.header.clip && checkpoint !== undefined && result.kind === 'replay-ended' && result.reason === 'diverged'
      && !signal.aborted && summary?.id === source.id) {
      const recovery = await seekArchive(source, item, end, signal, 'resume-recovery', control);
      if (recovery.position?.step === item.through) label('检查点续跑不一致 · 已从起点重新核验至第 ' + item.through + ' 步');
      return { position: recovery.position, verification: playback.verification, recovery: recovery.verification };
    }
    return playback;
  }
  bind('playtest-resume', async signal => {
    const paused = pausedSelection();
    const target = await resumeTarget(paused, signal);
    if (target.rebuild) return resumeArchive(paused, target, signal);
    const abort = new AbortController();
    const done = resumeArchive(paused, target, abort.signal).then(() => {});
    continuation = { abort, done };
    void done.catch(error => label(operationError(error))).finally(() => {
      if (continuation?.done === done) continuation = undefined;
      refreshReplayControls();
    });
  });
  function isParkedAt(source: PlaytestArchiveSummary, path: string, { step, frameId }: FrameAnchor) {
    return parked?.archiveId === source.id && parked.path === path && parked.step === step && parked.frameId === frameId;
  }
  async function startTakeover(source: PlaytestArchiveSummary, head: PlaytestPath, anchor: FrameAnchor, signal: AbortSignal,
    { continueHere, window, onFirstWrite }: { continueHere: boolean; window: number; onFirstWrite?: (receipt: FirstContinuationWrite) => void }) {
    const { step, frameId } = anchor, path = head.id;
    if (source.header.clip) throw new PlaytestArchiveError('clip_read_only', '接管需要打开片段的源归档');
    const checkpointBacked = window > 0 || retainedStart(source, path) > 0;
    if (step >= (checkpointBacked ? Number.MAX_SAFE_INTEGER : MAX_PLAYTEST_STEPS)) throw Error('该时间线已达到录制步数上限');
    if (parked?.checkpoint !== undefined && !source.header.contract.checkpointTakeover) {
      // A visual checkpoint can match without rebuilding enough simulation state for new input.
      if (!(await seekArchive(source, head, anchor, signal, 'takeover')).position)
        throw new PlaytestArchiveError('not_ready', '无法核验接管所需的原输入');
    }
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
    const owner = session, run = active, restoredFrom = parked?.checkpoint;
    if (!owner || !run || !isParkedAt(source, path, anchor))
      throw new PlaytestArchiveError('not_ready', '请先恢复或快进到指定帧');
    const status = await owner.send('describe');
    await readTarget(source, { timeline: path, step, frameId }, signal);
    signal.throwIfAborted();
    if (owner !== session || summary?.id !== source.id || status.mode !== 'parked' || status.step !== step || status.recording !== 'eligible')
      throw new PlaytestArchiveError('not_ready', '接管录制需要已就绪的玩法 Store');
    const rolling = checkpointBacked && status.rollingCapture === true;
    if (!rolling && step >= MAX_PLAYTEST_STEPS) throw Error('归档中的旧试玩驱动已达到录制步数上限');
    const id = 'branch-' + crypto.randomUUID();
    const current = beginRecording(id, step, owner, source.id,
      { path, frameId, restoredFrom, head: continueHere ? head : undefined, onFirstWrite }, window);
    try {
      signal.throwIfAborted();
      const receipt = await owner.send('takeover', { rolling });
      if (!receipt.captureId) throw Error('接管未取得输入代次');
      if (current.receivedThrough === step) signal.throwIfAborted();
    } catch {
      const reason = signal.aborted ? 'takeover-cancelled' : 'takeover-unconfirmed';
      await Promise.all([current.end(reason), active === run ? stopPreview() : undefined]);
      signal.throwIfAborted();
      throw new PlaytestArchiveError('not_ready', '接管未确认，预览已停止');
    }
    continuationRetention.value = 'default';
    label(continueHere ? '续玩已就绪。聚焦游戏并输入新操作，或取消操作。'
      : '分支已就绪。聚焦游戏，输入游戏支持的新操作以接管。');
    dialog.close();
    return { current, run };
  }
  async function takeOver(signal: AbortSignal, continueHere: boolean) {
    const { path, step, frameId, source } = pausedSelection();
    const window = continuationRetention.value === 'default' ? source.header.retentionSteps ?? 0
      : Number(continuationRetention.value) * source.header.contract.tickRate;
    await startTakeover(source, source.paths.find(timeline => timeline.id === path)!, { step, frameId }, signal,
      { continueHere, window });
  }
  bind('playtest-takeover', signal => takeOver(signal, false));
  bind('playtest-continue-here', signal => takeOver(signal, true));
  bind('playtest-compare', async signal => {
    const item = selected(), source = summary!;
    if (source.header.clip || retainedStart(source, item.id)) throw Error('候选验证需要包含第 0 步的完整归档');
    if (!verified || verified.id !== source.id || verified.path !== item.id || verified.through !== item.through)
      throw Error('请先把原构建核验到所选路径末尾');
    const assertion = get<HTMLInputElement>('playtest-assertion').value.trim();
    if (source.header.contract.assertions[assertion] !== 'target')
      throw Error('请输入已声明的候选目标断言');
    const preserveThrough = get<HTMLInputElement>('playtest-preserve-through').valueAsNumber;
    if (!Number.isSafeInteger(preserveThrough) || preserveThrough < 0 || preserveThrough > item.through) throw Error('保持不变的步数超出源记录');
    verifiedCandidate = undefined;
    const mode = get<HTMLSelectElement>('playtest-candidate-mode').value === 'repair' ? 'repair' : 'regression';
    const comparison = new PlaytestCandidateComparison(assertion, preserveThrough, mode);
    const storage = archive();
    const operation = new AbortController();
    const operationSignal = AbortSignal.any([signal, operation.signal]);
    let candidate: PlaytestBuildRun | undefined;
    let declaration: Awaited<ReturnType<typeof readPlaytestBaseline>> | undefined;
    let parked: number | undefined;
    let reason: string | undefined;
    let unbind = () => {};
    try {
      await closeRun();
      label('正在构建和验证候选…');
      candidate = await bindings.startCurrent(operationSignal, 'verify');
      const owner = listen(candidate);
      unbind = owner.subscribe(event => {
        if (event.kind === 'frame' && event.frame) comparison.receive(event.frame);
      });
      declaration = await readPlaytestBaseline(owner, operationSignal);
      if (!declaration.controlled || !compatiblePlaytestCandidate(source.header.contract, declaration.contract))
        throw Error('候选输入或断言契约不兼容');
      comparison.compareInitial(source.header.initial, declaration.initial);
      const terminal = waitParked(owner, operationSignal);
      await owner.prepare(source.header, item.through, item.through, async (first, end) => {
        const frames = await storage.frames(item.id, first, end);
        comparison.expect(frames);
        return frames;
      }, { candidate: true, signal: operationSignal, progress: (step, end) => label('正验证候选第 ' + step + ' / ' + end + ' 步') });
      const result = await terminal;
      operationSignal.throwIfAborted();
      if (result.kind !== 'parked') throw terminalError(result);
      parked = result.step;
      if (comparison.report(item.through, parked).outcome === 'insufficient-evidence') throw Error('候选回执不连续');
    } catch (error) {
      reason = signal.aborted ? 'cancelled' : error instanceof Error ? error.message : String(error);
    } finally { operation.abort(); unbind(); }
    const compared = comparison.report(item.through, parked);
    if (compared.outcome === 'insufficient-evidence') await closeRun();
    const sourceIdentity = {
      archiveId: source.id, schemaVersion: source.schemaVersion, path: item.id, digestThrough: item.through,
      buildKey: source.header.buildKey, artifactId: source.header.artifactId, releaseId: source.header.releaseId,
      recordingRun: source.header.recordingRun, sha256: null as string | null,
    };
    const report = {
      sourceTimelineSha256: null as string | null, source: sourceIdentity,
      buildKey: candidate?.compiled.buildKey ?? null, artifactId: candidate?.compiled.artifactId ?? null,
      releaseId: candidate?.context.releaseId ?? null, runId: candidate?.runId ?? null, run: candidate?.identity ?? null,
      ...compared, ...(reason ? { reason } : {}),
    };
    let evidenceSaveError: string | undefined;
    try {
      if (summary?.id !== source.id || (await storage.summary()).id !== source.id) throw Error('候选验证期间已切换归档');
      sourceIdentity.sha256 = await storage.timelineDigest(item.id, item.through);
      report.sourceTimelineSha256 = sourceIdentity.sha256;
      await storage.note(item.id, compared.through, 'candidate-result', report);
      if (!signal.aborted && compared.outcome === 'verified' && candidate && declaration) {
        verifiedCandidate = { build: candidate, baseline: declaration.initial, contract: declaration.contract, result: report };
      }
    } catch (error) {
      evidenceSaveError = String(error);
    }
    show({ ...report, evidenceSaveError });
    const outcomeLabel = compared.outcome === 'verified' ? '候选验证通过'
      : compared.outcome === 'mismatch' ? '候选验证未通过' + (compared.failure === 'original-target-already-met' ? ' · 原版已经满足目标' : '')
      : '候选证据不足 · ' + reason;
    label(outcomeLabel + (evidenceSaveError ? ' · 证据未保存' : ''));
  });
  function requireIdlePlaytest(signal?: AbortSignal) {
    if (pending || recording || continuation || replayHandoff
      || (replaySteps && replaySteps.abort.signal !== signal) || (replayScrub && replayScrub.abort.signal !== signal))
      throw new PlaytestArchiveError('busy', '请先完成当前试玩操作');
  }

  async function hostReplay<T>(archiveId: string, replay: (source: PlaytestArchiveSummary, signal: AbortSignal) => Promise<T>, signal?: AbortSignal) {
    const source = summary;
    if (!source || source.id !== archiveId) return undefined;
    requireIdlePlaytest(signal);
    return performOperation('playtest-replay-host', async operationSignal => {
      try {
        operationSignal.throwIfAborted();
        const result = await replay(source, operationSignal);
        operationSignal.throwIfAborted();
        return result;
      } catch (error) {
        if (operationSignal.aborted) throw new DOMException('操作已取消', 'AbortError');
        throw error;
      }
    }, signal);
  }

  function replayParked(position: FrameAnchor | null, verification: Awaited<ReturnType<typeof finishReplay>>) {
    return position && verification.run ? { ...position, runId: verification.run.runId } : null;
  }

  async function seekReceipt(source: PlaytestArchiveSummary, target: PlaytestFrameTarget, signal: AbortSignal) {
    const item = source.paths.find(path => path.id === target.timeline)!;
    const { position, verification } = await seekArchive(source, item, target, signal);
    return { schema: 'godotai.playtest.replay-seek/1' as const, archiveId: source.id, timeline: item.id,
      target: { step: target.step, frameId: target.frameId }, parked: replayParked(position, verification), verification };
  }

  function readSeekTarget(source: PlaytestArchiveSummary, selector: PlaytestFrameSelector, signal?: AbortSignal) {
    const { timeline, step } = selector;
    const item = source.paths.find(path => path.id === timeline);
    if (!item || (step !== undefined && (step < firstVisibleStep(source, timeline) || step > item.through)))
      throw new PlaytestArchiveError('frame_unavailable', '指定帧不在时间线当前保留范围内');
    return readTarget(source, selector, signal);
  }

  async function seekFrame({ archiveId, replayId, capture, ...selector }: PlaytestSeekReplayInput, signal?: AbortSignal) {
    if (capture) return seekFrameDuringCapture({ archiveId, runId: capture.runId, captureId: capture.captureId }, selector, signal);
    const { timeline } = selector;
    let address: PlaytestFrameSelector = selector;
    if (replayId !== undefined) {
      signal?.throwIfAborted();
      const source = summary;
      if (source?.id !== archiveId) return undefined;
      const playback = hostPlayback;
      if (!playback || playback.archiveId !== archiveId || playback.replayId !== replayId || playback.timeline !== timeline)
        throw new PlaytestArchiveError('not_ready', '指定的续播已不可用');
      if (replayHandoff || replayScrub || replaySteps) throw new PlaytestArchiveError('busy', '请先完成当前回放定位');
      replayHandoff = true;
      try {
        // Resolve the exact frame before interrupting playback, then keep its identity across the pause.
        const target = await readSeekTarget(source, address, signal);
        address = { timeline, step: target.step, frameId: target.frameId };
        await waitForReplayPause(playback, signal);
      } finally {
        replayHandoff = false;
      }
    }
    return hostReplay(archiveId, async (source, operationSignal) => {
      const receipt = await seekReceipt(source, await readTarget(source, address, operationSignal), operationSignal);
      if (replayId === undefined) return receipt;
      operationSignal.throwIfAborted();
      const previous = replayState;
      const { parked, verification, target } = receipt;
      if (previous?.replayId === replayId) {
        publishReplayState({ ...previous, status: parked ? 'paused' : 'failed', targetStep: target.step,
          runId: verification.run?.runId ?? null, verifiedThrough: verification.verifiedThrough,
          parked: parked && Object.freeze({ ...parked }), reason: verification.reason });
      }
      return { ...receipt, replayId };
    }, signal);
  }

  function startReplaySeekQueue<T>(archiveId: string, {
    playback, prepare, seek, complete, release, run, resolveTarget = readTarget, canCancel,
  }: {
    playback?: typeof hostPlayback;
    prepare?: (source: PlaytestArchiveSummary, signal: AbortSignal) => Promise<void>;
    seek: (source: PlaytestArchiveSummary, target: PlaytestFrameTarget, signal: AbortSignal) => Promise<T>;
    complete?: (result: T) => void;
    release: (abort: AbortController) => void;
    run?: (position: (source: PlaytestArchiveSummary, signal: AbortSignal) => Promise<T | undefined>,
      latest: () => QueuedReplaySeek | undefined, signal: AbortSignal) => Promise<T | undefined>;
    resolveTarget?: (source: PlaytestArchiveSummary, input: { timeline: string; step: number }, signal: AbortSignal) => Promise<PlaytestFrameTarget>;
    canCancel?: () => boolean;
  }) {
    const abort = new AbortController();
    const requests = new Set<QueuedReplaySeek>();
    const latest = () => Array.from(requests).at(-1);
    const stillWanted = (input: QueuedReplaySeek) => {
      const current = latest();
      return !!current && current.timeline === input.timeline && current.step === input.step;
    };
    async function position(source: PlaytestArchiveSummary, operationSignal: AbortSignal) {
      // Reserve the operation synchronously and merge targets queued in this turn.
      await Promise.resolve();
      if (prepare) await prepare(source, operationSignal);
      for (let input = latest(); input; input = latest()) {
        operationSignal.throwIfAborted();
        const { timeline, step } = input;
        if (timeline === undefined || step === undefined) throw new PlaytestArchiveError('not_ready', '回放定位目标尚未确认');
        const target = await resolveTarget(source, { timeline, step }, operationSignal);
        if (!stillWanted(input)) continue;
        const result = await seek(source, target, operationSignal);
        if (stillWanted(input)) {
          operationSignal.throwIfAborted();
          release(abort);
          complete?.(result);
          return result;
        }
      }
      operationSignal.throwIfAborted();
    }
    const done = (async () => {
      if (playback) {
        // Install the queue before pausing so a pause observer can submit a newer target.
        await Promise.resolve();
        await waitForReplayPause(playback, abort.signal);
      }
      return run ? run(position, latest, abort.signal) : hostReplay(archiveId, position, abort.signal);
    })().finally(() => release(abort));

    function enqueue(request: QueuedReplaySeek, signal?: AbortSignal) {
      requests.add(request);
      return new Promise<T | undefined>((resolve, reject) => {
        const cancel = () => {
          if (canCancel && !canCancel()) return;
          requests.delete(request);
          if (!requests.size) abort.abort();
          reject(new DOMException('操作已取消', 'AbortError'));
        };
        signal?.addEventListener('abort', cancel, { once: true });
        void done.then(resolve, reject).finally(() => signal?.removeEventListener('abort', cancel));
      });
    }
    return { archiveId, abort, latest, enqueue };
  }

  function startScrub(archiveId: string) {
    const playback = hostPlayback;
    if (!playback) requireIdlePlaytest();
    const queue = startReplaySeekQueue(archiveId, { playback, seek: seekReceipt, release: abort => {
      if (replayScrub?.abort === abort) replayScrub = undefined;
    } });
    return { ...queue, capture: undefined };
  }

  function clampScrubTarget(source: PlaytestArchiveSummary, { timeline, step }: QueuedReplaySeek) {
    if (timeline === undefined || step === undefined) throw new PlaytestArchiveError('not_ready', '回放定位目标尚未确认');
    const item = source.paths.find(path => path.id === timeline);
    if (!item) throw new PlaytestArchiveError('frame_unavailable', '指定的时间线不存在');
    const first = Math.max(1, firstVisibleStep(source, item.id));
    if (item.through < first) throw new PlaytestArchiveError('not_ready', '该时间线还没有录制帧');
    return { timeline, step: Math.max(first, Math.min(item.through, Math.round(step))) };
  }

  function startCaptureScrub(identity: PlaytestCaptureIdentity) {
    let capture: CommittedCapture | undefined;
    let stopRequested = false;
    const queue = startReplaySeekQueue<Awaited<ReturnType<typeof seekReceipt>> & { capture: CommittedCapture }
      | ReturnType<typeof failedCaptureSeek>>(identity.archiveId, {
      run: (position, latest, signal) => runCapturePositioning(identity, signal, {
        select(current, operationSignal) {
          operationSignal.throwIfAborted();
          const requested = latest();
          if (!requested) throw new DOMException('操作已取消', 'AbortError');
          return clampScrubTarget(current, requested);
        },
        stopping: () => { stopRequested = true; },
        async position(source, committed, selected) {
          capture = committed;
          try { return await position(source, new AbortController().signal); }
          catch (error) {
            const requested = latest() ?? selected;
            return failedCaptureSeek(committed, { timeline: requested.timeline ?? selected.timeline, step: requested.step ?? selected.step }, error);
          }
        },
      }),
      resolveTarget: (source, input, signal) => readTarget(source, clampScrubTarget(source, input), signal),
      async seek(source, target, signal) { return { ...await seekReceipt(source, target, signal), capture: capture! }; },
      release: abort => { if (replayScrub?.abort === abort) replayScrub = undefined; },
      canCancel: () => !stopRequested,
    });
    return { ...queue, capture: identity };
  }

  async function scrubReplay({ archiveId, timeline, step, capture }: PlaytestScrubInput, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const source = summary;
    if (source?.id !== archiveId) return undefined;
    if (replayHandoff || replaySteps) throw new PlaytestArchiveError('busy', '请先完成当前回放定位');
    if (replayScrub && (replayScrub.archiveId !== source.id || replayScrub.abort.signal.aborted))
      throw new PlaytestArchiveError('busy', '上一次拖动定位正在结束');
    if (capture) {
      if (!source.paths.some(path => path.id === timeline))
        throw new PlaytestArchiveError('frame_unavailable', '指定的时间线不存在');
      const previous = replayScrub?.capture;
      if (replayScrub && !previous) throw new PlaytestArchiveError('busy', '请先完成当前回放定位');
      if (previous && (previous.runId !== capture.runId || previous.captureId !== capture.captureId))
        throw new PlaytestArchiveError('not_ready', '指定的试玩录制已不可用');
      const batch = replayScrub ??= startCaptureScrub({ archiveId, runId: capture.runId, captureId: capture.captureId });
      return batch.enqueue({ timeline, step: Math.round(step) }, signal);
    }
    if (replayScrub?.capture) throw new PlaytestArchiveError('busy', '请先完成当前回放定位');
    const target = clampScrubTarget(source, { timeline, step });
    const batch = replayScrub ??= startScrub(source.id);
    return batch.enqueue(target, signal);
  }

  function expectReplayPosition(input: PlaytestReplayInput & { runId: string }) {
    const paused = pausedReplay();
    if (input.runId !== paused.run.runId || input.timeline !== paused.path
      || input.step !== undefined && input.step !== paused.step || input.frameId !== undefined && input.frameId !== paused.frameId)
      throw new PlaytestArchiveError('not_ready', '指定的回放停帧已不可用');
    return paused;
  }

  async function readRenderEvidence(input: PlaytestReplayInput & { runId: string }, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (summary?.id !== input.archiveId) return undefined;
    const paused = expectReplayPosition(input);
    const probe = await captureParkedRender(paused, signal, true);
    const { buildKey, artifactId, releaseId } = paused.source.header;
    return { schema: 'godotai.playtest.render-evidence/1' as const, archiveId: paused.archiveId,
      timeline: paused.path, step: paused.step, frameId: paused.frameId, build: { buildKey, artifactId, releaseId }, ...probe };
  }

  function playbackReceipt({ position, verification, recovery }: ReplayResult) {
    const final = recovery ?? verification;
    return { parked: replayParked(position, final), paused: final.phase === 'pause' && !!position,
      verification, ...(recovery && { recovery }) };
  }

  async function resumeReplay(input: PlaytestReplayInput & { runId: string; rate?: number }, signal?: AbortSignal) {
    const operation = hostReplay(input.archiveId, async (source, operationSignal) => {
      const paused = expectReplayPosition(input);
      const target = await resumeTarget(paused, operationSignal);
      const driver = await paused.owner.send('describe');
      operationSignal.throwIfAborted();
      expectReplayPosition(input);
      const rateSupported = isPlaytestReplayRate(driver.playbackRate);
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
      const done = Promise.resolve().then(() => resumeArchive(paused, target, operationSignal,
        { signal: pause.signal, from: paused.step, report, rate: rateControl }));
      const playback = { archiveId: source.id, replayId, timeline: paused.path, pause, done, report,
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
      publishReplayState({ archiveId: source.id, replayId, timeline: paused.path, runId: paused.run.runId,
        status: 'preparing', fromStep: paused.step, targetStep: target.end.step, verifiedThrough: paused.step, rate, rateSupported, parked: null });
      let terminal: PlaytestReplayState | undefined;
      try {
        const replay = await done;
        operationSignal.throwIfAborted();
        const receipt = playbackReceipt(replay);
        const verification = replay.recovery ?? replay.verification;
        const previous = current();
        if (previous) terminal = { ...previous, status: receipt.parked ? (receipt.paused ? 'paused' : 'ended') : 'failed',
          runId: verification.run?.runId ?? previous.runId, verifiedThrough: verification.verifiedThrough,
          parked: receipt.parked && Object.freeze({ ...receipt.parked }), ...(verification.reason && { reason: verification.reason }) };
        return { schema: 'godotai.playtest.replay-resume/1' as const, archiveId: source.id, replayId, timeline: paused.path,
          from: { step: paused.step, frameId: paused.frameId, runId: paused.run.runId },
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
    }, signal);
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

  function requestReplayPause(playback: NonNullable<typeof hostPlayback>) {
    playback.pause.abort();
    playback.report({ status: 'pausing' });
  }

  async function waitForReplayPause(playback: NonNullable<typeof hostPlayback>, signal?: AbortSignal) {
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
    if (signal?.aborted) throw new DOMException('操作已取消', 'AbortError');
    requestReplayPause(playback);
    return { schema: 'godotai.playtest.replay-pause/1' as const, archiveId, replayId, timeline: playback.timeline,
      ...playbackReceipt(await playback.done) };
  }

  async function resetReplay(source: PlaytestArchiveSummary, item: PlaytestPath, signal: AbortSignal) {
    const first = Math.max(1, firstVisibleStep(source, item.id));
    const target = await readTarget(source, { timeline: item.id, step: first }, signal);
    const { position, verification } = await seekArchive(source, item, target, signal, 'stop');
    return { schema: 'godotai.playtest.replay-stop/1' as const, archiveId: source.id, timeline: item.id,
      target: { step: target.step, frameId: target.frameId }, parked: replayParked(position, verification), verification };
  }

  async function stopReplay(input: PlaytestStopReplayInput, signal?: AbortSignal) {
    const { archiveId } = input;
    signal?.throwIfAborted();
    const source = summary;
    if (source?.id !== archiveId) return undefined;
    if (input.capture !== undefined) {
      if (replayHandoff || replayScrub || replaySteps) throw new PlaytestArchiveError('busy', '请先完成当前回放定位');
      const { runId, captureId } = input.capture;
      return resetCapture({ archiveId, runId, captureId }, signal);
    }
    const { timeline, replayId } = input;
    const item = source.paths.find(path => path.id === timeline);
    if (!item) throw new PlaytestArchiveError('frame_unavailable', '指定的时间线不存在');
    const first = Math.max(1, firstVisibleStep(source, timeline));
    if (item.through < first) throw new PlaytestArchiveError('not_ready', '该时间线还没有录制帧');
    if (replayHandoff || replayScrub || replaySteps) throw new PlaytestArchiveError('busy', '请先完成当前回放定位');
    const playback = hostPlayback;
    const matchingReplayId = replayState?.timeline === timeline ? replayState.replayId : null;
    if ((playback && (playback.archiveId !== archiveId || playback.timeline !== timeline))
      || (replayId !== undefined && replayId !== matchingReplayId))
      throw new PlaytestArchiveError('not_ready', '指定的续播已不可用');

    if (playback) {
      // Reserve the handoff from the playback operation to the reset, including pause observers.
      replayHandoff = true;
      try {
        await waitForReplayPause(playback, signal);
      } finally {
        replayHandoff = false;
      }
    }
    return hostReplay(archiveId, async (current, operationSignal) => {
      const receipt = await resetReplay(current, item, operationSignal);
      const { parked: reset, verification } = receipt;
      const previous = replayState;
      if (previous && previous.replayId === matchingReplayId) {
        publishReplayState({ ...previous, status: reset ? 'stopped' : operationSignal.aborted ? 'cancelled' : 'failed',
          targetStep: receipt.target.step, runId: verification.run?.runId ?? null, verifiedThrough: verification.verifiedThrough,
          parked: reset && Object.freeze({ ...reset }), reason: verification.reason });
      }
      return { ...receipt, replayId: matchingReplayId };
    }, signal);
  }

  function startSteps(source: PlaytestArchiveSummary, input: PlaytestStepReplayInput) {
    const { timeline, replayId, capture } = input;
    const identity = capture && { archiveId: source.id, runId: capture.runId, captureId: capture.captureId };
    const playback = replayId === undefined ? undefined : hostPlayback;
    let origin: ReturnType<typeof stepOrigin> | undefined;
    let completedCapture: CommittedCapture | undefined;
    let stopRequested = false;

    function stepOrigin(current: PlaytestArchiveSummary, timeline: string, from: ReplayPark) {
      const path = current.paths.find(item => item.id === timeline);
      if (!path) throw new PlaytestArchiveError('frame_unavailable', '指定的时间线不存在');
      return { from, path, first: Math.max(1, firstVisibleStep(current, path.id)) };
    }

    if (input.capture === undefined && input.replayId === undefined) {
      requireIdlePlaytest();
      const paused = expectReplayPosition(input);
      origin = stepOrigin(source, paused.path, { step: paused.step, frameId: paused.frameId, runId: paused.run.runId });
    } else if (replayId !== undefined && (!playback || playback.archiveId !== source.id
      || playback.replayId !== replayId || playback.timeline !== timeline)) {
      throw new PlaytestArchiveError('not_ready', '指定的续播已不可用');
    }
    const waiting: { request: QueuedReplaySeek; prior?: QueuedReplaySeek; delta: number }[] = [];
    const applyStep = (at: NonNullable<typeof origin>, base: number, delta: number) =>
      Math.max(at.first, Math.min(at.path.through, base + delta));
    type StepReceipt = {
      schema: 'godotai.playtest.replay-step/1'; archiveId: string; timeline: string; from: ReplayPark; target: FrameAnchor;
      moved: boolean; parked: ReplayPark | null; verification: ReplayVerification | null; replayId?: string;
      capture?: CommittedCapture; targetError?: 'frame_unavailable'; parkingError?: string;
    };
    const queue = startReplaySeekQueue<StepReceipt>(input.archiveId, {
      playback,
      run: identity && ((position, latest, signal) => runCapturePositioning(identity, signal, {
        select() {
          if (!recording?.receivedThrough) throw new PlaytestArchiveError('not_ready', '当前录制还没有可用于跳步的帧');
        },
        stopping: () => { stopRequested = true; },
        async position(current, committed) {
          completedCapture = committed;
          try { return await position(current, new AbortController().signal); }
          catch (error) {
            const from = origin?.from ?? { step: committed.recording.committedThrough, runId: committed.runId };
            const address = { timeline: committed.timeline, step: latest()?.step ?? from.step };
            return { ...failedCaptureSeek(committed, address, error), schema: 'godotai.playtest.replay-step/1', from, moved: false };
          }
        },
      })),
      canCancel: () => !stopRequested,
      async prepare(current, signal) {
        if (completedCapture) {
          const { timeline, runId, recording } = completedCapture;
          const { step, frameId } = await readTarget(current, { timeline, step: recording.committedThrough }, signal);
          origin = stepOrigin(current, timeline, { step, frameId, runId });
        } else {
          const previous = replayState;
          const from = origin?.from ?? (previous?.replayId === replayId ? previous?.parked : null);
          if (!from || timeline === undefined) throw new PlaytestArchiveError('not_ready', '指定的续播未停在已核验帧');
          await readTarget(current, { timeline, step: from.step, frameId: from.frameId }, signal);
          expectReplayPosition({ archiveId: current.id, timeline, ...from });
          origin = stepOrigin(current, timeline, from);
        }
        // Keep each admitted request's predecessor, even if that predecessor was later cancelled.
        for (const { request, prior, delta } of waiting) {
          request.timeline = origin.path.id;
          request.step = applyStep(origin, prior?.step ?? origin.from.step, delta);
        }
        waiting.length = 0;
      },
      async seek(current, target, signal) {
        const { from, path } = origin!;
        const details = { schema: 'godotai.playtest.replay-step/1' as const, archiveId: current.id, timeline: path.id, from,
          target: { step: target.step, frameId: target.frameId }, ...(replayId && { replayId }),
          ...(completedCapture && { capture: completedCapture }) };
        if (target.step === from.step && active?.runId === from.runId && isParkedAt(current, path.id, from))
          return { ...details, moved: false, parked: from, verification: null };
        const { position, verification } = await seekArchive(current, path, target, signal, 'step');
        return { ...details, moved: !!position && target.step !== from.step, parked: replayParked(position, verification), verification };
      },
      complete(result) {
        const previous = replayState;
        if (!replayId || previous?.replayId !== replayId) return;
        const { parked, target, verification } = result;
        if (!verification && target.step === previous.targetStep) return;
        publishReplayState({ ...previous, status: verification ? (parked ? 'paused' : 'failed') : previous.status,
          targetStep: target.step, runId: parked?.runId ?? verification?.run?.runId ?? null,
          verifiedThrough: verification?.verifiedThrough ?? parked?.step ?? null,
          parked: parked && Object.freeze({ ...parked }), reason: verification?.reason });
      },
      release: abort => { if (replaySteps?.abort === abort) replaySteps = undefined; },
    });

    function enqueueStep(input: PlaytestStepReplayInput, signal?: AbortSignal) {
      if (input.archiveId !== source.id || input.timeline !== timeline || input.replayId !== replayId
        || input.capture?.runId !== identity?.runId || input.capture?.captureId !== identity?.captureId)
        throw new PlaytestArchiveError('not_ready', '指定的回放或录制会话已不可用');
      if (!identity && replayId === undefined) {
        const from = origin?.from;
        if (!from || input.runId !== from.runId || input.step !== undefined && input.step !== from.step
          || input.frameId !== undefined && input.frameId !== from.frameId)
          throw new PlaytestArchiveError('not_ready', '指定的回放停帧已不可用');
      }
      const prior = queue.latest();
      const request: QueuedReplaySeek = {};
      if (origin) {
        request.timeline = origin.path.id;
        request.step = applyStep(origin, prior?.step ?? origin.from.step, input.delta);
      } else waiting.push({ request, prior, delta: input.delta });
      return queue.enqueue(request, signal);
    }
    return { abort: queue.abort, enqueueStep };
  }

  async function stepReplay(input: PlaytestStepReplayInput, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const source = summary;
    if (source?.id !== input.archiveId) return undefined;
    if (replayHandoff || replayScrub || replaySteps?.abort.signal.aborted)
      throw new PlaytestArchiveError('busy', '请先完成当前回放定位');
    const batch = replaySteps ??= startSteps(source, input);
    return batch.enqueueStep(input, signal);
  }

  async function continueFromFrame(input: PlaytestContinuationInput, signal?: AbortSignal) {
    const source = summary;
    if (!source || source.id !== input.archiveId) return undefined;
    requireIdlePlaytest();
    if (liveSharing) throw new PlaytestArchiveError('busy', '请先完成当前试玩分享');
    return performOperation('playtest-host-continue', async operationSignal => {
      const { tickRate } = source.header.contract;
      const window = input.retentionSeconds === undefined ? source.header.retentionSteps ?? 0 : input.retentionSeconds * tickRate;
      const cancelled = () => new DOMException('操作已取消', 'AbortError');
      let resolveFirstWrite!: (receipt: FirstContinuationWrite) => void;
      const firstWrite = new Promise<FirstContinuationWrite>(resolve => { resolveFirstWrite = resolve; });
      const { target, current, run } = await (async () => {
        try {
          operationSignal.throwIfAborted();
          if (source.header.clip) throw new PlaytestArchiveError('clip_read_only', '接管需要打开片段的源归档');
          if (window && !supportsPlaytestRetention(source.header.contract))
            throw new PlaytestArchiveError('not_ready', '滚动保留需要可独立恢复的检查点');
          const target = await readTarget(source, input, operationSignal);
          const head = source.paths.find(item => item.id === target.timeline)!;
          if (!isParkedAt(source, head.id, target)) {
            const ready = source.header.contract.checkpointTakeover
              ? await restoreArchive(source, head, target, operationSignal)
              : !!(await seekArchive(source, head, target, operationSignal, 'takeover')).position;
            if (!ready) throw new PlaytestArchiveError('not_ready', '无法恢复指定的接管帧');
          }
          const capture = await startTakeover(source, head, target, operationSignal,
            { continueHere: input.mode === 'replace', window, onFirstWrite: resolveFirstWrite });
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
          if (result.reason === 'write-unconfirmed' || result.reason === 'write-conflict')
            throw new PlaytestWriteUnconfirmedError('归档写入结果待确认');
          if (result.reason === 'takeover-cancelled') throw cancelled();
          throw new PlaytestArchiveError('not_ready', '未取得首帧提交回执 · ' + result.reason);
        })]);
        return { schema: 'godotai.playtest.continuation/1' as const, archiveId: source.id, runId: receipt.runId,
          source: { timeline: target.timeline, step: target.step, ...(target.frameId === undefined ? {} : { frameId: target.frameId }) },
          mode: input.mode, timeline: receipt.path, keptBranch: receipt.path !== target.timeline, retentionSeconds: window / tickRate,
          range: { first: receipt.retainedFrom, last: receipt.through } };
      } finally { operationSignal.removeEventListener('abort', cancel); }
    }, signal);
  }

  function expectCapture({ runId, captureId: requestedCaptureId }: PlaytestCaptureIdentity) {
    const target = recordingTarget, owner = recordingOwner;
    if (!target || !recording || !owner || owner !== session || active?.runId !== runId || captureId !== requestedCaptureId)
      throw new PlaytestArchiveError('not_ready', '指定的试玩录制已不可用');
    return { target, owner };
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
      || reason === 'finalize-failed' || result.finalizationError
      || !emptyBranch && (item.through !== committedThrough || item.state !== reason)) {
      if (active?.runId === runId) await stopPreview().catch(() => {});
      throw new PlaytestWriteUnconfirmedError('归档最终写入或时间线状态待确认');
    }
    return { source, result, item, emptyBranch, range: { first: retainedStart(source, item.id), last: item.through } };
  }

  async function runCapturePositioning<S, T>(input: PlaytestCaptureIdentity, signal: AbortSignal | undefined, {
    select, stopping, position,
  }: {
    select: (source: PlaytestArchiveSummary, signal: AbortSignal) => S | Promise<S>;
    stopping?: () => void;
    position: (source: PlaytestArchiveSummary, capture: CommittedCapture, selected: S) => Promise<T>;
  }) {
    const { archiveId, runId } = input;
    if (summary?.id !== archiveId) return undefined;
    if (pending || continuation || liveSharing) throw new PlaytestArchiveError('busy', '请先完成当前试玩操作');
    const { target, owner } = expectCapture(input);
    return performOperation('playtest-replay-seek-capture', async operationSignal => {
      let selected: S;
      try {
        operationSignal.throwIfAborted();
        const current = await archive().summary();
        if (current.id !== archiveId || summary?.id !== archiveId) throw new PlaytestArchiveError('not_ready', '当前归档已切换');
        selected = await select(current, operationSignal);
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
        stopping?.();
        stopped = await owner.send('end-recording', { forSeek: true });
      } catch (error) {
        const reason = error instanceof Error ? error.message : '';
        if (reason === 'capture-input-pending' || reason === 'step-settling')
          throw new PlaytestArchiveError('busy', '请等待当前录制消费已接收的输入');
        if (reason === 'capture-not-active') throw new PlaytestArchiveError('not_ready', '指定的试玩录制已不可用');
        throw new PlaytestWriteUnconfirmedError('未能确认录制已安全停稳', { cause: error });
      }
      if (stopped.captureSeek !== true || !Number.isSafeInteger(stopped.step))
        throw new PlaytestWriteUnconfirmedError('录制停帧回执无效');

      // The driver has closed this capture. Confirm its writes and report the outcome even after caller cancellation.
      const { source, item, range, result } = await commitCapture(target, runId, stopped);
      if (result.reason !== 'complete' || result.committedThrough !== stopped.step)
        throw new PlaytestWriteUnconfirmedError('未能确认全部已录制帧的写入');
      return position(source, { ...input, timeline: item.id, range, recording: result }, selected);
    }, signal);
  }

  function failedCaptureSeek(capture: CommittedCapture, { timeline, step, frameId }: FrameAnchor & { timeline: string }, error: unknown) {
    label('录制已写入 · ' + operationError(error));
    const receipt = { schema: 'godotai.playtest.replay-seek/1' as const, archiveId: capture.archiveId, timeline,
      target: { step, frameId }, parked: null, verification: null, capture };
    return unavailableFrame(error) ? { ...receipt, targetError: 'frame_unavailable' as const }
      : { ...receipt, parkingError: operationError(error) };
  }

  async function resetCapture(input: PlaytestCaptureIdentity, signal?: AbortSignal) {
    return runCapturePositioning(input, signal, {
      select: () => undefined,
      async position(source, capture) {
        const { archiveId, timeline } = capture;
        const item = source.paths.find(path => path.id === timeline)!;
        const first = Math.max(1, firstVisibleStep(source, timeline));
        const hasFrames = item.through >= first;
        const receipt = { schema: 'godotai.playtest.replay-stop/1' as const, archiveId, timeline,
          target: null, parked: null, verification: null, capture };
        try {
          if (hasFrames) return { ...await resetReplay(source, item, new AbortController().signal), capture };
          if (active?.runId === capture.runId) await stopPreview();
          return receipt;
        } catch (error) {
          if (hasFrames) return { ...failedCaptureSeek(capture, { timeline, step: first }, error), schema: receipt.schema };
          const parkingError = operationError(error);
          label('录制已写入 · ' + parkingError);
          return { ...receipt, parkingError };
        }
      },
    });
  }

  async function seekFrameDuringCapture(input: PlaytestCaptureIdentity, selector: PlaytestFrameSelector, signal?: AbortSignal) {
    return runCapturePositioning(input, signal, {
      select: (current, operationSignal) => readSeekTarget(current, selector, operationSignal),
      async position(source, capture, { timeline, step, frameId }) {
        const address = { timeline, step, frameId };
        try {
          const replaySignal = new AbortController().signal;
          const receipt = await seekReceipt(source, await readSeekTarget(source, address, replaySignal), replaySignal);
          return { ...receipt, capture };
        } catch (error) { return failedCaptureSeek(capture, address, error); }
      },
    });
  }

  async function finishCapture(input: PlaytestCaptureIdentity, signal?: AbortSignal) {
    const { archiveId, runId, captureId: requestedCaptureId } = input;
    if (summary?.id !== archiveId) return undefined;
    if (pending || continuation) throw new PlaytestArchiveError('busy', '请先完成当前试玩操作');
    const { target } = expectCapture(input);
    return performOperation('playtest-host-finish', async operationSignal => {
      if (operationSignal.aborted) throw new DOMException('操作已取消', 'AbortError');
      const { source, result, item, emptyBranch, range } = await commitCapture(target, runId);
      const { committedThrough } = result;

      // The owned capture is already closed. Finish restoring the committed frame even if the caller aborts.
      const replaySignal = new AbortController().signal;
      let position: (FrameAnchor & { runId: string }) | null = null;
      let parkingError: string | undefined;
      try {
        if (committedThrough > 0) {
          const anchor = await readTarget(source, { timeline: item.id, step: committedThrough, frameId: emptyBranch?.frameId }, replaySignal);
          if (!isParkedAt(source, item.id, anchor)) {
            const ready = source.header.contract.checkpointTakeover
              ? await restoreArchive(source, item, anchor, replaySignal)
              : !!(await seekArchive(source, item, anchor, replaySignal)).position;
            if (!ready) throw Error('无法恢复最后提交的录制帧');
          }
          if (!active || !isParkedAt(source, item.id, anchor)) throw Error('停帧预览已失效');
          position = { step: anchor.step, ...(anchor.frameId === undefined ? {} : { frameId: anchor.frameId }), runId: active.runId };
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
      const current = parked?.archiveId === source.id && active && session ? parked : undefined;
      const playhead = current ? { timeline: current.path, step: current.step, frameId: current.frameId } : null;
      const snapshot = await archive().exportSnapshot(source.id, playhead, operationSignal);
      return { schema: 'godotai.playtest.archive-export/1' as const, archiveId: source.id, ...snapshot };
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

  async function shareRecording<T>(archiveId: string, share: (selection: { timeline: string; firstCaptureStep: number }) => Promise<T>) {
    if (summary?.id !== archiveId) return undefined;
    const target = recordingTarget;
    const timeline = target?.path();
    if (!recording || recording.stopping || !target || !timeline)
      throw new PlaytestArchiveError('not_ready', '当前录制尚未提交可分享的帧');
    if (pending || continuation || liveSharing) throw new PlaytestArchiveError('busy', '请先完成当前试玩操作');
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
    const { archiveId, recentSteps, replayPrefix } = input;
    return shareRecording(archiveId, selection => {
      if (captureAssets?.archiveId !== archiveId)
        throw new PlaytestArchiveError('not_ready', '当前录制的快照资产不可用');
      return archive().exportLiveCaptureShare(archiveId, { ...selection, recentSteps, replayPrefix }, captureAssets.assets, signal);
    });
  }

  refreshReplayControls();
  return {
    context: archiveContext,
    getReplayState,
    subscribeReplayState,
    seekFrame,
    readRenderEvidence,
    scrubReplay,
    resumeReplay,
    pauseReplay,
    stopReplay,
    setReplayRate,
    stepReplay,
    continueFromFrame,
    finishCapture,
    openFrameLink,
    exportFullArchive,
    openFullArchive,
    async frame(input: { archiveId: string } & PlaytestFrameSelector, signal?: AbortSignal) {
      const current = archiveContext();
      if (!current || current.archiveId !== input.archiveId) return undefined;
      return { archiveId: input.archiveId, build: current.build,
        ...await archive().frameEvidence(input.archiveId, input.timeline, input.step, signal, input.frameId) };
    },
    async diff(input: { archiveId: string; from: PlaytestFrameSelector; to: PlaytestFrameSelector; field?: string }, signal?: AbortSignal) {
      if (summary?.id !== input.archiveId) return undefined;
      return archive().frameDiff(input.archiveId, input.from, input.to, input.field, signal);
    },
    async storePlan(input: { archiveId: string; tasks: readonly PlaytestStoreTask[] }, signal?: AbortSignal) {
      const current = archiveContext();
      if (!current || current.archiveId !== input.archiveId) return undefined;
      return { archiveId: input.archiveId, build: current.build,
        ...await archive().storePlan(input.archiveId, input.tasks, signal) };
    },
    async exportFeedbackShare(input: { archiveId: string } & PlaytestFeedbackShareSelection, signal?: AbortSignal) {
      const { archiveId, timeline, feedbackId, before, after, step, frameId, replayPrefix } = input;
      return exportSharedClip(archiveId, operationSignal =>
        archive().exportFeedbackShare(archiveId, { timeline, feedbackId, before, after, step, frameId, replayPrefix }, operationSignal), signal);
    },
    async exportCaptureShare(input: { archiveId: string } & PlaytestCaptureShareSelection, signal?: AbortSignal) {
      const { archiveId, timeline, from, to, replayPrefix } = input;
      return exportSharedClip(archiveId, operationSignal =>
        archive().exportCaptureShare(archiveId, { timeline, from: clipAddress(from), to: clipAddress(to), replayPrefix }, operationSignal), signal);
    },
    exportLiveCaptureShare,
    async openFeedbackClip(file: File, signal?: AbortSignal) {
      const { imported, clip, receipt } = await openSharedClip(
        (operationSignal, progress) => archive().openFeedbackClip(file, operationSignal, progress), signal);
      return { schema: 'godotai.playtest.feedback-replay/1' as const, ...receipt,
        feedback: { ...clip.feedbackTarget!, text: imported.feedback.text } };
    },
    async openCaptureClip(file: File, startAt?: PlaytestClipAddress, signal?: AbortSignal) {
      const { receipt } = await openSharedClip(
        (operationSignal, progress) => archive().openCaptureClip(file, startAt && clipAddress(startAt), operationSignal, progress), signal);
      return { schema: 'godotai.playtest.capture-replay/1' as const, ...receipt };
    },
  };
}
