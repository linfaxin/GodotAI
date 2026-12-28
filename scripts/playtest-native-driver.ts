import { createRuntimeBinding, type ProjectData } from '../packages/engine/src/runtime-host.js';
import { MAX_PLAYTEST_STEPS, PLAYTEST_GROUP, playtestCondition, playtestDifferences, playtestJSON, playtestStepHasAction,
  validPlaytestState, type PlaytestFrame, type PlaytestStepRequest } from '../packages/engine/src/playtest/game.js';
import { CaptureEventReceiver } from '../packages/engine/src/playtest/capture-frame-parts.js';
import { readPlaytestFrameHit } from '../packages/engine/src/playtest/frame-hit.js';
import { checkPlaytestAdvances, checkPlaytestWrite, playtestMissingField, playtestStepOutcome, precheckPlaytestSteps,
  PlaytestCommandRejected, PlaytestSession, type PlaytestSessionEvent, type PlaytestTransport } from '../packages/engine/src/playtest/session.js';

const G = require('godot');
const native = require('godot-jsb').internal.native_runtime;
const config = JSON.parse(G.FileAccess.get_file_as_string(G.OS.get_environment('GODOTAI_NATIVE_PLAYTEST_CONFIG')));

async function readFrames(first: number, last: number): Promise<PlaytestFrame[]> {
  const firstPage = Math.floor((first - config.first) / 32);
  const lastPage = Math.floor((last - config.first) / 32);
  const frames: PlaytestFrame[] = [];
  for (let page = firstPage; page <= lastPage; page++) {
    const file = config.framesDirectory + '/' + page + '.json';
    frames.push(...JSON.parse(G.FileAccess.get_file_as_string(file))
      .filter((frame: PlaytestFrame) => frame.step >= first && frame.step <= last));
  }
  return frames;
}

export default class NativePlaytestDriver extends G.Node {
  private started = false;
  private finished = false;
  private priorPhysicsFrame?: number;
  private runId = 'native-playtest';
  private session?: PlaytestSession;
  private binding?: ReturnType<typeof createRuntimeBinding>;
  private deliver?: (value: ProjectData) => void;

  _ready() {
    try {
      const tree = this.get_tree();
      tree.paused = true;
      // Headless defaults to 64×64. Recording, replay and hit tests must load
      // the scene at the same project window size as a graphical capture.
      if (G.DisplayServer.get_name() === 'headless') {
        const size = (axis: string) => {
          const override = G.ProjectSettings.get_setting_with_override('display/window/size/window_' + axis + '_override');
          return override > 0 ? override : G.ProjectSettings.get_setting_with_override('display/window/size/viewport_' + axis);
        };
        tree.root.size = new G.Vector2i(size('width'), size('height'));
      }
      const epoch = 'native:' + native.environmentId;
      const fragments = new CaptureEventReceiver();
      const binding = createRuntimeBinding({
        sessionId: this.runId, role: 'engine',
        onDiagnostic: diagnostic => { this.finish({ ok: false, reason: diagnostic.message }); },
        onPlaytest: (value, _serialized, owner) => fragments.deliver(owner, value, event => this.deliver?.(event as ProjectData)),
        onPlaytestClosed: owner => fragments.withdraw(owner),
      });
      if (typeof native.setCleanupHandlers !== 'function' || !native.environmentId || !native.worldId
        || (globalThis as any).__godotjsRuntimeHost) throw Error('A compatible isolated GodotJS native runtime is required');
      binding.beginNativeEpoch(epoch);
      (globalThis as any).__godotjsRuntimeHost = this.binding = binding;
      native.setCleanupHandlers(() => binding.beginClose('native-quit'), () => {
        void binding.drainClose();
        const progress = binding.closeProgress();
        return binding.failure ? { ...progress, status: 'failed' } : progress;
      }, () => binding.endNativeEpoch(epoch));
      tree.process_frame.connect(G.Callable.create(() => this.settle()));
      if (tree.change_scene_to_file(G.ProjectSettings.get_setting('application/run/main_scene')) !== 0)
        throw Error('Cannot load the archived main scene');
    } catch (error) { this.finish({ ok: false, reason: String(error) }); }
  }

  private settle() {
    if (this.finished) return;
    try {
      const tree = this.get_tree();
      const owner = this.binding?.playtestStatus();
      if (!owner?.ready) {
        if (this.started) throw Error('The native playtest entry closed before verification');
        return;
      }
      const driver = tree.get_first_node_in_group(PLAYTEST_GROUP);
      if (!driver?.has_method('_godotai_playtest_settled') || tree.get_node_count_in_group(PLAYTEST_GROUP) !== 1)
        throw Error('The project needs one native playtest driver');
      const physicsFrame = Number(G.Engine.get_physics_frames());
      if (this.priorPhysicsFrame !== undefined && physicsFrame !== this.priorPhysicsFrame + 1)
        throw Error('The native process did not settle exactly one physics frame');
      this.priorPhysicsFrame = physicsFrame;
      // Levels that need floor contact run only their warmup before step zero.
      if (driver.call('_godotai_playtest_settled') === false && !this.started) {
        tree.paused = false;
        return;
      }
      if (!this.started) {
        this.started = true;
        void this.verify(owner.identity).catch(error => this.finish({ ok: false, reason: String(error) }));
      }
    } catch (error) { this.finish({ ok: false, reason: String(error) }); }
  }

  private async verify(owner: object) {
    const transport: PlaytestTransport = {
      command: value => this.binding!.receivePlaytestCommand(value, owner),
      subscribe: listener => {
        this.deliver = value => listener({ type: 'project', runId: this.runId, data: value });
        return () => { this.deliver = undefined; };
      },
    };
    const session = this.session = new PlaytestSession(transport, this.runId);
    const driver = await session.send('describe');
    if (!driver.controlled || !driver.contract || !driver.initial || driver.step !== 0
      || config.initial && playtestJSON(driver.contract) !== playtestJSON(config.contract))
      throw Error('Archive contract differs on the native runtime');
    const checkContract = !!config.advances || driver.contract.version === 2;
    const compareCommits = checkContract && checkPlaytestWrite(driver, config.initial ? config : undefined, config.inputHandoff);
    const storage = config.initial?.storage ?? config.initialStorage;
    let declaration = driver;
    if (storage !== undefined) {
      await session.send('seed-storage', { storage });
      declaration = await session.send('describe');
      if (checkContract) checkPlaytestWrite(declaration,
        { contract: driver.contract, storeHistoryDurationMs: driver.storeHistoryDurationMs }, config.inputHandoff);
      if (playtestJSON(declaration.initial?.storage ?? null) !== playtestJSON(storage))
        throw Error('Native initial storage differs after seeding');
    }
    if (!declaration.controlled || declaration.step !== 0 || !declaration.contract || !validPlaytestState(declaration.initial, declaration.contract) || config.initial
      && (playtestJSON(declaration.initial) !== playtestJSON(config.initial) || playtestJSON(declaration.contract) !== playtestJSON(config.contract)))
      throw Error('Archive baseline or contract differs on the native runtime');

    const advances: PlaytestStepRequest[] | undefined = config.advances;
    if (advances) {
      checkPlaytestAdvances(advances, declaration.contract);
      if (!advances.length || advances.some(step => 'click' in step)) throw Error('Native recording requires a controlled steps script');
      if (config.inputHandoff && !config.target) throw Error('Native input handoff requires a nonzero frame');
      if (config.rolling && !declaration.rollingCapture) throw Error('rolling-capture-unavailable');
      const limit = config.rolling ? Number.MAX_SAFE_INTEGER : MAX_PLAYTEST_STEPS;
      if (advances.reduce((total, advance) => total + advance.steps, 0) > limit - config.target)
        throw Error('Script exceeds the remaining playtest step budget');
    }

    const terminal = new Promise<PlaytestSessionEvent>(resolve => {
      session.subscribe(event => {
        if (event.kind === 'parked' || event.kind === 'replay-ended' || event.kind === 'run-exited') resolve(event);
      });
    });
    const checkpoint = config.checkpoint as PlaytestFrame | undefined;
    let event: PlaytestSessionEvent | undefined;
    let checkpointReadback: number | undefined;
    if (config.target === 0) {
      if (!advances) {
        if (!config.hit && !config.screenshot) throw Error('Native verification needs a recorded frame');
        if (declaration.mode !== 'idle') throw Error('Native initial state is not idle');
        const { store, native } = declaration.initial;
        event = await session.send('view-frame', { step: 0, store, ...(native !== undefined && { native }) });
        if (event.command !== 'view-frame' || event.step !== 0 || !event.afterDraw || event.reason !== undefined)
          throw Error('Native initial presentation was not confirmed');
        const state = await session.send('describe');
        if (state.mode !== 'viewing' || state.step !== 0) throw Error('Native initial observation position changed');
      }
    } else if (checkpoint) {
      try {
        event = await session.restoreState(checkpoint, config.target, readFrames, { history: config.history, expectedFrameId: config.expectedFrameId, compareCommits });
        if (event.command !== 'restore-checkpoint' || event.reason !== undefined) throw Error('Native checkpoint receipt is missing');
        checkpointReadback = event.step;
      } catch (error) {
        // Only an explicit refusal before installation permits another replay origin.
        const checkpointFailed = error instanceof PlaytestCommandRejected &&
          ['checkpoint-history-insufficient', 'checkpoint-unavailable'].includes(error.message);
        this.finish({ ok: false, checkpointFailed, reason: String(error) });
        return;
      }
      if (checkpoint.step < config.target) { await session.send('resume'); event = await terminal; }
    } else {
      await session.prepare(config, config.target, config.target, readFrames, { single: true, compareCommits });
      event = await terminal;
    }
    if (config.target !== 0 && checkpoint?.step !== config.target) {
      if (event?.kind !== 'parked' || event.step !== config.target || !event.frame || event.frame.step !== config.target) {
        this.finish({ ok: false, event, checkpointReadback,
          reason: event?.reason ?? 'Native replay did not reach the requested frame' });
        return;
      }
      const differences = playtestDifferences(config.expected, event.frame);
      if (differences.length) { this.finish({ ok: false, event, checkpointReadback, differences, reason: 'Native replay differs' }); return; }
    }
    if (advances) {
      // A direct restore acknowledges the checkpoint readback without echoing the frame.
      const start = config.target === 0 ? declaration.initial : checkpoint && checkpoint.step === config.target ? checkpoint : event!.frame!;
      const { index, missing } = precheckPlaytestSteps(advances, start.store);
      const capture = missing || index === advances.length
        ? { empty: true, captureReason: missing ? 'state-condition-not-met' : 'complete',
          ...(missing && { diagnostics: playtestMissingField(index, advances[index].until!.path) }) }
        : await this.capture(session, advances, index, compareCommits);
      this.finish({ ok: true, event, restoredFrom: checkpoint?.step, checkpointReadback, ...capture,
        contract: declaration.contract, initial: declaration.initial, storeHistoryDurationMs: declaration.storeHistoryDurationMs,
        displayDriver: G.DisplayServer.get_name() });
      return;
    }
    if (config.screenshot) {
      if (G.DisplayServer.get_name() === 'headless') throw Error('Native screenshot requires a graphical Godot display driver');
      if (config.target > 0) await session.send('present-parked', { step: config.target });
      await new Promise<void>((resolve, reject) => {
        const drawn = () => {
          try {
            const image = this.get_tree().root.get_texture().get_image();
            if (!image || image.is_empty() || image.save_png(config.screenshot) !== 0)
              throw Error('Could not save the verified native viewport');
            resolve();
          } catch (error) { reject(error); }
        };
        G.RenderingServer.frame_post_draw.connect(G.Callable.create(drawn), G.Object.ConnectFlags.CONNECT_ONE_SHOT);
        G.RenderingServer.force_draw(false);
      });
    }
    let hit;
    if (config.hit) {
      if (typeof native.playtestHit !== 'function') throw Error('This GodotJS build does not support viewport hit queries');
      if (config.target > 0) await session.send('present-parked', { step: config.target });
      hit = readPlaytestFrameHit(JSON.parse(native.playtestHit(config.hit.x, config.hit.y)));
      if (!hit) throw Error('Native viewport hit query returned an invalid viewport or target');
    }
    const { storeHistoryLength, mode, step } = await session.send('describe');
    if (config.target === 0 && (mode !== 'viewing' || step !== 0)) throw Error('Native initial observation position changed');
    this.finish({ ok: true, event, restoredFrom: checkpoint?.step, checkpointReadback, storeHistoryLength, hit,
      displayDriver: G.DisplayServer.get_name() });
  }

  private async capture(session: PlaytestSession, advances: PlaytestStepRequest[], first: number, compareCommits: boolean) {
    const output = G.FileAccess.open(config.capturedFrames, G.FileAccess.ModeFlags.WRITE);
    if (!output) throw Error('Could not create the native capture transcript');
    let through = config.target;
    let last: PlaytestFrame | undefined;
    let diagnostics: ReturnType<typeof playtestMissingField> | undefined;
    let captureReason: 'complete' | 'state-condition-not-met' = 'complete';
    let failure: string | undefined;
    let ended: PlaytestSessionEvent | undefined;
    const checkCapture = () => {
      if (failure || ended) throw Error(failure ?? ended?.reason ?? 'Native capture ended unexpectedly');
    };
    const unsubscribe = session.subscribe(event => {
      if (event.kind === 'capture-ended') ended = event;
      if (event.kind !== 'frame' || !event.frame) return;
      if (event.frame.step !== through + 1) { failure = 'Native capture skipped a frame'; return; }
      try {
        output.store_line(JSON.stringify(event.frame));
        if (output.get_error() !== 0) throw Error('Native capture write failed');
        through = event.frame.step;
        last = event.frame;
      } catch (error) { failure = String(error); }
    });
    try {
      const command = config.target ? 'takeover' : 'record';
      const capture = await session.send(command, { manual: true, rolling: config.rolling === true,
        ...(compareCommits && { compareCommits }), ...(config.target && { step: config.target, positionId: 0 }),
        ...(config.inputHandoff && { inputHandoff: config.inputHandoff }) });
      checkCapture();
      if (through !== config.target || capture.reason !== undefined
        || capture.command !== command || capture.manual !== true || config.target && (capture.step !== config.target
        || (compareCommits || config.inputHandoff) && capture.positionId !== 0)
        || config.inputHandoff && (!Number.isSafeInteger(capture.request) || capture.request! < 1))
        throw Error('Native runtime did not confirm the recording boundary');
      const takeoverRequest = config.inputHandoff ? capture.request : undefined;
      let fromStep = config.target;
      for (let index = first; index < advances.length; index++) {
        const advance = advances[index];
        if (last && advance.until && !playtestStepHasAction(advance)) {
          const state = playtestCondition(last.store, advance.until);
          if (state === 'matched') continue;
          if (state === 'missing') {
            diagnostics = playtestMissingField(index, advance.until.path);
            captureReason = 'state-condition-not-met';
            break;
          }
        }
        const receipt = await session.captureStep(advance, takeoverRequest === undefined ? undefined : { takeoverRequest, fromStep });
        checkCapture();
        const outcome = playtestStepOutcome(advance, fromStep, receipt.step, last);
        fromStep = receipt.step;
        if (outcome !== 'complete') {
          if (outcome === 'missing') diagnostics = playtestMissingField(index, advance.until!.path);
          captureReason = 'state-condition-not-met';
          break;
        }
      }
      const stop = await session.send('end-recording', takeoverRequest === undefined ? {} : { takeoverRequest });
      checkCapture();
      if (stop.command !== 'end-recording' || stop.reason !== undefined || stop.step !== through
        || through !== fromStep || through === config.target) throw Error('Native capture did not record a complete suffix');
      return { capturedThrough: through, captureReason, ...(diagnostics && { diagnostics }) };
    } catch (error) {
      // Only a fresh recording can publish a partial transcript. Failed continuations keep their old tail.
      if (!config.initial && !failure && through > 0 && ended?.reason === 'frame-capacity' && ended.through === through
        && error instanceof PlaytestCommandRejected && error.message === ended.reason)
        return { capturedThrough: through, captureReason: ended.reason };
      throw error;
    } finally { unsubscribe(); output.close(); }
  }

  private finish(result: object) {
    if (this.finished) return;
    this.finished = true;
    this.session?.close();
    const output = G.FileAccess.open(config.result, G.FileAccess.ModeFlags.WRITE);
    if (!output) { this.get_tree().quit(1); return; }
    output.store_string(JSON.stringify(result));
    output.close();
    this.get_tree().quit('ok' in result && result.ok ? 0 : 1);
  }
}
