import { PlaytestArchiveError, PlaytestContinuationError, PlaytestHeadChangedError, PlaytestWriteConflictError,
  type PlaytestArchive, type PlaytestArchiveVersion, type PlaytestAsset, type PlaytestAssetBlob, type PlaytestContinuationExpectation,
  type PlaytestForkExpectation,
  type PlaytestHeader, type PlaytestPath, type PlaytestExcerpt, type PlaytestExcerptSelection, type PlaytestFeedback, type PlaytestFrameTarget,
  type PlaytestFeedbackClipSelection, type PlaytestFeedbackLinkTarget, type PlaytestFeedbackShare, type PlaytestFeedbackShareSelection,
  type PlaytestCaptureShare, type PlaytestCaptureShareSelection, type PlaytestClipAddress, type PlaytestLiveCaptureShareSelection,
  correlateStoreResults, type StorePlanOptions, type PlaytestBranchOrigin, type PlaytestStoreTask } from './archive.js';
import type { PlaytestFramePosition, PlaytestFrameSelector } from './frame-selection.js';
import type { PlaytestFrame, PlaytestValue } from './game.js';
import { CAPTURE_PART_BYTES, captureScope, transferCapture } from './capture-transfer.js';
import { playtestJSON } from './playtest-data.js';
import { PlaytestWriteUnconfirmedError } from './recording.js';
import { PlaytestCaptureChangedError, type PlaytestCaptureWriteLease } from './capture-writes.js';
export type { PlaytestCaptureWriteLease } from './capture-writes.js';

export interface PlaytestArchiveSummary {
  revision?: string | null;
  id: string;
  schemaVersion: PlaytestArchiveVersion;
  header: PlaytestHeader;
  paths: PlaytestPath[];
  updatedAt?: string;
  retainedFrom?: number;
  visibleStart?: number;
  activeTimeline?: string;
}
export interface PlaytestFrameLinkResult {
  summary: PlaytestArchiveSummary;
  target: PlaytestFrameTarget;
  feedback?: PlaytestFeedback;
}
export type PlaytestCaptureFrame = Pick<PlaytestFrameTarget, 'timeline' | 'step' | 'frameId'>
  & Pick<PlaytestFrame, 'store' | 'input' | 'assertions'>;
export interface PlaytestArchiveOpenResult {
  summary: PlaytestArchiveSummary;
  target?: PlaytestFrameTarget;
  feedback?: PlaytestFeedback;
}
export type PlaytestArchiveBuild = Pick<PlaytestHeader, 'buildKey' | 'artifactId'>
  & Partial<Pick<PlaytestHeader, 'releaseId' | 'descriptorHash' | 'candidateId'>>;
export type PlaytestArchiveSelection = { timeline: string; recordingRunId?: string; feedbackId?: string;
  step?: number; frameId?: string };
export interface PlaytestArchiveSnapshot {
  file: File;
  recordingRunId: string;
  schemaVersion: PlaytestArchiveVersion;
  paths: PlaytestPath[];
  updatedAt?: string;
  playhead: PlaytestFramePosition | null;
}
type ArchiveTimestamp = { archiveId: string; updatedAt: string };
type ArchiveErrorCode = PlaytestArchiveError['code'] | PlaytestContinuationError['code'] | PlaytestHeadChangedError['code']
  | PlaytestWriteConflictError['code'] | PlaytestCaptureChangedError['code'];
type Result<T> = { id: number; value?: T; archiveTimestamp?: ArchiveTimestamp; error?: string; unconfirmed?: boolean; code?: ArchiveErrorCode; progress?: { completed: number; total: number } };
const archiveWriteTimeout = 5_000;
const archiveOperationTimeout = 120_000;
const captureFrameTimeout = 2_000;

function archiveError(message: string, code?: ArchiveErrorCode) {
  switch (code) {
    case 'E_PLAYTEST_HEAD_CHANGED': return new PlaytestHeadChangedError(message);
    case 'E_PLAYTEST_WRITE_CONFLICT': return new PlaytestWriteConflictError(message);
    case 'E_PLAYTEST_CAPTURE_CHANGED': return new PlaytestCaptureChangedError(message);
    case 'E_PLAYTEST_HEAD_BUSY': case 'E_PLAYTEST_STEP_RANGE': case 'E_PLAYTEST_SUFFIX_OCCUPIED':
      return new PlaytestContinuationError(code, message);
    default: return code ? new PlaytestArchiveError(code, message) : new Error(message);
  }
}

export class BrowserPlaytestStore {
  private static captureGeneration = 0;
  static nextCaptureGeneration() { return ++this.captureGeneration; }

  private sequence = 0;
  private pending = new Map<number, {
    finish(message: Result<unknown>): void;
    progress?: (completed: number, total: number) => void;
  }>();
  private closed = false;
  private archiveTimestamp?: ArchiveTimestamp;

  get available() { return !this.closed; }

  committedUpdatedAt(archiveId: string) {
    if (this.archiveTimestamp?.archiveId === archiveId) return this.archiveTimestamp.updatedAt;
  }

  constructor(private readonly worker: Worker) {
    worker.addEventListener('message', ({ data }: MessageEvent<Result<unknown> | { startupError: string }>) => {
      if ('startupError' in data) {
        this.close(data.startupError);
        return;
      }
      const call = this.pending.get(data.id);
      if (!call) return;
      if (data.progress) call.progress?.(data.progress.completed, data.progress.total);
      else {
        if (data.archiveTimestamp) this.archiveTimestamp = data.archiveTimestamp;
        call.finish(data);
      }
    });
    worker.addEventListener('error', () => this.close('Playtest archive Worker failed'));
    worker.addEventListener('messageerror', () => this.close('Playtest archive Worker response could not be read'));
  }

  close(reason = 'Playtest archive Worker closed') {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
    for (const [id, call] of this.pending) call.finish({ id, error: reason, unconfirmed: true });
  }

  private request<T>(op: string, fields: object = {}, signal?: AbortSignal, progress?: (completed: number, total: number) => void): Promise<T> {
    const durableReceipt = op === 'create-branch' && 'checkout' in fields && fields.checkout === true
      || ['claim-capture', 'append', 'finish', 'fork-and-append-first', 'continue-and-append-first'].includes(op);
    // Finishing a rolling recording can wait for the in-flight share to release its pinned frames.
    const waitForSnapshot = op === 'finish' && 'window' in fields
      && (fields.window === true || typeof fields.window === 'number' && fields.window > 0);
    const timeout = op === 'capture-frame' ? captureFrameTimeout : waitForSnapshot ? archiveOperationTimeout + archiveWriteTimeout
      : durableReceipt || op === 'capture-part' || op === 'capture-baseline' ? archiveWriteTimeout : archiveOperationTimeout;
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed) return Promise.reject(durableReceipt ? new PlaytestWriteUnconfirmedError('Playtest archive Worker closed')
      : Error('Playtest archive Worker closed'));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        if (!this.closed) this.worker.postMessage({ op: 'cancel', target: id });
        if (op === 'capture-frame' && signal?.aborted) finish({ id, error: '历史帧查询已取消' });
      };
      const timer = setTimeout(() => {
        if (op === 'capture-frame') {
          cancel();
          finish({ id, error: '历史帧查询超时' });
          return;
        }
        if (op === 'export-live-capture-share' || op === 'export-live-snapshot') {
          cancel();
          finish({ id, error: '等待录制快照导出超时' });
          return;
        }
        // Do not keep accepting writes on a transport whose last commit is unknown.
        this.close('Playtest archive Worker timed out; reopen to recover the committed prefix');
      }, timeout);
      const finish = (message: Result<unknown>) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.pending.delete(id);
        if (signal?.aborted && (op === 'checkpoint-store-history' || op === 'frames' || op === 'frame-target') && !message.error) {
          reject(signal.reason);
          return;
        }
        if (message.error) reject(message.unconfirmed && durableReceipt ? new PlaytestWriteUnconfirmedError(message.error)
          : archiveError(message.error, message.code));
        else resolve(message.value as T);
      };
      this.pending.set(id, { finish, progress });
      signal?.addEventListener('abort', cancel, { once: true });
      try { this.worker.postMessage({ id, op, ...fields }); }
      catch (error) { finish({ id, error: String(error) }); }
    });
  }

  private async capturePayload<T>(op: string, fields: object, field: 'header' | 'frames' | 'frame', payload: unknown,
    scope: string): Promise<T> {
    const text = field === 'frames' ? '[' + (payload as PlaytestFrame[]).map(playtestJSON).join(',') + ']'
      : field === 'frame' ? playtestJSON(payload) : JSON.stringify(payload);
    if (text.length < CAPTURE_PART_BYTES / 3)
      return this.request<T>(op, { ...fields, [field]: payload });
    const bytes = new TextEncoder().encode(text);
    if (bytes.length <= CAPTURE_PART_BYTES)
      return this.request<T>(op, { ...fields, [field]: payload });
    let token: string | undefined;
    try {
      const transfer = await transferCapture(scope, bytes, async part => {
        token = part.manifest.id;
        await this.request<void>('capture-part', { part });
      });
      return await this.request<T>(op, { ...fields, transfer });
    } catch (error) {
      if (token && this.available) await this.request<void>('cancel-capture-parts', { token }).catch(() => {});
      throw error;
    }
  }

  create(header: PlaytestHeader, source: string) {
    return this.capturePayload<PlaytestArchiveSummary>('create', { source }, 'header', header, captureScope('create'));
  }

  completeBuild(signal?: AbortSignal, candidateResult?: PlaytestValue) {
    return this.request<PlaytestArchiveSummary>('complete-build', { candidateResult }, signal);
  }

  completeRecording() {
    return this.request<PlaytestArchiveSummary>('complete-build', { recordingOnly: true });
  }

  discardBuild() { return this.request<void>('discard-build'); }

  list() { return this.request<string[]>('list'); }

  remove(name: string) { return this.request<void>('remove', { name }); }

  reopen(name: string) { return this.request<PlaytestArchiveSummary>('reopen', { name }); }

  reopenFrame(name: string, timeline: string, frameId: string, signal?: AbortSignal, feedbackId?: string) {
    return this.request<PlaytestFrameLinkResult>('reopen', { name, selection: { timeline, frameId, feedbackId } }, signal);
  }

  reopenFeedbackLink(name: string, selection: PlaytestFeedbackLinkTarget, signal?: AbortSignal) {
    return this.request<PlaytestFrameLinkResult>('reopen-feedback-link', { name, selection }, signal);
  }

  importFeedbackLink(file: File, selection: PlaytestFeedbackLinkTarget, signal?: AbortSignal,
    progress?: (completed: number, total: number) => void) {
    return this.request<PlaytestFrameLinkResult>('open', { file, selection }, signal, progress);
  }

  open(file: File, signal?: AbortSignal, progress?: (completed: number, total: number) => void) {
    return this.request<PlaytestArchiveSummary>('open', { file }, signal, progress);
  }

  openWithFeedback(file: File, signal?: AbortSignal, progress?: (completed: number, total: number) => void) {
    return this.request<PlaytestFrameLinkResult | { summary: PlaytestArchiveSummary; target?: never; feedback?: never }>(
      'open', { file, openSharedFeedback: true }, signal, progress);
  }

  openFullArchive(file: File, signal?: AbortSignal, progress?: (completed: number, total: number) => void,
    expectedBuild?: PlaytestArchiveBuild, selection?: PlaytestArchiveSelection) {
    return this.request<PlaytestArchiveOpenResult>('open', { file, openFullArchive: true, expectedBuild, selection }, signal, progress);
  }

  reopenFullArchive(name: string, expectedBuild: PlaytestArchiveBuild, selection?: PlaytestArchiveSelection, signal?: AbortSignal) {
    return this.request<PlaytestArchiveOpenResult>('reopen', { name, openFullArchive: true, expectedBuild, selection }, signal);
  }

  openFeedbackClip(file: File, signal?: AbortSignal, progress?: (completed: number, total: number) => void, feedbackId?: string) {
    return this.request<PlaytestFrameLinkResult & { feedback: PlaytestFeedback }>(
      'open', { file, openSharedFeedback: true, requireSharedFeedback: true, feedbackId }, signal, progress);
  }

  openCaptureClip(file: File, startAt?: PlaytestClipAddress, signal?: AbortSignal, progress?: (completed: number, total: number) => void) {
    return this.request<PlaytestFrameLinkResult>('open', { file, openCaptureClip: true, startAt }, signal, progress);
  }

  summary() { return this.request<PlaytestArchiveSummary>('summary'); }

  branches(expectedArchiveId: string, signal?: AbortSignal) {
    return this.request<ReturnType<PlaytestArchive['branchState']> & { revision: string | null }>('branches', { expectedArchiveId }, signal);
  }

  createBranch(expectedArchiveId: string, name: string, source: Parameters<PlaytestArchive['createBranch']>[1], signal?: AbortSignal) {
    return this.request<ReturnType<PlaytestArchive['createBranch']>>('create-branch', { expectedArchiveId, name, source }, signal);
  }

  createAndCheckoutBranch(expectedArchiveId: string, name: string | undefined,
    source: Parameters<PlaytestArchive['createAndCheckoutBranch']>[1], signal?: AbortSignal) {
    return this.request<ReturnType<PlaytestArchive['createAndCheckoutBranch']> & { revision: string | null }>('create-branch',
      { expectedArchiveId, name, source, checkout: true }, signal);
  }

  checkoutBranch(expectedArchiveId: string, timeline: string, signal?: AbortSignal) {
    return this.request<ReturnType<PlaytestArchive['checkoutBranch']>>('checkout-branch', { expectedArchiveId, timeline }, signal);
  }

  planBranchDeletion(expectedArchiveId: string, timeline: string, signal?: AbortSignal) {
    return this.request<ReturnType<PlaytestArchive['planBranchDeletion']>>('plan-branch-deletion', { expectedArchiveId, timeline }, signal);
  }

  deleteBranch(expectedArchiveId: string, plan: ReturnType<PlaytestArchive['planBranchDeletion']>, signal?: AbortSignal) {
    return this.request<PlaytestArchiveSummary>('delete-branch', { expectedArchiveId, plan }, signal);
  }

  planBranchTruncation(expectedArchiveId: string, timeline: string, step: number, signal?: AbortSignal) {
    return this.request<ReturnType<PlaytestArchive['planBranchTruncation']>>('plan-branch-truncation',
      { expectedArchiveId, timeline, step }, signal);
  }

  truncateBranch(expectedArchiveId: string, plan: ReturnType<PlaytestArchive['planBranchTruncation']>, signal?: AbortSignal) {
    return this.request<PlaytestArchiveSummary>('truncate-branch', { expectedArchiveId, plan }, signal);
  }

  project() { return this.request<string | null>('project'); }

  private readonly captureEpochs = new Map<number, number>();

  /** Allocate a durable epoch. Only renew after an exact receipt has been recovered. */
  async claimCapture(expectedArchiveId: string, lease: PlaytestCaptureWriteLease, resumeThrough?: number) {
    const baseline = await this.request('capture-baseline', { expectedArchiveId, lease, resumeThrough });
    const granted = await this.request<PlaytestCaptureWriteLease>('claim-capture', { expectedArchiveId, lease, baseline, resumeThrough });
    if (!granted?.epoch || !Number.isSafeInteger(granted.epoch) || granted.generation !== lease.generation)
      throw new PlaytestWriteUnconfirmedError('Invalid capture authorization receipt');
    this.captureEpochs.set(granted.generation, granted.epoch);
    return granted;
  }

  releaseCapture(expectedArchiveId: string, generation: number, epoch = this.captureEpochs.get(generation)) {
    if (this.captureEpochs.get(generation) === epoch) this.captureEpochs.delete(generation);
    return this.request<void>('release-capture', { expectedArchiveId, generation, epoch });
  }

  append(path: string, frames: readonly PlaytestFrame[], expectedArchiveId: string, window: number | boolean, lease: PlaytestCaptureWriteLease, receiptOnly = false) {
    return this.capturePayload<{ through: number; rolling?: { schemaVersion: PlaytestArchiveVersion; path: PlaytestPath } }>(
      'append', { path, expectedArchiveId, window, lease, receiptOnly, from: frames[0]?.step }, 'frames', frames,
      captureScope('append', expectedArchiveId, lease.epoch, path, frames[0]?.step));
  }

  async finish(path: string, state: string, expectedArchiveId: string, window: number | boolean, lease: PlaytestCaptureWriteLease, through: number, receiptOnly = false) {
    const receipt = await this.request<ReturnType<PlaytestArchive['finish']>>('finish', { path, state, expectedArchiveId, window, lease, through, receiptOnly });
    if (!receipt || receipt.path !== path || typeof receipt.state !== 'string' || !Number.isSafeInteger(receipt.through))
      throw new PlaytestWriteUnconfirmedError('Unexpected playtest finalization acknowledgement');
    return receipt;
  }

  forkAndAppendFirst(expectedArchiveId: string, path: string, parent: string, cut: number, frame: PlaytestFrame,
    origin: PlaytestBranchOrigin, frameId: string | undefined, window: number, lease: PlaytestCaptureWriteLease,
    expected: PlaytestForkExpectation, receiptOnly: boolean) {
    return this.capturePayload<{ through: number; retainedFrom: number; visibleStart: number }>('fork-and-append-first',
      { expectedArchiveId, path, parent, cut, origin, frameId, window, lease, expected, receiptOnly }, 'frame', frame,
      captureScope('fork-and-append-first', expectedArchiveId, lease.epoch, path, cut + 1));
  }

  continueAndAppendFirst(expectedArchiveId: string, head: PlaytestContinuationExpectation, fallback: string,
    frame: PlaytestFrame, origin: PlaytestBranchOrigin, window: number, lease: PlaytestCaptureWriteLease, receiptOnly: boolean) {
    return this.capturePayload<{ path: string; through: number; retainedFrom: number; visibleStart: number }>('continue-and-append-first',
      { expectedArchiveId, head, fallback, origin, window, lease, receiptOnly }, 'frame', frame,
      captureScope('continue-and-append-first', expectedArchiveId, lease.epoch, fallback, lease.cut + 1));
  }

  timelineDigest(path: string, through: number, selection?: { expectedArchiveId: string; from?: number }) {
    return this.request<string>('timeline-digest', { path, through, ...selection });
  }

  frames(path: string, first: number, last: number, selection?: { expectedArchiveId: string;
    anchor: { step: number; frameId?: string }; signal?: AbortSignal }) {
    const { signal, ...fields } = selection ?? {};
    return this.request<PlaytestFrame[]>('frames', { path, first, last, ...fields }, signal);
  }

  replayFrames(path: string, first: number, last: number, selection: { expectedArchiveId: string;
    anchor: { step: number; frameId?: string }; compareCommits?: boolean; expectedRevision?: string }) {
    return this.request<PlaytestFrame[]>('replay-frames', { path, first, last, ...selection });
  }

  clipCheckpoint(expectedArchiveId: string, signal?: AbortSignal, timeline?: string) {
    return this.request<PlaytestFrame | undefined>('clip-checkpoint', { expectedArchiveId, timeline }, signal);
  }

  recoveryFor(expectedArchiveId: string, at: PlaytestFrameSelector, signal?: AbortSignal, expectedRevision?: string, includeTarget = false) {
    return this.request<ReturnType<PlaytestArchive['recoveryFor']>>('recovery-checkpoint',
      { expectedArchiveId, ...at, expectedRevision, includeTarget }, signal);
  }

  checkpointStoreHistory(expectedArchiveId: string, at: PlaytestFrameSelector, signal?: AbortSignal) {
    return this.request<string | undefined>('checkpoint-store-history', { expectedArchiveId, ...at }, signal);
  }

  storeCommitPage(expectedArchiveId: string, timeline: string,
    options: Parameters<PlaytestArchive['storeCommitPage']>[1] = {}, signal?: AbortSignal) {
    return this.request<ReturnType<PlaytestArchive['storeCommitPage']>>('store-commit-page',
      { expectedArchiveId, timeline, options }, signal);
  }

  checkpointStoreHistoryReceipt(expectedArchiveId: string, at: PlaytestFrameSelector, signal?: AbortSignal) {
    return this.request<ReturnType<PlaytestArchive['checkpointStoreHistoryReceipt']>>('checkpoint-store-history',
      { expectedArchiveId, ...at, receipt: true }, signal);
  }

  frameTarget(expectedArchiveId: string, position: PlaytestFrameSelector, signal?: AbortSignal) {
    return this.request<PlaytestFrameTarget>('frame-target', { expectedArchiveId, ...position }, signal);
  }

  captureFrame(expectedArchiveId: string, position: PlaytestFrameSelector, signal?: AbortSignal) {
    return this.request<PlaytestCaptureFrame>('capture-frame', { expectedArchiveId, ...position }, signal);
  }

  continuationExpectation(expectedArchiveId: string, position: PlaytestFrameSelector, signal?: AbortSignal) {
    return this.request<PlaytestContinuationExpectation>('continuation-expectation', { expectedArchiveId, ...position }, signal);
  }

  prepareFork(expectedArchiveId: string, position: PlaytestFrameSelector, signal?: AbortSignal) {
    return this.request<PlaytestForkExpectation>('prepare-fork', { expectedArchiveId, ...position }, signal);
  }

  deriveClip(expectedArchiveId: string, signal?: AbortSignal) {
    return this.request<PlaytestArchiveSummary>('derive-clip', { expectedArchiveId }, signal);
  }

  frameEvidence(expectedArchiveId: string, timeline: string, step: number | undefined, signal?: AbortSignal, frameId?: string) {
    return this.request<ReturnType<PlaytestArchive['frameEvidence']>>('frame-evidence', { expectedArchiveId, timeline, step, frameId }, signal);
  }

  frameDiff(expectedArchiveId: string, from: PlaytestFrameSelector, to: PlaytestFrameSelector, field = '', signal?: AbortSignal, options?: StorePlanOptions) {
    return this.request<ReturnType<PlaytestArchive['diffFrames']>>('frame-diff', { expectedArchiveId, from, to, field, options }, signal);
  }

  async storePlan(expectedArchiveId: string, tasks: readonly PlaytestStoreTask[], signal?: AbortSignal, options?: StorePlanOptions) {
    const request = structuredClone({ tasks, options });
    const result = await this.request<ReturnType<PlaytestArchive['storePlan']>>('store-plan', { expectedArchiveId, ...request }, signal);
    if (request.options?.expectedRevision !== undefined && result.revision !== request.options.expectedRevision)
      throw new PlaytestArchiveError('not_ready', 'Stale Store plan receipt');
    return { ...result, ...correlateStoreResults(request.tasks, result.results, request.options) };
  }

  feedbackAt(expectedArchiveId: string, path: string, step: number, beforeId: number | null, signal?: AbortSignal, frameId?: string) {
    return this.request<ReturnType<PlaytestArchive['feedbackAt']>>('feedback-at', { expectedArchiveId, path, step, beforeId, frameId }, signal);
  }

  addFeedback(expectedArchiveId: string, { timeline, step, frameId }: PlaytestFrameSelector, text: string, signal?: AbortSignal, feedbackId?: string) {
    return this.request<PlaytestFeedback>('add-feedback', { expectedArchiveId, timeline, step, frameId, text, feedbackId }, signal);
  }

  excerpt(expectedArchiveId: string, selection: PlaytestExcerptSelection, signal?: AbortSignal) {
    return this.request<PlaytestExcerpt>('excerpt', { expectedArchiveId, selection }, signal);
  }

  previewFeedbackDelivery(expectedArchiveId: string, selection: PlaytestFeedbackClipSelection, signal?: AbortSignal) {
    return this.request<Awaited<ReturnType<PlaytestArchive['previewFeedbackDelivery']>>>(
      'preview-feedback-delivery', { expectedArchiveId, selection }, signal);
  }

  exportFeedbackClip(expectedArchiveId: string, selection: PlaytestFeedbackClipSelection, signal?: AbortSignal,
    progress?: (completed: number, total: number) => void) {
    return this.request<File>('export-feedback-clip', { expectedArchiveId, selection }, signal, progress);
  }

  exportFeedbackShare(expectedArchiveId: string, selection: PlaytestFeedbackShareSelection, signal?: AbortSignal) {
    return this.request<PlaytestFeedbackShare>('export-feedback-share', { expectedArchiveId, selection }, signal);
  }

  exportPlayerFeedback(expectedArchiveId: string, selection: PlaytestFeedbackShareSelection, assets: PlaytestAssetBlob[]) {
    return this.request<PlaytestFeedbackShare>('export-feedback-share', { expectedArchiveId, selection, assets });
  }

  exportFeedbackReference(expectedArchiveId: string, selection: PlaytestFeedbackShareSelection, signal?: AbortSignal) {
    return this.request<PlaytestFeedbackShare>('export-feedback-share', { expectedArchiveId, selection, referenceAssets: true }, signal);
  }

  exportCaptureShare(expectedArchiveId: string, selection: PlaytestCaptureShareSelection, signal?: AbortSignal) {
    return this.request<PlaytestCaptureShare>('export-capture-share', { expectedArchiveId, selection }, signal);
  }

  exportLiveCaptureShare(expectedArchiveId: string,
    selection: PlaytestLiveCaptureShareSelection & { timeline: string; firstCaptureStep: number }, assets: readonly PlaytestAssetBlob[],
    signal?: AbortSignal) {
    return this.request<PlaytestCaptureShare>('export-live-capture-share', { expectedArchiveId, selection, assets }, signal);
  }

  prepareLiveAssets(expectedArchiveId: string, signal?: AbortSignal) {
    return this.request<PlaytestAssetBlob[]>('prepare-live-assets', { expectedArchiveId }, signal);
  }

  observations(path: string, step: number) {
    return this.request<ReturnType<PlaytestArchive['observations']>>('observations', { path, step });
  }

  observationsAt(expectedArchiveId: string, timeline: string, step: number, beforeId: number | null = null, signal?: AbortSignal, frameId?: string) {
    return this.request<ReturnType<PlaytestArchive['observationsAt']>>('observations-at', { expectedArchiveId, timeline, step, beforeId, frameId }, signal);
  }

  requireExecution(expectedArchiveId: string, signal?: AbortSignal) {
    return this.request<void>('require-execution', { expectedArchiveId }, signal);
  }

  putAsset(asset: PlaytestAsset, shared = false) { return this.request<void>('put-asset', { asset, shared }); }

  asset(path: string, signal?: AbortSignal) { return this.request<PlaytestAsset>('asset', { path }, signal); }

  note(path: string, step: number, kind: string, data: unknown, selection?: { expectedArchiveId: string; frameId?: string }) {
    return this.request<void>('observe', { path, step, kind, data, ...selection });
  }

  migrateSnapshot(expectedArchiveId: string, signal?: AbortSignal) {
    return this.request<PlaytestArchiveSnapshot & { migration: Awaited<ReturnType<PlaytestArchive['migrateStagedCopy']>> }>(
      'migrate-snapshot', { expectedArchiveId }, signal);
  }

  export(signal?: AbortSignal, progress?: (completed: number, total: number) => void) {
    return this.request<File>('export', {}, signal, progress);
  }

  exportSnapshot(expectedArchiveId: string, playhead: PlaytestFramePosition | null, signal?: AbortSignal) {
    return this.request<PlaytestArchiveSnapshot>('export-snapshot', { expectedArchiveId, playhead }, signal);
  }

  /** For a host that owns the matching build. Never a standalone download. */
  exportRecordingSnapshot(expectedArchiveId: string, live?: { timeline: string; firstCaptureStep: number }) {
    return this.request<PlaytestArchiveSnapshot>(live ? 'export-live-snapshot' : 'export-snapshot',
      { expectedArchiveId, selection: live, recordingOnly: true });
  }

  exportLiveSnapshot(expectedArchiveId: string, selection: { timeline: string; firstCaptureStep: number }, signal?: AbortSignal) {
    return this.request<PlaytestArchiveSnapshot>('export-live-snapshot', { expectedArchiveId, selection }, signal);
  }
}
