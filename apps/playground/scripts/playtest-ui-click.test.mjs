import assert from 'node:assert/strict';
import test from 'node:test';
import { runRecordingScript } from '../../../scripts/playtest-run.mjs';

const click = { click: 'counter.plus' };
const point = { x: 0.25, y: 0.5 };
const targets = { uiTargets: { [click.click]: point } };

function recording(frames) {
  let through = 1;
  const sent = [], observations = [], feedback = [];
  const page = { async evaluate(_, step) {
    if (step === undefined) return through;
    sent.push(step);
    through++;
    return 'complete';
  } };
  const archive = {
    frameTarget(timeline, step) {
      assert.equal(timeline, 'original');
      return { frame: frames[step - 1], frameId: 'frame-' + step };
    },
    addObservation(timeline, step, kind, data, frameId) {
      assert.equal(kind, 'test-ui-click');
      assert.equal(timeline, 'original');
      assert.equal(frameId, 'frame-' + step);
      observations.push({ step, data });
    },
    addFeedback(timeline, step, message, frameId) {
      feedback.push({ timeline, step, message, frameId });
    },
  };
  return { sent, observations, feedback,
    run: steps => runRecordingScript(page, { kind: 'manual', steps }, 60, new AbortController().signal, archive) };
}

test('a missing target stays on the locating frame without reusing its hit or sending input', async () => {
  const r = recording([{ native: { uiHit: click.click } }]);
  assert.deepEqual(await r.run([click, click]), { reason: 'ui-target-unavailable' });
  assert.deepEqual(r.sent, []);
  assert.deepEqual(r.observations, [{ step: 1, data: { locator: click.click, position: null, expected: click.click,
    beforeFrameId: 'frame-1', hitSource: 'project', passed: false } }]);
  assert.equal(r.feedback[0].frameId, 'frame-1');
  assert.match(r.feedback[0].message, /No click was sent/);
});

test('an absent or malformed project report, an explicit miss and a different receiver stay distinct', async () => {
  for (const [native, expected, explanation] of [
    [{}, {}, /valid native\.uiHit/],
    [{ uiHit: 'bad id' }, {}, /valid native\.uiHit/],
    [{ uiHit: null }, { actual: null }, /no receiver/],
    [{ uiHit: 'overlay' }, { actual: 'overlay' }, /overlay/],
  ]) {
    const r = recording([{ native: targets }, { native }]);
    assert.deepEqual(await r.run([click, click]), { reason: 'ui-hit-mismatch' });
    assert.deepEqual(r.sent, [{ steps: 1, pointers: ['down', 'up'].map(phase => ({ device: 'mouse', id: 0, phase, ...point })) }]);
    assert.deepEqual(r.observations, [{ step: 2, data: { locator: click.click, position: point, expected: click.click,
      beforeFrameId: 'frame-1', hitSource: 'project', ...expected, passed: false } }]);
    assert.equal(r.feedback.length, 1);
    assert.equal(r.feedback[0].frameId, 'frame-2');
    assert.match(r.feedback[0].message, explanation);
  }
});

test('expectHit may deliberately target another receiver', async () => {
  const r = recording([{ native: targets }, { native: { uiHit: 'overlay' } }]);
  assert.deepEqual(await r.run([{ ...click, expectHit: 'overlay' }]), { reason: 'complete' });
  assert.deepEqual(r.observations[0].data, { locator: click.click, position: point, expected: 'overlay',
    beforeFrameId: 'frame-1', hitSource: 'project', actual: 'overlay', passed: true });
  assert.deepEqual(r.feedback, []);
});
