import assert from 'node:assert/strict';
import test from 'node:test';
import {probeStableLiveStore} from '../dist/browser/dedicated/worker-live-probe.js';

const runId = 'run-live-probe';
const snapshot = overrides => ({ok: true, result: {kind:'snapshot', owner:2, step:7, simulationStep:4,
  storeRevision:5, paused:true, path:'/count', found:true, value:10, history:{index:2,length:3,pruneEpoch:0}, ...overrides}});
const draw = receiptRunId => ({ok: true, result: {mode:'rendered', run:{runId:receiptRunId}, requestId:'probe-1',
  frame:{iteration:14,renderSerial:12}, image:{bytes:new ArrayBuffer(8)}}});

function runner(before, after, render = draw(runId)) {
  const calls = [];
  let readings = [before, after];
  return {calls,
    async readLiveStore(input) { calls.push(['store',input]); return readings.shift(); },
    async gameProbe(input) { calls.push(['probe',input]); return render; },
  };
}

test('native draw reports bounded authoritative Store stability without a projection claim', async () => {
  const host = runner(snapshot(), snapshot());
  const result = await probeStableLiveStore(host,{runId,storePath:'/count'});
  assert.equal(result.ok,true);
  assert.equal(result.result.store.association,'stable-authoritative-during-draw');
  assert.equal(result.result.store.presentation,'unconfirmed');
  assert.equal(result.result.store.snapshot.value,10);
  assert.deepEqual(host.calls.map(([name])=>name),['store','probe','store']);
  assert.equal(host.calls[1][1].screenshot,true);
  assert.equal(host.calls[2][1].owner,2);
  assert(host.calls[2][1].timeoutMs <= host.calls[0][1].timeoutMs);
});

test('changed authority, no-op step and retired run cannot yield a joined receipt', async () => {
  for (const different of [{owner:3},{step:8},{storeRevision:6},{paused:undefined}]) {
    const host = runner(snapshot(),snapshot(different));
    const result = await probeStableLiveStore(host,{runId,storePath:'/count'});
    assert.equal(result.error.code,'unstable_store');
    assert.equal(result.result,undefined);
  }
  const ended = runner(snapshot(),{ok:false,error:{code:'run_ended'}});
  assert.equal((await probeStableLiveStore(ended,{runId,storePath:'/count'})).error.code,'run_ended');
  const wrongRun = runner(snapshot(),snapshot(),draw('different-run'));
  assert.equal((await probeStableLiveStore(wrongRun,{runId,storePath:'/count'})).error.code,'probe_failed');
  assert.equal(wrongRun.calls.length,2);
});

test('the joined draw requires a settled pause before dispatching a screenshot', async () => {
  const host = runner(snapshot({paused:undefined}),snapshot());
  const result = await probeStableLiveStore(host,{runId,storePath:'/count'});
  assert.equal(result.error.code,'not_ready');
  assert.equal(result.error.reason,'pause_required');
  assert.deepEqual(host.calls.map(([name])=>name),['store']);
});

test('the joined draw rejects hit requests before dispatch', async () => {
  const host = runner(snapshot(),snapshot());
  const result = await probeStableLiveStore(host,{runId,storePath:'/count',hit:{x:0.5,y:0.5}});
  assert.equal(result.error.code,'invalid_input');
  assert.equal(host.calls.length,0);
});
