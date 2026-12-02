import { playtestBytes, type PlaytestObject, type PlaytestValue } from './game.js';

export const MAX_PLAYTEST_STORE_DELTA_CHAIN = 63;
export const PLAYTEST_STORE_FULL_INTERVAL = 32;
const maxOperations = 128;
const maxPathDepth = 16;

type StoreOperation = ['set', string[], PlaytestValue] | ['delete', string[]];
export type EncodedPlaytestStore = { kind: 'full' | 'delta'; json: string };

function isObject(value: unknown): value is PlaytestObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function equalValue(before: PlaytestValue, after: PlaytestValue): boolean {
  if (before === after) return true;
  if (Array.isArray(before) && Array.isArray(after)) {
    return before.length === after.length && before.every((value, index) => equalValue(value, after[index]));
  }
  if (!isObject(before) || !isObject(after)) return false;
  const keys = Object.keys(before);
  return keys.length === Object.keys(after).length
    && keys.every(key => Object.hasOwn(after, key) && equalValue(before[key], after[key]));
}

function collectOperations(before: PlaytestObject, after: PlaytestObject, prefix: string[], operations: StoreOperation[]): boolean {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  for (const key of keys) {
    const path = [...prefix, key];
    if (!Object.hasOwn(after, key)) operations.push(['delete', path]);
    else if (!Object.hasOwn(before, key)) operations.push(['set', path, after[key]]);
    else if (isObject(before[key]) && isObject(after[key])) {
      if (!collectOperations(before[key], after[key], path, operations)) return false;
    } else if (!equalValue(before[key], after[key])) operations.push(['set', path, after[key]]);
    if (operations.length > maxOperations) return false;
  }
  return true;
}

/** Inputs are the owned JSON stores of validated frames. */
export function encodePlaytestStore(store: PlaytestObject, previous?: PlaytestObject): EncodedPlaytestStore {
  const full = JSON.stringify(store);
  if (previous) {
    const operations: StoreOperation[] = [];
    if (collectOperations(previous, store, [], operations)) {
      const delta = JSON.stringify(operations);
      if (playtestBytes(delta) < playtestBytes(full)) return { kind: 'delta', json: delta };
    }
  }
  return { kind: 'full', json: full };
}

function followsPath(path: string[], previous: string[]): boolean {
  for (let index = 0; index < Math.min(path.length, previous.length); index++) {
    if (path[index] !== previous[index]) return path[index] > previous[index];
  }
  return false;
}

/** Apply an ordered, non-overlapping patch without mutating any previous frame. */
export function decodePlaytestStore(kind: unknown, json: string, previous?: PlaytestObject): PlaytestObject {
  const value: unknown = JSON.parse(json);
  if (kind === 'full' && isObject(value)) return value;
  if (kind !== 'delta' || !previous || !Array.isArray(value) || value.length > maxOperations)
    throw Error('Invalid playtest Store encoding');

  const store = JSON.parse(JSON.stringify(previous)) as PlaytestObject;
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
      Object.defineProperty(container, key, { value: operation[2], enumerable: true, writable: true, configurable: true });
    } else {
      if (!Object.hasOwn(container, key)) throw Error('Missing playtest Store value');
      delete container[key];
    }
  }
  return store;
}
