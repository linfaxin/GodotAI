import type { PlaytestFrameTarget, PlaytestHeader, PlaytestRunIdentity } from '@godot-js/engine/playtest/archive';
import { BrowserPlaytestStore, type PlaytestArchiveSummary, type PlaytestCaptureWriteLease } from '@godot-js/engine/playtest/browser-store';
import { MAX_PLAYTEST_STEPS, playtestJSON, validPlaytestCheckpoint } from '@godot-js/engine/playtest/game';
import { PlaytestRecording, PlaytestWriteUnconfirmedError } from '@godot-js/engine/playtest/recording';
import { playtestParkedFrame } from '@godot-js/engine/playtest/recovery';
import { PlaytestCommandRejected, type PlaytestSession, type PlaytestSessionEvent } from '@godot-js/engine/playtest/session';
import { confirmsPlaytestPosition, readPlaytestBaseline } from './playtest-preview-context';

export type OpenContinuation = (header: PlaytestHeader) => Promise<{
  session: PlaytestSession; run: PlaytestRunIdentity; close(): Promise<void>;
}>;

export function canContinueArchive(summary: PlaytestArchiveSummary, position: PlaytestFrameTarget) {
  const { header } = summary;
  return !!position.frameId && !header.clip && !header.derivedFrom
    && !header.retentionSteps && !summary.retainedFrom && header.contract.checkpointTakeover === true
    && summary.paths.some(path => path.id === position.timeline && !path.retainedFrom && path.through >= position.step);
}

async function positionPlayer(session: PlaytestSession, db: BrowserPlaytestStore, summary: PlaytestArchiveSummary,
  target: PlaytestFrameTarget, signal: AbortSignal, checkpoint: boolean) {
  const { id, header } = summary;
  const { timeline, step, frameId, frame } = target;
  const at = { timeline, step, frameId };
  const baseline = await readPlaytestBaseline(session, signal, true, header.initial.storage, { mode: 'write', header });
  if (playtestJSON(baseline.initial) !== playtestJSON(header.initial) || !baseline.takeoverValidation
    || header.storeHistoryDurationMs !== undefined && baseline.storeHistoryDurationMs !== header.storeHistoryDurationMs)
    throw Error('续玩的初始状态或历史配置不同');
  const { compareCommits } = baseline;
  const read = (first: number, last: number) => db.replayFrames(timeline, first, last, { expectedArchiveId: id,
    anchor: { step, frameId }, compareCommits, expectedRevision: summary.revision ?? undefined });
  if (checkpoint && 'clock' in frame) {
    const { history } = await db.checkpointStoreHistoryReceipt(id, at, signal);
    await session.restore(frame, step, read, { history, expectedFrameId: frameId, signal, compareCommits });
  } else if (step) {
    // Subscribe before seeking. Short input-only runs can park in the same turn as the seek receipt.
    const timeout = AbortSignal.timeout(90_000);
    const stopped = AbortSignal.any([signal, timeout]);
    let done!: (event?: PlaytestSessionEvent) => void;
    const terminal = new Promise<PlaytestSessionEvent | undefined>(resolve => { done = resolve; });
    const cancel = () => done();
    const unbind = session.subscribe(event => {
      if (['parked', 'replay-ended', 'run-exited'].includes(event.kind)) done(event);
    });
    stopped.addEventListener('abort', cancel, { once: true });
    try {
      await session.prepare(header, step, step, read, { compareCommits, signal: stopped });
      const event = await terminal;
      stopped.throwIfAborted();
      if (!playtestParkedFrame(event, step)) throw Error(event?.reason ?? '未能核验到所选帧');
      await session.confirmParkedDraw(step);
    } finally {
      unbind();
      stopped.removeEventListener('abort', cancel);
    }
  }
  const status = await session.send('describe');
  await db.frameTarget(id, at, signal);
  signal.throwIfAborted();
  if (status.mode !== (step ? 'parked' : 'idle') || status.recording !== 'eligible' || !status.controlled
    || status.pendingPosition !== undefined || status.step !== step || compareCommits && step && !session.comparingCommits)
    throw Error('所选帧尚不可接管');
  return { status, compareCommits };
}

/** Reuse the viewer's writable OPFS copy. There is no player-save provider in this path. */
export async function continuePlayerArchive(useStore: () => BrowserPlaytestStore, summary: PlaytestArchiveSummary,
  target: PlaytestFrameTarget, open: OpenContinuation, signal: AbortSignal, published: (step: number) => void) {
  if (!canContinueArchive(summary, target) || target.step >= MAX_PLAYTEST_STEPS) throw Error('需要带稳定帧 ID 的完整归档');
  const { id, header } = summary;
  const { timeline: parent, step: cut, frameId, frame } = target;
  let db = useStore();
  const expected = await db.prepareFork(id, { timeline: parent, step: cut, frameId }, signal);
  signal.throwIfAborted();
  let checkpoint = 'clock' in frame && validPlaytestCheckpoint(frame, header.contract);
  let runtime = await open(header);
  try {
    let position;
    try { position = await positionPlayer(runtime.session, db, summary, target, signal, checkpoint); }
    catch (error) {
      if (!checkpoint || !(error instanceof PlaytestCommandRejected)
        || !['checkpoint-unavailable', 'checkpoint-history-insufficient'].includes(error.message)) throw error;
      await runtime.close();
      signal.throwIfAborted();
      runtime = await open(header);
      checkpoint = false;
      position = await positionPlayer(runtime.session, db, summary, target, signal, false);
    }
    const { run, session } = runtime;
    const { status, compareCommits } = position;
    const path = 'branch-' + crypto.randomUUID(), generation = BrowserPlaytestStore.nextCaptureGeneration();
    const command = cut ? 'takeover' : 'record';
    let captureId: number | undefined, lease: PlaytestCaptureWriteLease | undefined;
    const currentLease = () => {
      if (!lease || lease.captureId !== captureId) throw new PlaytestWriteUnconfirmedError('未确认续玩写权');
      return lease;
    };
    const recording = new PlaytestRecording({
      chunked: true, contractVersion: header.contract.version,
      async appendInitial(branch, step, first, receiptOnly) {
        if (!receiptOnly && captureId !== undefined) {
          lease = await db.claimCapture(id, { generation, runId: run.runId, captureId, requestedPath: branch, parent, cut });
        }
        const owner = currentLease();
        const origin = { run, captureId: owner.captureId, ...(checkpoint && { restoredFrom: cut }) };
        const receipt = await db.forkAndAppendFirst(id, branch, parent, step, first, origin, frameId, 0, owner, expected, receiptOnly);
        if (receipt.through === first.step) {
          const resolved = { ...owner, destination: branch };
          lease = receiptOnly ? await db.claimCapture(id, resolved, receipt.through) : resolved;
        }
        return receipt;
      },
      async append(branch, frames, receiptOnly) {
        const owner = currentLease();
        const receipt = await db.append(branch, frames, id, 0, owner, receiptOnly);
        if (receiptOnly && receipt.through === frames.at(-1)?.step) lease = await db.claimCapture(id, owner, receipt.through);
        return receipt;
      },
      finish: (branch, state, through, receiptOnly) => db.finish(branch, state, id, 0, currentLease(), through, receiptOnly),
      async publish(saved, barrier, progress) {
        signal.throwIfAborted();
        const owner = currentLease();
        if (barrier) await session.confirmCapture(owner.captureId, saved.step);
        else if (progress) void session.send('confirm-capture', { captureId: owner.captureId, step: saved.step, progress: true }).catch(() => {});
        published(saved.step);
      },
      async reopen() {
        signal.throwIfAborted();
        db = useStore();
        await db.reopen(id); // PlaytestRecording rechecks the original receipt without repeating the edit.
      },
    }, path, cut);
    const unbind = session.subscribe(event => {
      if (event.kind === 'ack' && event.command === command && !captureId && event.captureId
        && (!cut || event.step === cut && confirmsPlaytestPosition(status, event))
        && (!compareCommits || event.compareCommits)) captureId = event.captureId;
      if (captureId !== undefined && captureId === event.captureId) {
        if (event.kind === 'frame' && event.frame) recording.frame(event.frame, event.commitBarrier, event.commitProgress);
        if (event.kind === 'capture-ended') void recording.end(event.through === recording.receivedThrough
          ? event.reason ?? 'capture-ended' : 'runtime-unconfirmed');
      }
      if (event.kind === 'run-exited') void recording.end('runtime-exited');
    });
    const cancel = () => { void recording.end('interrupted'); };
    signal.addEventListener('abort', cancel, { once: true });
    const result = recording.result.finally(async () => {
      unbind();
      signal.removeEventListener('abort', cancel);
      if (lease && db.available) await db.releaseCapture(id, generation, lease.epoch).catch(() => {});
    });
    try {
      signal.throwIfAborted();
      const reply = await session.send(command, { commitBarrier: true, commitProgress: true,
        ...(compareCommits && { compareCommits }), ...(cut && { step: cut, positionId: status.positionId ?? 0 }) });
      signal.throwIfAborted();
      if (!captureId || reply.captureId !== captureId || reply.command !== command) throw Error('未确认接管输入代次');
    } catch (error) {
      await recording.end('takeover-unconfirmed');
      await result;
      throw error;
    }
    return {
      path, result: result.finally(() => runtime.close()),
      async finish() {
        if (recording.stopping) return;
        try {
          const receipt = await session.endCapture(captureId!, recording);
          await recording.end(receipt.step === recording.receivedThrough ? 'complete' : 'runtime-unconfirmed');
        } catch (error) {
          if (error instanceof PlaytestCommandRejected && ['step-settling', 'capture-input-pending'].includes(error.message))
            throw Error('请等当前操作完成后再结束续玩');
          await recording.end('runtime-unconfirmed', String(error));
        }
      },
    };
  } catch (error) {
    await runtime.close();
    throw error;
  }
}
