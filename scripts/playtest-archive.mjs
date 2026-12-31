#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite';
import { existsSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  MAX_PLAYTEST_FILE_BYTES, MAX_PLAYTEST_STORE_TASKS, PlaytestArchive, playtestDigest, playtestExcerptJSON,
} from '../packages/engine/dist/playtest/archive.js';
export { PlaytestArchive, playtestRuntimeAssets } from '../packages/engine/dist/playtest/archive.js';
import { readPlaytestFrameHit, readPlaytestHitPoint } from '../packages/engine/dist/playtest/frame-hit.js';
import { summarizeStoreResults } from '../packages/engine/dist/playtest/store-plan.js';
import { playtestJSON, readPlaytestStoreField } from '../packages/engine/dist/playtest/game.js';
import {
  materializePlaytest, publishPlaytestArtifact, publishPlaytestClip, publishPlaytestCopy, requireNewPlaytestOutput,
  withPlaytestArchiveCopy, writePlaytestArchive,
} from './playtest-record-output.mjs';
import {
  assertNoPlaytestSwap, assertPlaytestDryRunSnapshot, dryRunOutput, finishPlaytestDryRun, hasPlaytestSwap, markPlaytestDryRun,
  playtestSwapPath, readPlaytestDryRun, requireFreshPlaytestDryRun, resolvePlaytestWriteTarget, withPlaytestTargetLock,
} from './playtest-dry-run.mjs';
import { parsePlaytestActions, playtestArgumentError, readCandidateChecks, readPlaytestInputJSON } from './playtest-action-script.mjs';
import { matchesRootPoint, sceneQuery, verifiedScene } from './playtest-render.mjs';
import { adaptPlaytestDatabase } from './playtest-sqlite.mjs';
import { buildPlaytestBrowserEntry, playtestApplication, requirePlaytestDependency } from './playtest-browser-build.mjs';

export { publishPlaytestClip, readPlaytestStoreField, parsePlaytestActions, readCandidateChecks };
export { compatiblePlaytestCandidate } from '../packages/engine/dist/playtest/game.js';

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

export async function withPlaytestSnapshot(filename, use, { capture, trial } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'godotai-playtest-snapshot-'));
  try {
    const snapshot = path.join(directory, 'snapshot.godotrecord');
    return await withPlaytestArchiveCopy(trial?.effectivePath ?? filename, snapshot, (archive, db) => {
      if (trial) assertPlaytestDryRunSnapshot(trial, db);
      if (capture) {
        const head = archive.paths().find(timeline => timeline.id === 'original');
        if (!capture.frameId || head?.through !== capture.committedThrough
          || archive.frameTarget('original', head.through).frameId !== capture.frameId)
          throw Error('Captured playtest head changed before verification');
      }
      return use(snapshot, archive);
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function extractPlaytestRange(filename, args) {
  const { values } = parseArgs({ args, options: {
    out: { type: 'string' }, timeline: { type: 'string' },
    from: { type: 'string' }, to: { type: 'string' }, 'dry-run': { type: 'boolean' }, timeout: { type: 'string' },
    'from-frame-id': { type: 'string' }, 'to-frame-id': { type: 'string' },
    'replay-prefix': { type: 'boolean' }, godot: { type: 'string' },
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
  const open = () => readPlaytestArchive(filename, { stateOnly: true, dryRun: values['dry-run'] });
  const resolveRange = archive => {
    const timeline = archive.resolveTimeline(values.timeline);
    const from = archive.frameTarget(timeline, fromStep, fromFrameId);
    const to = archive.frameTarget(timeline, toStep, toFrameId);
    return { timeline, fromStep: from.step, toStep: to.step, fromFrameId: from.frameId, toFrameId: to.frameId };
  };
  if (extension === '.godotrecord') {
    if (values.godot === '') throw Error('--godot requires an executable');
    const timeout = timeoutOption(values);
    let trial, coordinates;
    const result = await publishPlaytestClip(out, async database => {
      const source = await open();
      trial = source.trial;
      try {
        coordinates = resolveRange(source.archive);
        return await source.archive.extractClip(database, coordinates.timeline, coordinates.fromStep, coordinates.toStep,
          { replayPrefix: values['replay-prefix'] });
      } finally { source.close(); }
    }, temporary => verifyPlaytestArchive(temporary, { timeout, godot: values.godot }));
    const { timeline: sourceTimeline, ...range } = coordinates;
    return withDryRun({ ...result, ...range, sourceTimeline }, trial);
  }
  if (values['replay-prefix']) throw Error('--replay-prefix applies to executable .godotrecord clips');
  if (values.timeout !== undefined) throw Error('--timeout applies to executable .godotrecord clips');
  if (values.godot !== undefined) throw Error('--godot applies to executable .godotrecord clips');
  const { archive, close, trial } = await open();
  let clip, coordinates;
  try {
    coordinates = resolveRange(archive);
    clip = await archive.rangeExcerpt(coordinates.timeline, coordinates.fromStep, coordinates.toStep);
  } finally { close(); }
  let payload;
  if (extension === '.html') {
    const { createPlaytestReplayHtml } = await import('../apps/playground/src/workbench/playtest-replay.ts');
    const html = await createPlaytestReplayHtml(clip);
    payload = new Uint8Array(await html.arrayBuffer());
  } else payload = playtestExcerptJSON(clip);
  await publishPlaytestArtifact(out, payload);
  return withDryRun({ ok: true, out, schemaVersion: archive.schemaVersion, build: clip.build, originalRunId: clip.originalRunId,
    ...(clip.updatedAt !== undefined && { updatedAt: clip.updatedAt }),
    timeline: clip.timeline, range: clip.range, positions: clip.range.last - clip.range.first + 1, ...coordinates }, trial);
}

export async function bundlePlaytestReplay(archive, { out, timeline: requestedTimeline, step, frameId, feedbackId,
  before = 180, after = 120, previewBase, includeRuntime = false, playerCapture = false, onlineFeedback = false, initialOnly = false, site }) {
  if (site && (!playerCapture || initialOnly)) throw Error('--site requires bundle-player without --initial-only');
  if (onlineFeedback && !playerCapture) throw Error('Online feedback requires bundle-player');
  if (initialOnly && (!playerCapture || onlineFeedback || [requestedTimeline, step, frameId, feedbackId].some(v => v !== undefined)))
    throw Error('--initial-only requires a local player with no replay selection');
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
    const timeline = archive.resolveTimeline(requestedTimeline);
    const feedback = feedbackId === undefined
      ? archive.feedbackAt(timeline, frameId === undefined ? step : archive.frameTarget(timeline, step, frameId).step, null).items[0]
      : archive.feedbackById(timeline, feedbackId, { step, frameId });
    if (!feedback) throw Error('No saved feedback at the selected step and timeline');
    clip = await archive.excerpt({ path: timeline, feedback, before, after });
  } else if (archive.header.clip) throw Error('试玩发布需要完整的构建归档');
  if (playerCapture && !onlineFeedback && !initialOnly && archive.paths().every(path => path.through === 0))
    throw Error('仅初始帧请使用 --initial-only，独立启动包将包含项目源码及初始 KV');
  const { releaseId, candidateId, descriptorHash, buildKey, artifactId, sourceRevision, artifactSet, packs, compiled } = archive.header;
  let start, startAsset;
  if (initialOnly) {
    await archive.validateRecording();
    const project = JSON.parse(archive.project());
    if (!project.files || typeof project.files !== 'object' || Array.isArray(project.files) || !Object.keys(project.files).length)
      throw Error('独立启动包需要原始工程快照');
    const { initial, contract, recordingRun, storeHistoryDurationMs } = archive.header;
    const frameId = archive.frameTarget('original', 0).frameId;
    start = new TextEncoder().encode(JSON.stringify({ version: 1, step: 0, frameId, project, recordingRun, initial, contract,
      storeHistoryDurationMs, releaseId, candidateId, descriptorHash, buildKey, artifactId, sourceRevision }));
    startAsset = { bytes: start.byteLength, sha256: await playtestDigest(start), frameId };
    includeRuntime = true;
  }
  const { releaseRoot: _originalRoot, ...releaseContext } = compiled.releaseContext ?? {};
  const { generation: _originalGeneration, ...manifest } = compiled;
  // External previews skip validateExecution. Site approval also reads packs before bundling.
  if (!includeRuntime || site) await archive.validatePackReceipts();
  let continuation;
  if (site) {
    const { approvePlayerContinuation } = await import('./playtest-player-approval.mjs');
    continuation = await approvePlayerContinuation(archive, site, root);
  }
  const launch = { version: initialOnly ? 2 : 1, ...(continuation && { continuation }), previewBase: root.href, ...(startAsset && { startAsset }),
    releaseId, candidateId, descriptorHash, buildKey, artifactId, sourceRevision, packs,
    ...(artifactSet ? { artifactSet } : {}), ...(onlineFeedback && { onlineFeedback: { contract: archive.header.contract } }), compiled: { ...manifest, releaseContext } };
  const application = playtestApplication;
  const directory = path.resolve(out);
  await mkdir(directory);
  try {
    const player = path.join(directory, 'player');
    await mkdir(path.join(player, 'packs'), { recursive: true });
    const packNames = new Set(packs.map(sha => 'packs/' + sha + '.pck'));
    if (includeRuntime) {
      // Write the verified bytes once, excluding unrelated assets such as screenshots.
      const preview = path.join(directory, 'preview');
      await archive.validateExecution({ async onAsset({ path: name, bytes }, engineMode) {
        if (engineMode) {
          const target = path.join(preview, name);
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, bytes);
        } else if (packNames.has(name)) await writeFile(path.join(player, name), bytes);
      } });
    } else {
      for (const name of packNames) await writeFile(path.join(player, name), (await archive.asset(name)).bytes);
    }
    const html = playerCapture ? 'scripts/playtest-player.html' : 'scripts/playtest-bundle.html';
    await copyFile(new URL(html, application), path.join(player, 'index.html'));
    await writeFile(path.join(player, 'launch.json'), JSON.stringify(launch));
    if (start) await writeFile(path.join(player, 'initial.json'), start);
    if (clip) await writeFile(path.join(player, 'clip.json'), JSON.stringify(clip));
    await writeFile(path.join(player, 'player.js'), await buildPlaytestBrowserEntry('player'));
    if (playerCapture) {
      const sqlite = path.dirname(requirePlaytestDependency.resolve('@sqlite.org/sqlite-wasm'));
      await copyFile(path.join(sqlite, 'sqlite3.wasm'), path.join(player, 'playtest-sqlite.wasm'));
      await writeFile(path.join(player, 'playtest-archive.worker.js'), await buildPlaytestBrowserEntry('playtest-archive.worker'));
    }
    return { directory, player: path.join(directory, 'player'), previewBase: root.href,
      ...(startAsset && { startAsset, includesProjectAndInitialStorage: true }),
      ...(includeRuntime ? { preview: path.join(directory, 'preview') } : {}),
      ...(clip ? { range: clip.range, feedbackId: clip.feedback.feedbackId } : { buildKey, artifactId }) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

const usage = `GodotAI Playtest · Node.js 24+
Browser recording requires a matching playtest-enabled Worker Direct site and Playwright Chromium.
The packaged examples use Full/debug.
create and record embed compressed assets by default. --shared-engine keeps runtime files in GODOTAI_ENGINE_CACHE
(default ~/.cache/godotai/engine). All game packs remain embedded. Use repack --mode portable for delivery.
recover copies committed WAL data and embeds shared assets. Keep the original cache available until export succeeds.
migrate preserves storage mode. serve-player --project requires closed, portable source archives.
create saves the controlled baseline before input. Use frame query, screenshot or hit at --step 0.
Uncached initial observations need a view-frame presenter. A successful create does not guarantee GUI support.
See @godot-js/playtest/README.md and examples/{counter,jump,pointer}.json in the installed package.
Use declared actions and capabilities (pointers, inputFrames, scopedStorage, variableDelta).
Only inline test steps accept {click: "id"} with project uiTargets/uiHit. Ordinary step takes an input script.
Use Store paths (/count) with frame query and until, full frame paths (/store/count) with test checks.

godotai-playtest inspect FILE [--dry-run]
godotai-playtest frames FILE TIMELINE FIRST [LAST]
godotai-playtest observations FILE TIMELINE [AFTER_ID]
godotai-playtest materialize FILE DESTINATION
godotai-playtest frame list FILE [--timeline ID] [--from N] [--to N] [--from-frame-id ID] [--to-frame-id ID] [--limit N] [--dry-run]
godotai-playtest frame query FILE (--step N | --frame-id ID) [--timeline ID] [--field JSON_POINTER] [--dry-run]
godotai-playtest frame hit FILE --point X,Y [--step N | --frame-id ID] [--timeline ID] [--godot EXECUTABLE] [--timeout MS] [--dry-run]
godotai-playtest frame evidence FILE (--step N | --frame-id ID) [--timeline ID] [--dry-run]
godotai-playtest frame screenshot FILE [--step N | --frame-id ID] --out FRAME.png [--timeline ID] [--godot EXECUTABLE] [--offline] [--cache NEW_FILE.godotrecord] [--timeout MS]
godotai-playtest migrate FILE --out NEW_FILE
godotai-playtest frame history FILE (--step N | --frame-id ID) [--timeline ID] [--dry-run]
godotai-playtest frame history-page FILE [--timeline ID] [--from N] [--to N] [--direction forward|backward] [--limit N] [--cursor JSON] [--revision ID] [--dry-run]
godotai-playtest frame storage FILE (--step N | --frame-id ID) --scope SCOPE [--key KEY] [--timeline ID] [--dry-run]
godotai-playtest frame history-dump FILE (--from N | --from-frame-id ID) (--to N | --to-frame-id ID) [--timeline ID] [--dry-run]
godotai-playtest frame diff FILE [--compat] [--revision ID] (--from N | --from-frame-id ID) (--to N | --to-frame-id ID) [--timeline ID] [--from-timeline PATH] [--field JSON_POINTER] [--dry-run]
godotai-playtest frame plan FILE --plan-file TASKS.json [--compat] [--revision ID] [--dry-run]
  Plan ops: query, diff, history, evidence, events. Named Web tasks: hit, hit-render.
  hit-render requires point {x,y} normalized in [0,1) and render {tree,props?}. Optional field "" reads the live Store root.
godotai-playtest feedback add FILE (--step N | --frame-id ID) --text TEXT [--feedback-id ID] [--timeline ID] [--dry-run]
godotai-playtest feedback update FILE (--step N | --frame-id ID) --feedback-id ID --text TEXT [--timeline ID] [--dry-run]
godotai-playtest feedback list FILE (--step N | --frame-id ID) [--timeline ID] [--before-id N] [--dry-run]
godotai-playtest branches FILE
godotai-playtest branches FILE create --name ID_OR_LABEL [--compat] [--revision ID] [--timeline ID] [--step N|last | --frame-id ID] [--out NEW_FILE.godotrecord | --dry-run]
godotai-playtest branches FILE checkout --timeline ID --out NEW_FILE.godotrecord
godotai-playtest branches FILE delete --timeline ID [--out NEW_FILE.godotrecord]
godotai-playtest branches FILE truncate --timeline ID --step N [--out NEW_FILE.godotrecord]
godotai-playtest extract FILE (--from N | --from-frame-id ID) (--to N | --to-frame-id ID) --out NEW_FILE.html|NEW_FILE.json|NEW_FILE.godotrecord [--timeline ID] [--dry-run] [--replay-prefix] [--timeout MS] [--godot EXECUTABLE]
godotai-playtest create PROJECT [--shared-engine] --site DIRECTORY --out FILE.godotrecord [--entry src/start.ts] [--storage SAVE.json]
godotai-playtest repack FILE --mode portable|shared --out NEW_FILE.godotrecord
godotai-playtest record PROJECT [--shared-engine] --site DIRECTORY --input SCRIPT.json --out FILE.godotrecord [--godot EXECUTABLE] [--entry src/start.ts] [--feedback TEXT] [--storage SAVE.json]
godotai-playtest branch FILE --input SCRIPT.json --out NEW_FILE.godotrecord [--input-handoff script] [--godot EXECUTABLE] [--timeline ID] [--step N] [--frame-id ID] [--name ID] [--retain-seconds 0|10|30|60] [--timeout MS]
godotai-playtest step FILE (--input SCRIPT.json | --ms MS [--repeat N]) [--input-handoff script] [--godot EXECUTABLE] [--timeline ID] [--from N] [--frame-id ID] [--expect-head N] [--retain-seconds 0|10|30|60] [--timeout MS] [--dry-run] [--replay-prefix] [--check-render [--render-props PROPS.json]]
  --input-handoff script continues held actions and pointers from a nonzero frame for manual branch or step scripts.
  --check-render compares the first draw of the final fixed Web step with a fresh restore of the same checkpoint.
  PROPS.json overrides compatible contract probes with up to 16 {path,property} entries (visible, position or rotation).
  A mismatch or unavailable check exits nonzero. Inspect renderCheck.status before retrying. Committed inputs stay committed.
godotai-playtest dry-run adopt|discard FILE.godotrecord
godotai-playtest recover FILE.godotrecord --out NEW_FILE.godotrecord
godotai-playtest verify FILE.godotrecord [--godot EXECUTABLE] [--timeline ID] [--step N] [--frame-id ID] [--single] [--restore-from N] [--timeout MS] [--dry-run]
godotai-playtest verify FILE.godotrecord --candidate PROJECT --site DIRECTORY --assertion NAME [--entry src/start.ts] [--preserve-through N] [--candidate-mode regression|repair] [--checks JSON_ARRAY] [--feedback-id ID] [--step TARGET]
godotai-playtest bundle-player FILE --out NEW_DIR --preview-base URL [--site TRUSTED_DIRECTORY] [--include-runtime] [--online-feedback | --initial-only]
    --initial-only includes project source, initial storage and runtime. No historical input or feedback.
godotai-playtest serve-player (--player DIR --preview DIR | --project PROJECT.json) --inbox DIR --origin URL [--editor-origin URL] [--host HOST] [--port PORT]
godotai-playtest bundle-replay FILE.godotrecord --out NEW_DIR (--step N | --frame-id ID | --feedback-id ID) --preview-base URL [--timeline ID] [--before 180] [--after 120] [--include-runtime] [--dry-run]
godotai-playtest test TESTS.json|TESTS.mjs --site DIRECTORY --out NEW_DIR
godotai-playtest suite SUITE.json --site DIRECTORY --out NEW_DIR`;

function integerOption(values, key) {
  const value = values[key];
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw playtestArgumentError('Expected a nonnegative integer for --' + key);
  return Number(value);
}

function timeoutOption(values) {
  const timeout = integerOption(values, 'timeout');
  if (timeout !== undefined && (timeout < 1 || timeout > 2147483647)) throw playtestArgumentError('Invalid --timeout');
  return timeout;
}

function retentionOption(values) {
  const seconds = integerOption(values, 'retain-seconds');
  if (seconds !== undefined && ![0, 10, 30, 60].includes(seconds)) throw playtestArgumentError('Expected 0, 10, 30, or 60 for --retain-seconds');
  return seconds;
}

// Studio is copied separately into the kit. Keep the compiler in this bundle.
export async function compileStudioGame(site) {
  const { readBuild } = await import('./playtest-run.mjs');
  return readBuild(path.resolve('game'), site, 'src/start.ts', true);
}

async function executePlaytest(operation, filename, args) {
  if (operation === 'create') {
    const { values } = parseArgs({ args, options: {
      'shared-engine': { type: 'boolean' }, site: { type: 'string' }, entry: { type: 'string' }, storage: { type: 'string' }, out: { type: 'string' },
    } });
    if (!values.site || !values.out?.endsWith('.godotrecord'))
      throw playtestArgumentError('create requires --site and --out FILE.godotrecord');
    const { createPlaytest } = await import('./playtest-run.mjs');
    return createPlaytest(filename, { ...values, sharedEngine: values['shared-engine'] });
  }
  if (operation === 'record') {
    const { values } = parseArgs({ args, options: {
      'shared-engine': { type: 'boolean' }, site: { type: 'string' }, entry: { type: 'string' }, input: { type: 'string' },
      out: { type: 'string' }, feedback: { type: 'string' }, storage: { type: 'string' }, godot: { type: 'string' },
    } });
    if (!values.site || !values.input || !values.out?.endsWith('.godotrecord'))
      throw playtestArgumentError('record requires --site, --input and --out FILE.godotrecord');
    if (values.godot === '') throw playtestArgumentError('--godot requires an executable');
    const { recordPlaytest } = await import('./playtest-run.mjs');
    return recordPlaytest(filename, { ...values, sharedEngine: values['shared-engine'] });
  }
  if (operation === 'branch') {
    const { values } = parseArgs({ args, options: {
      timeline: { type: 'string' }, step: { type: 'string' }, 'frame-id': { type: 'string' }, name: { type: 'string' },
      input: { type: 'string' }, out: { type: 'string' }, timeout: { type: 'string' }, 'replay-prefix': { type: 'boolean' },
      'retain-seconds': { type: 'string' }, godot: { type: 'string' }, 'input-handoff': { type: 'string' },
    } });
    if (!values.input || !values.out?.endsWith('.godotrecord'))
      throw playtestArgumentError('branch requires FILE.godotrecord --input SCRIPT.json --out NEW_FILE.godotrecord');
    if (values.godot === '') throw playtestArgumentError('--godot requires an executable');
    const { branchPlaytest } = await import('./playtest-run.mjs');
    return branchPlaytest(filename, { ...values, frameId: values['frame-id'], replayPrefix: values['replay-prefix'], inputHandoff: values['input-handoff'],
      step: integerOption(values, 'step'), timeout: timeoutOption(values), retentionSeconds: retentionOption(values) });
  }
  if (operation === 'step') {
    const { values } = parseArgs({ args, options: {
      timeline: { type: 'string' }, from: { type: 'string' }, 'frame-id': { type: 'string' }, 'expect-head': { type: 'string' },
      input: { type: 'string' }, ms: { type: 'string' }, repeat: { type: 'string' }, timeout: { type: 'string' }, 'dry-run': { type: 'boolean' }, 'replay-prefix': { type: 'boolean' },
      'check-render': { type: 'boolean' }, 'render-props': { type: 'string' },
      'retain-seconds': { type: 'string' }, godot: { type: 'string' }, 'input-handoff': { type: 'string' },
    } });
    if (Boolean(values.input) === (values.ms !== undefined) || values.repeat !== undefined && values.ms === undefined)
      throw playtestArgumentError('Choose --input SCRIPT.json or --ms MS with optional --repeat N');
    if (values['render-props'] !== undefined && !values['check-render']) throw playtestArgumentError('--render-props requires --check-render');
    if (values.godot === '') throw playtestArgumentError('--godot requires an executable');
    const script = values.ms === undefined ? undefined : parsePlaytestActions({
      steps: [{ steps: integerOption(values, 'repeat') ?? 1, deltaMs: Number(values.ms) }],
    });
    const { stepPlaytest } = await import('./playtest-run.mjs');
    return stepPlaytest(filename, { timeline: values.timeline, input: values.input, script, godot: values.godot, dryRun: values['dry-run'], replayPrefix: values['replay-prefix'],
      inputHandoff: values['input-handoff'], checkRender: values['check-render'], verify: verifyPlaytestArchive,
      renderProps: values['render-props'] === undefined ? undefined : await readPlaytestInputJSON(values['render-props']),
      from: integerOption(values, 'from'), frameId: values['frame-id'], expectHead: integerOption(values, 'expect-head'),
      timeout: timeoutOption(values), retentionSeconds: retentionOption(values) });
  }
  const { values } = parseArgs({ args, options: {
    timeline: { type: 'string' }, step: { type: 'string' }, 'frame-id': { type: 'string' },
    single: { type: 'boolean' }, 'restore-from': { type: 'string' }, timeout: { type: 'string' }, 'dry-run': { type: 'boolean' },
    candidate: { type: 'string' }, site: { type: 'string' }, entry: { type: 'string' }, godot: { type: 'string' },
    assertion: { type: 'string' }, 'preserve-through': { type: 'string' }, 'candidate-mode': { type: 'string' }, checks: { type: 'string' }, 'feedback-id': { type: 'string' },
  } });
  if (values['restore-from'] !== undefined && values.candidate) throw Error('Choose a checkpoint or candidate verification');
  if (values.godot !== undefined && (!values.godot || values.candidate))
    throw Error('--godot requires an executable and applies to archived replay verification');
  if (values.candidate ? !values.site || !values.assertion :
    values.site || values.entry || values.assertion || values['preserve-through'] !== undefined || values['candidate-mode'] !== undefined
      || values['feedback-id'] !== undefined)
    throw Error('Candidate options require --candidate, --site and --assertion');
  if (values.checks !== undefined) {
    try { values.checks = JSON.parse(values.checks); }
    catch { throw playtestArgumentError('Expected a JSON array for --checks', '/checks'); }
  }
  return verifyPlaytestArchive(filename, { ...values, dryRun: values['dry-run'], step: integerOption(values, 'step'),
    frameId: values['frame-id'], timeout: timeoutOption(values), preserveThrough: integerOption(values, 'preserve-through'),
    candidateMode: values['candidate-mode'], feedbackId: values['feedback-id'], restoreFrom: integerOption(values, 'restore-from') });
}

export async function verifyPlaytestArchive(filename, options = {}) {
  if (!options.candidate && options.checks !== undefined)
    throw playtestArgumentError('--checks requires --candidate', '/checks');
  if (options.candidate)
    options = { ...options, checks: readCandidateChecks(options.candidateMode ?? 'regression', options.checks) };
  if (options.godot === '' || options.godot && options.candidate)
    throw Error('--godot requires an executable and applies to archived replay verification');
  if (options.godot) {
    const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun: options.dryRun });
    try {
      const { verifyNativePlaytest } = await import('./playtest-native-run.mjs');
      return withDryRun(await verifyNativePlaytest(archive, options), trial);
    } finally { close(); }
  }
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

async function screenshotFrame(filename, args) {
  const { values } = parseArgs({ args, options: { timeline: { type: 'string' }, step: { type: 'string' },
    'frame-id': { type: 'string' }, out: { type: 'string' }, offline: { type: 'boolean' }, cache: { type: 'string' }, godot: { type: 'string' },
    timeout: { type: 'string' },
  } });
  if (!values.out?.endsWith('.png') || values.cache !== undefined && !values.cache.endsWith('.godotrecord'))
    throw Error('Choose --out FRAME.png and an optional --cache NEW_FILE.godotrecord');
  await requireNewPlaytestOutput(path.resolve(values.out));
  if (values.cache) await requireNewPlaytestOutput(path.resolve(values.cache));
  const requested = integerOption(values, 'step');
  const frameId = values['frame-id'];
  if (values.godot === '') throw Error('--godot requires an executable');
  const nativeBinary = values.godot && await (await import('./playtest-native-run.mjs')).nativePlaytestBinaryDigest(values.godot);
  const resolve = async (archive, timeline, step) => {
    const target = archive.frameTarget(timeline, step, frameId);
    const { buildKey, artifactId, releaseId, descriptorHash, candidateId } = archive.header;
    const key = await playtestDigest(Buffer.from(playtestJSON({
      buildKey, artifactId, releaseId, descriptorHash, candidateId, frame: target.frame, frameId: target.frameId ?? null,
    })));
    const nativePrefix = 'evidence/native/' + key + '-';
    const path = nativeBinary ? nativePrefix + nativeBinary + '.png' : 'evidence/' + key + '.png';
    return { target, path, nativePrefix };
  };
  const { archive, close } = await readPlaytestArchive(filename, { stateOnly: true });
  let timeline, position, cached;
  try {
    timeline = archive.resolveTimeline(values.timeline);
    const head = archive.paths().find(branch => branch.id === timeline);
    if (!head) throw Error('Choose an available playtest branch');
    position = await resolve(archive, timeline, requested ?? (frameId === undefined ? head.through : undefined));
    try { cached = await archive.asset(position.path); }
    catch (error) {
      if (error.code !== 'missing_asset') throw error;
      if (values.offline && !nativeBinary) {
        const available = archive.assetEntries().filter(asset => asset.path.startsWith(position.nativePrefix));
        if (available.length > 1) throw Error('Choose a native screenshot build with --godot');
        if (available.length) cached = await archive.asset(available[0].path);
      }
    }
  } finally { close(); }
  const { step, frameId: resolvedId } = position.target;
  let bytes = cached && Buffer.from(cached.bytes);
  if (!bytes) {
    if (values.offline) throw Error('No cached screenshot for the selected frame');
    const report = await verifyPlaytestArchive(filename, { timeline, step, frameId: resolvedId, screenshot: true,
      expectedFrame: playtestJSON(position.target.frame), godot: values.godot, timeout: timeoutOption(values) });
    if (!report.ok || !report.original.image?.png)
      throw Error(report.original?.reason ?? report.original?.event?.reason ?? 'Could not verify and capture the selected frame');
    if (nativeBinary && report.execution?.binarySha256 !== nativeBinary) throw Error('Native Godot executable changed before capture');
    bytes = Buffer.from(report.original.image.png, 'base64');
  }
  const size = playtestPngSize(bytes);
  const sha256 = await playtestDigest(bytes);
  if (values.cache) await publishPlaytestCopy(filename, values.cache, async copy => {
    const current = await resolve(copy, timeline, step);
    if (current.path !== position.path) throw Error('Frame changed before screenshot caching');
    if (!cached) await copy.addAsset({ path: position.path, sha256, bytes });
    await copy.validatePortable();
  });
  await publishPlaytestArtifact(values.out, bytes);
  return { ok: true, timeline, step, frameId: resolvedId, out: path.resolve(values.out), ...size,
    sha256, source: cached ? 'cached' : 'rendered',
    backend: nativeBinary || cached?.path.startsWith(position.nativePrefix) ? 'native' : 'web', ...(values.cache && { cache: path.resolve(values.cache) }) };
}

async function hitFrame(filename, args) {
  const { values } = parseArgs({ args, options: {
    point: { type: 'string' }, timeline: { type: 'string' }, step: { type: 'string' }, 'frame-id': { type: 'string' },
    godot: { type: 'string' }, timeout: { type: 'string' }, 'dry-run': { type: 'boolean' },
  } });
  const coordinates = values.point?.split(',').map(value => value.trim());
  const normalized = coordinates?.length === 2 && coordinates.every(value => /^\d*\.?\d+$/.test(value))
    && readPlaytestHitPoint({ x: Number(coordinates[0]), y: Number(coordinates[1]) });
  if (!normalized) throw Error('Expected --point X,Y with normalized viewport coordinates in [0,1)');
  const report = await verifyPlaytestArchive(filename, { timeline: values.timeline, step: integerOption(values, 'step'),
    frameId: values['frame-id'], godot: values.godot, timeout: timeoutOption(values), dryRun: values['dry-run'], hit: normalized });
  const hit = readPlaytestFrameHit(report.original?.hit);
  if (!report.ok || !hit) throw Error(report.original?.reason ?? report.original?.event?.reason ?? 'Could not query the verified playtest frame');
  const { timeline, through, frameId, execution, source, sourceTimelineSha256 } = report;
  if (through === 0 && !matchesRootPoint(normalized, hit)) throw Error('Initial hit point differs from the requested position');
  return { ok: true, timeline, step: through, frameId, backend: execution?.backend ?? 'web', ...(execution && { execution }),
    buildKey: source.buildKey, artifactId: source.artifactId, releaseId: source.releaseId, sourceTimelineSha256,
    normalized, ...hit, ...(report.dryRun && { dryRun: true, archivePath: report.archivePath, effectivePath: report.effectivePath, stale: report.stale }) };
}

function playtestPngSize(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    || bytes.toString('ascii', 12, 16) !== 'IHDR') throw Error('Invalid screenshot PNG');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

const planOptions = { compat: { type: 'boolean' }, revision: { type: 'string' } };
const readOptions = values => ({ compatibility: values.compat ? '1game' : undefined, expectedRevision: values.revision });
const hitTask = task => task?.op === 'hit' || task?.op === 'hit-render';

export async function mixedFramePlan(filename, tasks, options = {}, verify = verifyPlaytestArchive) {
  const trial = options.dryRun ? readPlaytestDryRun(filename, { checkFreshness: false }) : undefined;
  return withPlaytestSnapshot(filename, async (snapshot, archive) => {
    // Resolve named positions and validate the revision before launching any replay.
    // Reuse query validation for the field, but discard its value for hit tasks.
    const plan = archive.storePlan(tasks.map(task => hitTask(task)
      ? { ...task, op: 'query' } : task), undefined, options);
    if (plan.correlation !== 'taskId') throw Error('Hit tasks require a named frame plan');
    const { results } = plan;
    const queries = tasks.map(task => task?.op === 'hit-render' && sceneQuery(task.render, task.point));
    for (const [index, task] of tasks.entries()) {
      const row = results[index];
      if (!hitTask(task) || !row.ok) continue;
      const { taskId, timeline, step, frameId } = row;
      const target = { taskId, op: task.op, timeline, step, frameId };
      const point = readPlaytestHitPoint(task.point);
      const query = queries[index];
      if (!point || task.op === 'hit-render' && !query) {
        results[index] = { ...target, ok: false, error: { code: 'invalid_task',
          message: task.op === 'hit-render' ? 'Expected a visible frame, normalized point and bounded render tree and props'
            : 'Expected a visible frame, normalized point and optional Store field' } };
        continue;
      }
      try {
        const report = await verify(snapshot, { timeline, step, frameId, hit: point, hitField: task.field,
          ...(query && { render: query, expectedRevision: plan.revision }) });
        const hit = readPlaytestFrameHit(report.original?.hit);
        const { run, runtimeStore } = report.original ?? {};
        if (!report.ok || !hit || !run?.runId || report.through !== step || report.timeline !== timeline || report.frameId !== frameId)
          throw Error(report.original?.reason ?? 'Missing or mismatched verified hit');
        if (step === 0 && !query && !matchesRootPoint(point, hit)) throw Error('Initial hit point differs from the requested position');
        if (task.field !== undefined && runtimeStore?.field !== task.field)
          throw Error('Missing or mismatched runtime Store field');
        if (query) {
          const { original, source } = report;
          if (source?.path !== timeline || source.digestThrough !== step || original.hit.step !== step || original.hit.runId !== run.runId
              || original.hit.releaseId !== archive.header.releaseId || ['buildKey', 'artifactId', 'releaseId'].some(key =>
                source[key] !== archive.header[key] || original[key] !== archive.header[key]))
            throw Error('Hit source or run differs from the selected frame');
          if (task.field !== undefined && (typeof runtimeStore.found !== 'boolean' || !Number.isSafeInteger(runtimeStore.storeRevision)
              || runtimeStore.found !== Object.hasOwn(runtimeStore, 'value')))
            throw Error('Incomplete runtime Store result');
        }
        results[index] = { ...target, ok: true, runId: run.runId, normalized: point, hit,
          ...(query && { render: verifiedScene(query, report.original.render, { step, run, header: archive.header }, hit) }),
          ...(task.field !== undefined && { runtimeStore }) };
      } catch (error) {
        results[index] = { ...target, ok: false, error: { code: 'read_failed', message: String(error) } };
      }
    }
    return withDryRun({ ...plan, ...summarizeStoreResults(results, true) }, trial);
  }, { trial });
}

async function framePlan(filename, args) {
  const { values } = parseArgs({ args, options: { ...planOptions, 'plan-file': { type: 'string' }, 'dry-run': { type: 'boolean' } } });
  if (!values['plan-file']) throw Error('frame plan requires --plan-file TASKS.json');
  const tasks = JSON.parse(await readFile(values['plan-file'], 'utf8'));
  if (!Array.isArray(tasks) || tasks.length < 1 || tasks.length > MAX_PLAYTEST_STORE_TASKS)
    throw Error('Expected a frame plan with 1–' + MAX_PLAYTEST_STORE_TASKS + ' tasks');
  if (tasks.some(task => hitTask(task) && task.taskId !== undefined))
    return mixedFramePlan(filename, tasks, { ...readOptions(values), dryRun: values['dry-run'] });
  const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun: values['dry-run'] });
  try { return withDryRun(archive.storePlan(tasks, () => archive.resolveTimeline(), readOptions(values)), trial); }
  finally { close(); }
}

async function readFrameCommand(operation, filename, args) {
  if (operation === 'history-page' && filename) {
    const { values } = parseArgs({ args, options: {
      timeline: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, direction: { type: 'string' },
      limit: { type: 'string' }, cursor: { type: 'string' }, revision: { type: 'string' }, 'dry-run': { type: 'boolean' },
    } });
    const cursor = values.cursor === undefined ? undefined : JSON.parse(values.cursor);
    const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun: values['dry-run'] });
    try {
      const timeline = archive.resolveTimeline(values.timeline ?? cursor?.timeline);
      return withDryRun(archive.storeCommitPage(timeline, { from: integerOption(values, 'from'), to: integerOption(values, 'to'),
        direction: values.direction, limit: integerOption(values, 'limit'), expectedRevision: values.revision, cursor }), trial);
    } finally { close(); }
  }
  if (operation === 'screenshot' && filename) return screenshotFrame(filename, args);
  if (operation === 'hit' && filename) return hitFrame(filename, args);
  if (!filename || !['list', 'query', 'diff', 'evidence', 'history', 'storage', 'history-dump', 'plan'].includes(operation)) throw Error(usage);
  if (operation === 'history-dump') {
    const { values } = parseArgs({ args, options: {
      timeline: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, 'dry-run': { type: 'boolean' },
      'from-frame-id': { type: 'string' }, 'to-frame-id': { type: 'string' },
    } });
    const from = integerOption(values, 'from'), to = integerOption(values, 'to');
    const fromId = values['from-frame-id'], toId = values['to-frame-id'];
    if (from === undefined && fromId === undefined || to === undefined && toId === undefined)
      throw Error('frame history-dump requires start and end coordinates');
    const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun: values['dry-run'] });
    try {
      const timeline = archive.resolveTimeline(values.timeline);
      const first = archive.frameTarget(timeline, from, fromId);
      const last = archive.frameTarget(timeline, to, toId);
      return withDryRun({ ...archive.storeHistoryDump(timeline, first.step, last.step),
        fromFrameId: first.frameId, toFrameId: last.frameId }, trial);
    }
    finally { close(); }
  }
  if (operation === 'list') {
    const { values } = parseArgs({ args, options: {
      timeline: { type: 'string' }, 'dry-run': { type: 'boolean' },
      from: { type: 'string' }, to: { type: 'string' }, limit: { type: 'string' },
      'from-frame-id': { type: 'string' }, 'to-frame-id': { type: 'string' },
    } });
    const from = integerOption(values, 'from'), to = integerOption(values, 'to'), limit = integerOption(values, 'limit');
    const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun: values['dry-run'] });
    try {
      return withDryRun(archive.frameList(archive.resolveTimeline(values.timeline), { from, to, limit,
        fromFrameId: values['from-frame-id'], toFrameId: values['to-frame-id'] }), trial);
    } finally { close(); }
  }
  if (operation === 'plan') return framePlan(filename, args);
  const isDiff = operation === 'diff';
  const { values } = parseArgs({ args, options: {
    timeline: { type: 'string' }, 'dry-run': { type: 'boolean' },
    ...(isDiff && planOptions),
    ...(['query', 'diff'].includes(operation) && { field: { type: 'string', default: '' } }),
    ...(operation === 'storage' && { scope: { type: 'string' }, key: { type: 'string' } }),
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
  const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun: values['dry-run'] });
  try {
    const timeline = archive.resolveTimeline(values.timeline);
    const to = position(timeline, isDiff ? 'to' : 'step', isDiff ? 'to-frame-id' : 'frame-id');
    const from = isDiff ? position(values['from-timeline'] ?? timeline, 'from', 'from-frame-id') : undefined;
    if (operation === 'storage') {
      const { scope, key } = values;
      if (!scope || key === '') throw Error('Expected a storage --scope and optional non-empty --key');
      if (!archive.header.contract.scopedStorage) throw Error('Playtest archive does not use scoped storage');
      const { frame, step, frameId } = archive.frameTarget(to.timeline, to.step, to.frameId);
      const entries = Object.hasOwn(frame.storage, scope) ? frame.storage[scope] : {};
      const found = key !== undefined && Object.hasOwn(entries, key);
      return withDryRun({ ok: true, timeline: to.timeline, step, frameId, scope,
        ...(key === undefined ? { keys: Object.keys(entries).sort() } : { key, found, ...(found && { value: entries[key] }) }),
      }, trial);
    }
    const result = operation === 'evidence' ? archive.frameEvidence(to.timeline, to.step, to.frameId)
      : operation === 'history' ? archive.frameStoreHistory(to.timeline, to.step, to.frameId)
      : isDiff ? archive.diffFrames(from, to, values.field, readOptions(values)) : archive.queryFrame(to.timeline, to.step, values.field, to.frameId);
    return withDryRun(result, trial);
  } finally { close(); }
}

async function editPlaytestArchive(filename, dryRun, save) {
  const { main, trialRequested } = await resolvePlaytestWriteTarget(filename, dryRun);
  return withPlaytestTargetLock(main, async () => {
    if (!trialRequested) {
      assertNoPlaytestSwap(main);
      return await writePlaytestArchive(main, save);
    }
    if (!hasPlaytestSwap(main)) {
      const result = await publishPlaytestCopy(main, playtestSwapPath(main), async (archive, db) => {
        markPlaytestDryRun(db);
        const result = save(archive);
        await archive.validatePortable();
        return result;
      });
      return withDryRun({ ...result, swapCreated: true }, readPlaytestDryRun(main));
    }
    const trial = readPlaytestDryRun(main);
    requireFreshPlaytestDryRun(trial);
    const result = await writePlaytestArchive(trial.effectivePath, save);
    return withDryRun({ ...result, swapCreated: false }, trial);
  });
}

async function playtestFeedbackCommand(operation, filename, args) {
  if (!filename || !['add', 'list', 'update'].includes(operation)) throw Error(usage);
  const { values } = parseArgs({ args, options: {
    timeline: { type: 'string' }, 'dry-run': { type: 'boolean' },
    step: { type: 'string' }, 'frame-id': { type: 'string' },
    ...(operation === 'list' ? { 'before-id': { type: 'string' } } : { text: { type: 'string' }, 'feedback-id': { type: 'string' } }),
  } });
  const { text, 'frame-id': frameId, 'feedback-id': feedbackId, 'dry-run': dryRun } = values;
  const step = integerOption(values, 'step');
  if (step === undefined && frameId === undefined) throw Error('Feedback requires --step N or --frame-id ID');
  if (operation !== 'list') {
    if (!text?.trim()) throw Error('feedback ' + operation + ' requires nonempty --text');
    if (operation === 'update' && feedbackId === undefined) throw Error('feedback update requires --feedback-id');
    return editPlaytestArchive(filename, dryRun, archive => {
      const timeline = archive.resolveTimeline(values.timeline);
      return { ok: true, timeline, feedback: operation === 'update'
        ? archive.updateFeedback(timeline, step, text, feedbackId, frameId)
        : archive.addFeedback(timeline, step, text, frameId, feedbackId) };
    });
  }
  const beforeId = integerOption(values, 'before-id') ?? null;
  const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun });
  try {
    const timeline = archive.resolveTimeline(values.timeline);
    const target = archive.frameTarget(timeline, step, frameId);
    const notes = archive.feedbackAt(timeline, target.step, beforeId);
    return withDryRun({ ok: true, timeline, step: target.step, frameId: target.frameId, ...notes }, trial);
  } finally { close(); }
}

const addFeedbackToFrame = (source, { timeline, step, frameId }, text) => playtestFeedbackCommand('add', source,
  ['--timeline', timeline, '--step', String(step), '--frame-id', frameId, '--text=' + text]);

async function main([operation, filename, ...args]) {
  if (operation === 'repack' && filename) {
    const { values: { mode, out } } = parseArgs({ args, options: { mode: { type: 'string' }, out: { type: 'string' } } });
    if (!['portable', 'shared'].includes(mode) || !out?.endsWith('.godotrecord'))
      throw playtestArgumentError('repack requires --mode portable|shared and --out NEW_FILE.godotrecord');
    assertNoPlaytestSwap(filename);
    const result = await publishPlaytestCopy(filename, out, async archive => {
      await archive.repackEngine(mode);
      return { ok: true, out, mode, standalone: !archive.sharedEngine, revision: archive.revision };
    }, undefined, async temporary => {
      // The conversion audited the timeline. Reopen only to verify the stored assets.
      const opened = await readPlaytestArchive(temporary, { stateOnly: true });
      try { await opened.archive.validateExecution(); } finally { opened.close(); }
    });
    console.log(JSON.stringify({ ...result, bytes: (await stat(out)).size }));
    return;
  }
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
    if (!filename || !values.site || !values.out) throw playtestArgumentError('test requires TESTS.json --site DIRECTORY --out NEW_DIR');
    const { runProjectPlaytests } = await import('./playtest-project-tests.mjs');
    const { withProjectTest } = await import('./playtest-run.mjs');
    const result = await withProjectTest(values.site, verifyPlaytestArchive, batch =>
      runProjectPlaytests(filename, { ...values, ...batch, withSnapshot: withPlaytestSnapshot, addFeedback: addFeedbackToFrame }));
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (operation === 'suite') {
    const { values } = parseArgs({ args, options: { site: { type: 'string' }, out: { type: 'string' } } });
    if (!filename || !values.site || !values.out) throw Error('suite requires SUITE.json --site DIRECTORY --out NEW_DIR');
    const { runPlaytestSuite } = await import('./playtest-suite.mjs');
    const result = await runPlaytestSuite(filename, { ...values, execute: executePlaytest, verify: verifyPlaytestArchive,
      withSnapshot: withPlaytestSnapshot, addFeedback: addFeedbackToFrame });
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
    if (action === 'create') {
      const { values } = parseArgs({ args: flags, options: { ...planOptions, name: { type: 'string' }, timeline: { type: 'string' },
        step: { type: 'string' }, 'frame-id': { type: 'string' }, out: { type: 'string' }, 'dry-run': { type: 'boolean' } } });
      if (!values.name || values.out !== undefined && (!values.out.endsWith('.godotrecord') || values['dry-run']))
        throw Error(usage);
      const last = values.compat && values.step === 'last';
      if (last && values['frame-id'] !== undefined) throw Object.assign(Error('Choose last or an explicit frame ID'), { code: 'CLI_BAD_ARGS' });
      const step = last ? undefined : integerOption(values, 'step');
      const save = archive => {
        if (values.compat) {
          const state = archive.createAndCheckoutBranch(values.name, { timeline: values.timeline, step,
            frameId: values['frame-id'], expectedRevision: values.revision });
          return { ok: true, ...state, revision: archive.revision };
        }
        if (values.revision !== undefined) throw Error('Use --compat to pin the branch source revision');
        const timeline = archive.resolveTimeline(values.timeline);
        return { ok: true, ...archive.createBranch(values.name, { timeline, step, frameId: values['frame-id'] }) };
      };
      const result = values.out ? await publishPlaytestCopy(filename, values.out, save)
        : await editPlaytestArchive(filename, values['dry-run'], save);
      console.log(JSON.stringify(result));
      return;
    }
    const { values } = parseArgs({ args: flags, options: { timeline: { type: 'string' }, out: { type: 'string' }, step: { type: 'string' } } });
    const step = integerOption(values, 'step');
    if (action === 'checkout' ? !values.timeline || !values.out || step !== undefined
      : action === 'delete' ? !values.timeline || step !== undefined
      : action === 'truncate' ? !values.timeline || step === undefined
      : action !== undefined || !!values.out || !!values.timeline || step !== undefined)
      throw Error(usage);
    if (values.out && !values.out.endsWith('.godotrecord')) throw Error('Choose a new .godotrecord output');
    const { archive, close } = await readPlaytestArchive(filename, { stateOnly: true });
    let result;
    try { result = action === 'delete' ? archive.planBranchDeletion(values.timeline)
      : action === 'truncate' ? archive.planBranchTruncation(values.timeline, step) : { ...archive.branchState(), revision: archive.revision }; }
    finally { close(); }
    if (values.out) {
      // Reopen the staged file on an independent, read-only connection before
      // it can become visible at --out. State-only recordings need no assets.
      const verifyDeletion = async temporary => {
        const staged = await readPlaytestArchive(temporary, { stateOnly: true });
        try {
          const state = staged.archive.branchState();
          if (state.needsRepair || state.branches.some(path => path.id === values.timeline))
            throw Error('Deleted branch or invalid checkout in the playtest copy');
          await staged.archive.auditFrames();
        } finally { staged.close(); }
      };
      const edit = copy => action === 'checkout' ? copy.checkoutBranch(values.timeline)
        : action === 'truncate' ? copy.truncateBranch(result) : copy.deleteBranch(result);
      result = await publishPlaytestCopy(filename, values.out, edit, undefined, action === 'delete' ? verifyDeletion : undefined);
    }
    console.log(JSON.stringify(result));
    return;
  }
  if (operation === 'migrate' && filename) {
    const { values } = parseArgs({ args, options: { out: { type: 'string' } } });
    if (!values.out) throw Error('migrate requires a new --out file');
    let receipt;
    await publishPlaytestCopy(filename, values.out, async archive => {
      receipt = await archive.migrateStagedCopy();
    }, undefined, async temporary => {
      const reopened = await readPlaytestArchive(temporary, { stateOnly: true });
      try {
        if (reopened.archive.schemaVersion !== 9 || (await reopened.archive.migrationEvidence()).digest !== receipt.digest)
          throw Error('Migration could not be verified after reopen');
      } finally { reopened.close(); }
    });
    console.log(JSON.stringify(receipt));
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
  if (filename && ['create', 'record', 'branch', 'step', 'verify'].includes(operation)) {
    const result = await executePlaytest(operation, filename, args);
    console.log(JSON.stringify(result));
    if (!result.ok || ['mismatch', 'unavailable'].includes(result.renderCheck?.status)) process.exitCode = 1;
    return;
  }
  if (['bundle-player', 'bundle-replay'].includes(operation) && filename) {
    const { values } = parseArgs({ args, options: {
      out: { type: 'string' }, step: { type: 'string' }, 'frame-id': { type: 'string' }, 'feedback-id': { type: 'string' },
      timeline: { type: 'string' }, before: { type: 'string' }, after: { type: 'string' },
      'preview-base': { type: 'string' }, 'include-runtime': { type: 'boolean' }, 'online-feedback': { type: 'boolean' }, 'dry-run': { type: 'boolean' },
      'initial-only': { type: 'boolean' }, site: { type: 'string' },
    } });
    const { archive, close, trial } = await readPlaytestArchive(filename, { stateOnly: true, dryRun: values['dry-run'] });
    try {
      const result = await bundlePlaytestReplay(archive, { out: values.out, timeline: values.timeline,
        initialOnly: values['initial-only'], site: values.site,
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
    if (operation === 'inspect') {
      const updatedAt = archive.updatedAt;
      result = { schemaVersion: archive.schemaVersion, revision: archive.revision, header: archive.header, paths: archive.branchState().branches, assets: archive.assetEntries(), sharedEngine: archive.sharedEngine,
        ...(updatedAt !== undefined && { updatedAt }) };
    }
    else if (operation === 'frames') result = archive.frames(timeline, Number(from), Number(to ?? from));
    else if (operation === 'observations') result = archive.observations(timeline, Number(from ?? 0));
    else result = extracted;
    console.log(JSON.stringify(withDryRun(result, trial), null, 2));
  } finally { close(); }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    const code = typeof error.code === 'string' && error.code.startsWith('ERR_PARSE_ARGS_')
      ? 'CLI_BAD_ARGS' : error.code ?? 'E_PLAYTEST';
    console.error(JSON.stringify({ ok: false, code, error: String(error),
      ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}) }));
    process.exitCode = code === 'CLI_BAD_ARGS' ? 2 : 1;
  }
}
