/** JSON gameplay state shared by project sources and the engine SDK. */
export type StoreValue = null | boolean | number | string | StoreValue[] | StoreObject;
export type StoreObject = { [key: string]: StoreValue };
export type StoreSnapshot<T> = { readonly [K in keyof T]: StoreSnapshot<T[K]> };
export type StoreRecipe<T> = (draft: T) => void;
export type StorePath = readonly (string | number)[];

export function selectStoreValue<Value>(store: Value, field: string): Value | undefined {
  if (field === '') return store;
  if (typeof field !== 'string' || !field.startsWith('/') || /~(?![01])/.test(field))
    throw Error('Expected a JSON Pointer (e.g. /player/position/x)');
  let value: Value | undefined = store;
  for (const token of field.slice(1).split('/')) {
    const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!value || typeof value !== 'object' || Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key)
      || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, Value>)[key];
  }
  return value;
}

export interface GameStoreReader<T> {
  getSnapshot(): StoreSnapshot<T>;
  subscribe(listener: () => void): () => void;
}

export interface StoreScope<T> {
  read(): StoreSnapshot<T>;
  update(recipe: StoreRecipe<T>): void;
  commitChange(reason: string, recipe: StoreRecipe<T>): void;
}

type StoreDraft<T> = { -readonly [K in keyof T]: StoreDraft<T[K]> };
export type StoreSelector<T, Slice extends object> = (state: StoreSnapshot<T>) => Slice | undefined;

export type StoreWritebackResult =
  | { readonly status: 'confirmed' | 'superseded' }
  | { readonly status: 'failed'; readonly error: unknown };

export interface StoreWritebackReceipt {
  readonly status: 'pending' | StoreWritebackResult['status'];
  readonly settled: Promise<StoreWritebackResult>;
}

export interface StoreWritebackOptions<T> {
  /** Reject a stale sample before writing. Use the gameplay snapshot captured with the sample. */
  readonly expectedTarget?: StoreSnapshot<T> | undefined;
}

/** A reusable scope on one root Store. Its Reader follows published presentation snapshots. */
export interface GameStoreScope<T extends object> {
  readonly reader: GameStoreReader<T | undefined>;
  read(): StoreSnapshot<T> | undefined;
  update(recipe: StoreRecipe<StoreDraft<T>>): void;
  commitChange(reason: string, recipe: StoreRecipe<StoreDraft<T>>): void;
  /** Apply fields in the current step. A receipt confirms only after publication. */
  writeback(patch: Partial<StoreSnapshot<T>>, options?: StoreWritebackOptions<T>): StoreWritebackReceipt;
  createScope<U extends object>(select: StoreSelector<T, U>): GameStoreScope<U>;
}

type Container = Record<string, unknown> | unknown[];

function isContainer(value: unknown): value is Container {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return Array.isArray(value) || prototype === Object.prototype || prototype === null;
}

function setData(target: Container, key: PropertyKey, value: unknown) {
  Object.defineProperty(target, key, { value, writable: true, configurable: true, enumerable: true });
}

const snapshots = new WeakSet<object>();
const writeTargets = new WeakMap<object, object>();
const MAX_DEPTH = 16;

export function requireSynchronous(result: unknown, operation: string): void {
  if (result !== null && (typeof result === 'object' || typeof result === 'function')
      && typeof (result as PromiseLike<unknown>).then === 'function') {
    void Promise.resolve(result).catch(() => {});
    throw Error(operation + ' must be synchronous');
  }
}

/** Canonical owned DTOs. Reconcile equal branches against the previous snapshot. */
export function snapshotStore<T>(candidate: T, previous?: StoreSnapshot<T>): StoreSnapshot<T> {
  return reconcileStore(candidate, previous);
}

function reconcileStore<T>(candidate: T, previous?: StoreSnapshot<T>, edited?: WeakMap<Container, Container>): StoreSnapshot<T> {
  const parents = new Set<object>();
  function visit(value: unknown, old: unknown, depth: number): unknown {
    if (depth > MAX_DEPTH) throw Error('Store data nested too deeply');
    if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value === 0 ? 0 : value;
    if (!isContainer(value) || parents.has(value)) throw Error('Invalid Store data');
    if (value === old && snapshots.has(value)) return value;
    parents.add(value);
    try {
      const array = Array.isArray(value);
      const entries = Object.getOwnPropertyDescriptors(value);
      if (Object.getOwnPropertySymbols(value).length) throw Error('Invalid Store data');
      const keys = Object.keys(entries).filter(key => !array || key !== 'length').sort();
      if (array && (keys.length !== value.length
          || keys.some(key => !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length))) {
        throw Error('Store arrays must be dense');
      }
      const sameShape = isContainer(old) && Array.isArray(old) === array;
      const oldEntries = sameShape ? Object.getOwnPropertyDescriptors(old) : undefined;
      let equal = !!oldEntries && Object.keys(oldEntries).length === Object.keys(entries).length;
      const result: Container = array ? [] : {};
      for (const key of keys) {
        const descriptor = entries[key];
        if (!descriptor?.enumerable || !('value' in descriptor)) throw Error('Store fields must be enumerable data properties');
        const before = oldEntries && Object.hasOwn(oldEntries, key) ? oldEntries[key] : undefined;
        const child = visit(descriptor.value, before?.value, depth + 1);
        if (!before || !Object.is(child, before.value)) equal = false;
        setData(result, key, child);
      }
      if (equal && old && typeof old === 'object' && snapshots.has(old)) return old;
      // Only in-place draft edits at the same path inherit the tracked target.
      const source = edited?.get(value);
      const target = source && source === old && writeTargets.get(source);
      if (target) writeTargets.set(result, target);
      snapshots.add(result);
      return Object.freeze(result);
    } finally {
      parents.delete(value);
    }
  }
  return visit(candidate, previous, 0) as StoreSnapshot<T>;
}

/** No mutable candidate or draft is retained outside a synchronous recipe. */
export function applyStoreRecipe<T>(state: StoreSnapshot<T>, recipe: StoreRecipe<T>): StoreSnapshot<T> {
  if (!isContainer(state)) throw Error('Store draft requires an object or array');
  type Draft = { source: Container; shadow?: Container; children: Map<PropertyKey, Draft>; proxy: Container };
  const proxies = new WeakMap<object, Draft>();
  const revoke: (() => void)[] = [];
  const current = (draft: Draft) => draft.shadow ?? draft.source;
  const editable = (draft: Draft) => draft.shadow ??= Array.isArray(draft.source)
    ? draft.source.slice() : { ...draft.source };
  function open(source: Container): Draft {
    const target: Container = Array.isArray(source) ? [] : {};
    const node: Draft = { source, children: new Map(), proxy: target };
    const draft = Proxy.revocable(target, {
      get(_target, key, receiver) {
        const snapshot = current(node);
        const value = Reflect.get(snapshot, key, receiver);
        if (!Object.hasOwn(snapshot, key) || !isContainer(value)) return value;
        if (proxies.has(value)) return value;
        let child = node.children.get(key);
        if (!child || child.source !== value) {
          child = open(value);
          node.children.set(key, child);
        }
        return child.proxy;
      },
      set(_target, key, value) {
        const destination = editable(node);
        node.children.delete(key);
        if (Array.isArray(destination) && key === 'length') return Reflect.set(destination, key, value);
        setData(destination, key, value);
        return true;
      },
      deleteProperty(_target, key) {
        node.children.delete(key);
        return Reflect.deleteProperty(editable(node), key);
      },
      has: (_target, key) => Reflect.has(current(node), key),
      ownKeys: () => Reflect.ownKeys(current(node)),
      getOwnPropertyDescriptor(_target, key) {
        const value = Reflect.getOwnPropertyDescriptor(current(node), key);
        if (!value) return;
        return { value: Reflect.get(node.proxy, key), writable: true, enumerable: value.enumerable,
          configurable: !Array.isArray(target) || key !== 'length' };
      },
      defineProperty: () => false,
      setPrototypeOf: () => false,
      preventExtensions: () => false,
    });
    node.proxy = draft.proxy;
    proxies.set(node.proxy, node);
    revoke.push(draft.revoke);
    return node;
  }
  const root = open(state);
  try {
    requireSynchronous(recipe(root.proxy as T), 'Store recipes');
    // Traverse only edited paths before canonical reconciliation with the original.
    const visiting = new Set<Draft>();
    let edited: WeakMap<Container, Container> | undefined;
    function materialize(draft: Draft): Container {
      if (visiting.has(draft)) throw Error('Invalid Store data');
      visiting.add(draft);
      try {
        for (const key of Reflect.ownKeys(current(draft))) {
          if (Array.isArray(current(draft)) && key === 'length') continue;
          const value = Reflect.get(current(draft), key);
          const child = draft.children.get(key) ?? (isContainer(value) ? proxies.get(value) : undefined);
          if (child) {
            const next = materialize(child);
            if (next !== value) setData(editable(draft), key, next);
          }
        }
        if (draft.shadow && writeTargets.has(draft.source))
          (edited ??= new WeakMap()).set(draft.shadow, draft.source);
        return current(draft);
      } finally {
        visiting.delete(draft);
      }
    }
    const value = materialize(root);
    return reconcileStore(value as T, state, edited);
  } finally {
    for (const dispose of revoke) dispose();
  }
}

export function updateStoreScope<T, U extends object>(
  state: StoreSnapshot<T>, path: StorePath, recipe: StoreRecipe<U>,
): StoreSnapshot<T> {
  return applyStoreRecipe(state, draft => recipe(scopeAt(draft, path) as U));
}

export function readStoreScope<U extends object>(value: unknown, path: StorePath): StoreSnapshot<U> {
  return scopeAt(value, path) as StoreSnapshot<U>;
}

function valueAtPath(value: unknown, path: StorePath): unknown {
  for (const key of path) {
    if (!isContainer(value) || !Object.hasOwn(value, key)) return undefined;
    value = Reflect.get(value, key);
  }
  return value;
}

function scopeAt(value: unknown, path: StorePath): Container {
  const target = valueAtPath(value, path);
  if (target === undefined) throw Error('Store scope is unavailable');
  if (!isContainer(target)) throw Error('Store scope must select an object or array');
  return target;
}

// Snapshots own a tree, including when input properties share one source object.
// Index each immutable tree once for all scopes resolving against it.
const scopePaths = new WeakMap<object, WeakMap<object, StorePath>>();
function findScopePath(root: object, target: object): StorePath | undefined {
  if (root === target) return [];
  let index = scopePaths.get(root);
  if (!index) {
    index = new WeakMap();
    function visit(container: object, path: StorePath) {
      index!.set(container, path);
      for (const [key, value] of Object.entries(container)) {
        if (isContainer(value)) visit(value, [...path, key]);
      }
    }
    visit(root, []);
    scopePaths.set(root, index);
  }
  return index.get(target);
}

type ScopeLocation<T> = { value: StoreSnapshot<T>; path: StorePath };
function createScopeLocator<T extends object, U extends object>(select: StoreSelector<T, U>) {
  let path: StorePath | undefined;
  return (root: StoreSnapshot<T>): ScopeLocation<U> | undefined => {
    const value = select(root);
    if (value === undefined) return;
    if (!isContainer(value)) path = undefined;
    else if (!path || valueAtPath(root, path) !== value) path = findScopePath(root, value);
    if (!path) throw Error('Store selector must select an object or array from its current snapshot');
    return { value, path };
  };
}

export type StageStoreWriteback<State> = (snapshot: StoreSnapshot<State>) => {
  value: StoreSnapshot<State>;
  check(staged: StoreSnapshot<State>, published: StoreSnapshot<State>): boolean;
} | undefined;

export function createGameStoreScope<State extends object, Slice extends object>(
  root: GameStoreReader<State>, readRoot: () => StoreSnapshot<State>,
  editRoot: (change: (value: StoreSnapshot<State>) => StoreSnapshot<State>, reason?: string) => void,
  writebackRoot: (stage: StageStoreWriteback<State>) => StoreWritebackReceipt,
  select: StoreSelector<State, Slice>,
): GameStoreScope<Slice> {
  function scope<T extends object>(locate: (snapshot: StoreSnapshot<State>) => ScopeLocation<T> | undefined): GameStoreScope<T> {
    let observed: StoreSnapshot<State> | undefined;
    let selected: StoreSnapshot<T> | undefined;
    const getSnapshot = () => {
      const snapshot = root.getSnapshot();
      if (snapshot !== observed) {
        selected = locate(snapshot)?.value;
        observed = snapshot;
      }
      return selected;
    };
    getSnapshot();
    const reader: GameStoreReader<T | undefined> = Object.freeze({
      getSnapshot,
      subscribe(listener: () => void) {
        let previous = getSnapshot();
        return root.subscribe(() => {
          const next = getSnapshot();
          if (Object.is(previous, next)) return;
          previous = next;
          listener();
        });
      },
    });
    const update = (recipe: StoreRecipe<StoreDraft<T>>, reason?: string) => editRoot(snapshot => {
      const location = locate(snapshot);
      if (!location) throw Error('Store scope is unavailable');
      return updateStoreScope<State, StoreDraft<T>>(snapshot, location.path, recipe);
    }, reason);
    return Object.freeze({
      reader,
      read: () => locate(readRoot())?.value,
      update: (recipe: StoreRecipe<StoreDraft<T>>) => update(recipe),
      commitChange: (reason: string, recipe: StoreRecipe<StoreDraft<T>>) => update(recipe, reason),
      writeback(patch: Partial<StoreSnapshot<T>>, options?: StoreWritebackOptions<T>) {
        return writebackRoot(snapshot => {
          const location = locate(snapshot);
          if (!location || options && Object.hasOwn(options, 'expectedTarget') && options.expectedTarget !== location.value)
            return;
          if (!isContainer(patch)) throw Error('Store writeback requires a field patch');
          const fields = Object.entries(snapshotStore(patch));
          const target = writeTargets.get(location.value) ?? {};
          writeTargets.set(location.value, target);
          const value = updateStoreScope<State, StoreDraft<T>>(snapshot, location.path, draft => {
            for (const [key, field] of fields) Reflect.set(draft, key, field);
          });
          const written = readStoreScope<T>(value, location.path);
          const keys = fields.map(([key]) => key);
          return { value, check(staged, published) {
            const selected = locate(published);
            if (!selected) return false;
            const current = readStoreScope<T>(staged, selected.path);
            return writeTargets.get(current) === target
              && keys.every(key => Object.hasOwn(current, key) && Object.is(Reflect.get(current, key), Reflect.get(written, key)));
          } };
        });
      },
      createScope<U extends object>(select: StoreSelector<T, U>) {
        const locateChild = createScopeLocator(select);
        return scope<U>(snapshot => {
          const parent = locate(snapshot);
          if (!parent) return;
          const child = locateChild(parent.value);
          return child && { value: child.value, path: [...parent.path, ...child.path] };
        });
      },
    });
  }
  return scope<Slice>(createScopeLocator(select));
}

/** Publication belongs to the controlled Store, while consumers only get a reader. */
export function createStorePublisher<T>(initial: StoreSnapshot<T>) {
  let value = initial;
  const listeners = new Set<() => void>();
  const reader: GameStoreReader<T> = Object.freeze({
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
  return { reader, publish(next: StoreSnapshot<T>) {
    if (Object.is(value, next)) return;
    value = next;
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try { listener(); }
      catch { /* Observer failures cannot change a committed snapshot. */ }
    }
  } };
}
