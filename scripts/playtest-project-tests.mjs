import { deepStrictEqual } from 'node:assert';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readPlaytestStoreField } from '../packages/engine/dist/playtest/game.js';

function validCase(test) {
  const filename = value => typeof value === 'string' && value.length > 0;
  return test && typeof test.name === 'string' && /^[A-Za-z0-9_-]{1,50}$/.test(test.name)
    && filename(test.project) && filename(test.input)
    && (test.entry === undefined || filename(test.entry))
    && (test.storage === undefined || filename(test.storage))
    && Array.isArray(test.checks) && test.checks.length > 0 && test.checks.length <= 100
    && test.checks.every(check => check && (check.at === 'last' || Number.isSafeInteger(check.at) && check.at >= 0)
      && typeof check.field === 'string' && check.field.length <= 512 && check.field.startsWith('/')
      && Object.hasOwn(check, 'equals'));
}

export async function runProjectPlaytests(filename, { site, out, execute, open, addFeedback }) {
  const config = JSON.parse(await readFile(filename, 'utf8'));
  if (config?.version !== 1 || !Array.isArray(config.tests) || !config.tests.length || config.tests.length > 100
    || !config.tests.every(validCase) || new Set(config.tests.map(test => test.name)).size !== config.tests.length)
    throw Error('Expected a version 1 project playtest file with unique, valid test cases');
  const projectRoot = path.dirname(path.resolve(filename));
  const directory = path.resolve(out);
  const resolve = name => path.resolve(projectRoot, name);
  await mkdir(directory);
  const tests = [];
  for (const test of config.tests) {
    const archivePath = path.join(directory, test.name + '.godotrecord');
    const receipt = { name: test.name, ok: false, archive: archivePath, checks: [] };
    tests.push(receipt);
    try {
      const captured = await execute('record', resolve(test.project), ['--site', site, '--input', resolve(test.input), '--out', archivePath,
        '--store-delta', ...(test.entry ? ['--entry', test.entry] : []), ...(test.storage ? ['--storage', resolve(test.storage)] : [])]);
      receipt.capture = captured;
      if (!captured.ok) continue;
      receipt.replay = await execute('verify', archivePath, []);
      const { archive, close } = await open(archivePath);
      try {
        for (const check of test.checks) {
          const step = check.at === 'last' ? captured.committedThrough : check.at;
          const result = { step, field: check.field, ok: false };
          receipt.checks.push(result);
          try {
            const target = archive.frameTarget('original', step);
            result.frameId = target.frameId;
            const actual = readPlaytestStoreField(target.frame, check.field);
            if (actual !== undefined) result.actual = actual;
            deepStrictEqual(actual, check.equals);
            result.ok = true;
          } catch (error) { result.error = error instanceof Error ? error.message : String(error); }
        }
      } finally { close(); }
      if (addFeedback) for (const check of receipt.checks) {
        if (!check.ok && check.frameId && check.step > 0)
          await addFeedback(archivePath, check.step, 'Failed assertion at ' + check.field);
      }
      receipt.ok = receipt.replay.ok && receipt.checks.every(check => check.ok);
    } catch (error) { receipt.error = error instanceof Error ? error.message : String(error); }
  }
  const result = { schema: 'godotai.playtest.project-tests/1', ok: tests.every(test => test.ok), tests };
  await writeFile(path.join(directory, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  return result;
}
