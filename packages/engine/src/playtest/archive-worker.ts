import type { default as sqlite3InitModule, Database, OpfsSAHPoolDatabase, SAHPoolUtil } from '@sqlite.org/sqlite-wasm';
import {
  MAX_PLAYTEST_EXCERPT_POSITIONS, MAX_PLAYTEST_FILE_BYTES, PLAYTEST_EXTENSION, PlaytestArchive, PlaytestArchiveError,
  PlaytestContinuationError, PlaytestHeadChangedError, PlaytestWriteConflictError,
  isPlaytestFeedbackId, isPlaytestFrameId, type PlaytestDatabase, type PlaytestFeedbackClipSelection,
  type PlaytestFeedbackLinkTarget, type PlaytestFeedbackShare, type PlaytestFeedbackShareSelection,
  type PlaytestCaptureShare, type PlaytestCaptureShareSelection, type PlaytestClipAddress, type PlaytestClipFeedbackTarget,
  type PlaytestLiveCaptureShareSelection, type PlaytestAssetBlob, type PlaytestFrameTarget,
} from './archive.js';
import type { PlaytestFramePosition } from './frame-selection.js';
import { MAX_PLAYTEST_STEPS } from './game.js';
import { PlaytestCaptureChangedError } from './capture-writes.js';
import { CaptureReceiver, captureScope } from './capture-transfer.js';
import { PlaytestCaptureLedger } from './capture-ledger.js';
import { PlaytestWriteUnconfirmedError } from './recording.js';
import type { PlaytestArchiveBuild, PlaytestArchiveSelection, PlaytestCaptureFrame } from './browser-store.js';

type SQLite = Awaited<ReturnType<typeof sqlite3InitModule>>;
type Scope = {
  location: Location;
  postMessage(value: unknown, transfer?: Transferable[]): void;
  onmessage: ((message: MessageEvent) => void) | null;
};
type Request = { id: number; op: string; [key: string]: any };
const validName = /^\/[a-f\d-]{36}\.godotrecord$/;
const exportName = /^[a-f\d-]{36}\.godotrecord$/;
const exportLifetime = 120_000;
const chunkSize = 256 * 1024;
type DirectoryEntries = FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> };
const removeEntry = (directory: FileSystemDirectoryHandle, name: string) => directory.removeEntry(name).catch(error => {
  if (!(error instanceof DOMException) || error.name !== 'NotFoundError') throw error;
});
const yieldTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));
// Yield to Worker messages without the nested timer clamp on long history reads.
function yieldHistoryPage() {
  return new Promise<void>(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); port2.close(); resolve(); };
    port2.postMessage(0);
  });
}

function database(db: Database): PlaytestDatabase {
  return {
    exec(sql, ...bindings) { if (bindings.length) db.exec({ sql, bind: bindings }); else db.exec(sql); },
    one(sql, ...bindings) { return db.selectObject(sql, bindings.length ? bindings : undefined); },
    all(sql, ...bindings) { return db.selectObjects(sql, bindings.length ? bindings : undefined); },
  };
}

export function servePlaytestArchive(scope: Scope, wasmURL: string,
  initialize: (options: { locateFile: () => string }) => Promise<unknown>) {
  const exportDirectory = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('godotai-playtest-exports', { create: true });
  async function removeExport(name: string) {
    if (!exportName.test(name)) throw Error('Invalid playtest export name');
    await removeEntry(await exportDirectory(), name);
  }
  const state = initialize({ locateFile: () => wasmURL }).then(async api => {
    const sqlite = api as SQLite;
    const pool = await sqlite.installOpfsSAHPoolVfs({
      name: 'godotai-playtest', directory: 'godotai-playtest-v1', initialCapacity: 8, preserveOnInitFailure: true,
    });
    // A previous Worker may have terminated during a download. Retire its expired files.
    const directory = await exportDirectory() as DirectoryEntries;
    for await (const entry of directory.values()) {
      if (entry.kind !== 'file' || !exportName.test(entry.name)) continue;
      const file = await (entry as FileSystemFileHandle).getFile();
      const wait = Math.max(0, file.lastModified + exportLifetime - Date.now());
      setTimeout(() => { void removeExport(entry.name).catch(() => {}); }, wait);
    }
    const staging = await (await navigator.storage.getDirectory()).getDirectoryHandle('godotai-playtest-staging', { create: true }) as DirectoryEntries;
    for await (const entry of staging.values()) {
      const name = '/' + entry.name;
      if (entry.kind !== 'file' || !validName.test(name)) continue;
      if (pool.getFileNames().includes(name)) pool.unlink(name);
      await removeEntry(staging, entry.name);
    }
    return { sqlite, pool, staging };
  });
  // A failed OPFS installation cannot service later commands on this Worker.
  void state.catch(error => scope.postMessage({ startupError: error instanceof Error ? error.message : String(error) }));
  const cancelled = new Set<number>();
  let queue = Promise.resolve();
  const pending = new Set<number>();
  let pendingCaptureRead: number | undefined;
  type OpenArchive = {
    name: string; db: OpfsSAHPoolDatabase; archive: PlaytestArchive;
    executionVerified?: boolean; verifiedRevision?: string;
  };
  let current: OpenArchive | undefined;
  let staged: OpenArchive | undefined;
  let liveExport: { id: number; pinsFrames: boolean; done: Promise<void>; snapshotName?: string } | undefined;
  let captureWrites: PlaytestCaptureLedger;
  const chunks = new CaptureReceiver();

  const progress = (id: number, completed: number, total: number) => scope.postMessage({ id, progress: { completed, total } });
  const check = (id: number) => { if (cancelled.has(id)) throw Error('Playtest archive operation cancelled'); };
  function visiblePaths(archive: PlaytestArchive, paths = archive.branchState().branches) {
    if (archive.hasRollingRetention) {
      for (const path of paths) path.visibleStart ??= Math.max(path.retainedFrom ?? 0, archive.header.derivedFrom?.first ?? 0);
    }
    return paths;
  }
  const summary = ({ name, archive }: OpenArchive, state = archive.branchState()) => {
    const { activeTimeline } = state;
    const paths = visiblePaths(archive, state.branches);
    const updatedAt = archive.updatedAt;
    const root = paths.find(path => path.id === 'original')!;
    return { id: name, schemaVersion: archive.schemaVersion, header: archive.header, paths, revision: archive.revision,
      ...(updatedAt !== undefined && { updatedAt }),
      ...(activeTimeline && activeTimeline !== 'original' && { activeTimeline }),
      ...(archive.hasRollingRetention && { retainedFrom: root.retainedFrom, visibleStart: root.visibleStart }) };
  };
  const makeName = () => '/' + crypto.randomUUID() + PLAYTEST_EXTENSION;
  function switchArchive(next: OpenArchive) {
    chunks.clear();
    captureWrites = new PlaytestCaptureLedger(database(next.db), next.archive, next.name);
    current?.db.close();
    current = next;
  }

  function openDatabase(pool: SAHPoolUtil, name: string) {
    const db = new pool.OpfsSAHPoolDb(name);
    try {
      db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA cache_size=-4096; PRAGMA trusted_schema=OFF;');
      db.exec('PRAGMA max_page_count=' + Math.floor(MAX_PLAYTEST_FILE_BYTES / Number(db.selectValue('PRAGMA page_size'))));
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  function readDatabase(pool: SAHPoolUtil, name: string) {
    const db = new pool.OpfsSAHPoolDb(name);
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-4096;');
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  function readArchive(db: OpfsSAHPoolDatabase) {
    const archive = PlaytestArchive.open(database(db));
    archive.clipCheckpoint();
    return archive;
  }

  function selectFrame(archive: PlaytestArchive, { timeline, frameId, feedbackId, recordingRunId }:
    Pick<PlaytestFeedbackLinkTarget, 'timeline' | 'frameId'> & Partial<PlaytestFeedbackLinkTarget>) {
    if (!isPlaytestFrameId(frameId) || frameId.startsWith('initial:')) throw Error('帧链接需要已录制帧的 ID');
    let path = timeline;
    if (recordingRunId !== undefined) {
      if (!isPlaytestFeedbackId(feedbackId)) throw Error('分享链接缺少有效的反馈 ID');
      if (archive.header.recordingRun.runId !== recordingRunId)
        throw new PlaytestArchiveError('feedback_link_unavailable', '此归档的录制身份与分享链接不符，请选择匹配的试玩归档');
      const clip = archive.header.clip;
      if (clip) {
        if (clip.timeline !== timeline)
          throw new PlaytestArchiveError('feedback_link_unavailable', '片段的来源时间线与分享链接不符，请选择匹配的试玩归档');
        path = 'original';
      }
    }
    const target = archive.frameTarget(path, undefined, frameId);
    const feedback = feedbackId === undefined ? undefined : archive.feedbackById(path, feedbackId, { frameId });
    return { target, ...(feedback && { feedback }) };
  }

  // Resolve against the staged file. Looking up an address after switchArchive would
  // replace the reader's current archive even when the requested position is invalid.
  async function selectFullArchive(opened: OpenArchive, id: number, identity?: PlaytestArchiveBuild,
    selection?: PlaytestArchiveSelection, playhead?: PlaytestFrameTarget) {
    const { archive } = opened;
    const { header } = archive;
    if (header.clip) throw new PlaytestArchiveError('invalid_archive', '需要完整试玩归档');
    if (identity && (header.buildKey !== identity.buildKey || header.artifactId !== identity.artifactId
      || identity.releaseId !== undefined && header.releaseId !== identity.releaseId
      || identity.descriptorHash !== undefined && header.descriptorHash !== identity.descriptorHash
      || identity.candidateId !== undefined && header.candidateId !== identity.candidateId))
      throw new PlaytestArchiveError('invalid_identity', '归档与指定发布构建不匹配');
    // The OPFS handle owns this copy. A new handle or a changed revision must pass a fresh audit.
    const revision = archive.revision;
    if (!revision || revision !== opened.verifiedRevision) {
      await archive.validatePortable({ check: () => check(id), yieldPage: yieldTask,
        assetsAlreadyVerified: opened.executionVerified });
      check(id);
      opened.executionVerified = true;
      opened.verifiedRevision = revision ?? undefined;
    }
    const branches = archive.branchState();
    const document = summary(opened, branches);
    if (selection !== undefined) {
      const { recordingRunId, timeline, step, frameId, feedbackId } = selection;
      if (!timeline) throw new PlaytestArchiveError('frame_unavailable', '请指定时间线');
      if (recordingRunId !== undefined && recordingRunId !== header.recordingRun.runId)
        throw new PlaytestArchiveError('invalid_identity', '归档与指定录制身份不匹配');
      const feedback = feedbackId === undefined ? undefined : archive.feedbackById(timeline, feedbackId, { step, frameId });
      const through = document.paths.find(path => path.id === timeline)?.through;
      const target = archive.frameTarget(timeline, feedback?.step ?? step ?? (frameId === undefined ? through : undefined),
        feedback?.frameId ?? frameId);
      return { summary: document, target, ...(feedback && { feedback }) };
    }
    // An editor import without a saved position stays idle. The build-bound viewer opens at the active tail.
    if (playhead || !identity) return { summary: document, target: playhead };
    const branch = document.paths.find(path => path.id === branches.activeTimeline);
    return { summary: document, target: branch && archive.frameTarget(branch.id, branch.through) };
  }

  async function findFeedbackArchive(pool: SAHPoolUtil, selection: PlaytestFeedbackLinkTarget, hint: string, id: number) {
    const { recordingRunId, timeline, frameId, feedbackId } = selection;
    if (typeof recordingRunId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(recordingRunId)
      || typeof timeline !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(timeline)
      || !isPlaytestFrameId(frameId) || frameId.startsWith('initial:') || !isPlaytestFeedbackId(feedbackId))
      throw Error('反馈分享链接无效');
    const names = pool.getFileNames().filter(name => validName.test(name));
    const preferred = [current?.name, hint].filter((name): name is string => name !== undefined && names.includes(name));
    const candidates = new Set([...preferred, ...names]);
    let match: string | undefined;
    let unavailable: string | undefined;
    const select = (name: string) => {
      if (current?.name === name) {
        if (current.archive.header.recordingRun.runId !== recordingRunId) return false;
        selectFrame(current.archive, selection);
        return true;
      }
      const db = readDatabase(pool, name);
      try {
        // The header is a filter. A matching file still undergoes the normal archive and frame checks.
        if (db.selectValue("SELECT json_extract(json,'$.recordingRun.runId') FROM header WHERE id=1") !== recordingRunId)
          return false;
        selectFrame(readArchive(db), selection);
        return true;
      } finally { db.close(); }
    };
    for (const name of candidates) {
      check(id);
      let selected = false;
      try { selected = select(name); }
      catch (error) {
        if (!unavailable && error instanceof PlaytestArchiveError) {
          if (error.code === 'frame_unavailable') unavailable = '此帧已失效或不在所选时间线';
          if (error.code === 'feedback_unavailable') unavailable = '此反馈已失效或不在所选时间线';
        }
      }
      if (selected) {
        if (preferred.includes(name)) return name;
        if (match !== undefined)
          throw new PlaytestArchiveError('feedback_link_unavailable', '找到多个匹配副本，请选择并打开共享的试玩归档');
        match = name;
      }
      await yieldTask();
    }
    check(id);
    if (match !== undefined) return match;
    throw new PlaytestArchiveError('feedback_link_unavailable',
      (unavailable ? unavailable + '。' : '') + '请选择并打开包含此反馈的试玩归档');
  }

  async function readFileChunks(sqlite: SQLite, db: Database, id: number, consume: (bytes: Uint8Array<ArrayBuffer>, offset: number) => void) {
    const { capi, wasm } = sqlite;
    const size = Number(db.selectValue('PRAGMA page_count')) * Number(db.selectValue('PRAGMA page_size'));
    if (!Number.isSafeInteger(size) || size > MAX_PLAYTEST_FILE_BYTES) throw Error('Playtest file exceeds budget');
    const pointer = wasm.allocPtr(1);
    let buffer: number | undefined;
    try {
      buffer = wasm.alloc(chunkSize);
      const result = capi.sqlite3_file_control(db.pointer!, 'main', capi.SQLITE_FCNTL_FILE_POINTER, pointer);
      if (result !== capi.SQLITE_OK) throw Error('Unable to read committed playtest file');
      const nativeFile = new capi.sqlite3_file(wasm.peekPtr(pointer));
      const methods = new capi.sqlite3_io_methods(nativeFile.$pMethods);
      const read = wasm.functionEntry((methods as unknown as { $xRead: number }).$xRead);
      if (!read) throw Error('Playtest file reader unavailable');
      for (let offset = 0; offset < size; offset += chunkSize) {
        check(id);
        const amount = Math.min(chunkSize, size - offset);
        if (read(nativeFile.pointer, buffer, amount, BigInt(offset)) !== capi.SQLITE_OK) throw Error('Unable to read playtest file');
        consume(wasm.heap8u().subarray(buffer, buffer + amount) as Uint8Array<ArrayBuffer>, offset);
        if (offset % (4 * 1024 * 1024) === 0) {
          progress(id, offset + amount, size);
          await yieldTask();
        }
      }
      check(id);
      return size;
    } finally { if (buffer !== undefined) wasm.dealloc(buffer); wasm.dealloc(pointer); }
  }

  async function copyFile(sqlite: SQLite, db: Database, id: number, filename?: string) {
    const directory = await exportDirectory();
    const name = crypto.randomUUID() + PLAYTEST_EXTENSION;
    const file = await directory.getFileHandle(name, { create: true });
    const handle = await (file as FileSystemFileHandle & { createSyncAccessHandle(): Promise<{
      write(bytes: Uint8Array, position: { at: number }): number;
      flush(): void;
      close(): void;
    }> }).createSyncAccessHandle().catch(async error => {
      await removeExport(name);
      throw error;
    });
    let completed = false;
    try {
      const size = await readFileChunks(sqlite, db, id, (bytes, offset) => {
        if (handle.write(bytes, { at: offset }) !== bytes.byteLength) throw Error('Unable to copy playtest file');
      });
      handle.flush();
      completed = true;
      progress(id, size, size);
    } finally {
      handle.close();
      if (!completed) await directory.removeEntry(name);
    }
    if (filename !== undefined) {
      try {
        check(id);
        // Materialize the returned bytes before deleting the temporary OPFS file.
        const blob = await new Response((await file.getFile()).stream()).blob();
        check(id);
        return new File([blob], filename, { type: 'application/octet-stream' });
      } finally { await removeExport(name); }
    }
    setTimeout(() => { void removeExport(name).catch(() => {}); }, exportLifetime);
    return file.getFile();
  }

  async function materializeSnapshot(sqlite: SQLite, db: Database, id: number, filename: string) {
    // Each Blob owns its bytes. Live exports can avoid writing and syncing a second OPFS file.
    const chunks: Blob[] = [];
    const size = await readFileChunks(sqlite, db, id, bytes => { chunks.push(new Blob([bytes])); });
    progress(id, size, size);
    return new File(chunks, filename, { type: 'application/octet-stream' });
  }

  async function backupDatabase(sqlite: SQLite, source: Database, destination: Database, id: number) {
    const { capi } = sqlite;
    const backup = capi.sqlite3_backup_init(destination.pointer!, 'main', source.pointer!, 'main');
    if (!backup) throw Error('Unable to prepare playtest archive snapshot');
    try {
      for (;;) {
        check(id);
        const result = capi.sqlite3_backup_step(backup, 256);
        if (result === capi.SQLITE_DONE) return;
        if (result !== capi.SQLITE_OK) throw Error('Unable to copy playtest archive snapshot');
        await yieldTask();
      }
    } finally { capi.sqlite3_backup_finish(backup); }
  }

  async function dispatch(request: Request) {
    const { sqlite, pool, staging } = await state;
    const discard = async (name: string) => {
      if (pool.getFileNames().includes(name)) pool.unlink(name);
      await removeEntry(staging, name.slice(1));
    };
    const { op, id } = request;
    check(id);
    if (op === 'capture-part') return chunks.accept(request.part);
    if (op === 'cancel-capture-parts') return chunks.cancel(request.token);
    if (request.transfer) {
      if (op === 'create') request.header = await chunks.consume(request.transfer, captureScope(op));
      else if (op === 'append') {
        request.frames = await chunks.consume(request.transfer,
          captureScope(op, request.expectedArchiveId, request.lease.epoch, request.path, request.from));
        if (request.frames[0]?.step !== request.from) throw Error('Capture batch start changed');
      } else if (op === 'fork-and-append-first' || op === 'continue-and-append-first') {
        request.frame = await chunks.consume(request.transfer, captureScope(op, request.expectedArchiveId,
          request.lease.epoch, request.path ?? request.fallback, request.lease.cut + 1));
      } else throw Error('Unsupported capture payload');
      check(id);
    }
    if (liveExport && liveExport.id !== id && ['create', 'open', 'reopen', 'reopen-feedback-link', 'derive-clip', 'remove', 'complete-build',
      'discard-build', 'fork-and-append-first', 'continue-and-append-first', 'export', 'migrate-snapshot', 'export-snapshot', 'export-feedback-clip',
      'export-feedback-share', 'export-capture-share', 'export-live-capture-share', 'export-live-snapshot', 'prepare-live-assets'].includes(op))
      throw new PlaytestArchiveError('busy', '正在导出录制快照');
    if (op === 'list') return pool.getFileNames().filter(name => validName.test(name) && name !== staged?.name && name !== liveExport?.snapshotName);
    if (staged && ['create', 'open', 'reopen', 'reopen-feedback-link', 'derive-clip', 'remove'].includes(op))
      throw Error('Finish or discard the staged playtest build first');
    if (op === 'remove') {
      const { name } = request;
      if (typeof name !== 'string' || !validName.test(name) || !pool.getFileNames().includes(name))
        throw Error('Unknown local playtest archive');
      if (current?.name === name) {
        current.db.close();
        current = undefined;
      }
      if (!pool.unlink(name)) throw Error('Unable to remove local playtest archive');
      return;
    }
    if (op === 'create') {
      await pool.reserveMinimumCapacity(pool.getFileCount() + 4);
      const name = makeName();
      await staging.getFileHandle(name.slice(1), { create: true });
      let db: OpfsSAHPoolDatabase | undefined;
      try {
        db = openDatabase(pool, name);
        const archive = PlaytestArchive.create(database(db), request.header);
        archive.setProject(request.source);
        staged = { name, archive, db };
        return summary(staged);
      } catch (error) { db?.close(); await discard(name); throw error; }
    }
    if (op === 'reopen' || op === 'open' || op === 'reopen-feedback-link') {
      let name = op === 'reopen-feedback-link' ? await findFeedbackArchive(pool, request.selection, request.name, id) : request.name as string;
      if (op === 'open') {
        const { file } = request as { file?: File };
        if (!(file instanceof File) || file.size < 512 || file.size > MAX_PLAYTEST_FILE_BYTES) throw Error('Playtest file exceeds budget or is empty');
        const prefix = new DataView(await file.slice(0, 100).arrayBuffer());
        const page = prefix.getUint16(16) === 1 ? 65536 : prefix.getUint16(16);
        if (page * prefix.getUint32(28) !== file.size) throw Error('Truncated or invalid playtest file');
        await pool.reserveMinimumCapacity(pool.getFileCount() + 4);
        name = makeName();
        await staging.getFileHandle(name.slice(1), { create: true });
        let offset = 0;
        try {
          const total = await pool.importDb(name, async () => {
            check(id);
            if (offset === file.size) return undefined;
            const bytes = new Uint8Array(await file.slice(offset, offset + chunkSize).arrayBuffer());
            offset += bytes.byteLength;
            if (offset === file.size || offset % (4 * 1024 * 1024) === 0) progress(id, offset, file.size);
            return bytes;
          });
          check(id);
          if (total !== file.size) throw Error('Incomplete playtest file');
        } catch (error) { await discard(name); throw error; }
      } else if (!validName.test(name) || !pool.getFileNames().includes(name)) throw Error('Unknown local playtest archive');
      const select = (target: OpenArchive, playhead?: PlaytestFrameTarget) => {
        if (request.openFullArchive)
          return selectFullArchive(target, id, request.expectedBuild, request.selection, playhead);
        if (request.selection !== undefined)
          return { summary: summary(target), ...selectFrame(target.archive, request.selection) };
        if (request.openCaptureClip) {
          const clip = target.archive.header.clip;
          if (!clip) throw new PlaytestArchiveError('invalid_archive', '需要有效的试玩片段');
          const startAt: PlaytestClipAddress = request.startAt ?? { step: Math.max(clip.first, 1) };
          const position = target.archive.frameTarget('original', startAt.step, startAt.frameId);
          if (position.step === 0) throw Error('请定位到第 1 步或之后');
          return { summary: summary(target), target: position };
        }
        if (!request.openSharedFeedback) return summary(target);
        const feedback = target.archive.header.clip?.feedbackTarget;
        if (request.requireSharedFeedback && !feedback)
          throw new PlaytestArchiveError('invalid_archive', '试玩文件缺少片段分享定位');
        if (request.feedbackId !== undefined && feedback?.feedbackId !== request.feedbackId)
          throw new PlaytestArchiveError('feedback_unavailable', '归档与收件箱的反馈编号不匹配');
        return { summary: summary(target), ...(feedback ? selectFrame(target.archive, { ...feedback, timeline: 'original' })
          : playhead && { target: playhead }) };
      };
      if (current?.name === name) return select(current);
      // Validate the staged database before publishing it as current.
      let db: OpfsSAHPoolDatabase | undefined;
      try {
        db = readDatabase(pool, name);
        const archive = readArchive(db);
        const opened: OpenArchive = { name, db, archive };
        const playhead = op === 'open' ? archive.exportedPlayhead() : undefined;
        const result = await select(opened, playhead);
        if (request.requireSharedFeedback || request.openCaptureClip) {
          await archive.validatePortable({ check: () => check(id), yieldPage: yieldTask });
          opened.executionVerified = true;
        } else if (!request.openFullArchive && archive.header.contract.version === 2) {
          await archive.validateRecording({ check: () => check(id), yieldPage: yieldTask });
        }
        db.exec('PRAGMA query_only=OFF; PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
        db.exec('PRAGMA max_page_count=' + Math.floor(MAX_PLAYTEST_FILE_BYTES / Number(db.selectValue('PRAGMA page_size'))));
        // The File carries its launch position. The imported database will have its own playhead.
        if (op === 'open') archive.clearExportedPlayhead();
        if (op === 'open') await removeEntry(staging, name.slice(1));
        check(id);
        switchArchive(opened);
        return result;
      } catch (error) {
        db?.close();
        if (op === 'open') await discard(name);
        throw error;
      }
    }
    if (op === 'discard-build') {
      if (staged) {
        const { name, db } = staged;
        db.close();
        staged = undefined;
        await discard(name);
      }
      return;
    }
    if (op === 'put-asset') {
      if (!staged) throw Error('Stage a playtest build before writing assets');
      return staged.archive.addAsset(request.asset);
    }
    if (op === 'complete-build' && staged) {
      // Every asset in this staged database passed addAsset before publication.
      const options = { check: () => check(id) };
      if (request.recordingOnly === true) await staged.archive.validateRecording(options);
      else await staged.archive.validatePortable({ ...options, assetsAlreadyVerified: true });
      if (request.candidateResult !== undefined) {
        staged.archive.addObservation('original', 0, 'saved-candidate', request.candidateResult);
        staged.archive.finish('original', 'complete');
      }
      staged.executionVerified = request.recordingOnly !== true;
      await removeEntry(staging, staged.name.slice(1));
      switchArchive(staged);
      staged = undefined;
    }
    if (!current) throw Error('Open a playtest archive first');
    if ((['feedback-at', 'add-feedback', 'excerpt', 'frame-target', 'capture-frame', 'continuation-expectation', 'checkpoint-store-history', 'store-commit-page', 'frame-evidence', 'frame-diff', 'store-plan', 'observations-at',
      'require-execution', 'clip-checkpoint', 'recovery-checkpoint', 'replay-frames', 'preview-feedback-delivery', 'export-feedback-clip', 'export-feedback-share', 'export-capture-share',
      'export-live-capture-share', 'migrate-snapshot', 'export-snapshot', 'export-live-snapshot', 'prepare-live-assets'].includes(op)
      || (op === 'observe' || op === 'frames') && request.expectedArchiveId !== undefined)
      && request.expectedArchiveId !== current.name) throw Error('归档已切换，请重新选择时间线');
    if (['capture-baseline', 'claim-capture', 'release-capture', 'fork-and-append-first', 'continue-and-append-first', 'append', 'finish'].includes(op)
      && request.expectedArchiveId !== current.name) throw new PlaytestCaptureChangedError('Playtest archive changed during recording');
    const { archive, db, executionVerified } = current;
    if (op === 'derive-clip') {
      if (request.expectedArchiveId !== current.name) throw new PlaytestHeadChangedError('片段已切换');
      await pool.reserveMinimumCapacity(pool.getFileCount() + 4);
      const name = makeName();
      await staging.getFileHandle(name.slice(1), { create: true });
      let copyDb: OpfsSAHPoolDatabase | undefined;
      try {
        copyDb = openDatabase(pool, name);
        const copy = await archive.deriveClip(database(copyDb), { check: () => check(id), yieldPage: yieldTask });
        const opened = { name, archive: copy, db: copyDb, executionVerified: true };
        const result = summary(opened);
        await removeEntry(staging, name.slice(1));
        check(id);
        switchArchive(opened);
        return result;
      } catch (error) {
        copyDb?.close();
        await discard(name);
        throw error;
      }
    }
    async function exportClip(timeline: string, first: number, last: number, replayPrefix: boolean | undefined,
      feedbackTarget: PlaytestClipFeedbackTarget | null, lastObservationId?: number, referenceAssets = false) {
      const options = { check: () => check(id), yieldPage: yieldTask };
      const assets: PlaytestAssetBlob[] | undefined = op === 'export-feedback-share' ? request.assets : undefined;
      const name = op === 'export-live-capture-share' ? undefined : makeName();
      if (name) {
        await pool.reserveMinimumCapacity(pool.getFileCount() + 4);
        await staging.getFileHandle(name.slice(1), { create: true });
      }
      let clipDb: Database | undefined;
      try {
        // The recording stays on the durable VFS. Building the disposable live clip in memory
        // avoids synchronously flushing whole asset inserts ahead of waiting recording writes.
        clipDb = name ? openDatabase(pool, name) : new sqlite.oo1.DB(':memory:');
        if (!name) {
          clipDb.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF;');
          clipDb.exec('PRAGMA max_page_count=' + Math.floor(MAX_PLAYTEST_FILE_BYTES / Number(clipDb.selectValue('PRAGMA page_size'))));
        }
        const retained = !name ? new Map((request.assets as PlaytestAssetBlob[]).map(asset => [asset.path, asset])) : undefined;
        const clip = await archive.extractClip(database(clipDb), timeline, first, last, { ...options, replayPrefix, feedbackTarget, lastObservationId,
          ...(feedbackTarget && { feedbackScope: request.selection.feedbackScope, expectedFeedbackDigest: request.selection.expectedFeedbackDigest }),
          referenceAssets: referenceAssets || !!assets,
          assetReader: retained && (async path => {
            const asset = retained.get(path);
            if (!asset) throw new PlaytestArchiveError('missing_asset', 'Missing retained playtest asset ' + path);
            return { path, sha256: asset.sha256, bytes: new Uint8Array(await asset.blob.arrayBuffer()) };
          }) });
        const output = PlaytestArchive.open(database(clipDb));
        for (const asset of assets ?? []) {
          check(id);
          await output.addAsset({ path: asset.path, sha256: asset.sha256, bytes: new Uint8Array(await asset.blob.arrayBuffer()) });
        }
        if (referenceAssets) await output.validateRecording(options);
        else await output.validatePortable({ ...options, assetsAlreadyVerified: true });
        const filename = 'playtest-' + first + '-' + last + PLAYTEST_EXTENSION;
        const file = name ? await copyFile(sqlite, clipDb, id, op === 'export-feedback-clip' ? undefined : filename)
          : new File([sqlite.capi.sqlite3_js_db_export(clipDb.pointer!)], filename, { type: 'application/octet-stream' });
        const updatedAt = output.updatedAt;
        return { file, recordingRunId: archive.header.recordingRun.runId, timeline: clip.timeline,
          ...(updatedAt !== undefined && { updatedAt }),
          range: { first, last }, replayPrefix: clip.replayPrefix === true };
      } finally {
        try { clipDb?.close(); } finally { if (name) await discard(name); }
      }
    }
    switch (op) {
      case 'complete-build':
      case 'summary': return summary(current);
      case 'branches':
      case 'create-branch':
      case 'checkout-branch':
      case 'plan-branch-deletion':
      case 'plan-branch-truncation':
      case 'truncate-branch':
      case 'delete-branch': {
        if (request.expectedArchiveId !== current.name) throw Error('归档已切换，请重新选择时间线');
        if (op === 'branches') return { ...archive.branchState(), revision: archive.revision };
        if (op === 'checkout-branch') return archive.checkoutBranch(request.timeline);
        if (op === 'create-branch') return request.checkout
          ? { ...archive.createAndCheckoutBranch(request.name, request.source), revision: archive.revision }
          : archive.createBranch(request.name, request.source);
        if (op === 'plan-branch-deletion') return archive.planBranchDeletion(request.timeline, true);
        if (op === 'plan-branch-truncation') return archive.planBranchTruncation(request.timeline, request.step, true);
        if (!request.plan?.writer) throw new PlaytestHeadChangedError('请重新确认分支变更');
        if (op === 'truncate-branch') archive.truncateBranch(request.plan);
        else archive.deleteBranch(request.plan);
        return summary(current);
      }
      case 'project': return archive.project();
      case 'capture-baseline': return captureWrites.baseline(request.lease, request.resumeThrough);
      case 'claim-capture': return captureWrites.claim(request.lease, request.baseline, request.resumeThrough);
      case 'release-capture': return captureWrites.release(request.generation, request.epoch);
      case 'append': {
        const first = request.frames[0]?.step;
        const prepared = await captureWrites.prepare(request.lease, {
          key: 'append:' + first, path: request.path, first, through: request.frames.at(-1)?.step,
          input: [request.frames, request.window],
        }, request.receiptOnly);
        const receipt = prepared.saved ?? archive.append(request.path, request.frames,
          liveExport?.pinsFrames ? 0 : request.window, prepared.fence);
        if (!archive.hasRollingRetention) return receipt;
        const path = archive.paths().find(path => path.id === request.path)!;
        path.visibleStart ??= archive.visibleStartFor(request.path);
        return { ...receipt, rolling: { schemaVersion: archive.schemaVersion, path } };
      }
      case 'finish': {
        if ((request.window || archive.strictRolling) && liveExport?.pinsFrames) await liveExport.done;
        check(id);
        const prepared = await captureWrites.prepare(request.lease, {
          key: 'finish', path: request.path, first: request.through, through: request.through, finish: true,
          input: [request.state, request.window],
        }, request.receiptOnly);
        return prepared.saved ?? archive.finish(request.path, request.state, request.window, prepared.fence);
      }
      case 'fork-and-append-first':
      case 'continue-and-append-first': {
        const fork = op === 'fork-and-append-first';
        const path = fork ? request.path : request.fallback;
        const parent = fork ? request.parent : request.head.head.id;
        const cut = fork ? request.cut : request.head.source.step;
        if (fork && !request.expected) throw new PlaytestHeadChangedError('请重新定位分支来源');
        if (request.lease?.requestedPath !== path || request.lease?.parent !== parent || request.lease.cut !== cut
          || request.lease.runId !== request.origin?.run.runId || request.lease.captureId !== request.origin?.captureId)
          throw new PlaytestCaptureChangedError('The playtest first frame belongs to a different capture');
        const prepared = await captureWrites.prepare(request.lease, {
          key: 'first', path: parent, first: cut + 1, through: cut + 1, initial: true,
          input: [op, request.frame, request.origin, request.frameId, request.window, fork ? request.expected : request.head],
        }, request.receiptOnly);
        const receipt = prepared.saved ?? (fork
          ? { path, ...archive.forkAndAppendFirst(path, parent, cut, request.frame, request.origin, request.frameId,
            request.window, request.expected, prepared.fence) }
          : archive.continueAndAppendFirst(request.head, path, request.frame, request.origin, request.window, prepared.fence));
        return { ...receipt, retainedFrom: archive.replayStartFor(receipt.path), visibleStart: archive.visibleStartFor(receipt.path) };
      }
      case 'timeline-digest':
        if (request.expectedArchiveId !== undefined && request.expectedArchiveId !== current.name)
          throw Error('归档已切换，请重新选择时间线');
        return archive.timelineDigest(request.path, request.through, () => check(id), request.from);
      case 'frames': return archive.frames(request.path, request.first, request.last, request.anchor);
      case 'replay-frames': return db.transaction(() => request.compareCommits === true
        ? archive.checkedReplayFrames(request.path, request.first, request.last, request.anchor, request.expectedRevision)
        : archive.replayFrames(request.path, request.first, request.last, request.anchor, request.expectedRevision));
      case 'clip-checkpoint': return archive.clipCheckpoint(request.timeline);
      case 'recovery-checkpoint': return db.transaction(() =>
        archive.recoveryFor(request.timeline, request.step, request.frameId, request.expectedRevision, request.includeTarget === true));
      case 'continuation-expectation': return archive.continuationExpectation(request.timeline, request.step, request.frameId);
      case 'prepare-fork':
        if (request.expectedArchiveId !== current.name) throw new PlaytestHeadChangedError('归档已切换');
        return archive.prepareFork(request.timeline, request.step, request.frameId);
      case 'frame-target':
      case 'capture-frame': {
        // Resolve the path, delta chain and frame ID in a single OPFS read transaction.
        const target = db.transaction(() => archive.frameTarget(request.timeline, request.step, request.frameId));
        if (op === 'frame-target') return target;
        const { timeline, step, frameId, frame } = target;
        const { store, assertions } = frame;
        return { timeline, step, frameId, store, assertions, input: 'input' in frame ? frame.input : [] } satisfies PlaytestCaptureFrame;
      }
      case 'store-commit-page': return db.transaction(() => archive.storeCommitPage(request.timeline, request.options));
      case 'checkpoint-store-history': {
        const result = await archive.readCheckpointHistory(request.timeline, request.step, request.frameId, async () => {
          await yieldHistoryPage();
          check(id);
        });
        return request.receipt ? result : result.history;
      }
      case 'frame-evidence': return archive.frameEvidence(request.timeline, request.step, request.frameId);
      case 'frame-diff': return db.transaction(() => archive.diffFrames(request.from, request.to, request.field, request.options));
      case 'store-plan': return db.transaction(() => archive.storePlan(request.tasks, undefined, request.options));
      case 'observations': return archive.observations(request.path, 0, request.step);
      case 'observations-at': return archive.observationsAt(request.timeline, request.step, request.beforeId, request.frameId);
      case 'feedback-at': return archive.feedbackAt(request.path, request.step, request.beforeId, request.frameId);
      case 'add-feedback': return captureWrites.annotate(() => archive.addFeedback(request.timeline, request.step, request.text, request.frameId, request.feedbackId));
      case 'excerpt': return archive.excerpt(request.selection, async () => { await yieldTask(); check(id); });
      case 'asset': {
        const asset = await archive.asset(request.path);
        check(id);
        return asset;
      }
      case 'observe': return captureWrites.annotate(() => archive.addObservation(request.path, request.step, request.kind, request.data, request.frameId));
      case 'require-execution': {
        if (!current.executionVerified) {
          await archive.validateExecution({ check: () => check(id), yieldPage: yieldTask });
          current.executionVerified = true;
        }
        return;
      }
      case 'prepare-live-assets': {
        const assets: PlaytestAssetBlob[] = [];
        await archive.validateExecution({ check: () => check(id), yieldPage: yieldTask, onAsset: async ({ path, sha256, bytes }) => {
          assets.push({ path, sha256, blob: new Blob([bytes as Uint8Array<ArrayBuffer>]) });
        } });
        return assets;
      }
      case 'export': return copyFile(sqlite, db, id);
      case 'migrate-snapshot':
      case 'export-snapshot':
      case 'export-live-snapshot': {
        if (archive.header.clip) throw new PlaytestArchiveError('invalid_archive', '需要完整试玩归档');
        const options = { check: () => check(id), yieldPage: yieldTask };
        const live: { timeline: string; firstCaptureStep: number } | undefined = op === 'export-live-snapshot' ? request.selection : undefined;
        if (live) {
          const { timeline, firstCaptureStep } = live;
          const path = archive.paths().find(path => path.id === timeline);
          if (!Number.isSafeInteger(firstCaptureStep) || firstCaptureStep < 1 || path?.state !== 'recording' || path.through < firstCaptureStep)
            throw new PlaytestArchiveError('not_ready', '当前录制尚未提交可导出的帧');
        } else await archive.validatePortable(options);
        const selection: PlaytestFramePosition | null = request.playhead;
        const details = (copy: PlaytestArchive, playhead: PlaytestFramePosition | null) => {
          const updatedAt = copy.updatedAt;
          return { schemaVersion: copy.schemaVersion, recordingRunId: copy.header.recordingRun.runId,
            paths: visiblePaths(copy), ...(updatedAt !== undefined && { updatedAt }), playhead };
        };
        const filename = 'playtest' + PLAYTEST_EXTENSION;
        if (op !== 'migrate-snapshot' && !live && !selection
          && !db.selectValue("SELECT count(*) FROM sqlite_schema WHERE name='export_playhead'"))
          return { ...details(archive, null), file: await copyFile(sqlite, db, id, filename) };
        await pool.reserveMinimumCapacity(pool.getFileCount() + 4);
        const name = makeName();
        if (liveExport?.id === id) liveExport.snapshotName = name;
        await staging.getFileHandle(name.slice(1), { create: true });
        let snapshot: OpfsSAHPoolDatabase | undefined;
        try {
          snapshot = openDatabase(pool, name);
          // This private copy can be discarded on interruption. Only the recording uses durable commits.
          if (live) snapshot.exec('PRAGMA synchronous=OFF');
          await backupDatabase(sqlite, db, snapshot, id);
          const copy = live ? archive.openBackup(database(snapshot)) : PlaytestArchive.open(database(snapshot));
          if (op === 'migrate-snapshot') {
            const migration = await copy.migrateStagedCopy(options.check);
            snapshot.close();
            snapshot = openDatabase(pool, name);
            const reopened = PlaytestArchive.open(database(snapshot));
            await reopened.validatePortable(options);
            if ((await reopened.migrationEvidence(options.check)).digest !== migration.digest)
              throw Error('Migration could not be verified after reopen');
            return { ...details(reopened, null), migration, file: await copyFile(sqlite, snapshot, id, filename) };
          }
          copy.clearExportedPlayhead();
          if (!live && !selection) return { ...details(copy, null), file: await copyFile(sqlite, snapshot, id, filename) };
          // SQLite incorporates writes on the source connection while the backup is in progress.
          // Choose the playhead from the backed-up database so it describes exactly those commits.
          const target = live ? copy.frameTarget(live.timeline, copy.paths().find(path => path.id === live.timeline)!.through)
            : copy.frameTarget(selection!.timeline, selection!.step, selection!.frameId);
          const playhead = { timeline: target.timeline, step: target.step, frameId: target.frameId };
          if (live) {
            if (copy.paths().find(path => path.id === live.timeline)?.state === 'recording') copy.finish(live.timeline, 'complete');
            await copy.validatePortable({ ...options, assetsAlreadyVerified: executionVerified });
          }
          copy.setExportedPlayhead(playhead);
          const file = live ? await materializeSnapshot(sqlite, snapshot, id, filename) : await copyFile(sqlite, snapshot, id, filename);
          return { ...details(copy, playhead), file };
        } finally {
          try { snapshot?.close(); } finally { await discard(name); }
        }
      }
      case 'preview-feedback-delivery': return archive.previewFeedbackDelivery(request.selection);
      case 'export-feedback-clip':
      case 'export-feedback-share': {
        const selection: PlaytestFeedbackClipSelection | PlaytestFeedbackShareSelection = request.selection;
        const { timeline, feedbackId, replayPrefix } = selection;
        const { step, frameId, text } = archive.feedbackById(timeline, feedbackId, selection);
        if (!frameId || step === 0) throw Error('回放片段需要带稳定帧 ID 的已录制反馈');
        let first: number, last: number;
        if (op === 'export-feedback-clip') ({ first, last } = selection as PlaytestFeedbackClipSelection);
        else {
          const { before, after, endAtFeedback } = selection as PlaytestFeedbackShareSelection;
          ({ first, last } = archive.feedbackRange(timeline, step, before, after, endAtFeedback));
          if (last - first + 1 > MAX_PLAYTEST_EXCERPT_POSITIONS) throw Error('回放最多包含 600 个位置，请缩短区间');
        }
        const feedbackTarget = { step, frameId, feedbackId };
        const exported = await exportClip(timeline, first, last, replayPrefix, feedbackTarget, undefined,
          op === 'export-feedback-share' && request.referenceAssets === true);
        if (op === 'export-feedback-clip') return exported.file;
        return { schema: 'godotai.playtest.feedback-share/1', ...exported, feedback: { ...feedbackTarget, text } } satisfies PlaytestFeedbackShare;
      }
      case 'export-capture-share':
      case 'export-live-capture-share': {
        let selection: PlaytestCaptureShareSelection;
        let lastObservationId: number | undefined;
        if (op === 'export-live-capture-share') {
          const { timeline, firstCaptureStep, recentSteps, recentSeconds = 30, replayPrefix }:
            PlaytestLiveCaptureShareSelection & { timeline: string; firstCaptureStep: number } = request.selection;
          const simulationSteps = recentSeconds * archive.header.contract.tickRate;
          const window = recentSteps ?? simulationSteps;
          if (!Number.isSafeInteger(window) || window < 1 || window > MAX_PLAYTEST_STEPS
            || request.selection.recentSeconds !== undefined && recentSteps !== undefined
            || !Number.isSafeInteger(firstCaptureStep) || firstCaptureStep < 1)
            throw Error('录制快照窗口无效');
          const path = archive.paths().find(path => path.id === timeline);
          if (path?.state !== 'recording' || path.through < firstCaptureStep)
            throw new PlaytestArchiveError('not_ready', '当前录制尚未提交可分享的帧');
          const first = recentSteps === undefined
            ? archive.recentCaptureStart(timeline, firstCaptureStep, path.through, simulationSteps)
            : Math.max(firstCaptureStep, archive.visibleStartFor(timeline), path.through - recentSteps + 1);
          selection = { timeline, from: { step: first }, to: { step: path.through }, replayPrefix };
          lastObservationId = archive.observationHead();
        } else selection = request.selection;
        const { timeline, from, to, replayPrefix } = selection;
        const first = archive.frameTarget(timeline, from.step, from.frameId);
        const last = archive.frameTarget(timeline, to.step, to.frameId);
        const exported = await exportClip(timeline, first.step, last.step, replayPrefix, null, lastObservationId);
        return { schema: 'godotai.playtest.capture-share/1', ...exported,
          range: { ...exported.range, firstFrameId: first.frameId, lastFrameId: last.frameId } } satisfies PlaytestCaptureShare;
      }
      default: throw Error('Unknown playtest archive operation');
    }
  }

  async function respond(data: Request) {
    const before = current;
    const previousUpdatedAt = before?.archive.committedUpdatedAt;
    try {
      const result = await dispatch(data);
      const updatedAt = current?.archive.committedUpdatedAt;
      const archiveTimestamp = current && updatedAt !== undefined && (current !== before || updatedAt !== previousUpdatedAt)
        ? { archiveId: current.name, updatedAt } : undefined;
      const receipt = { id: data.id, value: result, ...(archiveTimestamp && { archiveTimestamp }) };
      if (data.op === 'asset' && result && typeof result === 'object' && 'bytes' in result && result.bytes instanceof Uint8Array)
        scope.postMessage(receipt, [result.bytes.buffer as ArrayBuffer]);
      else scope.postMessage(receipt);
    } catch (error) {
      scope.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error),
        ...(error instanceof PlaytestWriteUnconfirmedError && { unconfirmed: true }),
        ...(error instanceof PlaytestArchiveError || error instanceof PlaytestContinuationError || error instanceof PlaytestHeadChangedError
          || error instanceof PlaytestCaptureChangedError || error instanceof PlaytestWriteConflictError ? { code: error.code } : {}) });
    } finally {
      if (pendingCaptureRead === data.id) pendingCaptureRead = undefined;
      pending.delete(data.id);
      cancelled.delete(data.id);
    }
  }

  scope.onmessage = ({ data }: MessageEvent<Request>) => {
    if (data?.op === 'cancel') { if (pending.has(data.target)) cancelled.add(data.target); return; }
    if (!Number.isSafeInteger(data?.id) || pending.has(data.id)) return;
    // Leave space for durable appends and capture controls when the history slider is busy.
    if (pending.size >= 32 || data.op === 'capture-frame' && (pendingCaptureRead !== undefined || pending.size >= 30)) {
      scope.postMessage({ id: data.id, code: 'busy', error: 'Playtest archive queue is full' }); return;
    }
    if (data.op === 'capture-frame') pendingCaptureRead = data.id;
    pending.add(data.id);
    queue = queue.then(() => {
      const pinsFrames = data.op === 'export-live-capture-share';
      if (liveExport || !pinsFrames && data.op !== 'export-live-snapshot') return respond(data);
      // Only clip extraction reads a fixed range from the source. Full exports use SQLite online backup.
      liveExport = { id: data.id, pinsFrames, done: respond(data).finally(() => { liveExport = undefined; }) };
    });
  };
}
