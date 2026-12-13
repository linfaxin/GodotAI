/** These pure functions are also embedded in the offline HTML player. Keep them self-contained. */
export function viewTimeMs(frame: { step: number; simulationStep?: number; simulationTimeMs?: number }, tickRate: number) {
  const time = frame.simulationTimeMs ?? (frame.simulationStep ?? frame.step) * (1000 / tickRate);
  if (!Number.isFinite(time) || time < 0) throw Error('无效的录制时间');
  return time;
}

/** Only playback uses time. An exact selection may be any member of a run of simultaneous frames. */
export function lastDueStep(from: number, through: number, due: number, timeAt: (step: number) => number) {
  let low = from, high = through;
  while (low < high) {
    const mid = low + Math.ceil((high - low) / 2);
    if (timeAt(mid) <= due + 1e-9) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** Cache a small window of timestamps only. Long input bursts are sought by time without scanning every frame. */
export function pagedDueStep(last: number, read: (from: number, to: number, signal: AbortSignal) => Promise<number[]>) {
  let page: { start: number; times: number[] } | undefined;
  return async (from: number, due: number, signal: AbortSignal) => {
    if (from >= last) return last;
    if (!page || from + 1 < page.start || from + 1 >= page.start + page.times.length) {
      const start = from + 1, end = Math.min(last, from + 16);
      const times = await read(start, end, signal);
      signal.throwIfAborted();
      if (times.length !== end - start + 1) throw Error('归档时间信息不完整');
      page = { start, times };
    }
    const { start, times } = page;
    const end = start + times.length - 1;
    let low = lastDueStep(from, end, due, step => times[step - start]);
    if (low < end || end === last) return low;
    const dueAt = async (step: number) => {
      const [time] = await read(step, step, signal);
      signal.throwIfAborted();
      if (!Number.isFinite(time)) throw Error('归档时间信息不完整');
      return time <= due + 1e-9;
    };
    if (!await dueAt(low + 1)) return low;
    low++;
    let high = last;
    while (low < high) {
      const mid = low + Math.ceil((high - low) / 2);
      if (await dueAt(mid)) low = mid;
      else high = mid - 1;
    }
    return low;
  };
}

export type ViewPosition = { step: number; frameId?: string };
export type ViewReceipt = ViewPosition & { timeMs: number };
export type ViewState<T extends ViewReceipt> = {
  status: 'seeking' | 'playing' | 'pausing' | 'paused' | 'ended' | 'failed';
  target: ViewPosition;
  visible?: T;
  error?: unknown;
  rate: number;
  playing: boolean;
};

export function createViewTimeline<T extends ViewReceipt>(options: {
  first: number; last: number; tickRate: number;
  dueStep: (from: number, time: number, signal: AbortSignal) => number | Promise<number>;
  draw: (target: ViewPosition) => Promise<T>;
  changed: (state: ViewState<T>) => void;
}) {
  const { first, last, tickRate } = options;
  let intent = 0;
  let clockVersion = 0;
  let target: ViewPosition = { step: first }, visible: T | undefined;
  let status: ViewState<T>['status'] = 'paused';
  let disposed = false, playing = false, rate = 1;
  let timer: ReturnType<typeof setInterval> | undefined;
  let wall = 0, game = 0;
  let playback: AbortController | undefined;
  let pending: ViewPosition | undefined;
  const ordered: ViewPosition[] = [];
  let orderedTail = false;
  const observers = new Set<(state: ViewState<T>) => void>();
  let painting = false;
  let running: Promise<void> | undefined;
  let error: unknown;

  const now = () => performance.now();
  const time = (at: number) => game + Math.max(0, at - wall) * rate;
  const snapshot = () => ({ target, visible, status, playing, rate, error });
  let publication = 0;
  const publish = () => {
    if (disposed) return;
    const id = ++publication;
    const state = snapshot();
    options.changed(state);
    for (const listener of observers) {
      if (disposed || id !== publication) break;
      try { listener(state); } catch { /* A subscriber cannot undo an admitted draw. */ }
    }
  };
  function subscribe(listener: (state: ViewState<T>) => void) {
    if (disposed) throw Error('回放已结束');
    observers.add(listener);
    try { listener(snapshot()); }
    catch (error) { observers.delete(listener); throw error; }
    return () => { observers.delete(listener); };
  }
  function halt() {
    playback?.abort();
    playback = undefined;
    playing = false;
    clearInterval(timer);
    timer = undefined;
  }
  function fail(reason: unknown) {
    if (disposed) return;
    halt();
    pending = undefined;
    ordered.length = 0;
    status = 'failed';
    error = reason;
    publish();
  }
  function start() {
    if (!visible || !playing || pending || painting || timer !== undefined || disposed) return;
    game = visible.timeMs;
    wall = now();
    const { signal } = playback = new AbortController();
    let reading = false;
    timer = setInterval(async () => {
      if (rate === 0 || reading || running || signal.aborted || !visible) return;
      reading = true;
      try {
        const due = time(now());
        if (visible.step === last && due > visible.timeMs) {
          halt();
          status = 'ended';
          publish();
          return;
        }
        const version = clockVersion;
        const step = await options.dueStep(visible.step, due, signal);
        if (version !== clockVersion) return;
        if (disposed || signal.aborted || step <= visible.step) return;
        // No new automatic request while a draw is in flight. The next tick catches up.
        target = pending = { step: Math.min(last, step) };
        schedule();
        publish();
      } catch (reason) {
        if (!signal.aborted) fail(reason);
      } finally { reading = false; }
    }, Math.min(1000 / tickRate, 16));
  }
  async function drain() {
    while (pending && !disposed) {
      const next = ordered.shift();
      const request = next ?? pending;
      if (!next) {
        pending = undefined;
        orderedTail = false;
      }
      painting = true;
      const receipt = await options.draw(request).finally(() => { painting = false; });
      if (disposed) return;
      if (receipt.step !== request.step || request.frameId !== undefined && request.frameId !== receipt.frameId
        || !Number.isFinite(receipt.timeMs)) throw Error('绘制回执与所选帧不符');
      visible = receipt;
      // Report intermediate paints even during continuous dragging. Only the final one is actionable.
      if (!pending) {
        if (playing && receipt.step === last && time(now()) > receipt.timeMs) {
          halt();
          status = 'ended';
        } else {
          status = playing ? 'playing' : 'paused';
        }
      }
      publish();
      start();
    }
  }
  function schedule(): Promise<void> {
    // Fold synchronous input bursts before starting a read, then finish each admitted read + paint.
    return running ??= Promise.resolve().then(drain).catch(fail).finally(() => {
      running = undefined;
      if (pending && !disposed) return schedule();
    });
  }
  function enqueue(step: number, frameId?: string, relative = false) {
    if (!Number.isSafeInteger(step)) throw Error('无效的录制步');
    if (disposed) throw Error('回放已结束');
    if (frameId !== undefined && (!frameId || step < first || step > last)) throw Error('所选帧不在路径上');
    if (pending && (relative || orderedTail || pending.frameId !== undefined || frameId !== undefined)) {
      if (ordered.length >= 256) throw Error('待处理的逐帧操作过多');
      ordered.push(pending);
    }
    orderedTail = relative;
    intent++;
    halt();
    error = undefined;
    target = pending = { step: Math.max(first, Math.min(last, step)), frameId };
    status = 'seeking';
    const ready = schedule();
    publish();
    return ready;
  }
  function seek(step: number, frameId?: string) { return enqueue(step, frameId); }
  function pause() {
    intent++;
    if (!playing) return running;
    halt();
    status = pending || painting ? 'pausing' : 'paused';
    publish();
    return running;
  }
  function play() {
    if (disposed || first === last || playing || status === 'failed') return;
    if (target.step === last) {
      const replay = intent + 1;
      seek(first);
      if (intent !== replay || disposed) return;
    }
    playing = true;
    if (!pending && !painting) {
      status = 'playing';
    }
    publish();
    start();
  }
  function setRate(next: number) {
    if (timer !== undefined && visible) {
      game = visible.timeMs;
      wall = now();
      clockVersion++;
    }
    rate = Number.isFinite(next) && next >= 0 ? next : 1;
    publish();
  }
  return {
    seek, subscribe, step(delta: number) {
      delta = Math.trunc(delta);
      if (!Number.isFinite(delta) || !delta) throw Error('无效的相对步数');
      delta = Math.min(last - target.step, Math.max(first - target.step, delta));
      return enqueue(target.step + delta, undefined, true);
    },
    play, pause, setRate,
    async settled() {
      const expected = intent;
      await running;
      if (error) throw error;
      if (expected !== intent || disposed || playing || painting || pending || !visible || visible.step !== target.step)
        throw Error('回放位置尚未确认');
      return visible;
    },
    stop: () => seek(first), dispose() { disposed = true; ordered.length = 0; observers.clear(); pending = undefined; halt(); return running; },
  };
}
