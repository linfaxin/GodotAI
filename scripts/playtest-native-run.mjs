import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { MAX_PLAYTEST_FILE_BYTES } from '../packages/engine/dist/playtest/archive.js';
import { PLAYTEST_TICK_RATE, playtestDifferences, playtestJSON, validPlaytestContract, validPlaytestState } from '../packages/engine/dist/playtest/game.js';
import { createPlaytestRecoveryEvidence, playtestParkedFrame, retainedPlaytestSource } from '../packages/engine/dist/playtest/recovery.js';
import { checkPlaytestAdvances, playtestMissingField, precheckPlaytestSteps, requiresCommitComparison } from '../packages/engine/dist/playtest/session.js';
import { packProject, readPckIndex } from '../packages/project-tools/dist/pck.js';
import { godotRelease } from './release/godot-version.mjs';
import { buildPlaytestNativeDriver } from './playtest-browser-build.mjs';

const exec = promisify(execFile);
const driverRoot = '.godotai-native-playtest';
const startup = `extends SceneTree
func _initialize():
    call_deferred("start_playtest")
func start_playtest():
    if not ProjectSettings.load_resource_pack(OS.get_environment("GODOTAI_NATIVE_PLAYTEST_DRIVER"), false):
        push_error("Cannot mount the native playtest driver")
        quit(1)
        return
    var driver = load("res://${driverRoot}/Driver.ts")
    if driver == null or not driver.can_instantiate():
        push_error("Cannot load the native GodotJS playtest driver")
        quit(1)
        return
    root.add_child(driver.new())
`;

export async function nativePlaytestBinaryDigest(binary) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  return hash.digest('hex');
}

async function nativeDriver({ godot, pack, resources = [], loadResource, through, checkpoint, history, contract, initial, initialStorage,
  expected, readFrames, screenshot, hit, advances, rolling, expectedFrameId, storeHistoryDurationMs, inputHandoff, signal, timeout = 90_000 }, use) {
  const first = checkpoint ? checkpoint.step + 1 : 1;
  const check = () => signal?.throwIfAborted();
  const binary = path.resolve(godot);
  const binarySha256 = await nativePlaytestBinaryDigest(binary);
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'godotai-native-playtest-'));
  try {
    const boot = path.join(scratch, 'application.pck');
    const index = readPckIndex(pack);
    if (index.entries.some(entry => entry.path.startsWith('res://' + driverRoot + '/')
      || entry.path.startsWith('res://.godot/GodotJS/' + driverRoot + '/'))) throw Error('Archive collides with the native playtest driver');
    await writeFile(boot, pack);
    for (const item of resources) {
      const resource = await loadResource(item.sha256);
      const target = path.join(scratch, 'packs', item.sha256 + '.pck');
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, resource);
    }
    const env = { ...process.env, XDG_DATA_HOME: path.join(scratch, 'data'), XDG_CONFIG_HOME: path.join(scratch, 'config'),
      XDG_CACHE_HOME: path.join(scratch, 'cache') };
    const { stdout: versionText } = await exec(binary, ['--version'], { cwd: scratch, env, timeout: 10_000, maxBuffer: 64 * 1024 });
    const version = versionText.trim();
    // Godot omits a zero patch in --version, while a PCK always stores all three numbers.
    const release = godotRelease(version);
    const packVersion = index.engineVersion.join('.');
    if (release === version || (release !== packVersion && release + '.0' !== packVersion))
      throw Error('Native Godot does not match the pack version ' + packVersion);

    const framesDirectory = path.join(scratch, 'frames');
    await mkdir(framesDirectory);
    for (let start = first, page = 0; start <= through; start += 32, page++)
      await writeFile(path.join(framesDirectory, page + '.json'), JSON.stringify(readFrames(start, Math.min(through, start + 31))), { signal });
    const driverPack = path.join(scratch, 'driver.pck');
    const driver = await buildPlaytestNativeDriver();
    const script = path.join(scratch, 'playtest.gd');
    const result = path.join(scratch, 'result.json');
    const capturedFrames = path.join(scratch, 'captured.jsonl');
    const imageFile = screenshot ? path.join(scratch, 'frame.png') : undefined;
    await writeFile(driverPack, packProject(new Map([
      [driverRoot + '/Driver.ts', Buffer.from('')],
      ['.godot/GodotJS/' + driverRoot + '/Driver.js', driver],
    ]), { engineVersion: index.engineVersion }).pack);
    await writeFile(script, startup);
    const config = path.join(scratch, 'playtest.json');
    await writeFile(config, JSON.stringify({
      contract, initial, initialStorage, framesDirectory, result, first, target: through, expected, checkpoint,
      history, expectedFrameId, storeHistoryDurationMs, screenshot: imageFile, hit, advances, capturedFrames, rolling, inputHandoff,
    }));
    const child = spawn(binary, [...(screenshot ? [] : ['--headless']), '--audio-driver', 'Dummy', '--main-pack', boot, '--script', script,
      '--fixed-fps', String(contract?.tickRate ?? PLAYTEST_TICK_RATE)], {
      cwd: scratch, env: { ...env, GODOTAI_NATIVE_PLAYTEST_CONFIG: config, GODOTAI_NATIVE_PLAYTEST_DRIVER: driverPack },
      timeout, signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', chunk => { log = (log + chunk).slice(-4000); });
    }
    let processError;
    const exitCode = await new Promise(resolve => {
      child.once('error', error => { processError = error; });
      child.once('close', resolve);
    });
    check();
    const native = await readFile(result, 'utf8').then(JSON.parse, error => {
      if (error.code !== 'ENOENT') throw error;
      const details = [processError?.message ?? child.signalCode, log.trim()].filter(Boolean).join('\n');
      throw Error('Native playtest ended without a receipt' + (details ? '\n' + details : ''));
    });
    if (typeof native.ok !== 'boolean' || native.ok && native.reason !== undefined) throw Error('Invalid native playtest receipt');
    if (native.ok && (exitCode !== 0 || processError)) throw Error('Native Godot did not close cleanly after verification');
    if (native.ok && native.empty === true) {
      await verifyEmptyCapture(native, { advances, through, contract, initial, initialStorage, checkpoint, expected, capturedFrames });
      check();
    }
    const execution = { backend: 'native', version, binarySha256, displayDriver: native.displayDriver };
    const image = imageFile && native.ok ? { png: (await readFile(imageFile)).toString('base64') } : undefined;
    return await use(native, execution, image, capturedFrames);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

// An empty script result is a verified readback before capture, never an empty recording.
async function verifyEmptyCapture(native, { advances, through, contract, initial, initialStorage, checkpoint, expected, capturedFrames }) {
  if (!advances?.length || 'capturedThrough' in native || !validPlaytestContract(native.contract)
    || !validPlaytestState(native.initial, native.contract)
    || initial && (playtestJSON(native.contract) !== playtestJSON(contract) || playtestJSON(native.initial) !== playtestJSON(initial))
    || initialStorage !== undefined && playtestJSON(native.initial.storage ?? null) !== playtestJSON(initialStorage))
    throw Error('Unconfirmed native zero-step baseline');
  checkPlaytestAdvances(advances, native.contract);
  const { event, restoredFrom, checkpointReadback } = native;
  if (restoredFrom !== checkpoint?.step || checkpointReadback !== checkpoint?.step || !through && event !== undefined)
    throw Error('Unconfirmed native zero-step restore');
  let start = native.initial;
  if (through > 0) {
    if (checkpoint?.step === through) {
      if (event?.kind !== 'ack' || event.command !== 'restore-checkpoint' || event.step !== through
        || event.afterDraw !== true || event.reason !== undefined)
        throw Error('Unconfirmed native zero-step checkpoint');
      start = checkpoint;
    } else {
      start = playtestParkedFrame(event, through);
      if (!start || playtestDifferences(expected, start).length) throw Error('Unconfirmed native zero-step replay');
    }
  }
  const { index, missing } = precheckPlaytestSteps(advances, start.store);
  const diagnostics = missing ? playtestMissingField(index, advances[index].until.path) : undefined;
  if (!missing && index !== advances.length || native.captureReason !== (missing ? 'state-condition-not-met' : 'complete')
    || playtestJSON(native.diagnostics ?? null) !== playtestJSON(diagnostics ?? null))
    throw Error('Native zero-step result differs from the verified state');
  try { await lstat(capturedFrames); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw Error('Unexpected native capture transcript for a zero-step result');
}

async function consumeCapture(file, through, end, signal, acceptFrames) {
  if (!Number.isSafeInteger(end) || end <= through || (await stat(file)).size > MAX_PLAYTEST_FILE_BYTES)
    throw Error('Invalid native capture transcript');
  const stream = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  let batch = [];
  for await (const line of stream) {
    signal?.throwIfAborted();
    const frame = JSON.parse(line);
    if (frame.step !== ++through || through > end) throw Error('Native capture transcript has a frame gap');
    batch.push(frame);
    if (batch.length === 32) { acceptFrames(batch); batch = []; }
  }
  if (through !== end) throw Error('Native capture transcript is incomplete');
  if (batch.length) acceptFrames(batch);
  return through;
}

function captureReason(native) {
  if (!['complete', 'state-condition-not-met', 'frame-capacity'].includes(native.captureReason))
    throw Error('Invalid native recording completion');
  return native.captureReason;
}

export async function recordNativePlaytest(pack, { godot, initialStorage, advances, signal }, publish) {
  return nativeDriver({ godot, pack, through: 0, initialStorage, advances, signal }, async (native, execution, _image, capturedFrames) => {
    if (!native.ok) throw Error(native.reason ?? 'Native recording failed');
    const diagnostics = native.diagnostics && { diagnostics: native.diagnostics };
    if (native.empty === true) return { ok: false, empty: true, execution,
      reason: native.captureReason === 'complete' ? 'no-new-frames' : native.captureReason, ...diagnostics };
    return publish({ contract: native.contract, initial: native.initial, storeHistoryDurationMs: native.storeHistoryDurationMs,
      execution, reason: captureReason(native), ...diagnostics }, acceptFrames =>
      consumeCapture(capturedFrames, 0, native.capturedThrough, signal, acceptFrames));
  });
}

// The caller holds one read snapshot or an isolated capture copy. A retry is
// possible only before accepting any captured frames into that copy.
export async function verifyNativePlaytest(archive, options = {}) {
  const check = () => options.signal?.throwIfAborted();
  if (archive.header.contract.version === 2) await archive.validateRecording({ check });
  await archive.validateExecution({ check });
  const report = await replayNativePlaytest(archive, options, check);
  if (!report.ok && options.allowCheckpointFallback && report.original.checkpointFailed)
    return replayNativePlaytest(archive, { ...options, takeoverCheckpoint: false }, check);
  const from = options.restoreFrom;
  if (!report.ok || options.advances || from === undefined) return report;
  try {
    const { recoveryEvidence, ...replay } = await replayNativePlaytest(archive, { ...options, checkpointStep: from }, check);
    return { ...report, ok: replay.ok, checkpoint: { from, matched: replay.ok, replay, recoveryEvidence } };
  } catch (error) {
    return { ...report, ok: false, checkpoint: { from, matched: false, reason: String(error) } };
  }
}

async function replayNativePlaytest(archive, { godot, timeline: requestedTimeline, step, frameId, timeout = 90_000,
  screenshot = false, hit, expectedFrame, checkpointStep, takeoverCheckpoint = false, advances, inputHandoff, rolling = false, signal, acceptFrames }, check) {
  const timeline = archive.resolveTimeline(requestedTimeline);
  const track = archive.paths().find(item => item.id === timeline);
  if (!track) throw Error('Choose an available playtest branch');
  const { step: through, frame: expected, frameId: resolvedId } = archive.frameTarget(timeline, step ?? (frameId ? undefined : track.through), frameId);
  const observeInitial = through === 0 && !advances && (hit || screenshot);
  if (through < 1 && !advances && !observeInitial) throw Error('Native verification requires a recorded frame');
  if (inputHandoff !== undefined && (inputHandoff !== 'script' || !advances || through < 1))
    throw Error('--input-handoff script requires manual steps from a nonzero frame');
  if (expectedFrame !== undefined && expectedFrame !== playtestJSON(expected)) throw Error('Frame changed before native replay');
  const header = archive.header;
  const compareCommits = (!!advances || header.contract.version === 2) && requiresCommitComparison(header.contract);
  const replayStart = archive.replayStartFor(timeline);
  const retained = takeoverCheckpoint ? undefined : retainedPlaytestSource(archive, timeline, through, !advances);
  if (checkpointStep !== undefined && (replayStart || header.clip || header.contract.checkpointVersion !== 1
    || !Number.isSafeInteger(checkpointStep) || checkpointStep < 1 || checkpointStep >= through))
    throw Error('Native checkpoint qualification requires a full archive and a preceding frame');
  const selected = takeoverCheckpoint ? { frame: expected, frameId: resolvedId }
    : checkpointStep === undefined ? retained : archive.frameTarget(timeline, checkpointStep);
  const checkpoint = selected?.frame;
  if (checkpoint && header.contract.version === 2 && !header.contract.checkpointTakeover)
    throw Error('This project requires replay from its initial state');
  const loadResource = async sha => (await archive.asset('packs/' + sha + '.pck')).bytes;
  const pack = await loadResource(header.artifactSet?.bootstrap.sha256 ?? header.packs[0]);
  return nativeDriver({ godot, pack, resources: header.artifactSet?.resources, loadResource, through, checkpoint,
    expectedFrameId: selected?.frameId,
    history: retained ? retained.history : checkpoint && archive.checkpointStoreHistory(timeline, checkpoint.step, selected.frameId),
    contract: header.contract, initial: header.initial, storeHistoryDurationMs: header.storeHistoryDurationMs,
    expected, screenshot, hit, advances, inputHandoff, rolling, signal, timeout,
    readFrames: (first, last) => compareCommits ? archive.checkedReplayFrames(timeline, first, last) : archive.replayFrames(timeline, first, last),
  }, async (native, execution, image, capturedFrames) => {
    if (observeInitial && native.ok && (native.event?.kind !== 'ack' || native.event.command !== 'view-frame'
      || native.event.step !== 0 || native.event.afterDraw !== true || native.event.reason !== undefined))
      throw Error('Unconfirmed native initial observation');
    const reason = native.ok && advances ? captureReason(native) : undefined;
    const digestThrough = native.ok ? through : Math.max(checkpoint?.step ?? 0, native.event?.verifiedThrough ?? 0);
    const sourceTimelineSha256 = await archive.timelineDigest(timeline, digestThrough, check);
    const committedThrough = native.ok && advances && native.empty !== true
      ? await consumeCapture(capturedFrames, through, native.capturedThrough, signal, frames => acceptFrames(frames, execution, checkpoint?.step)) : undefined;
    const terminal = native.differences
      ? { kind: 'replay-ended', reason: 'diverged', step: native.event?.step, differences: native.differences } : native.event;
    const recoveryEvidence = createPlaytestRecoveryEvidence({ host: 'native', checkpoint: checkpoint?.step, target: through, terminal,
      targetFrame: native.ok ? playtestParkedFrame(native.event, through) : undefined,
      checkpointReadback: native.checkpointReadback, baselineReadback: native.ok && through === 0,
      visual: image ? { kind: 'native-image' } : undefined,
      takeover: committedThrough !== undefined ? 'eligible' : header.clip ? 'ineligible' : 'unconfirmed' });
    return {
      ok: native.ok === true, timeline, through, frameId: resolvedId, sourceTimelineSha256, execution, recoveryEvidence,
      original: { event: native.event, ...(native.reason && { reason: native.reason }), ...(image && { image }), ...(native.hit && { hit: native.hit }),
        ...(native.differences && { differences: native.differences }),
        ...(native.checkpointFailed && { checkpointFailed: true }),
        ...(native.restoredFrom && { restoredFrom: native.restoredFrom }),
        ...(native.storeHistoryLength !== undefined && { storeHistoryLength: native.storeHistoryLength }) },
      source: { buildKey: header.buildKey, artifactId: header.artifactId, releaseId: header.releaseId, path: timeline,
        schemaVersion: archive.schemaVersion, recordingRun: header.recordingRun, sha256: sourceTimelineSha256, digestThrough,
        ...((header.clip || replayStart) && { digestFrom: replayStart }), ...(header.clip && { clip: header.clip }) },
      ...(native.ok && advances && { captureReason: reason, ...(native.diagnostics && { diagnostics: native.diagnostics }),
        ...(native.empty === true ? { empty: true } : { committedThrough }) }),
    };
  });
}
