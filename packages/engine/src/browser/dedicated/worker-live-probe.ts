import { liveStorePath, liveStoreSequence, type LiveStoreInput, type LiveStoreResult,
  type LiveStoreSnapshot } from '../../playtest/live.js';
import { playtestJSON } from '../../playtest/playtest-data.js';
import { propertyRecord, snapshotRuntimePropertyData } from './worker-runtime-properties.js';
import { interactionNow } from './worker-interaction.js';
import { gameProbeError, prepareGameProbe, type GameProbeInput, type GameProbeResult } from './worker-game-probe.js';

export type LiveGameProbeInput = Omit<GameProbeInput, 'screenshot' | 'hit'> & { storePath?: string; owner?: number };
type RenderedProbe = Extract<Extract<GameProbeResult, {ok: true}>['result'], {mode: 'rendered'}>;
export type LiveGameProbeResult =
  | { ok: true; result: RenderedProbe & { store: {
      association: 'stable-authoritative-during-draw'; presentation: 'unconfirmed'; snapshot: LiveStoreSnapshot;
    } } }
  | { ok: false; error: { code: Exclude<GameProbeResult, {ok: true}>['error']['code'] |
      Exclude<LiveStoreResult, {ok: true}>['error']['code'] | 'unstable_store'; message: string; reason?: string } };

interface LiveGameProbeRunner {
  readLiveStore(input: Omit<LiveStoreInput<{kind:'read';owner?:number;path?:string}>, 'kind'>, signal?: AbortSignal): Promise<LiveStoreResult>;
  gameProbe(input: GameProbeInput, signal?: AbortSignal): Promise<GameProbeResult>;
}

/** Bounds a native draw with two reads of the same authoritative Store.
 * The active presenter may still be displaying another Store projection. */
export async function probeStableLiveStore(runner: LiveGameProbeRunner, input: LiveGameProbeInput,
  signal?: AbortSignal): Promise<LiveGameProbeResult> {
  let raw: Record<string, unknown>;
  try {
    const snapshot = snapshotRuntimePropertyData(input);
    if (!propertyRecord(snapshot) || Object.hasOwn(snapshot, 'screenshot') || Object.hasOwn(snapshot, 'hit'))
      return gameProbeError('invalid_input');
    raw = snapshot;
  } catch { return gameProbeError('invalid_input'); }
  const {storePath = '', owner, ...nativeInput} = raw;
  if (!liveStorePath(storePath) || owner !== undefined && !liveStoreSequence(owner)) return gameProbeError('invalid_input');
  const prepared = prepareGameProbe({...nativeInput, screenshot: true}, signal);
  if (!prepared.ok) return prepared;
  const {runId, query, timeoutMs} = prepared.result;
  const deadline = interactionNow() + timeoutMs;
  const before = await runner.readLiveStore({runId, owner, path: storePath, timeoutMs}, signal);
  if (!before.ok) return {ok: false, error: {...before.error, message: before.error.code}};
  if (before.result.kind !== 'snapshot') return gameProbeError('not_ready');
  let remaining = Math.floor(deadline - interactionNow());
  if (remaining <= 0) return gameProbeError('timeout');
  const sample = await runner.gameProbe({runId, ...query, timeoutMs: remaining}, signal);
  if (!sample.ok) return sample;
  if (sample.result.mode !== 'rendered' || sample.result.run.runId !== runId) return gameProbeError('probe_failed', 'invalid_result');
  remaining = Math.floor(deadline - interactionNow());
  if (remaining <= 0) return gameProbeError('timeout');
  const first = before.result;
  const after = await runner.readLiveStore({runId, owner: first.owner, path: storePath, timeoutMs: remaining}, signal);
  if (!after.ok) return {ok: false, error: {...after.error, message: after.error.code}};
  const last = after.result;
  if (last.kind !== 'snapshot' || first.owner !== last.owner || first.step !== last.step
    || first.simulationStep !== last.simulationStep || first.storeRevision !== last.storeRevision
    || first.history.index !== last.history.index || first.history.pruneEpoch !== last.history.pruneEpoch
    || first.history.length !== last.history.length
    || first.path !== last.path || first.found !== last.found
    || first.found && playtestJSON(first.value) !== playtestJSON(last.value))
    return {ok: false, error: {code: 'unstable_store', message: 'The authoritative Store changed during the draw'}};
  return {ok: true, result: {...sample.result, store: {
    association: 'stable-authoritative-during-draw', presentation: 'unconfirmed', snapshot: last,
  }}};
}
