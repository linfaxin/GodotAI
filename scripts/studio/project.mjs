import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sameCapture } from './capture.mjs';
import { Ledger } from './ledger.mjs';
import { check, atomic, json, hash, manifest, directory, copyProject, deliver, difference } from './files.mjs';
import { preparePlayer, validateEvidence, evidenceFrame, executionFiles, verifyProject, derive } from './engine.mjs';

export const creator = { actor:'creator', role:'creator' };
const internal = { actor:'service', role:'service' };
const safeId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.:@-]{0,191}$/i.test(value);
export class StudioProject {
  #external = {};
  #scratch;
  #abort = new AbortController();
  constructor({ home, site, project, projectId, cli, kitId, resumeId }) {
    Object.assign(this,{ home, site, project, projectId, cli, kitId });
    const info = path.join(home,'initial.json');
    const database = path.join(home,'project.sqlite');
    if (!resumeId && !fs.existsSync(info)) {
      directory(path.join(home,'versions'));
      const versionId = 'v-' + randomUUID().slice(0,12);
      const {digest} = copyProject(project,this.source(versionId));
      atomic(info,{versionId,sourceDigest:digest,projectId,kitId});
    }
    const initial = json(info);
    check(initial.projectId===projectId,'wrong_project','请使用原工程与原状态目录。');
    check(initial.kitId===kitId,'kit_mismatch','请使用原 Kit。');
    if (resumeId) Ledger.checkResume(database,initial,resumeId);
    // The service holds the project lock. This directory contains only reproducible
    // runs and clip exports, including those left by an interrupted service.
    this.#scratch=path.join(home,'scratch');
    fs.rmSync(this.#scratch,{recursive:true,force:true});
    directory(this.#scratch);
    directory(path.join(home,'archives'));
    this.builds=directory(path.join(home,'builds'));
    directory(path.join(home,'jobs'));
    directory(path.join(home,'work'));
    this.ledger = new Ledger(database,initial);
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
    const file = this.evidencePath(item.evidence.digest);
    check(fs.existsSync(file),'missing_evidence');
    const bytes=fs.readFileSync(file);
    check(hash(bytes)===item.evidence.digest,'missing_evidence');
    return {file,bytes};
  }
  build(versionId,prepared) {
    return this.#versionBuild(this.version(versionId),prepared);
  }
  #versionBuild({versionId,sourceDigest,report},prepared) {
    const file=path.join(this.builds,versionId+'.json');
    const publish=prepared && !fs.existsSync(file);
    check(publish || fs.existsSync(file),'missing_build','原版启动信息缺失，请恢复对应资源。');
    const build=publish?{...prepared,sourceDigest,kitId:this.kitId}:json(file);
    const expected=report?.build;
    check(build.kitId===this.kitId && build.sourceDigest===sourceDigest &&
      /^[a-f0-9]{64}$/.test(build.projectDigest) && build.launch.packs.length===1 &&
      (!expected || ['buildKey','artifactId','releaseId'].every(k=>build.launch[k]===expected[k])),'stale_build');
    if (publish) atomic(file,build);
    return build;
  }
  async player(versionId) {
    this.version(versionId);
    let prepared;
    const file=path.join(this.builds,versionId+'.json');
    if (!fs.existsSync(file)) {
      check(!this.ledger.hasCapture(versionId),'missing_build','原版启动信息缺失，请恢复对应资源。');
      prepared=await preparePlayer({source:this.source(versionId),site:this.site,builds:this.builds,signal:this.#abort.signal});
    }
    const build=this.build(versionId,prepared);
    const runtime=executionFiles(build,this.builds,this.site);
    const pack=runtime.pop(),project=path.join(this.builds,build.projectDigest);
    for (const asset of [pack,{file:project,sha256:build.projectDigest}])
      check(fs.existsSync(asset.file) && hash(fs.readFileSync(asset.file))===asset.sha256,'missing_build','原构建缺失或损坏，请恢复对应资源。');
    return {launch:build.launch,runtime:runtime.map(x=>'/'+x.path),pack,project};
  }
  exportClip(item,output,targetStep,compare) {
    check(item.evidence,'missing_evidence');
    const build=this.build(item.sourceVersion);
    return derive(this.evidence(item).file,item,output,targetStep,this.#abort.signal,build,executionFiles(build,this.builds,this.site),compare);
  }
  async replayFile({feedbackId,revisionId}) {
    const item=this.ledger.call(creator,{kind:'show',feedbackId,revisionId});
    check(item.revisionId===revisionId,'wrong_note');
    const {file,bytes}=this.evidence(item);
    await evidenceFrame(file,item);
    return bytes;
  }
  async reuse(notes) {
    check(Array.isArray(notes) && notes.length<=512,'invalid_notes');
    const groups=new Map(), saved=[];
    for (const {feedbackId,revisionId,noteId} of notes) {
      const item=this.ledger.call(internal,{kind:'show',feedbackId,revisionId});
      check(item.anchor && item.noteId===noteId && item.noteRevisionId===revisionId && item.revisionId===revisionId,'wrong_note');
      if (item.evidence) { saved.push(noteId); continue; }
      if (item.anchor.precision==='selected' && !item.anchor.frameId) continue;
      const ref=this.ledger.covering(item.anchor);
      if (!ref || !sameCapture(ref.anchor,item.anchor)) continue;
      if (!groups.has(ref.digest)) groups.set(ref.digest,{ref,items:[]});
      groups.get(ref.digest).items.push(item);
    }
    for (const {ref,items} of groups.values()) {
      if (!fs.existsSync(this.evidencePath(ref.digest))) continue;
      const {file}=this.evidence({evidence:ref});
      const verified=await validateEvidence(file,items,this.projectId,(id,revisionId)=>
        this.ledger.call(internal,{kind:'show',feedbackId:id,revisionId}),id=>this.build(id),ref);
      for (const note of verified) {
        this.ledger.call(internal,{kind:'evidence',opId:'reuse:'+note.revisionId,reuseFrom:ref.revisionId,
          digest:ref.digest,...note});
        saved.push(note.noteId);
      }
    }
    return {saved};
  }
  async upload(file, notes, digest) {
    check(Array.isArray(notes) && notes.length && notes.length<=512,'invalid_notes');
    const saved = await validateEvidence(file,notes,this.projectId,(feedbackId,revisionId)=>
      this.ledger.call(internal,{kind:'show',feedbackId,revisionId}),id=>this.build(id));
    // A retry may carry a longer prefix. Keep the first receipt and avoid
    // leaving a second unreferenced file after a lost response.
    const pending=saved.filter(({feedbackId,revisionId})=>
      !this.ledger.call(internal,{kind:'show',feedbackId,revisionId}).evidence);
    if (!pending.length) return {saved:saved.map(x=>x.noteId)};
    const dest = this.evidencePath(digest);
    if (!fs.existsSync(dest)) fs.linkSync(file,dest);
    else check(hash(fs.readFileSync(dest))===digest,'missing_evidence');
    const fd = fs.openSync(path.dirname(dest),'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    for (const note of pending) {
      const {captureEpoch}=note;
      const opId = 'evidence:' + digest + ':' + note.revisionId + ':' + captureEpoch;
      this.ledger.call(internal,{kind:'evidence',opId,digest,...note});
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
    const buildFile=path.join(this.builds,targetVersion+'.json');
    let copied, published=false;
    try {
      const batch=checkLease();
      const members=(batch?.members??[]).map(m=>this.ledger.call(internal,{kind:'show',feedbackId:m.feedbackId}));
      const base=this.source(state.versionId);
      const approved=this.version(state.versionId);
      copied=copyProject(importing?this.project:this.workspace(batch.batchId),source,importing?q.externalDigest:undefined);
      check(copied.digest!==approved.sourceDigest,'no_change','没有工程变更');
      const {report,prepared}=await verifyProject({builds:this.builds,source,base,site:this.site,scratchRoot:this.#scratch,dir:directory(path.join(this.home,'jobs',targetVersion)),
        exportClip:(...args)=>this.exportClip(...args),members,plan:importing?{items:[]}:q.plan,evidence:item=>this.evidence(item).file,
        signal:this.#abort.signal,baseVersion:state.versionId,checkLease});
      const action={kind:q.kind,generation:state.generation,targetVersion,sourceDigest:copied.digest,report};
      if (!importing) Object.assign(action,{verificationId:randomUUID(),batchId:batch.batchId,epoch:batch.epoch,targetActor:principal.actor});
      checkLease();
      // The project lock covers this synchronous publication. An interrupted
      // write is never readable without the corresponding ledger version.
      check(!fs.existsSync(buildFile),'id_conflict');
      this.#versionBuild({versionId:targetVersion,sourceDigest:copied.digest,report},prepared);
      published=true;
      return this.ledger.call(principal,q,{action});
    } catch(error) {
      // Only discard the service-owned failed candidate. The writer's workspace stays intact.
      if (published) fs.rmSync(buildFile,{force:true});
      if (copied) fs.rmSync(source,{recursive:true,force:true});
      if (this.#abort.signal.aborted) throw error;
      return this.ledger.call(principal,q,{error});
    }
  }
  async call(principal, q, auth=()=>{}) {
    auth();
    check(q && typeof q.kind==='string' && (!q.projectId || q.projectId===this.projectId),'wrong_project');
    const agent = principal.role==='agent';
    const act = message => this.ledger.call(principal,message);
    if (q.kind==='reuse') { check(!agent,'forbidden'); return this.reuse(q.notes); }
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
      let response;
      if (q.kind==='inspect') response=await evidenceFrame(this.evidence(item).file,item);
      else {
        const replay=q.kind==='replay';
        check(replay || agent,'forbidden');
        check(item.evidence,'missing_evidence');
        const dir=fs.mkdtempSync(path.join(this.#scratch,'clip-'));
        const name=path.join(dir,'feedback.godotrecord');
        try {
          const clip=await this.exportClip(item,name,replay?item.evidence?.through:q.targetStep??item.anchor.step);
          response=replay?{ok:true,through:clip.verifiedThrough}:
            {file:name,first:clip.clip.first,through:clip.verifiedThrough,sourceDigest:item.evidence.digest,timelineSha256:clip.timelineSha256};
        } finally { if (replay) fs.rmSync(dir,{recursive:true,force:true}); }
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
