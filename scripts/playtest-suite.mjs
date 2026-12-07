import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

function readSuite(value) {
  const isPath = value => typeof value === 'string' && value.length > 0;
  if (value?.version !== 1 || !isPath(value.project) || !isPath(value.input)
    || value.entry !== undefined && !isPath(value.entry)
    || !Array.isArray(value.rounds) || value.rounds.length < 1 || value.rounds.length > 32)
    throw Error('Expected a version 1 playtest suite with project, input and one or more rounds');
  const names = new Set(['baseline']);
  for (const round of value.rounds) {
    if (!round || typeof round.id !== 'string' || !/^[A-Za-z0-9_-]{1,50}$/.test(round.id) || names.has(round.id)
      || !isPath(round.candidate) || !isPath(round.assertion) || !isPath(round.feedback)
      || round.entry !== undefined && !isPath(round.entry)
      || round.mode !== undefined && !['repair', 'regression'].includes(round.mode)
      || round.preserveThrough !== undefined && (!Number.isSafeInteger(round.preserveThrough) || round.preserveThrough < 0))
      throw Error('Invalid playtest round: ' + String(round?.id));
    names.add(round.id);
  }
  return value;
}

export async function runPlaytestSuite(filename, { site, out, execute, verify, addFeedback }) {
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
  try {
    const baseline = await record('baseline', suite.project, suite.entry);
    if (!baseline.ok) throw Error('Baseline recording failed');
    const original = await execute('verify', output('baseline'), []);
    await save('baseline-verify', original);
    if (!original.ok) throw Error('Baseline replay failed');
    accepted = { id: 'baseline', archive: output('baseline'), project: project(suite.project), through: original.through,
      buildKey: original.source.buildKey, artifactId: original.source.artifactId };
    versions.push(accepted);
    for (const round of suite.rounds) {
      const entry = round.entry ?? suite.entry;
      const run = { id: round.id, from: accepted.id, feedback: round.feedback, assertion: round.assertion,
        previous: accepted.archive, candidate: project(round.candidate), report: path.join(directory, round.id + '-verify.json'), ok: false };
      rounds.push(run);
      const note = await addFeedback(accepted.archive, accepted.through, round.feedback);
      run.feedbackId = note.feedback.feedbackId;
      run.frameId = note.feedback.frameId;
      const verification = await verify(run.previous, { site, entry, candidate: run.candidate,
        assertion: round.assertion, candidateMode: round.mode ?? 'repair',
        preserveThrough: round.preserveThrough ?? 0, candidateOutput: output(round.id) });
      await save(round.id + '-verify', verification);
      if (!verification.ok) break;
      const replay = await execute('verify', output(round.id), []);
      await save(round.id + '-replay', replay);
      if (!replay.ok || replay.source.buildKey !== verification.candidate.buildKey
        || replay.source.artifactId !== verification.candidate.artifactId || replay.through !== verification.through) break;
      run.ok = true;
      accepted = { id: round.id, archive: output(round.id), project: run.candidate, through: replay.through,
        buildKey: replay.source.buildKey, artifactId: replay.source.artifactId };
      versions.push(accepted);
    }
  } catch (error) {
    failure = String(error);
  }
  const result = { schema: 'godotai.playtest.suite/1', ok: !failure && rounds.length === suite.rounds.length && rounds.every(round => round.ok),
    accepted, versions, rounds, ...(failure && { error: failure }) };
  await save('result', result);
  return result;
}
