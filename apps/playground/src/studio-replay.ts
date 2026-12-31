import { playtestJSON } from '@godot-js/engine/playtest/game';
import { readPlaytestBaseline } from './playtest-preview-context';
import { startPreview } from './studio-preview';
import type { recordingEvidence, StudioMark } from './studio-archive';
import { createViewTimeline, lastDueStep, pagedDueStep, viewTimeMs } from './workbench/playtest-view-timeline';

// Browsing never starts input playback or writes to the parked simulation.
export async function startStudioReplay(container: HTMLElement, playerBase: string,
  archive: ReturnType<typeof recordingEvidence>, mark: StudioMark, signal: AbortSignal, through?: number) {
  const { header, last: available } = await archive.replaySource(mark);
  const last = through === undefined ? available : Math.min(through, available);
  if (mark.step > last) throw Error('标记超出已送达范围');
  const { tickRate, inputFrames, variableDelta, checkpointVersion } = header.contract;
  if (checkpointVersion !== 1) throw Error('此版本不支持按状态绘制回放');
  signal.throwIfAborted();
  const run = await startPreview(container, playerBase, undefined, { signal });
  try {
    const { buildKey, artifactId, releaseId } = run.identity;
    if (buildKey !== header.buildKey || artifactId !== header.artifactId || releaseId !== header.releaseId)
      throw Error('回放版本与原录制不符');
    const base = await readPlaytestBaseline(run.session, signal, false, header.initial.storage, { mode: 'park', header });
    if (!base.controlled || playtestJSON(base.initial) !== playtestJSON(header.initial) ||
        playtestJSON(base.contract) !== playtestJSON(header.contract)) throw Error('初始状态或玩法合同与录制不符');

    const due = inputFrames || variableDelta ? pagedDueStep(last, async (first, end, abort) =>
      (await archive.readTimes(first, end, abort)).map(f => viewTimeMs(f, tickRate)))
      : (from: number, time: number) => lastDueStep(from, last, time, step => viewTimeMs({ step }, tickRate));
    async function window(step: number) {
      const frame = await archive.readFrame({ ...mark, step, frameId: undefined });
      const time = viewTimeMs(frame, tickRate);
      const before = time <= 3000 ? 0 : await due(0, time - 3000, signal);
      const after = await due(step, time + 1000, signal);
      return { before, after };
    }
    let until = last;
    const timeline = createViewTimeline({
      first: 0, last, tickRate,
      async dueStep(from, ms, abort) { return Math.min(until, await due(from, ms, abort)); },
      async draw({ step, frameId }) {
        const frame = await archive.readFrame({ ...mark, step, frameId });
        signal.throwIfAborted();
        await run.session.view(step, frame.store, frame.native);
        signal.throwIfAborted();
        return { step, frameId: frame.frameId, timeMs: viewTimeMs(frame, tickRate) };
      },
      changed(state) {
        if (state.playing && until < last && state.visible?.step === until) timeline.pause();
      },
    });
    return {
      last, window, timeline,
      play(through = last) { until = through; timeline.play(); },
      async close() {
        const pending = timeline.dispose();
        await run.close();
        await pending;
      },
    };
  } catch (error) {
    await run.close();
    throw error;
  }
}
