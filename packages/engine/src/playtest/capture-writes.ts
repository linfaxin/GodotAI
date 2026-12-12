export interface PlaytestCaptureWriteLease {
  generation: number;
  runId: string;
  captureId: number;
  requestedPath: string;
  cut: number;
  parent?: string;
  destination?: string;
}

export class PlaytestCaptureChangedError extends Error {
  readonly code = 'E_PLAYTEST_CAPTURE_CHANGED';
}

/** Ownership lives at the serialized archive writer, alongside its open database. */
export class PlaytestCaptureWrites {
  private owner?: PlaytestCaptureWriteLease & { finished?: boolean };
  private generation = 0;

  private require(lease: PlaytestCaptureWriteLease) {
    if (this.owner && this.owner.generation === lease?.generation) {
      const owner = this.owner;
      if (owner.runId !== lease.runId || owner.captureId !== lease.captureId || owner.cut !== lease.cut
        || owner.parent !== lease.parent || owner.requestedPath !== lease.requestedPath
        || lease.destination !== undefined && lease.destination !== owner.destination)
        throw new PlaytestCaptureChangedError('The playtest capture identity changed within one generation');
      return owner;
    }
    // Keep the high-water mark when a capture ends or the archive changes.
    if (this.owner || !Number.isSafeInteger(lease?.generation) || lease.generation <= this.generation
      || typeof lease.runId !== 'string' || !lease.runId
      || !Number.isSafeInteger(lease.captureId) || lease.captureId < 1 || typeof lease.requestedPath !== 'string'
      || !lease.requestedPath || !Number.isSafeInteger(lease.cut) || lease.cut < 0
      || lease.parent !== undefined && typeof lease.parent !== 'string'
      || (lease.parent === undefined ? lease.destination !== lease.requestedPath
        : lease.destination !== undefined && lease.destination !== lease.requestedPath && lease.destination !== lease.parent))
      throw new PlaytestCaptureChangedError('The playtest archive capture has changed');
    this.generation = lease.generation;
    return this.owner = { ...lease };
  }

  initial(lease: PlaytestCaptureWriteLease, requestedPath: string, parent: string, cut: number, runId?: string, captureId?: number) {
    const owner = this.require(lease);
    if (owner.finished || owner.requestedPath !== requestedPath || owner.parent !== parent || owner.cut !== cut
      || owner.runId !== runId || owner.captureId !== captureId)
      throw new PlaytestCaptureChangedError('The playtest first frame belongs to a different capture');
    return owner;
  }

  path(lease: PlaytestCaptureWriteLease, path: string, finishing = false) {
    const owner = this.require(lease);
    if (owner.destination !== path || owner.finished && !finishing)
      throw new PlaytestCaptureChangedError('The playtest path is no longer owned by this capture');
    return owner;
  }

  release(generation: number) {
    if (this.owner?.generation === generation) this.owner = undefined;
  }

  reset() { this.owner = undefined; }
}
