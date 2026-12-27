import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';
import { runStoreCase } from './playtest-acceptance.mjs';

const { values } = parseArgs({ options: { site: { type: 'string' }, out: { type: 'string' } } });
const site = path.resolve(values.site ?? defaultTestDirectory());
const out = path.resolve(values.out ?? '.artifacts/playtest-jsx');

await runStoreCase({ site, out, name: 'jsx' }, async ({
  page, start, report, panel, press, status, canvas, call, pixels, download, checkArchive, open,
}) => {
  await start();
  await panel();
  await press('jsx-template');
  await status('模板已打开');
  assert.equal(await page.evaluate(() => globalThis.__playgroundWorkbench.inspect().project.selected), '/src/App.tsx');
  await press('record');
  await status('正在录制。');
  await canvas.focus();
  const first = await pixels('initial');
  const frame = async (minimum, held, x) => (await page.waitForFunction(({ minimum, held, x }) =>
    globalThis.__playgroundWorkbench.inspect().events.findLast(event => event.kind === 'frame'
      && event.frame.step >= minimum && event.frame.store.score === 1
      && (x === undefined || event.frame.store.x === x)
      && event.frame.held.includes('right') === held)?.frame, { minimum, held, x })).jsonValue();
  await page.keyboard.press('Space');
  await page.keyboard.down('ArrowRight');
  const right = await frame(1, true);
  await page.keyboard.down('KeyD');
  await page.keyboard.up('ArrowRight');
  const continued = await frame(right.step + 4, true);
  await page.keyboard.up('KeyD');
  const stopped = await frame(continued.step + 1, false);
  const settled = await frame(stopped.step + 4, false);
  assert(continued.store.x > right.store.x);
  assert.equal(settled.store.x, stopped.store.x);
  assert.notEqual(await pixels('scored'), first);

  await page.keyboard.down('ArrowRight');
  const edge = await frame(settled.step + 1, true, 900);
  await page.keyboard.up('ArrowRight');
  const end = await frame(edge.step + 1, false);
  await pixels('right-edge');
  // Sample the white square's center in game coordinates, away from the score.
  const center = await page.evaluate(async url => {
    const image = new Image();
    image.src = url;
    await image.decode();
    const ctx = new OffscreenCanvas(960, 640).getContext('2d');
    ctx.drawImage(image, 0, 0, 960, 640);
    return Array.from(ctx.getImageData(912, 172, 1, 1).data);
  }, 'data:image/png;base64,' + await readFile(path.join(out, 'right-edge.png'), 'base64'));
  assert.deepEqual(center, [255, 255, 255, 255], 'Player must remain visible at x=900');
  await panel();
  await press('finish');
  await status('录制结束');
  const file = path.join(out, 'jsx.godotrecord');
  await download(file);

  const { archive, close } = await readPlaytestArchive(file);
  try {
    checkArchive(archive);
    assert.deepEqual(archive.header.initial.store, { x: 100, score: 0 });
    assert.equal(archive.header.contract.checkpointVersion, undefined);
    const through = archive.paths()[0].through;
    const target = archive.frameTarget('original', through);
    const edges = [];
    for (let from = 1; from <= through; from += 128) {
      for (const item of archive.frames('original', from, Math.min(from + 127, through))) {
        assert.equal(item.assertions.scored, item.store.score > 0);
        assert.equal(item.assertions.inBounds, true);
        for (const edge of item.input) if (edge.action === 'right') edges.push(edge.pressed);
      }
    }
    assert.deepEqual(edges, [true, false, true, false]);
    assert.deepEqual(target.frame.store, end.store);
    const address = await open(file);
    const replay = await call('seek_playtest_frame', { ...address, step: through });
    assert.equal(replay.parked.frameId, target.frameId);
    assert.equal(replay.verification.outcome, 'verified');
    assert.deepEqual(replay.verification.recoveryEvidence.strategy, { kind: 'input-replay', from: 0 });
    assert.deepEqual(replay.verification.storeVerification.replayed, { first: 1, last: through });
    report.end = { through, store: target.frame.store, verification: replay.verification };
  } finally { close(); }
});
