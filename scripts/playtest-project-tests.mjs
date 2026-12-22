import { deepStrictEqual } from 'node:assert';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readPlaytestStoreField } from '../packages/engine/dist/playtest/game.js';
import { checkInputFields, parsePlaytestActions, playtestArgumentError, readPlaytestInputJSON } from './playtest-action-script.mjs';

function checkManifest(config) {
  checkInputFields(config, ['version', 'tests'], '');
  if (config.version !== 1 || !Array.isArray(config.tests) || !config.tests.length || config.tests.length > 100)
    throw playtestArgumentError('Expected a version 1 project playtest file with 1–100 cases');
  // Case names determine output paths. Validate them all before creating any artifacts.
  const names = new Set();
  for (const [index, test] of config.tests.entries()) {
    if (!Object.hasOwn(config.tests, index) || typeof test?.name !== 'string'
      || !/^[A-Za-z0-9_-]{1,50}$/.test(test.name) || names.has(test.name))
      throw playtestArgumentError('Expected a valid, unique test name', '/tests/' + index + '/name');
    names.add(test.name);
  }
}

function checkCase(test, at) {
  checkInputFields(test, ['name', 'project', 'entry', 'storage', 'input', 'steps', 'checks'], at);
  for (const key of ['project', 'entry', 'storage', 'input']) {
    if (key !== 'project' && test[key] === undefined) continue;
    if (typeof test[key] !== 'string' || !test[key])
      throw playtestArgumentError('Expected a filename', at + '/' + key);
  }
  if ((test.steps === undefined) === (test.input === undefined))
    throw playtestArgumentError('Choose either input or steps', at);
  const script = test.steps === undefined ? undefined : parsePlaytestActions({ steps: test.steps }, { ui: true, path: at });
  if (test.checks === undefined && script?.steps.some(step => step.click !== undefined || step.until !== undefined))
    return script;
  if (!Array.isArray(test.checks) || !test.checks.length || test.checks.length > 100)
    throw playtestArgumentError('Expected 1–100 checks', at + '/checks');
  for (const [index, check] of test.checks.entries()) {
    const location = at + '/checks/' + index;
    if (!Object.hasOwn(test.checks, index)) throw playtestArgumentError('Missing playtest check', location);
    checkInputFields(check, ['at', 'field', 'equals'], location);
    if (check.at !== 'last' && (!Number.isSafeInteger(check.at) || check.at < 0)
      || typeof check.field !== 'string' || check.field.length > 512 || !check.field.startsWith('/') || /~(?![01])/.test(check.field)
      || !Object.hasOwn(check, 'equals') || check.equals === undefined)
      throw playtestArgumentError('Invalid playtest check', location);
  }
  return script;
}

export async function runProjectPlaytests(filename, { site, out, execute, record, withSnapshot, addFeedback }) {
  const config = path.extname(filename) === '.mjs' ? (await import(pathToFileURL(path.resolve(filename)).href)).default
    : await readPlaytestInputJSON(filename);
  checkManifest(config);
  const projectRoot = path.dirname(path.resolve(filename));
  const directory = path.resolve(out);
  const resolve = name => path.resolve(projectRoot, name);
  await mkdir(directory);
  const tests = [];
  for (const [index, test] of config.tests.entries()) {
    const archivePath = path.join(directory, test.name + '.godotrecord');
    const receipt = { name: test.name, ok: false, checks: [] };
    tests.push(receipt);
    try {
      const at = '/tests/' + index;
      const script = checkCase(test, at);
      const captured = script === undefined
        ? await execute('record', resolve(test.project), ['--site', site, '--input', resolve(test.input), '--out', archivePath,
          ...(test.entry ? ['--entry', test.entry] : []), ...(test.storage ? ['--storage', resolve(test.storage)] : [])])
        : await record(resolve(test.project), { site, entry: test.entry, out: archivePath,
          storage: test.storage && resolve(test.storage), script });
      receipt.capture = captured;
      if (captured.ok || captured.committedThrough) receipt.archive = archivePath;
      // Keep the interrupted receipt, but skip replay and all remaining cases.
      if (captured.signal || captured.reason === 'signal-interrupted') break;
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
    } catch (error) {
      receipt.error = error instanceof Error ? error.message : String(error);
      if (error?.code === 'CLI_BAD_ARGS') receipt.diagnostics = error.diagnostics;
    }
  }
  const result = { schema: 'godotai.playtest.project-tests/1', ok: tests.every(test => test.ok), tests };
  await writeFile(path.join(directory, 'result.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  return result;
}
