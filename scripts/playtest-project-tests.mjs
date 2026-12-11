import { deepStrictEqual } from 'node:assert';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readPlaytestStoreField } from '../packages/engine/dist/playtest/game.js';
import { parsePlaytestActions } from './playtest-action-script.mjs';

function validCase(test) {
  const filename = value => typeof value === 'string' && value.length > 0;
  return test && typeof test.name === 'string' && /^[A-Za-z0-9_-]{1,50}$/.test(test.name)
    && filename(test.project) && (test.steps === undefined ? filename(test.input) : test.input === undefined && Array.isArray(test.steps))
    && (test.entry === undefined || filename(test.entry))
    && (test.storage === undefined || filename(test.storage))
    && (test.steps !== undefined && test.checks === undefined || Array.isArray(test.checks) && test.checks.length > 0 && test.checks.length <= 100
    && test.checks.every(check => check && (check.at === 'last' || Number.isSafeInteger(check.at) && check.at >= 0)
      && typeof check.field === 'string' && check.field.length <= 512 && check.field.startsWith('/')
      && Object.hasOwn(check, 'equals')));
}

export async function runProjectPlaytests(filename, { site, out, execute, record, withSnapshot, addFeedback }) {
  const config = path.extname(filename) === '.mjs' ? (await import(pathToFileURL(path.resolve(filename)).href)).default
    : JSON.parse(await readFile(filename, 'utf8'));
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
      const captured = test.steps === undefined
        ? await execute('record', resolve(test.project), ['--site', site, '--input', resolve(test.input), '--out', archivePath,
          ...(test.entry ? ['--entry', test.entry] : []), ...(test.storage ? ['--storage', resolve(test.storage)] : [])])
        : await record(resolve(test.project), { site, entry: test.entry, out: archivePath,
          storage: test.storage && resolve(test.storage), script: parsePlaytestActions({ steps: test.steps }, { ui: true }) });
      receipt.capture = captured;
      if (!captured.ok && (test.steps === undefined || !captured.committedThrough)) continue;
      await withSnapshot(archivePath, async (snapshot, archive) => {
        receipt.replay = await execute('verify', snapshot, []);
        for (const check of test.checks ?? []) {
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
      }, { capture: captured });
      if (addFeedback) for (const check of receipt.checks) {
        if (check.ok || !check.frameId || check.step <= 0) continue;
        try {
          const { feedback } = await addFeedback(archivePath, {
            timeline: 'original', step: check.step, frameId: check.frameId,
          }, 'Failed assertion at ' + check.field);
          check.feedback = { status: 'attached', feedbackId: feedback.feedbackId };
        } catch (error) {
          if (error?.code !== 'frame_unavailable') throw error;
          check.feedback = { status: 'unavailable', code: error.code, message: error.message };
        }
      }
      receipt.ok = captured.ok && receipt.replay.ok && receipt.checks.every(check => check.ok);
    } catch (error) { receipt.error = error instanceof Error ? error.message : String(error); }
  }
  const result = { schema: 'godotai.playtest.project-tests/1', ok: tests.every(test => test.ok), tests };
  await writeFile(path.join(directory, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  return result;
}
