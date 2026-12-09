export interface PlaytestCaptureWriteLease {
  token: string;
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

  claim(lease: PlaytestCaptureWriteLease) {
    if (!lease || typeof lease.token !== 'string' || !lease.token || typeof lease.runId !== 'string' || !lease.runId
      || !Number.isSafeInteger(lease.captureId) || lease.captureId < 1 || typeof lease.requestedPath !== 'string'
      || !lease.requestedPath || !Number.isSafeInteger(lease.cut) || lease.cut < 0
      || lease.parent !== undefined && typeof lease.parent !== 'string'
      || (lease.parent === undefined ? lease.destination !== lease.requestedPath
        : lease.destination !== undefined && lease.destination !== lease.requestedPath && lease.destination !== lease.parent))
      throw new PlaytestCaptureChangedError('Invalid playtest archive capture ownership');
    if (this.owner) throw new PlaytestCaptureChangedError('The playtest archive already has a recording writer');
    this.owner = { ...lease };
  }

  initial(token: string, requestedPath: string, parent: string, cut: number, runId?: string, captureId?: number) {
    const owner = this.require(token);
    if (owner.finished || owner.requestedPath !== requestedPath || owner.parent !== parent || owner.cut !== cut
      || owner.runId !== runId || owner.captureId !== captureId)
      throw new PlaytestCaptureChangedError('The playtest first frame belongs to a different capture');
    return owner;
  }

  path(token: string, path: string, finishing = false) {
    const owner = this.require(token);
    if (owner.destination !== path || owner.finished && !finishing)
      throw new PlaytestCaptureChangedError('The playtest path is no longer owned by this capture');
    return owner;
  }

  release(token: string) {
    if (this.owner?.token === token) this.owner = undefined;
  }

  reset() { this.owner = undefined; }

  private require(token: string) {
    if (!this.owner || this.owner.token !== token)
      throw new PlaytestCaptureChangedError('The playtest archive capture has changed');
    return this.owner;
  }
}
