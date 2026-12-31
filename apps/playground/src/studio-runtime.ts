import { BrowserPlaytestStore, type PlaytestCaptureWriteLease } from '@godot-js/engine/playtest/browser-store';
import { PlaytestRecording } from '@godot-js/engine/playtest/recording';
import { acquireArchive, recordingEvidence, type StudioStatus, type StudioMark } from './studio-archive';
import { startPreview } from './studio-preview';

export { startStudioReplay } from './studio-replay';
export { recoverStudioRecording } from './studio-archive';

export interface StudioOptions {
  container: HTMLElement;
  playerBase: string;
  projectId: string;
  versionId: string;
  record: boolean;
  onStatus?: (status: StudioStatus) => void;
}

export async function startStudioRuntime({ container, playerBase, projectId, versionId, record, onStatus }: StudioOptions) {
  const pool = record ? await acquireArchive() : undefined;
  let preview: Awaited<ReturnType<typeof startPreview>> | undefined;
  let recording: PlaytestRecording | undefined;
  const inert = container.inert;
  container.inert = true;
  try {
    const running = preview = await startPreview(container, playerBase, pool?.store);
    const { session, archiveId, identity, baseline } = running;
    const focus = () => container.querySelector('iframe')?.focus({ preventScroll: true });
    const current: StudioStatus = { projectId, versionId, archiveId, ...identity, paused: false, recording: false, received: 0, committed: 0 };
    if (!pool || !archiveId || !baseline) {
      const status = () => ({ ...current });
      const unavailable = async () => { throw Error('此次仅试玩，未开启录制'); };
      session.subscribe(event => {
        if (event.kind === 'run-exited') {
          current.error = '试玩运行已退出';
          onStatus?.(status());
        }
      });
      onStatus?.(status());
      return { status, focus, mark: () => null, close: running.close, end: async () => {},
        pause: unavailable, resume: unavailable, readFrame: unavailable, snapshot: unavailable };
    }

    const timeline = 'original';
    const generation = BrowserPlaytestStore.nextCaptureGeneration();
    const recordingId = crypto.randomUUID();
    let lease: PlaytestCaptureWriteLease | undefined;
    let captureId: number | undefined;
    let stopping: Promise<void> | undefined;
    let initialized: Promise<unknown> | undefined;
    const writer = async (receiptOnly: boolean) => {
      await initialized;
      if (lease) return lease;
      if (!captureId || receiptOnly) throw Error('录制身份尚未确认');
      return lease = await pool.store.claimCapture(archiveId, { generation, runId: identity.runId, captureId,
        requestedPath: timeline, destination: timeline, cut: 0 });
    };
    const active = recording = new PlaytestRecording({
      chunked: true, contractVersion: baseline.contract.version,
      async reopen() {
        if (!lease) throw Error('未获写入授权');
        const reopened = await pool.reopen(archiveId);
        if (reopened.header.recordingRun.runId !== identity.runId) throw Error('已打开不同录制');
      },
      async append(path, frames, retry) {
        const grant = await writer(retry);
        const saved = await pool.store.append(path, frames, archiveId, 0, grant, retry);
        if (retry && saved.through === frames.at(-1)?.step)
          lease = await pool.store.claimCapture(archiveId, grant, saved.through);
        return saved;
      },
      async publish(frame, barrier, progress) {
        if (!lease || lease.captureId !== captureId) throw Error('录制已切换');
        if (barrier) await session.confirmCapture(lease.captureId, frame.step);
        else if (progress) void session.send('confirm-capture', { captureId, step: frame.step, progress: true }).catch(() => {});
      },
      async finish(path, state, through, retry) {
        return pool.store.finish(path, state, archiveId, 0, await writer(retry), through, retry);
      },
    }, timeline, 0, () => {
      if (!stopping && captureId) void session.send('end-recording', { captureId, cancelCommit: true }).catch(() => {});
    });
    const evidence = recordingEvidence(pool, current, active);
    const notify = () => onStatus?.(evidence.status());
    const unsubscribe = session.subscribe(event => {
      // Bind before a frame can be delivered in the same transport turn.
      if (event.kind === 'ack' && event.command === 'record' && event.captureId) {
        captureId = event.captureId;
        initialized = pool.store.note(timeline, 0, 'studio-recording',
          { projectId, versionId, recordingId, runId: identity.runId, captureId }, { expectedArchiveId: archiveId });
      }
      if (captureId && event.captureId === captureId) {
        if (event.kind === 'frame' && event.frame) active.frame(event.frame, event.commitBarrier, event.commitProgress);
        if (event.kind === 'capture-ended')
          void active.end(event.through === active.receivedThrough ? event.reason ?? 'capture-ended' : 'runtime-unconfirmed',
            undefined, event.budget);
      }
      if (event.kind === 'run-exited') void active.end('runtime-exited');
    });
    const receipt = await session.send('record', { ...(baseline.compareCommits && { compareCommits: true }),
      rolling: false, commitBarrier: true, commitProgress: true });
    if (!captureId || receipt.captureId !== captureId) throw Error('未收到有效录制回执');
    await initialized;
    if (active.stopping) throw Error('录制在启动时中断');
    Object.assign(current, { archiveId, recordingId, captureId, recording: true });
    const timer = onStatus && setInterval(notify, 150);
    const finished = active.result.then(async result => {
      clearInterval(timer);
      unsubscribe();
      current.recording = current.paused = false;
      if (result.reason !== 'complete' || result.committedThrough !== result.acceptedThrough)
        current.error = '录制中断（' + result.reason + '），已确认到第 ' + result.committedThrough + ' 步';
      if (lease) await pool.store.releaseCapture(archiveId, generation, lease.epoch).catch(() => {});
      notify();
    });
    const end = () => stopping ??= (async () => {
      if (!active.stopping) {
        try {
          const reply = await session.endCapture(captureId!, active);
          await active.end(reply.step === active.receivedThrough ? 'complete' : 'sequence-gap');
        } catch (error) {
          await active.end('runtime-unconfirmed', String(error));
        }
      }
      await finished;
      if (current.error) throw Error(current.error);
    })();
    async function setPaused(paused: boolean) {
      if (stopping || active.stopping) throw Error('录制已经结束');
      if (paused === current.paused) return;
      if (paused) container.querySelector('iframe')?.blur();
      const command = paused ? 'pause-capture' : 'resume-capture';
      const result = await session.send(command, { captureId }).catch(async error => {
        const state = await session.send('capture-state', { captureId });
        if (state.captureId !== captureId || (paused ? state.captureStatus !== 'paused' :
            !['recording', 'waiting-input'].includes(state.captureStatus ?? ''))) throw error;
        return { captureId, step: state.step, capturePaused: paused };
      });
      if (result.captureId !== captureId || result.capturePaused !== paused || active.stopping)
        throw Error('暂停状态未确认');
      current.paused = paused;
      notify();
      if (paused && (result.step !== active.receivedThrough || !await active.waitForCommit(result.step)))
        throw Error('暂停步未落盘');
    }
    notify();
    return {
      ...evidence, focus, end,
      mark(): StudioMark | null {
        const state = evidence.status();
        return state.recording && !stopping ? { ...state, step: state.received, timeline, precision: 'near' } : null;
      },
      async cover(covered: boolean) {
        if (stopping || active.stopping || !captureId) return;
        if (covered && (!current.paused || active.receivedThrough !== active.writtenThrough)) return;
        const reply = await session.send('capture-presentation', { captureId, covered }, 500);
        if (reply.captureId !== captureId) throw Error('录制已变化');
      },
      pause: () => setPaused(true),
      resume: () => setPaused(false),
      async close() {
        try { await end(); }
        finally { await evidence.close(); await running.close(); }
      },
    };
  } catch (error) {
    if (recording) await recording.end('startup-failed');
    await pool?.close();
    await preview?.close();
    throw error;
  } finally {
    container.inert = inert;
  }
}
