/** JSON gameplay state shared by project sources and the engine SDK. */
export type StoreValue = null | boolean | number | string | StoreValue[] | StoreObject;
export type StoreObject = { [key: string]: StoreValue };
export type StoreSnapshot<T> = { readonly [K in keyof T]: StoreSnapshot<T[K]> };
export type StoreRecipe<T> = (draft: T) => void;
export type StorePath = readonly (string | number)[];

export interface GameStoreReader<T> {
  getSnapshot(): StoreSnapshot<T>;
  getRevision(): number;
  subscribe(listener: () => void): () => void;
}

export interface StoreScope<T> {
  read(): StoreSnapshot<T>;
  update(recipe: StoreRecipe<T>): void;
}

export interface StoreTransaction<T> extends StoreScope<T> {
  /** Scope paths are checked on every access and are valid only for this transaction. */
  scope<U extends object = StoreObject>(path: StorePath): StoreScope<U>;
}

export interface GameStore<T> extends GameStoreReader<T> {
  transact(recipe: (transaction: StoreTransaction<T>) => void): void;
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
        return current(draft);
      } finally {
        visiting.delete(draft);
      }
    }
    return snapshotStore(materialize(root) as T, state);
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

function scopeAt(value: unknown, path: StorePath): Container {
  for (const key of path) {
    if (!isContainer(value) || !Object.hasOwn(value, key)) throw Error('Store scope is unavailable');
    value = Reflect.get(value, key);
  }
  if (!isContainer(value)) throw Error('Store scope must select an object or array');
  return value;
}

/** Owner-private publication API shared by a standalone store and the playtest adapter. */
export function createStorePublisher<T>(initial: StoreSnapshot<T>, onObserverError?: (error: unknown) => void) {
  let value = initial;
  let revision = 0;
  const listeners = new Set<() => void>();
  const reader: GameStoreReader<T> = Object.freeze({
    getSnapshot: () => value,
    getRevision: () => revision,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
  return { reader, publish(next: StoreSnapshot<T>) {
    if (Object.is(value, next)) return false;
    value = next;
    revision++;
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try { listener(); }
      catch (error) {
        try { onObserverError?.(error); } catch { /* Observer failures cannot change a committed revision. */ }
      }
    }
    return true;
  } };
}

export function createGameStore<T extends StoreObject | StoreValue[]>(initial: T,
  options: { onObserverError?: (error: unknown) => void } = {}): GameStore<T> {
  const publisher = createStorePublisher<T>(snapshotStore(initial), options.onObserverError);
  let active = false;
  return Object.freeze({ ...publisher.reader,
    transact(recipe: (transaction: StoreTransaction<T>) => void) {
      if (active) throw Error('Store transactions cannot reenter');
      const base = publisher.reader.getSnapshot();
      let next = base;
      let open = true;
      let writing = false;
      let failure: { error: unknown } | undefined;
      const assertOpen = () => {
        if (!open) throw Error('Store transaction has ended');
        if (failure) throw failure.error;
      };
      const update = (change: () => StoreSnapshot<T>) => {
        assertOpen();
        try {
          if (writing) throw Error('Store recipes cannot reenter');
          writing = true;
          next = change();
        } catch (error) {
          failure ??= { error };
          throw error;
        } finally {
          writing = false;
        }
      };
      const transaction: StoreTransaction<T> = Object.freeze({
        read: () => { assertOpen(); return next; },
        update: (change: StoreRecipe<T>) => update(() => applyStoreRecipe(next, change)),
        scope<U extends object>(path: StorePath): StoreScope<U> {
          assertOpen();
          const keys = [...path];
          return Object.freeze({
            read: () => { assertOpen(); return readStoreScope<U>(next, keys); },
            update: (change: StoreRecipe<U>) => update(() => updateStoreScope(next, keys, change)),
          });
        },
      });
      active = true;
      try {
        requireSynchronous(recipe(transaction), 'Store transactions');
        assertOpen();
        open = false;
        publisher.publish(snapshotStore(next as T, base));
      } finally {
        open = false;
        active = false;
      }
    },
  });
}
