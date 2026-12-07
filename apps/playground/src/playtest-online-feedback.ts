import { MAX_PLAYTEST_FILE_BYTES, PLAYTEST_EXTENSION, isPlaytestFeedbackId } from '@godot-js/engine/playtest/archive';

export type PlaytestInbox = { origin: string; authorToken: string };
export type PlaytestPublishedProject = PlaytestInbox & (
  { feedbackId: string; version?: never } | { version: string; feedbackId?: never }
);
export const validPlaytestVersion = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value);
const validDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

async function fetchInbox(input: PlaytestInbox, path: string, signal?: AbortSignal) {
  const origin = new URL(input.origin);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
  if (origin.origin !== input.origin || origin.protocol !== 'https:' && !(loopback && origin.protocol === 'http:')
    || typeof input.authorToken !== 'string' || !/^[!-~]{24,512}$/.test(input.authorToken))
    throw Error('需要反馈服务的 HTTPS 源和作者密钥');
  const response = await fetch(new URL(path, origin), {
    headers: { Authorization: 'Bearer ' + input.authorToken }, credentials: 'omit', redirect: 'error',
    cache: 'no-store', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
  });
  if (!response.ok) throw Error('反馈服务返回 ' + response.status);
  return response;
}

export async function listOnlinePlaytestFeedback(input: PlaytestInbox & { before?: number }, signal?: AbortSignal) {
  const { before } = input;
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw Error('反馈列表游标无效');
  const pathname = '/api/feedback' + (before === undefined ? '' : '?before=' + before);
  const result = await (await fetchInbox(input, pathname, signal)).json();
  if (!Array.isArray(result?.items) || result.items.length > 100 || !result.items.every((entry: unknown) => {
    const item = entry as { id?: unknown; message?: unknown; step?: unknown; version?: unknown } | null;
    return item && isPlaytestFeedbackId(item.id) && typeof item.message === 'string' && item.message.length <= 1000
      && typeof item.step === 'number' && Number.isSafeInteger(item.step) && item.step > 0
      && (item.version === undefined || validPlaytestVersion(item.version));
  }) || result.nextBefore !== null && (!Number.isSafeInteger(result.nextBefore) || result.nextBefore < 1))
    throw Error('反馈列表格式无效');
  return result as { items: { id: string; message: string; step: number; version?: string }[]; nextBefore: number | null };
}

export async function listOnlinePlaytestReleases(input: PlaytestInbox, signal?: AbortSignal) {
  const result = await (await fetchInbox(input, '/api/releases', signal)).json();
  if (!Array.isArray(result?.items) || result.items.length > 32 || !result.items.every((entry: unknown) => {
    const item = entry as { version?: unknown; artifactId?: unknown; buildKey?: unknown; playerPath?: unknown } | null;
    return item && validPlaytestVersion(item.version) && validDigest(item.artifactId) && validDigest(item.buildKey)
      && item.playerPath === '/versions/' + item.version + '/';
  })) throw Error('发布版本列表无效');
  return result as { items: { version: string; buildKey: string; artifactId: string; playerPath: string;
    adoption?: { buildKey: string; artifactId: string; sha256: string; feedbackId?: string } }[] };
}

async function readArchiveFile(response: Response, name: string) {
  const declared = Number(response.headers.get('Content-Length'));
  if (!response.body || declared > MAX_PLAYTEST_FILE_BYTES) throw Error('试玩归档超出大小限制');
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_PLAYTEST_FILE_BYTES) throw Error('试玩归档超出大小限制');
      chunks.push(new Uint8Array(value));
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (size < 512) throw Error('试玩归档大小无效');
  return new File(chunks, name, { type: 'application/octet-stream' });
}

export async function readOnlinePlaytestFeedback(input: PlaytestInbox & { feedbackId: string }, signal?: AbortSignal) {
  if (!isPlaytestFeedbackId(input.feedbackId)) throw Error('反馈编号无效');
  const name = input.feedbackId + PLAYTEST_EXTENSION;
  return readArchiveFile(await fetchInbox(input, '/api/feedback/' + name, signal), name);
}

export async function readOnlinePlaytestProject(input: PlaytestPublishedProject, signal?: AbortSignal) {
  const { feedbackId, version } = input;
  if (version !== undefined ? feedbackId !== undefined || !validPlaytestVersion(version) : !isPlaytestFeedbackId(feedbackId))
    throw Error('需要发布版本或反馈编号');
  const pathname = version === undefined ? '/api/feedback/' + feedbackId + '/source' + PLAYTEST_EXTENSION
    : '/api/releases/' + version + PLAYTEST_EXTENSION;
  const response = await fetchInbox(input, pathname, signal);
  const buildKey = response.headers.get('X-Playtest-Build');
  const artifactId = response.headers.get('X-Playtest-Artifact');
  const publishedVersion = response.headers.get('X-Playtest-Version');
  if (!validDigest(buildKey) || !validDigest(artifactId) || !validPlaytestVersion(publishedVersion)
    || version !== undefined && version !== publishedVersion) throw Error('发布构建身份无效');
  const file = await readArchiveFile(response, publishedVersion + PLAYTEST_EXTENSION);
  return { file, version: publishedVersion, buildKey, artifactId };
}
