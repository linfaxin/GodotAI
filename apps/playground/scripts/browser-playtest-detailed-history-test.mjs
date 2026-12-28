import { nativeFixture } from './fixtures/native-store/project.mjs';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readPlaytestArchive, verifyPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { recordPlaytest } from '../../../scripts/playtest-run.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';

const { values } = parseArgs({ options: { site: { type: 'string' }, out: { type: 'string' } } });
const site = path.resolve(values.site ?? defaultTestDirectory());
const output = path.resolve(values.out ?? '.artifacts/playtest-detailed-history');
await mkdir(output, { recursive: true });
const project = await nativeFixture(site);
const key = '/src/Counter.ts';
project.files[key] = project.files[key]
  .replace('checkpointRetention: true,', "storeHistoryMode: 'detailed', checkpointRetention: true,")
  .replace('this.store.update(draft => { draft.count += count; });', `
    if (count) for (let i = 0; i < 100; i++)
      this.store.commitChange('advance-' + i, draft => { draft.count++; });
  `);
assert(project.files[key].includes('advance-') && project.files[key].includes('storeHistoryMode'));
const file = path.join(output, 'counter.json');
const input = path.join(output, 'input.json');
const record = path.join(output, 'detailed.godotrecord');
await writeFile(file, JSON.stringify(project));
await writeFile(input, JSON.stringify({ steps: [true, false].map(pressed => ({
  steps: 1, input: [{ action: 'increment', pressed }],
})) }));
const capture = await recordPlaytest(file, { site, input, out: record });
assert.equal(capture.ok, true, JSON.stringify(capture));
assert.equal(capture.committedThrough, 2);
const { archive, close } = await readPlaytestArchive(record, { stateOnly: true });
try {
  assert.equal(archive.schemaVersion, 8);
  const { commits } = archive.frameStoreHistory('original', 1);
  assert.deepEqual(commits.map(c => [c.reason, c.store.count]), Array.from({ length: 100 }, (_, i) => ['advance-' + i, i + 1]));
  const { coverage } = archive.checkpointStoreHistoryReceipt('original', 1);
  assert.equal(coverage.entries, 101);
  assert.equal(coverage.status, 'complete');
  assert.equal(coverage.mode, 'detailed');
} finally { close(); }

const result = await verifyPlaytestArchive(record, { step: 2, restoreFrom: 1 });
await writeFile(path.join(output, 'verification.json'), JSON.stringify(result, null, 2));
assert.equal(result.ok, true, JSON.stringify(result));
assert.equal(result.checkpoint?.matched, true, JSON.stringify(result));
assert.equal(result.checkpoint.replay.restoredFrom, 1);
console.log('Verified 100 Store commits in one step, archive reopen, checkpoint restore and full replay.');
