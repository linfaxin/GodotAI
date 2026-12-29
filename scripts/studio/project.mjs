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
const fingerprint = value => hash(JSON.stringify(value, (_,v)=>v && typeof v==='object' && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])) : v));

export class StudioProject {
  #renders = new Map();
  #tasks = new Map();
  #temporary = new Set();
  #abort = new AbortController();
  constructor({ home, site, project, projectId, cli, kitId }) {
    Object.assign(this,{ home, site, project, projectId, cli, kitId });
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
    this.version(this.status().versionId);
  }
  close() {
    this.#abort.abort();
    this.ledger.close();
    for (const dir of this.#temporary) fs.rmSync(dir,{recursive:true,force:true});
  }
  status() { return this.ledger.call(internal,{kind:'status'}); }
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
        const dir = fs.mkdtempSync(path.join(this.home,'runner-'));
        this.#temporary.add(dir);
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
  #job(principal,q) {
    check(safeId(q.opId),'invalid_op');
    const key=hash(JSON.stringify([principal.actor,q.opId]));
    return { key, dir:path.join(this.home,'jobs',key) };
  }
  async #verify(principal,q,auth) {
    const {key,dir} = this.#job(principal,q);
    const request = fingerprint(q);
    const start = path.join(dir,'intent.json');
    const service = {actor:'verify:'+key,role:'service'};
    if (fs.existsSync(start)) {
      check(json(start).request===request,'op_conflict');
      const previous=this.ledger.call(service,{kind:'operation',opId:q.opId});
      if (previous.outcome==='applied') return previous;
      const failure=path.join(dir,'rejection.json');
      if (fs.existsSync(failure)) {
        const rejection=json(failure);
        throw Object.assign(Error(rejection.message),rejection);
      }
      if (this.#tasks.has(key)) return this.#tasks.get(key);
      check(false,'interrupted','前次验证未提交。核对工程后请使用新的操作编号');
    }
    const importing = q.kind==='import';
    const state = this.status();
    const checkLease = ()=>{
      auth();
      if (!importing) return this.#agentWork(principal,q);
      const current = this.status();
      check(!current.batch && !current.proposal && q.generation===current.generation,'stale_base');
    };
    const batch = checkLease();
    const members = (batch?.members??[]).map(m=>this.ledger.call(internal,{kind:'show',feedbackId:m.feedbackId}));
    const base = this.source(state.versionId);
    this.version(state.versionId);
    const targetVersion = 'v-' + randomUUID().slice(0,12);
    const source = this.source(targetVersion);
    const copied = copyProject(importing?this.project:this.workspace(batch.batchId),source);
    check(copied.digest!==manifest(base).digest,'no_change','没有工程变更');
    atomic(start,{request,targetVersion});
    const task = (async()=>{
      const report=await verifyProject({source,base,site:this.site,dir,members,plan:importing?{items:[]}:q.plan,
        evidence:item=>this.evidence(item),signal:this.#abort.signal,baseVersion:state.versionId,checkLease});
      const registration = {kind:q.kind,opId:q.opId,generation:state.generation,targetVersion,sourceDigest:copied.digest,report};
      if (!importing) Object.assign(registration,{verificationId:randomUUID(),batchId:batch.batchId,epoch:batch.epoch,targetActor:principal.actor});
      checkLease();
      return this.ledger.call(service,registration);
    })().catch(error=>{
      atomic(path.join(dir,'rejection.json'),{code:error.code??'verification_failed',message:error.message,detail:error.detail});
      throw error;
    }).finally(()=>this.#tasks.delete(key));
    this.#tasks.set(key,task);
    return task;
  }
  async call(principal, q, auth=()=>{}) {
    auth();
    check(q && typeof q.kind==='string' && (!q.projectId || q.projectId===this.projectId),'wrong_project');
    const agent = principal.role==='agent';
    const act = message => this.ledger.call(principal,message);
    if (q.opId && q.kind!=='operation') {
      const receipt=act({kind:'operation',opId:q.opId});
      const {dir}=this.#job(principal,q);
      if (['verify','import'].includes(q.kind)) check(receipt.outcome==='unknown','op_conflict');
      else {
        check(!fs.existsSync(path.join(dir,'intent.json')),'op_conflict');
        if (receipt.outcome!=='unknown' && q.kind!=='claim') return act(q);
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
      const approved = this.version(state.versionId);
      const source = manifest(this.source(approved.versionId));
      let dirty = true, importError, externalChanges=[];
      try { externalChanges=difference(source.files,manifest(this.project).files); dirty=externalChanges.length>0; } catch(error) { importError=error.message; }
      const changedFiles = state.proposal ? difference(source.files,manifest(this.source(state.proposal.targetVersion)).files) : [];
      return {...state,dirty,externalChanges,importError,changedFiles,projectPath:this.project,cli:this.cli,kitId:this.kitId,
        ...(agent && state.batch?.actor===principal.actor && {workspace:this.workspace(state.batch.batchId)})};
    }
    if (q.kind==='operation') {
      const receipt = act(q);
      if (receipt.outcome!=='unknown') return receipt;
      const {key,dir}=this.#job(principal,q);
      if (!agent) {
        const exportFile=path.join(this.home,'exports',hash(q.opId));
        if (fs.existsSync(exportFile) && json(exportFile).done) return {outcome:'applied',replayed:true,applied:json(exportFile).identity};
      }
      if (!fs.existsSync(path.join(dir,'intent.json'))) return receipt;
      const result=this.ledger.call({actor:'verify:'+key,role:'service'},q);
      if (result.outcome!=='unknown') return result;
      const failure=path.join(dir,'rejection.json');
      if (fs.existsSync(failure)) return {outcome:'rejected',rejected:json(failure)};
      return {...result,outcome:this.#tasks.has(key)?'pending':'interrupted'};
    }
    if (q.kind==='inspect' || q.kind==='replay' || q.kind==='clip') {
      const selection={kind:'show',feedbackId:q.feedbackId,...(!agent && q.revisionId && {revisionId:q.revisionId})};
      const item = act(selection);
      const file = this.evidence(item);
      let response;
      if (q.kind==='inspect') response=await evidenceFrame(file,item);
      else if (q.kind==='replay') {
        const {ok,through} = await runTool(this.home,['verify',file],this.#abort.signal);
        response={ok,through};
      } else {
        check(agent, 'forbidden');
        const name = path.join(directory(path.join(this.home,'clips')), randomUUID()+'.godotrecord');
        const clip = await derive(file,item,name,q.targetStep??item.anchor.step,this.#abort.signal);
        response={file:name,through:clip.verifiedThrough,sourceDigest:item.evidence.digest,timelineSha256:clip.timelineSha256};
      }
      auth();
      check(act(selection).revisionId===item.revisionId,'stale_feedback');
      return response;
    }
    if (q.kind==='export') {
      check(!agent,'forbidden');
      const { versionId,generation } = q;
      const state = this.status();
      check(state.versions.some(v=>v.versionId===versionId && v.generation===generation),'stale_base');
      const version = this.version(versionId);
      const result = deliver({home:this.home,project:this.project,source:this.source(versionId),request:q,
        identity:{projectId:this.projectId,historyId:state.historyId,sourceDigest:version.sourceDigest,kitId:this.kitId}});
      this.ledger.call(internal,{kind:'exported',opId:'export:'+hash(q.opId),versionId,generation});
      return result;
    }
    if (q.kind==='verify' || q.kind==='import') {
      check(agent===(q.kind==='verify'),'forbidden');
      return this.#verify(principal,q,auth);
    }
    if (q.kind==='submit' || q.kind==='adopt') {
      const state = this.status();
      if (state.proposal) this.version(state.proposal.targetVersion);
      if (q.kind==='submit' && state.batch && agent) {
        this.#agentWork(principal,q);
        const verified = this.ledger.call(internal,{kind:'verification',verificationId:q.verificationId});
        this.version(verified.targetVersion);
      }
    }
    if (q.kind==='rollback') this.version(q.targetVersion);
    const result=act(q);
    if (q.kind==='claim' && result.stillCurrent) {
      const {batchId,versionId}=result.applied;
      const workspace=this.workspace(batchId);
      const meta = path.join(this.home,'prepared',batchId+'.json');
      if (!fs.existsSync(meta)) {
        const tmp=fs.mkdtempSync(path.join(this.home,'work','.preparing-'));
        copyProject(this.source(versionId),path.join(tmp,'project'),this.version(versionId).sourceDigest);
        if (!fs.existsSync(workspace)) fs.renameSync(path.join(tmp,'project'),workspace);
        atomic(meta,{batchId});
      }
      return {...result,workspace};
    }
    return result;
  }
}
