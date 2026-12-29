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

export function recordingEvidence(pool: Pool, current: StudioStatus, recording?: PlaytestRecording) {
  let id = current.archiveId!;
  let closed = false;
  let pending = Promise.resolve();
  // A queued note invalidates any in-flight snapshot for subsequent callers,
  // even if the archive has not advanced a single step.
  let snapshotTask: ReturnType<typeof freeze> | undefined;
  let derived = false;
  const status = (): StudioStatus => recording ? { ...current, received: recording.receivedThrough,
    committed: recording.writtenThrough, recording: current.recording && !recording.stopping } : { ...current };

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(Error('录制已关闭'));
    const task = pending.then(async () => {
      // Freeze the barrier at dispatch. Fast games may keep sending new frames.
      if (recording && recording.receivedThrough > recording.writtenThrough) {
        if (!await recording.waitForCommit(recording.receivedThrough)) await recording.result;
      }
      for (let attempt = 0; ; attempt++) {
        try { return await fn(); }
        catch (error) {
          if ((error as { code?: string }).code !== 'busy' || attempt === 3) throw error;
          await delay(80 * 2 ** attempt);
        }
      }
    });
    pending = task.then(() => {}, () => {});
    return task;
  }

  async function locate(mark: StudioMark) {
    if (!match(mark, current) || mark.archiveId !== current.archiveId || mark.timeline !== timeline ||
        !Number.isSafeInteger(mark.step) || mark.step < 0 || mark.step > status().committed)
      throw Error('标记不属于此录制或尚未写入，请重新选择');
    const target = await pool.store.frameTarget(id, { timeline, step: mark.step, frameId: mark.frameId ?? undefined });
    if (!target.frameId) throw Error('缺少稳定帧 ID');
    return { ...target, frameId: target.frameId };
  }

  async function freeze() {
    const currentHead = head(await pool.store.summary());
    if (!currentHead.through) throw Error('请先完成第一次操作，再导出录制');
    let snapshot;
    try {
      snapshot = currentHead.state === 'recording'
        ? await pool.store.exportLiveSnapshot(id, { timeline, firstCaptureStep: 1 })
        : await pool.store.exportSnapshot(id, null);
    } catch (error) {
      if ((error as { code?: string }).code !== 'not_ready' || head(await pool.store.summary()).state === 'recording') throw error;
      snapshot = await pool.store.exportSnapshot(id, null);
    }
    const through = snapshot.paths.find(p => p.id === timeline)?.through;
    if (!through || snapshot.recordingRunId !== current.runId) throw Error('副本与录制不符');
    const last = snapshot.playhead ?? await pool.store.frameTarget(id, { timeline, step: through });
    if (last.step !== through || last.timeline !== timeline || !last.frameId) throw Error('无法定位副本末帧');
    return { ...status(), through, frameId: last.frameId, file: snapshot.file, derived };
  }

  return {
    status,
    readFrame(mark: StudioMark) {
      const anchor = { ...mark };
      return enqueue(async () => {
        const { frame, frameId } = await locate(anchor);
        return { step: frame.step, frameId, store: frame.store, assertions: frame.assertions,
          native: frame.native, input: 'input' in frame ? frame.input : [] };
      });
    },
    saveNote(mark: StudioMark, noteId: string, text: string) {
      const anchor = { ...mark };
      snapshotTask = undefined;
      return enqueue(async () => {
        const { step, frameId } = await locate(anchor);
        if (step === 0) throw Error('初始状态无法作为录制现场，请选择第一步以后的操作');
        if (!noteId || !text.trim()) throw Error('空反馈或缺少批注编号');
        // A recovered page can read the old archive, but cannot resume its
        // original writer. Resolve lost receipts before making a derived copy.
        if (!recording && !derived) {
          let cursor: number | null = null;
          do {
            const page = await pool.store.feedbackAt(id, timeline, step, cursor, undefined, frameId);
            const found = page.items.find(item => item.feedbackId === noteId);
            if (found) {
              if (found.text !== text) throw Error('本批注编号已对应不同文字');
              return { ...anchor, frameId, noteId, derived };
            }
            cursor = page.next;
          } while (cursor !== null);
          const copy = await freeze();
          const opened = await pool.store.open(copy.file);
          try {
            await pool.store.note(timeline, 0, 'studio-recovery', { recordingId: current.recordingId, through: copy.through },
              { expectedArchiveId: opened.id });
            id = opened.id;
            derived = true;
          } catch (error) {
            await pool.store.remove(opened.id).catch(() => {});
            await pool.store.reopen(id);
            throw error;
          }
        }
        const saved = await pool.store.addFeedback(id, { timeline, step, frameId }, text, undefined, noteId);
        if (saved.feedbackId !== noteId || saved.step !== step || saved.frameId !== frameId || saved.text !== text)
          throw Error('批注回执与本次反馈不一致');
        return { ...anchor, frameId, noteId, derived };
      });
    },
    snapshot() {
      if (!snapshotTask) {
        const task = enqueue(freeze).finally(() => { if (snapshotTask === task) snapshotTask = undefined; });
        snapshotTask = task;
      }
      return snapshotTask;
    },
    async close() {
      closed = true;
      await pending;
      // A recovered copy is scratch space. The original is immutable, the
      // outbox retains every unsent note and exported files are independent.
      if (derived && id !== current.archiveId) await pool.store.remove(id).catch(() => {});
      await pool.close();
    },
  };
}

export async function recoverStudioRecording(mark: StudioMark) {
  const pool = await acquireArchive();
  try {
    if (!mark.archiveId || !(await pool.store.list()).includes(mark.archiveId))
      throw Object.assign(Error('此浏览器没有原录制，请回原浏览器补交或修改为仅提交文字。'), { code: 'missing_archive' });
    const summary = await pool.store.reopen(mark.archiveId);
    const records = (await pool.store.observations(timeline, 0)).filter(item => item.kind === 'studio-recording');
    const { header } = summary;
    if (records.length !== 1 || !match(mark, records[0].data as StudioStatus) || header.recordingRun.runId !== mark.runId ||
        header.buildKey !== mark.buildKey || header.artifactId !== mark.artifactId || header.releaseId !== mark.releaseId)
      throw Error('历史录制与项目或运行版本不符');
    const { through, state } = head(summary);
    return recordingEvidence(pool, { projectId: mark.projectId, versionId: mark.versionId, runId: mark.runId,
      buildKey: header.buildKey, artifactId: header.artifactId, releaseId: header.releaseId, archiveId: summary.id,
      recordingId: mark.recordingId, captureId: mark.captureId, paused: false, recording: false,
      received: through, committed: through, ...(state !== 'complete' && { error: '上次试玩中断，已保留第 ' + through + ' 步之前的记录（含该步）' }) });
  } catch (error) {
    await pool.close();
    throw error;
  }
}
