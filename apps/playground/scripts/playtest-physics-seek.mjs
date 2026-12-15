import assert from 'node:assert/strict';

// Use the panel's own publication. A host seek here would replace the run being tested.
async function parkedFrame(page, step) {
  await page.waitForFunction(step => !document.querySelector('#playtest-takeover').disabled
    && document.querySelector('#playtest-step').valueAsNumber === step
    && JSON.parse(document.querySelector('#playtest-evidence').textContent || '{}').step === step,
  step, { timeout: 120_000 }).catch(async cause => {
    throw Error('Expected a parked frame at ' + step + ', got ' + await page.locator('#playtest-status').textContent(), { cause });
  });
  const reply = await page.evaluate(step => {
    const api = globalThis.godotPlayground;
    const { archiveId } = api.get_playtest_archive().result;
    return api.read_playtest_store_plan({ archiveId, tasks: [{ op: 'evidence', at: { timeline: 'original', step } }] });
  }, step);
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const [target] = reply.result.results;
  assert(target.ok && target.frameId, JSON.stringify(target));
  const shown = JSON.parse(await page.locator('#playtest-evidence').textContent());
  assert.equal(shown.frameId, target.frameId);
  for (const key of ['store', 'native', 'input', 'held']) assert.deepEqual(shown[key], target.frame[key], key + ' at ' + step);
  const reports = target.observations.filter(note => note.kind === 'replay-result');
  assert.equal(reports.length, 1, JSON.stringify(reports));
  const result = reports[0].data;
  assert.equal(result.frameId, target.frameId);
  assert.equal(result.verifiedThrough, step);
  assert(result.run?.runId);
  return result;
}

export async function seekPhysicsFrame(page, step, { slider = false, replay = false, refusal } = {}) {
  if (slider) {
    const range = page.locator('#playtest-view-slider');
    await range.waitFor({ state: 'visible' });
    await range.fill(String(step));
  } else {
    await page.locator('#playtest-step').fill(String(step));
    await page.locator('#playtest-seek').click();
  }
  const result = await parkedFrame(page, step);
  assert.equal(result.phase, 'seek');
  assert.equal(result.inPlace, undefined);
  assert.deepEqual(result.checkpointFailure, refusal ? { step, reason: refusal } : undefined);
  assert.equal(result.outcome, replay ? 'verified' : 'suffix-verified');
  assert.equal(result.restoredFrom, replay ? undefined : step);
  assert.deepEqual(result.recoveryEvidence.targetReadback, { kind: replay ? 'replay' : 'checkpoint', step });
  assert.deepEqual(result.recoveryEvidence.replayed, replay ? { first: 1, last: step } : null);
  return result;
}

// Park one step short of the end so the next physics solve itself is observable.
export async function checkPhysicsResume(page, contactStep) {
  const through = await page.evaluate(() => globalThis.godotPlayground.get_playtest_archive().result.paths
    .find(path => path.id === 'original').through);
  const clicked = await seekPhysicsFrame(page, contactStep);
  const moved = await seekPhysicsFrame(page, through - 1, { slider: true });
  assert.notEqual(moved.frameId, clicked.frameId);
  assert.notEqual(moved.run.runId, clicked.run.runId);
  await page.locator('#playtest-resume').click();
  const end = await parkedFrame(page, through);
  assert.equal(end.phase, 'resume');
  assert.equal(end.run.runId, moved.run.runId);
  assert.equal(end.outcome, 'suffix-verified');
  assert.equal(end.restoredFrom, through - 1);
  assert.deepEqual(end.recoveryEvidence.targetReadback, { kind: 'replay', step: through });
  assert.deepEqual(end.recoveryEvidence.replayed, { first: through, last: through });
  return { contactStep, through, clicked: clicked.run.runId, moved: moved.run.runId };
}
