import { PlaytestArchive, playtestDigest } from '../../dist/playtest/archive.js';

export const hash = '1'.repeat(64);
export const contract = { version: 1, stateVersion: 'fixture-v1', tickRate: 60, actions: ['right'],
  assertions: { reached: 'target' }, checkpointVersion: 1 };
export const playing = step => ({ store: { count: step, tag: '静'.repeat(100), list: [null, { key: 'value' }] },
  native: {}, assertions: { reached: step >= 5 } });
export const header = { buildKey: hash, artifactId: hash, releaseId: hash, descriptorHash: hash, candidateId: hash,
  recordingRun: { runId: 'fixture-run', workerId: 'fixture-worker', runConfigurationHash: hash },
  sourceRevision: 0, compiled: {}, packs: [hash], contract, initial: playing(0) };
export const frame = (step, store = playing(step).store) => ({ ...playing(step), store, step, input: [], held: [], effects: [],
  clock: { physicsFrame: step, iteration: step, rendersBeforeStep: step }, checkpoint: { timers: [], pending: [], heldOrder: [] },
  extension: { step, owner: 'fixture' } });

export async function createPortableFixture(db, version, options = {}, content = 'fixture') {
  const encode = new TextEncoder();
  const asset = encode.encode(content);
  const assetHash = await playtestDigest(asset);
  const payload = { sha256: assetHash, bytes: asset.length };
  const release = encode.encode(JSON.stringify({ id: hash, engine: {
    javascript: { path: 'engine.js', ...payload }, wasm: { path: 'engine.wasm', ...payload },
  } }));
  const assetPaths = ['preview.html', 'demo-release.json', 'engine.js', 'engine.wasm'];
  const manifest = encode.encode(JSON.stringify({ engineReleaseId: hash,
    payloads: Object.fromEntries(assetPaths.map(path => [path, payload])) }));
  const descriptorHash = await playtestDigest(release), candidateId = await playtestDigest(manifest);
  const portable = { ...header, descriptorHash, candidateId, packs: [assetHash],
    compiled: { buildKey: hash, artifactId: hash, engineReleaseId: hash, packSha256: assetHash } };
  const archive = PlaytestArchive.create(db, { ...portable, ...options }, version);
  archive.setProject('{}');
  await archive.addAsset({ path: 'engine-release.json', sha256: descriptorHash, bytes: release });
  await archive.addAsset({ path: 'manifest.json', sha256: candidateId, bytes: manifest });
  for (const path of [...assetPaths, `packs/${assetHash}.pck`]) await archive.addAsset({ path, sha256: assetHash, bytes: asset });
  return archive;
}
