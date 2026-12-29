import { prepareWorkerRelease } from '@godot-js/engine/browser/release-adapter';
import { fetchVerifiedAsset } from '@godot-js/engine/browser/verified-loader';
import { WorkerPreviewRunner } from '@godot-js/engine/browser/dedicated/worker-runner';
import { MAX_PROJECT_DOCUMENT_BYTES } from '@godot-js/engine/browser/protocol';
import { playtestRuntimeAssets, PLAYTEST_ASSET_BYTES, MAX_PLAYTEST_FILE_BYTES, type PlaytestHeader } from '@godot-js/engine/playtest/archive';
import type { BrowserPlaytestStore } from '@godot-js/engine/playtest/browser-store';
import { PlaytestSession } from '@godot-js/engine/playtest/session';
import { prepareBrowserArtifact } from '@godot-js/project-tools/browser';
import { readPlaytestBaseline } from './playtest-preview-context';

interface Launch extends Pick<PlaytestHeader, 'buildKey' | 'artifactId' | 'sourceRevision' | 'compiled'
  | 'packs' | 'releaseId' | 'descriptorHash' | 'candidateId'> {
  previewBase: string;
  version: number;
}

async function bytes(url: URL, limit = PLAYTEST_ASSET_BYTES) {
  const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw Error('无法读取 ' + url.pathname + ' (' + response.status + ')');
  if (Number(response.headers.get('content-length')) > limit) throw Error('运行资产过大');
  const data = new Uint8Array(await response.arrayBuffer());
  if (data.length > limit) throw Error('运行资产过大');
  return data;
}

/** The creator host and game preview are separate origins. Only the creator receives the project document. */
export async function startPreview(container: HTMLElement, playerBase: string, store?: BrowserPlaytestStore) {
  const player = new URL(playerBase, location.href);
  if (player.origin !== location.origin || !player.pathname.endsWith('/')) throw Error('工程来源无效');
  const decode = new TextDecoder('utf-8', { fatal: true });
  const launch: Launch = JSON.parse(decode.decode(await bytes(new URL('launch.json', player))));
  const { buildKey, artifactId, sourceRevision, compiled, packs, releaseId, descriptorHash, candidateId } = launch;
  if (launch.version !== 1 || !Array.isArray(packs) || packs.length !== 1 ||
      !/^[a-f0-9]{64}$/.test(packs[0]) || compiled.packSha256 !== packs[0])
    throw Error('Studio 需要单 PCK 的固定版本');
  const root = new URL(launch.previewBase);
  if (root.origin === location.origin || root.hostname !== location.hostname || root.protocol !== location.protocol ||
      !root.pathname.endsWith('/') || root.username || root.password || root.hash || root.search)
    throw Error('预览需要独立的本机来源');
  const packPath = 'packs/' + packs[0] + '.pck';
  const [descriptorBytes, siteManifestBytes, pack] = await Promise.all([
    bytes(new URL('engine-release.json', root)), bytes(new URL('manifest.json', root)), bytes(new URL(packPath, player)),
  ]);
  const { release, facts } = await prepareWorkerRelease({ descriptorBytes, siteManifestBytes, previewBaseUrl: root.href,
    presentationBackend: 'direct', allowedOrigins: [root.origin], cachePolicy: 'revalidate' });
  if (facts.releaseId !== releaseId || facts.descriptorSha256 !== descriptorHash || facts.candidateId !== candidateId)
    throw Error('预览与固定版本的运行时不符');
  const artifact = await prepareBrowserArtifact({ output: { variant: 'single-pack', manifest: compiled, pack },
    target: facts, revision: sourceRevision, generation: crypto.randomUUID() });
  if (artifact.buildKey !== buildKey || artifact.artifactId !== artifactId) throw Error('游戏包与固定版本不符');
  const manifest = artifact.manifest as Record<string, unknown>;
  const releaseContext = { ...manifest.releaseContext as object, releaseRoot: root.href };
  const previewRelease = { ...release, releaseContext };
  const runner = new WorkerPreviewRunner({ container, previewUrl: new URL('preview.html', root).href,
    release: previewRelease });
  try {
    const run = await runner.run({ ...artifact, manifest: { ...manifest, releaseContext } },
      store ? { playtestPurpose: 'capture' } : {});
    const { runId, workerId, runConfigurationHash } = run;
    const session = new PlaytestSession(runner, runId);
    const identity = { buildKey, artifactId, releaseId, runId };
    const close = () => { session.close(); return runner.dispose(); };
    if (!store) return { identity, session, close };
    const baseline = await readPlaytestBaseline(session, undefined, true, undefined, { mode: 'write' });
    const { contract, initial, storeHistoryDurationMs } = baseline;
    const header: PlaytestHeader = { buildKey, artifactId, sourceRevision, compiled, packs, releaseId,
      descriptorHash, candidateId, contract, initial, recordingRun: { runId, workerId, runConfigurationHash },
      ...(storeHistoryDurationMs !== undefined && { storeHistoryDurationMs }) };
    const source = await bytes(new URL('project.json', player), MAX_PROJECT_DOCUMENT_BYTES);
    const project = decode.decode(source);
    const { files, launch: entry } = JSON.parse(project);
    if (!files || typeof files !== 'object' || Array.isArray(files) || !Object.keys(files).length ||
        (entry?.kind === 'script' && (!entry.module?.startsWith('res://') || typeof files[entry.module] !== 'string')))
      throw Error('当前版本缺少完整工程文档');
    const assets = playtestRuntimeAssets(JSON.parse(decode.decode(descriptorBytes)), JSON.parse(decode.decode(siteManifestBytes)));
    const minimum = source.length + pack.length + descriptorBytes.length + siteManifestBytes.length
      + assets.reduce((total, item) => total + item.bytes, 0);
    if (minimum >= MAX_PLAYTEST_FILE_BYTES || assets.some(item => item.bytes > PLAYTEST_ASSET_BYTES))
      throw Error('工程或资产超过单局录制容量，请仅试玩');
    // Lower bound only. Account for the archive and snapshot before reserving
    // the pool. Frame data and SQLite overhead can still grow while playing.
    const capacity = await navigator.storage.estimate?.().catch(() => undefined);
    if (capacity?.usage !== undefined && capacity.quota !== undefined && capacity.quota - capacity.usage < minimum * 2)
      throw Error('本机空间不足以保存录制及其副本，请释放空间或仅试玩');
    await store.create(header, project);
    await store.putAsset({ path: 'engine-release.json', sha256: descriptorHash, bytes: descriptorBytes });
    await store.putAsset({ path: 'manifest.json', sha256: candidateId, bytes: siteManifestBytes });
    for (const item of assets) {
      const data = await fetchVerifiedAsset({ ...item, url: new URL(item.path, root).href },
        { signal: AbortSignal.timeout(60_000), maxBytes: PLAYTEST_ASSET_BYTES });
      await store.putAsset({ path: item.path, sha256: item.sha256, bytes: data });
    }
    await store.putAsset({ path: packPath, sha256: packs[0], bytes: pack });
    const { id } = await store.completeBuild();
    return { identity, session, close, baseline, archiveId: id };
  } catch (error) {
    await store?.discardBuild().catch(() => {});
    await runner.dispose();
    throw error;
  }
}
