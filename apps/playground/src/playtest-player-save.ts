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
    write: (storage: PlaytestObject) => new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(storeName, 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.objectStore(storeName).put(storage, key);
    }),
  };
}

/** Persist the latest committed snapshot without making recording wait for storage. */
export function queuePlayerSave(initial: PlaytestObject | undefined, write: (storage: PlaytestObject, json: string) => void | Promise<void>) {
  let saved = JSON.stringify(initial);
  let pending: PlaytestObject | undefined;
  let busy = false;

  async function drain() {
    while (pending) {
      const storage = pending;
      pending = undefined;
      try {
        const json = JSON.stringify(storage);
        if (json === saved) continue;
        await write(storage, json);
        saved = json;
      } catch { /* A failed local save does not invalidate the recording. */ }
    }
    busy = false;
  }

  return (storage: PlaytestObject) => {
    pending = storage;
    if (busy) return;
    busy = true;
    setTimeout(() => { void drain(); }, 0);
  };
}
