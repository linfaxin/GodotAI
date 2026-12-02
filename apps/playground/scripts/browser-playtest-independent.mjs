import assert from 'node:assert/strict';
import { verifyPlaytestArchive } from '../../../scripts/playtest-archive.mjs';

export async function verifyIndependentPlaytest(browser, filename) {
  const batch = await verifyPlaytestArchive(filename, { browser });
  assert.equal(batch.ok, true, JSON.stringify(batch));
  const step = Math.min(60, batch.through);
  const single = await verifyPlaytestArchive(filename, { browser, step, single: true });
  assert.equal(single.ok, true, JSON.stringify(single));
  assert.equal(single.original.event.step, step);
  assert.notEqual(single.original.run.workerId, batch.original.run.workerId);
  assert.deepEqual(batch.original.externalOrigins, []);
  assert.deepEqual(single.original.externalOrigins, []);
  return { matchedThrough: batch.through, singleStepThrough: step, worker: batch.original.run.workerId };
}
