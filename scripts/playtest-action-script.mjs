import { readFile } from 'node:fs/promises';
import { MAX_PLAYTEST_STEPS, validPlaytestStep } from '../packages/engine/dist/playtest/game.js';

export async function readPlaytestActions(filename) {
  const script = JSON.parse(await readFile(filename, 'utf8'));
  if (!script || typeof script !== 'object' || Array.isArray(script)) throw Error('Expected a playtest input script');
  const { actions, steps } = script;
  if (steps !== undefined) {
    if (actions !== undefined || !Array.isArray(steps) || !steps.length || !steps.every(validPlaytestStep)
      || steps.reduce((total, item) => total + item.steps, 0) > MAX_PLAYTEST_STEPS)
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
