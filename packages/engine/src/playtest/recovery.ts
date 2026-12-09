import type { PlaytestSessionEvent } from './session.js';

export type PlaytestRecoveryAttempt = Readonly<
  { kind: 'input-replay'; from: 0 } | { kind: 'checkpoint'; from: number }
>;

export interface PlaytestRecoveryPlan {
  primary: PlaytestRecoveryAttempt;
  fallback: PlaytestRecoveryAttempt | null;
}

/** Plan from archive coordinates already resolved by the host. A requested checkpoint must be usable by that host. */
export function planPlaytestRecovery({ intent, target, visibleStart, replayStart, requestedCheckpoint }: {
  intent: 'verify' | 'prefix' | 'restore' | 'takeover' | 'qualify';
  target: number;
  visibleStart: number;
  replayStart: number;
  requestedCheckpoint?: number;
}): PlaytestRecoveryPlan {
  if (![target, visibleStart, replayStart].every(value => Number.isSafeInteger(value) && value >= 0)
    || replayStart > visibleStart || visibleStart > target) throw Error('Invalid playtest recovery range');
  if (intent === 'prefix' && replayStart) throw Error('Playtest input before step ' + replayStart + ' was pruned');

  const root: PlaytestRecoveryAttempt = replayStart
    ? { kind: 'checkpoint', from: replayStart } : { kind: 'input-replay', from: 0 };
  if (intent === 'qualify') {
    if (replayStart || requestedCheckpoint === undefined || !Number.isSafeInteger(requestedCheckpoint)
      || requestedCheckpoint < 1 || requestedCheckpoint >= target)
      throw Error('Checkpoint qualification requires a full archive and an earlier recorded step');
    return { primary: { kind: 'checkpoint', from: requestedCheckpoint }, fallback: null };
  }
  if ((intent === 'restore' || intent === 'takeover') && requestedCheckpoint !== undefined) {
    if (!Number.isSafeInteger(requestedCheckpoint) || requestedCheckpoint < 1
      || requestedCheckpoint < replayStart || requestedCheckpoint > target) throw Error('Invalid playtest recovery checkpoint');
    if (requestedCheckpoint !== replayStart)
      return { primary: { kind: 'checkpoint', from: requestedCheckpoint }, fallback: root };
  }
  return { primary: root, fallback: null };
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

/** A checkpoint acknowledgement proves its readback, never that its frame's original input was replayed. */
export function createPlaytestRecoveryEvidence({ host, attempt, target, terminal, checkpointReadback,
  baselineReadback, replayFrom = attempt.from, visual, takeover = 'unconfirmed' }: {
  host: PlaytestRecoveryEvidence['host'];
  attempt: PlaytestRecoveryAttempt;
  target: number;
  terminal?: Terminal;
  checkpointReadback?: number;
  baselineReadback?: boolean;
  /** Subset of the selected attempt executed by a resumed runtime. */
  replayFrom?: number;
  visual?: PlaytestRecoveryVisual;
  takeover?: PlaytestRecoveryTakeover;
}): PlaytestRecoveryEvidence {
  const { step, reason, differences, renderSerial, geometryEpoch } = terminal ?? {};
  const reached = terminal?.kind === 'parked' && step === target;
  const checkpoint = attempt.kind === 'checkpoint' && checkpointReadback === attempt.from;
  const from = Math.max(attempt.from, replayFrom);
  const through = reached ? target : terminal?.verifiedThrough;
  const mismatch = reason === 'diverged' && step !== undefined && Number.isSafeInteger(step) && step > from && step <= target
    ? { step, ...(differences?.length && { fields: [...differences] }) } : null;
  const replayed = (attempt.kind === 'input-replay' || checkpoint) && through !== undefined && Number.isSafeInteger(through)
    && through > from && through <= target && (!mismatch || through < mismatch.step) ? { first: from + 1, last: through } : null;
  const targetReadback = checkpoint && checkpointReadback === target ? { kind: 'checkpoint' as const, step: target }
    : reached && replayed?.last === target ? { kind: 'replay' as const, step: target }
    : target === 0 && baselineReadback ? { kind: 'baseline' as const, step: 0 } : null;
  const rendered = host === 'browser' && step === target && renderSerial !== undefined && Number.isSafeInteger(renderSerial) && renderSerial > 0
    && geometryEpoch !== undefined && Number.isSafeInteger(geometryEpoch) && geometryEpoch >= 0
    ? { kind: 'rendered' as const, renderSerial, geometryEpoch } : null;
  return { schema: 'godotai.playtest.recovery/1', host, strategy: attempt, target, replayed, targetReadback,
    visual: targetReadback ? visual ?? rendered : null,
    takeover: takeover === 'eligible' && !targetReadback ? 'unconfirmed' : takeover, mismatch };
}
