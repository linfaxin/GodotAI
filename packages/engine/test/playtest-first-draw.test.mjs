import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkerPlaytest } from '../dist/browser/dedicated/worker-playtest.js';
import { readParkedDrawProof } from '../dist/browser/dedicated/worker-parked-probe.js';
import { ControlledPlaytestStore, PlaytestController, PLAYTEST_CHANNEL } from '../dist/playtest/game.js';
import { PlaytestSession } from '../dist/playtest/session.js';
import { CaptureEventReceiver } from '../dist/playtest/capture-frame-parts.js';
import { contract, frame } from './fixtures/portable-record.mjs';

// Use the real synchronous controller, frame transport and command receipts.
// The simulated renderer advances only when drawn() is called by a test.
async function capture(t, split, fault, cut = 0) {
  const project = { ...contract, version: 2, inputFrames: true, checkpointTakeover: true,
    storeHistoryMode: 'dense', archiveProtocol: 9 };
  const store = new ControlledPlaytestStore(project.stateVersion, { v: 0 });
  const owner = {}, receiver = new CaptureEventReceiver();
  const events = [], commands = [];
  let listener, deferred, iteration = 0, parts = 0;
  const worker = createWorkerPlaytest('capture', {
    status: () => ({ identity: owner, ready: true }), startupComplete: () => true,
    post(packet) {
      if (packet.kind === 'capture-fragment') parts++;
      if (packet.kind === 'frame') {
        assert.equal(packet.transferField, split ? 'frame' : undefined);
        if (fault === 'drop' && iteration === 5) return true;
      }
      return receiver.deliver(owner, packet, data => {
        events.push(data);
        listener({ type: 'project', runId: 'draw', data });
      });
    },
  });
  const session = new PlaytestSession({
    subscribe(fn) { listener = fn; return () => {}; },
    command(packet) { commands.push(packet); return worker.command(packet, (_, data) => game.command(data)); },
  }, 'draw');
  t.after(() => session.close());
  const native = split ? { text: 'a'.repeat(144000) } : {};
  const publish = data => worker.event(data, '', owner);
  const mutate = () => store.update(state => { state.v++; });
  const game = new PlaytestController({
    store, contract: project, staged: {}, pause() {}, advance: mutate, applyInput: mutate,
    observe: () => ({ native, assertions: { reached: true } }),
    restore: { validate: () => true, rebuild: () => true, present() {} },
    publish(data) {
      if (fault === 'late' && data.command === 'capture-step' && iteration === 5) {
        deferred = data;
        return true;
      }
      if (fault === 'missing-fragment' && data.kind === 'capture-fragment' && iteration === 5 && data.index === 1) return true;
      if (data.afterDraw) queueMicrotask(() => worker.rendered(1, 1, 2));
      return publish(data);
    },
  });
  game.ready();
  game.postStep({ physicsFrame: 0, iteration: 0, rendersBeforeStep: 0 });
  const tick = () => {
    worker.beginIteration(++iteration);
    game.advance(1 / 60);
    game.postStep({ physicsFrame: iteration, iteration, rendersBeforeStep: iteration - 1 });
  };
  const drawn = (serial = iteration) => worker.rendered(serial, serial, 7);
  if (cut) {
    const anchor = { ...frame(cut, { v: cut }), native, kind: 'tick', simulationStep: cut, inputTimeMs: 0,
      storeCommits: [], assertions: { reached: true } };
    const restore = worker.armParkedProbe(cut);
    const receipt = await session.restore(anchor, cut, async () => []);
    assert.equal(receipt.renderSerial, restore.proof().renderSerial);
    restore.cancel();
    await session.send('takeover', { manual: true, step: cut });
    iteration = 1;
  } else {
    await session.send('record', { manual: true });
    const first = session.captureStep({ steps: 1 });
    tick();
    await first;
    drawn();
  }
  return { worker, session, events, tick, drawn, commands, parts: () => parts, deliverLate: () => publish(deferred),
    ack: (request, step) => publish({ channel: PLAYTEST_CHANNEL, command: 'capture-step', kind: 'ack',
      contractVersion: 2, request, step, matched: false }) };
}

for (const split of [false, true]) {
  for (const fault of ['none', 'early', 'late', 'drop', 'wrong-target', 'wrong-order', ...(split ? ['missing-fragment'] : [])]) {
    test((split ? 'split' : 'inline') + ' final frame, ' + fault, async t => {
      const h = await capture(t, split, fault);
      let probe = fault === 'wrong-order' ? undefined : h.worker.armParkedProbe(fault === 'wrong-target' ? 4 : 5);
      const receipt = h.session.captureStep({ steps: 4 });
      probe ??= h.worker.armParkedProbe(5);
      const id = h.commands.at(-1).request;
      const ready = [];
      for (let step = 2; step <= 5; step++) {
        h.tick();
        if (step === 3) h.ack(fault === 'early' ? id : id - 1, 5);
        ready.push(probe.ready());
        h.drawn();
      }
      if (fault === 'late') h.deliverLate();
      h.drawn(6);
      if (fault === 'missing-fragment') {
        assert.equal(probe.proof(), undefined);
        // No frame or ack can be delivered. End the test without waiting for the command timeout.
        h.session.close();
        await assert.rejects(receipt);
        return;
      }
      assert.equal((await receipt).step, 5);
      assert.equal(h.parts() > 0, split);
      const last = h.events.findLast(event => event.kind === 'frame');
      if (fault === 'drop') {
        assert.equal(last.frame.step, 4);
        return;
      }
      assert.equal(last.frame.step, 5);
      if (fault !== 'none') {
        assert.deepEqual(ready, [false, false, false, false]);
        assert.equal(probe.proof(), undefined);
        return;
      }
      assert.deepEqual(ready, [false, false, false, true]);
      const proof = probe.proof();
      assert.deepEqual(proof, { step: 5, iteration: 5, renderSerial: 5, geometryEpoch: 7 });
      assert.ok(proof.renderSerial > last.frame.clock.rendersBeforeStep);
      const rendered = { mode: 'rendered', frame: { iteration: 5, renderSerial: 5 }, image: { geometry: { epoch: 7 } } };
      assert.deepEqual(readParkedDrawProof(proof, 5, rendered), proof);
      rendered.image.geometry.epoch++;
      assert.equal(readParkedDrawProof(proof, 5, rendered), undefined);
    });
  }
}

test('a branch starts at its restored position and captures a synchronous input-only draw', async t => {
  const h = await capture(t, false, undefined, 52);
  const probe = h.worker.armParkedProbe(56);
  const receipt = h.session.captureStep({ steps: 4 });
  for (let i = 0; i < 4; i++) { h.tick(); h.drawn(); }
  assert.equal((await receipt).step, 56);
  assert.equal(probe.proof().step, 56);
  probe.cancel();
  const input = h.worker.armParkedProbe(57);
  const response = h.session.captureStep({ steps: 1, inputTimeMs: 2000, inputOnly: true });
  assert.equal(input.ready(), true);
  h.drawn(6);
  assert.equal((await response).step, input.proof().step);
});

test('advancing or ending the capture before drawing invalidates the target', async t => {
  for (const end of [false, true]) {
    const h = await capture(t, false);
    const probe = h.worker.armParkedProbe(2);
    const receipt = h.session.captureStep({ steps: 1 });
    h.tick();
    await receipt;
    assert.equal(probe.ready(), true);
    if (end) await h.session.send('end-recording');
    else {
      const again = h.session.captureStep({ steps: 1 });
      h.tick();
      await again;
    }
    h.drawn();
    assert.equal(probe.proof(), undefined);
  }
});
