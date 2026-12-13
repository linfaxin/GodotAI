export const MAX_PLAYTEST_DATA_DEPTH = 16;

export type PlaytestValue = null | boolean | number | string | PlaytestValue[] | { [field: string]: PlaytestValue };
export type PlaytestObject = { [field: string]: PlaytestValue };

export function freezePlaytestData<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezePlaytestData(child);
    Object.freeze(value);
  }
  return value;
}

export function playtestJSON(value: unknown): string {
  function sort(item: unknown, depth: number): unknown {
    if (depth > MAX_PLAYTEST_DATA_DEPTH) throw Error('Playtest data nested too deeply');
    if (item === null || typeof item === 'boolean' || typeof item === 'string') return item;
    if (typeof item === 'number' && Number.isFinite(item)) return item;
    if (Array.isArray(item)) return item.map(child => sort(child, depth + 1));
    if (item && typeof item === 'object' && (Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null)) {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, child]) => [key, sort(child, depth + 1)]));
    }
    throw Error('Invalid playtest data');
  }
  return JSON.stringify(sort(value, 0));
}

export function playtestBytes(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const point = character.codePointAt(0)!;
    bytes += point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4;
  }
  return bytes;
}
