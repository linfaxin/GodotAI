import { readFile } from 'node:fs/promises';
import { candidateChecks } from '../packages/engine/dist/playtest/session.js';
import {
  MAX_PLAYTEST_STEPS, PLAYTEST_CONDITION_FIELDS, PLAYTEST_STEP_FIELDS, validPlaytestStep,
} from '../packages/engine/dist/playtest/game.js';

export function playtestArgumentError(message, path = '') {
  return Object.assign(Error(path ? path + ': ' + message : message), { code: 'CLI_BAD_ARGS', diagnostics: { path } });
}

export function candidateArgumentError(error, prefix = '') {
  return error.path && error.detail ? playtestArgumentError(error.detail, prefix + error.path) : error;
}

export function readCandidateChecks(mode, checks, targetStep, prefix = '') {
  try { return candidateChecks(mode, checks, targetStep); }
  catch (error) { throw candidateArgumentError(error, prefix); }
}

export async function readPlaytestInputJSON(filename) {
  const text = await readFile(filename, 'utf8');
  try { return JSON.parse(text); }
  catch (error) { throw playtestArgumentError('Invalid playtest JSON: ' + error.message); }
}

export async function readPlaytestActions(filename) {
  return parsePlaytestActions(await readPlaytestInputJSON(filename));
}

export function checkInputFields(value, fields, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value)))
    throw playtestArgumentError('Expected an object', path);
  for (const key of Object.keys(value)) {
    if (!fields.includes(key))
      throw playtestArgumentError('Unexpected field, expected one of ' + fields.join(', '),
        path + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1'));
  }
}

export const validPlaytestLocator = value => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(value);

export function parsePlaytestActions(script, { ui = false, path = '' } = {}) {
  checkInputFields(script, ['steps', 'actions'], path);
  if (Object.hasOwn(script, 'steps') === Object.hasOwn(script, 'actions'))
    throw playtestArgumentError('Choose either steps or actions', path);
  const manual = Object.hasOwn(script, 'steps');
  const items = manual ? script.steps : script.actions;
  const list = path + (manual ? '/steps' : '/actions');
  if (!Array.isArray(items) || !items.length || items.length > MAX_PLAYTEST_STEPS)
    throw playtestArgumentError('Expected a nonempty input script within the step budget', list);

  let total = 0;
  const actions = [];
  for (let i = 0; i < items.length; i++) {
    const at = list + '/' + i;
    if (!Object.hasOwn(items, i)) throw playtestArgumentError('Missing script item', at);
    const item = items[i];
    if (!manual) {
      checkInputFields(item, ['key', 'holdSteps', 'waitSteps'], at);
      const { key, holdSteps, waitSteps = 1 } = item;
      if (typeof key !== 'string' || !key || ![holdSteps, waitSteps].every(n => Number.isSafeInteger(n) && n >= 1))
        throw playtestArgumentError('Invalid playtest keyboard action', at);
      total += holdSteps + waitSteps;
      actions.push({ key, holdSteps, waitSteps });
    } else if (ui && item && Object.hasOwn(item, 'click')) {
      checkInputFields(item, ['click', 'expectHit'], at);
      if (!validPlaytestLocator(item.click) || item.expectHit !== undefined && !validPlaytestLocator(item.expectHit))
        throw playtestArgumentError('Invalid playtest click locator', at);
      total++;
    } else {
      // The driver checks the contract version before admitting logical touch IDs.
      if (!validPlaytestStep(item, true)) {
        checkInputFields(item, PLAYTEST_STEP_FIELDS, at);
        if (item.until !== undefined) checkInputFields(item.until, PLAYTEST_CONDITION_FIELDS, at + '/until');
        for (const key of ['input', 'pointers', 'storage']) {
          if (!Array.isArray(item[key])) continue;
          const missing = item[key].findIndex((_, index) => !Object.hasOwn(item[key], index));
          if (missing >= 0) throw playtestArgumentError('Missing input item', at + '/' + key + '/' + missing);
        }
        throw playtestArgumentError('Invalid controlled playtest step', at);
      }
      total += item.steps;
    }
    if (total > MAX_PLAYTEST_STEPS) throw playtestArgumentError('Script exceeds the playtest step budget', at);
  }
  return manual ? { kind: 'manual', steps: items } : { kind: 'keyboard', actions };
}

export function validatePreparedInput(script, { ui = false } = {}) {
  checkInputFields(script, ['kind', 'steps', 'actions'], '');
  if (script.kind !== 'manual' && script.kind !== 'keyboard')
    throw playtestArgumentError('Expected a manual or keyboard script', '/kind');
  let snapshot;
  try { snapshot = structuredClone(script); }
  catch { throw playtestArgumentError('Expected plain playtest script data'); }
  const { kind, ...input } = snapshot;
  const checked = parsePlaytestActions(input, { ui });
  if (checked.kind !== kind) throw playtestArgumentError('Script kind does not match its contents', '/kind');
  return checked;
}

/** The game publishes stable locator positions and the control that consumed the click. */
export function playtestClickTarget(frame, id) {
  const targets = frame.native.uiTargets;
  const target = targets && typeof targets === 'object' && Object.hasOwn(targets, id) ? targets[id] : undefined;
  if (!target || ![target.x, target.y].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1))
    return;
  return { x: target.x, y: target.y };
}
