import type { BrowserPlaytestStore } from '@godot-js/engine/playtest/browser-store';
import type { PlaytestRecordingResult } from '@godot-js/engine/playtest/recording';
import type { PlaytestSession } from '@godot-js/engine/playtest/session';
import { createViewTimeline, viewTimeMs } from './workbench/playtest-view-timeline.ts';

export function canSubmitRecording(result: PlaytestRecordingResult, stoppedAt?: number) {
  return (result.reason === 'complete' || result.reason === 'step-capacity' || result.reason === 'input-capacity')
    && !result.finalizationError && result.committedThrough > 0 && result.committedThrough === result.acceptedThrough
    && (stoppedAt === undefined || result.committedThrough === stoppedAt);
}

export type PlayerSelection = { step: number; frameId: string };
export interface PlayerViewer { session: PlaytestSession; close(): Promise<void> }

/** Once stopped the capture is immutable. Never attach a note to a thumb position still awaiting a draw. */
export async function reviewPlayerRecording(store: BrowserPlaytestStore, archiveId: string, last: number,
  openViewer: () => Promise<PlayerViewer | undefined>, selected: (position?: PlayerSelection) => void) {
  const slider = document.querySelector<HTMLInputElement>('#player-review-step')!;
  const previous = document.querySelector<HTMLButtonElement>('#player-previous')!;
  const next = document.querySelector<HTMLButtonElement>('#player-next')!;
  const position = document.getElementById('player-position')!;
  const status = document.getElementById('status')!;
  const viewport = document.getElementById('viewport')!;
  const summary = await store.summary();
  const original = summary.paths.find(path => path.id === 'original');
  if (summary.id !== archiveId || original?.through !== last) throw Error('录制结束位置与归档不一致');
  const first = Math.max(1, original.visibleStart ?? original.retainedFrom ?? summary.retainedFrom ?? 0);
  const { tickRate } = summary.header.contract;
  let viewer = await openViewer().catch(() => undefined);
  viewport.hidden = !viewer;
  Object.assign(slider, { min: String(first), max: String(last), value: String(last) });
  document.getElementById('player-review')!.hidden = false;
  type Draw = PlayerSelection & { timeMs: number; store: unknown; renderSerial?: number; geometryEpoch?: number };
  const timeline = createViewTimeline<Draw>({
    first, last, tickRate, dueStep: from => from,
    async draw({ step }) {
      const { frame, frameId } = await store.frameTarget(archiveId, { timeline: 'original', step });
      if (!frameId) throw Error('所选帧缺少稳定 ID');
      let receipt;
      if (viewer) {
        try { receipt = await viewer.session.view(step, frame.store, frame.native); }
        catch {
          viewport.hidden = true;
          await viewer.close().catch(() => {});
          viewer = undefined;
        }
      }
      return { step, frameId, timeMs: viewTimeMs(frame, tickRate), store: frame.store,
        renderSerial: receipt?.renderSerial, geometryEpoch: receipt?.geometryEpoch };
    },
    changed({ target, status: state, visible, error }) {
      slider.value = String(target.step);
      previous.disabled = target.step === first;
      next.disabled = target.step === last;
      if (!visible || visible.step !== target.step || state !== 'paused' && state !== 'ended') {
        selected();
        position.textContent = state === 'failed' ? '定位失败，请重新选帧。' + String(error) : '正在定位第 ' + target.step + ' 步';
        return;
      }
      const { frameId, step, timeMs, renderSerial, geometryEpoch } = visible;
      position.textContent = '第 ' + step + ' / ' + last + ' 步 · ' + (timeMs / 1000).toFixed(3) + ' 秒';
      Object.assign(position.dataset, { step: String(step), frameId, renderSerial: String(renderSerial ?? ''), geometryEpoch: String(geometryEpoch ?? '') });
      document.getElementById('player-review-store')!.textContent = JSON.stringify(visible.store, null, 2);
      status.textContent = viewer ? '已绘制选中帧，反馈将绑定到这一步。' : '原画面不可用，当前仅显示录制的 Store 数据。';
      selected({ step, frameId });
    },
  });
  previous.onclick = () => timeline.step(-1);
  next.onclick = () => timeline.step(1);
  slider.oninput = () => timeline.seek(slider.valueAsNumber);
  await timeline.seek(last);
  return async () => { await timeline.dispose(); await viewer?.close(); };
}
