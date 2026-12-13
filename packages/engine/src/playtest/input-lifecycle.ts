/** Versioned physical input is optional. The existing action and pointer payloads
 * remain the authoritative input stream for replay, including legacy archives. */
export type PlaytestInputSample = {
  device: 'keyboard' | 'mouse' | 'touch' | 'gamepad';
  control: string;
  pressId: number;
  focus: number;
  sequence: number;
  phase: 'down' | 'move' | 'up' | 'cancel';
  downMs: number;
  sampleMs: number;
  offsetMs: number;
  action?: string;
  pointerId?: number;
  x?: number;
  y?: number;
};
export type PlaytestInputEvidence = {
  version: 1;
  source: string;
  captureId: number;
  through: number;
  samples: PlaytestInputSample[];
  held: PlaytestInputSample[];
};
export interface PlaytestInputMap {
  /** KeyboardEvent.code or Gamepad{index}.Button{index}. Never capture typed text. */
  keys: Readonly<Record<string, string>>;
  /** Opt in only when the game's pointer surface is the complete canvas. */
  canvasPointers?: true;
}
export interface PlaytestInputBatch extends PlaytestInputEvidence {
  handoff: boolean;
  sampledAt: number;
}

const uint = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const position = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 1;
export function validPlaytestInputMap(value: unknown): value is PlaytestInputMap {
  if (!value || typeof value !== 'object') return false;
  const map = value as PlaytestInputMap;
  return (
    !!map.keys &&
    typeof map.keys === 'object' &&
    !Array.isArray(map.keys) &&
    Object.keys(map.keys).length <= 32 &&
    (map.canvasPointers === undefined || map.canvasPointers === true) &&
    Object.entries(map.keys).every(
      ([key, action]) =>
        /^(?:[a-zA-Z][a-zA-Z0-9]{0,63}|Gamepad\d{1,2}\.Button\d{1,2})$/.test(key) &&
        typeof action === 'string' &&
        action.length > 0 &&
        action.length <= 128
    )
  );
}
const sampleFields = new Set([
  'device',
  'control',
  'pressId',
  'focus',
  'sequence',
  'phase',
  'downMs',
  'sampleMs',
  'offsetMs',
  'action',
  'pointerId',
  'x',
  'y',
]);
function validSample(s: PlaytestInputSample, actions: readonly string[], pointers: boolean) {
  if (
    !s ||
    typeof s !== 'object' ||
    !uint(s.pressId) ||
    !s.pressId ||
    !uint(s.focus) ||
    !uint(s.sequence) ||
    s.sequence < s.pressId ||
    !uint(s.downMs) ||
    !uint(s.sampleMs) ||
    s.sampleMs < s.downMs ||
    !Number.isSafeInteger(s.offsetMs) ||
    !uint(s.downMs + s.offsetMs) ||
    !uint(s.sampleMs + s.offsetMs) ||
    typeof s.control !== 'string' ||
    s.control.length > 64 ||
    !['down', 'move', 'up', 'cancel'].includes(s.phase) ||
    !Object.keys(s).every((k) => sampleFields.has(k))
  )
    return false;
  if (s.device === 'mouse' || s.device === 'touch')
    return (
      pointers &&
      s.action === undefined &&
      uint(s.pointerId) &&
      (s.device === 'mouse' ? s.pointerId === 0 && s.control === 'Primary' : s.pointerId < 8 && s.control === 'Touch') &&
      position(s.x) &&
      position(s.y)
    );
  return (
    ((s.device === 'keyboard' && /^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(s.control)) ||
      (s.device === 'gamepad' && /^Gamepad\d{1,2}\.Button\d{1,2}$/.test(s.control))) &&
    s.phase !== 'move' &&
    typeof s.action === 'string' &&
    actions.includes(s.action) &&
    s.pointerId === undefined &&
    s.x === undefined &&
    s.y === undefined
  );
}
const sourceKey = (s: PlaytestInputSample) => s.device + ':' + (s.pointerId ?? s.control);
export const samePress = (a: PlaytestInputSample, b: PlaytestInputSample) =>
  a.pressId === b.pressId && a.downMs === b.downMs && a.focus === b.focus && a.action === b.action && sourceKey(a) === sourceKey(b);

export function validPlaytestInputEvidence(
  value: unknown,
  actions: readonly string[],
  pointers: boolean,
  batch = false
): value is PlaytestInputEvidence {
  if (!value || typeof value !== 'object') return false;
  const v = value as PlaytestInputBatch;
  if (
    v.version !== 1 ||
    typeof v.source !== 'string' ||
    !/^[a-zA-Z0-9_.-]{1,80}$/.test(v.source) ||
    !uint(v.captureId) ||
    !v.captureId ||
    !uint(v.through) ||
    !Array.isArray(v.samples) ||
    v.samples.length > 64 ||
    !Array.isArray(v.held) ||
    v.held.length > 32 ||
    (batch && (typeof v.handoff !== 'boolean' || !uint(v.sampledAt) || (!v.handoff && v.held.length !== 0))) ||
    !Object.keys(v).every(
      (k) =>
        ['version', 'source', 'captureId', 'through', 'held', 'samples'].includes(k) ||
        (batch && ['handoff', 'sampledAt'].includes(k))
    )
  )
    return false;
  let last = 0;
  for (const s of v.samples) {
    if (
      !validSample(s, actions, pointers) ||
      s.sequence <= last ||
      s.sequence > v.through ||
      (batch && s.sampleMs > v.sampledAt) ||
      (s.phase === 'down' ? s.sequence !== s.pressId || s.sampleMs !== s.downMs : s.sequence === s.pressId)
    )
      return false;
    last = s.sequence;
  }
  return (
    v.held.every(
      (s) =>
        validSample(s, actions, pointers) &&
        s.sequence <= v.through &&
        (!batch || s.sampleMs <= v.sampledAt) &&
        (s.phase === 'down' ? s.sequence === s.pressId && s.sampleMs === s.downMs : s.phase === 'move' && s.sequence > s.pressId)
    ) &&
    new Set(v.held.map(sourceKey)).size === v.held.length &&
    new Set(v.held.map((s) => s.pressId)).size === v.held.length
  );
}

/** Each capture has a separate sequence fence. A restored press retains the
 * original mapping; a fresh source anchors to its earliest admitted sample. */
export class PlaytestInputLifecycle {
  readonly active = new Map<string, PlaytestInputSample>();
  readonly retained = new Set<string>();
  private restored = new Set<number>();
  private pending: PlaytestInputSample[] = [];
  private offset?: number;
  private clock?: { sample: number; received: number };
  private through = 0;
  constructor(readonly source: string, readonly captureId: number) {}
  restore(batch: PlaytestInputBatch, prior?: PlaytestInputEvidence) {
    if (prior?.source !== this.source || batch.through < prior.through) return;
    for (const contact of batch.held) {
      const previous = prior.held.find((p) => samePress(p, contact));
      if (!previous || contact.sampleMs < previous.sampleMs) continue;
      const sample = { ...contact, offsetMs: previous.offsetMs };
      this.active.set(sourceKey(sample), sample);
      this.restored.add(sample.pressId);
      this.offset ??= sample.offsetMs;
      if (sample.action) this.retained.add(sample.action);
    }
  }
  /** The callbacks queue the exact logical actions / pointer slots consumed by the game. */
  apply(batch: PlaytestInputBatch, previousTime: number, edge: (s: PlaytestInputSample) => boolean) {
    if (batch.source !== this.source || batch.captureId !== this.captureId || (!batch.handoff && batch.through <= this.through))
      return;
    for (const raw of batch.samples) {
      if (raw.sequence <= this.through) continue;
      const key = sourceKey(raw);
      const prior = this.active.get(key);
      if (
        raw.phase === 'down' ? !!prior || this.active.size >= 32 : !prior || !samePress(raw, prior) || raw.sampleMs < prior.sampleMs
      )
        continue;
      const offsetMs = prior?.offsetMs ?? this.offset ?? (previousTime ? previousTime - raw.sampleMs : 0);
      const sample = { ...raw, offsetMs };
      // Several physical keys can own one action. Only its first down and
      // last up are logical edges. Preserve each lifecycle as evidence.
      const shared =
        sample.action && Array.from(this.active.values()).some((p) => p.pressId !== sample.pressId && p.action === sample.action);
      if (!shared && !edge(sample)) continue;
      this.offset ??= offsetMs;
      if (sample.phase === 'down' || sample.phase === 'move') this.active.set(key, sample);
      else this.active.delete(key);
      this.pending.push(sample);
    }
    this.through = batch.through;
    if (this.offset !== undefined) this.clock = { sample: batch.sampledAt + this.offset, received: Date.now() };
  }
  /** A script owns overridden controls until the next genuine hardware down. */
  override(actions: readonly string[], pointers: readonly string[]) {
    for (const [key, sample] of this.active) {
      if (sample.action ? actions.includes(sample.action) : pointers.includes(key)) this.active.delete(key);
    }
  }
  releaseRestored(release: (s: PlaytestInputSample) => void) {
    for (const [key, sample] of this.active) {
      if (!this.restored.has(sample.pressId)) continue;
      this.active.delete(key);
      if (sample.action && [...this.active.values()].some((other) => other.action === sample.action)) continue;
      release(sample);
    }
  }
  get pendingCount() {
    return this.pending.length;
  }
  get hasRetainedInput() {
    return !!this.active.size;
  }
  time(previous: number) {
    return this.clock ? Math.max(previous, this.clock.sample + Math.max(0, Date.now() - this.clock.received)) : undefined;
  }
  snapshot(): PlaytestInputEvidence | undefined {
    if (!this.active.size && !this.pending.length) return;
    const samples = this.pending;
    this.pending = [];
    return {
      version: 1,
      source: this.source,
      captureId: this.captureId,
      through: this.through,
      samples,
      held: [...this.active.values()],
    };
  }
  clear() {
    this.active.clear();
    this.restored.clear();
    this.retained.clear();
    this.offset = this.clock = undefined;
    this.pending = [];
  }
}
