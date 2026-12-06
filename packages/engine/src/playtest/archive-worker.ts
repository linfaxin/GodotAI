import type { default as sqlite3InitModule, OpfsSAHPoolDatabase, SAHPoolUtil } from '@sqlite.org/sqlite-wasm';
import { MAX_PLAYTEST_FILE_BYTES, PLAYTEST_EXTENSION, PlaytestArchive, PlaytestArchiveError, isPlaytestFrameId, type PlaytestDatabase } from './archive.js';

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

function database(db: OpfsSAHPoolDatabase): PlaytestDatabase {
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
  type OpenArchive = { name: string; db: OpfsSAHPoolDatabase; archive: PlaytestArchive; executionVerified?: boolean };
  let current: OpenArchive | undefined;
  let staged: OpenArchive | undefined;

  const post = (id: number, value: unknown) => scope.postMessage({ id, value });
  const progress = (id: number, completed: number, total: number) => scope.postMessage({ id, progress: { completed, total } });
  const check = (id: number) => { if (cancelled.has(id)) throw Error('Playtest archive operation cancelled'); };
  const summary = ({ name, archive }: OpenArchive) => ({
    id: name, schemaVersion: archive.schemaVersion,
    header: archive.header, paths: archive.paths(),
  });
  const makeName = () => '/' + crypto.randomUUID() + PLAYTEST_EXTENSION;
  function switchArchive(next: OpenArchive) {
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

  async function copyFile(sqlite: SQLite, db: OpfsSAHPoolDatabase, id: number) {
    const { capi, wasm } = sqlite;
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
          if (read(nativeFile.pointer, buffer, amount, BigInt(offset)) !== capi.SQLITE_OK
            || handle.write(wasm.heap8u().subarray(buffer, buffer + amount), { at: offset }) !== amount)
            throw Error('Unable to copy playtest file');
          if (offset % (4 * 1024 * 1024) === 0) {
            progress(id, offset + amount, size);
            await yieldTask();
          }
        }
        check(id);
        handle.flush();
        completed = true;
        progress(id, size, size);
      } finally { if (buffer !== undefined) wasm.dealloc(buffer); wasm.dealloc(pointer); }
    } finally {
      handle.close();
      if (!completed) await directory.removeEntry(name);
    }
    setTimeout(() => { void removeExport(name).catch(() => {}); }, exportLifetime);
    return file.getFile();
  }

  async function dispatch(request: Request) {
    const { sqlite, pool, staging } = await state;
    const discard = async (name: string) => {
      if (pool.getFileNames().includes(name)) pool.unlink(name);
      await removeEntry(staging, name.slice(1));
    };
    const { op, id } = request;
    check(id);
    if (op === 'list') return pool.getFileNames().filter(name => validName.test(name) && name !== staged?.name);
    if (staged && ['create', 'open', 'reopen', 'remove'].includes(op)) throw Error('Finish or discard the staged playtest build first');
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
        const archive = PlaytestArchive.create(database(db), request.header, request.schemaVersion);
        archive.setProject(request.source);
        staged = { name, archive, db };
        return summary(staged);
      } catch (error) { db?.close(); await discard(name); throw error; }
    }
    if (op === 'reopen' || op === 'open') {
      let name = request.name as string;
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
      const select = (target: OpenArchive) => {
        if (request.selection === undefined) return summary(target);
        const { timeline, frameId, feedbackId } = request.selection;
        if (!isPlaytestFrameId(frameId) || frameId.startsWith('initial:')) throw Error('帧链接需要已录制帧的 ID');
        const frame = target.archive.frameTarget(timeline, undefined, frameId);
        const feedback = feedbackId === undefined ? undefined : target.archive.feedbackById(timeline, feedbackId, { frameId });
        return { summary: summary(target), target: frame, ...(feedback && { feedback }) };
      };
      if (current?.name === name) return select(current);
      // Validate the staged database before publishing it as current.
      let db: OpfsSAHPoolDatabase | undefined;
      try {
        db = new pool.OpfsSAHPoolDb(name);
        db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-4096;');
        const archive = PlaytestArchive.open(database(db));
        if (archive.header.clip) throw Error('Use the playtest CLI to verify an executable archive clip');
        db.exec('PRAGMA query_only=OFF; PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;');
        db.exec('PRAGMA max_page_count=' + Math.floor(MAX_PLAYTEST_FILE_BYTES / Number(db.selectValue('PRAGMA page_size'))));
        if (op === 'open') await removeEntry(staging, name.slice(1));
        const opened = { name, db, archive };
        const result = select(opened);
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
      await staged.archive.validatePortable({ check: () => check(id), assetsAlreadyVerified: true });
      if (request.candidateResult !== undefined) {
        staged.archive.addObservation('original', 0, 'saved-candidate', request.candidateResult);
        staged.archive.finish('original', 'complete');
      }
      staged.executionVerified = true;
      await removeEntry(staging, staged.name.slice(1));
      switchArchive(staged);
      staged = undefined;
    }
    if (!current) throw Error('Open a playtest archive first');
    if ((['feedback-at', 'add-feedback', 'excerpt', 'frame-target', 'frame-evidence', 'frame-diff', 'store-plan', 'observations-at', 'require-execution'].includes(op)
      || (op === 'observe' || op === 'frames') && request.expectedArchiveId !== undefined)
      && request.expectedArchiveId !== current.name) throw Error('归档已切换，请重新选择时间线');
    if (['fork-and-append-first', 'continue-and-append-first', 'append', 'finish'].includes(op) && request.expectedArchiveId !== current.name)
      throw Error('Playtest archive changed during recording');
    const { archive, db } = current;
    switch (op) {
      case 'complete-build':
      case 'summary': return summary(current);
      case 'project': return archive.project();
      case 'append': return archive.append(request.path, request.frames);
      case 'finish': return archive.finish(request.path, request.state);
      case 'fork-and-append-first': return archive.forkAndAppendFirst(request.path, request.parent, request.cut, request.frame, request.origin, request.frameId);
      case 'continue-and-append-first': return archive.continueAndAppendFirst(request.head, request.fallback, request.step, request.frame, request.origin, request.frameId);
      case 'timeline-digest': return archive.timelineDigest(request.path, request.through, () => check(id));
      case 'frames': return archive.frames(request.path, request.first, request.last, request.anchor);
      case 'frame-target': return archive.frameTarget(request.timeline, request.step, request.frameId);
      case 'frame-evidence': return archive.frameEvidence(request.timeline, request.step, request.frameId);
      case 'frame-diff': return archive.diffFrames(request.from, request.to, request.field);
      case 'store-plan': return archive.storePlan(request.tasks);
      case 'observations': return archive.observations(request.path, 0, request.step);
      case 'observations-at': return archive.observationsAt(request.timeline, request.step, request.beforeId, request.frameId);
      case 'feedback-at': return archive.feedbackAt(request.path, request.step, request.beforeId, request.frameId);
      case 'add-feedback': return archive.addFeedback(request.timeline, request.step, request.text, request.frameId);
      case 'excerpt': return archive.excerpt(request.selection, async () => { await yieldTask(); check(id); });
      case 'asset': {
        const asset = await archive.asset(request.path);
        check(id);
        return asset;
      }
      case 'observe': return archive.addObservation(request.path, request.step, request.kind, request.data, request.frameId);
      case 'require-execution': {
        if (!current.executionVerified) {
          await archive.validateExecution({ check: () => check(id), yieldPage: yieldTask });
          current.executionVerified = true;
        }
        return;
      }
      case 'export': return copyFile(sqlite, db, id);
      default: throw Error('Unknown playtest archive operation');
    }
  }

  scope.onmessage = ({ data }: MessageEvent<Request>) => {
    if (data?.op === 'cancel') { if (pending.has(data.target)) cancelled.add(data.target); return; }
    if (!Number.isSafeInteger(data?.id) || pending.has(data.id)) return;
    if (pending.size >= 32) { scope.postMessage({ id: data.id, error: 'Playtest archive queue is full' }); return; }
    pending.add(data.id);
    queue = queue.then(async () => {
      try {
        const result = await dispatch(data);
        if (data.op === 'asset' && result && typeof result === 'object' && 'bytes' in result && result.bytes instanceof Uint8Array)
          scope.postMessage({ id: data.id, value: result }, [result.bytes.buffer as ArrayBuffer]);
        else post(data.id, result);
      } catch (error) {
        scope.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error),
          ...(error instanceof PlaytestArchiveError ? { code: error.code } : {}) });
      } finally { pending.delete(data.id); cancelled.delete(data.id); }
    });
  };
}
