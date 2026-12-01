import { prepareWorkerRelease } from '@godot-js/engine/browser/release-adapter';
import { WorkerPreviewRunner } from '@godot-js/engine/browser/dedicated/worker-runner';
import type { PlaytestHeader, PlaytestSiteDocument } from '@godot-js/engine/playtest/archive';
import { compatiblePlaytestCandidate, validPlaytestContract, validPlaytestState, type PlaytestFrame } from '@godot-js/engine/playtest/game';
import { PlaytestRecording } from '@godot-js/engine/playtest/recording';
import { PlaytestCandidateComparison, PlaytestSession, type PlaytestSessionEvent } from '@godot-js/engine/playtest/session';
import { prepareArchivedPlaytest, prepareBrowserArtifact } from '@godot-js/project-tools/browser';

async function request(path: string) {
  const response = await fetch(path);
  if (!response.ok) throw Error('Playtest resource unavailable: ' + path + ' (' + response.status + ')');
  return response;
}

const bytes = async (path: string) => new Uint8Array(await (await request(path)).arrayBuffer());
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function describe(session: PlaytestSession) {
  for (let attempt = 0; attempt < 24; attempt++) {
    try {
      const status = await session.send('describe', {}, 300);
      if (status.step !== 0 || !status.controlled || !validPlaytestContract(status.contract) || !validPlaytestState(status.initial))
        throw Error('Playtest requires an untouched, controlled 60 Hz project on a matching Full/debug Direct release');
      return { contract: status.contract, initial: status.initial };
    } catch (error) {
      if (!(error instanceof Error) || !['baseline-unavailable', 'Playtest command unconfirmed'].includes(error.message)) throw error;
      await delay(50);
    }
  }
  throw Error('Project did not declare a controlled playtest baseline');
}

let runner: WorkerPreviewRunner | undefined;
let session: PlaytestSession;
let recorder: PlaytestRecording | undefined;
let declaration: Awaited<ReturnType<typeof describe>>;

const playtestCLI = {
  async open(root: string, archived: boolean) {
    const [descriptorBytes, siteManifestBytes, header] = await Promise.all([
      bytes(root + 'engine-release.json'),
      bytes(root + 'manifest.json'),
      request('/build').then(response => response.json()) as Promise<PlaytestHeader>,
    ]);
    const prepared = await prepareWorkerRelease({ descriptorBytes, siteManifestBytes, previewBaseUrl: root,
      presentationBackend: 'direct', allowedOrigins: [new URL(root).origin], cachePolicy: 'revalidate' });
    const site = JSON.parse(new TextDecoder().decode(siteManifestBytes)) as PlaytestSiteDocument;
    const { facts } = prepared;
    const releaseContext = { engineProfile: facts.engineProfile, engineReleaseId: facts.releaseId,
      descriptorHash: facts.descriptorSha256, candidateId: facts.candidateId, releaseRoot: root,
      demoDescriptorHash: site.payloads['demo-release.json'].sha256, ...(site.publicAssets === true ? { publicAssets: true } : {}) };
    const loadPack = (sha: string) => bytes('/packs/' + sha + '.pck');
    const artifact = archived
      ? await prepareArchivedPlaytest(header, prepared.facts, loadPack)
      : await prepareBrowserArtifact({
        target: prepared.facts, revision: 0, generation: crypto.randomUUID(),
        output: { variant: 'single-pack', pack: await loadPack(header.packs[0]), manifest: header.compiled },
      });
    const release = { ...prepared.release, releaseContext };
    runner = new WorkerPreviewRunner({
      container: document.querySelector<HTMLElement>('#viewport')!, previewUrl: root + 'preview.html',
      release, deadlines: { starting: 30_000 },
    });
    const recent: string[] = [];
    const unsubscribe = runner.subscribe(event => {
      if (event.type === 'log') recent.push(event.text.slice(0, 1024));
      if (event.type === 'exit') recent.push(JSON.stringify(event.report).slice(0, 2048));
      if (recent.length > 12) recent.shift();
    });
    try {
      const manifest = artifact.manifest as Record<string, unknown>;
      const run = await runner.run({ ...artifact, manifest: { ...manifest, releaseContext } });
      session = new PlaytestSession(runner, run.runId);
      declaration = await describe(session);
      const { runId, workerId, runConfigurationHash } = run;
      return { ...declaration, identity: { runId, workerId, runConfigurationHash }, target: facts, releaseContext };
    } catch (error) {
      if (!recent.length) throw error;
      throw Error(String(error) + '\n' + recent.join('\n'), { cause: error });
    } finally { unsubscribe(); }
  },

  async beginRecording() {
    const append = (globalThis as typeof globalThis & {
      commitPlaytestFrames: (frames: readonly PlaytestFrame[]) => Promise<{ through: number }>;
    }).commitPlaytestFrames;
    const capture = new PlaytestRecording({ append: (_, frames) => append(frames), finish: async () => {} }, 'original');
    recorder = capture;
    const unsubscribe = session.subscribe(event => {
      if (event.kind === 'frame' && event.frame) capture.frame(event.frame);
      if (event.kind === 'capture-ended' || event.kind === 'run-exited')
        void capture.end(event.reason ?? event.kind);
    });
    void capture.result.then(unsubscribe);
    await session.send('record');
  },

  recordingThrough() { return recorder?.receivedThrough ?? 0; },

  async endRecording() {
    const receipt = await session.send('end-recording');
    return { ...await recorder!.end(), observedThrough: receipt.step };
  },

  async replay(header: PlaytestHeader, steps: number, target: number, options: {
    timeout: number;
    single?: boolean;
    candidate?: { assertion: string; preserveThrough: number };
  }) {
    if (options.candidate && !compatiblePlaytestCandidate(header.contract, declaration.contract))
      throw Error('Candidate input or assertion contract is incompatible');
    const comparison = options.candidate &&
      new PlaytestCandidateComparison(options.candidate.assertion, options.candidate.preserveThrough);
    const operation = new AbortController();
    const signal = AbortSignal.any([operation.signal, AbortSignal.timeout(options.timeout)]);
    let dispose = () => {};
    const settled = new Promise<PlaytestSessionEvent>(resolve => {
      const unsubscribe = session.subscribe(event => {
        if (event.kind === 'frame' && event.frame) comparison?.receive(event.frame);
        if (['parked', 'replay-ended', 'run-exited'].includes(event.kind)) resolve(event);
      });
      const abort = () => resolve({ channel: 'godotai.playtest/1', kind: 'replay-ended', reason: 'timeout' });
      signal.addEventListener('abort', abort, { once: true });
      dispose = () => { unsubscribe(); signal.removeEventListener('abort', abort); };
    });
    try {
      await session.prepare(header, steps, target, async (first, last) => {
        const frames = await (await request('/frames?first=' + first + '&last=' + last)).json() as PlaytestFrame[];
        comparison?.expect(frames);
        return frames;
      }, { candidate: !!comparison, signal, single: options.single });
      const event = await settled;
      return { event, ...(comparison ? { comparison: comparison.report(target, event.kind === 'parked' ? event.step : undefined) } : {}) };
    } finally {
      dispose();
      operation.abort();
    }
  },

  async close() {
    if (recorder) await recorder.end('cancelled');
    session?.close();
    await runner?.dispose();
  },
};

Object.assign(globalThis, { godotPlaytestCLI: playtestCLI });
