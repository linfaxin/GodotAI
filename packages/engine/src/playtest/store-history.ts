import { playtestBytes } from './playtest-data.js';
import { applyStoreOperations, readStoreOperations, snapshotStore, type StoreObject, type StoreOperation, type StoreSnapshot } from './store.js';

export interface StoreHistoryFrame<State> {
  readonly state: StoreSnapshot<State>;
  readonly reason: string;
  readonly tickedTimeMs: number;
  readonly timestamp: number;
  /** Effective operations relative to the preceding commit, if recorded. */
  readonly operations?: readonly StoreOperation[];
}

export interface StoreHistoryDump<State> {
  readonly frames: readonly StoreHistoryFrame<State>[];
  readonly currentFrameIndex: number;
  readonly initialState: StoreSnapshot<State>;
  readonly tickedTimeMs: number;
}

export type StoreHistorySlice<State> = Omit<StoreHistoryDump<State>, 'initialState'> & {
  readonly fromIndex: number;
  readonly length: number;
  readonly pruneEpoch: number;
};

export type StoreCommit<State> = Omit<StoreHistoryFrame<State>, 'tickedTimeMs'>;

type PendingHistory<State> = {
  readonly value: StoreSnapshot<State>;
  readonly commits: readonly StoreCommit<State>[] | undefined;
};

export const MAX_STORE_COMMITS_PER_STEP = 64;
export const MAX_DETAILED_STORE_COMMITS_PER_STEP = 128;
/** Only experimental v9 dense frames may use these per-step limits. */
export const MAX_DENSE_STORE_COMMITS_PER_STEP = 256;
export const MAX_DENSE_STORE_HISTORY_BYTES = 8 * 1024 * 1024;
export const MAX_STORE_HISTORY_FRAMES = 8192;
/** Leave room for the checkpoint frame and JSON escaping in the project command. */
export const MAX_CHECKPOINT_HISTORY_INLINE_BYTES = 96 * 1024;
export const MAX_CHECKPOINT_HISTORY_BYTES = 8 * 1024 * 1024;
export const CHECKPOINT_HISTORY_CHUNK_CHARS = 16 * 1024;

// One bounded decode per message. Only local callers can pass the result on
// to the installer. A malformed dump is still distinguished from no history.
export class CheckpointHistory {
  readonly dump: (StoreHistoryDump<StoreObject> & { coverage?: {
    toFrameId?: string; fromStep?: number; fromIndex?: number; toStep?: number;
    entries?: number; gaps?: number[]; synthetic?: boolean;
  } }) | null;
  private constructor(text: string) {
    try { this.dump = JSON.parse(text); }
    catch { this.dump = null; }
  }

  static fits(text: unknown): text is string {
    // A UTF-16 code unit contributes at most three UTF-8 bytes, exactly one for ASCII.
    return typeof text === 'string' && text.length <= MAX_CHECKPOINT_HISTORY_BYTES
      && (text.length * 3 <= MAX_CHECKPOINT_HISTORY_BYTES || !/[^\x00-\x7f]/.test(text)
        || playtestBytes(text) <= MAX_CHECKPOINT_HISTORY_BYTES);
  }

  static read(value: unknown) {
    if (value instanceof CheckpointHistory) return value;
    return this.fits(value) ? new CheckpointHistory(value) : undefined;
  }
}

/** Last eligible fixed tick, including the exact boundary. Never subtract two rounded clocks. */
export function fixedHistoryCutoffStep(simulationStep: number, durationMs: number, tickRate: number) {
  const ticks = durationMs * tickRate / 1000;
  // Converting whole ticks to milliseconds and back can land just above the integer.
  const nearest = Math.round(ticks);
  return simulationStep - (Math.abs(ticks - nearest) <= Number.EPSILON * ticks ? nearest : Math.ceil(ticks));
}

// Keep the time baseline and enough preceding commits for a relative undo, subject to the hard cap.
export function firstRetainedHistoryIndex(frames: readonly { tickedTimeMs: number }[], cursor: number, cutoff: number, retained = 0) {
  let first = Math.max(0, frames.length - MAX_STORE_HISTORY_FRAMES);
  while (first < cursor - retained && frames[first + 1].tickedTimeMs <= cutoff) first++;
  return first;
}

/** One timeline of settled Store commits. The controller separately owns native simulation time. */
export class StoreHistory<State extends StoreObject> {
  private initial: StoreSnapshot<State>;
  private frames: StoreHistoryFrame<State>[];
  private cursor = 0;
  private time = 0;
  private epoch = 0;
  private gameplay?: { draft: PendingHistory<State>; time: number };
  // -1 includes the real initial state. Otherwise the entry is a baseline, not an undo.
  private continuousStart = -1;

  constructor(initial: StoreSnapshot<State>, private readonly apply: (state: StoreSnapshot<State>) => void,
    private readonly assertWritable: () => void, readonly retentionMs = 10_000,
    private readonly tracksReplacements: () => boolean = () => false) {
    if (!Number.isFinite(retentionMs) || retentionMs < 0) throw Error('Invalid Store history retention');
    this.initial = initial;
    this.frames = [{ state: initial, reason: 'init', tickedTimeMs: 0, timestamp: Date.now() }];
  }

  /** @internal Expose the pending prefix only during synchronous project code.
   * The draft advances between compatibility rounds; the cursor advances once
   * the whole outer call succeeds. Settlement still owns pruning and publication. */
  withGameplayReads<T>(draft: PendingHistory<State>, time: number, run: () => T): T {
    const previous = this.gameplay;
    this.gameplay = { draft, time };
    try { return run(); }
    finally { this.gameplay = previous; }
  }

  /** @internal Host requests can arrive synchronously while gameplay is active. */
  settledPosition() {
    return { index: this.cursor, length: this.frames.length, pruneEpoch: this.epoch };
  }

  getTickedTimeMs() { return this.gameplay?.time ?? this.time; }
  getCurrentFrameIndex() { return this.cursor + (this.gameplay?.draft.commits?.length ?? 0); }
  /** @internal Only the controller decides whether diagnostic history permits takeover. */
  getContinuousStart() { return this.continuousStart; }
  getCurrentStateDetail(): StoreSnapshot<State> { return copy(this.gameplay?.draft.value ?? this.frames[this.cursor].state); }
  getInitialState(): StoreSnapshot<State> { return copy(this.initial); }
  getHistoryLength() {
    return this.gameplay?.draft.commits?.length ? this.getCurrentFrameIndex() + 1 : this.frames.length;
  }
  getPruneEpoch() { return this.epoch; }
  getHistoryDuration() { return this.frameAt(this.getHistoryLength() - 1)!.tickedTimeMs - this.frames[0].tickedTimeMs; }

  private frameAt(index: number): StoreHistoryFrame<State> | undefined {
    const commits = this.gameplay?.draft.commits;
    if (!commits?.length || index <= this.cursor) return this.frames[index];
    const commit = commits[index - this.cursor - 1];
    if (commit) return { ...commit, tickedTimeMs: Math.max(this.getTickedTimeMs(), this.frames[this.cursor].tickedTimeMs) };
  }

  getFrameInfoAt(index: number) {
    const frame = this.frameAt(index);
    return frame && copy(frame);
  }

  /** @internal Only trusted projections may read the owned frame without copying it. */
  peekFrame(index: number): Readonly<StoreHistoryFrame<State>> | undefined {
    return this.frames[index];
  }

  dump(): StoreHistoryDump<State> {
    return { frames: this.dumpRange(0).frames, initialState: this.getInitialState(),
      currentFrameIndex: this.getCurrentFrameIndex(), tickedTimeMs: this.getTickedTimeMs() };
  }

  dumpRange(index: number): StoreHistorySlice<State> {
    if (!Number.isSafeInteger(index) || index < 0) throw RangeError('Invalid Store history start');
    const length = this.getHistoryLength();
    const fromIndex = Math.min(index, length);
    const frames = this.gameplay?.draft.commits?.length
      ? Array.from({ length: length - fromIndex }, (_, i) => this.frameAt(fromIndex + i)!)
      : this.frames.slice(fromIndex);
    return { frames: copy(frames), fromIndex, length,
      currentFrameIndex: this.getCurrentFrameIndex(), tickedTimeMs: this.getTickedTimeMs(), pruneEpoch: this.epoch };
  }

  onSeek(timeMs: number) {
    if (!Number.isFinite(timeMs) || timeMs < 0) throw RangeError('Invalid Store history time');
    // Allow 1 ns of accumulated tick rounding, as in the physics clock.
    // Keep recorded times intact for checkpoint comparisons.
    const roundingMs = 1e-6;
    let index = this.frames.length - 1;
    while (index > 0 && this.frames[index].tickedTimeMs - timeMs > roundingMs) index--;
    this.seek(index, timeMs);
  }

  travelToIndex(index: number) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.frames.length) throw RangeError('Invalid Store history index');
    this.seek(index, this.time);
  }

  private seek(index: number, timeMs: number) {
    this.assertWritable();
    this.cursor = index;
    this.time = timeMs;
    this.apply(this.frames[index].state);
  }

  restoreFromDump(dump: StoreHistoryDump<State>, options?: { tickedTimeMs?: number }) {
    this.assertWritable();
    const prepared = this.prepareRestore(dump, options?.tickedTimeMs);
    this.install(prepared);
    this.apply(this.frames[this.cursor].state);
  }

  /** @internal Validate and own an entire history before a checkpoint changes the run. */
  prepareRestore(dump: StoreHistoryDump<State>, tickedTimeMs = dump.tickedTimeMs) {
    if (!Array.isArray(dump.frames) || !dump.frames.length || dump.frames.length > MAX_STORE_HISTORY_FRAMES
      || !isRecord(dump.initialState) || !Number.isSafeInteger(dump.currentFrameIndex) || !dump.frames[dump.currentFrameIndex]
      || !Number.isFinite(tickedTimeMs) || tickedTimeMs < 0)
      throw Error('Invalid Store history dump');
    const initial = snapshotStore(dump.initialState as State);
    const frames: StoreHistoryFrame<State>[] = [];
    for (const frame of dump.frames) {
      const previous = frames.at(-1);
      if (!frame || !isRecord(frame.state) || typeof frame.reason !== 'string' || !frame.reason.length || frame.reason.length > 128
        || !Number.isFinite(frame.timestamp) || frame.timestamp < 0
        || !Number.isFinite(frame.tickedTimeMs) || frame.tickedTimeMs < (previous?.tickedTimeMs ?? 0))
        throw Error('Invalid Store history frame');
      const state = snapshotStore(frame.state as State, previous?.state);
      const operations = previous && frame.operations !== undefined ? readStoreOperations(frame.operations) : undefined;
      if (previous && operations && JSON.stringify(applyStoreOperations(previous.state, previous.state, operations)) !== JSON.stringify(state))
        throw Error('Store operations do not reconstruct their commit');
      frames.push({ state, reason: frame.reason, timestamp: frame.timestamp, tickedTimeMs: frame.tickedTimeMs,
        ...(operations && { operations }) });
    }
    return { initial, frames, cursor: dump.currentFrameIndex, time: tickedTimeMs };
  }

  /** @internal Install the validated history as part of publishing a checkpoint. */
  install(prepared: ReturnType<StoreHistory<State>['prepareRestore']>, includesInitial = false) {
    this.initial = prepared.initial;
    this.frames = prepared.frames;
    this.cursor = prepared.cursor;
    this.time = prepared.time;
    this.continuousStart = includesInitial ? -1 : 0;
    this.epoch++;
  }

  /** Apply compatible initial-state changes while retaining changes already made by historical commits. */
  mergeFrom(source: StoreHistoryDump<State> | StoreHistory<State>, options?: { requireOperations?: boolean }): boolean {
    this.assertWritable();
    try {
      const dump = source instanceof StoreHistory ? source.dump() : source;
      const original = this.prepareRestore(dump);
      const sameInitial = JSON.stringify(original.initial) === JSON.stringify(this.initial);
      let previous = original.initial;
      // The first retained entry may already include writes made before pruning.
      let migrated = this.initial;
      const frames = original.frames.map((frame, index) => {
        // In v2 even equal values may represent different targets. Only the
        // original initial frame can be migrated without operation evidence.
        if (options?.requireOperations && !frame.operations && (JSON.stringify(previous) !== JSON.stringify(frame.state)
          || this.tracksReplacements() && (index !== 0 || frame.reason !== 'init' || frame.tickedTimeMs !== 0)))
          throw Error('Store operation history is incomplete');
        if (sameInitial) {
          previous = frame.state;
          return frame;
        }
        migrated = frame.operations ? applyStoreOperations(previous, migrated, frame.operations)
          : snapshotStore(applyChanges(previous, frame.state, migrated) as State, migrated);
        previous = frame.state;
        return { ...frame, state: migrated };
      });
      if (sameInitial) {
        this.install(original);
        this.apply(this.frames[this.cursor].state);
      } else this.restoreFromDump({ ...dump, frames, initialState: this.initial });
      return true;
    } catch { return false; }
  }

  /** @internal Called at step settlement before notifying readers. */
  settle(commits: readonly StoreCommit<State>[], timeMs: number, cutoffMs: number, gap = false, retained = 0) {
    this.time = timeMs;
    if (commits.length) {
      if (this.cursor < this.frames.length - 1) {
        this.frames.length = this.cursor + 1;
        if (this.continuousStart > this.cursor) this.continuousStart = this.cursor;
        this.epoch++;
      }
      const tickedTimeMs = Math.max(this.time, this.frames.at(-1)!.tickedTimeMs);
      this.frames.push(...commits.map(commit => ({ ...commit, tickedTimeMs })));
      this.cursor = this.frames.length - 1;
    }
    if (gap) this.continuousStart = this.cursor;
    const remove = firstRetainedHistoryIndex(this.frames, this.cursor, cutoffMs, retained);
    if (remove) {
      this.frames.splice(0, remove);
      const { operations: _past, ...first } = this.frames[0];
      this.frames[0] = first;
      this.cursor -= remove;
      this.continuousStart = Math.max(0, this.continuousStart - remove);
      this.epoch++;
    }
  }

  /** @internal A native checkpoint supplies an absolute Store baseline. */
  reset(state: StoreSnapshot<State>, timeMs: number) {
    this.frames = [{ state, reason: 'checkpoint', tickedTimeMs: timeMs, timestamp: Date.now() }];
    this.cursor = 0;
    this.continuousStart = 0;
    this.time = timeMs;
    this.epoch++;
  }
}

function isRecord(value: unknown): value is StoreObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Replay only the changes made by a commit onto the migrated state. */
function applyChanges(before: StoreObject, after: StoreObject, base: StoreObject): StoreObject {
  const result: StoreObject = { ...base };
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key)) delete result[key];
  }
  for (const [key, value] of Object.entries(after)) {
    const prior = Object.hasOwn(before, key) ? before[key] : undefined;
    if (prior === value || Array.isArray(prior) && Array.isArray(value) && JSON.stringify(prior) === JSON.stringify(value)) continue;
    let next = value;
    if (isRecord(prior) && isRecord(value)) {
      const target = Object.hasOwn(base, key) ? base[key] : undefined;
      if (!isRecord(target)) {
        if (JSON.stringify(prior) === JSON.stringify(value)) continue;
        throw Error('Incompatible Store history field');
      }
      next = applyChanges(prior, value, target);
    }
    Object.defineProperty(result, key, { value: next, writable: true, enumerable: true, configurable: true });
  }
  return result;
}

function copy<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
