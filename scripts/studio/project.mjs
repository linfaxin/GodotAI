import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Ledger } from './ledger.mjs';
import { check, atomic, json, hash, manifest, directory, copyProject, deliver, difference } from './files.mjs';
import { preparePlayer, validateEvidence, evidenceFrame, runTool, verifyProject, derive } from './engine.mjs';

export const creator = { actor:'creator', role:'creator' };
const internal = { actor:'service', role:'service' };
const safeId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.:@-]{0,191}$/i.test(value);
export class StudioProject {
  #renders = new Map();
  #external = {};
  #scratch;
  #abort = new AbortController();
  constructor({ home, site, project, projectId, cli, kitId }) {
    Object.assign(this,{ home, site, project, projectId, cli, kitId });
    // The service holds the project lock. This directory contains only reproducible
    // runs and clip exports, including those left by an interrupted service.
    this.#scratch=path.join(home,'scratch');
    fs.rmSync(this.#scratch,{recursive:true,force:true});
    directory(this.#scratch);
    directory(path.join(home,'versions'));
    directory(path.join(home,'archives'));
    directory(path.join(home,'jobs'));
    directory(path.join(home,'work'));
    const info = path.join(home,'initial.json');
    if (!fs.existsSync(info)) {
      const versionId = 'v-' + randomUUID().slice(0,12);
      const {digest} = copyProject(project,this.source(versionId));
      atomic(info,{versionId,sourceDigest:digest,projectId,kitId});
    }
    const initial = json(info);
    check(initial.kitId===kitId && initial.projectId===projectId, 'kit_mismatch','请使用最初的 Kit 或另建工程');
    this.ledger = new Ledger(path.join(home,'project.sqlite'),initial);
    const state=this.status();
    this.version(state.versionId);
    this.#inspect(state);
  }
  close() {
    this.#abort.abort();
    this.ledger.close();
    fs.rmSync(this.#scratch,{recursive:true,force:true});
  }
  status() { return this.ledger.call(internal,{kind:'status'}); }
  #inspect(state) {
    // An Agent adoption never writes the creator's directory. Compare that
    // directory only to the bytes originally opened or last imported.
    try {
      const original=manifest(this.source(state.importedVersion));
      const current=manifest(this.project);
      const externalChanges=difference(original.files,current.files);
      this.#external={dirty:externalChanges.length>0,externalChanges,externalDigest:current.digest};
    } catch(error) {
      this.#external={dirty:true,importError:error.message};
    }
  }
  source(id) {
    check(safeId(id),'invalid_version');
    return path.join(this.home,'versions',id);
  }
  version(versionId) {
    const record = this.ledger.call(internal,{kind:'version',versionId});
    check(manifest(this.source(versionId)).digest===record.sourceDigest,'changed_version');
    return record;
  }
  workspace(batchId) {
    check(safeId(batchId),'invalid_batch');
    return path.join(this.home,'work',batchId);
  }
  evidence(item) {
    check(item.evidence?.digest && /^[a-f0-9]{64}$/.test(item.evidence.digest),'missing_evidence');
    const file = path.join(this.home,'archives',item.evidence.digest+'.godotrecord');
    check(fs.existsSync(file) && hash(fs.readFileSync(file)) === item.evidence.digest,'missing_evidence');
    return file;
  }
  async player(versionId, previewBase) {
    const record = this.version(versionId);
    if (!this.#renders.has(versionId)) {
      const task = (async()=>{
        const dir = fs.mkdtempSync(path.join(this.#scratch,'runner-'));
        const build = await preparePlayer({dir,source:this.source(versionId),site:this.site,previewBase,signal:this.#abort.signal});
        const expected = record.report?.build;
        check(!expected || ['buildKey','artifactId','releaseId'].every(k=>build[k]===expected[k]),'stale_build');
        this.version(versionId);
        atomic(path.join(this.home,'builds',versionId+'.json'), build);
        return {dir:path.join(dir,'web'),build};
      })().catch(error=>{ this.#renders.delete(versionId); throw error; });
      this.#renders.set(versionId,task);
    }
    return this.#renders.get(versionId);
  }
  async upload(file, notes, digest) {
    check(Array.isArray(notes) && notes.length && notes.length<=512,'invalid_notes');
    const saved = await validateEvidence(file,notes,this.projectId,(feedbackId,revisionId)=>
      this.ledger.call(internal,{kind:'show',feedbackId,revisionId}),id=>{
        this.version(id);
        return json(path.join(this.home,'builds',id+'.json'));
      });
    if (!saved.length) return {saved:[]};
    const dest = this.evidencePath(digest);
    if (!fs.existsSync(dest)) fs.linkSync(file,dest);
    const fd = fs.openSync(path.dirname(dest),'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    for (const note of saved) {
      const captureEpoch=notes[0].captureEpoch;
      const opId = 'evidence:' + digest + ':' + note.revisionId + ':' + captureEpoch;
      this.ledger.call(internal,{kind:'evidence',opId,digest,...note,captureEpoch});
    }
    return {saved:saved.map(x=>x.noteId)};
  }
  evidencePath(digest) {
    check(/^[a-f0-9]{64}$/.test(digest),'invalid_digest');
    return path.join(this.home,'archives',digest+'.godotrecord');
  }
  #agentWork(principal, q) {
    const state = this.status(), b = state.batch;
    check(b && principal.actor===b.actor && q.batchId===b.batchId && b.epoch===q.epoch,'stale_lease');
    return b;
  }
  async #verify(principal,q,auth) {
    const receipt=this.ledger.call(principal,q,{begin:true});
    if (receipt.replayed) return receipt;
    const importing=q.kind==='import';
    const state=this.status();
    const checkLease=()=>{
      auth();
      if (!importing) return this.#agentWork(principal,q);
      const current=this.status();
      check(!current.batch && !current.proposal && q.generation===current.generation,'stale_base');
    };
    const targetVersion='v-'+randomUUID().slice(0,12);
    const source=this.source(targetVersion);
    try {
      const batch=checkLease();
      const members=(batch?.members??[]).map(m=>this.ledger.call(internal,{kind:'show',feedbackId:m.feedbackId}));
      const base=this.source(state.versionId);
      const approved=this.version(state.versionId);
      const copied=copyProject(importing?this.project:this.workspace(batch.batchId),source,importing?q.externalDigest:undefined);
      check(copied.digest!==approved.sourceDigest,'no_change','没有工程变更');
      const report=await verifyProject({source,base,site:this.site,scratchRoot:this.#scratch,dir:directory(path.join(this.home,'jobs',targetVersion)),
        members,plan:importing?{items:[]}:q.plan,evidence:item=>this.evidence(item),
        signal:this.#abort.signal,baseVersion:state.versionId,checkLease});
      const action={kind:q.kind,generation:state.generation,targetVersion,sourceDigest:copied.digest,report};
      if (!importing) Object.assign(action,{verificationId:randomUUID(),batchId:batch.batchId,epoch:batch.epoch,targetActor:principal.actor});
      checkLease();
      return this.ledger.call(principal,q,{action});
    } catch(error) {
      // Only discard the service-owned failed candidate. The writer's workspace stays intact.
      if (error.code!=='EEXIST') fs.rmSync(source,{recursive:true,force:true});
      if (this.#abort.signal.aborted) throw error;
      return this.ledger.call(principal,q,{error});
    }
  }
  async call(principal, q, auth=()=>{}) {
    auth();
    check(q && typeof q.kind==='string' && (!q.projectId || q.projectId===this.projectId),'wrong_project');
    const agent = principal.role==='agent';
    const act = message => this.ledger.call(principal,message);
    if (q.kind==='verify' || q.kind==='import') {
      check(agent===(q.kind==='verify'),'forbidden');
      return this.#verify(principal,q,auth);
    }
    if (q.kind==='export') check(!agent && safeId(q.opId),'forbidden');
    if (q.opId && ['adopt','submit','rollback','export'].includes(q.kind)) {
      const receipt=act({kind:'operation',opId:q.opId});
      if (receipt.outcome!=='unknown') {
        if (q.kind==='export') {
          const saved=this.ledger.call(principal,q,{begin:true});
          return {...saved.applied,replayed:true};
        }
        return act(q);
      }
    }
    if (q.kind==='events') {
      const until = Date.now()+Math.min(Number(q.timeout)||0,30)*1000;
      for (;;) {
        auth();
        const page = act(q);
        if (page.events.length || Date.now()>=until) return page;
        await sleep(200,undefined,{signal:this.#abort.signal});
      }
    }
    if (q.kind==='status') {
      const state=act(q);
      if (q.inspect) this.#inspect(state);
      return {...state,...this.#external,changedFiles:state.proposal?.report.changedFiles??[],
        projectPath:this.project,cli:this.cli,kitId:this.kitId,
        ...(agent && state.batch?.actor===principal.actor && {workspace:this.workspace(state.batch.batchId)})};
    }
    if (q.kind==='inspect' || q.kind==='replay' || q.kind==='clip') {
      const selection={kind:'show',feedbackId:q.feedbackId,revisionId:q.revisionId};
      const item = act(selection);
      const file = this.evidence(item);
      let response;
      if (q.kind==='inspect') response=await evidenceFrame(file,item);
      else if (q.kind==='replay') {
        const {ok,through} = await runTool(this.home,['verify',file],this.#abort.signal);
        response={ok,through};
      } else {
        check(agent, 'forbidden');
        const dir=fs.mkdtempSync(path.join(this.#scratch,'clip-'));
        const name = path.join(dir,'feedback.godotrecord');
        const clip = await derive(file,item,name,q.targetStep??item.anchor.step,this.#abort.signal);
        response={file:name,through:clip.verifiedThrough,sourceDigest:item.evidence.digest,timelineSha256:clip.timelineSha256};
      }
      auth();
      check(act(selection).revisionId===item.revisionId,'stale_feedback');
      return response;
    }
    if (q.kind==='export') {
      const { versionId,generation } = q;
      const state = this.status();
      check(state.versions.some(v=>v.versionId===versionId && v.generation===generation),'stale_base');
      const version = this.version(versionId);
      const result = deliver({home:this.home,project:this.project,source:this.source(versionId),request:q,
        identity:{projectId:this.projectId,historyId:state.historyId,sourceDigest:version.sourceDigest,kitId:this.kitId}});
      this.ledger.call(principal,q,{action:{kind:'exported',versionId,generation,destination:result.path}});
      fs.rmSync(path.join(this.home,'exports',hash(q.opId)),{force:true});
      return result;
    }
    if (q.kind==='submit' || q.kind==='adopt') {
      const state = this.status();
      if (state.proposal) this.version(state.proposal.targetVersion);
      if (q.kind==='submit' && state.batch && agent) {
        this.#agentWork(principal,q);
        const verified = this.ledger.call(internal,{kind:'verification',verificationId:q.verificationId});
        this.version(verified.targetVersion);
        check(manifest(this.workspace(q.batchId)).digest===verified.sourceDigest,'changed_source','工作目录已变化，请重新验证');
      }
    }
    if (q.kind==='rollback') this.version(q.targetVersion);
    const result=act(q);
    if (q.kind==='adopt' && !result.replayed) this.#inspect(this.status());
    if (q.kind==='claim' && result.stillCurrent) {
      const {batchId,versionId}=result.applied;
      const workspace=this.workspace(batchId);
      if (!fs.existsSync(workspace)) {
        const tmp=fs.mkdtempSync(path.join(this.home,'work','.preparing-'));
        try {
          copyProject(this.source(versionId),path.join(tmp,'project'),this.version(versionId).sourceDigest);
          fs.renameSync(path.join(tmp,'project'),workspace);
        } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
      }
      return {...result,workspace};
    }
    return result;
  }
}
