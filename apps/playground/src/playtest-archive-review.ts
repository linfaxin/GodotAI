import type { PlaytestFeedback, PlaytestFrameTarget, PlaytestHeader } from '@godot-js/engine/playtest/archive';
import type { BrowserPlaytestStore, PlaytestArchiveBuild, PlaytestArchiveOpenResult,
  PlaytestArchiveSelection, PlaytestArchiveSummary } from '@godot-js/engine/playtest/browser-store';
import type { PlayerViewer } from './playtest-player-review';
import { MAX_PLAYTEST_STEPS } from '@godot-js/engine/playtest/game';
import { canContinueArchive, continuePlayerArchive, type OpenContinuation } from './playtest-player-continuation';
import { createViewTimeline, pagedDueStep, viewTimeMs } from './workbench/playtest-view-timeline.ts';

type Release = {
  build: PlaytestArchiveBuild;
  openCapture?: OpenContinuation;
  openViewer(header: PlaytestHeader): Promise<PlayerViewer | undefined>;
};
type Draw = PlaytestFrameTarget & { timeMs: number; feedback: PlaytestFeedback[]; next: number | null };

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (name: string) => element<HTMLButtonElement>('archive-' + name);
const input = (name: string) => element<HTMLInputElement>('archive-' + name);

function requestedPosition(): PlaytestArchiveSelection | undefined {
  const timeline = input('timeline').value.trim();
  const field = input('target-step');
  const step = field.value ? field.valueAsNumber : undefined;
  const frameId = input('frame-id').value.trim() || undefined;
  const feedbackId = input('feedback-id').value.trim() || undefined;
  const recordingRunId = input('run-id').value.trim() || undefined;
  if (!field.validity.valid || step !== undefined && !Number.isSafeInteger(step)) throw Error('请输入非负整数步数');
  if (!timeline) {
    if (step !== undefined || frameId || feedbackId || recordingRunId) throw Error('请填写目标所在的时间线 ID');
    return;
  }
  return { timeline, step, frameId, feedbackId, recordingRunId };
}

// The archive reader and the recording UI must not hold the same OPFS pool concurrently.
export function setupArchiveReview(openStore: () => BrowserPlaytestStore, readRelease: (signal: AbortSignal) => Promise<Release>) {
  const home = element('player-home'), panel = element('archive-review'), viewport = element('viewport');
  const controls = element<HTMLFieldSetElement>('archive-controls'), status = element('archive-status');
  const copies = element<HTMLSelectElement>('archive-copy'), route = element<HTMLSelectElement>('archive-route');
  const file = input('file'), slider = input('step'), rate = element<HTMLSelectElement>('archive-rate');
  const detail = element('archive-detail'), playback = element('archive-playback'), documentInfo = element('archive-document');
  const previous = button('previous'), next = button('next'), play = button('play'), preview = button('preview');
  const resume = button('continue'), finish = button('finish'), download = button('export');
  const feedbackText = element('archive-feedback'), more = button('more');
  const message = (text: string, error = false) => {
    status.textContent = text;
    status.toggleAttribute('data-error', error);
  };

  button('open').onclick = () => {
    home.hidden = true;
    panel.hidden = false;
    viewport.inert = true;
    viewport.hidden = documentInfo.hidden = detail.hidden = element('archive-continuation-hint').hidden = true;
    controls.disabled = button('exit').disabled = false;
    finish.hidden = true;
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let store: BrowserPlaytestStore | undefined, release: Release | undefined;
    let current: PlaytestArchiveSummary | undefined, viewer: PlayerViewer | undefined;
    let timeline: ReturnType<typeof createViewTimeline<Draw>> | undefined, reading: AbortController | undefined;
    let visible: Draw | undefined;
    function stopReading() {
      reading?.abort();
      void timeline?.dispose();
      timeline = visible = undefined;
      detail.hidden = playback.hidden = true;
    }
    async function closeViewer() {
      const old = viewer;
      viewer = undefined;
      viewport.hidden = true;
      await old?.close().catch(() => {});
    }
    function exit() {
      lifetime.abort();
      stopReading();
      store?.close();
      void closeViewer();
      panel.hidden = true;
      home.hidden = false;
      file.value = '';
    }
    button('exit').onclick = exit;
    window.addEventListener('pagehide', exit, { signal });

    async function run(operation: () => Promise<void>) {
      if (controls.disabled || signal.aborted) return;
      controls.disabled = more.disabled = true;
      try {
        await timeline?.pause();
        signal.throwIfAborted();
        await operation();
      } catch (error) {
        if (signal.aborted) return;
        const text = error instanceof Error ? error.message : String(error);
        if (store && !store.available) {
          stopReading();
          documentInfo.hidden = true;
          void closeViewer();
        }
        message(/createSyncAccessHandle|Access Handle|NoModificationAllowedError/.test(text)
          ? '归档目录正被占用。请关闭同一网站的其他回看或录制页面，再刷新列表并打开副本。' : text, true);
      } finally {
        if (!signal.aborted) controls.disabled = more.disabled = false;
      }
    }

    function useStore() {
      if (!store?.available) store = openStore();
      return store;
    }

    function setCopies(names: string[], selected: string) {
      copies.replaceChildren(...names.map(name => new Option(name.slice(1), name)));
      if (names.includes(selected)) copies.value = selected;
      button('reopen').disabled = !names.length;
    }
    async function refresh() {
      const names = await useStore().list();
      signal.throwIfAborted();
      setCopies(names, copies.value);
      message(names.length ? '本机共 ' + names.length + ' 份副本。请选择与当前游戏构建匹配的归档。' : '请选择完整的 .godotrecord 文件。');
    }

    function showFeedback(draw: Draw) {
      feedbackText.textContent = draw.feedback.map(item => item.text).join('\n\n') || '无反馈';
      more.hidden = draw.next === null;
    }
    more.onclick = () => run(async () => {
      const draw = visible;
      if (!draw || draw.next === null) return;
      const page = await store!.feedbackAt(current!.id, draw.timeline, draw.step, draw.next, signal, draw.frameId);
      if (signal.aborted || visible !== draw) return;
      draw.feedback = page.items;
      draw.next = page.next;
      showFeedback(draw);
    });

    async function showRoute(summary: PlaytestArchiveSummary, target: PlaytestFrameTarget, selected?: PlaytestFeedback) {
      const { timeline: path } = target;
      const branch = summary.paths.find(p => p.id === path)!;
      const first = Math.max(summary.header.derivedFrom?.first ?? 0, branch.visibleStart ?? branch.retainedFrom ?? summary.retainedFrom ?? 0);
      const last = branch.through, { tickRate } = summary.header.contract;
      const db = store!, expectedArchiveId = summary.id;
      stopReading();
      reading = new AbortController();
      const active = reading.signal;
      route.value = path;
      playback.hidden = false;
      preview.disabled = !!viewer || summary.header.contract.checkpointVersion !== 1;
      element('archive-continuation-hint').hidden = resume.hidden = download.hidden = !release?.openCapture || !canContinueArchive(summary, target);
      resume.disabled = download.disabled = true;
      Object.assign(slider, { min: String(first), max: String(last), disabled: first === last });
      const anchor = { step: target.step, frameId: target.frameId };
      timeline = createViewTimeline<Draw>({
        first, last, tickRate,
        dueStep: pagedDueStep(last, async (from, through, pageSignal) => {
          const frames = await db.frames(path, from, through, { expectedArchiveId, anchor, signal: pageSignal });
          return frames.map(frame => viewTimeMs(frame, tickRate));
        }),
        async draw({ step, frameId }) {
          const position = step === target.step && frameId === target.frameId ? target
            : await db.frameTarget(expectedArchiveId, { timeline: path, step, frameId }, active);
          const page = await db.feedbackAt(expectedArchiveId, path, step, null, active, position.frameId);
          active.throwIfAborted();
          if (viewer) {
            try { await viewer.session.view(step, position.frame.store, position.frame.native); }
            catch (error) {
              active.throwIfAborted();
              await closeViewer();
              active.throwIfAborted();
              preview.disabled = false;
              message('原画面不可用，仍可浏览状态和反馈。' + String(error), true);
            }
          }
          const feedback = page.items;
          if (selected && selected.step === step && !feedback.some(item => item.id === selected.id))
            feedback.unshift(selected);
          return { ...position, timeMs: step ? viewTimeMs(position.frame, tickRate) : 0, feedback, next: page.next };
        },
        changed(state) {
          if (active.aborted) return;
          const settled = !state.playing && (state.status === 'paused' || state.status === 'ended')
            && state.visible?.step === state.target.step && !!state.visible.frameId;
          download.disabled = !settled;
          resume.disabled = !settled || !state.visible || state.visible.step >= MAX_PLAYTEST_STEPS || !canContinueArchive(summary, state.visible);
          slider.value = String(state.target.step);
          previous.disabled = state.target.step === first;
          next.disabled = state.target.step === last;
          play.disabled = first === last;
          play.textContent = state.playing ? '暂停' : '播放';
          if (state.status === 'failed') message('无法读取归档画面。' + String(state.error), true);
          const draw = state.visible;
          if (!draw || visible === draw) return;
          visible = draw;
          detail.hidden = false;
          element('archive-position').textContent = '第 ' + draw.step + ' / ' + last + ' 步 · ' + (draw.timeMs / 1000).toFixed(3) + ' 秒';
          element('archive-state').textContent = JSON.stringify({ frameId: draw.frameId, ...draw.frame }, null, 2);
          showFeedback(draw);
        },
      });
      timeline.setRate(Number(rate.value));
      await timeline.seek(target.step, target.frameId);
    }

    async function open(importFile: boolean) {
      const selected = requestedPosition();
      const source = file.files?.[0];
      if (importFile && !source) throw Error('请先选择要导入的完整归档');
      if (!importFile && !copies.value) throw Error('请选择本机副本');
      message('正在校验归档与游戏构建…');
      release ??= await readRelease(signal);
      signal.throwIfAborted();
      const db = useStore();
      const result: PlaytestArchiveOpenResult = importFile
        ? await db.openFullArchive(source!, signal, undefined, release.build, selected)
        : await db.reopenFullArchive(copies.value, release.build, selected, signal);
      signal.throwIfAborted();
      // Until this receipt arrives an invalid request must leave the previous view usable.
      stopReading();
      await closeViewer();
      signal.throwIfAborted();
      current = result.summary;
      const summary = current;
      if (importFile) file.value = '';
      const names = Array.from(copies.options, option => option.value);
      if (!names.includes(summary.id)) names.push(summary.id);
      setCopies(names, summary.id);
      element('archive-current').textContent = '正在查看 ' + summary.id.slice(1) + ' · 录制 ' + summary.header.recordingRun.runId;
      documentInfo.hidden = false;
      setRoutes(summary);
      if (!result.target) {
        route.selectedIndex = -1;
        message('当前时间线已失效。请选择要浏览的时间线。', true);
        return;
      }
      message('已打开本机副本。');
      await showRoute(summary, result.target, result.feedback);
    }

    function setRoutes(summary: PlaytestArchiveSummary) {
      route.replaceChildren(...summary.paths.map(p => new Option(p.label ? p.label + ' (' + p.id + ')' : p.id, p.id)));
    }

    download.onclick = () => run(async () => {
      if (!current || !visible?.frameId || !release?.openCapture) return;
      const { timeline, step, frameId } = visible;
      const { file } = await useStore().exportSnapshot(current.id, { timeline, step, frameId }, signal);
      signal.throwIfAborted();
      const link = document.createElement('a');
      link.download = 'playtest-' + timeline + '-' + step + '.godotrecord';
      link.href = URL.createObjectURL(file);
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      message('已导出完整副本，包含所有时间线。');
    });

    resume.onclick = () => run(async () => {
      if (!visible || !current || !release?.openCapture || !canContinueArchive(current, visible)) return;
      const source = current, target = visible;
      const leave = button('exit');
      try {
        await closeViewer();
        signal.throwIfAborted();
        preview.disabled = false;
        message('正在核验原始构建和目标帧…');
        finish.textContent = '取消续玩';
        const branch = await continuePlayerArchive(useStore, source, target, release.openCapture, signal, step => {
          if (signal.aborted) return;
          finish.textContent = '结束续玩并回看';
          message('正在录制新分支，已保存至第 ' + step + ' 步。');
        });
        signal.throwIfAborted();
        leave.disabled = true;
        viewport.inert = false;
        finish.hidden = finish.disabled = false;
        finish.onclick = async () => {
          finish.disabled = true;
          try { await branch.finish(); }
          catch (error) { if (!signal.aborted) { finish.disabled = false; message(String(error), true); } }
        };
        message('点击游戏并操作即可建立分支。输入前可取消。');
        const result = await branch.result;
        signal.throwIfAborted();
        const active = store?.available;
        const db = useStore();
        const summary = active ? await db.summary() : (await db.reopenFullArchive(source.id, release.build, undefined, signal)).summary;
        if (!summary || summary.id !== source.id) throw Error('工作副本已切换，请重开后核对实际保存范围。');
        const saved = summary.paths.find(item => item.id === branch.path);
        const position = saved ? { timeline: saved.id, step: saved.through }
          : { timeline: target.timeline, step: target.step, frameId: target.frameId };
        const draw = await db.frameTarget(summary.id, position, signal);
        signal.throwIfAborted();
        current = summary;
        setRoutes(summary);
        await showRoute(summary, draw);
        const complete = result.reason === 'complete' && result.acceptedThrough === result.publishedThrough
          && result.confirmedThrough === (saved?.through ?? target.step) && !result.finalizationError;
        if (!complete) message('续玩已停止，' + (saved ? '副本留有分支至第 ' + saved.through + ' 步' : '未发现新分支')
          + '。请核对后再继续。' + (result.error ?? result.reason), true);
        else message(saved ? '新分支已保存，可切换时间线或导出完整副本。' : '已取消续玩，未建立分支。');
      } finally {
        if (!signal.aborted) {
          viewport.inert = true;
          viewport.hidden = finish.hidden = true;
          finish.onclick = null;
          leave.disabled = false;
        }
      }
    });

    route.onchange = () => run(async () => {
      const path = current!.paths.find(p => p.id === route.value)!;
      const target = await store!.frameTarget(current!.id, { timeline: path.id, step: path.through }, signal);
      signal.throwIfAborted();
      message('正在只读浏览。');
      await showRoute(current!, target);
    });
    preview.onclick = () => run(async () => {
      if (!visible || !release || !current) return;
      try {
        const opened = await release.openViewer(current.header);
        if (signal.aborted) { await opened?.close(); return; }
        if (!opened) throw Error('此归档不支持原画面');
        viewer = opened;
        viewport.hidden = false;
        preview.disabled = true;
        message('正在只读浏览原画面。');
        await timeline!.seek(visible.step, visible.frameId);
      } catch (error) {
        if (signal.aborted) return;
        viewport.hidden = true;
        message('原画面不可用，仍可浏览状态和反馈。' + String(error), true);
      }
    });
    previous.onclick = () => void timeline?.step(-1);
    next.onclick = () => void timeline?.step(1);
    play.onclick = () => { if (play.textContent === '暂停') void timeline?.pause(); else timeline?.play(); };
    button('stop').onclick = () => void timeline?.stop();
    slider.oninput = () => void timeline?.seek(slider.valueAsNumber);
    rate.onchange = () => timeline?.setRate(Number(rate.value));
    button('import').onclick = () => run(() => open(true));
    button('reopen').onclick = () => run(() => open(false));
    button('refresh').onclick = () => run(refresh);
    void run(refresh);
  };
}
