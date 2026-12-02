function storeAt(archive, timeline, step) {
  if (step !== 0) return archive.frames(timeline, step, step)[0].store;
  if (!archive.paths().some(path => path.id === timeline)) throw Error('Unknown playtest path');
  return archive.header.initial.store;
}

function fieldValue(store, field) {
  if (field === '') return store;
  if (!field.startsWith('/') || /~(?![01])/.test(field))
    throw Error('--field must be a JSON Pointer (e.g. /player/position/x)');
  for (const token of field.slice(1).split('/')) {
    const key = token.replaceAll('~1', '/').replaceAll('~0', '~');
    if (!store || typeof store !== 'object' || Array.isArray(store) && !/^(0|[1-9]\d*)$/.test(key)
      || !Object.hasOwn(store, key)) return undefined;
    store = store[key];
  }
  return store;
}

function diffValues(before, after, path, changes, depth = 0) {
  if (Object.is(before, after)) return;
  if (depth > 16) throw Error('Playtest data nested too deeply');
  if (before && after && typeof before === 'object' && typeof after === 'object'
    && Array.isArray(before) === Array.isArray(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    if (!Array.isArray(before)) keys.sort();
    for (const key of keys) {
      const field = key.replaceAll('~', '~0').replaceAll('/', '~1');
      diffValues(Object.hasOwn(before, key) ? before[key] : undefined,
        Object.hasOwn(after, key) ? after[key] : undefined, path + '/' + field, changes, depth + 1);
    }
  } else if (before === undefined) changes.push({ path, kind: 'added', after });
  else if (after === undefined) changes.push({ path, kind: 'removed', before });
  else changes.push({ path, kind: 'changed', before, after });
}

export function queryPlaytestFrame(archive, timeline, step, field) {
  const value = fieldValue(storeAt(archive, timeline, step), field);
  return { ok: true, timeline, step, field, found: value !== undefined,
    ...(value !== undefined ? { value } : {}) };
}

export function diffPlaytestFrames(archive, from, to, field) {
  const before = fieldValue(storeAt(archive, from.timeline, from.step), field);
  const after = fieldValue(storeAt(archive, to.timeline, to.step), field);
  const changes = [];
  diffValues(before, after, field, changes);
  return { ok: true, from, to, field, changes };
}
