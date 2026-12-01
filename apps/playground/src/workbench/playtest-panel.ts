import { BrowserPlaytestStore, type PlaytestArchiveSummary } from '@godot-js/engine/playtest/browser-store';
import { PLAYTEST_EXTENSION, playtestRuntimeAssets, type PlaytestHeader, type PlaytestRunIdentity, type PlaytestReleaseDocument, type PlaytestSiteDocument, type PlaytestExcerpt, type PlaytestFeedback } from '@godot-js/engine/playtest/archive';
import { PLAYTEST_CHANNEL, compatiblePlaytestCandidate, playtestDifferences, playtestJSON, validPlaytestCheckpoint, validPlaytestContract, validPlaytestState, type PlaytestFrame } from '@godot-js/engine/playtest/game';
import { PlaytestRecording } from '@godot-js/engine/playtest/recording';
import { PlaytestSession, type PlaytestSessionEvent, type PlaytestTransport } from '@godot-js/engine/playtest/session';
import type { GameProbeInput, GameProbeResult } from '@godot-js/engine/browser/dedicated/worker-runner';
import type { ArtifactSetManifest } from '@godot-js/engine/artifact-set';
import type { PlaytestReleaseInputs } from '../playtest-preview-context';
import { createPlaytestReplayHtml, type PlaytestReplayImage } from './playtest-replay';

export interface PlaytestRun {
  runId: string;
  identity: PlaytestRunIdentity;
  probe(input: Omit<GameProbeInput, 'runId'>, signal?: AbortSignal): Promise<GameProbeResult>;
  transport: PlaytestTransport;
  stop(): Promise<unknown>;
}

export interface PlaytestBuildRun extends PlaytestRun {
  releaseRoot: string;
  context: Pick<PlaytestHeader, 'releaseId' | 'descriptorHash' | 'candidateId'>;
  sourceRevision: number;
  compiled: Record<string, unknown>;
  project: string;
  manifest?: ArtifactSetManifest;
  packs: ReadonlyMap<string, Uint8Array>;
}

interface PlaytestBindings {
  newProject(project: unknown): Promise<unknown>;
  startCurrent(signal: AbortSignal): Promise<PlaytestBuildRun>;
  startArchive(header: PlaytestHeader, inputs: PlaytestReleaseInputs,
    loadPack: (sha256: string) => Promise<Uint8Array>, signal: AbortSignal): Promise<PlaytestRun>;
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function describe(session: PlaytestSession, signal: AbortSignal) {
  for (let attempt = 0; attempt < 24; attempt++) {
    signal.throwIfAborted();
    try {
      const status = await session.send('describe', {}, 300);
      signal.throwIfAborted();
      if (validPlaytestContract(status.contract) && validPlaytestState(status.initial)) {
        if (status.step !== 0) throw Error('录制和重跑需要新启动的运行');
        return { contract: status.contract, initial: status.initial, controlled: status.controlled === true };
      }
    } catch (error) {
      if (error instanceof Error && error.message !== 'baseline-unavailable' && error.message !== 'Playtest command unconfirmed') throw error;
    }
    await delay(50);
  }
  throw Error('此运行未声明受控试玩协议。请使用试玩模板和匹配的 Full/debug 预览。');
}

async function fetchBytes(url: URL, signal?: AbortSignal) {
  const response = await fetch(url, { cache: 'no-cache', redirect: 'error', signal });
  if (!response.ok) throw Error('无法读取试玩资产 ' + url.pathname);
  return new Uint8Array(await response.arrayBuffer());
}

async function storeBuild(store: BrowserPlaytestStore, build: PlaytestBuildRun, signal: AbortSignal) {
  const root = new URL(build.releaseRoot);
  const get = (name: string) => fetchBytes(new URL(name, root), signal);
  const [releaseBytes, manifestBytes] = await Promise.all([get('engine-release.json'), get('manifest.json')]);
  const release = JSON.parse(new TextDecoder().decode(releaseBytes)) as PlaytestReleaseDocument;
  const site = JSON.parse(new TextDecoder().decode(manifestBytes)) as PlaytestSiteDocument;
  await store.putAsset({ path: 'engine-release.json', sha256: build.context.descriptorHash, bytes: releaseBytes });
  await store.putAsset({ path: 'manifest.json', sha256: build.context.candidateId, bytes: manifestBytes });
  for (const asset of playtestRuntimeAssets(release, site)) {
    signal.throwIfAborted();
    await store.putAsset({ path: asset.path, sha256: asset.sha256, bytes: await get(asset.path) });
  }
  for (const [sha256, bytes] of build.packs) {
    signal.throwIfAborted();
    await store.putAsset({ path: 'packs/' + sha256 + '.pck', sha256, bytes });
  }
}

export function createPlaytestPanel(bindings: PlaytestBindings) {
  const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const dialog = get<HTMLDialogElement>('playtest-dialog');
  const status = get('playtest-status');
  const evidence = get('playtest-evidence');
  const pathControl = get<HTMLSelectElement>('playtest-path');
  const stepControl = get<HTMLInputElement>('playtest-step');
  const viewSlider = get<HTMLInputElement>('playtest-view-slider');
  const viewScrubber = get('playtest-view-scrubber');
  const feedbackControl = get<HTMLSelectElement>('playtest-replay-feedback');
  const beforeControl = get<HTMLInputElement>('playtest-replay-before');
  const afterControl = get<HTMLInputElement>('playtest-replay-after');
  const replaySection = get('playtest-replay');
  const feedbackPicker = get('playtest-replay-feedback-picker');
  const attachImage = get<HTMLButtonElement>('playtest-replay-attach');
  const imageHint = get('playtest-replay-image-hint');
  const downloadLink = get<HTMLAnchorElement>('playtest-replay-download');
  const replaySummary = get('playtest-replay-summary');
  const replayPreview = get<HTMLDetailsElement>('playtest-replay-preview');
  const replayPreviewFrame = get<HTMLIFrameElement>('playtest-replay-preview-frame');
  const openReplay = get<HTMLButtonElement>('playtest-replay-open');
  const moreFeedback = get<HTMLButtonElement>('playtest-replay-feedback-more');
  const prepareReplay = get<HTMLButtonElement>('playtest-replay-prepare');
  const operations = Array.from(dialog.querySelectorAll<HTMLButtonElement>('[data-playtest-operation]'));
  let store: BrowserPlaytestStore | undefined;
  let summary: PlaytestArchiveSummary | undefined;
  let active: PlaytestRun | undefined;
  let session: PlaytestSession | undefined;
  let recording: PlaytestRecording | undefined;
  let pending: { id: string; abort: AbortController; dismiss: boolean } | undefined;
  let parked: { archiveId: string; path: string; step: number; clock: PlaytestFrame['clock']; checkpoint?: number; renderSerial?: number } | undefined;
  type ViewTarget = { path: string; step: number };
  let viewing: { owner: PlaytestSession; initial: PlaytestHeader['initial']; target?: ViewTarget; drawing?: Promise<void> } | undefined;
  let continuation: { abort: AbortController; done: Promise<void> } | undefined;
  let verified: { id: string; path: string; through: number } | undefined;
  let feedbackPage: { archiveId: string; path: string; step: number; items: PlaytestFeedback[]; next: number | null } | undefined;
  let preparedClip: PlaytestExcerpt | undefined;
  let downloadUrl: string | undefined;

  function clearDownload() {
    preparedClip = undefined;
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = undefined;
    downloadLink.hidden = true;
    downloadLink.removeAttribute('href');
    replaySummary.textContent = '';
    replayPreview.hidden = true;
    replayPreview.open = false;
    replayPreviewFrame.removeAttribute('src');
  }
  function readyForImage(clip: PlaytestExcerpt) {
    return !!session && !!active && !!parked && parked.archiveId === summary?.id
      && parked.path === clip.timeline.path && parked.step === clip.range.anchor;
  }
  function refreshReplayControls() {
    const busy = !!pending || !!recording || !!continuation;
    const hasCheckpoint = summary?.header.contract.checkpointVersion === 1;
    get<HTMLButtonElement>('playtest-view').disabled = busy || !!viewing || !hasCheckpoint;
    const restore = get<HTMLButtonElement>('playtest-restore');
    restore.hidden = !hasCheckpoint;
    restore.disabled = busy || !hasCheckpoint || !(stepControl.valueAsNumber > 0);
    const canContinue = !!parked && parked.archiveId === summary?.id && parked.path === pathControl.value && parked.step === stepControl.valueAsNumber;
    get<HTMLButtonElement>('playtest-resume').disabled = busy || !canContinue;
    get<HTMLButtonElement>('playtest-takeover').disabled = busy || !canContinue;
    viewScrubber.hidden = !viewing;
    pathControl.disabled = stepControl.disabled = viewSlider.disabled = !!pending;
    beforeControl.disabled = afterControl.disabled = pending?.id.startsWith('playtest-replay-') ?? false;
    openReplay.disabled = busy || !summary;
    replaySection.hidden = !feedbackPage?.items.length;
    feedbackPicker.hidden = (feedbackPage?.items.length ?? 0) < 2;
    moreFeedback.hidden = !feedbackPage?.next;
    moreFeedback.disabled = busy;
    feedbackControl.disabled = busy;
    prepareReplay.disabled = busy;
    const canAttach = !!preparedClip && readyForImage(preparedClip);
    attachImage.disabled = busy || !canAttach;
    imageHint.hidden = !preparedClip || canAttach;
  }
  function clearReplaySelection() {
    feedbackPage = undefined;
    feedbackControl.replaceChildren();
    clearDownload();
    refreshReplayControls();
  }

  const archive = () => {
    if (!store?.available) store = new BrowserPlaytestStore(new Worker(new URL('./playtest-archive.worker.js', location.href), { type: 'module' }));
    return store;
  };
  const label = (text: string) => { status.textContent = text; };
  const show = (value: unknown) => { evidence.textContent = JSON.stringify(value, null, 2); };
  function selected() {
    const item = summary?.paths.find(path => path.id === pathControl.value);
    if (!item) throw Error('请先打开或录制归档');
    return item;
  }
  function boundary(includeInitial = false) {
    const item = selected();
    const step = stepControl.valueAsNumber;
    const first = includeInitial ? 0 : 1;
    if (!Number.isSafeInteger(step) || step < first || step > item.through) throw Error('可用范围为 ' + first + '–' + item.through);
    return step;
  }
  function pausedSelection() {
    if (!parked || !session || !active || summary?.id !== parked.archiveId) throw Error('请先恢复或快进到指定帧');
    if (parked.path !== pathControl.value || parked.step !== Number(stepControl.value))
      throw Error('请先恢复或快进到所选时间线和步数');
    return { ...parked, owner: session, run: active, source: summary };
  }
  function update(next?: PlaytestArchiveSummary, selectedId = pathControl.value) {
    if (summary?.id !== next?.id) evidence.textContent = '';
    summary = next;
    clearReplaySelection();
    pathControl.replaceChildren(...(next?.paths ?? []).map(path => new Option(path.id + ' · ' + path.through + ' 步', path.id)));
    if (!next) {
      stepControl.value = '1';
      stepControl.removeAttribute('max');
      return;
    }
    if (next.paths.some(path => path.id === selectedId)) pathControl.value = selectedId;
    syncStepRange();
    refreshReplayControls();
  }
  function syncStepRange() {
    const through = selected().through;
    stepControl.max = String(through);
    if (!Number.isSafeInteger(stepControl.valueAsNumber) || stepControl.valueAsNumber > through) stepControl.value = String(through);
    viewSlider.max = String(through);
    viewSlider.value = stepControl.value;
  }
  async function closeRun() {
    if (continuation) {
      continuation.abort.abort(Error('重跑已中断'));
      await continuation.done.catch(() => {});
    }
    if (recording) await finishRecording('interrupted');
    await stopPreview();
  }

  async function stopPreview() {
    session?.close();
    session = undefined;
    const previous = active;
    active = undefined;
    parked = undefined;
    viewing = undefined;
    dialog.classList.remove('playtest-show-frame');
    refreshReplayControls();
    if (previous) await previous.stop();
  }
  function listen(run: PlaytestRun) {
    active = run;
    const next = new PlaytestSession(run.transport, run.runId);
    session = next;
    next.subscribe(event => {
      if (session !== next) return;
      if (event.kind === 'frame' && event.frame && recording) recording.frame(event.frame);
      if (event.kind === 'capture-ended' && recording) void recording.end(event.reason ?? 'capture-ended');
      if (event.kind === 'run-exited') {
        if (parked) label('预览已停止。请重新快进后再续跑或接管。');
        parked = undefined;
        viewing = undefined;
        dialog.classList.remove('playtest-show-frame');
        session = undefined;
        active = undefined;
        refreshReplayControls();
        if (recording) void recording.end('runtime-exited');
      }
    });
    return next;
  }
  function beginRecording(path: string, cut: number, owner: PlaytestSession) {
    const storage = archive();
    const current = new PlaytestRecording(storage, path, cut, () => {
      void owner.send('end-recording').catch(() => {});
    });
    recording = current;
    refreshReplayControls();
    void current.result.then(async result => {
      if (recording !== current) return;
      recording = undefined;
      let evidence: object = result;
      if (storage.available) {
        try { update(await storage.summary(), path); }
        catch (error) { evidence = { ...result, archiveSummaryError: String(error) }; }
      }
      const captureStatus = '录制结束 · 已提交 ' + result.committedThrough + ' 步 · ' + result.reason;
      label(result.reason === 'takeover-cancelled' ? '接管已取消，预览已停止'
        : result.reason === 'takeover-unconfirmed' ? '接管未确认，预览已停止' : captureStatus);
      show(evidence);
    });
    return current;
  }
  async function finishRecording(reason = 'complete') {
    const current = recording;
    if (!current) return;
    let terminal = reason;
    if (session) {
      try {
        const reply = await session.send('end-recording');
        if (terminal === 'complete' && reply.step !== current.receivedThrough) terminal = 'sequence-gap';
      }
      catch { if (terminal === 'complete') terminal = 'runtime-unconfirmed'; }
    }
    await current.end(terminal);
  }
  async function runArchive(header: PlaytestHeader, signal: AbortSignal) {
    await closeRun();
    signal.throwIfAborted();
    const storage = archive();
    const loadAsset = async (path: string) => (await storage.asset(path, signal)).bytes;
    const descriptorBytes = await loadAsset('engine-release.json');
    const siteManifestBytes = await loadAsset('manifest.json');
    return listen(await bindings.startArchive(header, { descriptorBytes, siteManifestBytes },
      sha => loadAsset('packs/' + sha + '.pck'), signal));
  }
  function waitParked(owner: PlaytestSession, signal: AbortSignal): Promise<PlaytestSessionEvent> {
    const unavailable = (reason: string): PlaytestSessionEvent => ({
      channel: PLAYTEST_CHANNEL, kind: 'unavailable', reason,
    });
    if (signal.aborted) return Promise.resolve(unavailable('cancelled'));
    return new Promise(resolve => {
      let timeout: ReturnType<typeof setTimeout>;
      let through = 0;
      const finish = (result: PlaytestSessionEvent) => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
        unbind();
        resolve({ ...result, verifiedThrough: result.verifiedThrough ?? through });
      };
      const restart = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => finish(unavailable('timeout')), 90_000);
      };
      const cancel = () => finish(unavailable('cancelled'));
      const unbind = owner.subscribe(event => {
        if (event.kind === 'source-needed') { through = event.verifiedThrough ?? through; restart(); }
        if (event.kind === 'parked' || event.kind === 'replay-ended' || event.kind === 'run-exited') finish(event);
      });
      signal.addEventListener('abort', cancel, { once: true });
      restart();
    });
  }

  function terminalError(event: PlaytestSessionEvent) {
    return Error(event.reason ?? '重跑已停止');
  }

  async function finishReplay(source: PlaytestArchiveSummary, item: { id: string; through: number }, run: PlaytestRun | undefined,
    first: number, target: number, phase: 'seek' | 'resume', terminal: PlaytestSessionEvent, signal?: AbortSignal, checkpoint?: number) {
    const frame = terminal.kind === 'parked' && terminal.step === target ? terminal.frame : undefined;
    if (frame && run) showParked(source, item, frame, !!terminal.sourceEnd, active === run, checkpoint);
    else await stopPreview();

    const outcome = frame ? checkpoint === undefined ? 'verified' : 'suffix-verified' : terminal.reason === 'diverged' ? 'mismatch' : 'insufficient-evidence';
    const verifiedThrough = frame?.step ?? (terminal.verifiedThrough || (checkpoint === undefined ? first - 1 : 0));
    const through = Math.min(item.through, terminal.step ?? verifiedThrough);
    const evidence = {
      run: run?.identity ?? null, phase, outcome, input: { first, target, observedThrough: through }, verifiedThrough,
      ...(checkpoint === undefined ? {} : { restoredFrom: checkpoint }),
      build: { buildKey: source.header.buildKey, artifactId: source.header.artifactId, releaseId: source.header.releaseId },
      source: { path: item.id, digestThrough: through, sha256: null as string | null },
      ...(terminal.reason ? { reason: terminal.reason } : {}),
      ...(terminal.differences ? { differences: terminal.differences } : {}),
    };
    try {
      const storage = archive();
      if (checkpoint === undefined) evidence.source.sha256 = await storage.timelineDigest(item.id, through);
      await storage.note(item.id, through, 'replay-result', evidence);
      if (frame && run) await saveProbe(run, source, item.id, frame, signal);
      if (!frame) show(evidence);
    } catch (error) {
      show({ ...(frame ?? evidence), evidenceSaveError: String(error) });
      if (frame) label(status.textContent + ' · 证据未保存');
    }
    if (!frame) label('重跑停止 · ' + terminalError(terminal).message);
  }

  async function saveProbe(run: PlaytestRun, source: PlaytestArchiveSummary, path: string, frame: PlaytestFrame, signal?: AbortSignal) {
    if (!source.header.contract.probes?.length) return;
    const observed = await run.probe({ props: source.header.contract.probes, screenshot: false }, signal);
    const nativeSample = observed.ok && observed.result.frame.iteration >= frame.clock.iteration
      ? { status: 'observed', iteration: observed.result.frame.iteration, properties: observed.result.properties, receipt: { run: observed.result.run, releaseId: observed.result.releaseId, requestId: observed.result.requestId } }
      : { status: 'unavailable', reason: observed.ok ? 'earlier-iteration' : observed.error.code };
    await archive().note(path, frame.step, 'native-probe', {
      runId: run.runId, source: 'game-probe', boundary: 'paused-after-step', clock: frame.clock, sample: nativeSample,
    });
  }

  function showParked(source: PlaytestArchiveSummary, item: { id: string; through: number }, frame: PlaytestFrame, sourceEnd: boolean,
    canContinue: boolean, checkpoint?: number, renderSerial?: number) {
    if (canContinue) {
      if (pathControl.value !== item.id || Number(stepControl.value) !== frame.step) clearReplaySelection();
      parked = { archiveId: source.id, path: item.id, step: frame.step, clock: frame.clock, checkpoint, renderSerial };
      pathControl.value = item.id;
      stepControl.max = String(item.through);
      stepControl.value = String(frame.step);
    }
    if (checkpoint === undefined && sourceEnd) verified = { id: source.id, path: item.id, through: frame.step };
    label(checkpoint !== undefined ? (frame.step === checkpoint ? '已恢复第 ' + frame.step + ' 步' : '已核验第 ' + (checkpoint + 1) + '–' + frame.step + ' 步')
      : !canContinue ? '已核验到第 ' + frame.step + ' 步 · 预览已停止'
      : sourceEnd ? '原记录已核验到末尾' : '已核验并停在第 ' + frame.step + ' 步');
    show(checkpoint === undefined ? frame : { ...frame, restoredFrom: checkpoint, ...(renderSerial ? { renderSerial } : {}) });
    refreshReplayControls();
  }

  const bind = (id: string, operation: (signal: AbortSignal) => Promise<unknown>) => {
    get<HTMLButtonElement>(id).onclick = async () => {
      if (pending) return;
      const request = { id, abort: new AbortController(), dismiss: false };
      pending = request;
      operations.forEach(button => { button.disabled = true; });
      refreshReplayControls();
      try { await operation(request.abort.signal); }
      catch (error) { label(error instanceof Error ? error.message : String(error)); }
      finally {
        if (pending === request) pending = undefined;
        operations.forEach(button => { button.disabled = false; });
        refreshReplayControls();
        if (request.dismiss) dialog.close();
      }
    };
  };
  get('playtest-toggle').onclick = () => { if (!dialog.open) { refreshReplayControls(); dialog.showModal(); } };
  function dismiss() {
    if (pending && (['playtest-record', 'playtest-view', 'playtest-restore', 'playtest-takeover'].includes(pending.id) || pending.id.startsWith('playtest-replay-'))) {
      // Keep the panel open until the pending operation has settled.
      pending.dismiss = true;
      pending.abort.abort(Error('操作已取消'));
    } else dialog.close();
  }
  get('playtest-close').onclick = dismiss;
  dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
  get('playtest-cancel').onclick = () => {
    pending?.abort.abort(Error('操作已取消'));
    if (!pending?.id.startsWith('playtest-replay-')) continuation?.abort.abort(Error('操作已取消'));
  };
  async function openTemplate(name: string) {
    await closeRun();
    const response = await fetch('./playtest/' + name + '.json');
    if (!response.ok) throw Error('无法读取试玩模板');
    await bindings.newProject(await response.json());
    label('模板已打开。先开始录制，再用方向键移动、空格键跳跃。');
  }
  bind('playtest-template', () => openTemplate('template'));
  bind('playtest-store-template', () => openTemplate('store-template'));
  bind('playtest-record', async signal => {
    label('构建并准备录制…');
    await closeRun();
    let staged: BrowserPlaytestStore | undefined;
    try {
      const run = await bindings.startCurrent(signal);
      const next = listen(run);
      const declaration = await describe(next, signal);
      if (!declaration.controlled)
        throw Error('开始录制需要受控 Store、断言契约与单一的 60 Hz 控制器');
      signal.throwIfAborted();
      const header: PlaytestHeader = {
        ...run.context, contract: declaration.contract, initial: declaration.initial,
        recordingRun: run.identity, sourceRevision: run.sourceRevision,
        buildKey: String(run.compiled.buildKey), artifactId: String(run.compiled.artifactId),
        compiled: run.compiled, packs: [...run.packs.keys()],
        ...(run.manifest ? { artifactSet: { ...run.manifest } } : {}),
      };
      const storage = archive();
      await storage.create(header, run.project);
      staged = storage;
      await storeBuild(storage, run, signal);
      signal.throwIfAborted();
      await next.send('record');
      signal.throwIfAborted();
      const document = await storage.completeBuild(signal);
      staged = undefined;
      update(document, 'original');
      if (session !== next) {
        await storage.finish('original', 'runtime-exited');
        throw Error('录制启动时预览已停止');
      }
      beginRecording('original', 0, next);
    } catch (error) {
      if (staged) await staged.discardBuild().catch(() => {});
      await closeRun();
      throw signal.aborted ? signal.reason : error;
    }
    label('正在录制。关闭面板后试玩，结束时重新打开面板。');
    dialog.close();
  });
  bind('playtest-finish', async () => { await finishRecording(); });
  bind('playtest-export', async signal => {
    await finishRecording();
    const file = await archive().export(signal, (done, total) => label('导出中 ' + Math.floor(done * 100 / total) + '%'));
    const url = URL.createObjectURL(file);
    const button = document.createElement('a');
    button.href = url;
    button.download = 'playtest' + PLAYTEST_EXTENSION;
    button.click();
    setTimeout(() => URL.revokeObjectURL(url), 120_000);
    label('已导出试玩归档');
  });
  bind('playtest-open', async signal => {
    const file = get<HTMLInputElement>('playtest-file').files?.[0];
    if (!file) throw Error('请先选择试玩文件');
    await closeRun();
    update(await archive().open(file, signal, (done, total) => label('导入中 ' + Math.floor(done * 100 / total) + '%')), 'original');
    label('归档已打开');
  });
  const local = get<HTMLSelectElement>('playtest-local');
  async function refreshLocalArchives() {
    const values = await archive().list();
    const selectedId = local.value;
    local.replaceChildren(...values.map(name => new Option(name.slice(1), name)));
    if (values.includes(selectedId)) local.value = selectedId;
    return values.length;
  }
  bind('playtest-recover-list', async () => {
    label(await refreshLocalArchives() ? '请选择本地归档' : '没有本地试玩归档');
  });
  bind('playtest-recover', async () => {
    await closeRun();
    update(await archive().reopen(local.value), 'original');
    label('已打开最后一次提交的数据');
  });
  bind('playtest-remove', async () => {
    const name = local.value;
    if (!name) throw Error('请先选择本地归档');
    if (!window.confirm('删除所选本地归档副本？')) return;
    const isCurrent = summary?.id === name;
    if (isCurrent) await closeRun();
    await archive().remove(name);
    if (isCurrent) {
      update();
      verified = undefined;
    }
    await refreshLocalArchives();
    label('已删除本地归档副本');
  });
  bind('playtest-project', async () => {
    const source = await archive().project();
    if (!source) throw Error('此归档未保存项目源码');
    await closeRun();
    await bindings.newProject(JSON.parse(source));
    label('已打开归档中的项目副本');
  });
  bind('playtest-read', async () => {
    const { id: path } = selected(), step = boundary(true), storage = archive();
    if (!step) { show({ step, ...summary!.header.initial }); return; }
    const [frame] = await storage.frames(path, step, step);
    show({ ...frame, observations: await storage.observations(path, step) });
  });
  bind('playtest-note', async () => {
    const field = get<HTMLInputElement>('playtest-feedback');
    if (!field.value.trim()) throw Error('请先填写反馈');
    await archive().note(selected().id, boundary(), 'feedback', { text: field.value.trim() });
    field.value = '';
    clearReplaySelection();
    label('已保存该帧反馈');
  });
  replayPreview.addEventListener('toggle', () => {
    if (replayPreview.open && downloadUrl) replayPreviewFrame.src = downloadUrl;
    else replayPreviewFrame.removeAttribute('src');
  });
  pathControl.addEventListener('change', () => {
    if (summary) syncStepRange();
    changeStep();
  });
  stepControl.addEventListener('input', () => {
    viewSlider.value = stepControl.value;
    changeStep();
  });
  viewSlider.addEventListener('input', () => {
    stepControl.value = viewSlider.value;
    changeStep();
  });
  function changeStep() {
    clearReplaySelection();
    if (!pending && viewing && stepControl.validity.valid && Number.isSafeInteger(stepControl.valueAsNumber))
      void queueView(viewing, { path: selected().id, step: boundary(true) }).catch(() => {});
  }
  for (const control of [feedbackControl, beforeControl, afterControl]) control.addEventListener('change', () => {
    clearDownload();
    refreshReplayControls();
  });

  function replayReady() {
    if (recording || continuation) throw Error('请先结束录制或继续播放');
    if (!summary) throw Error('请先打开或录制归档');
    return summary;
  }

  async function prepareReplayFile(clip: PlaytestExcerpt, signal: AbortSignal, image?: PlaytestReplayImage) {
    const html = await createPlaytestReplayHtml(clip, image);
    signal.throwIfAborted();
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    downloadUrl = URL.createObjectURL(html);
    preparedClip = clip;
    const { first, last, anchor } = clip.range;
    replaySummary.textContent = '第 ' + first + '–' + last + ' 步 · 反馈第 ' + anchor + ' 步 · ' + clip.feedback.text;
    downloadLink.href = downloadUrl;
    downloadLink.textContent = image ? '下载带图回放 HTML' : '下载回放 HTML';
    downloadLink.hidden = false;
    replayPreview.hidden = false;
    if (replayPreview.open) replayPreviewFrame.src = downloadUrl;
    label(image ? parked?.checkpoint === undefined ? '已附带当前核验步的画面' : '已附带当前恢复步的画面' : '回放页面已准备好');
  }

  async function prepareReplayExcerpt(signal: AbortSignal) {
    const source = replayReady();
    const page = feedbackPage;
    const item = page?.items[feedbackControl.selectedIndex];
    if (!page || !item || page.archiveId !== source.id || page.path !== pathControl.value || page.step !== Number(stepControl.value))
      throw Error('请先选择要导出的反馈');
    const clip = await archive().excerpt(source.id, { path: page.path, feedback: item,
      before: Math.round(beforeControl.valueAsNumber * source.header.contract.tickRate),
      after: Math.round(afterControl.valueAsNumber * source.header.contract.tickRate) }, signal);
    signal.throwIfAborted();
    await prepareReplayFile(clip, signal);
  }

  bind('playtest-replay-open', async signal => {
    const source = replayReady();
    const path = selected().id, step = boundary();
    clearReplaySelection();
    const result = await archive().feedbackAt(source.id, path, step, null, signal);
    signal.throwIfAborted();
    if (!result.items.length) { label('此步没有已保存的反馈'); return; }
    feedbackPage = { archiveId: source.id, path, step, ...result };
    for (const item of result.items) feedbackControl.add(new Option(item.ownerPath + ' · ' + item.text.slice(0, 120)));
    await prepareReplayExcerpt(signal);
  });
  bind('playtest-replay-feedback-more', async signal => {
    const source = replayReady(), page = feedbackPage;
    if (!page?.next || page.archiveId !== source.id) return;
    const { items, next } = await archive().feedbackAt(source.id, page.path, page.step, page.next, signal);
    signal.throwIfAborted();
    page.items.push(...items);
    page.next = next;
    for (const item of items) feedbackControl.add(new Option(item.ownerPath + ' · ' + item.text.slice(0, 120)));
  });
  bind('playtest-replay-prepare', prepareReplayExcerpt);
  bind('playtest-replay-attach', async signal => {
    const clip = preparedClip;
    if (!clip || !readyForImage(clip)) throw Error('请先快进到反馈步');
    const { source, owner, run, step, clock, renderSerial } = pausedSelection();
    label('正在采集当前预览画面…');
    const query = { props: source.header.contract.probes, screenshot: true, maxDimension: 960, timeoutMs: 6000 };
    let capture = await run.probe(query, signal);
    // The preview may still be retiring a just-cancelled screenshot.
    for (let retry = 0; !capture.ok && capture.error.code === 'busy' && retry < 10; retry++) {
      await delay(50);
      signal.throwIfAborted();
      capture = await run.probe(query, signal);
    }
    signal.throwIfAborted();
    if (!capture.ok) throw Error('无法附带画面：' + capture.error.code + '。可继续下载已准备的回放。');
    const probe = capture.result;
    const position = await owner.send('describe');
    if (session !== owner || active !== run || position.mode !== 'parked' || position.step !== step || probe.mode !== 'rendered'
      || probe.releaseId !== source.header.releaseId || probe.run.runId !== run.runId
      || (renderSerial === undefined ? probe.frame.iteration < clock.iteration || probe.frame.renderSerial <= clock.rendersBeforeStep
        : probe.frame.renderSerial < renderSerial))
      throw Error('截图与当前停住的试玩步不匹配');
    await prepareReplayFile(clip, signal, { step, runId: run.runId, iteration: probe.frame.iteration,
      renderSerial: probe.frame.renderSerial, properties: probe.properties, width: probe.image.width,
      height: probe.image.height, png: probe.image.bytes });
  });
  async function checkArchiveRun(source: PlaytestArchiveSummary, owner: PlaytestSession, signal: AbortSignal) {
    const declaration = await describe(owner, signal);
    if (!declaration.controlled || playtestJSON(declaration.contract) !== playtestJSON(source.header.contract)
      || playtestJSON(declaration.initial) !== playtestJSON(source.header.initial))
      throw Error('构建的试玩协议或起点不匹配');
  }
  function queueView(view: NonNullable<typeof viewing>, target: ViewTarget, signal?: AbortSignal) {
    view.target = target;
    return view.drawing ??= (async () => {
      while (viewing === view && view.target) {
        const position = view.target;
        view.target = undefined;
        const state = position.step ? (await archive().frames(position.path, position.step, position.step))[0] : view.initial;
        if (viewing !== view || signal?.aborted) return;
        if (view.target) continue;
        if (!state) throw Error('所选画面缺失');
        const receipt = await view.owner.view(position.step, state.store);
        if (viewing !== view || view.target) continue;
        if (position.path !== pathControl.value || position.step !== stepControl.valueAsNumber) continue;
        label('正在浏览第 ' + position.step + ' 步');
        show({ ...position, renderSerial: receipt.renderSerial, geometryEpoch: receipt.geometryEpoch });
      }
    })().catch(async error => {
      if (viewing === view) {
        await stopPreview();
        label('无法绘制归档画面 · ' + (error instanceof Error ? error.message : String(error)));
      }
      throw error;
    }).finally(() => { view.drawing = undefined; });
  }
  bind('playtest-view', async signal => {
    const item = selected(), source = summary!, step = boundary(true);
    label('正在准备归档画面…');
    try {
      const owner = await runArchive(source.header, signal);
      await checkArchiveRun(source, owner, signal);
      viewing = { owner, initial: source.header.initial };
      dialog.classList.add('playtest-show-frame');
      await queueView(viewing, { path: item.id, step }, signal);
      signal.throwIfAborted();
    } catch (error) {
      await stopPreview();
      throw error;
    }
  });
  async function seekArchive(source: PlaytestArchiveSummary, item: { id: string; through: number }, target: number, signal: AbortSignal) {
    label('正在从起点核验至第 ' + target + ' 步…');
    let run: PlaytestRun | undefined;
    let result: PlaytestSessionEvent;
    const operation = new AbortController();
    try {
      const next = await runArchive(source.header, signal);
      run = active!;
      await checkArchiveRun(source, next, signal);
      const terminal = waitParked(next, AbortSignal.any([operation.signal, signal]));
      await next.prepare(source.header, item.through, target, (first, last) => archive().frames(item.id, first, last), {
        signal, progress: (step, end) => label('已核验 ' + step + ' / ' + end + ' 步'),
      });
      result = await terminal;
    } catch (error) {
      result = { channel: PLAYTEST_CHANNEL, kind: 'unavailable',
        reason: signal.aborted ? 'cancelled' : error instanceof Error ? error.message : String(error) };
    } finally { operation.abort(); }
    await finishReplay(source, item, run, 1, target, 'seek', result, signal);
  }
  bind('playtest-seek', signal => seekArchive(summary!, selected(), boundary(), signal));
  bind('playtest-restore', async signal => {
    const item = selected(), source = summary!, step = boundary();
    const read = (first: number, last: number) => archive().frames(item.id, first, last);
    const [frame] = await read(step, step);
    if (!frame || !validPlaytestCheckpoint(frame))
      return seekArchive(source, item, step, signal);
    label('正在从第 ' + step + ' 步恢复…');
    try {
      const owner = await runArchive(source.header, signal);
      await checkArchiveRun(source, owner, signal);
      let receipt: PlaytestSessionEvent;
      try { receipt = await owner.restore(frame, item.through, read, { signal }); }
      catch {
        signal.throwIfAborted();
        return await seekArchive(source, item, step, signal);
      }
      dialog.classList.add('playtest-show-frame');
      showParked(source, item, frame, false, true, step, receipt.renderSerial);
      try {
        await archive().note(item.id, step, 'checkpoint-restored', {
          run: active?.identity, buildKey: source.header.buildKey, artifactId: source.header.artifactId, releaseId: source.header.releaseId,
          renderSerial: receipt.renderSerial, geometryEpoch: receipt.geometryEpoch,
        });
      } catch (error) {
        if (session === owner) {
          show({ ...frame, restoredFrom: step, renderSerial: receipt.renderSerial, evidenceSaveError: String(error) });
          label(status.textContent + ' · 证据未保存');
        }
      }
    } catch (error) {
      await stopPreview();
      throw error;
    }
  });
  bind('playtest-resume', async () => {
    const { path, step, source, owner, run, checkpoint } = pausedSelection();
    const item = source.paths.find(timeline => timeline.id === path)!;
    if (step >= item.through) throw Error('已到录制末尾');
    const abort = new AbortController();
    const terminal = waitParked(owner, abort.signal);
    const done = (async () => {
      let result: PlaytestSessionEvent;
      try {
        await owner.send('resume');
        result = await terminal;
      } catch (error) {
        result = { channel: PLAYTEST_CHANNEL, kind: 'unavailable', reason: String(error) };
      } finally { abort.abort(); }
      await finishReplay(source, item, run, step + 1, item.through, 'resume', result, undefined, checkpoint);
    })();
    continuation = { abort, done };
    void done.catch(error => label(String(error))).finally(() => {
      if (continuation?.done === done) continuation = undefined;
      refreshReplayControls();
    });
    parked = undefined;
    label('正在继续原输入');
    dialog.close();
  });
  bind('playtest-takeover', async signal => {
    const { path, step, owner, run } = pausedSelection();
    const id = 'branch-' + crypto.randomUUID().slice(0, 8);
    update(await archive().fork(id, path, step), id);
    const current = beginRecording(id, step, owner);
    try {
      signal.throwIfAborted();
      await owner.send('takeover');
      signal.throwIfAborted();
    } catch {
      try { if (active === run) await stopPreview(); }
      finally { await current.end(signal.aborted ? 'takeover-cancelled' : 'takeover-unconfirmed'); }
      return;
    }
    parked = undefined;
    label('分支已就绪。聚焦游戏，按新的方向键或空格键接管。');
    dialog.close();
  });
  bind('playtest-compare', async signal => {
    const item = selected(), source = summary!;
    if (!verified || verified.id !== source.id || verified.path !== item.id || verified.through !== item.through)
      throw Error('请先把原构建核验到所选路径末尾');
    const assertion = get<HTMLInputElement>('playtest-assertion').value.trim();
    if (source.header.contract.assertions[assertion] !== 'target')
      throw Error('请输入已声明的候选目标断言');
    const preserveThrough = Number(get<HTMLInputElement>('playtest-preserve-through').value);
    if (!Number.isSafeInteger(preserveThrough) || preserveThrough < 0 || preserveThrough > item.through) throw Error('保持不变的步数超出源记录');
    await closeRun();
    label('正在构建和验证候选…');
    const candidate = await bindings.startCurrent(signal);
    const owner = listen(candidate);
    const expected = new Map<number, PlaytestFrame>();
    let firstDifference: number | null = null;
    let firstDifferenceFields: string[] = [];
    let firstAssertionMismatch: { step: number; names: string[]; values: Record<string, { expected: unknown; actual: unknown }> } | null = null;
    let through = 0;
    let last: PlaytestFrame | undefined;
    let gap = false;
    const unbind = owner.subscribe(event => {
      if (event.kind !== 'frame' || !event.frame) return;
      const current = event.frame;
      const original = expected.get(current.step);
      if (!original || current.step !== through + 1) { gap = true; return; }
      through = current.step;
      if (firstDifference === null) {
        firstDifferenceFields = playtestDifferences(original, current);
        if (firstDifferenceFields.length) firstDifference = through;
      }
      if (!firstAssertionMismatch) {
        const names = Object.keys(original.assertions).filter(name => name !== assertion && original.assertions[name] !== current.assertions[name]);
        if (names.length) firstAssertionMismatch = {
          step: through, names,
          values: Object.fromEntries(names.map(name => [name, { expected: original.assertions[name], actual: current.assertions[name] }])),
        };
      }
      expected.delete(through);
      last = current;
    });
    const operation = new AbortController();
    const operationSignal = AbortSignal.any([signal, operation.signal]);
    let outcome: 'verified' | 'mismatch' | 'insufficient-evidence' = 'insufficient-evidence';
    let reason: string | undefined;
    try {
      const declaration = await describe(owner, operationSignal);
      if (!declaration.controlled || !compatiblePlaytestCandidate(source.header.contract, declaration.contract))
        throw Error('候选输入或断言契约不兼容');
      const terminal = waitParked(owner, operationSignal);
      await owner.prepare(source.header, item.through, item.through, async (first, end) => {
        const frames = await archive().frames(item.id, first, end);
        for (const frame of frames) expected.set(frame.step, frame);
        return frames;
      }, { candidate: true, signal: operationSignal, progress: (step, end) => label('正验证候选第 ' + step + ' / ' + end + ' 步') });
      const result = await terminal;
      if (result.kind !== 'parked') throw terminalError(result);
      if (gap || through !== item.through || !last || result.step !== through) throw Error('候选回执不连续');
      outcome = last.assertions[assertion] === true && !firstAssertionMismatch && (firstDifference === null || firstDifference > preserveThrough)
        ? 'verified' : 'mismatch';
    } catch (error) {
      reason = signal.aborted ? 'cancelled' : error instanceof Error ? error.message : String(error);
    } finally { operation.abort(); unbind(); }
    if (outcome === 'insufficient-evidence') await closeRun();
    const report = {
      sourceTimelineSha256: null as string | null,
      buildKey: candidate.compiled.buildKey, artifactId: candidate.compiled.artifactId,
      releaseId: candidate.context.releaseId, runId: candidate.runId, run: candidate.identity, through,
      outcome, assertion, passed: outcome === 'verified', preserveThrough, firstDifference, firstDifferenceFields, firstAssertionMismatch,
      candidateAssertions: last?.assertions ?? null, ...(reason ? { reason } : {}),
    };
    let evidenceSaveError: string | undefined;
    try {
      const storage = archive();
      report.sourceTimelineSha256 = await storage.timelineDigest(item.id, item.through);
      await storage.note(item.id, through, 'candidate-result', report);
    } catch (error) {
      evidenceSaveError = String(error);
    }
    show({ ...report, evidenceSaveError });
    const outcomeLabel = outcome === 'verified' ? '候选验证通过' : outcome === 'mismatch' ? '候选验证未通过' : '候选证据不足 · ' + reason;
    label(outcomeLabel + (evidenceSaveError ? ' · 证据未保存' : ''));
  });
  refreshReplayControls();
}
