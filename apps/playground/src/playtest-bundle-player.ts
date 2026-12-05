import { prepareWorkerRelease } from '@godot-js/engine/browser/release-adapter';
import { WorkerPreviewRunner } from '@godot-js/engine/browser/dedicated/worker-runner';
import type { ArtifactSetManifest } from '@godot-js/engine/artifact-set';
import type { PlaytestExcerpt, PlaytestHeader } from '@godot-js/engine/playtest/archive';
import { PlaytestSession } from '@godot-js/engine/playtest/session';
import { prepareBrowserArtifact } from '@godot-js/project-tools/browser';

interface ReplayLaunch extends Pick<PlaytestHeader, 'releaseId' | 'descriptorHash' | 'candidateId' | 'buildKey'
  | 'artifactId' | 'sourceRevision' | 'compiled' | 'packs'> {
  version: 1;
  previewBase: string;
  artifactSet?: ArtifactSetManifest;
}

function element<T extends HTMLElement = HTMLElement>(id: string) { return document.getElementById(id) as T; }
async function read(url: URL | string) {
  const response = await fetch(url, { redirect: 'error', cache: 'no-cache' });
  if (!response.ok) throw Error('无法读取 ' + response.url + ' (' + response.status + ')');
  return response;
}
async function bytes(url: URL) { return new Uint8Array(await (await read(url)).arrayBuffer()); }

const status = element('status'), viewport = element('viewport');
const slider = element<HTMLInputElement>('step'), play = element<HTMLButtonElement>('play');
const previous = element<HTMLButtonElement>('previous'), next = element<HTMLButtonElement>('next');

async function startViewer(launch: ReplayLaunch, clip: PlaytestExcerpt) {
  if (launch.version !== 1 || launch.releaseId !== clip.build.releaseId || launch.buildKey !== clip.build.buildKey
    || launch.artifactId !== clip.build.artifactId) throw Error('选段与游戏构建身份不一致');
  const root = new URL(launch.previewBase);
  if (root.origin === location.origin) throw Error('原画面需要单独的预览源');
  const [descriptorBytes, siteManifestBytes] = await Promise.all([
    bytes(new URL('engine-release.json', root)), bytes(new URL('manifest.json', root)),
  ]);
  const { facts, release } = await prepareWorkerRelease({ descriptorBytes, siteManifestBytes, previewBaseUrl: root.href,
    presentationBackend: 'direct', allowedOrigins: [root.origin], cachePolicy: 'revalidate' });
  if (facts.releaseId !== launch.releaseId || facts.descriptorSha256 !== launch.descriptorHash || facts.candidateId !== launch.candidateId)
    throw Error('预览与归档的运行时身份不一致');
  if (!Array.isArray(launch.packs) || !launch.packs.length || launch.packs.some(hash => !/^[a-f0-9]{64}$/.test(hash))
    || new Set(launch.packs).size !== launch.packs.length
    || !launch.artifactSet && (launch.packs.length !== 1 || launch.packs[0] !== launch.compiled.packSha256))
    throw Error('无效的游戏包清单');
  const packs = new Map(await Promise.all(launch.packs.map(async hash => [hash, await bytes(new URL('./packs/' + hash + '.pck', location.href))] as const)));
  const output = launch.artifactSet ? {
    variant: 'pack-set' as const, manifest: launch.compiled, artifactSet: { schemaVersion: 1 as const, manifest: launch.artifactSet, packs },
  } : { variant: 'single-pack' as const, manifest: launch.compiled, pack: packs.get(launch.packs[0])! };
  const artifact = await prepareBrowserArtifact({ output, target: facts, revision: launch.sourceRevision, generation: crypto.randomUUID() });
  if (artifact.buildKey !== launch.buildKey || artifact.artifactId !== launch.artifactId)
    throw Error('已校验的游戏包与归档身份不一致');
  const manifest = artifact.manifest as Record<string, unknown>;
  const releaseContext = { ...manifest.releaseContext as Record<string, unknown>, releaseRoot: root.href };
  const previewRelease = { ...release, releaseContext };
  viewport.hidden = false;
  const runner = new WorkerPreviewRunner({ container: viewport, previewUrl: new URL('preview.html', root).href,
    release: previewRelease });
  try {
    const run = await runner.run({ ...artifact, manifest: { ...manifest, releaseContext } });
    const session = new PlaytestSession(runner, run.runId);
    for (let attempt = 0; attempt < 24; attempt++) {
      const reply = await session.send('describe', {}, 300).catch(() => null);
      if (reply?.contract) {
        if (reply.step === 0 && reply.controlled && reply.contract.checkpointVersion === 1) return { runner, session };
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    session.close();
    throw Error('已归档的游戏构建未提供原画面查看');
  } catch (error) {
    await runner.dispose();
    throw error;
  }
}

async function main() {
  const clip = await (await read('./clip.json')).json() as PlaytestExcerpt;
  const { first, last, anchor, tickRate } = clip.range;
  const frames = new Map(clip.frames.map(frame => [frame.step, frame]));
  const frameAt = (step: number) => step === 0 ? clip.baseline : frames.get(step);
  element('feedback').textContent = clip.feedback.text;
  element('timeline').textContent = clip.timeline.path + ' · 反馈位于第 ' + anchor + ' 步';
  Object.assign(slider, { min: String(first), max: String(last), disabled: false });
  let selected = anchor;
  let viewer: Awaited<ReturnType<typeof startViewer>> | undefined;
  let requested: number | undefined;
  let drawing = false;
  let playback: ReturnType<typeof setInterval> | undefined;
  const parsedStep = () => Number(/^#step=(\d+)$/.exec(location.hash)?.[1] ?? anchor);
  const fallback = (error: unknown) => {
    viewport.hidden = true;
    play.disabled = first === last;
    status.textContent = '原画面不可用。仍可浏览反馈和状态。' + (error instanceof Error ? ' ' + error.message : '');
  };
  async function draw() {
    if (drawing || !viewer) return;
    drawing = true;
    try {
      while (requested !== undefined) {
        const step = requested;
        requested = undefined;
        const frame = frameAt(step);
        if (!frame) throw Error('选段缺少该步');
        const receipt = await viewer.session.view(step, frame.store, frame.native);
        if (requested === undefined) {
          play.disabled = first === last;
          status.textContent = '已绘制第 ' + step + ' 步';
          viewport.dataset.step = String(step);
          viewport.dataset.renderSerial = String(receipt.renderSerial);
        }
      }
    } catch (error) {
      fallback(error);
      viewer.session.close();
      void viewer.runner.dispose().catch(() => {});
      viewer = undefined;
    } finally { drawing = false; }
  }
  function select(step: number) {
    selected = Math.min(last, Math.max(first, step));
    slider.value = String(selected);
    element('position').textContent = '第 ' + selected + ' 步 / ' + last;
    element('state').textContent = JSON.stringify(frameAt(selected), null, 2);
    previous.disabled = selected === first;
    next.disabled = selected === last;
    if (location.hash !== '#step=' + selected) history.replaceState(null, '', '#step=' + selected);
    requested = selected;
    void draw();
  }
  function stop() {
    clearInterval(playback);
    playback = undefined;
    play.textContent = '播放';
  }
  slider.oninput = () => { stop(); select(slider.valueAsNumber); };
  previous.onclick = () => { stop(); select(selected - 1); };
  next.onclick = () => { stop(); select(selected + 1); };
  play.onclick = () => {
    if (playback !== undefined) { stop(); return; }
    if (selected === last) select(first);
    const start = selected, startedAt = performance.now();
    play.textContent = '暂停';
    playback = setInterval(() => {
      const step = Math.min(last, start + Math.floor((performance.now() - startedAt) * tickRate / 1000));
      if (step !== selected) select(step);
      if (step === last) stop();
    }, 1000 / tickRate);
  };
  window.addEventListener('hashchange', () => { stop(); select(parsedStep()); });
  select(parsedStep());
  try {
    const launch = await (await read('./launch.json')).json() as ReplayLaunch;
    viewer = await startViewer(launch, clip);
    void draw();
  } catch (error) { fallback(error); }
}

void main().catch(error => { status.textContent = '无法打开回放。' + String(error); });
