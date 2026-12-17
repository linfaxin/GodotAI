import { PlaytestArchiveError, type PlaytestArchive } from './archive.js';
import { validPlaytestCheckpoint } from './game.js';
import type { PlaytestSessionEvent } from './session.js';

export type PlaytestRecoveryAttempt = Readonly<
  { kind: 'input-replay'; from: 0 } | { kind: 'checkpoint'; from: number }
>;

/** Choose between the host's usable checkpoint and the archive's replay start (0 means input replay). */
export function choosePlaytestCheckpoint(replayStart: number, preferred?: number) {
  const from = preferred ?? replayStart;
  return { from, fallback: from !== replayStart ? replayStart : null };
}

// CLI reads a single SQLite snapshot for the entire operation. Keep the selected
// checkpoint and its history together, especially when the checkpoint is hidden.
export function retainedPlaytestSource(archive: PlaytestArchive, timeline: string, target: number,
  includeTarget: boolean) {
  const start = archive.replayStartFor(timeline);
  if (!start) return;
  if (archive.strictRolling) {
    const source = archive.recoveryFor(timeline, target, undefined, undefined, includeTarget);
    if (!source) throw Error('No independently recoverable checkpoint in the retained range');
    return source;
  }
  const { frame, frameId } = archive.frameTarget(timeline, start);
  const { contract } = archive.header;
  if (contract.checkpointVersion !== 1 || !('clock' in frame) || !validPlaytestCheckpoint(frame, contract))
    throw new PlaytestArchiveError('checkpoint_unavailable', 'No usable playtest checkpoint at step ' + start);
  return { frame, frameId, history: archive.checkpointStoreHistory(timeline, frame.step, frameId) };
}

export type PlaytestRecoveryVisual = Readonly<
  { kind: 'rendered'; renderSerial: number; geometryEpoch: number }
  | { kind: 'browser-image'; renderSerial: number }
  | { kind: 'native-image' }
>;
export type PlaytestRecoveryTakeover = 'eligible' | 'ineligible' | 'unconfirmed';

export interface PlaytestRecoveryEvidence {
  schema: 'godotai.playtest.recovery/1';
  host: 'browser' | 'native';
  strategy: PlaytestRecoveryAttempt;
  target: number;
  replayed: { first: number; last: number } | null;
  targetReadback: { kind: 'checkpoint' | 'replay' | 'baseline'; step: number } | null;
  visual: PlaytestRecoveryVisual | null;
  takeover: PlaytestRecoveryTakeover;
  mismatch: { step: number; fields?: string[] } | null;
}

type Terminal = Pick<PlaytestSessionEvent, 'kind' | 'step' | 'verifiedThrough' | 'reason' | 'differences'
  | 'renderSerial' | 'geometryEpoch'>;

export function playtestParkedFrame(event: Pick<PlaytestSessionEvent, 'kind' | 'step' | 'frame'> | undefined, target: number) {
  if (event?.kind === 'parked' && event.step === target && event.frame?.step === target) return event.frame;
}

/** A checkpoint acknowledgement proves its readback, never that its frame's original input was replayed. */
export function createPlaytestRecoveryEvidence({ host, target, checkpoint, checkpointReadback, targetFrame, terminal,
  baselineReadback, replayFrom = checkpoint ?? 0, visual, takeover = 'unconfirmed' }: {
  host: PlaytestRecoveryEvidence['host'];
  target: number;
  checkpoint?: number;
  terminal?: Terminal;
  /** The host's verified replay state at the target. Restore acknowledgements are supplied separately. */
  targetFrame?: Pick<NonNullable<PlaytestSessionEvent['frame']>, 'step'>;
  checkpointReadback?: number;
  baselineReadback?: boolean;
  /** Subset of the selected attempt executed by a resumed runtime. */
  replayFrom?: number;
  visual?: PlaytestRecoveryVisual;
  takeover?: PlaytestRecoveryTakeover;
}): PlaytestRecoveryEvidence {
  const { step, reason, differences, renderSerial, geometryEpoch } = terminal ?? {};
  const reached = targetFrame?.step === target;
  const restored = checkpoint !== undefined && checkpointReadback === checkpoint;
  const from = Math.max(checkpoint ?? 0, replayFrom);
  const through = reached ? target : terminal?.verifiedThrough;
  const mismatch = reason === 'diverged' && step !== undefined && Number.isSafeInteger(step) && step > from && step <= target
    ? { step, ...(differences?.length && { fields: [...differences] }) } : null;
  const replayed = (checkpoint === undefined || restored) && through !== undefined && Number.isSafeInteger(through)
    && through > from && through <= target && (!mismatch || through < mismatch.step) ? { first: from + 1, last: through } : null;
  const targetReadback = restored && checkpoint === target ? { kind: 'checkpoint' as const, step: target }
    : reached && (checkpoint === undefined || restored) ? { kind: 'replay' as const, step: target }
    : target === 0 && baselineReadback ? { kind: 'baseline' as const, step: 0 } : null;
  const rendered = host === 'browser' && step === target && renderSerial !== undefined && Number.isSafeInteger(renderSerial) && renderSerial > 0
    && geometryEpoch !== undefined && Number.isSafeInteger(geometryEpoch) && geometryEpoch >= 0
    ? { kind: 'rendered' as const, renderSerial, geometryEpoch } : null;
  const strategy: PlaytestRecoveryAttempt = checkpoint === undefined ? { kind: 'input-replay', from: 0 } : { kind: 'checkpoint', from: checkpoint };
  return { schema: 'godotai.playtest.recovery/1', host, strategy, target, replayed, targetReadback,
    visual: targetReadback ? visual ?? rendered : null,
    takeover: takeover === 'eligible' && !targetReadback ? 'unconfirmed' : takeover, mismatch };
}
