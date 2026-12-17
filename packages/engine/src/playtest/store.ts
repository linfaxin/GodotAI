/** JSON gameplay state shared by project sources and the engine SDK. */
export type StoreValue = null | boolean | number | string | StoreValue[] | StoreObject;
export type StoreObject = { [key: string]: StoreValue };
export type StoreSnapshot<T> = { readonly [K in keyof T]: StoreSnapshot<T[K]> };
export type StoreRecipe<T> = (draft: T) => void;
/** @internal A scoped edit resolves its target just before it runs in a batch. */
export type StoreMutation<T> = (draft: T, inspect: <U>(select: (root: StoreSnapshot<T>) => U) => U) => void;
export type StorePath = readonly (string | number)[];
type StoreOperationValue = null | boolean | number | string | readonly StoreOperationValue[]
  | { readonly [key: string]: StoreOperationValue };
export type StoreOperation = { readonly kind: 'delete'; readonly path: readonly string[] }
  | { readonly kind: 'set' | 'array'; readonly path: readonly string[]; readonly value: StoreOperationValue };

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
export const MAX_STORE_OPERATIONS = 256;
const arrayIndex = (key: PropertyKey) => typeof key === 'string' && /^(0|[1-9]\d*)$/.test(key);
type StoreEdit = { source: Container; assigned?: Set<PropertyKey>; structural: boolean };
const recipeOperations = new WeakMap<object, WeakMap<object, readonly StoreOperation[]>>();

/** Only a recipe run against this exact snapshot supplies an operation log. */
export function storeRecipeOperations(before: object, after: object): readonly StoreOperation[] | undefined {
  return recipeOperations.get(after)?.get(before);
}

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

function reconcileStore<T>(candidate: T, previous?: StoreSnapshot<T>, options?: {
  edits?: WeakMap<Container, StoreEdit>;
  preserveReplacements?: boolean;
  resolve?: (value: Container) => Container;
  presentedSource?: StoreSnapshot<T>;
}): StoreSnapshot<T> {
  const parents = new Set<object>();
  function visit(input: unknown, old: unknown, depth: number, priorInput?: unknown): unknown {
    if (depth > MAX_DEPTH) throw Error('Store data nested too deeply');
    // The reader may have retained an equal but older branch. If the frozen
    // gameplay input hasn't changed at this path, its projection is still valid.
    if (priorInput !== undefined && input === priorInput) return old;
    if (input === null || typeof input === 'boolean' || typeof input === 'string') return input;
    if (typeof input === 'number' && Number.isFinite(input)) return input === 0 ? 0 : input;
    if (!isContainer(input)) throw Error('Invalid Store data');
    // A newly assigned array or object can contain proxies from an earlier read
    // (e.g. items = [...items]). Resolve them before comparing snapshot sources.
    const value = options?.resolve ? options.resolve(input) : input;
    if (parents.has(value)) throw Error('Invalid Store data');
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
        const child = visit(descriptor.value, before?.value, depth + 1,
          before && isContainer(priorInput) && Object.hasOwn(priorInput, key) ? Reflect.get(priorInput, key) : undefined);
        if (!before || !Object.is(child, before.value)) equal = false;
        setData(result, key, child);
      }
      const source = options?.edits?.get(value)?.source;
      if (equal && (!options?.preserveReplacements || depth === 0 || source === old)
        && old && typeof old === 'object' && snapshots.has(old)) return old;
      // Only in-place draft edits at the same path inherit the tracked target.
      const target = source && source === old && writeTargets.get(source);
      if (target) writeTargets.set(result, target);
      snapshots.add(result);
      return Object.freeze(result);
    } finally {
      parents.delete(value);
    }
  }
  return visit(candidate, previous, 0, options?.presentedSource) as StoreSnapshot<T>;
}

/** No mutable candidate or draft is retained outside a synchronous recipe. */
export function applyStoreRecipe<T>(state: StoreSnapshot<T>, recipe: StoreRecipe<T>, recordOperations = false,
  preserveReplacements = false): StoreSnapshot<T> {
  return applyStoreBatch(state, [draft => recipe(draft)], recordOperations, preserveReplacements);
}

/** @internal One revocable draft for a single round of compatibility edits. */
export function applyStoreBatch<T>(state: StoreSnapshot<T>, recipes: readonly StoreMutation<T>[],
  recordOperations: boolean, preserveReplacements: boolean): StoreSnapshot<T> {
  if (!isContainer(state)) throw Error('Store draft requires an object or array');
  type Draft = StoreEdit & { shadow?: Container; children: Map<PropertyKey, Draft>; proxy: Container };
  const proxies = new WeakMap<object, Draft>();
  const revoke: (() => void)[] = [];
  let selecting = false;
  const current = (draft: Draft) => draft.shadow ?? draft.source;
  const editable = (draft: Draft) => draft.shadow ??= Array.isArray(draft.source)
    ? draft.source.slice() : { ...draft.source };
  function unchanged(node: Draft): boolean {
    if (node.shadow) return false;
    for (const child of node.children.values()) if (!unchanged(child)) return false;
    return true;
  }
  function open(source: Container): Draft {
    const target: Container = Array.isArray(source) ? [] : {};
    const node: Draft = { source, structural: false, children: new Map(), proxy: target };
    const draft = Proxy.revocable(target, {
      get(_target, key, receiver) {
        const snapshot = current(node);
        const value = Reflect.get(snapshot, key, receiver);
        if (!Object.hasOwn(snapshot, key) || !isContainer(value)) return value;
        // A selector can compare against read() by identity, even after a sibling edit.
        if (selecting) {
          const draft = proxies.get(value) ?? node.children.get(key);
          const original = draft?.source ?? value;
          if (snapshots.has(original) && (!draft || unchanged(draft))) return original;
        }
        if (proxies.has(value)) return value;
        let child = node.children.get(key);
        if (!child || child.source !== value) {
          child = open(value);
          node.children.set(key, child);
        }
        return child.proxy;
      },
      set(_target, key, value) {
        if (selecting) throw Error('Store selectors are read-only');
        const destination = editable(node);
        node.children.delete(key);
        if (recordOperations) (node.assigned ??= new Set()).add(key);
        if (Array.isArray(destination)) {
          if (key === 'length') {
            if (recordOperations) node.structural ||= value !== destination.length;
            return Reflect.set(destination, key, value);
          }
          if (recordOperations && arrayIndex(key)) {
            const moved = isContainer(value) && proxies.get(value);
            node.structural ||= Number(key) >= destination.length || !!moved && moved.source !== Reflect.get(destination, key);
          }
        }
        setData(destination, key, value);
        return true;
      },
      deleteProperty(_target, key) {
        if (selecting) throw Error('Store selectors are read-only');
        node.children.delete(key);
        if (recordOperations && Array.isArray(node.source) && arrayIndex(key) && Object.hasOwn(current(node), key)) node.structural = true;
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
  function inspect<U>(select: (root: StoreSnapshot<T>) => U) {
    // v1 resolves each edit on its own immutable pre-edit snapshot.
    if (!preserveReplacements || unchanged(root)) return select(state);
    selecting = true;
    try { return select(root.proxy as StoreSnapshot<T>); }
    finally { selecting = false; }
  }
  try {
    for (const recipe of recipes) requireSynchronous(recipe(root.proxy as T, inspect), 'Store recipes');
    // Traverse only edited paths before canonical reconciliation with the original.
    const visiting = new Set<Draft>();
    const edits = new WeakMap<Container, StoreEdit>();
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
        if (draft.shadow) edits.set(draft.shadow, draft);
        return current(draft);
      } finally {
        visiting.delete(draft);
      }
    }
    const value = materialize(root);
    const next = reconcileStore(value as T, state, { edits, preserveReplacements, resolve: preserveReplacements ? item => {
      const child = proxies.get(item);
      return child ? materialize(child) : item;
    } : undefined });
    if (recordOperations && next !== state && isContainer(next)) {
      const operations = collectStoreOperations(state, next, value, edits, preserveReplacements);
      if (operations) recipeOperations.set(next, new WeakMap([[state, operations]]));
    }
    return next;
  } finally {
    for (const dispose of revoke) dispose();
  }
}

function collectStoreOperations(before: unknown, after: unknown, raw: unknown,
  edits: WeakMap<Container, StoreEdit>, preserveReplacements: boolean): readonly StoreOperation[] | undefined {
  const operations: StoreOperation[] = [];
  function visit(before: unknown, after: unknown, raw: unknown, path: string[]) {
    if (operations.length > MAX_STORE_OPERATIONS) return;
    const edit = isContainer(raw) && edits.get(raw);
    if (!edit || edit.source !== before || !isContainer(raw) || !isContainer(after)) {
      if (before !== after) operations.push({ kind: 'set', path, value: after as StoreOperationValue });
      return;
    }
    const source = edit.source;
    if (Array.isArray(source) && edit.structural) {
      if (preserveReplacements && before === after) return;
      operations.push({ kind: 'array', path, value: after as StoreOperationValue });
      return;
    }
    for (const key of Object.keys(source)) {
      if (!Object.hasOwn(after, key)) operations.push({ kind: 'delete', path: [...path, key] });
      if (operations.length > MAX_STORE_OPERATIONS) return;
    }
    for (const [key, value] of Object.entries(after)) {
      const childPath = [...path, key];
      const prior = Object.hasOwn(source, key) ? Reflect.get(source, key) : undefined;
      // For v2 containers, visit checks the draft's source even after a
      // self-assignment. Scalars still record explicit resets to the old value.
      if (edit.assigned?.has(key) && (!preserveReplacements || !isContainer(value)))
        operations.push({ kind: 'set', path: childPath, value: value as StoreOperationValue });
      else visit(prior, value, Reflect.get(raw, key), childPath);
      if (operations.length > MAX_STORE_OPERATIONS) return;
    }
  }
  visit(before, after, raw, []);
  if (operations.length <= MAX_STORE_OPERATIONS)
    return Object.freeze(operations.map(operation => Object.freeze({ ...operation, path: Object.freeze(operation.path) })));
}

/** Validate and own an optional operation log received with a history frame. */
export function readStoreOperations(value: unknown): readonly StoreOperation[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_STORE_OPERATIONS)
    throw Error('Invalid Store operations');
  return Object.freeze(Array.from({ length: value.length }, (_, index): StoreOperation => {
    const entry = Object.getOwnPropertyDescriptor(value, String(index))?.value;
    if (!isContainer(entry) || Array.isArray(entry)) throw Error('Invalid Store operation');
    const descriptors = Object.getOwnPropertyDescriptors(entry);
    const kind = descriptors.kind?.value;
    const rawPath = descriptors.path?.value;
    if (!Array.isArray(rawPath) || rawPath.length > MAX_DEPTH) throw Error('Invalid Store operation path');
    const path = snapshotStore(rawPath) as readonly unknown[];
    if (path.some(key => typeof key !== 'string') || !path.length && (value.length > 1 || kind !== 'set'))
      throw Error('Invalid Store operation path');
    const keys = path as readonly string[];
    if (kind === 'delete' && !descriptors.value) return Object.freeze({ kind, path: keys });
    if ((kind !== 'set' && kind !== 'array') || !descriptors.value || !('value' in descriptors.value)
      || kind === 'array' && !Array.isArray(descriptors.value.value)) throw Error('Invalid Store operation');
    return Object.freeze({ kind, path: keys, value: snapshotStore(descriptors.value.value) as StoreOperationValue });
  }));
}

function equalStoreValue(value: unknown, other: unknown): boolean {
  return value === other || isContainer(value) && isContainer(other) && JSON.stringify(value) === JSON.stringify(other);
}

function sameArrayOrder(before: unknown[], target: unknown[]): boolean {
  if (equalStoreValue(before, target)) return true;
  if (before.length !== target.length) return false;
  const identity = (value: unknown) => {
    if (!isContainer(value) || Array.isArray(value) || !Object.hasOwn(value, 'id')) return;
    const id = value.id;
    if (typeof id === 'string' || typeof id === 'number') return id;
  };
  const ids = before.map(identity);
  return ids.every(id => id !== undefined) && new Set(ids).size === ids.length
    && target.every((entry, index) => identity(entry) === ids[index]);
}

/** Apply recorded edits to a compatible Store while preserving new defaults. */
export function applyStoreOperations<State extends StoreObject>(before: StoreSnapshot<State>, base: StoreSnapshot<State>,
  operations: readonly StoreOperation[]): StoreSnapshot<State> {
  const root = operations[0];
  if (root?.path.length === 0) {
    if (operations.length !== 1 || root.kind !== 'set' || !isContainer(root.value) || Array.isArray(root.value))
      throw Error('Invalid Store root replacement');
    return snapshotStore(root.value as State, base);
  }
  function replay(source: State, target: State) {
    for (const operation of operations) {
      let previous: unknown = source;
      let current: unknown = target;
      if (!operation.path.length) throw Error('Invalid Store root replacement');
      for (const key of operation.path) {
        if (!isContainer(previous) || !isContainer(current) || Array.isArray(previous) !== Array.isArray(current)
          || Array.isArray(previous) && (!Array.isArray(current) || !arrayIndex(key) || !sameArrayOrder(previous, current)))
          throw Error('Incompatible Store operation path');
        previous = Object.hasOwn(previous, key) ? Reflect.get(previous, key) : undefined;
        current = Object.hasOwn(current, key) ? Reflect.get(current, key) : undefined;
      }
      if (operation.kind === 'array' && (!Array.isArray(previous) || !equalStoreValue(previous, current)))
        throw Error('Incompatible Store array edit');
      const key = operation.path.at(-1)!;
      const path = operation.path.slice(0, -1);
      const write = (parent: Container) => {
        if (Array.isArray(parent) && (!arrayIndex(key) || operation.kind === 'delete' || Number(key) > parent.length))
          throw Error('Store arrays must be dense');
        if (operation.kind === 'delete') Reflect.deleteProperty(parent, key);
        else Reflect.set(parent, key, operation.value);
      };
      write(scopeAt(target, path));
      if (source !== target) write(scopeAt(source, path));
    }
  }
  return applyStoreRecipe<State>(base, target => {
    // During migration, compare both trees at the same point in the batch.
    // Earlier writes can create a parent or append an item used by a later edit.
    if (before === base) replay(target, target);
    else applyStoreRecipe<State>(before, source => replay(source, target));
  });
}

export function updateStoreScope<T, U extends object>(
  state: StoreSnapshot<T>, path: StorePath, recipe: StoreRecipe<U>, recordOperations = false, preserveReplacements = false,
): StoreSnapshot<T> {
  return applyStoreRecipe(state, draft => recipe(scopeAt(draft, path) as U), recordOperations, preserveReplacements);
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
    if (snapshots.has(root)) scopePaths.set(root, index);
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

function createStoreReader<T>(root: GameStoreReader<unknown>, getSnapshot: () => StoreSnapshot<T>): GameStoreReader<T> {
  return Object.freeze({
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
}

export function createGameStoreScope<State extends object, Slice extends object>(
  root: GameStoreReader<State>, readRoot: () => StoreSnapshot<State>,
  editRoot: (change: StoreMutation<State>, reason?: string) => void,
  writebackRoot: (stage: StageStoreWriteback<State>) => StoreWritebackReceipt,
  select: StoreSelector<State, Slice>, recordOperations = false, preserveReplacements: () => boolean = () => false,
): GameStoreScope<Slice> {
  function scope<T extends object>(locate: (snapshot: StoreSnapshot<State>) => ScopeLocation<T> | undefined): GameStoreScope<T> {
    let observed: StoreSnapshot<State> | undefined;
    let selected: StoreSnapshot<T> | undefined;
    const getSnapshot = () => {
      const snapshot = root.getSnapshot();
      if (snapshot !== observed) {
        const next = locate(snapshot)?.value;
        // Rebinding an ID or moving an item can change its path without
        // changing the selected value. Keep that subscription stable in v2.
        if (!preserveReplacements() || !equalStoreValue(selected, next)) selected = next;
        observed = snapshot;
      }
      return selected;
    };
    getSnapshot();
    const reader = createStoreReader<T | undefined>(root, getSnapshot);
    const update = (recipe: StoreRecipe<StoreDraft<T>>, reason?: string) => editRoot((draft, inspect) => {
      const location = inspect(locate);
      if (!location) throw Error('Store scope is unavailable');
      return recipe(scopeAt(draft, location.path) as StoreDraft<T>);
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
          const preserve = preserveReplacements();
          const fields = Object.entries(reconcileStore(patch, preserve ? location.value : undefined, { preserveReplacements: preserve }));
          const target = writeTargets.get(location.value) ?? {};
          writeTargets.set(location.value, target);
          const value = updateStoreScope<State, StoreDraft<T>>(snapshot, location.path, draft => {
            for (const [key, field] of fields) Reflect.set(draft, key, field);
          }, recordOperations, preserve);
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
  let value = initial, source = initial;
  const listeners = new Set<() => void>();
  // Resolve scopes on the published objects before the public reader deduplicates equal values.
  const published: GameStoreReader<T> = Object.freeze({
    getSnapshot: () => source,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
  const reader = createStoreReader<T>(published, () => value);
  return { reader, published, publish(next: StoreSnapshot<T>, byValue = false) {
    if (Object.is(source, next)) return;
    value = byValue ? reconcileStore(next as T, value, { presentedSource: source }) : next;
    source = next;
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      try { listener(); }
      catch { /* Observer failures cannot change a committed snapshot. */ }
    }
  } };
}
