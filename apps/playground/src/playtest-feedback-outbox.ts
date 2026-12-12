import { isPlaytestFeedbackId, playtestDigest, type PlaytestFeedbackShare, type PlaytestHeader } from '@godot-js/engine/playtest/archive';

type Deployment = Pick<PlaytestHeader, 'releaseId' | 'descriptorHash' | 'candidateId' | 'buildKey' | 'artifactId'>;
export interface PendingFeedback {
  deployment: string;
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

function deployment({ releaseId, descriptorHash, candidateId, buildKey, artifactId }: Deployment) {
  return JSON.stringify([new URL('./', location.href).href, releaseId, descriptorHash, candidateId, buildKey, artifactId]);
}

async function transaction<T>(mode: IDBTransactionMode, operation: (items: IDBObjectStore) => IDBRequest<T>) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('godotai.playtest.feedback-outbox', 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      const items = request.result.createObjectStore(store, { keyPath: ['deployment', 'feedbackId'] });
      items.createIndex('deployment', 'deployment');
    };
    request.onblocked = () => { blocked = true; reject(Error('本地反馈队列暂不可用')); };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => blocked ? request.result.close() : resolve(request.result);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const request = operation(tx.objectStore(store));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}

const digest = async (file: File) => playtestDigest(new Uint8Array(await file.arrayBuffer()));

// A second export may serialize to different SQLite bytes even if the feedback text is unchanged.
export async function prepareFeedback(build: Deployment, archiveId: string, share: PlaytestFeedbackShare): Promise<PendingFeedback> {
  const { file, feedback: { feedbackId, step, frameId } } = share;
  if (share.range.last !== step || !isPlaytestFeedbackId(feedbackId)) throw Error('反馈片段未截止于目标帧');
  if (file.size > uploadLimit) throw Error('反馈超过在线上传上限 24 MiB，请下载便携片段');
  return { deployment: deployment(build), archiveId, recordingRunId: share.recordingRunId, feedbackId, step, frameId, file, sha256: await digest(file) };
}

export async function pendingFeedback(build: Deployment): Promise<PendingFeedback[]> {
  return transaction('readonly', items => items.index('deployment').getAll(deployment(build)));
}

export function saveFeedback(item: PendingFeedback) {
  return transaction('readwrite', items => items.add(item));
}

export function discardFeedback(item: PendingFeedback) {
  return transaction('readwrite', items => items.delete([item.deployment, item.feedbackId]));
}

export async function sendFeedback(build: Deployment, item: PendingFeedback) {
  const { feedbackId, file, step, frameId } = item;
  if (item.deployment !== deployment(build) || !isPlaytestFeedbackId(feedbackId)
    || !(file instanceof File) || file.size > uploadLimit || await digest(file) !== item.sha256)
    throw Error('待提交记录或发布版本已改变，请核对后重试');
  const response = await fetch(new URL('api/feedback/' + feedbackId, location.href), {
    method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(30_000),
  });
  if (response.status !== 201) throw Error('反馈服务器返回 ' + response.status);
  const receipt = await response.json();
  if (receipt.feedbackId !== feedbackId || receipt.frameId !== frameId || receipt.step !== step || receipt.bytes !== file.size)
    throw Error('反馈服务器回执与提交的片段不一致');
  return feedbackId;
}
