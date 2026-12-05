import type { ControlledPlaytestStore, PlaytestController, PlaytestObject } from './game.js';
import type { StoreSelector, StoreSnapshot } from './store.js';

/** Native scroll offsets in pixels, increasing down and to the right. */
export type PlaytestScrollOffset = { x: number; y: number };

export interface PlaytestScrollViewport {
  read(): PlaytestScrollOffset;
  write(offset: Readonly<PlaytestScrollOffset>): void;
  subscribe(change: () => void): () => void;
}

export function isPlaytestScrollOffset(value: unknown): value is PlaytestScrollOffset {
  if (!value || typeof value !== 'object') return false;
  const { x, y } = value as Partial<PlaytestScrollOffset>;
  return typeof x === 'number' && typeof y === 'number'
    && Number.isSafeInteger(x) && x >= 0 && Number.isSafeInteger(y) && y >= 0;
}

function sameOffset(a: Readonly<PlaytestScrollOffset>, b: Readonly<PlaytestScrollOffset>) {
  return a.x === b.x && a.y === b.y;
}

/**
 * Bind a native scrolling viewport to a replayable Store slice.
 * The key identifies the current binding in gameplay state, including after a checkpoint restore.
 */
export function bindPlaytestScroll<State extends PlaytestObject>(options: {
  store: ControlledPlaytestStore<State>;
  playtest: PlaytestController<State>;
  viewport: PlaytestScrollViewport;
  effect: string;
  select: StoreSelector<State, PlaytestScrollOffset>;
  bindingKey(state: StoreSnapshot<State>): string;
}) {
  const { store, playtest, viewport, effect, select, bindingKey } = options;
  const scope = store.createScope(select);
  let closed = false;
  let projecting = false;
  let presentedKey: string | undefined;

  function present(state: StoreSnapshot<State>) {
    const offset = select(state);
    if (closed) return;
    if (!offset) { presentedKey = undefined; return; }
    if (!isPlaytestScrollOffset(offset)) throw Error('Invalid Store scroll offset');
    const key = bindingKey(state);
    // A native port may need to cancel an active gesture even at the same offset.
    if (presentedKey === key && sameOffset(viewport.read(), offset)) return;
    projecting = true;
    try {
      viewport.write(offset);
      if (!sameOffset(viewport.read(), offset)) throw Error('Native scroll offset differs from Store');
      presentedKey = key;
    } finally { projecting = false; }
  }

  const unsubscribe = viewport.subscribe(() => {
    if (closed || projecting) return;
    const state = store.reader.getSnapshot();
    if (!select(state)) return;
    const offset = viewport.read();
    if (!isPlaytestScrollOffset(offset) || !playtest.inputEffect(effect, { binding: bindingKey(state), x: offset.x, y: offset.y }))
      present(state);
  });

  return Object.freeze({
    /** Consume after any binding changes in this step, then call present with the prepared snapshot. */
    advance() {
      if (closed) return;
      const state = store.read();
      const expectedTarget = select(state);
      const sample = store.external(effect).at(-1);
      if (!expectedTarget || !isPlaytestScrollOffset(sample) || !('binding' in sample) || sample.binding !== bindingKey(state)) return;
      return scope.writeback({ x: sample.x, y: sample.y }, { expectedTarget });
    },
    /** Applies committed or staged offsets without recording another input. */
    present,
    dispose() {
      if (closed) return;
      closed = true;
      playtest.cancelInputEffect(effect);
      unsubscribe();
    },
  });
}
