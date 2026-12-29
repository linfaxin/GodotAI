import { readCandidateChecks } from './playtest-action-script.mjs';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

function readSuite(value) {
  const isPath = value => typeof value === 'string' && value.length > 0;
  if (value?.version !== 1 || !isPath(value.project) || !isPath(value.input)
    || value.entry !== undefined && !isPath(value.entry)
    || !Array.isArray(value.rounds) || value.rounds.length < 1 || value.rounds.length > 32)
    throw Error('Expected a version 1 playtest suite with project, input and one or more rounds');
  const names = new Set(['baseline']);
  for (const [index, round] of value.rounds.entries()) {
    if (!round || typeof round.id !== 'string' || !/^[A-Za-z0-9_-]{1,50}$/.test(round.id) || names.has(round.id)
      || !isPath(round.candidate) || !isPath(round.assertion) || !isPath(round.feedback)
      || round.entry !== undefined && !isPath(round.entry)
      || round.mode !== undefined && !['repair', 'regression'].includes(round.mode)
      || round.preserveThrough !== undefined && (!Number.isSafeInteger(round.preserveThrough) || round.preserveThrough < 0))
      throw Error('Invalid playtest round: ' + String(round?.id));
    round.checks = readCandidateChecks(round.mode ?? 'repair', round.checks, undefined, '/rounds/' + index);
    names.add(round.id);
  }
  return value;
}

export async function runPlaytestSuite(filename, { site, out, execute, verify, withSnapshot, addFeedback }) {
  const root = path.dirname(path.resolve(filename));
  const suite = readSuite(JSON.parse(await readFile(filename, 'utf8')));
  const directory = path.resolve(out);
  const output = id => path.join(directory, id + '.godotrecord');
  const project = name => path.resolve(root, name);
  const input = project(suite.input);
  await mkdir(directory);
  const rounds = [];
  const versions = [];
  let accepted = null;
  let failure;
  const save = (name, data) => writeFile(path.join(directory, name + '.json'), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
  async function record(id, source, entry) {
    const result = await execute('record', project(source), ['--site', site, '--input', input, '--out', output(id),
      ...(entry ? ['--entry', entry] : [])]);
    await save(id + '-record', result);
    return result;
  }
  async function verifyVersion(id, filename, project, report, capture) {
    return withSnapshot(filename, async (snapshot, archive) => {
      const replay = await execute('verify', snapshot, []);
      await save(report, replay);
      if (!replay.ok) return;
      const { timeline, through, sourceTimelineSha256 } = replay;
      const { frameId } = archive.frameTarget(timeline, through);
      if (!frameId) throw Error('Verified suite version requires a stable frame ID');
      return { id, archive: output(id), project, timeline, through, frameId, sourceTimelineSha256,
        buildKey: replay.source.buildKey, artifactId: replay.source.artifactId };
    }, { capture });
  }
  try {
    const baseline = await record('baseline', suite.project, suite.entry);
    if (!baseline.ok) throw Error('Baseline recording failed');
    accepted = await verifyVersion('baseline', output('baseline'), project(suite.project), 'baseline-verify', baseline) ?? null;
    if (!accepted) throw Error('Baseline replay failed');
    versions.push(accepted);
    for (const round of suite.rounds) {
      const entry = round.entry ?? suite.entry;
      const run = { id: round.id, from: accepted.id, feedback: round.feedback, assertion: round.assertion,
        previous: accepted.archive, candidate: project(round.candidate), report: path.join(directory, round.id + '-verify.json'), ok: false };
      rounds.push(run);
      const staging = await mkdtemp(path.join(directory, '.candidate-'));
      try {
        const candidateOutput = path.join(staging, 'candidate.godotrecord');
        const verification = await withSnapshot(accepted.archive, async (snapshot, archive) => {
          const { timeline, through: step, frameId, sourceTimelineSha256 } = accepted;
          const head = archive.paths().find(branch => branch.id === timeline);
          if (head?.through !== step || archive.frameTarget(timeline, step).frameId !== frameId
            || await archive.timelineDigest(timeline, step) !== sourceTimelineSha256)
            throw Error('Accepted suite version changed after verification');
          const checks = readCandidateChecks(round.mode ?? 'repair', round.checks, step, '/rounds/' + (rounds.length - 1));
          const { feedback } = await addFeedback(accepted.archive, { timeline, step, frameId }, round.feedback);
          run.feedbackId = feedback.feedbackId;
          run.frameId = feedback.frameId;
          // Verification reads the private snapshot made before the durable feedback write.
          archive.addFeedback(timeline, step, feedback.text, frameId, feedback.feedbackId);
          return verify(snapshot, { site, entry, timeline, step, frameId, candidate: run.candidate,
            feedbackId: feedback.feedbackId, assertion: round.assertion, checks, candidateMode: round.mode ?? 'repair',
            preserveThrough: round.preserveThrough ?? 0, candidateOutput });
        });
        await save(round.id + '-verify', verification);
        if (!verification.ok) break;
        const version = await verifyVersion(round.id, candidateOutput, run.candidate, round.id + '-replay');
        if (!version || version.buildKey !== verification.candidate.buildKey
          || version.artifactId !== verification.candidate.artifactId || version.through !== verification.through) break;
        await withSnapshot(accepted.archive, async (_filename, archive) => {
          const {timeline, through: step, frameId, sourceTimelineSha256} = accepted;
          if (archive.paths().find(branch => branch.id === timeline)?.through !== step
            || archive.feedbackById(timeline, run.feedbackId, {step, frameId}).text !== round.feedback
            || await archive.timelineDigest(timeline, step) !== sourceTimelineSha256)
            throw Error('Accepted suite version or feedback changed during verification');
        });
        await link(candidateOutput, version.archive);
        run.ok = true;
        accepted = version;
        versions.push(accepted);
      } finally { await rm(staging, { recursive: true, force: true }); }
    }
  } catch (error) {
    failure = String(error);
  }
  const result = { schema: 'godotai.playtest.suite/1', ok: !failure && rounds.length === suite.rounds.length && rounds.every(round => round.ok),
    accepted, versions, rounds, ...(failure && { error: failure }) };
  await save('result', result);
  return result;
}
