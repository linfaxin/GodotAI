import { PlaytestArchive } from '../../dist/playtest/archive.js';

const hash = '1'.repeat(64);
const state = count => ({ store: { count }, native: {}, assertions: { ok: true } });
const frames = (first, last, base) => Array.from({ length: last - first + 1 }, (_, index) => {
  const step = first + index;
  return { ...state(step + base), step, input: [], held: [], effects: [], storeCommits: [{ reason: 'advance', timestamp: step }],
    clock: { physicsFrame: step, iteration: step, rendersBeforeStep: 0 },
    checkpoint: { timers: [], pending: [], heldOrder: [] } };
});

export function createDeletionFixture(db, version, cut, overlay) {
  const archive = PlaytestArchive.create(db, {
    buildKey: hash, artifactId: hash, releaseId: hash, descriptorHash: hash, candidateId: hash,
    recordingRun: { runId: 'deletion', workerId: 'worker', runConfigurationHash: hash },
    sourceRevision: 0, compiled: {}, packs: [hash], initial: state(0),
    contract: { version: 1, stateVersion: 'counter-v1', tickRate: 60, actions: ['advance'],
      assertions: { ok: 'invariant' }, checkpointVersion: 1, checkpointTakeover: true, checkpointRetention: true,
      ...(version === 8 && { storeHistoryMode: 'detailed' }) },
  }, version);
  archive.append('original', frames(1, 64, 0));
  archive.finish('original', 'complete');
  const fork = (path, parent, at, end, base) => {
    archive.forkAndAppendFirst(path, parent, at, frames(at + 1, at + 1, base)[0]);
    archive.append(path, frames(at + 2, end, base), 64);
    archive.finish(path, 'complete');
  };
  fork('middle', 'original', 14, 68, 100);
  fork('long', 'middle', cut, 70, 200);
  fork('short', 'middle', cut - 1, 69, 300);
  fork('grand', 'short', cut - 1, 71, 400);
  archive.checkoutBranch('short');
  archive.addFeedback('middle', 8, 'shared');
  if (overlay === 'feedback') archive.addFeedback('long', 8, 'long only');
  if (overlay === 'diagnostic') archive.addObservation('long', 8, 'diagnostic', { warning: 'long only' });
  for (let i = 0; i < 65; i++) archive.addFeedback('short', 8, 'comment ' + i);
  return archive;
}
