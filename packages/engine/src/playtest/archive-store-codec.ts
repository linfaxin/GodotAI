import { MAX_PLAYTEST_DATA_DEPTH, playtestBytes, type PlaytestObject, type PlaytestValue } from './playtest-data.js';

export const MAX_PLAYTEST_STORE_DELTA_CHAIN = 63;
const maxOperations = 128;
const maxPathDepth = 16;
type StoreOperation = ['set', string[], PlaytestValue] | ['delete', string[]];

function isObject(value: unknown): value is PlaytestObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** JSON.parse admits numbers that overflow to infinity. Check those and the frame's depth limit. */
export function validateParsedPlaytestData(value: unknown, depth = 0): void {
  if (depth > MAX_PLAYTEST_DATA_DEPTH) throw Error('Playtest data nested too deeply');
  if (typeof value === 'number' && !Number.isFinite(value)) throw Error('Invalid playtest data');
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) validateParsedPlaytestData(child, depth + 1);
  }
}

function followsPath(path: string[], previous: string[]): boolean {
  for (let index = 0; index < Math.min(path.length, previous.length); index++) {
    if (path[index] !== previous[index]) return path[index] > previous[index];
  }
  return false;
}

type Container = PlaytestObject | PlaytestValue[];
function isContainer(value: unknown): value is Container { return isObject(value) || Array.isArray(value); }

function* changedIndices(before: PlaytestValue[], after: PlaytestValue[]) {
  for (let i = 0; i < before.length; i++) if (!Object.is(before[i], after[i])) yield String(i);
}

/** Ordered object paths and existing array indices. Structural edits replace an array. */
export function encodePlaytestStore(store: PlaytestObject, previous?: PlaytestObject) {
  const full = JSON.stringify(store);
  if (!previous) return { kind: 'full' as const, json: full };
  const operations: StoreOperation[] = [];
  function changes(before: Container, after: Container, parent: string[]): boolean {
    const keys = Array.isArray(before) && Array.isArray(after) ? changedIndices(before, after)
      : [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    for (const key of keys) {
      const path = [...parent, key];
      const left: PlaytestValue = Reflect.get(before, key), right: PlaytestValue = Reflect.get(after, key);
      if (!Object.hasOwn(after, key)) operations.push(['delete', path]);
      else if (!Object.hasOwn(before, key)) operations.push(['set', path, right]);
      else if (!Object.is(left, right)) {
        if (path.length < maxPathDepth && isObject(left) && isObject(right)) {
          if (!changes(left, right, path)) return false;
        } else if (path.length < maxPathDepth && Array.isArray(left) && Array.isArray(right) && left.length === right.length) {
          const start = operations.length;
          const replace: StoreOperation = ['set', path, right];
          if (!changes(left, right, path) || operations.length > start &&
            playtestBytes(JSON.stringify(operations.slice(start))) >= playtestBytes(JSON.stringify([replace]))) {
            operations.length = start;
            operations.push(replace);
          }
        } else operations.push(['set', path, right]);
      }
      if (operations.length > maxOperations) return false;
    }
    return true;
  }
  if (changes(previous, store, [])) {
    // Numeric array traversal must still emit canonical string paths (e.g. "10" before "2").
    operations.sort((a, b) => followsPath(a[1], b[1]) ? 1 : followsPath(b[1], a[1]) ? -1 : 0);
    const json = JSON.stringify(operations);
    if (playtestBytes(json) < playtestBytes(full)) return { kind: 'delta' as const, json };
  }
  return { kind: 'full' as const, json: full };
}

function existingIndex(array: PlaytestValue[], key: string) {
  return /^(0|[1-9]\d*)$/.test(key) && Number(key) < array.length && Object.hasOwn(array, key);
}

/** Rebuild from the prior validated JSON, so each frame owns an independent Store. */
export function decodePlaytestStore(kind: unknown, json: string, previousJSON?: string, rootDepth = 1): PlaytestObject {
  const value: unknown = JSON.parse(json);
  if (kind === 'full' && isObject(value)) {
    validateParsedPlaytestData(value, rootDepth);
    return value;
  }
  if (kind !== 'delta' || previousJSON === undefined || !Array.isArray(value) || value.length > maxOperations)
    throw Error('Invalid playtest Store encoding');

  const store = JSON.parse(previousJSON) as PlaytestObject;
  let previousPath: string[] | undefined;
  for (const operation of value) {
    if (!Array.isArray(operation) || !(operation[0] === 'set' && operation.length === 3
      || operation[0] === 'delete' && operation.length === 2)) throw Error('Invalid playtest Store operation');
    const path = operation[1];
    if (!Array.isArray(path) || !path.length || path.length > maxPathDepth || !path.every(key => typeof key === 'string')
      || previousPath && !followsPath(path, previousPath)) throw Error('Invalid playtest Store path');
    previousPath = path;
    let container: Container = store;
    for (const key of path.slice(0, -1)) {
      if (Array.isArray(container) && !existingIndex(container, key)) throw Error('Invalid playtest array index');
      const target: unknown = Object.hasOwn(container, key) && Reflect.get(container, key);
      if (!isContainer(target)) throw Error('Missing playtest Store parent');
      container = target;
    }
    const key = path.at(-1)!;
    if (Array.isArray(container) && (operation[0] !== 'set' || !existingIndex(container, key)))
      throw Error('Invalid playtest array operation');
    if (operation[0] === 'set') {
      validateParsedPlaytestData(operation[2], path.length + rootDepth);
      Object.defineProperty(container, key, { value: operation[2], enumerable: true, writable: true, configurable: true });
    } else {
      if (!Object.hasOwn(container, key)) throw Error('Missing playtest Store value');
      Reflect.deleteProperty(container, key);
    }
  }
  return store;
}
