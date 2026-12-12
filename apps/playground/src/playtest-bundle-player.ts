import { prepareWorkerRelease } from '@godot-js/engine/browser/release-adapter';
import { fetchVerifiedAsset } from '@godot-js/engine/browser/verified-loader';
import { WorkerPreviewRunner } from '@godot-js/engine/browser/dedicated/worker-runner';
import type { ArtifactSetManifest } from '@godot-js/engine/artifact-set';
import { PLAYTEST_ASSET_BYTES, playtestRuntimeAssets, type PlaytestExcerpt, type PlaytestFeedback, type PlaytestAssetBlob, type PlaytestHeader } from '@godot-js/engine/playtest/archive';
import { BrowserPlaytestStore } from '@godot-js/engine/playtest/browser-store';
import { discardFeedback, pendingFeedback, prepareFeedback, saveFeedback, sendFeedback, type PendingFeedback } from './playtest-feedback-outbox';
import { canSubmitRecording, reviewPlayerRecording, type PlayerSelection } from './playtest-player-review';
import { playtestJSON, validPlaytestStorage } from '@godot-js/engine/playtest/game';
import { createViewTimeline, lastDueStep, viewTimeMs } from './workbench/playtest-view-timeline.ts';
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
  const simulationTimeAt = (step: number) => step === 0 ? 0 : viewTimeMs(frames.get(step)!, tickRate);
  const time = (step: number) => ((simulationTimeAt(step) - simulationTimeAt(first)) / 1000).toFixed(3);
  const rate = element<HTMLSelectElement>('rate'), stop = element<HTMLButtonElement>('stop');
  element('feedback').textContent = clip.feedback.text;
  element('timeline').textContent = clip.timeline.path + ' · 反馈位于第 ' + anchor + ' 步';
  Object.assign(slider, { min: String(first), max: String(last), disabled: false });
  let viewer: Awaited<ReturnType<typeof startViewer>> | undefined;
  let starting = true, playing = false;
  const parsedStep = () => {
    const step = Number(/^#step=(\d+)$/.exec(location.hash)?.[1] ?? anchor);
    return Number.isSafeInteger(step) && step >= first && step <= last ? step : anchor;
  };
  function fallback(error: unknown) {
    viewport.hidden = true;
    delete viewport.dataset.step;
    delete viewport.dataset.renderSerial;
    status.textContent = '原画面不可用。仍可浏览反馈和状态。' + (error instanceof Error ? ' ' + error.message : '');
    viewer?.session.close();
    void viewer?.runner.dispose().catch(() => {});
    viewer = undefined;
  }
  const timeline = createViewTimeline({
    first, last, tickRate,
    dueStep: (from, due) => lastDueStep(from, last, due, simulationTimeAt),
    async draw({ step }) {
      const frame = frameAt(step);
      if (!frame) throw Error('选段缺少该步');
      // The selected Store frame is still available if its preview stops responding.
      let receipt;
      try { receipt = await viewer?.session.view(step, frame.store, frame.native); }
      catch (error) { fallback(error); }
      return { step, timeMs: simulationTimeAt(step), renderSerial: receipt?.renderSerial };
    },
    changed(state) {
      const { target, visible } = state;
      playing = state.playing;
      if (state.status === 'failed') status.textContent = '无法读取回放帧。' + String(state.error);
      play.disabled = first === last || starting || state.status === 'pausing' || state.status === 'failed';
      play.textContent = playing ? '暂停' : state.status === 'pausing' ? '正在暂停…' : '播放';
      slider.value = String(target.step);
      previous.disabled = target.step === first;
      next.disabled = target.step === last;
      stop.disabled = false;
      const lag = visible?.step === target.step ? '' : ' · 目标第 ' + target.step + ' 步';
      element('position').textContent = visible
        ? '第 ' + visible.step + ' 步 / ' + last + ' · ' + time(visible.step) + ' / ' + time(last) + ' 秒' + lag
        : '正在定位第 ' + target.step + ' 步';
      if (!visible) return;
      if (visible.renderSerial !== undefined && viewer && state.status !== 'failed') {
        status.textContent = '已绘制第 ' + visible.step + ' 步';
        viewport.dataset.step = String(visible.step);
        viewport.dataset.renderSerial = String(visible.renderSerial);
      }
      element('state').textContent = JSON.stringify(frameAt(visible.step), null, 2);
      if (target.step === visible.step && location.hash !== '#step=' + visible.step)
        history.replaceState(null, '', '#step=' + visible.step);
    },
  });
  slider.oninput = () => { void timeline.seek(slider.valueAsNumber); };
  previous.onclick = () => { void timeline.step(-1); };
  next.onclick = () => { void timeline.step(1); };
  stop.onclick = () => { void timeline.stop(); };
  rate.onchange = () => timeline.setRate(Number(rate.value));
  play.onclick = () => playing ? timeline.pause() : timeline.play();
  window.addEventListener('hashchange', () => { void timeline.seek(parsedStep()); });
  await timeline.seek(parsedStep());
  try {
    const launch = await (await read('./launch.json')).json() as ReplayLaunch;
    viewer = await startViewer(launch, clip);
  } catch (error) { fallback(error); }
  await timeline.seek(slider.valueAsNumber);
  starting = false;
  play.disabled = first === last;
}

function openArchiveStore() {
  return new BrowserPlaytestStore(new Worker(new URL('./playtest-archive.worker.js', location.href), { type: 'module' }));
}

async function removePlayerRecording(item: PendingFeedback) {
  const store = openArchiveStore();
  try {
    const source = await store.reopen(item.archiveId);
    if (source.id !== item.archiveId || source.header.recordingRun.runId !== item.recordingRunId
      || await store.project() !== JSON.stringify({ purpose: 'playtest-feedback' })) return;
    await store.remove(item.archiveId);
  } finally { store.close(); }
}

async function showOutbox() {
  const launch = await (await read('./launch.json')).json() as ReplayLaunch;
  if (!launch.onlineFeedback) return;
  const section = element('player-pending');
  for (const item of await pendingFeedback(launch)) {
    const row = document.createElement('p'), result = document.createElement('span');
    const retry = document.createElement('button'), discard = document.createElement('button');
    retry.textContent = '重试提交';
    discard.textContent = '移除本机记录';
    row.append('第 ' + item.step + ' 步 · ' + item.feedbackId + ' ', retry, discard, result);
    element('player-outbox').append(row);
    section.hidden = false;
    const resolve = async (upload: boolean) => {
      if (!upload && !globalThis.confirm('确认移除这条本机待提交反馈及对应的试玩记录？')) return;
      retry.disabled = discard.disabled = true;
      try {
        if (upload) {
          const current = await (await read('./launch.json')).json() as ReplayLaunch;
          if (!current.onlineFeedback) throw Error('当前版本不支持在线反馈');
          await sendFeedback(current, item);
        }
        await discardFeedback(item);
        retry.hidden = discard.hidden = true;
        result.textContent = upload ? '反馈已送达' : '本机待提交反馈已移除';
        await removePlayerRecording(item).catch(() => {
          result.textContent += ' · 试玩记录暂未清理';
        });
      } catch (error) {
        result.textContent = String(error);
        retry.disabled = discard.disabled = false;
      }
    };
    retry.onclick = () => resolve(true);
    discard.onclick = () => resolve(false);
  }
}

function setupPlayer(start: HTMLButtonElement) {
  void showOutbox().catch(() => {});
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
      let store = openArchiveStore();
      let stopped: Promise<void> | undefined, closeReview: (() => Promise<void>) | undefined;
      const closeCapture = () => {
        session.close();
        return stopped ??= runner.dispose();
      };
      close = async () => {
        playerSave?.close();
        store.close();
        await closeCapture();
        await closeReview?.();
      };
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
      let ended = false;
      const endRecording = () => session.send('end-recording');
      const savePlayerStorage = queuePlayerSave(initial.storage, (storage, json) => {
        if (playerSave) return playerSave.write(storage);
        localStorage.setItem(saveKey, json);
      });
      const generation = BrowserPlaytestStore.nextCaptureGeneration();
      let captureId: number | undefined;
      function captureWriter() {
        if (captureId === undefined) throw Error('录制写入代次未确认');
        return { generation, runId: run.runId, captureId, requestedPath: 'original', destination: 'original', cut: 0 };
      }
      const recording = new PlaytestRecording({
        append: async (path, frames) => {
          const { id } = await archiveReady;
          const receipt = await store.append(path, frames, id, window, captureWriter());
          const storage = frames.at(-1)?.storage;
          if (receipt?.through === frames.at(-1)?.step && contract.storage && storage) savePlayerStorage(storage);
          return receipt;
        },
        finish: async (path, state, through) => {
          const { id } = await archiveReady;
          return store.finish(path, state, id, window, captureWriter(), through);
        },
        async reopen() {
          try {
            const { id } = await archiveReady;
            if (!store.available) store = openArchiveStore();
            await store.reopen(id);
          } catch (error) { throw new PlaytestWriteUnconfirmedError('归档重开失败，提交结果待确认', { cause: error }); }
        },
      }, 'original', 0, () => { if (!ended) void endRecording().catch(() => {}); });
      void recording.result.then(async () => {
        if (captureId !== undefined && store.available) await store.releaseCapture((await archiveReady).id, generation);
      }).catch(() => {});
      const unsubscribe = session.subscribe(event => {
        if (event.kind === 'ack' && event.command === 'record') captureId = event.captureId;
        if (captureId !== undefined && event.captureId === captureId) {
          if (event.kind === 'frame' && event.frame) recording.frame(event.frame);
          if (event.kind === 'capture-ended')
            void recording.end(event.through === recording.receivedThrough ? event.reason ?? 'capture-ended' : 'runtime-unconfirmed');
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
        if (result.reason !== 'complete') status.textContent = canSubmitRecording(result)
          ? '录制已达上限，可以为已保存部分提交反馈。' : '无法确认录制完整保存，暂时无法提交反馈。';
      });
      const finish = element<HTMLButtonElement>('player-finish');
      const review = element<HTMLFieldSetElement>('player-review');
      let feedback: PlaytestFeedback | undefined;
      let pending: PendingFeedback | undefined;
      let persisted = false;
      let selection: PlayerSelection | undefined;
      let reviewed = false;
      const finalize = async () => {
        if (!recording.receivedThrough) throw Error('先操作游戏，录制至少一步后再提交反馈。');
        let through: number | undefined;
        if (!recording.stopping) {
          const stopped = await session.send('end-recording', { forSeek: true }).catch(error => {
            if (error?.message === 'step-settling' || error?.message === 'capture-input-pending')
              throw Error('录制中的输入尚未处理完成，请稍后重试。');
            throw error;
          });
          if (!stopped.captureSeek || stopped.step === undefined) throw Error('未能确认录制已停止');
          ended = true;
          through = stopped.step;
          void recording.end(through === recording.receivedThrough ? 'complete' : 'runtime-unconfirmed');
        }
        const result = await recording.result;
        if (!canSubmitRecording(result, through))
          throw Error(result.finalizationError ?? '未能确认录制帧完整保存，已保留本机记录。');
        viewport.inert = true;
        return result.committedThrough;
      };
      finish.onclick = async () => {
        finish.disabled = submit.disabled = true;
        status.textContent = '正在结束录制并准备选帧…';
        try {
          const last = await finalize();
          await closeCapture();
          closeReview = await reviewPlayerRecording(store, archiveId, last, async () => {
            if (contract.checkpointVersion !== 1) return;
            const viewer = await startPinnedRun(launch);
            const dispose = async () => { viewer.session.close(); await viewer.runner.dispose(); };
            try {
              const check = await readPlaytestBaseline(viewer.session, undefined, false, initial.storage);
              if (playtestJSON(check.contract) !== playtestJSON(contract) || playtestJSON(check.initial) !== playtestJSON(initial))
                throw Error('回放基准状态不同');
              return { session: viewer.session, close: dispose };
            } catch (error) { await dispose(); throw error; }
          }, position => {
            selection = position;
            submit.disabled = !position;
          });
          reviewed = true;
          finish.hidden = true;
        } catch (error) {
          finish.disabled = submit.disabled = false;
          status.textContent = String(error);
        }
      };
      function clipSelection() {
        if (!feedback?.feedbackId || !feedback.frameId) throw Error('未收到反馈帧 ID');
        const { step, frameId, feedbackId } = feedback;
        return { timeline: 'original', feedbackId, step, frameId, endAtFeedback: true as const,
          before: Math.min(599, 10 * contract.tickRate), after: 0, replayPrefix: !window };
      }
      const downloadClip = async () => {
        const share = await store.exportPlayerFeedback(archiveId, clipSelection(), await preparePortableAssets());
        if (download.href.startsWith('blob:')) URL.revokeObjectURL(download.href);
        download.href = URL.createObjectURL(share.file);
        download.download = share.file.name;
        download.hidden = false;
        portableAssets = undefined;
      };
      portable.onclick = async () => {
        portable.disabled = submit.disabled = true;
        try { await downloadClip(); portable.hidden = true; }
        catch (error) { status.textContent = '无法导出反馈。' + String(error); }
        finally { portable.disabled = submit.disabled = false; }
      };
      form.onsubmit = async event => {
        event.preventDefault();
        if (submit.disabled || !message.value.trim() || reviewed && !selection) return;
        submit.disabled = finish.disabled = review.disabled = portable.disabled = message.readOnly = true;
        status.textContent = '正在保存反馈和录制片段…';
        try {
          const step = await finalize();
          feedback ??= await store.addFeedback(archiveId, { timeline: 'original', ...selection, step: selection?.step ?? step }, message.value.trim());
          finish.hidden = true;
          if (onlineFeedback) {
            pending ??= await prepareFeedback(launch, archiveId, await store.exportFeedbackReference(archiveId, clipSelection()));
            if (!persisted) persisted = await saveFeedback(pending).then(() => true, () => false);
            const id = await sendFeedback(launch, pending);
            const cleared = !persisted || await discardFeedback(pending).then(() => true, () => false);
            status.textContent = '反馈已送达。编号 ' + id + (cleared ? '' : ' · 本机队列未清理，请手动移除');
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
          submit.disabled = portable.disabled = false;
          if (!feedback) finish.disabled = review.disabled = message.readOnly = false;
          if (onlineFeedback && feedback?.feedbackId) portable.hidden = false;
          const retry = persisted ? '已在本机保存，可刷新后重试。' : '请留在此页重试或下载。';
          status.textContent = (onlineFeedback ? '无法提交反馈。' + (feedback ? retry : '') : '无法导出反馈。') + String(error);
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
