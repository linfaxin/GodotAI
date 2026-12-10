import assert from 'node:assert/strict';
import test from 'node:test';
import {createWorkerPlaytest} from '../dist/browser/dedicated/worker-playtest.js';
import {readParkedDrawProof} from '../dist/browser/dedicated/worker-parked-probe.js';

const channel = 'godotai.playtest/1';

test('a parked probe is armed only after its matching owner acknowledges', () => {
  const owner = {};
  let current = owner;
  const publicEvents = [];
  const worker = createWorkerPlaytest(undefined, {
    status: () => ({identity:current,ready:true}), startupComplete: () => true,
    post: value => { publicEvents.push(value); return true; },
  });
  let request;
  const pair = worker.armParkedProbe(5,(binding,packet) => {
    assert.equal(binding,owner);
    request = packet;
    return true;
  });
  assert.equal(request.command,'present-parked');
  const ack = {...request,kind:'ack',afterDraw:true};
  assert.equal(pair.ready(),false);
  worker.rendered(1,8,2);
  assert.equal(pair.proof(),undefined);
  assert.equal(worker.event(ack,JSON.stringify(ack),{}),false);
  assert.equal(worker.event(ack,JSON.stringify(ack),owner),true);
  assert.equal(pair.ready(),true);
  worker.rendered(1,8,2);
  assert.equal(pair.proof(),undefined);
  worker.rendered(2,9,3);
  assert.deepEqual(pair.proof(),{step:5,iteration:9,renderSerial:2,geometryEpoch:3});
  assert.deepEqual(publicEvents,[]);
  current = {};
  assert.equal(pair.proof(),undefined);
  pair.cancel();
});

test('a draw receipt is usable only with the same step, native iteration, serial, and geometry', () => {
  const result = {mode:'rendered',frame:{iteration:9,renderSerial:2},image:{geometry:{epoch:3}}};
  const proof = {step:5,iteration:9,renderSerial:2,geometryEpoch:3};
  assert.deepEqual(readParkedDrawProof(proof,5,result),proof);
  for (const change of [{step:4},{iteration:8},{renderSerial:3},{geometryEpoch:2}])
    assert.equal(readParkedDrawProof({...proof,...change},5,result),undefined);
  assert.equal(readParkedDrawProof(proof,5,{...result,mode:'state'}),undefined);
});
