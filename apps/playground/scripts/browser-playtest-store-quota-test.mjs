// Pass a v2 handoff archive from browser-playtest-store-handoff-test.mjs.
// All writes are confined to an ephemeral Chromium origin, never the input file.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { withStorePage } from './playtest-store-exchange.mjs';

assert.equal(process.argv.length, 3, 'Pass a two-path handoff .godotrecord file');
const input = resolve(process.argv[2]);
async function digest() {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(input)) hash.update(chunk);
  return hash.digest('hex');
}

const open = (page, id) => page.evaluate(async id => {
  const { BrowserPlaytestStore } = await import('./browser-store.js');
  const db = globalThis.store = new BrowserPlaytestStore(new Worker('./archive.js', { type: 'module' }));
  if (id) return (await db.reopen(id)).id;
  return (await db.openFullArchive(document.querySelector('input').files[0])).summary.id;
}, id);

const snapshot = (page, id) => page.evaluate(async id => {
  const db = globalThis.store;
  const { paths } = await db.summary();
  const heads = [];
  for (const { id: timeline, through } of paths) {
    const { frameId, frame } = await db.frameTarget(id, { timeline, step: through });
    const digest = await db.timelineDigest(timeline, through, { expectedArchiveId: id });
    heads.push({ timeline, through, frameId, digest, score: frame.store.score, kv: frame.storage.score });
  }
  return { files: await db.list(), heads };
}, id);

const sha = await digest();
const directory = await mkdtemp(join(tmpdir(), 'store-quota-'));
try {
  await withStorePage(input, directory, async page => {
    const id = await open(page);
    // Prepare a valid first write before applying the storage fault.
    await page.evaluate(async id => {
      const db = globalThis.store;
      const { frameId } = await db.frameTarget(id, { timeline: 'original', step: 1 });
      const fork = await db.prepareFork(id, { timeline: 'original', step: 1, frameId });
      const [frame] = await db.replayFrames('original', 2, 2, {
        expectedArchiveId: id, anchor: { step: 1, frameId }, compareCommits: true,
      });
      const run = { ...(await db.summary()).header.recordingRun, runId: crypto.randomUUID() };
      const lease = await db.claimCapture(id, {
        generation: 1, runId: run.runId, captureId: 1, requestedPath: 'quota-test', cut: 1, parent: 'original',
      });
      globalThis.writeFirst = () => db.forkAndAppendFirst(id, 'quota-test', 'original', 1, frame,
        { run, captureId: 1, restoredFrom: 1 }, frameId, 0, lease, fork, false);
    }, id);
    const before = await snapshot(page, id);
    assert.deepEqual(before.files, [id]);
    assert.equal(before.heads.length, 2);

    const other = await page.context().newPage();
    await other.goto(page.url());
    await assert.rejects(open(other, id), /createSyncAccessHandle|another open Access Handle/i);
    assert.deepEqual(await snapshot(page, id), before);

    const cdp = await page.context().newCDPSession(page);
    const origin = new URL(page.url()).origin;
    try {
      await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 });
      const quota = await cdp.send('Storage.getUsageAndQuota', { origin });
      assert(quota.overrideActive && quota.quota === 1 && quota.usage > 1);
      await assert.rejects(page.evaluate(() => globalThis.writeFirst()), /SQLITE_(IOERR|FULL)|exceed.*quota/i);
      assert.deepEqual(await snapshot(page, id), before);
    } finally {
      await cdp.send('Storage.overrideQuotaForOrigin', { origin });
    }

    // Only after the writer exits may the second page open the same OPFS database.
    await page.close();
    await other.reload();
    assert.equal(await open(other, id), id);
    assert.deepEqual(await snapshot(other, id), before);
    assert.equal(await digest(), sha);
    console.log(JSON.stringify({ sha, heads: before.heads, contention: 'rejected', quota: 'first-write-rejected' }));
  });
} finally { await rm(directory, { recursive: true, force: true }); }
