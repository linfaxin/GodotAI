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

/** Encode canonical Store data with object paths. Arrays are replaced as values. */
export function encodePlaytestStore(store: PlaytestObject, previous?: PlaytestObject) {
  const full = JSON.stringify(store);
  if (!previous) return { kind: 'full' as const, json: full };
  const operations: StoreOperation[] = [];
  function changes(before: PlaytestObject, after: PlaytestObject, parent: string[]): boolean {
    for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
      const path = [...parent, key];
      if (!Object.hasOwn(after, key)) operations.push(['delete', path]);
      else if (!Object.hasOwn(before, key)) operations.push(['set', path, after[key]]);
      else {
        const left = before[key], right = after[key];
        if (Object.is(left, right)) continue;
        if (path.length < maxPathDepth && isObject(left) && isObject(right)) {
          if (!changes(left, right, path)) return false;
        } else if (!Array.isArray(left) || !Array.isArray(right) || JSON.stringify(left) !== JSON.stringify(right))
          operations.push(['set', path, right]);
      }
      if (operations.length > maxOperations) return false;
    }
    return true;
  }
  if (changes(previous, store, [])) {
    const json = JSON.stringify(operations);
    if (playtestBytes(json) < playtestBytes(full)) return { kind: 'delta' as const, json };
  }
  return { kind: 'full' as const, json: full };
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
    let container = store;
    for (const key of path.slice(0, -1)) {
      const target = Object.hasOwn(container, key) && container[key];
      if (!isObject(target)) throw Error('Missing playtest Store parent');
      container = target;
    }
    const key = path.at(-1)!;
    if (operation[0] === 'set') {
      validateParsedPlaytestData(operation[2], path.length + rootDepth);
      Object.defineProperty(container, key, { value: operation[2], enumerable: true, writable: true, configurable: true });
    } else {
      if (!Object.hasOwn(container, key)) throw Error('Missing playtest Store value');
      delete container[key];
    }
  }
  return store;
}
