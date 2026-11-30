import { PlaytestArchiveError, type PlaytestArchive, type PlaytestAsset, type PlaytestHeader, type PlaytestPath, type PlaytestExcerpt, type PlaytestExcerptSelection } from './archive.js';
import type { PlaytestFrame } from './game.js';

export interface PlaytestArchiveSummary {
  id: string;
  header: PlaytestHeader;
  paths: PlaytestPath[];
}
type Result<T> = { id: number; value?: T; error?: string; code?: PlaytestArchiveError['code']; progress?: { completed: number; total: number } };

export class BrowserPlaytestStore {
  private sequence = 0;
  private pending = new Map<number, {
    finish(message: Result<unknown>): void;
    progress?: (completed: number, total: number) => void;
  }>();
  private closed = false;

  get available() { return !this.closed; }

  constructor(private readonly worker: Worker) {
    worker.addEventListener('message', ({ data }: MessageEvent<Result<unknown> | { startupError: string }>) => {
      if ('startupError' in data) {
        this.close(data.startupError);
        return;
      }
      const call = this.pending.get(data.id);
      if (!call) return;
      if (data.progress) call.progress?.(data.progress.completed, data.progress.total);
      else call.finish(data);
    });
    worker.addEventListener('error', () => this.close('Playtest archive Worker failed'));
  }

  close(reason = 'Playtest archive Worker closed') {
    if (this.closed) return;
    this.closed = true;
    this.worker.terminate();
    for (const [id, call] of this.pending) call.finish({ id, error: reason });
  }

  private request<T>(op: string, fields: object = {}, signal?: AbortSignal, progress?: (completed: number, total: number) => void): Promise<T> {
    if (this.closed || signal?.aborted) return Promise.reject(signal?.reason ?? Error('Playtest archive Worker closed'));
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const cancel = () => { if (!this.closed) this.worker.postMessage({ op: 'cancel', target: id }); };
      const timer = setTimeout(() => {
        // Do not keep accepting writes on a transport whose last commit is unknown.
        this.close('Playtest archive Worker timed out; reopen to recover the committed prefix');
      }, op === 'append' || op === 'finish' ? 5000 : 120_000);
      const finish = (message: Result<unknown>) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        this.pending.delete(id);
        if (message.error) reject(message.code ? new PlaytestArchiveError(message.code, message.error) : Error(message.error));
        else resolve(message.value as T);
      };
      this.pending.set(id, { finish, progress });
      signal?.addEventListener('abort', cancel, { once: true });
      try { this.worker.postMessage({ id, op, ...fields }); }
      catch (error) { finish({ id, error: String(error) }); }
    });
  }

  create(header: PlaytestHeader, source: string) {
    return this.request<PlaytestArchiveSummary>('create', { header, source });
  }

  completeBuild(signal?: AbortSignal) { return this.request<PlaytestArchiveSummary>('complete-build', {}, signal); }

  discardBuild() { return this.request<void>('discard-build'); }

  list() { return this.request<string[]>('list'); }

  remove(name: string) { return this.request<void>('remove', { name }); }

  reopen(name: string) { return this.request<PlaytestArchiveSummary>('reopen', { name }); }

  open(file: File, signal?: AbortSignal, progress?: (completed: number, total: number) => void) {
    return this.request<PlaytestArchiveSummary>('open', { file }, signal, progress);
  }

  summary() { return this.request<PlaytestArchiveSummary>('summary'); }

  project() { return this.request<string | null>('project'); }

  append(path: string, frames: readonly PlaytestFrame[]) {
    return this.request<{ through: number }>('append', { path, frames });
  }

  finish(path: string, state: string) { return this.request<void>('finish', { path, state }); }

  fork(id: string, parent: string, cut: number) {
    return this.request<PlaytestArchiveSummary>('fork', { path: id, parent, cut });
  }

  timelineDigest(path: string, through: number) {
    return this.request<string>('timeline-digest', { path, through });
  }

  frames(path: string, first: number, last: number, options?: { expectedArchiveId: string; signal?: AbortSignal }) {
    return this.request<PlaytestFrame[]>('frames', { path, first, last, expectedArchiveId: options?.expectedArchiveId }, options?.signal);
  }

  feedbackAt(expectedArchiveId: string, path: string, step: number, after: number, signal?: AbortSignal) {
    return this.request<ReturnType<PlaytestArchive['feedbackAt']>>('feedback-at', { expectedArchiveId, path, step, after }, signal);
  }

  excerpt(expectedArchiveId: string, selection: PlaytestExcerptSelection, signal?: AbortSignal) {
    return this.request<PlaytestExcerpt>('excerpt', { expectedArchiveId, selection }, signal);
  }

  observations(path: string, step: number) {
    return this.request<ReturnType<PlaytestArchive['observations']>>('observations', { path, step });
  }

  putAsset(asset: PlaytestAsset) { return this.request<void>('put-asset', { asset }); }

  asset(path: string, signal?: AbortSignal, expectedArchiveId?: string) {
    return this.request<PlaytestAsset>('asset', { path, expectedArchiveId }, signal);
  }

  note(path: string, step: number, kind: string, data: unknown) {
    return this.request<void>('observe', { path, step, kind, data });
  }

  export(signal?: AbortSignal, progress?: (completed: number, total: number) => void) {
    return this.request<File>('export', {}, signal, progress);
  }
}
