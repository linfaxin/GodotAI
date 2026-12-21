import { MAX_PLAYTEST_DATA_DEPTH, playtestBytes, playtestJSON, type PlaytestValue } from './playtest-data.js';

export const LIVE_STORE_CHANNEL = 'godotai.live-store/1';
export const MAX_LIVE_STORE_BYTES = 32 * 1024;
export const MAX_LIVE_STORE_STEPS = 120;
export const MAX_LIVE_STORE_TIMEOUT_MS = 30_000;
export const MAX_PENDING_INPUTS = 48;
const MAX_CONDITION_BYTES = 4096;
export const PLAYTEST_CONDITION_FIELDS: readonly string[] = Object.freeze(['path', 'equals', 'not']);
export type PlaytestCondition = { path: string; equals: PlaytestValue; not?: true };

export type PlaytestPointer = {
  device: 'mouse' | 'touch';
  id: number;
  phase: 'down' | 'move' | 'up' | 'cancel';
  x: number;
  y: number;
};
export type LiveStoreHistoryCursor = { pruneEpoch: number; index: number };
export type LiveStoreHistoryEntry = { index:number; reason:string; timestamp:number; tickedTimeMs:number;
  found:boolean; value?:PlaytestValue; operationsAvailable:boolean };
export type LiveStoreHistoryPage = { kind:'history'; owner:number; path:string; entries:LiveStoreHistoryEntry[];
  next:LiveStoreHistoryCursor; length:number };
export type LiveStoreCommand =
  | { kind: 'read'; owner?: number; path?: string }
  | { kind: 'history'; owner: number; path?: string; cursor?: LiveStoreHistoryCursor; limit?: number }
  | { kind: 'operation'; owner: number; operationId: number }
  | { kind: 'pause' | 'resume'; owner: number; operationId: number }
  | { kind: 'step'; owner: number; operationId: number; steps: number; inputOnly?: true; inputTimeMs?: number;
      input?: { action: string; pressed: boolean }[]; pointers?: PlaytestPointer[]; until?: PlaytestCondition };
export type LiveStoreInput<Command extends LiveStoreCommand = LiveStoreCommand> =
  Command & { runId: string; timeoutMs?: number };
export type LiveStoreErrorCode = 'invalid_input' | 'unsupported' | 'not_ready' | 'run_ended' | 'not_found' |
  'owner_changed' | 'busy' | 'timeout' | 'cancelled' | 'too_large' | 'operation_conflict' | 'operation_expired' | 'invalid_cursor';
export type LiveStoreError = { ok: false; error: { code: LiveStoreErrorCode } };
export type LiveStoreCapabilities = { interpreted: true; pause: boolean; physics: boolean; inputOnly: boolean; pointers: boolean };
export type LiveStoreSnapshot = {
  kind: 'snapshot'; owner: number; step: number; simulationStep: number; storeRevision: number; inputTimeMs?: number;
  path: string; found: boolean; value?: PlaytestValue; capabilities: LiveStoreCapabilities; paused?: true;
  history: { index: number; length: number; pruneEpoch: number };
};
export type LiveStoreOperation = {
  kind: 'operation'; owner: number; operationId: number; from: number; through: number;
  simulationStep: number; paused: boolean;
  status: 'pending' | 'paused' | 'resumed' | 'matched' | 'advanced' | 'condition_not_met' | 'path_missing' | 'failed';
  reason?: 'project_step_failed' | 'unqualified_clock';
};
export type LiveStoreResult = LiveStoreError | { ok: true; result: LiveStoreSnapshot | LiveStoreOperation | LiveStoreHistoryPage };

export const liveStoreError = (code: LiveStoreErrorCode): LiveStoreError => ({ ok: false, error: { code } });
const errorCodes: readonly LiveStoreErrorCode[] = ['invalid_input', 'unsupported', 'not_ready', 'run_ended', 'not_found',
  'owner_changed', 'busy', 'timeout', 'cancelled', 'too_large', 'operation_conflict', 'operation_expired','invalid_cursor'];
const outcomes: readonly LiveStoreOperation['status'][] = ['pending', 'paused', 'resumed', 'matched', 'advanced',
  'condition_not_met', 'path_missing', 'failed'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const only = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every(key => keys.includes(key));
export const liveStoreSequence = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const unsigned = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
export const liveStorePath = (path: unknown): path is string => typeof path === 'string' && path.length <= 512
  && (path === '' || (path.startsWith('/') && !/~(?![01])/.test(path)));

/** Bound the traversal before copying or stringifying unrelated Store data. */
export function liveStoreJSON(value: unknown, budget = MAX_LIVE_STORE_BYTES, initialDepth = 0): string | undefined {
  const parts: string[] = [];
  let bytes = 0, nodes = 0;
  function append(part: string) {
    bytes += playtestBytes(part);
    if (bytes > budget) throw Error('Live Store result exceeds its byte budget');
    parts.push(part);
  }
  function quote(value: string) {
    if (value.length > budget - bytes) throw Error('Live Store string exceeds its byte budget');
    append(JSON.stringify(value));
  }
  function visit(value: unknown, depth: number): void {
    if (++nodes > 4096 || depth > MAX_PLAYTEST_DATA_DEPTH) throw Error('Live Store result exceeds its data budget');
    if (typeof value === 'string') { quote(value); return; }
    if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) {
      append(String(value)); return;
    }
    if (Array.isArray(value) || isRecord(value)) {
      const array = Array.isArray(value);
      append(array ? '[' : '{');
      let count = 0;
      for (const key in value) {
        const property = Object.getOwnPropertyDescriptor(value, key);
        if (!property) continue;
        if (!('value' in property) || array && key !== String(count)) throw Error('Invalid live Store field');
        if (count++) append(',');
        if (!array) { quote(key); append(':'); }
        visit(property.value, depth + 1);
      }
      if (array && count !== value.length) throw Error('Invalid live Store array');
      append(array ? ']' : '}');
      return;
    }
    throw Error('Invalid live Store value');
  }
  try { visit(value, initialDepth); return parts.join(''); }
  catch { return undefined; }
}

export function validPlaytestCondition(value: unknown): value is PlaytestCondition {
  // The channel counts from the packet root to advance.until.equals or command.until.equals.
  return isRecord(value) && only(value, PLAYTEST_CONDITION_FIELDS) && liveStorePath(value.path)
    && (!Object.hasOwn(value, 'not') || value.not === true)
    && Object.hasOwn(value, 'equals') && liveStoreJSON(value.equals, MAX_CONDITION_BYTES, 3) !== undefined;
}

// Array.every alone skips holes in programmatically supplied batches.
export function playtestList(value: unknown, limit: number): value is unknown[] {
  if (!Array.isArray(value) || value.length > limit) return false;
  for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value, i)) return false;
  return true;
}

export function validPlaytestInput(value: unknown): value is { action: string; pressed: boolean }[] {
  return playtestList(value, MAX_PENDING_INPUTS) && value.every(edge => isRecord(edge)
    && only(edge, ['action', 'pressed']) && typeof edge.action === 'string' && /^[A-Za-z0-9_.-]{1,80}$/.test(edge.action)
    && typeof edge.pressed === 'boolean');
}

export function validPlaytestPointer(value: unknown, logicalTouch = false): value is PlaytestPointer {
  if (!isRecord(value)) return false;
  const { device, id, phase, x, y } = value;
  return Object.keys(value).length === 5 && (device === 'mouse' || device === 'touch')
    && typeof id === 'number' && Number.isSafeInteger(id)
    && (device === 'touch' ? logicalTouch === true || id >= 0 && id <= 65535 : id === 0)
    && (phase === 'down' || phase === 'move' || phase === 'up' || phase === 'cancel')
    && typeof x === 'number' && x >= 0 && x <= 1 && typeof y === 'number' && y >= 0 && y <= 1;
}

export function readLiveStoreCommand(raw: unknown): LiveStoreCommand | undefined {
  if (!isRecord(raw)) return;
  const {kind,owner,operationId} = raw;
  if (kind === 'read') {
    if (!only(raw, ['kind', 'owner', 'path']) || owner !== undefined && !liveStoreSequence(owner)
      || raw.path !== undefined && !liveStorePath(raw.path)) return;
    return {kind, ...(owner !== undefined && {owner}), ...(raw.path !== undefined && {path:raw.path})};
  }
  if (kind === 'history') {
    const {path,cursor,limit} = raw;
    if (!only(raw,['kind','owner','path','cursor','limit']) || !liveStoreSequence(owner) ||
      path !== undefined && !liveStorePath(path) || limit !== undefined && (!liveStoreSequence(limit) || limit>16) ||
      cursor !== undefined && (!isRecord(cursor) || !only(cursor,['pruneEpoch','index']) ||
        !unsigned(cursor.pruneEpoch) || !unsigned(cursor.index))) return;
    return {kind,owner,...(path !== undefined && {path}),...(limit !== undefined && {limit}),
      ...(cursor !== undefined && {cursor:{pruneEpoch:cursor.pruneEpoch as number,index:cursor.index as number}})};
  }
  if (!liveStoreSequence(owner) || !liveStoreSequence(operationId)) return;
  if (kind === 'pause' || kind === 'resume' || kind === 'operation') {
    if (!only(raw, ['kind', 'owner', 'operationId'])) return;
    return {kind, owner, operationId};
  }
  if (kind !== 'step') return;
  const {steps,inputOnly,inputTimeMs,input,pointers,until} = raw;
  if (!only(raw, ['kind', 'owner', 'operationId', 'steps', 'inputOnly', 'inputTimeMs', 'input', 'pointers', 'until'])
    || !liveStoreSequence(steps) || steps > MAX_LIVE_STORE_STEPS || inputOnly !== undefined && (inputOnly !== true || steps !== 1)
    || inputTimeMs !== undefined && (steps !== 1 || !unsigned(inputTimeMs))
    || input !== undefined && !validPlaytestInput(input)
    // The controller checks contract-specific touch IDs and the complete gesture.
    || pointers !== undefined && (!playtestList(pointers, 24) || pointers.length > 0 && steps !== 1
      || !pointers.every((pointer): pointer is PlaytestPointer => validPlaytestPointer(pointer, true)))
    || until !== undefined && !validPlaytestCondition(until)) return;
  return {kind, owner, operationId, steps, ...(inputOnly && {inputOnly}), ...(inputTimeMs !== undefined && {inputTimeMs}),
    ...(input !== undefined && {input}), ...(pointers?.length && {pointers}), ...(until !== undefined && {until})};
}

type LiveStoreWireSnapshot = Omit<LiveStoreSnapshot, 'value'> & { json?: string };
export type LiveStoreHistoryWireEntry = Omit<LiveStoreHistoryEntry, 'value'> & {json?:string};
type LiveStoreWirePage = Omit<LiveStoreHistoryPage, 'entries'> & {entries:LiveStoreHistoryWireEntry[]};
export type LiveStoreWireResult = LiveStoreError | { ok: true; result: LiveStoreWireSnapshot | LiveStoreOperation | LiveStoreWirePage };

function readLiveValue(found: unknown, json: unknown): {found:boolean;value?:PlaytestValue} | undefined {
  if (found === false && json === undefined) return {found};
  if (found !== true || typeof json !== 'string' || playtestBytes(json) > MAX_LIVE_STORE_BYTES) return;
  try {
    const value = JSON.parse(json) as PlaytestValue;
    if (liveStoreJSON(value) !== undefined) return {found,value};
  } catch { /* A malformed wire value is never exposed to the caller. */ }
}

export function readLiveStoreReply(command: LiveStoreCommand, raw: unknown, owner: number): LiveStoreResult | undefined {
  if (!isRecord(raw)) return;
  if (raw.ok === false && isRecord(raw.error) && errorCodes.includes(raw.error.code as LiveStoreErrorCode))
    return liveStoreError(raw.error.code as LiveStoreErrorCode);
  const result = raw.result;
  if (raw.ok !== true || !isRecord(result) || !liveStoreSequence(owner) || owner !== result.owner
    || command.owner !== undefined && command.owner !== owner) return;
  if (command.kind === 'history') {
    const {path,entries,next,length} = result;
    if (result.kind !== 'history' || path !== (command.path ?? '') || !Array.isArray(entries) ||
      entries.length > (command.limit ?? 8) || liveStoreJSON(entries) === undefined ||
      !isRecord(next) || !unsigned(next.pruneEpoch) || !unsigned(next.index) || !unsigned(length) || next.index > length ||
      command.cursor && command.cursor.pruneEpoch !== next.pruneEpoch ||
      next.index !== (command.cursor?.index ?? 0) + entries.length) return;
    const first = next.index - entries.length;
    const page:LiveStoreHistoryEntry[] = [];
    for (const entry of entries) {
      if (!isRecord(entry) || entry.index !== first + page.length || typeof entry.reason !== 'string' ||
        entry.reason.length > 128 || typeof entry.timestamp !== 'number' || !Number.isFinite(entry.timestamp) ||
        typeof entry.tickedTimeMs !== 'number' || !Number.isFinite(entry.tickedTimeMs) ||
        typeof entry.operationsAvailable !== 'boolean') return;
      const data = readLiveValue(entry.found,entry.json);
      if (!data) return;
      page.push({index:first+page.length,reason:entry.reason,timestamp:entry.timestamp,tickedTimeMs:entry.tickedTimeMs,
        operationsAvailable:entry.operationsAvailable,...data});
    }
    return {ok:true,result:{kind:'history',owner,path,entries:page,length,next:{pruneEpoch:next.pruneEpoch,index:next.index}}};
  }

  if (!unsigned(result.simulationStep)) return;
  if (command.kind === 'read') {
    const {path,found,json,capabilities,history,paused,inputTimeMs} = result;
    if (result.kind !== 'snapshot' || path !== (command.path ?? '') || typeof found !== 'boolean' ||
      !unsigned(result.step) || !unsigned(result.storeRevision) || paused !== undefined && paused !== true || !isRecord(history) ||
      !unsigned(history.index) || !liveStoreSequence(history.length) || history.index >= history.length ||
      !unsigned(history.pruneEpoch) || inputTimeMs !== undefined && !unsigned(inputTimeMs) ||
      !isRecord(capabilities) || capabilities.interpreted !== true || typeof capabilities.pause !== 'boolean' ||
      typeof capabilities.physics !== 'boolean' || typeof capabilities.inputOnly !== 'boolean' ||
      typeof capabilities.pointers !== 'boolean') return;
    const data = readLiveValue(found,json);
    if (!data) return;
    return {ok: true, result: {kind:'snapshot', owner, step:result.step, simulationStep:result.simulationStep,
      storeRevision:result.storeRevision, path, history:{index:history.index,length:history.length,pruneEpoch:history.pruneEpoch},
      capabilities:{interpreted:true, pause:capabilities.pause,
        physics:capabilities.physics, inputOnly:capabilities.inputOnly, pointers:capabilities.pointers}, ...(paused && {paused}),
      ...(inputTimeMs !== undefined && {inputTimeMs}), ...data}};
  }
  const {operationId,from,through,paused,status,reason} = result;
  if (result.kind !== 'operation' || operationId !== command.operationId || !unsigned(from) || !unsigned(through) ||
    through < from || typeof paused !== 'boolean' || !outcomes.includes(status as LiveStoreOperation['status']) ||
    reason !== undefined && reason !== 'project_step_failed' && reason !== 'unqualified_clock') return;
  return {ok:true,result:{kind:'operation', owner, operationId, from, through,
    simulationStep: result.simulationStep, paused, status: status as LiveStoreOperation['status'], ...(reason && {reason})}};
}

export function liveStorePredicateJSON(value: unknown): string | undefined {
  const json = liveStoreJSON(value, MAX_CONDITION_BYTES);
  return json === undefined ? undefined : playtestJSON(JSON.parse(json));
}
