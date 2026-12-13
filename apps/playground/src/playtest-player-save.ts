import type { PlaytestObject } from '@godot-js/engine/playtest/game';

const storeName = 'latest';

export async function openPlayerSave(key: string) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('godotai.playtest.player-saves', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onblocked = () => reject(Error('Player save database is blocked'));
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  db.onversionchange = () => db.close();
  return {
    close: () => db.close(),
    read: () => new Promise<unknown>((resolve, reject) => {
      const request = db.transaction(storeName).objectStore(storeName).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }),
    // Check the last observed value in the same transaction. An identical save is idempotent.
    compareAndSet: (expected: unknown, next: PlaytestObject) => new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      const objectStore = transaction.objectStore(storeName);
      const read = objectStore.get(key);
      read.onsuccess = () => {
        const saved = JSON.stringify(read.result);
        if (saved === JSON.stringify(next)) return;
        if (saved !== JSON.stringify(expected)) { transaction.abort(); return; }
        objectStore.put(next, key);
      };
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? Error('玩家存档已被其他会话修改'));
    }),
  };
}

/** A slow local save may trail the recording. Keep only the latest committed snapshot. */
export function createPlayerAutosave(write: (storage: PlaytestObject) => Promise<void>, onFailure: () => void) {
  let pending: PlaytestObject | undefined;
  let saving: Promise<void> | undefined;
  let disabled = false;

  async function drain() {
    try {
      while (pending) {
        const next = pending;
        pending = undefined;
        await write(next);
      }
    } catch {
      disabled = true;
      pending = undefined;
      onFailure();
    } finally {
      saving = undefined;
    }
  }

  return {
    save(storage: PlaytestObject) {
      if (disabled) return;
      pending = storage;
      saving ??= drain();
    },
    settled: () => saving,
  };
}
