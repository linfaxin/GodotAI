// Keep each missed budget visible, even when the first assertion would already fail the run.
export function assessViewBenchmark({ random, drags }) {
  const targets = { warmP95Ms: 50, releaseP95Ms: 100, frequencyTolerance: 0.1 };
  const warm = { p95Ms: random.p95, count: random.samples.length };
  warm.passed = warm.count === 1000 && Number.isFinite(warm.p95Ms) && warm.p95Ms <= targets.warmP95Ms;
  const releases = [60,120].map(hz => {
    const group = drags.find(d => d.hz === hz);
    const samples = group?.samples ?? [];
    const missedCadence = samples.filter(s => !Number.isFinite(s.deliveredHz)
      || Math.abs(s.deliveredHz - hz) > hz * targets.frequencyTolerance).length;
    const p95Ms = group?.p95;
    const passed = samples.length === 20 && !missedCadence && Number.isFinite(p95Ms) && p95Ms <= targets.releaseP95Ms;
    return { hz, count: samples.length, missedCadence, p95Ms, passed };
  });
  return { targets, warm, releases, passed: warm.passed && releases.every(group => group.passed) };
}
