import { nativeFixture } from './fixtures/native-store/project.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultTestDirectory, launchBrowser } from './browser-harness.mjs';
import { createStaticServer } from './serve.mjs';

const option = (name, fallback) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : fallback;
const site = path.resolve(option('--site', defaultTestDirectory()));
const out = path.resolve(option('--out', '.artifacts/playtest-render-evidence'));
await mkdir(out, { recursive: true });
const source = path.join(out, 'source.godotrecord'), inputFile = path.join(out, 'input.json');
await writeFile(inputFile, JSON.stringify({steps: [
  {steps: 1, input: [{action: 'right', pressed: true}]}, {steps: 20},
  {steps: 1, input: [{action: 'right', pressed: false}, {action: 'jump', pressed: true}]}, {steps: 20},
]}));
const cli = fileURLToPath(new URL('../../../scripts/playtest-archive.mjs', import.meta.url));
const recorded = JSON.parse(execFileSync(process.execPath, [cli, 'record', path.join(site, 'playtest/template.json'),
  '--site', site, '--input', inputFile, '--out', source, '--feedback', 'Render evidence fixture'],
  {encoding: 'utf8', timeout: 120_000}));
assert.equal(recorded.committedThrough, 42);
const checkpointSource = path.join(out, 'checkpoint-source.godotrecord');
const checkpointClip = path.join(out, 'checkpoint-clip.godotrecord');
const checkpointInput = path.join(out, 'checkpoint-input.json');
const checkpointProject = path.join(out, 'checkpoint-project.json');
const nativeProject = await nativeFixture(site);
const markerPath = '/root/PlaygroundEngineBootstrap/EvidenceCounter/Marker';
// This probe follows the same paint path as the visible count, including on restore.
const countPath = '/root/PlaygroundEngineBootstrap/CountAnchor';
nativeProject.files['/src/start.ts'] = nativeProject.files['/src/start.ts']
  .replace('Label, Vector2', 'Label, Node2D, Vector2')
  .replace('  label.position = new Vector2(32, 32);', `  const anchor = new Node2D();
  anchor.set_name('CountAnchor');
  mount.add_child(anchor);`)
  .replace('mount.add_child(label);', 'anchor.add_child(label);')
  // Deliberately mispaint only the restored second count. The Store and ordinary replay stay unchanged.
  .replace('counter.present = paint;', `counter.present = () => {
    paint();
    if (counter.reader.getSnapshot().count === 2) anchor.rotation = 0.5;
  };`)
  .replace('const paint = () => {', `const paint = () => {
    anchor.position = new Vector2(32 + 10 * counter.reader.getSnapshot().count, 32);`);
// The marker moves after the first paused draw, without advancing the Store.
nativeProject.files['/src/Counter.ts'] = nativeProject.files['/src/Counter.ts']
  .replace('Key, Node }', 'Key, Label, Node, Node2D, Vector2 }')
  .replace('  readonly reader = this.store.reader;', `  readonly reader = this.store.reader;
  private marker: Node2D | undefined;
  private parkedDraw = -1;`)
  .replace("actions: ['increment'],", `actions: ['increment'],
      probes: [{ path: '${markerPath}', property: 'position' }, { path: '${countPath}', property: 'position' },
        { path: '${countPath}', property: 'rotation' }],`)
  .replace('pause: paused => { this.get_tree()!.paused = paused; },', `pause: paused => {
      this.get_tree()!.paused = paused;
      this.parkedDraw = -1;
      if (paused && this.store.step === 6 && this.marker) {
        this.parkedDraw = Number(Engine.get_frames_drawn());
        this.marker.position = new Vector2(10, 60);
      }
    },`)
  .replace('  _ready() {', `  _process(_delta: number) {
    if (this.marker && this.parkedDraw >= 0 && Number(Engine.get_frames_drawn()) > this.parkedDraw)
      this.marker.position = new Vector2(40, 60);
  }

  _ready() {
    this.set_name('EvidenceCounter');
    const marker = this.marker = new Node2D();
    marker.set_name('Marker');
    marker.position = new Vector2(10, 60);
    const label = new Label();
    label.text = 'Render evidence marker';
    marker.add_child(label);
    this.add_child(marker);`);
await writeFile(checkpointProject, JSON.stringify(nativeProject));
await writeFile(checkpointInput, JSON.stringify({steps: [
  {steps: 1, input: [{action: 'increment', pressed: true}]},
  {steps: 1, input: [{action: 'increment', pressed: false}]}, {steps: 6},
  {steps: 1, input: [{action: 'increment', pressed: true}]},
  {steps: 1, input: [{action: 'increment', pressed: false}]}, {steps: 2},
]}));
execFileSync(process.execPath, [cli, 'record', checkpointProject,
  '--site', site, '--input', checkpointInput, '--out', checkpointSource], {timeout: 120_000});
execFileSync(process.execPath, [cli, 'extract', checkpointSource, '--from', '4', '--to', '10', '--out', checkpointClip], {timeout: 120_000});

const editor = createStaticServer(site), preview = createStaticServer(site);
const origin = server => 'http://127.0.0.1:' + server.address().port;
await Promise.all([editor, preview].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
const editorUrl = origin(editor) + '/?presentationBackend=direct&previewOrigin=' + encodeURIComponent(origin(preview));
const browserArgs = ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'];

let browser;
try {
  browser = await launchBrowser({headless: true, args: browserArgs});
  let page = await browser.newPage({viewport: {width: 1440, height: 960}});
  const firstDraw = Promise.withResolvers();
  await page.exposeFunction('holdFirstDraw', () => firstDraw.promise);
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...transfer) {
      if (globalThis.holdFrameTarget && message?.op === 'frame-target') {
        globalThis.holdFrameTarget = false;
        globalThis.releaseFrameTarget = () => post.call(this, message, ...transfer);
        return;
      }
      return post.call(this, message, ...transfer);
    };
    const postPort = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (message, ...transfer) {
      // Hold the screenshot until the host publishes the parked frame.
      if (message?.type === 'game-probe-result' && message.firstParkedDraw?.step === 8 && location.pathname.startsWith('/preview')) {
        void globalThis.holdFirstDraw().then(() => postPort.call(this, message, ...transfer));
        return;
      }
      return postPort.call(this, message, ...transfer);
    };
  });
  const control = name => page.locator('#playtest-' + name);
  const call = (method, input) => page.evaluate(({method, input}) => globalThis.godotPlayground[method](input), {method, input});
  const unwrap = response => {
    assert.equal(response.ok, true, JSON.stringify(response));
    return response.result;
  };
  async function status(text, id = 'playtest-status') {
    try {
      await page.waitForFunction(({text, id}) => document.getElementById(id).textContent.includes(text), {text, id}, {timeout: 90_000});
    } catch (error) {
      const actual = await page.locator('#' + id).textContent();
      throw Error(`Expected ${text}; ${id} showed ${actual}`, {cause: error});
    }
  }

  await page.goto(editorUrl);
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await control('file').setInputFiles(source);
  unwrap(await control('file').evaluate(file => globalThis.godotPlayground.open_playtest_archive({file: file.files[0]})));
  await control('toggle').click();
  const {archiveId, build} = unwrap(await call('get_playtest_archive'));
  const address = {archiveId, timeline: 'original'};
  const first = unwrap(await call('seek_playtest_frame', {...address, step: 8}));
  assert.equal(first.verification.outcome, 'verified');
  const withoutCapture = await call('read_playtest_render_evidence', {...address, ...first.parked, source:'first-parked'});
  assert.equal(withoutCapture.error?.code, 'not_ready');
  const resumed = unwrap(await call('resume_playtest_replay', {...address, ...first.parked}));
  assert.equal(resumed.parked.step, 42);
  await control('toggle').click();
  const capturing = call('seek_playtest_frame', {...address, step: 8, captureFirstDraw: true});
  await page.waitForFunction(address => globalThis.godotPlayground.get_playtest_replay_state(address).result?.parked?.step === 8
    && document.querySelector('#playtest-status').textContent.includes('第 8 步'), address, {timeout: 90_000});
  firstDraw.resolve();
  const captured = unwrap(await capturing);
  const {frameId, runId} = captured.parked;
  assert.equal(frameId, first.parked.frameId);
  const input = {...address, frameId, runId};
  const rendered = await page.evaluate(async input => {
    const reply = await globalThis.godotPlayground.read_playtest_render_evidence(input);
    if (!reply.ok) throw Error(JSON.stringify(reply));
    const {image: {bytes, ...image}, ...data} = reply.result;
    const bitmap = await createImageBitmap(new Blob([bytes], {type: image.mimeType}));
    try { return {data, image, decoded: {width: bitmap.width, height: bitmap.height}, byteLength: bytes.byteLength}; }
    finally { bitmap.close(); }
  }, {...input, source:'first-parked'});
  assert.equal(rendered.data.provenance.render, 'first-parked-draw');
  assert.equal(rendered.data.frame.renderSerial, rendered.data.provenance.presentation.renderSerial);
  assert.equal(rendered.data.schema, 'godotai.playtest.render-evidence/1');
  assert.equal(rendered.data.step, 8);
  assert.equal(rendered.data.frameId, frameId);
  assert.equal(rendered.data.run.runId, runId);
  assert.deepEqual(rendered.data.build, build);
  assert.deepEqual(rendered.data.frame, {iteration: rendered.image.iteration, renderSerial: rendered.image.renderSerial});
  assert.deepEqual(rendered.decoded, {width: rendered.image.width, height: rendered.image.height});
  assert(rendered.byteLength > 8);
  assert.equal(rendered.data.tree.status, 'sampled');
  const player = rendered.data.tree.nodes.find(node => node.name === 'Player');
  assert(player);
  const playerPosition = result => result.properties.find(item => item.path === player.path && item.property === 'position');
  const property = playerPosition(rendered.data);
  assert.equal(property.instanceId, player.instanceId);
  assert.equal(property.status, 'value');
  const comparison = unwrap(await call('compare_playtest_render_evidence', {...input, source:'first-parked'}));
  assert.equal(comparison.frameId, frameId);
  assert.equal(comparison.runId, runId);
  assert.notEqual(comparison.remountedRunId, runId);
  assert.equal(comparison.status, 'unavailable', JSON.stringify(comparison));
  assert.equal(comparison.reason, 'property-coverage');
  assert.equal(comparison.treeDepth, 4);
  const {results: [recordedEvidence]} = unwrap(await call('read_playtest_store_plan', {archiveId, tasks: [
    {op: 'evidence', at: {timeline: address.timeline, frameId}},
  ]}));
  const observation = recordedEvidence.observations.find(note => note.kind === 'native-probe' && note.data.runId === runId);
  assert.equal(observation?.data.sample.status, 'observed', JSON.stringify(observation));
  assert.equal(observation.data.sample.receipt.requestId, rendered.data.requestId);
  assert.equal((await call('read_playtest_render_evidence', {...input, runId: 'stale'})).error.code, 'not_ready');
  assert.equal((await call('read_playtest_render_evidence', {...input, step: 9})).error.code, 'not_ready');
  assert.equal((await call('read_playtest_render_evidence', {...input, archiveId: 'other'})).error.code, 'not_found');

  await page.evaluate(input => {
    // Hold the archive lookup after capture so changing runs tests the final identity check.
    globalThis.holdFrameTarget = true;
    globalThis.inFlightRender = globalThis.godotPlayground.read_playtest_render_evidence(input);
  }, input);
  await page.waitForFunction(() => !!globalThis.releaseFrameTarget);
  const moved = unwrap(await call('seek_playtest_frame', {...address, step: 42}));
  assert.equal(moved.parked.step, 42);
  const stale = await page.evaluate(async () => {
    globalThis.releaseFrameTarget();
    return await globalThis.inFlightRender;
  });
  assert.equal(stale.error?.code, 'not_ready', JSON.stringify(stale));
  const current = await page.evaluate(async input => {
    const reply = await globalThis.godotPlayground.read_playtest_render_evidence(input);
    if (!reply.ok) throw Error(JSON.stringify(reply));
    const {image, ...data} = reply.result;
    return data;
  }, {...address, step: moved.parked.step, runId: moved.parked.runId});
  assert.equal(current.frameId, moved.parked.frameId);
  assert.equal(playerPosition(current).status, 'value');
  assert.notDeepEqual(property.value, playerPosition(current).value);

  await control('replay-open').click();
  await status('回放页面已准备好');
  await control('replay-attach').click();
  await status('已附带当前核验步的画面');
  assert(await control('replay-download').isVisible());

  await control('file').setInputFiles(checkpointClip);
  const checkpoint = unwrap(await control('file').evaluate(file => globalThis.godotPlayground.open_playtest_capture_clip({file: file.files[0]})));
  const checkpointAddress = {archiveId: checkpoint.archiveId, timeline: checkpoint.timeline};
  const suffix = unwrap(await call('seek_playtest_frame', {...checkpointAddress, step: 6, captureFirstDraw: true}));
  assert.equal(suffix.verification.outcome, 'suffix-verified');
  const checkpointFrame = {...checkpointAddress, ...suffix.parked};
  const probePosition = (input, path) => page.evaluate(async ({input, path}) => {
    const result = await globalThis.godotPlayground.read_playtest_render_evidence(input);
    if (!result.ok) throw Error(JSON.stringify(result));
    return result.result.properties.find(item => item.path === path && item.property === 'position')?.value;
  }, {input, path});
  const firstMarker = await probePosition({...checkpointFrame, source: 'first-parked'}, markerPath);
  const currentMarker = await probePosition(checkpointFrame, markerPath);
  assert.deepEqual(firstMarker, {x: 10, y: 60});
  assert.deepEqual(currentMarker, {x: 40, y: 60});
  const firstParkedComparison = unwrap(await call('compare_playtest_render_evidence', {...checkpointFrame, source: 'first-parked'}));
  assert.equal(firstParkedComparison.status, 'match', JSON.stringify(firstParkedComparison));
  const checkpointComparison = unwrap(await call('compare_playtest_render_evidence', checkpointFrame));
  assert.equal(checkpointComparison.status, 'match', JSON.stringify(checkpointComparison));
  assert.notEqual(checkpointComparison.runId, checkpointComparison.remountedRunId);

  // The full archive lets the comparison Worker replay from the start independently.
  await page.goto(editorUrl + '&playtestCheckpointSeek=1');
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  await control('file').setInputFiles(checkpointSource);
  const full = unwrap(await control('file').evaluate(file => globalThis.godotPlayground.open_playtest_archive({file: file.files[0]})));
  const target = {archiveId: full.archiveId, timeline: 'original', step: 6};
  const direct = unwrap(await call('seek_playtest_frame', {...target, captureFirstDraw: true}));
  assert.equal(direct.verification.restoredFrom, target.step);
  assert.equal(direct.verification.recoveryEvidence.targetReadback.kind, 'checkpoint');
  assert.equal(direct.verification.recoveryEvidence.replayed, null);
  const firstPark = {...target, ...direct.parked, source: 'first-parked'};
  const countPosition = await probePosition(firstPark, countPath);
  assert.deepEqual(countPosition, {x: 42, y: 32});
  const directComparison = unwrap(await call('compare_playtest_render_evidence', firstPark));
  assert.equal(directComparison.frameId, direct.parked.frameId);
  assert.equal(directComparison.runId, direct.parked.runId);
  assert.notEqual(directComparison.remountedRunId, direct.parked.runId);
  assert.equal(directComparison.status, 'match', JSON.stringify(directComparison));

  const rotated = unwrap(await call('seek_playtest_frame', {...target, step: 10, captureFirstDraw: true}));
  assert.equal(rotated.verification.restoredFrom, 10);
  assert.equal(rotated.verification.recoveryEvidence.targetReadback.kind, 'checkpoint');
  const rotatedFrame = {...target, ...rotated.parked};
  const rotationComparisons = [];
  for (const sample of [{...rotatedFrame, source: 'first-parked'}, rotatedFrame]) {
    const result = unwrap(await call('compare_playtest_render_evidence', sample));
    assert.equal(result.frameId, rotated.parked.frameId);
    assert.notEqual(result.remountedRunId, rotated.parked.runId);
    assert.equal(result.status, 'mismatch', JSON.stringify(result));
    assert.deepEqual(result.differences, [{kind: 'property', path: countPath + ':rotation'}]);
    rotationComparisons.push(result);
  }

  await browser.close();
  browser = await launchBrowser({headless: true, args: [...browserArgs, '--force-device-scale-factor=1.5', '--window-size=2160,1440']});
  page = await browser.newPage({viewport: null});
  await page.goto(editorUrl);
  await page.waitForFunction(() => globalThis.godotPlayground?.get_project_context().result.capabilities.play === 'available');
  const deviceScaleFactor = await page.evaluate(() => devicePixelRatio);
  assert.equal(deviceScaleFactor, 1.5);
  const counterPath = '/src/Counter.ts';
  const counter = nativeProject.files[counterPath].replace('native: {},',
    'native: { viewportWidth: this.get_viewport()!.get_visible_rect().size.x },');
  assert.notEqual(counter, nativeProject.files[counterPath]);
  nativeProject.files[counterPath] = counter;
  await page.locator('#import').setInputFiles({name: 'viewport-project.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(nativeProject))});
  await page.waitForFunction(({counterPath, counter}) => globalThis.__playgroundWorkbench.inspect().project.files[counterPath] === counter
    && globalThis.godotPlayground.get_project_context().result.capabilities.play === 'available', {counterPath, counter});
  await control('toggle').click();
  await control('record').click();
  await status('正在录制。');
  const viewportFrame = page.locator('#preview iframe');
  await viewportFrame.contentFrame().locator('canvas').focus();
  await page.keyboard.press('Space', {delay: 70});
  await page.waitForFunction(() => globalThis.__playgroundWorkbench.inspect().events.some(event =>
    event.kind === 'frame' && event.frame?.step >= 3 && event.frame.store.count > 0));
  const viewportWidth = await viewportFrame.evaluate(frame => frame.clientWidth);
  await control('toggle').click();
  await control('finish').click();
  await status('录制结束 · 已写入');
  const viewportArchive = unwrap(await call('get_playtest_archive'));
  const viewportAddress = {archiveId: viewportArchive.archiveId, timeline: 'original'};
  const step = viewportArchive.paths.find(item => item.id === viewportAddress.timeline).through;
  const viewportObservation = unwrap(await call('read_playtest_frame', {...viewportAddress, step}));
  assert.equal(viewportObservation.frame.native.viewportWidth, Math.round(viewportWidth * deviceScaleFactor));
  await control('close').click();
  await page.locator('#stop').click();
  await viewportFrame.waitFor({state: 'detached'});
  const candidate = unwrap(await call('verify_playtest_candidate', {...viewportAddress,
    assertion: 'counted', preserveThrough: 0, mode: 'regression'}));
  assert.equal(candidate.outcome, 'verified', JSON.stringify(candidate));
  await writeFile(path.join(out, 'result.json'), JSON.stringify({rendered, current, stale, comparison, checkpointComparison,
    firstParkedComparison, rotationComparisons, firstMarker, currentMarker, viewportWidth, deviceScaleFactor, candidate}, null, 2) + '\n');
  console.log(JSON.stringify({frame: first.parked.step, target: current.step, png: rendered.decoded, nodes: rendered.data.tree.nodes.length,
    stale: stale.error.code, feedbackImage: true}));
} finally {
  await browser?.close();
  await Promise.all([editor, preview].map(server => new Promise(resolve => server.close(resolve))));
}
