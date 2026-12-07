import type { PlaytestHeader } from '@godot-js/engine/playtest/archive';
import type { PlaytestReleaseInputs } from './playtest-preview-context';

/** Only deployment configuration selects executable origins. The archive supplies digest path components. */
export async function resolveArchivedPlaytestPreview(config: unknown,
  { descriptorHash, candidateId }: Pick<PlaytestHeader, 'descriptorHash' | 'candidateId'>,
  inputs: PlaytestReleaseInputs, signal?: AbortSignal, editorOrigin = location.origin) {
  if (typeof config !== 'string' || ![descriptorHash, candidateId].every(value => /^[a-f0-9]{64}$/.test(value)))
    throw Error('归档需要匹配的预览运行时');
  const base = new URL(config);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if (base.origin === editorOrigin || base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)
    || base.username || base.password || base.search || base.hash)
    throw Error('历史预览需要受信任的独立 HTTPS 源');
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const root = new URL(descriptorHash + '/' + candidateId + '/', base);
  const files = [
    ['engine-release.json', inputs.descriptorBytes],
    ['manifest.json', inputs.siteManifestBytes],
  ] as const;
  await Promise.all(files.map(async ([name, expected]) => {
    const response = await fetch(new URL(name, root), { cache: 'no-cache', credentials: 'omit', redirect: 'error', signal });
    if (!response.ok || !response.body) throw Error('找不到归档对应的预览发行版');
    const reader = response.body.getReader();
    let offset = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.length > expected.length - offset || value.some((byte, index) => byte !== expected[offset + index]))
          throw Error('历史预览发行身份与归档不符');
        offset += value.length;
      }
      if (offset !== expected.length) throw Error('历史预览发行身份与归档不符');
    } finally { await reader.cancel().catch(() => {}); }
  }));
  return root;
}
