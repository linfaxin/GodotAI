import { readFile } from 'node:fs/promises';
import { MAX_PLAYTEST_STEPS, validPlaytestStep } from '../packages/engine/dist/playtest/game.js';

export async function readPlaytestActions(filename) {
  return parsePlaytestActions(JSON.parse(await readFile(filename, 'utf8')));
}

const locator = value => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(value);
const uiStep = value => value && locator(value.click)
  && (value.expectHit === undefined || locator(value.expectHit))
  && Object.keys(value).every(key => key === 'click' || key === 'expectHit');

export function parsePlaytestActions(script, { ui = false } = {}) {
  if (!script || typeof script !== 'object' || Array.isArray(script)) throw Error('Expected a playtest input script');
  const { actions, steps } = script;
  if (steps !== undefined) {
    if (actions !== undefined || !Array.isArray(steps) || !steps.length
      // The driver checks the contract version before admitting logical touch IDs.
      || !steps.every(item => item && Object.hasOwn(item, 'click') ? ui && uiStep(item) : validPlaytestStep(item, true))
      || steps.reduce((total, item) => total + (item.click === undefined ? item.steps : 1), 0) > MAX_PLAYTEST_STEPS)
      throw Error('Invalid controlled steps or step budget');
    return { kind: 'manual', steps };
  }
  if (!Array.isArray(actions) || !actions.length) throw Error('Expected a nonempty input script');
  let total = 0;
  return { kind: 'keyboard', actions: actions.map(item => {
    const { key, holdSteps, waitSteps = 1 } = item ?? {};
    if (typeof key !== 'string' || !key
      || ![holdSteps, waitSteps].every(value => Number.isSafeInteger(value) && value >= 1)
      || (total += holdSteps + waitSteps) > MAX_PLAYTEST_STEPS)
      throw Error('Invalid playtest action or step budget');
    return { key, holdSteps, waitSteps };
  }) };
}

/** The game publishes stable locator positions and the control that consumed the click. */
export function playtestClickTarget(frame, id) {
  const targets = frame.native.uiTargets;
  const target = targets && typeof targets === 'object' && Object.hasOwn(targets, id) ? targets[id] : undefined;
  if (!target || ![target.x, target.y].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 1))
    return;
  return { x: target.x, y: target.y };
}
