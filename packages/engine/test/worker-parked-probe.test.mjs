import assert from 'node:assert/strict';
import test from 'node:test';
import {createWorkerPlaytest} from '../dist/browser/dedicated/worker-playtest.js';
import {readParkedDrawProof} from '../dist/browser/dedicated/worker-parked-probe.js';

const channel = 'godotai.playtest/1';

test('only a probe armed before parking can sample the first parked draw', () => {
  const owner = {};
  const worker = createWorkerPlaytest(undefined, {
    status: () => ({identity:owner,ready:true}), startupComplete: () => true, post: () => true,
  });
  const parked = {channel,kind:'parked',step:5};
  const pair = worker.armParkedProbe(5);
  assert.equal(pair.ready(),false);
  worker.rendered(1,8,2);
  assert.equal(worker.event(parked,JSON.stringify(parked),{}),false);
  assert.equal(pair.ready(),false);
  assert.equal(worker.event(parked,JSON.stringify(parked),owner),true);
  assert.equal(pair.ready(),true);
  worker.rendered(2,9,3);
  assert.equal(pair.ready(),false);
  worker.rendered(3,10,3);
  assert.deepEqual(pair.proof(),{step:5,iteration:9,renderSerial:2,geometryEpoch:3});
  pair.cancel();

  const late = worker.armParkedProbe(5);
  worker.rendered(4,11,3);
  assert.equal(late.ready(),false);
  assert.equal(late.proof(),undefined);
  worker.withdraw(owner);
  assert.equal(late.ready(),false);
});

test('a draw receipt is usable only with the same step, native iteration, serial, and geometry', () => {
  const result = {mode:'rendered',frame:{iteration:9,renderSerial:2},image:{geometry:{epoch:3}}};
  const proof = {step:5,iteration:9,renderSerial:2,geometryEpoch:3};
  assert.deepEqual(readParkedDrawProof(proof,5,result),proof);
  for (const change of [{step:4},{iteration:8},{renderSerial:3},{geometryEpoch:2}])
    assert.equal(readParkedDrawProof({...proof,...change},5,result),undefined);
  assert.equal(readParkedDrawProof(proof,5,{...result,mode:'state'}),undefined);
});
