// Recompute budgets from the page clock. A summary alone is not evidence of a run.
export function assessViewBenchmark({ random, drags, runId, viewport, errors, published } = {}) {
  const targets = { warmP95Ms: 50, releaseP95Ms: 100, frequencyTolerance: 0.1, maxGapPeriods: 3 };
  const positive = n => Number.isFinite(n) && n > 0;
  let previous;
  function summarize(group, count, limit, drag) {
    const samples = Array.isArray(group?.samples) ? group.samples : [];
    const times = [];
    let invalid = 0;
    for (const s of samples) {
      const valid = s && Number.isSafeInteger(s.sequence) && s.sequence > 0
        && Number.isSafeInteger(s.serial) && s.serial > 0
        && Number.isSafeInteger(s.geometryEpoch) && s.geometryEpoch >= 0
        && Number.isSafeInteger(s.step) && s.step >= 0 && typeof s.frameId === 'string' && s.frameId.length
        && s.visibility === 'visible'
        && [s.start, s.release, s.presented, s.ms].every(Number.isFinite)
        && s.start >= 0 && s.start <= s.release && s.release <= s.presented
        && s.presented - (drag ? s.release : s.start) === s.ms
        && (!previous || (s.sequence === previous.sequence + 1 && s.serial > previous.serial
          && (drag ? s.timestamps?.[0] : s.start) >= previous.presented));
      if (!valid) invalid++;
      else times.push(s.ms);
      previous = s;
    }
    times.sort((a,b) => a-b);
    const p95Ms = times[Math.ceil(times.length * .95) - 1] ?? null;
    const passed = samples.length === count && invalid === 0 && p95Ms !== null
      && p95Ms === group?.p95 && p95Ms <= limit;
    return { p95Ms, count:samples.length, invalid, passed };
  }

  const warm = summarize(random, 1000, targets.warmP95Ms, false);
  const releases = [60,120].map(hz => {
    const group = Array.isArray(drags) ? drags.find(d => d?.hz === hz) : undefined;
    const result = summarize(group, 20, targets.releaseP95Ms, true);
    let missedCadence = 0, maxGapMs = 0;
    for (const s of Array.isArray(group?.samples) ? group.samples : []) {
      const ts = s?.timestamps;
      if (!Array.isArray(ts) || ts.length !== hz / 2 + 1 || !ts.every(Number.isFinite)
        || ts.at(-1) !== s.release || ts.at(-2) > s.start) {
        missedCadence++;
        continue;
      }
      const gaps = ts.slice(1).map((t,i) => t-ts[i]);
      const rate = (ts.length-1)*1000 / (ts.at(-1)-ts[0]);
      maxGapMs = Math.max(maxGapMs, ...gaps);
      if (!gaps.every(positive) || Math.max(...gaps) > targets.maxGapPeriods*1000/hz
        || rate !== s.deliveredHz || Math.abs(rate-hz) > hz*targets.frequencyTolerance) missedCadence++;
    }
    return { hz, ...result, missedCadence, maxGapMs, passed:result.passed && missedCadence === 0 };
  });
  const complete = typeof runId === 'string' && runId.length > 0
    && positive(viewport?.width) && positive(viewport?.height) && positive(viewport?.dpr)
    && Number.isSafeInteger(published) && published >= 1040 && Array.isArray(errors) && !errors.length
    && Array.isArray(drags) && drags.length === 2;
  return { targets, warm, releases, complete, passed:complete && warm.passed && releases.every(group=>group.passed) };
}

// Measure to the visible, matching acknowledgement in the page's own clock. IPC and screenshots
// are kept outside the samples. Intermediate paints can trail the thumb while a drag is active.
export async function measureView({ ids, benchmark }) {
  const slider = document.querySelector('#playtest-view-slider');
  const output = document.querySelector('#playtest-view-position');
  const state = output.dataset;
  const runId = state.runId;
  const last = ids.length - 1;
  const errors = [];
  const viewport = { width: innerWidth, height: innerHeight, dpr: devicePixelRatio };
  const checkVisibility = () => {
    if (document.visibilityState !== 'visible') errors.push({ reason:'hidden', at:performance.now() });
  };
  document.addEventListener('visibilitychange', checkVisibility);
  checkVisibility();
  let serial = Number(state.renderSerial), published = 0, pending, target = Number(state.step);
  const observer = new MutationObserver(() => {
    const step = Number(state.step), next = Number(state.renderSerial);
    if (state.status === 'failed') return pending?.reject(Error(output.textContent));
    if (next === serial) return;
    if (state.runId !== runId || !Number.isSafeInteger(next) || next <= serial
      || !Number.isSafeInteger(Number(state.geometryEpoch)) || Number(state.geometryEpoch) < 0 || state.frameId !== ids[step])
      errors.push({reason:'invalid-receipt', ...state});
    serial = next;
    published++;
    if (Number(state.target) !== target) errors.push({reason:'stale-target', target, ...state});
    if (state.status === 'paused' || state.status === 'ended') {
      if (step !== target) errors.push({reason:'stale-publication', target, ...state});
      else pending?.resolve(performance.now());
    }
  });
  observer.observe(output, {attributes:true});
  function input(step) {
    target = step;
    slider.value = String(step);
    slider.dispatchEvent(new Event('input', {bubbles:true}));
  }
  let sequence = 0;
  async function settle(step, drag = false) {
    let timeout;
    const ack = new Promise((resolve,reject) => {
      pending = {resolve,reject};
      timeout = setTimeout(() => reject(Error('Presentation timed out at ' + step + ': ' + JSON.stringify({...state}))), 10_000);
    });
    try {
      const start = performance.now();
      input(step);
      const release = performance.now();
      if (drag) slider.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
      const end = await ack;
      return { sequence: ++sequence, step, ms:end - (drag ? release : start), serial, frameId:state.frameId,
        geometryEpoch:Number(state.geometryEpoch), start, release, presented:end, visibility:document.visibilityState };
    } finally {clearTimeout(timeout); pending = undefined;}
  }

  let seed = 48371;
  function randomStep() {
    seed = (Math.imul(seed,1664525) + 1013904223) >>> 0;
    return (target + 1 + Math.floor(seed / 4294967296 * last)) % (last + 1);
  }
  function summarize(samples) {
    const sorted = samples.map(s => s.ms).sort((a,b) => a-b);
    return {p50:sorted[Math.ceil(sorted.length * 0.50)-1],p95:sorted[Math.ceil(sorted.length * 0.95)-1],
      max:sorted.at(-1),samples};
  }
  try {
    for (let i=0; i<4; i++) await settle(randomStep());
    const random = [], drags = [];
    for (let i=0; i<(benchmark ? 1000 : 8); i++) random.push(await settle(randomStep()));
    for (const hz of [60,120]) {
      const series = [];
      for (let trial=0;trial<(benchmark ? 20 : 2);trial++) {
        slider.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
        const count = Math.round(hz * 0.5), start = performance.now();
        const timestamps = [];
        for (let i=0;i<count;i++) {
          const fraction = i/count;
          timestamps.push(performance.now());
          input(Math.round(last * (trial % 2 ? 1-fraction : fraction)));
          await new Promise(resolve => setTimeout(resolve, Math.max(0,start + (i+1)*1000/hz - performance.now())));
        }
        const result = await settle(trial % 2 ? 0 : last, true);
        timestamps.push(result.release);
        series.push({...result, timestamps, deliveredHz:count*1000/(result.release - timestamps[0])});
      }
      drags.push({hz,...summarize(series)});
    }
    await new Promise(resolve => setTimeout(resolve,100));
    return {runId, viewport, published, errors, random:summarize(random), drags};
  } finally { observer.disconnect(); document.removeEventListener('visibilitychange', checkVisibility); }
}
