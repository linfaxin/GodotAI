import { BrowserPlaytestStore, type PlaytestArchiveSummary } from '@godot-js/engine/playtest/browser-store';
import type { PlaytestRecording } from '@godot-js/engine/playtest/recording';

export interface StudioStatus {
  projectId: string;
  versionId: string;
  runId: string;
  buildKey: string;
  artifactId: string;
  releaseId: string;
  recordingId?: string;
  archiveId?: string;
  captureId?: number;
  recording: boolean;
  paused: boolean;
  received: number;
  committed: number;
  error?: string;
}

export interface StudioMark extends StudioStatus {
  timeline: 'original';
  step: number;
  frameId?: string;
  precision: 'near' | 'selected';
}

const timeline = 'original';
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const worker = () => new BrowserPlaytestStore(new Worker('/playtest-archive.worker.js', { type: 'module' }));

// The OPFS pool is per origin, not per version or project. Never initialize a
// second worker while one owns it, even to open an unrelated read-only file.
export async function acquireArchive() {
  if (!navigator.locks || !navigator.storage?.getDirectory) throw Error('此浏览器不支持安全录制，请选择仅试玩');
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let signal!: (acquired: boolean) => void;
  const acquired = new Promise<boolean>(resolve => { signal = resolve; });
  const lock = navigator.locks.request('godotai-playtest-v1', { ifAvailable: true }, async grant => {
    signal(!!grant);
    if (grant) await held;
  });
  if (!await Promise.race([acquired, lock.then(() => false)])) throw Error('另一个页面正在使用录制，请关闭该页的录制或仅试玩');
  async function connect() {
    for (let attempt = 0; ; attempt++) {
      const store = worker();
      try {
        await store.list();
        return store;
      } catch (error) {
        store.close();
        if (attempt === 3) throw error;
        await delay(80 * 2 ** attempt);
      }
    }
  }
  try {
    let store = await connect();
    return {
      get store() { return store; },
      async reopen(archiveId: string) {
        // A lost append receipt must be looked up with the original lease,
        // without releasing the Web Lock or repeating the original mutation.
        if (!store.available) store = await connect();
        return store.reopen(archiveId);
      },
      async close() { store.close(); release(); await lock; },
    };
  } catch (error) {
    release();
    throw error;
  }
}

type Pool = Awaited<ReturnType<typeof acquireArchive>>;
const identity = ['projectId', 'versionId', 'runId', 'captureId', 'recordingId'] as const;
const match = (a: StudioStatus, b: StudioStatus) => identity.every(key => a[key] !== undefined && a[key] === b[key]);
function head(summary: PlaytestArchiveSummary) {
  const path = summary.paths.find(p => p.id === timeline);
  if (!path) throw Error('没有原始录制');
  return path;
}

export function recordingEvidence(pool: Pool, current: StudioStatus, recording?: PlaytestRecording, temporary = false) {
  const id = current.archiveId!;
  let closed = false;
  const pending = new Set<Promise<unknown>>();
  let snapshotTask: ReturnType<typeof freeze> | undefined;
  const status = (): StudioStatus => recording ? { ...current, received: recording.receivedThrough,
    committed: recording.writtenThrough, recording: current.recording && !recording.stopping } : { ...current };

  // A committed read must not queue behind SQLite online backup. Keep the
  // handle alive until the last read or snapshot completes.
  async function use<T>(fn: () => Promise<T>) {
    if (closed) throw Error('录制已关闭');
    const task = fn();
    pending.add(task);
    try { return await task; }
    finally { pending.delete(task); }
  }

  async function locate(mark: StudioMark) {
    if (!match(mark, current) || (!temporary && mark.archiveId !== id) || mark.timeline !== timeline ||
        !Number.isSafeInteger(mark.step) || mark.step < 0 || mark.step > status().received)
      throw Error('标记不属于此录制，请重新选择');
    if (recording && mark.step > recording.writtenThrough) await recording.waitForCommit(mark.step);
    if (mark.step > status().committed)
      throw Error('标记不属于此录制或尚未写入，请重新选择');
    const target = await pool.store.frameTarget(id, { timeline, step: mark.step, frameId: mark.frameId ?? undefined });
    if (!target.frameId) throw Error('缺少稳定帧 ID');
    return { ...target, frameId: target.frameId };
  }

  async function freeze() {
    if (temporary) throw Error('服务副本仅供回看');
    if (recording && recording.receivedThrough > recording.writtenThrough)
      await recording.waitForCommit(recording.receivedThrough);
    const currentHead = head(await pool.store.summary());
    if (!currentHead.through) throw Error('请先完成第一次操作，再导出录制');
    let snapshot;
    try {
      snapshot = currentHead.state === 'recording'
        ? await pool.store.exportRecordingSnapshot(id, { timeline, firstCaptureStep: 1 })
        : await pool.store.exportRecordingSnapshot(id);
    } catch (error) {
      if ((error as { code?: string }).code !== 'not_ready' || head(await pool.store.summary()).state === 'recording') throw error;
      snapshot = await pool.store.exportRecordingSnapshot(id);
    }
    const through = snapshot.paths.find(p => p.id === timeline)?.through;
    if (!through || snapshot.recordingRunId !== current.runId) throw Error('副本与录制不符');
    const last = snapshot.playhead ?? await pool.store.frameTarget(id, { timeline, step: through });
    if (last.step !== through || last.timeline !== timeline || !last.frameId) throw Error('无法定位副本末帧');
    return { ...status(), through, frameId: last.frameId, file: snapshot.file };
  }

  return {
    status,
    replaySource(mark: StudioMark) {
      return use(async () => {
        await locate(mark);
        const summary = await pool.store.summary();
        const last = head(summary).through;
        if (!last || last !== status().committed || summary.id !== id)
          throw Error('原录制尚未保存完成');
        return { header: summary.header, last };
      });
    },
    readTimes(first: number, last: number, signal: AbortSignal) {
      return use(() => pool.store.frames(timeline, first, last, { expectedArchiveId: id, anchor: { step: first }, signal }));
    },
    readFrame(mark: StudioMark) {
      const anchor = { ...mark };
      return use(async () => {
        const { frame, frameId } = await locate(anchor);
        return { step: frame.step, frameId, store: frame.store, assertions: frame.assertions,
          ...('simulationStep' in frame && { simulationStep: frame.simulationStep }),
          ...('simulationTimeMs' in frame && { simulationTimeMs: frame.simulationTimeMs }),
          native: frame.native, input: 'input' in frame ? frame.input : [] };
      });
    },
    snapshot() {
      if (!snapshotTask) {
        const task = use(freeze).finally(() => { if (snapshotTask === task) snapshotTask = undefined; });
        snapshotTask = task;
      }
      return snapshotTask;
    },
    async close() {
      closed = true;
      await Promise.allSettled(pending);
      try { if (temporary) await pool.store.remove(id); }
      finally { await pool.close(); }
    },
  };
}

export async function recoverStudioRecording(mark: StudioMark, delivered?: { file: File; through: number }) {
  const pool = await acquireArchive();
  let imported: string | undefined;
  try {
    if (!delivered && (!mark.archiveId || !(await pool.store.list()).includes(mark.archiveId)))
      throw Object.assign(Error('此浏览器没有原录制，请回原浏览器补交或修改为仅提交文字。'), { code: 'missing_archive' });
    const summary = delivered ? await pool.store.open(delivered.file) : await pool.store.reopen(mark.archiveId!);
    if (delivered) {
      imported = summary.id;
      if (head(summary).through !== delivered.through) throw Error('服务副本范围不符');
    }
    const records = (await pool.store.observations(timeline, 0)).filter(item => item.kind === 'studio-recording');
    const { header } = summary;
    if (records.length !== 1 || !match(mark, records[0].data as StudioStatus) || header.recordingRun.runId !== mark.runId ||
        header.buildKey !== mark.buildKey || header.artifactId !== mark.artifactId || header.releaseId !== mark.releaseId)
      throw Error('历史录制与项目或运行版本不符');
    const { through, state } = head(summary);
    return recordingEvidence(pool, { projectId: mark.projectId, versionId: mark.versionId, runId: mark.runId,
      buildKey: header.buildKey, artifactId: header.artifactId, releaseId: header.releaseId, archiveId: summary.id,
      recordingId: mark.recordingId, captureId: mark.captureId, paused: false, recording: false,
      received: through, committed: through, ...(state !== 'complete' && { error: '上次试玩中断，已保留第 ' + through + ' 步之前的记录（含该步）' }) }, undefined, !!delivered);
  } catch (error) {
    if (imported) await pool.store.remove(imported).catch(() => {});
    await pool.close();
    throw error;
  }
}
