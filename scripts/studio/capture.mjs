// Shared by the authenticated Studio controller and the ledger. A grant is
// scoped to one recording, not to the entire project or the browser tab.
const grants = new WeakMap();
export function captureIdentity({ projectId, versionId, recordingId, runId, captureId }) {
  return { projectId, versionId, recordingId, runId, captureId };
}
export function sameCapture(a, b) {
  return !!a && !!b && Object.keys(captureIdentity(a)).every(key => a[key] === b[key]);
}
function request(state, mode) {
  return { kind: 'capture', opId: crypto.randomUUID(), ...captureIdentity(state),
    mode, through: state.committed };
}

// The caller owns the exclusive archive pool lock. A replay of the same
// acquisition can return its historical epoch, never a grant for another tab.
export function grantFor(runtime, call) {
  const state = runtime.status();
  if (!state.recordingId) throw Error('当前运行未启用录制');
  let entry = grants.get(runtime);
  if (!entry) {
    entry = { request: request(state, state.recording ? 'live' : 'recovery') };
    grants.set(runtime, entry);
  }
  if (entry.pending) return entry.pending;
  entry.pending = (async () => {
    let receipt = await call(entry.request);
    const current = runtime.status();
    const extend = receipt.stillCurrent && receipt.applied.mode === 'recovery' &&
      receipt.applied.through < current.committed;
    if (receipt.recoverable || extend) {
      // Restart revoked this exact grant. Re-authorize only the confirmed
      // prefix, without reclaiming the original live writer.
      entry.request = { ...request(current, 'recovery'), after: receipt.applied.captureEpoch };
      receipt = await call(entry.request);
    }
    if (!receipt.stillCurrent || !sameCapture(state, receipt.applied)) {
      throw Object.assign(Error('录制授权已由其他页面接管，请在持有录制的页面补交。'), {code: 'stale_capture'});
    }
    return receipt.applied;
  })().finally(() => { entry.pending = undefined; });
  return entry.pending;
}

export function captureNotes(notes, grant) {
  if (!Number.isSafeInteger(grant?.captureEpoch) || !notes.length || !notes.every(n => sameCapture(n.anchor, grant))) {
    throw Object.assign(Error('现场与当前录制授权不匹配'), {code:'stale_capture'});
  }
  return notes.map(note => ({ ...note, captureEpoch: grant.captureEpoch }));
}
