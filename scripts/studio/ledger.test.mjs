import assert from 'node:assert/strict';
import { randomUUID as id } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { Ledger } from './ledger.mjs';
import { captureNotes, grantFor } from './capture.mjs';

const config = { projectId: 'jump', versionId: 'v12', sourceDigest: 'a'.repeat(64), generation: 9 };
const user = { role: 'creator', actor: 'user' };
const agent = { role: 'agent', actor: 'A' };
const service = { role: 'service', actor: 'engine' };
const add = (extra = {}) => ({ kind: 'add', opId: id(), feedbackId: id(), revisionId: id(), text: '再跳一次', sourceVersion: 'v12', ...extra });
const guard = ({ feedbackId, head, impact }) => ({ feedbackId, head, impact });
const lease = ({ batchId, epoch }) => ({ batchId, epoch });
const review = ({ generation, reviewSeq, proposalId, targetVersion }) => ({ generation, reviewSeq, proposalId, targetVersion });
const base = { versionId: 'v12', generation: 9 };
const anchor = { projectId: 'jump', versionId: 'v12', recordingId: 'R1', runId: 'U1', captureId: 1, timeline: 'original', step: 3, frameId: null };
const evidence = item => ({ captureEpoch: 1, feedbackId: item.feedbackId, revisionId: item.revisionId, noteId: item.noteId,
  anchor: { ...item.anchor, frameId: 'F3' }, digest: 'd'.repeat(64), through: 9 });
function temp(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'studio-ledger-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'ledger.sqlite');
}
function fixture(t, extra = {}) {
  const db = new Ledger(':memory:', { ...config, ...extra });
  t.after(() => db.close());
  const call = (who, kind, q) => db.call(who, { opId: id(), ...q, kind });
  const write = (who, kind, q) => call(who, kind, q).applied;
  const show = item => call(user, 'show', { feedbackId: item.feedbackId });
  const status = () => call(user, 'status');
  const create = data => db.call(user, add(data)).applied;
  const claim = (...members) => {
    const { versionId, generation } = status();
    return write(agent, 'claim', { versionId, generation, members });
  };
  const verify = (b, extraArgs = {}) => write(service, 'verify', { ...lease(b), targetActor: b.actor,
    targetVersion: 'v13', sourceDigest: 'b'.repeat(64), report: { ok: true }, verificationId: id(), ...extraArgs });
  const submit = v => write(agent, 'submit', { ...lease(v), verificationId: v.verificationId });
  const rate = (p, item, rating, note) => write(user, 'rate', { ...review(p), feedbackId: item.feedbackId, rating, note });
  return { db, call, write, status, show, create, claim, verify, submit, rate };
}

if (!isMainThread) {
  // Both connections must be ready before racing the same writer slot.
  const db = new Ledger(workerData.file, { ...config, recover: false });
  parentPort.postMessage('ready');
  await once(parentPort, 'message');
  try {
    const r = db.call(workerData.who, workerData.q);
    parentPort.postMessage(r.applied);
  } catch (error) {
    parentPort.postMessage(error.code);
  } finally { db.close(); }
} else if (process.argv[2] === '--kill-service') {
  const [, , , file, phase, request] = process.argv;
  const db = new Ledger(file, { ...config, clock() {
    // With no lease, the first clock read in adoption timestamps the
    // baseline event, after the new history row and before member updates.
    if (phase === 'inside') process.kill(process.pid, 'SIGKILL');
    return Date.now();
  } });
  db.call(user, JSON.parse(request));
  process.kill(process.pid, 'SIGKILL');
} else {
  suite();
}

function suite() {
  test('same-frame burst keeps 72 distinct notes, stable revisions, and authentication scope', t => {
    const { create, call, status, db } = fixture(t);
    const items = Array.from({ length: 72 }, () => create({ anchor, noteId: id() }));
    assert.equal(new Set(items.map(i => i.feedbackId)).size, 72);
    assert.equal(new Set(items.map(i => i.noteId)).size, 72);
    const before = status().cursor;
    assert.throws(() => create({ anchor, noteId: items[2].noteId }), { code: 'id_conflict' });
    assert.throws(() => db.call(agent, add()), { code: 'forbidden' });
    assert.throws(() => call(user, 'list', { projectId: 'other' }), { code: 'wrong_project' });
    assert.throws(() => call(agent, 'adopt', {}), { code: 'forbidden' });
    assert.throws(() => call(agent, 'verify', {}), { code: 'forbidden' });
    assert.throws(() => call(user, 'evidence', evidence(items[0])), { code: 'forbidden' });
    assert.equal(status().cursor, before);
    assert.equal(call(user, 'list').items.length, 72);
  });

  test('receipt is checked before stale preconditions and never restores former state', t => {
    const { create, call, db, show } = fixture(t);
    const first = create();
    const edit = { kind: 'edit', opId: id(), ...guard(first), revisionId: id(), text: 'A' };
    const second = db.call(user, edit).applied;
    const third = call({ ...user, actor: 'user2' }, 'edit',
      { opId: edit.opId, ...guard(second), revisionId: id(), text: 'B' }).applied;
    const replay = db.call(user, Object.fromEntries(Object.entries(edit).reverse()));
    assert.deepEqual([replay.applied.rev, replay.current.rev, replay.stillCurrent, replay.replayed], [2, 3, false, true]);
    assert.throws(() => db.call(user, { ...edit, text: 'changed' }), { code: 'op_conflict' });
    const delayed = { kind: 'withdraw', ...guard(second), opId: id() };
    assert.throws(() => db.call(user, delayed), { code: 'stale_feedback' });
    assert.equal(call(user, 'operation', { opId: delayed.opId }).outcome, 'rejected');
    assert.equal(call(agent, 'operation', { opId: delayed.opId }).outcome, 'unknown');
    assert.throws(() => db.call(user, delayed), { code: 'stale_feedback', replayed: true });
    assert.equal(show(first).head, third.head);
    assert.equal(call(user, 'show', { feedbackId: first.feedbackId, revisionId: first.revisionId }).rev, 1);
  });

  test('immutable evidence only updates the matching revision and pins the first verified prefix', t => {
    const { call, write, create, show, claim } = fixture(t);
    const item = create({ anchor, noteId: id() });
    const e = evidence(item);
    write(service, 'capture', { ...anchor, mode: 'live', through: 0 });
    const b = claim(item);
    write(service, 'evidence', e);
    assert.deepEqual(write(service,'evidence',e),show(item).evidence);
    write(service, 'evidence', { ...e, through: 5, digest: 'c'.repeat(64) });
    assert.equal(show(item).evidence.digest, e.digest);
    assert.equal(show(item).head, b.members[0].head);
    for (const bad of [{ noteId: id() }, { through: 2 },
      { anchor: { ...e.anchor, frameId: 'wrong' } }]) {
      assert.throws(() => write(service, 'evidence', { ...e, ...bad }), { code: 'evidence_mismatch' });
    }
    const updated = write(user, 'edit', { ...guard(show(item)), revisionId: id(), text: 'Now global', anchor: null });
    const late = call(service, 'evidence', { ...e, digest: 'f'.repeat(64), through: 10 });
    assert.equal(late.stillCurrent, false);
    assert.equal(show(item).evidence, null);
    assert.equal(call(service, 'show', e).evidence.through, 9);
    write(user, 'withdraw', guard(updated));
    assert.throws(() => call(agent, 'show', { feedbackId: item.feedbackId }), { code: 'not_found' });
    assert.equal(call(agent, 'list').items.length, 0);
  });

  test('covered frames use the shortest matching receipt and never extend prior feedback', t=>{
    const {db,write,create,show,call}=fixture(t);
    write(service,'capture',{...anchor,mode:'live',through:0});
    const at=step=>create({anchor:{...anchor,step},noteId:id()});
    const first=at(53), later=at(180), covered=at(90);
    const receipt=(item,through,c,extra={})=>write(service,'evidence',{...evidence(item),
      anchor:{...item.anchor,frameId:'F'+item.anchor.step},digest:c.repeat(64),through,...extra});
    receipt(first,120,'a');
    receipt(later,271,'b');
    assert.equal(db.covering(covered.anchor).revisionId,first.revisionId);
    assert.equal(db.covering({...anchor,step:121}).revisionId,later.revisionId);
    for (const other of [{recordingId:'another'},{timeline:'another'},{step:272}])
      assert.equal(db.covering({...anchor,...other}),undefined);
    assert.throws(()=>receipt(covered,271,'b',{reuseFrom:first.revisionId}),{code:'evidence_mismatch'});
    receipt(covered,120,'a',{reuseFrom:first.revisionId});
    receipt(first,271,'b');
    assert.equal(show(covered).evidence.anchor.frameId,'F90');
    assert.equal(show(covered).evidence.noteId,covered.noteId);
    assert.equal(show(first).evidence.through,120);
    assert.equal(call(user,'history',{feedbackId:first.feedbackId}).revisions[0].evidence.through,120);
    assert.equal(show(later).evidence.through,271);
  });

  test('text changes retain the same immutable note before and after upload, moving the mark detaches it',t=>{
    const {call,write,create,show}=fixture(t);
    const first=create({anchor,noteId:id()});
    const edit=(mark,text)=>write(user,'edit',{...guard(show(first)),anchor:mark,text,revisionId:id(),noteId:id()});
    const second=edit(anchor,'第一次补充');
    assert.equal(second.noteId,first.noteId);
    write(service,'capture',{...anchor,mode:'live',through:0});
    write(service,'evidence',evidence(first));
    const third=edit(anchor,'第二次补充');
    assert.equal(third.evidence.revisionId,first.revisionId);
    assert.equal(call(agent,'show',{number:1}).text,'第二次补充');
    const moved=edit({...anchor,step:4},'看下一帧');
    assert.notEqual(moved.noteId,first.noteId);
    assert.equal(moved.evidence,null);
    for(const item of [first,second,third]) {
      const old=call(user,'show',{feedbackId:first.feedbackId,revisionId:item.revisionId});
      assert.equal(old.text,item.text);
      assert.equal(old.evidence.noteId,first.noteId);
    }
  });

  test('a new note may reuse exactly the confirmed frame, independently of the original feedback', t => {
    const { create, write, call, show } = fixture(t);
    const first = create({ anchor, noteId: id() });
    write(service, 'capture', { ...anchor, mode: 'live', through: 0 });
    const saved = write(service, 'evidence', evidence(first));
    const { feedbackId, revisionId } = first;
    const mark = { ...saved.anchor, source: { feedbackId, revisionId } };
    assert.throws(() => create({ anchor: { ...mark, step: 4 }, noteId: id() }), { code: 'invalid_anchor' });
    assert.throws(() => create({ anchor: { ...mark, frameId: 'F4' }, noteId: id() }), { code: 'invalid_anchor' });
    const next = create({ anchor: mark, noteId: id(), text: '高度别变' });
    assert.notEqual(first.noteId, next.noteId);
    assert.deepEqual(next.evidence, saved);
    write(user, 'withdraw', guard(show(first)));
    const edited = write(user, 'edit', { ...guard(next), revisionId: id(), text: '第一跳高度别变', anchor: mark, noteId: id() });
    assert.equal(edited.noteId, next.noteId);
    assert.deepEqual(call(agent, 'show', { number: next.number }).evidence, saved);
    assert.deepEqual(call(user, 'show', { feedbackId: next.feedbackId, revisionId: next.revisionId }).evidence, saved);
  });

  test('stale pages cannot upload after takeover, restart recovery is bounded and independent per recording', async t => {
    const file = temp(t);
    let db = new Ledger(file, config);
    const call = q => db.call(service, q);
    const record = (data, recording, committed) => ({ status: () => ({ ...data, recording, committed }) });
    const a = record(anchor, true, 0);
    const other = { ...anchor, recordingId: 'other' };
    const b = record(other, true, 0);
    const first = await grantFor(a, call);
    assert.equal(first.captureEpoch, 1);
    assert.deepEqual(await grantFor(a, call), first);
    const second = await grantFor(b, call);
    assert.throws(() => captureNotes([{ anchor: other }], first), { code: 'stale_capture' });
    const fa = db.call(user, add({ anchor, noteId: id() })).applied;
    const fb = db.call(user, add({ anchor: other, noteId: id() })).applied;
    const write = (item, grant, digest = 'a'.repeat(64), through = 9) => {
      const [note] = captureNotes([evidence(item)], grant);
      return call({ kind: 'evidence', opId: id(), ...note, digest, through });
    };
    write(fa, first);
    const readOnly = record(anchor, false, 11);
    const recovered = await grantFor(readOnly, call);
    assert.equal(recovered.mode, 'recovery');
    assert.equal(recovered.captureEpoch, 2);
    assert.throws(() => write(fa, first), { code: 'stale_capture' });
    await assert.rejects(grantFor(a, call), { code: 'stale_capture' });
    assert.throws(() => write(fa, recovered, 'b'.repeat(64), 12), { code: 'stale_capture' });
    write(fa, recovered, 'b'.repeat(64), 11);
    write(fb, second);
    db.close();
    db = new Ledger(file, config);
    assert.throws(() => write(fb, second), { code: 'stale_capture' });
    assert.equal(call({ kind: 'show', feedbackId: fa.feedbackId }).evidence.through, 9);
    const afterRestart = await grantFor(readOnly, call);
    assert.equal(afterRestart.captureEpoch, 3);
    assert.equal(afterRestart.mode, 'recovery');
    readOnly.status = () => ({ ...anchor, recording: true, committed: 15 });
    const advanced = await grantFor(readOnly, call);
    assert.equal(advanced.captureEpoch, 4);
    write(fa, advanced, 'c'.repeat(64), 15);
    assert.throws(() => write(fa, afterRestart), { code: 'stale_capture' });
    const recovery = await grantFor(record(other, false, 9), call);
    assert.equal(recovery.captureEpoch, 2);
    write(fb, recovery, 'b'.repeat(64), 9);
    await assert.rejects(grantFor(b, call), { code: 'stale_capture' });
    db.close();
  });

  test('one consistent list, stale short-number claims and a change counter', t => {
    const { call, write, create } = fixture(t);
    const first = create(); create(); create();
    const list = call(agent, 'list', { open:true });
    write(user, 'withdraw', guard(first));
    create(); create();
    assert.deepEqual(list.items.map(i => i.number), [1,2,3]);
    assert.equal(list.cursor, 3);
    assert.equal(call(agent,'show',{number:2}).feedbackId,list.items[1].feedbackId);
    assert.throws(()=>write(agent,'claim',{numbers:[1,2]}),{code:'stale_feedback'});
    assert.throws(()=>write(agent,'claim',{numbers:[4]}),{code:'stale_feedback'});
    assert.ok(call(agent,'status').cursor>list.cursor);
    assert.throws(()=>call(agent,'events'),{code:'forbidden'});
  });

  test('claim all or none, exact expiry, takeover, renewal, revocation and stale verify', t => {
    let now = 10;
    const { call, write, claim, create, show, status, verify } = fixture(t, { clock: () => now, leaseMs: 10 });
    const a = create(), b = create();
    assert.throws(() => claim(a, a), { code: 'invalid_members' });
    assert.throws(() => claim(a, { ...b, head: 'old' }), { code: 'stale_feedback' });
    assert.equal(show(a).head, a.head);
    const req = { ...base, members: [a], opId: id() };
    const batch = write(agent, 'claim', req);
    assert.notEqual(batch.members[0].head, a.head);
    const next = { ...base, members: [b], opId: id() };
    const B = { ...agent, actor: 'B' };
    assert.throws(() => write(B, 'claim', next), { code: 'busy' });
    assert.equal(call(B, 'operation', { opId: next.opId }).outcome, 'busy');
    assert.throws(() => write(B, 'claim', { ...next, members: [a] }), { code: 'op_conflict' });
    now = 16;
    assert.equal(write(agent, 'renew', lease(batch)).expiresAt, 26);
    assert.equal(show(a).head, batch.members[0].head);
    now = 26;
    assert.throws(() => verify(batch), { code: 'stale_lease' });
    assert.equal(show(a).status, 'open');
    const takeover = write(B, 'claim', next);
    assert.equal(takeover.epoch, 2);
    assert.equal(call(agent, 'claim', req).stillCurrent, false);
    assert.throws(() => write(agent, 'release', lease(batch)), { code: 'stale_lease' });
    call(B, 'list');
    write(service, 'revoke', { targetActor: 'B' });
    assert.equal(status().batch, null);
    assert.throws(() => write(B,'claim',{numbers:[1]}), { code: 'missing_list' });
    assert.throws(() => verify(takeover), { code: 'stale_lease' });
  });

  test('two independent SQLite connections cannot claim disjoint batches simultaneously', async t => {
    const file = temp(t);
    const db = new Ledger(file, config);
    const workers = ['agent-1', 'agent-2'].map(actor => {
      const item = db.call(user, add()).applied;
      return new Worker(new URL(import.meta.url), { workerData: { file, who: { ...agent, actor },
        q: { kind: 'claim', ...base, members: [item], opId: id() } } });
    });
    await Promise.all(workers.map(worker => once(worker, 'message')));
    const responses = workers.map(worker => once(worker, 'message'));
    workers.forEach(worker => worker.postMessage('go'));
    const r = (await Promise.all(responses)).flat();
    assert.equal(r.filter(reply => reply === 'busy').length, 1);
    const b = db.call(user, { kind: 'status' }).batch;
    assert.equal(r.find(reply => reply.batchId)?.batchId, b.batchId);
    db.close();
    const restarted = new Ledger(file, config);
    assert.equal(restarted.call(user, { kind: 'status' }).batch, null);
    assert.equal(restarted.call(agent, { kind: 'list', open: true }).items.length, 2);
    restarted.close();
  });

  test('clarification cancels only the affected batch, answer creates a revision', t => {
    const { create, claim, write, show, status } = fixture(t);
    const a = create(), b = create(), c = create();
    const batch = claim(a, b);
    const request = { ...lease(batch), opId: id(), feedbackId: a.feedbackId, question: 'How high?' };
    const clarify = write(agent, 'clarify', request);
    assert.equal(clarify.status, 'clarify');
    assert.equal(show(b).status, 'open');
    assert.equal(show(c).head, c.head);
    const edited = write(user, 'edit', { ...guard(clarify), revisionId: id(), text: '20px' });
    assert.equal(edited.rev, 2);
    write(user, 'withdraw', guard(edited));
    assert.equal(write(agent, 'clarify', request).text, undefined);
    assert.equal(status().batch, null);
  });

  test('trusted verification refers to the original lease and source, submit occupies the slot', t => {
    const { create, claim, write, verify, submit, show, call } = fixture(t);
    const item = create();
    const batch = claim(item);
    assert.throws(() => verify(batch, { report: { ok: false } }), { code: 'verification_failed' });
    assert.throws(() => verify(batch, { report: { ok: true, sourceDigest: '7'.repeat(64) } }), { code: 'verification_failed' });
    assert.throws(() => verify(batch, { report: { ok: true, baseVersion: 'elsewhere' } }), { code: 'verification_failed' });
    assert.throws(() => verify(batch, { report: { ok: true, items: [] } }), { code: 'verification_failed' });
    const v = verify(batch);
    assert.deepEqual(call(service, 'verification', { verificationId: v.verificationId }), v);
    assert.throws(() => call(user, 'verification', { verificationId: v.verificationId }), { code: 'forbidden' });
    write(agent, 'release', lease(batch));
    const current = claim(show(item));
    assert.throws(() => submit({ ...v, ...lease(current) }), { code: 'stale_verification' });
    const valid = verify(current, { targetVersion: 'v13b' });
    const p = submit(valid);
    assert.throws(() => claim(create()), { code: 'busy' });
    assert.equal(p.targetVersion, 'v13b');
  });

  test('starting a new verification invalidates the old proof, restart settles the pending receipt', t => {
    const file=temp(t);
    const db=new Ledger(file,config);
    const item=db.call(user,add()).applied;
    const batch=db.call(agent,{kind:'claim',opId:id(),...base,members:[item]}).applied;
    const request={kind:'verify',opId:id(),...lease(batch)};
    const proof={...request,targetActor:agent.actor,verificationId:id(),targetVersion:'v13',
      report:{ok:true},sourceDigest:'b'.repeat(64)};
    db.call(agent,request,{begin:true});
    db.call(agent,request,{action:proof});
    const next={...request,opId:id()};
    assert.equal(db.call(agent,next,{begin:true}).outcome,'pending');
    assert.equal(db.call(agent,{kind:'operation',opId:request.opId}).stillCurrent,false);
    assert.throws(()=>db.call(agent,{kind:'submit',opId:id(),...lease(batch),verificationId:proof.verificationId}),
      {code:'stale_verification'});
    db.close();
    const restored=new Ledger(file,config);
    t.after(()=>restored.close());
    assert.equal(restored.call(agent,{kind:'operation',opId:next.opId}).rejected.code,'interrupted');
  });

  test('only one verification can run per batch and failure releases the slot',t=>{
    const {create,claim,db,status}=fixture(t);
    const request={kind:'verify',opId:id(),...lease(claim(create()))};
    const other={...request,opId:id()};
    db.call(agent,request,{begin:true});
    assert.equal(db.call(agent,request,{begin:true}).replayed,true);
    assert.throws(()=>db.call(agent,other,{begin:true}),{code:'busy'});
    assert.throws(()=>db.call(agent,request,{error:Error('build failed')}),{code:'verification_failed'});
    assert.equal(status().batch.verifying,undefined);
    assert.equal(db.call(agent,other,{begin:true}).outcome,'pending');
  });

  test('a changed test expectation requires explicit creator adoption for imports and agent proposals',t=>{
    const {create,claim,verify,submit,write,status}=fixture(t);
    const report={ok:true,testChanges:[{name:'ground',at:1,field:'/store/player/vx',before:360,after:420}]};
    const proposed=submit(verify(claim(create()),{report}));
    assert.throws(()=>write(user,'adopt',review(proposed)),{code:'test_changes_unconfirmed'});
    assert.equal(status().versionId,'v12');
    write(user,'reject',review(proposed));
    const imported=write(service,'import',{generation:9,sourceDigest:'c'.repeat(64),targetVersion:'v14',report});
    assert.throws(()=>write(user,'adopt',review(imported)),{code:'test_changes_unconfirmed'});
    assert.throws(()=>write(agent,'adopt',{...review(imported),acceptTestChanges:true}),{code:'forbidden'});
    write(user,'adopt',{...review(imported),acceptTestChanges:true});
    assert.equal(status().versionId,'v14');
  });

  test('review changes block stale edits and approvals. Parking and restoration block delayed withdrawals', t => {
    const { create, claim, write, rate, status, verify, submit, show } = fixture(t);
    const a = create(), b = create(), other = create();
    const p = submit(verify(claim(a, b)));
    const before = guard(show(a));
    const rated = rate(p, b, 'yes');
    assert.throws(() => write(user, 'withdraw', before), { code: 'impact_changed' });
    assert.throws(() => write(user, 'adopt', review(p)), { code: 'stale_review' });
    write(user, 'park', review(rated));
    assert.equal(show(a).status, 'parked');
    assert.equal(show(b).lastReview.rating, 'yes');
    const restored = write(user, 'restore', guard(show(a)));
    assert.throws(() => write(user, 'withdraw', guard(a)), { code: 'stale_feedback' });
    const urgent = submit(verify(claim(other), { targetVersion: 'v13b' }));
    write(user, 'withdraw', guard(restored));
    assert.equal(status().proposal.proposalId, urgent.proposalId);
    write(user, 'withdraw', guard(show(other)));
    assert.equal(status().proposal, null);
  });

  test('parking an unrated follow-up keeps the last creator instructions for another Agent', t => {
    const { create, claim, write, call, rate, verify, submit, show } = fixture(t);
    const item = create();
    const first = rate(submit(verify(claim(item))), item, 'more', '空中速度必须保持不变');
    write(user, 'adopt', review(first));
    const after = show(item);
    const second = submit(verify(claim(after), { targetVersion: 'v14' }));
    write(user, 'park', review(second));
    write(user, 'restore', guard(show(item)));
    const [handed] = call({role:'agent',actor:'B'}, 'list', { open: true }).items;
    assert.deepEqual(handed.lastReview, after.lastReview);
    assert.equal(handed.lastReview.note, '空中速度必须保持不变');
    const third = rate(submit(verify(claim(handed), { targetVersion: 'v15' })), item, null, '只调整起步');
    write(user, 'reject', review(third));
    assert.equal(show(item).lastReview.note, '只调整起步');
    write(user,'edit',{...guard(show(item)),text:'新要求',revisionId:id()});
    assert.equal(show(item).lastReview.revisionId,item.revisionId);
    assert.notEqual(show(item).lastReview.revisionId,show(item).revisionId);
    const {revisions,reviews}=call(user,'history',{feedbackId:item.feedbackId});
    assert.equal(revisions.length,2);
    assert.deepEqual(reviews.map(row=>({...row})),[
      {revisionId:item.revisionId,targetVersion:'v13',decision:'adopt',rating:'more',note:'空中速度必须保持不变'},
      {revisionId:item.revisionId,targetVersion:'v14',decision:'park',rating:null,note:null},
      {revisionId:item.revisionId,targetVersion:'v15',decision:'reject',rating:null,note:'只调整起步'},
    ]);
  });

  test('feedback history is scoped to its own revisions and proposal members', t => {
    const { create, claim, write, call, verify, submit } = fixture(t);
    const first = create(), other = create();
    const edited = write(user, 'edit', { ...guard(first), revisionId: id(), text: '再高一点' });
    write(user, 'adopt', review(submit(verify(claim(other)))));
    const history = call(user, 'history', { feedbackId: first.feedbackId });
    assert.deepEqual(Object.keys(history), ['revisions','reviews']);
    assert.deepEqual(history.reviews, []);
    assert.throws(()=>call(agent,'history',{feedbackId:first.feedbackId}),{code:'forbidden'});
    assert.deepEqual(history.revisions.map(r => r.revisionId), [first.revisionId, edited.revisionId]);
    const project = call(user, 'history');
    assert.equal(project.proposals.length, 1);
    assert.equal(project.versions.length, 2);
  });

  test('partial acceptance, old provenance, two rounds, stale rollback and generation ABA', t => {
    const { create, claim, write, call, rate, status, verify, submit, show } = fixture(t);
    const a = create(), b = create({ anchor, noteId: id() }), c = create(), d = create();
    write(service, 'capture', { ...anchor, mode: 'live', through: 0 });
    write(service, 'evidence', evidence(b));
    let p = submit(verify(claim(a, b, c)));
    p = rate(rate(p, a, 'yes'), b, 'more', '改成蓝色');
    const accepted = { ...review(p), opId: id() };
    write(user, 'adopt', accepted);
    assert.deepEqual([a, b, c, d].map(i => show(i).status), ['resolved', 'open', 'open', 'open']);
    const handed = call({role:'agent',actor:'B'}, 'show', {feedbackId:b.feedbackId});
    assert.equal(handed.text, b.text);
    assert.equal(handed.lastReview.note, '改成蓝色');
    assert.equal(handed.revisionId, b.revisionId);
    assert.equal(handed.sourceVersion, 'v12');
    assert.deepEqual(handed.anchor, anchor);
    assert.equal(handed.evidence.digest, evidence(b).digest);
    assert.notEqual(handed.head, b.head);
    assert.deepEqual(call(user, 'show', b).anchor, anchor);
    const rollback = { generation: 10, targetVersion: 'v12', targetGeneration: 9, impact: null };
    const next = claim(show(b));
    assert.throws(() => write(user, 'rollback', rollback), { code: 'stale_review' });
    const rated = rate(submit(verify(next, { targetVersion: 'v14' })), b, 'yes');
    write(user, 'adopt', review(rated));
    assert.equal(status().versionId, 'v14');
    write(user, 'rollback', { ...rollback, generation: 11 });
    assert.equal(show(a).status, 'recheck');
    assert.equal(show(b).status, 'recheck');
    assert.equal(call(user, 'adopt', accepted).stillCurrent, false);
    assert.equal(status().versionId, 'v12');
    assert.equal(status().generation, 12);
    assert.throws(() => write(agent, 'claim', { ...base, members: [c] }), { code: 'stale_base' });
    assert.deepEqual(status().versions.map(v => v.versionId), ['v12', 'v13', 'v14', 'v12']);
  });

  test('reject and restore retain preferences, importing a local change requires creator adoption', t => {
    const { create, claim, write, rate, status, verify, submit, show, call } = fixture(t);
    const a = create(), b = create();
    const p = rate(rate(submit(verify(claim(a, b))), a, 'yes'), b, 'more');
    write(user, 'reject', review(p));
    assert.equal(show(a).lastReview.rating, 'yes');
    assert.equal(show(b).revisionId, b.revisionId);
    assert.equal(status().generation, 9);
    const change = { generation: 9, sourceDigest: '7'.repeat(64), targetVersion: 'local1', report: { ok: true } };
    assert.throws(() => write(user, 'import', change), { code: 'forbidden' });
    const local = write(service, 'import', change);
    assert.equal(local.members.length, 0);
    write(user, 'adopt', review(local));
    assert.equal(call(service, 'version', { versionId: 'local1' }).parent, 'v12');
    assert.equal(status().generation, 10);
    assert.equal(call(user, 'history').proposals.length, 2);
    write(service, 'exported', { versionId: 'local1', generation: 10 });
  });

  test('SIGKILL before commit vs lost response after commit: no half-applied adoption', t => {
    const file = temp(t);
    let db = new Ledger(file, config);
    const item = db.call(user, add()).applied;
    const claim = db.call(agent, { kind: 'claim', ...base, members: [item], opId: id() }).applied;
    const v = db.call(service, { kind: 'verify', ...lease(claim), targetActor: agent.actor,
      targetVersion: 'v13', verificationId: id(), sourceDigest: 'a'.repeat(64), report: { ok: true }, opId: id() }).applied;
    const proposal = db.call(agent, { kind: 'submit', ...lease(claim), verificationId: v.verificationId, opId: id() }).applied;
    const rated = db.call(user, { kind: 'rate', ...review(proposal), feedbackId: item.feedbackId, rating: 'yes', opId: id() }).applied;
    const request = { ...review(rated), kind: 'adopt', opId: id() };
    const before = db.call(user, { kind: 'status' });
    for (const phase of ['inside', 'after']) {
      db.close();
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--kill-service', file, phase, JSON.stringify(request)]);
      assert.equal(child.signal, 'SIGKILL', child.stderr?.toString());
      db = new Ledger(file, config);
      const now = db.call(user, { kind: 'status' });
      if (phase === 'inside') {
        assert.deepEqual(now, before);
        assert.equal(db.call(user, { kind: 'operation', opId: request.opId }).outcome, 'unknown');
      } else {
        assert.equal(now.generation, 10);
        assert.equal(now.proposal, null);
        assert.equal(db.call(user, { kind: 'show', feedbackId: item.feedbackId }).status, 'resolved');
        assert.equal(db.call(user, request).replayed, true);
        assert.equal(db.call(user, { kind: 'status' }).cursor, now.cursor);
      }
    }
    db.close();
  });

  test('resume checks the stored history and first snapshot without creating or recovering a ledger', t => {
    const file=temp(t);
    assert.throws(()=>Ledger.checkResume(file,config,id()));
    assert(!existsSync(file));
    const ledger=new Ledger(file,config);
    const status=()=>ledger.call(service,{kind:'status'});
    const before=status();
    ledger.call(user,add());
    ledger.call(agent,{kind:'list',open:true});
    ledger.call(agent,{kind:'claim',numbers:[1],opId:id()});
    Ledger.checkResume(file,config,before.historyId);
    assert.throws(()=>Ledger.checkResume(file,config,id()),{code:'unknown_history'});
    assert.throws(()=>Ledger.checkResume(file,{...config,sourceDigest:'b'.repeat(64)},before.historyId),
      {code:'unknown_history'});
    assert(status().batch);
    ledger.close();
    Ledger.checkResume(file,config,before.historyId);
  });
}
