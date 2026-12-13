import { playtestDigest, type PlaytestFeedbackShare, type PlaytestHeader } from '@godot-js/engine/playtest/archive';

type Deployment = Pick<PlaytestHeader, 'releaseId' | 'descriptorHash' | 'candidateId' | 'buildKey' | 'artifactId'>;
export interface PendingFeedback {
  deployment: string;
  entryId: string;
  archiveId: string;
  recordingRunId: string;
  feedbackId: string;
  frameId: string;
  step: number;
  file: File;
  sha256: string;
}

const store = 'uploads';
const uploadLimit = 24 * 1024 * 1024;
const onlineId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function deployment({ releaseId, descriptorHash, candidateId, buildKey, artifactId }: Deployment) {
  return JSON.stringify([new URL('./', location.href).href, releaseId, descriptorHash, candidateId, buildKey, artifactId]);
}

// Wait for commit, not the success of an individual request.
async function transaction<T>(mode: IDBTransactionMode, operation: (items: IDBObjectStore) => () => T) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('godotai.playtest.feedback-outbox', 2);
    let blocked = false;
    request.onupgradeneeded = event => {
      if (!event.oldVersion) {
        request.result.createObjectStore(store, { keyPath: ['deployment', 'feedbackId'] }).createIndex('deployment', 'deployment');
        return;
      }
      // Upgrade in one transaction. An old tab cannot clear a new upload using only its logical ID.
      const scan = request.transaction!.objectStore(store).openCursor();
      scan.onsuccess = () => {
        const cursor = scan.result;
        if (!cursor) return;
        cursor.update({ ...cursor.value, entryId: crypto.randomUUID() });
        cursor.continue();
      };
    };
    request.onblocked = () => { blocked = true; reject(Error('本地反馈队列暂不可用，请关闭旧版本页面后刷新')); };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => blocked ? request.result.close() : resolve(request.result);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const result = operation(tx.objectStore(store));
      tx.oncomplete = () => resolve(result());
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

const digest = async (file: File) => playtestDigest(new Uint8Array(await file.arrayBuffer()));

function checkId(id: string) {
  if (!onlineId.test(id)) throw Error('这条反馈的编号不支持在线提交，请下载片段保留原编号');
}

// A second export may serialize to different SQLite bytes even if the feedback text is unchanged.
export async function prepareFeedback(build: Deployment, archiveId: string, share: PlaytestFeedbackShare): Promise<PendingFeedback> {
  const { file, feedback: { feedbackId, step, frameId } } = share;
  if (share.range.last !== step) throw Error('反馈片段未截止于目标帧');
  if (file.size > uploadLimit) throw Error('反馈超过在线上传上限 24 MiB，请下载便携片段');
  checkId(feedbackId);
  return { deployment: deployment(build), entryId: crypto.randomUUID(), archiveId, recordingRunId: share.recordingRunId,
    feedbackId, step, frameId, file, sha256: await digest(file) };
}

export async function pendingFeedback(build: Deployment): Promise<PendingFeedback[]> {
  return readLocalFeedback(deployment(build));
}

// Only read keys for other deployments. Never display another project's message or automatically forward it.
export async function otherFeedbackVersions(build: Deployment) {
  const current = deployment(build);
  const groups = new Map<string, { deployment: string; url: string; count: number }>();
  await transaction('readonly', items => {
    const scan = items.index('deployment').openKeyCursor();
    scan.onsuccess = () => {
      const cursor = scan.result;
      if (!cursor) return;
      const key = String(cursor.key);
      if (key !== current) {
        try {
          const url = new URL(JSON.parse(key)[0]);
          if (url.origin === location.origin && !url.username && !url.password && /^https?:$/.test(url.protocol)) {
            const row = groups.get(key) ?? { deployment: key, url: url.href, count: 0 };
            row.count++;
            groups.set(key, row);
          }
        } catch { /* Ignore a malformed path, never navigate to it. */ }
      }
      cursor.continue();
    };
    return () => undefined;
  });
  return [...groups.values()];
}

export async function readLocalFeedback(key: string): Promise<PendingFeedback[]> {
  return transaction('readonly', items => {
    const request = items.index('deployment').getAll(key);
    return () => request.result;
  });
}

export async function saveFeedback(item: PendingFeedback) {
  checkId(item.feedbackId);
  const saved = { ...item, entryId: crypto.randomUUID() };
  await transaction('readwrite', items => {
    items.add(saved);
    return () => undefined;
  });
  return saved;
}

export function discardFeedback(item: PendingFeedback) {
  return transaction('readwrite', items => {
    const key = [item.deployment, item.feedbackId];
    let status: 'removed' | 'changed' | 'missing' = 'missing';
    const read = items.get(key);
    read.onsuccess = () => {
      const existing = read.result as PendingFeedback | undefined;
      if (!existing) return;
      if (!item.entryId || existing.entryId !== item.entryId || existing.sha256 !== item.sha256) {
        status = 'changed';
        return;
      }
      items.delete(key);
      status = 'removed';
    };
    return () => status;
  });
}

export async function sendFeedback(build: Deployment, item: PendingFeedback) {
  const { feedbackId, file, step, frameId } = item;
  checkId(feedbackId);
  if (item.deployment !== deployment(build)
    || !(file instanceof File) || file.size > uploadLimit || await digest(file) !== item.sha256)
    throw Error('待提交记录或发布版本已改变，请核对后重试');
  const response = await fetch(new URL('api/feedback/' + feedbackId, location.href), {
    method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) throw Error('原发布版本或反馈服务暂不可用 (404)，请保留本机副本');
  if (response.status === 409) throw Error('服务器已收到同编号的其他内容 (409)，请保留本机副本');
  if (response.status === 422) throw Error('反馈与当前构建不匹配或录制前缀不完整 (422)');
  if (response.status !== 201) throw Error('反馈服务器返回 ' + response.status);
  const receipt = await response.json();
  if (receipt.feedbackId !== feedbackId || receipt.frameId !== frameId || receipt.step !== step || receipt.bytes !== file.size
    || receipt.sha256 !== item.sha256 || !receipt.deployment
    || deployment(receipt.deployment) !== item.deployment)
    throw Error('反馈服务器回执缺少校验信息或与提交的片段不一致，请保留本机副本');
  return feedbackId;
}
