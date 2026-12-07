#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite';
import { existsSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  MAX_PLAYTEST_FILE_BYTES, PlaytestArchive, playtestExcerptJSON, playtestRuntimeAssets,
} from '../packages/engine/dist/playtest/archive.js';
import { materializePlaytest, publishPlaytestArtifact, publishPlaytestClip, publishPlaytestCopy, writePlaytestArchive } from './playtest-record-output.mjs';
import {
  assertNoPlaytestSwap, assertPlaytestDryRunSnapshot, dryRunOutput, finishPlaytestDryRun, hasPlaytestSwap, markPlaytestDryRun,
  playtestSwapPath, readPlaytestDryRun, requireFreshPlaytestDryRun, resolvePlaytestWriteTarget, withPlaytestTargetLock,
} from './playtest-dry-run.mjs';
import { adaptPlaytestDatabase } from './playtest-sqlite.mjs';
import { buildPlaytestBrowserEntry, playtestApplication, requirePlaytestDependency } from './playtest-browser-build.mjs';

const withDryRun = (result, trial) => trial ? { ...result, ...dryRunOutput(trial) } : result;

export async function readPlaytestArchive(filename, {
  extractTo, stateOnly = false, executionOnly = false, dryRun = false, checkDryRunFreshness = false,
} = {}) {
  const trial = dryRun ? readPlaytestDryRun(filename, { checkFreshness: checkDryRunFreshness }) : undefined;
  const effectivePath = trial?.effectivePath ?? filename;
  const size = (await stat(effectivePath)).size;
  if (size < 512 || size > MAX_PLAYTEST_FILE_BYTES) throw Error('Playtest file exceeds budget or is empty');
  const db = new DatabaseSync(effectivePath, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA cache_size=-4096; BEGIN;');
    if (trial) assertPlaytestDryRunSnapshot(trial, db);
    const archive = PlaytestArchive.open(adaptPlaytestDatabase(db));
    if (extractTo === undefined) {
      if (!stateOnly) await archive.validatePortable();
      return { archive, ...(trial && { trial }), close: () => db.close() };
    }
    const extracted = await materializePlaytest(archive, extractTo, executionOnly);
    return { archive, extracted, ...(trial && { trial }), close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

async function extractPlaytestRange(filename, args) {
  const { values } = parseArgs({ args, options: {
    out: { type: 'string' }, timeline: { type: 'string', default: 'original' },
    from: { type: 'string' }, to: { type: 'string' }, 'dry-run': { type: 'boolean' }, timeout: { type: 'string' },
    'from-frame-id': { type: 'string' }, 'to-frame-id': { type: 'string' },
    'replay-prefix': { type: 'boolean' },
  } });
  const fromStep = integerOption(values, 'from');
  const toStep = integerOption(values, 'to');
  const fromFrameId = values['from-frame-id'];
  const toFrameId = values['to-frame-id'];
  const extension = path.extname(values.out ?? '');
  if (!filename || (fromStep === undefined && fromFrameId === undefined) || (toStep === undefined && toFrameId === undefined)
    || !['.html', '.json', '.godotrecord'].includes(extension))
    throw Error('extract requires FILE (--from N | --from-frame-id ID) (--to N | --to-frame-id ID) --out NEW_FILE.html|NEW_FILE.json|NEW_FILE.godotrecord');
  const out = path.resolve(values.out);
  const timeline = values.timeline;
  const open = () => readPlaytestArchive(filename, { stateOnly: true, dryRun: values['dry-run'] });
  const resolveRange = archive => {
    const from = archive.frameTarget(timeline, fromStep, fromFrameId);
    const to = archive.frameTarget(timeline, toStep, toFrameId);
    return { fromStep: from.step, toStep: to.step, fromFrameId: from.frameId, toFrameId: to.frameId };
  };
  if (extension === '.godotrecord') {
    const timeout = timeoutOption(values);
    let trial, coordinates;
    const result = await publishPlaytestClip(out, async database => {
      const source = await open();
      trial = source.trial;
      try {
        coordinates = resolveRange(source.archive);
        return await source.archive.extractClip(database, timeline, coordinates.fromStep, coordinates.toStep,
          { replayPrefix: values['replay-prefix'] });
      } finally { source.close(); }
    }, temporary => verifyPlaytestArchive(temporary, { timeout }));
    return withDryRun({ ...result, ...coordinates }, trial);
  }
  if (values['replay-prefix']) throw Error('--replay-prefix applies to executable .godotrecord clips');
  if (values.timeout !== undefined) throw Error('--timeout applies to executable .godotrecord clips');
  const { archive, close, trial } = await open();
  let clip, coordinates;
  try {
    coordinates = resolveRange(archive);
    clip = await archive.rangeExcerpt(timeline, coordinates.fromStep, coordinates.toStep);
  } finally { close(); }
  let payload;
  if (extension === '.html') {
    const { createPlaytestReplayHtml } = await import('../apps/playground/src/workbench/playtest-replay.ts');
    const html = await createPlaytestReplayHtml(clip);
    payload = new Uint8Array(await html.arrayBuffer());
  } else payload = playtestExcerptJSON(clip);
  await publishPlaytestArtifact(out, payload);
  return withDryRun({ ok: true, out, schemaVersion: archive.schemaVersion, build: clip.build, originalRunId: clip.originalRunId,
    timeline: clip.timeline, range: clip.range, positions: clip.range.last - clip.range.first + 1, ...coordinates }, trial);
}

export async function bundlePlaytestReplay(archive, { out, timeline = 'original', step, frameId, feedbackId,
  before = 180, after = 120, previewBase, includeRuntime = false, playerCapture = false, onlineFeedback = false }) {
  if (onlineFeedback && !playerCapture) throw Error('Online feedback requires bundle-player');
  if (!out || !previewBase) throw Error('Choose --out NEW_DIR and --preview-base URL');
  if (!playerCapture && feedbackId === undefined && frameId === undefined && (!Number.isSafeInteger(step) || step < 0))
    throw Error('bundle-replay requires --feedback-id ID, --frame-id ID or --step N');
  if (!playerCapture && archive.header.contract.checkpointVersion !== 1)
    throw Error('此归档不支持重绘原画面。请在 Playground 使用「下载回放 HTML」。');
  const root = new URL(previewBase);
  if (!(root.protocol === 'https:' || root.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(root.hostname))
    || root.username || root.password || root.search || root.hash)
    throw Error('Use HTTPS or a loopback HTTP preview root without credentials, query or fragment');
  if (!root.pathname.endsWith('/')) root.pathname += '/';
  let clip;
  if (!playerCapture) {
    const feedback = feedbackId === undefined
      ? archive.feedbackAt(timeline, frameId === undefined ? step : archive.frameTarget(timeline, step, frameId).step, null).items[0]
      : archive.feedbackById(timeline, feedbackId, { step, frameId });
    if (!feedback) throw Error('No saved feedback at the selected step and timeline');
    clip = await archive.excerpt({ path: timeline, feedback, before, after });
  } else if (archive.header.clip) throw Error('试玩发布需要完整的构建归档');
  const { releaseId, candidateId, descriptorHash, buildKey, artifactId, sourceRevision, artifactSet, packs, compiled } = archive.header;
  const { releaseRoot: _originalRoot, ...releaseContext } = compiled.releaseContext ?? {};
  const { generation: _originalGeneration, ...manifest } = compiled;
  const launch = { version: 1, previewBase: root.href,
    releaseId, candidateId, descriptorHash, buildKey, artifactId, sourceRevision, packs,
    ...(artifactSet ? { artifactSet } : {}), ...(onlineFeedback && { onlineFeedback: { contract: archive.header.contract } }), compiled: { ...manifest, releaseContext } };
  const application = playtestApplication;
  const directory = path.resolve(out);
  await mkdir(directory);
  try {
    const player = path.join(directory, 'player');
    await mkdir(path.join(player, 'packs'), { recursive: true });
    const html = playerCapture ? 'scripts/playtest-player.html' : 'scripts/playtest-bundle.html';
    await copyFile(new URL(html, application), path.join(player, 'index.html'));
    await writeFile(path.join(player, 'launch.json'), JSON.stringify(launch));
    if (clip) await writeFile(path.join(player, 'clip.json'), JSON.stringify(clip));
    await writeFile(path.join(player, 'player.js'), await buildPlaytestBrowserEntry('player'));
    if (playerCapture) {
      const sqlite = path.dirname(requirePlaytestDependency.resolve('@sqlite.org/sqlite-wasm'));
      await copyFile(path.join(sqlite, 'sqlite3.wasm'), path.join(player, 'playtest-sqlite.wasm'));
      await writeFile(path.join(player, 'playtest-archive.worker.js'), await buildPlaytestBrowserEntry('playtest-archive.worker'));
    }
    for (const sha of packs) {
      const name = 'packs/' + sha + '.pck';
      await writeFile(path.join(player, name), (await archive.asset(name)).bytes);
    }
    if (includeRuntime) {
      const preview = path.join(directory, 'preview');
      const descriptor = await archive.asset('engine-release.json');
      const site = await archive.asset('manifest.json');
      const decode = new TextDecoder();
      const runtime = playtestRuntimeAssets(JSON.parse(decode.decode(descriptor.bytes)), JSON.parse(decode.decode(site.bytes)));
      await mkdir(preview);
      await writeFile(path.join(preview, descriptor.path), descriptor.bytes);
      await writeFile(path.join(preview, site.path), site.bytes);
      for (const { path: name } of runtime) {
        const target = path.join(preview, name);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, (await archive.asset(name)).bytes);
      }
    }
    return { directory, player: path.join(directory, 'player'), previewBase: root.href,
      ...(includeRuntime ? { preview: path.join(directory, 'preview') } : {}),
      ...(clip ? { range: clip.range, feedbackId: clip.feedback.feedbackId } : { buildKey, artifactId }) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

const usage = `node scripts/playtest-archive.mjs inspect FILE [--dry-run]
node scripts/playtest-archive.mjs frames|observations|materialize FILE [path or destination] [first] [last]
node scripts/playtest-archive.mjs frame list FILE [--timeline original] [--from N] [--to N] [--from-frame-id ID] [--to-frame-id ID] [--limit N] [--dry-run]
node scripts/playtest-archive.mjs frame query FILE (--step N | --frame-id ID) [--timeline original] [--field JSON_POINTER] [--dry-run]
node scripts/playtest-archive.mjs frame evidence FILE (--step N | --frame-id ID) [--timeline original] [--dry-run]
node scripts/playtest-archive.mjs frame diff FILE (--from N | --from-frame-id ID) (--to N | --to-frame-id ID) [--timeline original] [--from-timeline PATH] [--field JSON_POINTER] [--dry-run]
node scripts/playtest-archive.mjs frame plan FILE --plan-file TASKS.json [--dry-run]
node scripts/playtest-archive.mjs feedback add FILE (--step N | --frame-id ID) --text TEXT [--feedback-id ID] [--timeline original] [--dry-run]
node scripts/playtest-archive.mjs feedback update FILE (--step N | --frame-id ID) --feedback-id ID --text TEXT [--timeline original] [--dry-run]
node scripts/playtest-archive.mjs feedback list FILE (--step N | --frame-id ID) [--timeline original] [--before-id N] [--dry-run]
node scripts/playtest-archive.mjs branches FILE
node scripts/playtest-archive.mjs branches FILE checkout --timeline ID --out NEW_FILE.godotrecord
node scripts/playtest-archive.mjs branches FILE delete --timeline ID [--out NEW_FILE.godotrecord]
node scripts/playtest-archive.mjs extract FILE (--from N | --from-frame-id ID) (--to N | --to-frame-id ID) --out NEW_FILE.html|NEW_FILE.json|NEW_FILE.godotrecord [--timeline original] [--dry-run] [--replay-prefix] [--timeout MS]
node scripts/playtest-archive.mjs record PROJECT --site DIRECTORY --input SCRIPT.json --out FILE.godotrecord [--entry src/start.ts] [--feedback TEXT] [--storage SAVE.json] [--store-delta]
node scripts/playtest-archive.mjs branch FILE --input SCRIPT.json --out NEW_FILE.godotrecord [--timeline original] [--step N] [--frame-id ID] [--name ID] [--retain-seconds 0|10|30|60] [--timeout MS]
node scripts/playtest-archive.mjs step FILE --input SCRIPT.json [--timeline original] [--from N] [--frame-id ID] [--expect-head N] [--retain-seconds 0|10|30|60] [--timeout MS] [--dry-run] [--replay-prefix]
node scripts/playtest-archive.mjs dry-run adopt|discard FILE.godotrecord
node scripts/playtest-archive.mjs recover FILE.godotrecord --out NEW_FILE.godotrecord
node scripts/playtest-archive.mjs verify FILE.godotrecord [--timeline original] [--step N] [--frame-id ID] [--single] [--restore-from N] [--timeout MS] [--dry-run]
node scripts/playtest-archive.mjs verify FILE.godotrecord --candidate PROJECT --site DIRECTORY --assertion NAME [--entry src/start.ts] [--preserve-through N] [--candidate-mode regression|repair]
node scripts/playtest-archive.mjs bundle-player FILE --out NEW_DIR --preview-base URL [--include-runtime] [--online-feedback]
node scripts/playtest-archive.mjs serve-player (--player DIR --preview DIR | --project PROJECT.json) --inbox DIR --origin URL [--editor-origin URL] [--host HOST] [--port PORT]
node scripts/playtest-archive.mjs bundle-replay FILE.godotrecord --out NEW_DIR (--step N | --frame-id ID | --feedback-id ID) --preview-base URL [--timeline original] [--before 180] [--after 120] [--include-runtime] [--dry-run]
node scripts/playtest-archive.mjs test TESTS.json --site DIRECTORY --out NEW_DIR
node scripts/playtest-archive.mjs suite SUITE.json --site DIRECTORY --out NEW_DIR`;

function integerOption(values, key) {
  const value = values[key];
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('Expected a nonnegative integer for --' + key);
  return Number(value);
}

function timeoutOption(values) {
  const timeout = integerOption(values, 'timeout');
  if (timeout !== undefined && (timeout < 1 || timeout > 2147483647)) throw Error('Invalid --timeout');
  return timeout;
}

function retentionOption(values) {
  const seconds = integerOption(values, 'retain-seconds');
  if (seconds !== undefined && ![0, 10, 30, 60].includes(seconds)) throw Error('Expected 0, 10, 30, or 60 for --retain-seconds');
  return seconds;
}

async function executePlaytest(operation, filename, args) {
  if (operation === 'record') {
    const { values } = parseArgs({ args, options: {
      site: { type: 'string' }, entry: { type: 'string' }, input: { type: 'string' },
      out: { type: 'string' }, feedback: { type: 'string' }, storage: { type: 'string' }, 'store-delta': { type: 'boolean' },
    } });
    if (!values.site || !values.input || !values.out?.endsWith('.godotrecord'))
      throw Error('record requires --site, --input and --out FILE.godotrecord');
    const { recordPlaytest } = await import('./playtest-run.mjs');
    return recordPlaytest(filename, values);
  }
  if (operation === 'branch') {
    const { values } = parseArgs({ args, options: {
      timeline: { type: 'string' }, step: { type: 'string' }, 'frame-id': { type: 'string' }, name: { type: 'string' },
      input: { type: 'string' }, out: { type: 'string' }, timeout: { type: 'string' }, 'replay-prefix': { type: 'boolean' },
      'retain-seconds': { type: 'string' },
    } });
    if (!values.input || !values.out?.endsWith('.godotrecord'))
      throw Error('branch requires FILE.godotrecord --input SCRIPT.json --out NEW_FILE.godotrecord');
    const { branchPlaytest } = await import('./playtest-run.mjs');
    return branchPlaytest(filename, { ...values, frameId: values['frame-id'], replayPrefix: values['replay-prefix'],
      step: integerOption(values, 'step'), timeout: timeoutOption(values), retentionSeconds: retentionOption(values) });
  }
  if (operation === 'step') {
    const { values } = parseArgs({ args, options: {
      timeline: { type: 'string' }, from: { type: 'string' }, 'frame-id': { type: 'string' }, 'expect-head': { type: 'string' },
      input: { type: 'string' }, timeout: { type: 'string' }, 'dry-run': { type: 'boolean' }, 'replay-prefix': { type: 'boolean' },
      'retain-seconds': { type: 'string' },
    } });
    if (!values.input) throw Error('step requires FILE.godotrecord --input SCRIPT.json');
    const { stepPlaytest } = await import('./playtest-run.mjs');
    return stepPlaytest(filename, { timeline: values.timeline, input: values.input, dryRun: values['dry-run'], replayPrefix: values['replay-prefix'],
      from: integerOption(values, 'from'), frameId: values['frame-id'], expectHead: integerOption(values, 'expect-head'),
      timeout: timeoutOption(values), retentionSeconds: retentionOption(values) });
  }
  const { values } = parseArgs({ args, options: {
    timeline: { type: 'string' }, step: { type: 'string' }, 'frame-id': { type: 'string' },
    single: { type: 'boolean' }, 'restore-from': { type: 'string' }, timeout: { type: 'string' }, 'dry-run': { type: 'boolean' },
    candidate: { type: 'string' }, site: { type: 'string' }, entry: { type: 'string' },
    assertion: { type: 'string' }, 'preserve-through': { type: 'string' }, 'candidate-mode': { type: 'string' },
  } });
  if (values['restore-from'] !== undefined && values.candidate) throw Error('Choose a checkpoint or candidate verification');
  if (values.candidate ? !values.site || !values.assertion :
    values.site || values.entry || values.assertion || values['preserve-through'] !== undefined || values['candidate-mode'] !== undefined)
    throw Error('Candidate options require --candidate, --site and --assertion');
  return verifyPlaytestArchive(filename, { ...values, dryRun: values['dry-run'], step: integerOption(values, 'step'),
    frameId: values['frame-id'], timeout: timeoutOption(values), preserveThrough: integerOption(values, 'preserve-through'),
    candidateMode: values['candidate-mode'], restoreFrom: integerOption(values, 'restore-from') });
}

export async function verifyPlaytestArchive(filename, options = {}) {
  const { verifyPlaytest } = await import('./playtest-run.mjs');
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'godotai-playtest-'));
  try {
    const preview = path.join(scratch, 'preview');
    const { archive, close, trial } = await readPlaytestArchive(filename, { extractTo: preview, executionOnly: true, dryRun: options.dryRun });
    try { return withDryRun(await verifyPlaytest(archive, preview, options), trial); }
    finally { close(); }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function readFrameCommand(operation, filename, args) {
  if (!filename || !['list', 'query', 'diff', 'evidence', 'plan'].includes(operation)) throw Error(usage);
  if (operation === 'list') {
    const { values } = parseArgs({ args, options: {
      timeline: { type: 'string', default: 'original' }, 'dry-run': { type: 'boolean' },
      from: { type: 'string' }, to: { type: 'string' }, limit: { type: 'string' },
      'from-frame-id': { type: 'string' }, 'to-frame-id': { type: 'string' },
    } });
    const from = integerOption(values, 'from'), to = integerOption(values, 'to'), limit = integerOption(values, 'limit');
    const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun: values['dry-run'] });
    try {
      return withDryRun(archive.frameList(values.timeline, { from, to, limit,
        fromFrameId: values['from-frame-id'], toFrameId: values['to-frame-id'] }), trial);
    } finally { close(); }
  }
  if (operation === 'plan') {
    const { values } = parseArgs({ args, options: { 'plan-file': { type: 'string' }, 'dry-run': { type: 'boolean' } } });
    if (!values['plan-file']) throw Error('frame plan requires --plan-file TASKS.json');
    const tasks = JSON.parse(await readFile(values['plan-file'], 'utf8'));
    const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun: values['dry-run'] });
    try { return withDryRun(archive.storePlan(tasks), trial); }
    finally { close(); }
  }
  const isDiff = operation === 'diff';
  const { values } = parseArgs({ args, options: {
    timeline: { type: 'string', default: 'original' }, 'dry-run': { type: 'boolean' },
    ...(operation === 'evidence' ? {} : { field: { type: 'string', default: '' } }),
    ...(!isDiff ? { step: { type: 'string' }, 'frame-id': { type: 'string' } } : {
      from: { type: 'string' }, to: { type: 'string' }, 'from-timeline': { type: 'string' },
      'from-frame-id': { type: 'string' }, 'to-frame-id': { type: 'string' },
    }),
  } });
  const position = (timeline, key, idKey) => {
    const step = integerOption(values, key);
    const frameId = values[idKey];
    if (step === undefined) {
      if (frameId !== undefined) return { timeline, frameId };
      throw Error('Expected --' + key + ' or --' + idKey);
    }
    return { timeline, step, ...(frameId === undefined ? {} : { frameId }) };
  };
  const to = position(values.timeline, isDiff ? 'to' : 'step', isDiff ? 'to-frame-id' : 'frame-id');
  const from = isDiff ? position(values['from-timeline'] ?? values.timeline, 'from', 'from-frame-id') : undefined;
  const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun: values['dry-run'] });
  try {
    const result = operation === 'evidence' ? archive.frameEvidence(to.timeline, to.step, to.frameId)
      : isDiff ? archive.diffFrames(from, to, values.field) : archive.queryFrame(to.timeline, to.step, values.field, to.frameId);
    return withDryRun(result, trial);
  } finally { close(); }
}

async function writePlaytestFeedback(filename, { operation, timeline, step, frameId, feedbackId, text, dryRun }) {
  const { main, trialRequested } = await resolvePlaytestWriteTarget(filename, dryRun);
  const save = archive => operation === 'update' ? archive.updateFeedback(timeline, step, text, feedbackId, frameId)
    : archive.addFeedback(timeline, step, text, frameId, feedbackId);
  return withPlaytestTargetLock(main, async () => {
    if (!trialRequested) {
      assertNoPlaytestSwap(main);
      return { ok: true, timeline, feedback: await writePlaytestArchive(main, save) };
    }
    if (!hasPlaytestSwap(main)) {
      const feedback = await publishPlaytestCopy(main, playtestSwapPath(main), async (archive, db) => {
        markPlaytestDryRun(db);
        const note = save(archive);
        await archive.validatePortable();
        return note;
      });
      return withDryRun({ ok: true, timeline, feedback, swapCreated: true }, readPlaytestDryRun(main));
    }
    const trial = readPlaytestDryRun(main);
    requireFreshPlaytestDryRun(trial);
    const feedback = await writePlaytestArchive(trial.effectivePath, save);
    return withDryRun({ ok: true, timeline, feedback, swapCreated: false }, trial);
  });
}

async function playtestFeedbackCommand(operation, filename, args) {
  if (!filename || !['add', 'list', 'update'].includes(operation)) throw Error(usage);
  const { values } = parseArgs({ args, options: {
    timeline: { type: 'string', default: 'original' }, 'dry-run': { type: 'boolean' },
    step: { type: 'string' }, 'frame-id': { type: 'string' },
    ...(operation === 'list' ? { 'before-id': { type: 'string' } } : { text: { type: 'string' }, 'feedback-id': { type: 'string' } }),
  } });
  const { timeline, text, 'frame-id': frameId, 'feedback-id': feedbackId, 'dry-run': dryRun } = values;
  const step = integerOption(values, 'step');
  if (step === undefined && frameId === undefined) throw Error('Feedback requires --step N or --frame-id ID');
  if (operation !== 'list') {
    if (!text?.trim()) throw Error('feedback ' + operation + ' requires nonempty --text');
    if (operation === 'update' && feedbackId === undefined) throw Error('feedback update requires --feedback-id');
    return writePlaytestFeedback(filename, { operation, timeline, step, frameId, feedbackId, text, dryRun });
  }
  const beforeId = integerOption(values, 'before-id') ?? null;
  const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun });
  try {
    const target = archive.frameTarget(timeline, step, frameId);
    const notes = archive.feedbackAt(timeline, target.step, beforeId);
    return withDryRun({ ok: true, timeline, step: target.step, frameId: target.frameId, ...notes }, trial);
  } finally { close(); }
}

async function main([operation, filename, ...args]) {
  if (operation === 'serve-player') {
    const { values } = parseArgs({ args: [filename, ...args].filter(value => value !== undefined), options: {
      player: { type: 'string' }, preview: { type: 'string' }, project: { type: 'string' }, inbox: { type: 'string' }, origin: { type: 'string' },
      'editor-origin': { type: 'string' }, host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '4173' },
    } });
    const port = integerOption(values, 'port');
    if ((values.project ? values.player || values.preview : !values.player || !values.preview)
      || !values.inbox || !values.origin || port < 1 || port > 65535)
      throw Error('serve-player requires a project or player and preview directories, an inbox and an origin');
    const { createPlaytestFeedbackServer } = await import('./playtest-feedback-server.mjs');
    const server = await createPlaytestFeedbackServer({ project: values.project, playerDir: values.player, previewDir: values.preview, inboxDir: values.inbox,
      publicOrigin: values.origin, editorOrigin: values['editor-origin'], authorToken: process.env.GODOTAI_PLAYTEST_AUTHOR_TOKEN });
    await new Promise((resolve, reject) => server.once('error', reject).listen(port, values.host, resolve));
    console.log(JSON.stringify({ player: values.origin, inbox: new URL('/api/feedback', values.origin).href }));
    return;
  }
  if (operation === 'help' || operation === '--help') { console.log(usage); return; }
  if (operation === 'test') {
    const { values } = parseArgs({ args, options: { site: { type: 'string' }, out: { type: 'string' } } });
    if (!filename || !values.site || !values.out) throw Error('test requires TESTS.json --site DIRECTORY --out NEW_DIR');
    const { runProjectPlaytests } = await import('./playtest-project-tests.mjs');
    const { recordPlaytest } = await import('./playtest-run.mjs');
    const result = await runProjectPlaytests(filename, { ...values, execute: executePlaytest,
      record: recordPlaytest,
      open: source => readPlaytestArchive(source, { stateOnly: true }),
      addFeedback: (source, step, message) => playtestFeedbackCommand('add', source, ['--step', String(step), '--text=' + message]) });
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (operation === 'suite') {
    const { values } = parseArgs({ args, options: { site: { type: 'string' }, out: { type: 'string' } } });
    if (!filename || !values.site || !values.out) throw Error('suite requires SUITE.json --site DIRECTORY --out NEW_DIR');
    const { runPlaytestSuite } = await import('./playtest-suite.mjs');
    const result = await runPlaytestSuite(filename, { ...values, execute: executePlaytest, verify: verifyPlaytestArchive,
      addFeedback: (source, step, text) => playtestFeedbackCommand('add', source, ['--step', String(step), '--text=' + text]) });
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (operation === 'recover') {
    const { values } = parseArgs({ args, options: { out: { type: 'string' } } });
    if (!filename || !values.out?.endsWith('.godotrecord'))
      throw Error('recover requires FILE.godotrecord --out NEW_FILE.godotrecord');
    const { recoverPlaytestRecording } = await import('./playtest-record-output.mjs');
    console.log(JSON.stringify(await recoverPlaytestRecording(filename, values.out)));
    return;
  }
  if (operation === 'frame') {
    console.log(JSON.stringify(await readFrameCommand(filename, args[0], args.slice(1)), null, 2));
    return;
  }
  if (operation === 'feedback') {
    console.log(JSON.stringify(await playtestFeedbackCommand(filename, args[0], args.slice(1)), null, 2));
    return;
  }
  if (operation === 'branches' && filename) {
    const [action, ...flags] = args;
    const { values } = parseArgs({ args: flags, options: { timeline: { type: 'string' }, out: { type: 'string' } } });
    if (action === 'checkout' ? !values.timeline || !values.out : action === 'delete' ? !values.timeline : action !== undefined || !!values.out || !!values.timeline)
      throw Error(usage);
    if (values.out && !values.out.endsWith('.godotrecord')) throw Error('Choose a new .godotrecord output');
    const { archive, close } = await readPlaytestArchive(filename, { stateOnly: true });
    let result;
    try { result = action === 'delete' ? archive.planBranchDeletion(values.timeline) : archive.branchState(); }
    finally { close(); }
    if (values.out) {
      result = await publishPlaytestCopy(filename, values.out, copy => action === 'checkout'
        ? copy.checkoutBranch(values.timeline) : copy.deleteBranch(result));
    }
    console.log(JSON.stringify(result));
    return;
  }
  if (operation === 'extract') {
    console.log(JSON.stringify(await extractPlaytestRange(filename, args)));
    return;
  }
  if (operation === 'dry-run') {
    if (!['adopt', 'discard'].includes(filename) || args.length !== 1) throw Error(usage);
    console.log(JSON.stringify(await finishPlaytestDryRun(args[0], filename)));
    return;
  }
  if (filename && ['record', 'branch', 'step', 'verify'].includes(operation)) {
    const result = await executePlaytest(operation, filename, args);
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (['bundle-player', 'bundle-replay'].includes(operation) && filename) {
    const { values } = parseArgs({ args, options: {
      out: { type: 'string' }, step: { type: 'string' }, 'frame-id': { type: 'string' }, 'feedback-id': { type: 'string' },
      timeline: { type: 'string', default: 'original' }, before: { type: 'string' }, after: { type: 'string' },
      'preview-base': { type: 'string' }, 'include-runtime': { type: 'boolean' }, 'online-feedback': { type: 'boolean' }, 'dry-run': { type: 'boolean' },
    } });
    const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun: values['dry-run'] });
    try {
      const result = await bundlePlaytestReplay(archive, { out: values.out, timeline: values.timeline,
        previewBase: values['preview-base'], includeRuntime: values['include-runtime'], playerCapture: operation === 'bundle-player', onlineFeedback: values['online-feedback'], feedbackId: values['feedback-id'],
        step: integerOption(values, 'step'), frameId: values['frame-id'], before: integerOption(values, 'before'),
        after: integerOption(values, 'after') });
      console.log(JSON.stringify(withDryRun(result, trial), null, 2));
    } finally { close(); }
    return;
  }
  const [timeline, from, to] = args;
  if (!filename || !['inspect', 'frames', 'observations', 'materialize'].includes(operation))
    throw Error(usage);
  if (operation === 'materialize' && !timeline) throw Error('Choose a new destination directory');
  const inspectOptions = operation === 'inspect' && parseArgs({ args, options: { 'dry-run': { type: 'boolean' } } }).values;
  const { archive, close, extracted, trial } = await readPlaytestArchive(filename,
    operation === 'materialize' ? { extractTo: timeline }
      : { stateOnly: true, dryRun: inspectOptions && inspectOptions['dry-run'], checkDryRunFreshness: true });
  try {
    let result;
    if (operation === 'inspect') result = { schemaVersion: archive.schemaVersion, header: archive.header, paths: archive.paths(), assets: archive.assetEntries() };
    else if (operation === 'frames') result = archive.frames(timeline, Number(from), Number(to ?? from));
    else if (operation === 'observations') result = archive.observations(timeline, Number(from ?? 0));
    else result = extracted;
    console.log(JSON.stringify(withDryRun(result, trial), null, 2));
  } finally { close(); }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    console.error(JSON.stringify({ ok: false, code: error.code ?? 'E_PLAYTEST', error: String(error),
      ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}) }));
    process.exitCode = 1;
  }
}
