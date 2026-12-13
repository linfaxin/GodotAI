import { isPlaytestFrameId } from './frame-selection.js';

/** A named plan is correlated by ID. Only a completely legacy plan may rely on order. */
export interface StorePlanOptions {
  compatibility?: '1game';
  expectedRevision?: string;
}

export function storeTaskIds(tasks: readonly unknown[], requireIds = false) {
  const ids = Array.from(tasks, task => task && typeof task === 'object' && 'taskId' in task ? task.taskId : undefined);
  if (!requireIds && ids.every(id => id === undefined)) return;
  const seen = new Set<string>();
  return ids.map(id => {
    if (typeof id !== 'string' || !id.trim() || id.length > 128 || seen.has(id))
      throw Error('Every named Store task needs a unique non-empty taskId (up to 128 characters)');
    seen.add(id);
    return id;
  });
}

function verifyNamedResult(task: unknown, result: unknown) {
  const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object';
  const matches = (source: unknown, receipt: unknown) => isObject(source) && isObject(receipt)
    && typeof receipt.timeline === 'string' && Number.isSafeInteger(receipt.step) && isPlaytestFrameId(receipt.frameId)
    && ['timeline', 'step', 'frameId'].every(key => source[key] === undefined || source[key] === receipt[key]);
  if (!isObject(task) || !isObject(result) || task.op !== result.op
    || (task.op === 'query' || task.op === 'diff') && (task.field ?? '') !== result.field
    || !(task.op === 'diff' ? matches(task.from, result.from) && matches(task.to, result.to) : matches(task.at, result)))
    throw Error('Store response disagrees with the requested operation or frame');
}

/** Validate before interpreting a transport success as a successful inspection. */
export function correlateStoreResults<T extends { ok: boolean; taskId?: string }>(
  tasks: readonly unknown[], results: readonly T[], options: StorePlanOptions = {},
) {
  const ids = storeTaskIds(tasks, options.compatibility === '1game');
  if (!Array.isArray(results) || results.length !== tasks.length || !tasks.length)
    throw Error('Incomplete Store plan results');
  const byId = new Map<string, T>();
  for (const row of results) {
    if (!row || typeof row.ok !== 'boolean') throw Error('Invalid Store plan result');
    if (!ids) {
      if (row.taskId !== undefined) throw Error('Unexpected named result for positional Store plan');
      continue;
    }
    if (typeof row.taskId !== 'string' || byId.has(row.taskId)) throw Error('Missing or duplicate Store result taskId');
    byId.set(row.taskId, row);
  }
  const ordered = ids ? ids.map((id, index) => {
    const row = byId.get(id);
    if (!row) throw Error('Missing Store result for taskId ' + id);
    if (row.ok) verifyNamedResult(tasks[index], row);
    return row;
  }) : [...results];
  return summarizeStoreResults(ordered, !!ids);
}

export function summarizeStoreResults<T extends { ok: boolean; taskId?: string }>(results: T[], named: boolean) {
  const failures = results.flatMap((row, index) => row.ok ? [] : [row.taskId ?? index]);
  return { results, ok: failures.length === 0, failures,
    correlation: named ? 'taskId' as const : 'synchronous-position' as const };
}
