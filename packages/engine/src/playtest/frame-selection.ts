import type { PlaytestValue } from './game.js';

export interface PlaytestFramePosition {
  timeline: string;
  step: number;
  frameId?: string;
}

export type PlaytestFrameSelector = PlaytestFramePosition | { timeline: string; frameId: string; step?: undefined };

export function isPlaytestFrameId(value: unknown): value is string {
  return typeof value === 'string'
    && /^(?:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|initial:[A-Za-z0-9_-]{1,80})$/.test(value);
}

type StoreChange =
  | { path: string; kind: 'added'; after: PlaytestValue }
  | { path: string; kind: 'removed'; before: PlaytestValue }
  | { path: string; kind: 'changed'; before: PlaytestValue; after: PlaytestValue };

export function diffStoreValues(before: PlaytestValue | undefined, after: PlaytestValue | undefined, field: string,
  limit = Infinity) {
  const changes: StoreChange[] = [];
  function visit(left: PlaytestValue | undefined, right: PlaytestValue | undefined, path: string, depth: number) {
    if (changes.length >= limit || Object.is(left, right)) return;
    if (depth > 16) throw Error('Playtest data nested too deeply');
    if (left && right && typeof left === 'object' && typeof right === 'object' && Array.isArray(left) === Array.isArray(right)) {
      const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])];
      if (!Array.isArray(left)) keys.sort();
      const previous = left as Record<string, PlaytestValue>;
      const next = right as Record<string, PlaytestValue>;
      for (const key of keys) {
        if (changes.length >= limit) break;
        const token = key.replaceAll('~', '~0').replaceAll('/', '~1');
        visit(Object.hasOwn(left, key) ? previous[key] : undefined,
          Object.hasOwn(right, key) ? next[key] : undefined, path + '/' + token, depth + 1);
      }
    } else if (left === undefined && right !== undefined) changes.push({ path, kind: 'added', after: right });
    else if (left !== undefined && right === undefined) changes.push({ path, kind: 'removed', before: left });
    else if (left !== undefined && right !== undefined) changes.push({ path, kind: 'changed', before: left, after: right });
  }
  visit(before, after, field, 0);
  return changes;
}
