import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const read = async file => JSON.parse(await readFile(file, 'utf8'));
const renderers = ['native','react'];

// Archive hashes prevent substitution after a run. Reopening the files also validates that
// the sealed bytes contain this candidate's runtime, frames and project.
export async function inspectStoreRecord(file, release, renderer, check) {
  const { readPlaytestArchive } = await import('../playtest-archive.mjs');
  const { archive, close } = await readPlaytestArchive(file);
  try {
    for (const key of ['candidateId','releaseId','descriptorHash'])
      assert.equal(archive.header[key], release[key], 'Wrong ' + key + ' in ' + file);
    const files = Object.keys(JSON.parse(archive.project()).files);
    assert.equal(files.some(name => name.endsWith('/src/App.tsx')), renderer === 'react', 'Wrong renderer in ' + file);
    const through = archive.paths().find(entry => entry.id === 'original')?.through;
    assert(through > 0, 'Empty recording ' + file);
    return check(archive, through);
  } finally { close(); }
}

function counter(archive, through, count) {
  const end = archive.frameTarget('original', through);
  assert.equal(archive.header.initial.store.count, 0);
  assert.equal(end.frame.store.count, count);
  assert.equal(end.frame.assertions.counted, true);
  return end.frameId;
}

export async function verifyStoreRecords(dir, result) {
  const { lane, suite, release } = result;
  if (suite === 'extended') {
    const report = await read(path.join(dir, 'archive-version/result.json'));
    const { readPlaytestArchive } = await import('../playtest-archive.mjs');
    const { archive, close } = await readPlaytestArchive(path.join(dir, 'archive-version/historical.godotrecord'));
    try {
      assert.equal(archive.header.releaseId, report.releaseId);
      assert.equal(archive.header.candidateId, report.historicalCandidateId);
      assert.equal(archive.header.clip.feedbackTarget.frameId, report.parked.frameId);
      assert.equal(archive.header.clip.feedbackTarget.step, report.parked.step);
    } finally { close(); }
    return;
  }
  if (lane === '2d' || !['release','performance'].includes(suite)) return;
  if (lane === 'packed') {
    const examples = await read(path.join(dir, 'examples/result.json'));
    for (const name of ['counter', 'jump', 'pointer']) {
      const report = examples[name];
      await inspectStoreRecord(path.join(dir, 'examples', name + '.godotrecord'), release, 'native', (archive, through) => {
        assert.equal(through, report.replay.through);
        assert.equal(archive.frameTarget('original', report.capture.committedThrough).frameId, report.capture.frameId);
        for (const query of report.queries)
          assert.deepEqual(archive.queryFrame('original', query.step, query.field, query.frameId), query);
        if (name === 'counter') {
          assert.equal(archive.frameTarget('original', 4).frameId, report.step.committedFrameId);
          assert.equal(archive.revision, report.miss.committedRevision);
        }
      });
    }
  }
  for (const name of renderers) {
    const open = (file, check) => inspectStoreRecord(path.join(dir, file), release, name, check);
    if (lane === 'packed') {
      const tests = await read(path.join(dir, 'project-tests/result.json'));
      const test = tests.tests.find(test => test.name === name);
      await open('project-tests/' + name + '.godotrecord', (archive, through) => {
        const final = counter(archive, through, 1);
        assert.equal(test.capture.committedThrough, through);
        assert.equal(test.capture.frameId, final);
        for (const check of test.checks)
          assert.equal(check.frameId, archive.frameTarget('original', check.step).frameId);
      });
      continue;
    }
    if (suite === 'release') {
      const { sample } = await read(path.join(dir, name, 'takeover.json'));
      const original = await open(name + '/' + name + '.godotrecord', (archive, through) => {
        counter(archive, through, 2);
        const target = archive.frameTarget('original', sample.cut);
        assert.equal(target.frame.store.count, 1);
        return { frameId:target.frameId, artifactId:archive.header.artifactId };
      });
      await open(name + '/' + name + '-branched.godotrecord', archive => {
        assert.equal(archive.header.artifactId, original.artifactId);
        assert.equal(archive.frameTarget('original', sample.cut).frameId, original.frameId);
        const branch = archive.paths().find(entry => entry.id === sample.branch);
        assert.equal(branch.parent, 'original');
        assert.equal(branch.cut, sample.cut);
        const first = archive.frameTarget(branch.id, sample.step);
        assert.equal(first.frame.store.count, sample.count);
        const origin = archive.observations(branch.id, 0).find(note => note.kind === 'branch-origin').data;
        assert.equal(origin.run.runId, sample.runId);
        assert.equal(origin.captureId, sample.captureId);
        assert.equal(origin.restoredFrom, sample.cut);
      });
      await open(name + '/independent.godotrecord', (archive, through) => counter(archive, through, 1));
    }
    const view = await read(path.join(dir, 'view-' + name, 'result.json'));
    assert.deepEqual(view.workerStarts, []);
    assert(view.pixels.firstImage && view.pixels.secondImage && view.pixels.firstImage !== view.pixels.secondImage);
    await open('view-' + name + '/reference.godotrecord', (archive, through) => {
      assert.equal(view.through, through);
      const ids = [];
      for (let from=0;from<=through;from+=128)
        ids.push(...archive.frameList('original',{from,limit:128}).items.map(item => item.frameId));
      assert.equal(ids.length, through + 1);
      for (const group of [view.measurement.random, ...view.measurement.drags])
        for (const sample of group.samples) assert.equal(sample.frameId, ids[sample.step], 'View receipt frame differs from archive');
    });
  }
}

export async function verifyPlayerRecords(dir, sourceDir, release) {
  for (const name of renderers) {
    const report = await read(path.join(dir, name, 'result.json'));
    const original = await inspectStoreRecord(path.join(sourceDir,name,name + '.godotrecord'), release, name,
      archive => ({ buildKey:archive.header.buildKey, artifactId:archive.header.artifactId }));
    await inspectStoreRecord(path.join(dir,name,'player-feedback.godotrecord'), release, name, (archive, through) => {
      for (const key of ['buildKey','artifactId']) {
        assert.equal(report[key], original[key]);
        assert.equal(archive.header[key], original[key]);
      }
      assert.equal(through, report.through);
      assert.deepEqual(archive.header.clip.feedbackTarget, report.feedback);
      const { step, frameId } = report.feedback;
      assert.equal(archive.frameTarget('original', step).frameId, frameId);
    });
  }
}
