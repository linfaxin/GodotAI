import { prepareWorkerRelease } from '@godot-js/engine/browser/release-adapter';
import { fetchVerifiedAsset } from '@godot-js/engine/browser/verified-loader';
import { WorkerPreviewRunner } from '@godot-js/engine/browser/dedicated/worker-runner';
import type { ArtifactSetManifest } from '@godot-js/engine/artifact-set';
import { PLAYTEST_ASSET_BYTES, playtestRuntimeAssets, type PlaytestExcerpt, type PlaytestFeedback, type PlaytestAssetBlob, type PlaytestFeedbackShare, type PlaytestHeader } from '@godot-js/engine/playtest/archive';
import { BrowserPlaytestStore } from '@godot-js/engine/playtest/browser-store';
import { playtestSimulationTimeMs, validPlaytestStorage } from '@godot-js/engine/playtest/game';
import { PlaytestRecording, PlaytestWriteUnconfirmedError } from '@godot-js/engine/playtest/recording';
import { readPlaytestBaseline } from './playtest-preview-context';
import { openPlayerSave, queuePlayerSave } from './playtest-player-save';
import { PlaytestSession } from '@godot-js/engine/playtest/session';
import { prepareBrowserArtifact } from '@godot-js/project-tools/browser';

interface ReplayLaunch extends Pick<PlaytestHeader, 'releaseId' | 'descriptorHash' | 'candidateId' | 'buildKey'
  | 'artifactId' | 'sourceRevision' | 'compiled' | 'packs'> {
  version: 1;
  previewBase: string;
  artifactSet?: ArtifactSetManifest;
  onlineFeedback?: { contract: PlaytestHeader['contract'] };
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
  if (launch.releaseId !== clip.build.releaseId || launch.buildKey !== clip.build.buildKey || launch.artifactId !== clip.build.artifactId)
    throw Error('选段与游戏构建身份不一致');
  const runtime = await startPinnedRun(launch);
  const { session, runner } = runtime;
  try {
    const { contract } = await readPlaytestBaseline(session);
    if (contract.checkpointVersion !== 1) throw Error('已归档的游戏构建未提供原画面查看');
    return { runner, session };
  } catch (error) {
    session.close();
    await runner.dispose();
    throw error;
  }
}

async function startPinnedRun(launch: ReplayLaunch, capture = false) {
  if (launch.version !== 1) throw Error('不支持的试玩发布格式');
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
  const pinned = { ...artifact, manifest: { ...manifest, releaseContext } };
  try {
    const run = await runner.run(pinned, capture ? { playtestPurpose: 'capture' } : undefined);
    return { runner, session: new PlaytestSession(runner, run.runId), run, root, descriptorBytes, siteManifestBytes, packs,
      playWithoutRecording: () => runner.run(pinned) };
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
  const simulationTimeAt = (step: number) => step === 0 ? 0 : playtestSimulationTimeMs(frames.get(step)!);
  element('feedback').textContent = clip.feedback.text;
  element('timeline').textContent = clip.timeline.path + ' · 反馈位于第 ' + anchor + ' 步';
  Object.assign(slider, { min: String(first), max: String(last), disabled: false });
  let selected = anchor;
  let viewer: Awaited<ReturnType<typeof startViewer>> | undefined;
  let requested: number | undefined;
  let drawing = false;
  let playRequested = false;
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
    } finally {
      drawing = false;
      startPlaybackWhenReady();
    }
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
    playRequested = false;
    play.textContent = '播放';
  }
  function startPlaybackWhenReady() {
    if (!playRequested || viewer && (drawing || requested !== undefined)) return;
    playRequested = false;
    const start = simulationTimeAt(selected), startedAt = performance.now();
    play.textContent = '暂停';
    playback = setInterval(() => {
      const due = start + (performance.now() - startedAt);
      let step = selected;
      while (step < last && simulationTimeAt(step + 1) <= due) step++;
      if (step !== selected) select(step);
      if (step === last) stop();
    }, 1000 / tickRate);
  }
  slider.oninput = () => { stop(); select(slider.valueAsNumber); };
  previous.onclick = () => { stop(); select(selected - 1); };
  next.onclick = () => { stop(); select(selected + 1); };
  play.onclick = () => {
    if (playback !== undefined || playRequested) { stop(); return; }
    playRequested = true;
    play.textContent = '暂停';
    if (selected === last) select(first);
    startPlaybackWhenReady();
  };
  window.addEventListener('hashchange', () => { stop(); select(parsedStep()); });
  select(parsedStep());
  try {
    const launch = await (await read('./launch.json')).json() as ReplayLaunch;
    viewer = await startViewer(launch, clip);
    void draw();
  } catch (error) { fallback(error); }
}

function setupPlayer(start: HTMLButtonElement) {
  const form = element<HTMLFormElement>('player-feedback');
  const message = element<HTMLTextAreaElement>('player-message');
  const submit = element<HTMLButtonElement>('player-submit');
  const download = element<HTMLAnchorElement>('player-download');
  const portable = element<HTMLButtonElement>('player-portable');
  start.onclick = async () => {
    start.disabled = true;
    viewport.inert = true;
    status.textContent = '正在校验游戏构建…';
    let close: (() => Promise<void>) | undefined;
    let playerSave: Awaited<ReturnType<typeof openPlayerSave>> | undefined;
    try {
      const launch = await (await read('./launch.json')).json() as ReplayLaunch;
      const { runner, session, run, root, descriptorBytes, siteManifestBytes, packs, playWithoutRecording } = await startPinnedRun(launch, true);
      const openArchiveStore = () => new BrowserPlaytestStore(new Worker(new URL('./playtest-archive.worker.js', location.href), { type: 'module' }));
      let store = openArchiveStore();
      close = async () => { playerSave?.close(); store.close(); session.close(); await runner.dispose(); };
      let baseline = await readPlaytestBaseline(session, undefined, true);
      const saveKey = 'godotai.playtest.save/1:' + launch.artifactId;
      if (baseline.contract.storage) {
        playerSave = await openPlayerSave(saveKey).catch(() => undefined);
        let saved = await playerSave?.read().catch(() => undefined);
        if (saved === undefined) {
          try { saved = JSON.parse(localStorage.getItem(saveKey) ?? 'null'); } catch { /* Storage is optional for the player. */ }
        }
        if (validPlaytestStorage(saved)) baseline = await readPlaytestBaseline(session, undefined, true, saved);
      }
      const { contract, initial, rollingCapture, storeHistoryDurationMs } = baseline;
      // Online feedback retains the initial input prefix for a candidate on a different build.
      const window = !launch.onlineFeedback && rollingCapture && contract.checkpointTakeover && contract.checkpointRetention
        ? 30 * contract.tickRate : 0;
      const { version: _version, previewBase: _previewBase, onlineFeedback, artifactSet, ...build } = launch;
      const header: PlaytestHeader = { ...build, contract, initial, ...(artifactSet && { artifactSet: { ...artifactSet } }),
        recordingRun: { runId: run.runId, workerId: run.workerId, runConfigurationHash: run.runConfigurationHash },
        ...(storeHistoryDurationMs !== undefined && { storeHistoryDurationMs }),
        ...(window && { retentionSteps: window }) };
      async function loadPortableAssets() {
        const assets: PlaytestAssetBlob[] = [];
        const add = (path: string, sha256: string, data: Uint8Array<ArrayBuffer>) => {
          assets.push({ path, sha256, blob: new Blob([data]) });
        };
        add('engine-release.json', header.descriptorHash, descriptorBytes);
        add('manifest.json', header.candidateId, siteManifestBytes);
        const decode = new TextDecoder();
        const receipts = playtestRuntimeAssets(JSON.parse(decode.decode(descriptorBytes)), JSON.parse(decode.decode(siteManifestBytes)));
        const signal = AbortSignal.timeout(30_000);
        for (const { path, sha256, bytes } of receipts) {
          const data = await fetchVerifiedAsset({ url: new URL(path, root).href, sha256, bytes }, { signal, maxBytes: PLAYTEST_ASSET_BYTES });
          add(path, sha256, data as Uint8Array<ArrayBuffer>);
        }
        for (const [sha256, data] of packs) add('packs/' + sha256 + '.pck', sha256, data);
        return assets;
      }
      let portableAssets: Promise<PlaytestAssetBlob[]> | undefined;
      const preparePortableAssets = () => portableAssets ??= loadPortableAssets().catch(error => {
        portableAssets = undefined;
        throw error;
      });
      const archiveReady = store.create(header, JSON.stringify({ purpose: 'playtest-feedback' }))
        .then(() => store.completeRecording());
      void archiveReady.catch(() => {});
      const endRecording = () => session.send('end-recording');
      const savePlayerStorage = queuePlayerSave(initial.storage, (storage, json) => {
        if (playerSave) return playerSave.write(storage);
        localStorage.setItem(saveKey, json);
      });
      const token = crypto.randomUUID();
      let captureId: number | undefined;
      let claimed: Promise<void> | undefined;
      async function captureWriter() {
        const { id } = await archiveReady;
        if (captureId === undefined) throw Error('录制写入代次未确认');
        await (claimed ??= store.claimCapture(id, { token, runId: run.runId, captureId,
          requestedPath: 'original', destination: 'original', cut: 0 }));
        return id;
      }
      const recording = new PlaytestRecording({
        append: async (path, frames) => {
          const receipt = await store.append(path, frames, await captureWriter(), window, token);
          const storage = frames.at(-1)?.storage;
          if (receipt?.through === frames.at(-1)?.step && contract.storage && storage) savePlayerStorage(storage);
          return receipt;
        },
        finish: async (path, state, through) => store.finish(path, state, await captureWriter(), window, token, through),
        async reopen() {
          try {
            const { id } = await archiveReady;
            if (!store.available) {
              store = openArchiveStore();
              claimed = undefined;
            }
            await store.reopen(id);
          } catch (error) { throw new PlaytestWriteUnconfirmedError('归档重开失败，提交结果待确认', { cause: error }); }
        },
      }, 'original', 0, () => { void endRecording().catch(() => {}); });
      void recording.result.then(async () => {
        if (claimed && store.available) await store.releaseCapture((await archiveReady).id, token);
      }).catch(() => {});
      const unsubscribe = session.subscribe(event => {
        if (event.kind === 'ack' && event.command === 'record') captureId = event.captureId;
        if (captureId !== undefined && event.captureId === captureId) {
          if (event.kind === 'frame' && event.frame) recording.frame(event.frame);
          if (event.kind === 'capture-ended') void recording.end(event.reason ?? 'capture-ended');
        }
        if (event.kind === 'run-exited') void recording.end('runtime-exited');
      });
      let archiveId: string;
      try {
        const receipt = await session.send('record', { rolling: window > 0 });
        if (receipt.captureId === undefined) throw Error('未收到录制启动回执');
        start.hidden = true;
        viewport.inert = false;
        status.textContent = '点击游戏开始操作。正在准备保存反馈…';
        archiveId = (await archiveReady).id;
      } catch {
        unsubscribe();
        store.close();
        const stopped = captureId !== undefined && await endRecording().catch(() => undefined);
        void recording.end('record-unconfirmed');
        if (!stopped) {
          session.close();
          await playWithoutRecording();
        }
        start.hidden = true;
        viewport.inert = false;
        status.textContent = '点击游戏开始操作。当前无法录制反馈。';
        status.dataset.state = 'playing-unrecorded';
        return;
      }

      // Keep verified runtime bytes in this page for a later download, even if the preview goes offline.
      const assetsReady = preparePortableAssets().catch(() => {});
      if (!onlineFeedback) await assetsReady;
      form.hidden = false;
      if (onlineFeedback) submit.textContent = '提交反馈';
      status.textContent = onlineFeedback ? '点击游戏开始操作。提交反馈会将本次试玩的输入和状态发送给游戏作者。'
        : '点击游戏开始操作。完成后填写反馈并下载试玩片段。';
      status.dataset.state = 'playing';
      void recording.result.then(result => {
        unsubscribe();
        if (result.reason !== 'complete') status.textContent = result.committedThrough > 0
          ? '录制已停止，可以为已保存部分提交反馈。' : '录制未保存，请刷新页面重试。';
      });
      let feedback: PlaytestFeedback | undefined;
      let reference: PlaytestFeedbackShare | undefined;
      const downloadClip = async () => {
        if (!feedback?.feedbackId) throw Error('未收到反馈 ID');
        const share = await store.exportPlayerFeedback(archiveId, { timeline: 'original', feedbackId: feedback.feedbackId,
          before: Math.min(599, 10 * contract.tickRate), after: 0, replayPrefix: !window }, await preparePortableAssets());
        if (download.href.startsWith('blob:')) URL.revokeObjectURL(download.href);
        download.href = URL.createObjectURL(share.file);
        download.download = share.file.name;
        download.hidden = false;
        portableAssets = undefined;
      };
      portable.onclick = async () => {
        portable.disabled = true;
        try { await downloadClip(); portable.hidden = true; }
        catch (error) { status.textContent = '无法导出反馈。' + String(error); portable.disabled = false; }
      };
      form.onsubmit = async event => {
        event.preventDefault();
        if (submit.disabled || !message.value.trim()) return;
        if (!recording.receivedThrough) {
          status.textContent = '先操作游戏，录制至少一步后再提交反馈。';
          return;
        }
        submit.disabled = true;
        status.textContent = '正在保存反馈和录制片段…';
        try {
          if (!recording.stopping) {
            const reply = await endRecording().catch(() => undefined);
            void recording.end(reply?.step === recording.receivedThrough ? 'complete' : 'runtime-unconfirmed');
          }
          const result = await recording.result;
          if (!result.committedThrough) throw Error('录制没有可用于反馈的已保存帧');
          if (result.finalizationError) throw Error(result.finalizationError);
          feedback ??= await store.addFeedback(archiveId, { timeline: 'original', step: result.committedThrough }, message.value.trim());
          message.readOnly = true;
          if (!feedback.feedbackId) throw Error('未收到反馈 ID');
          if (onlineFeedback) {
            reference ??= await store.exportFeedbackReference(archiveId, { timeline: 'original', feedbackId: feedback.feedbackId,
              before: Math.min(599, 10 * contract.tickRate), after: 0, replayPrefix: true });
            const response = await fetch(new URL('api/feedback/' + feedback.feedbackId, location.href), {
              method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: reference.file,
              credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(30_000),
            });
            if (!response.ok) throw Error('反馈服务器返回 ' + response.status);
            const receipt = await response.json();
            if (receipt.feedbackId !== reference.feedback.feedbackId || receipt.frameId !== reference.feedback.frameId
              || receipt.step !== reference.feedback.step)
              throw Error('反馈服务器返回了不同的帧');
            status.textContent = '反馈已送达。编号 ' + receipt.feedbackId;
            status.dataset.state = 'submitted';
            portable.hidden = true;
          } else {
            await downloadClip();
            status.textContent = '反馈已保存。把下载的试玩片段发给游戏作者。';
            status.dataset.state = 'exported';
          }
          submit.hidden = true;
          portableAssets = undefined;
          await store.remove(archiveId).catch(() => {});
          await close?.().catch(() => {});
        } catch (error) {
          submit.disabled = false;
          if (onlineFeedback && feedback?.feedbackId) portable.hidden = false;
          status.textContent = (onlineFeedback ? '无法提交反馈，可以重试或下载。' : '无法导出反馈。') + String(error);
        }
      };
    } catch (error) {
      await close?.().catch(() => {});
      viewport.hidden = true;
      start.disabled = false;
      status.textContent = '无法开始试玩。' + String(error);
    }
  };
}

const start = element<HTMLButtonElement>('start-capture');
if (start) setupPlayer(start);
else void main().catch(error => { status.textContent = '无法打开回放。' + String(error); });
