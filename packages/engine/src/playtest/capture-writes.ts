export interface PlaytestCaptureWriteLease {
  generation: number;
  /** Allocated by claimCapture. Not interchangeable with the caller generation. */
  epoch?: number;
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

export function validateCaptureLease(lease: PlaytestCaptureWriteLease) {
  if (!Number.isSafeInteger(lease?.generation) || lease.generation <= 0
    || typeof lease.runId !== 'string' || !lease.runId
    || !Number.isSafeInteger(lease.captureId) || lease.captureId < 1 || typeof lease.requestedPath !== 'string'
    || !lease.requestedPath || !Number.isSafeInteger(lease.cut) || lease.cut < 0
    || lease.parent !== undefined && typeof lease.parent !== 'string'
    || (lease.parent === undefined ? lease.destination !== lease.requestedPath
      : lease.destination !== undefined && lease.destination !== lease.requestedPath && lease.destination !== lease.parent))
    throw new PlaytestCaptureChangedError('The playtest archive capture has changed');
}
