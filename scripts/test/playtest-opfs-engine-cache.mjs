// Exercise a cold browser restart, a live snapshot, two downloads and cache loss without a release server.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createPortableFixture, frame } from '../../packages/engine/test/fixtures/portable-record.mjs';
import { PlaytestArchive, playtestDigest } from '../../packages/engine/dist/playtest/archive.js';
import { adaptPlaytestDatabase } from '../playtest-sqlite.mjs';
import { withOpfsStore } from './playtest-opfs-harness.mjs';

await withOpfsStore(async ({ directory, launch, version, files }) => {
  const db = new DatabaseSync(':memory:');
  const archive = await createPortableFixture(adaptPlaytestDatabase(db), 7, {}, 'game'.repeat(10000));
  const assets = [];
  for (const { path } of archive.assetEntries()) {
    const { sha256, bytes } = await archive.asset(path);
    assets.push({ path, sha256, bytes: Array.from(bytes) });
  }
  db.close();
  const page = await launch();
  const recording=await page.evaluate(async ({header,frames})=>{
    await store.create(header,'{}');
    const {id}=await store.completeRecording();
    const lease=await store.claimCapture(id,{generation:1,runId:header.recordingRun.runId,captureId:1,
      cut:0,requestedPath:'original',destination:'original'});
    await store.append('original',[frames[0]],id,0,lease);
    const live=await store.exportRecordingSnapshot(id,{timeline:'original',firstCaptureStep:1});
    await store.append('original',[frames[1]],id,0,lease);
    await store.finish('original','complete',id,0,lease,2);
    const closed=await store.exportRecordingSnapshot(id);
    const denied=await store.exportSnapshot(id,null).then(()=>false,()=>true);
    const opened=await store.open(closed.file);
    await store.remove(opened.id);
    return {live:live.paths[0].through,closed:opened.paths[0].through,denied,temporary:opened.id!==id};
  },{header:archive.header,frames:[frame(1),frame(2)]});
  assert.deepEqual(recording,{live:1,closed:2,denied:true,temporary:true});
  const { id, live } = await page.evaluate(async ({ header, assets, frames }) => {
    await store.create(header, '{}');
    for (const asset of assets)
      await store.putAsset({ ...asset, bytes: new Uint8Array(asset.bytes) }, !asset.path.startsWith('packs/'));
    const { id } = await store.completeBuild();
    const lease = await store.claimCapture(id, { generation: 1, runId: header.recordingRun.runId, captureId: 1,
      cut: 0, requestedPath: 'original', destination: 'original' });
    await store.append('original', [frames[0]], id, 0, lease);
    const snapshot = await store.exportLiveSnapshot(id, { timeline: 'original', firstCaptureStep: 1 });
    // Only the backup is finalized. The original can still accept another frame.
    await store.append('original', [frames[1]], id, 0, lease);
    await store.finish('original', 'complete', id, 0, lease, 2);
    return { id, live: Array.from(new Uint8Array(await snapshot.file.arrayBuffer())) };
  }, { header: archive.header, assets, frames: [frame(1), frame(2)] });
  const cold = await launch();
  const result = await cold.evaluate(async id => {
    await store.reopen(id);
    await store.requireExecution(id);
    const invalid=await store.exportRecordingSnapshot(id).then(()=>false,e=>e.code);
    if (invalid!=='invalid_archive')throw Error('Mixed snapshot was accepted');
    const raw = await store.export();
    const snapshot = await store.exportSnapshot(id, null);
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('godotai-engine-cache', { recursive: true });
    const exported = [];
    for (const file of [raw, snapshot.file]) exported.push(Array.from(new Uint8Array(await file.arrayBuffer())));
    const execution = await store.requireExecution(id).then(() => 'unexpected success', error => error.code);
    const failure = await store.export().then(() => 'unexpected success', error => error.code);
    return { exported, execution, failure };
  }, id);
  assert.equal(result.failure, 'missing_asset');
  assert.equal(result.execution, 'missing_asset');
  for (const [index, bytes] of [live, ...result.exported].entries()) {
    const path = join(directory, index + '.godotrecord');
    await writeFile(path, Buffer.from(bytes));
    const snapshot = new DatabaseSync(path, { readOnly: true });
    try {
      const reopened = PlaytestArchive.open(adaptPlaytestDatabase(snapshot));
      assert.equal(reopened.sharedEngine, false);
      assert.equal(reopened.paths()[0].state, 'complete');
      assert.equal(reopened.paths()[0].through, index === 0 ? 1 : 2);
      assert.ok(reopened.assetEntries().some(entry => entry.encoding === 'zlib'));
      await reopened.validatePortable();
    } finally { snapshot.close(); }
  }
  // A damaged local import remains available for inspection but cannot be delivered as a complete archive.
  const damaged = join(directory, 'damaged.godotrecord');
  await writeFile(damaged, Buffer.from(result.exported[0]));
  const broken = new DatabaseSync(damaged);
  try { broken.exec("DELETE FROM assets WHERE path LIKE 'packs/%'"); } finally { broken.close(); }
  const errors = await cold.evaluate(async bytes => {
    const file = new File([new Uint8Array(bytes)], 'damaged.godotrecord');
    const { summary } = await store.openWithFeedback(file);
    const failure = promise => promise.then(() => 'unexpected success', error => error.code);
    return [await failure(store.export()), await failure(store.exportSnapshot(summary.id, null))];
  }, Array.from(await readFile(damaged)));
  assert.deepEqual(errors, ['missing_asset', 'missing_asset']);
  // Ordinary downloads must work even when OPFS cannot fit a second copy.
  const full = join(directory, '1.godotrecord');
  const source = new DatabaseSync(full);
  try {
    const bytes = randomBytes(3 * 1024 * 1024);
    await PlaytestArchive.open(adaptPlaytestDatabase(source)).addAsset({
      path: 'captures/test.bin', sha256: await playtestDigest(bytes), bytes,
    });
  } finally { source.close(); }
  const input = await readFile(full);
  files.set('/full.godotrecord', ['application/octet-stream', input]);
  await cold.evaluate(() => openRecord('full.godotrecord'));
  const session = await cold.context().newCDPSession(cold);
  const origin = new URL(cold.url()).origin;
  const { usage } = await session.send('Storage.getUsageAndQuota', { origin });
  await session.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: usage + 2 * 1024 * 1024 });
  const digest = await cold.evaluate(async () => {
    const file = await store.export();
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())));
  });
  assert.equal(Buffer.from(digest).toString('hex'), await playtestDigest(input));
  console.log(JSON.stringify({ browser: version(), coldReopen: true, liveSnapshot: true, lowQuota: true, portableDownloads: result.exported.length, missing: result.failure }));
});
