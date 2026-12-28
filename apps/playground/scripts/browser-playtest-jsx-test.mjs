import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { prepareNodeProject } from '@godot-js/project-tools/node';
import { compileProject } from '@godot-js/project-tools/compiler';
import { readPlaytestArchive } from '../../../scripts/playtest-archive.mjs';
import { defaultTestDirectory } from './browser-harness.mjs';
import { assertVisibleLabels, runStoreCase, styledScore, waitForStarterPreview } from './playtest-acceptance.mjs';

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
  await press('close');
  await page.locator('#project-menu summary').click();
  const exported = path.join(out, 'jsx.json');
  const projectDownload = page.waitForEvent('download');
  await page.locator('#export').click();
  await (await projectDownload).saveAs(exported);
  const project = JSON.parse(await readFile(exported, 'utf8'));
  assert.match(project.files['/src/App.tsx'], /from '@godot-js\/react\/game'/);
  assert(!('/src/game.ts' in project.files));
  await panel();
  await press('record');
  await status('正在录制。');
  await canvas.focus();
  // Compare the score region on its own. A moving square cannot make a missing label pass.
  async function sample(name, x) {
    await pixels(name);
    return page.evaluate(async ({ url, x }) => {
      const image = new Image();
      image.src = url;
      await image.decode();
      const ctx = new OffscreenCanvas(960, 640).getContext('2d');
      const scale = Math.min(image.width / 960, image.height / 640);
      ctx.drawImage(image, (image.width - 960 * scale) / 2, (image.height - 640 * scale) / 2,
        960 * scale, 640 * scale, 0, 0, 960, 640);
      const score = Array.from(ctx.getImageData(20, 20, 100, 40).data);
      const white = (x, y) => ctx.getImageData(x, y, 1, 1).data.slice(0, 3).every(channel => channel > 230);
      const orange = score.filter((r, i) => i % 4 === 0 && r > 200 && score[i + 1] > 150 && score[i + 2] < 125).length;
      const rows = new Set();
      for (let i = 0; i < score.length; i += 4) if (score[i] > 160) rows.add(Math.floor(i / 400));
      return {
        orange, height: rows.size,
        score, visible: score.filter((value, i) => i % 4 === 0 && value > 160).length,
        square: [4, 20].every(dx => [164, 180].every(y => white(x + dx, y))),
      };
    }, { x, url: 'data:image/png;base64,' + await readFile(path.join(out, name + '.png'), 'base64') });
  }
  const first = await sample('initial', 100);
  assert(first.square && first.visible > 10, 'The initial player and score must be visible');
  const labelCount = await assertVisibleLabels(call);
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
  const scored = await sample('scored', stopped.store.x);
  assert(scored.visible > 10);
  assert.notDeepEqual(scored.score, first.score);

  await page.keyboard.down('ArrowRight');
  const edge = await frame(settled.step + 1, true, 900);
  await page.keyboard.up('ArrowRight');
  const end = await frame(edge.step + 1, false);
  assert((await sample('right-edge', 900)).square, 'The entire player must remain visible at x=900');
  async function finish(name, expected, speed, goal) {
    await panel();
    await press('finish');
    await status('录制结束');
    const file = path.join(out, name + '.godotrecord');
    await download(file);
    const { archive, close } = await readPlaytestArchive(file);
    try {
      checkArchive(archive);
      assert.deepEqual(JSON.parse(archive.project()).files, project.files);
      const request = await prepareNodeProject({
        project: path.join(out, name + '.json'), release: path.join(site, 'engine-release.json'),
      });
      const compiled = await compileProject({ ...request, artifactSet: !!archive.header.artifactSet });
      const packs = compiled.variant === 'pack-set' ? [...compiled.artifactSet.packs.keys()] : [compiled.receipt.packSha256];
      report.builds ??= {};
      report.builds[name] = {
        node: { buildKey: compiled.buildKey, artifactId: compiled.artifactId, packs },
        browser: { buildKey: archive.header.buildKey, artifactId: archive.header.artifactId, packs: archive.header.packs },
      };
      assert.equal(compiled.buildKey, archive.header.buildKey);
      assert.equal(compiled.artifactId, archive.header.artifactId);
      assert.deepEqual(packs.sort(), [...archive.header.packs].sort());
      assert.deepEqual(archive.header.initial.store, { x: 100, score: 0 });
      assert.equal(archive.header.contract.checkpointVersion, undefined);
      const through = archive.paths()[0].through;
      const target = archive.frameTarget('original', through);
      const edges = [];
      let x = 100;
      for (let from = 1; from <= through; from += 128) {
        for (const item of archive.frames('original', from, Math.min(from + 127, through))) {
          assert.equal(item.assertions.scored, item.store.score >= goal);
          assert.equal(item.assertions.inBounds, true);
          for (const edge of item.input) if (edge.action === 'right') edges.push(edge.pressed);
          if (item.kind === 'tick' && item.held.includes('right')) x = Math.min(900, x + speed / 60);
          assert.equal(item.store.x, x, 'Unexpected movement at step ' + item.step);
        }
      }
      assert.deepEqual(edges, name === 'jsx' ? [true, false, true, false] : [true, false]);
      assert.deepEqual(target.frame.store, expected);
      const address = await open(file);
      const replay = await call('seek_playtest_frame', { ...address, step: through });
      assert.equal(replay.parked.frameId, target.frameId);
      assert.equal(replay.verification.outcome, 'verified');
      assert.deepEqual(replay.verification.recoveryEvidence.strategy, { kind: 'input-replay', from: 0 });
      assert.deepEqual(replay.verification.storeVerification.replayed, { first: 1, last: through });
      return { through, store: target.frame.store, verification: replay.verification };
    } finally { close(); }
  }
  report.end = await finish('jsx', end.store, 300, 1);

  // Reopen an author's copy through the normal project importer. Use physical keys:
  // scripted 'add' actions cannot distinguish Space from its second binding.
  await start();
  const previous = (await call('get_project_context')).projectId;
  const bindings = ['Space', 'KeyJ', 'ArrowUp', 'KeyW', 'KeyS', 'Enter'];
  project.files['/src/App.tsx'] = styledScore(project.files['/src/App.tsx'], project.files['/README.md'])
    .replace('300 * delta', '360 * delta').replace("['Space']", JSON.stringify(bindings)).replace('score > 0', 'score >= 2');
  const edited = path.join(out, 'edited.json');
  await writeFile(edited, JSON.stringify(project));
  await page.locator('#import').setInputFiles(edited);
  await page.waitForFunction(id => globalThis.godotPlayground.get_project_context().result.projectId !== id, previous);
  await waitForStarterPreview(page);
  await panel();
  await press('record');
  await status('正在录制。');
  await canvas.focus();
  const styled = await sample('edited-initial', 100);
  assert(styled.orange > 10 && styled.height > first.height, 'Score 0 should be larger and orange');
  await assertVisibleLabels(call, labelCount);
  await page.keyboard.down('ArrowRight');
  await page.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().events.some(event =>
    event.kind === 'frame' && event.frame.store.x >= 112));
  await page.keyboard.up('ArrowRight');
  const moved = await (await page.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().events
    .findLast(event => event.kind === 'frame' && event.frame.store.x > 100 && !event.frame.held.includes('right'))?.frame)).jsonValue();
  let after = moved.step;
  let total = 0;
  for (const key of bindings.slice(1)) {
    for (const [code, phase, count, edge] of [
      ['Space', 'down', 1, true], [key, 'down', 1], ['Space', 'up', 1],
      [key, 'up', 1, false], [key, 'down', 2, true], [key, 'up', 2, false],
    ]) {
      await page.keyboard[phase](code);
      const current = await (await page.waitForFunction(({ after, code, phase }) =>
        globalThis.__playgroundWorkbench.inspect().events.findLast(event => event.kind === 'frame'
          && event.frame.step > after && event.frame.inputEvidence?.samples.some(sample =>
            sample.device === 'keyboard' && sample.control === code && sample.phase === phase))?.frame,
      { after, code, phase })).jsonValue();
      assert.equal(current.store.score, total + count);
      assert.equal(current.assertions.scored, total + count >= 2);
      assert.equal(current.held.includes('add'), edge !== false);
      assert.deepEqual(current.input, edge === undefined ? [] : [{ action: 'add', pressed: edge }]);
      after = current.step;
    }
    total += 2;
  }
  await assertVisibleLabels(call, labelCount);
  const final = await sample('edited-scored', moved.store.x);
  assert(final.orange > 10 && final.square);
  assert.notDeepEqual(final.score, styled.score);
  report.score = { bindings, initialHeight: first.height, editedHeight: styled.height, orangePixels: final.orange };
  report.edited = await finish('edited', { x: moved.store.x, score: total }, 360, 2);
  assert.notEqual(report.builds.jsx.browser.buildKey, report.builds.edited.browser.buildKey);
});
