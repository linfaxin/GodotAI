// One database per project. No file access, child processes, or awaits in a
// transaction. The caller authenticates each request, including polling reads.
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { captureIdentity, sameCapture } from './capture.mjs';

const READS = {
  status: ['agent', 'creator', 'service'], list: ['agent', 'creator', 'service'],
  show: ['agent', 'creator', 'service'], operation: ['agent', 'creator', 'service'],
  version: ['creator', 'service'],
  history: ['creator', 'service'], verification: ['service'],
};
const ROLES = {
  creator: ['add', 'edit', 'withdraw', 'restore', 'rate', 'adopt', 'reject', 'park', 'rollback', 'resolve'],
  agent: ['claim', 'renew', 'release', 'clarify', 'submit'],
  service: ['capture', 'verify', 'revoke', 'evidence', 'exported', 'import'],
};
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const validDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const json = JSON.stringify;
const decode = row => row && JSON.parse(row.data);
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,191}$/.test(value);
const uuid = value => typeof value === 'string' && UUID.test(value);
const integer = n => Number.isSafeInteger(n) && n >= 0;
const nonempty = s => typeof s === 'string' && s.trim() && s.length <= 2048;

class RequestError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    if (detail) this.detail = detail;
  }
}
function check(condition, code = 'invalid', message = 'Invalid Studio request', detail) {
  if (!condition) throw new RequestError(code, message, detail);
}
function digest(value) {
  const sorted = json(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  return createHash('sha256').update(sorted).digest('hex');
}
function target(anchor, requiredFrame = false) {
  check(anchor && validId(anchor.recordingId) && validId(anchor.runId)
    && integer(anchor.captureId) && integer(anchor.step)
    && typeof anchor.timeline === 'string' && !!anchor.timeline && anchor.timeline.length <= 256
    && (!requiredFrame && anchor.frameId == null || validId(anchor.frameId)),
  'invalid_anchor', 'Expected recording, run, capture, timeline, step and a valid frame reference');
}
function impact(project) {
  const { batch, proposal } = project;
  if (batch) return { batchId: batch.batchId, epoch: batch.epoch };
  if (proposal) return { proposalId: proposal.proposalId, reviewSeq: proposal.reviewSeq };
  return null;
}
function member({ feedbackId, revisionId, head }) {
  return { feedbackId, revisionId, head };
}

const schema = `
  CREATE TABLE IF NOT EXISTS project (singleton INTEGER PRIMARY KEY CHECK(singleton=1), data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS versions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS accepted (generation INTEGER PRIMARY KEY, version TEXT NOT NULL REFERENCES versions(id), data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS feedback (number INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS revisions (id TEXT PRIMARY KEY, feedback TEXT NOT NULL REFERENCES feedback(id),
    rev INTEGER NOT NULL, note TEXT UNIQUE, data TEXT NOT NULL, UNIQUE(feedback,rev));
  CREATE TABLE IF NOT EXISTS evidence (revision TEXT REFERENCES revisions(id), digest TEXT, through_step INTEGER,
    data TEXT NOT NULL, PRIMARY KEY(revision));
  CREATE TABLE IF NOT EXISTS captures (id TEXT PRIMARY KEY, data TEXT NOT NULL, active INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS verifications (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, data TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS receipts (actor TEXT, id TEXT, digest TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(actor,id));
`;

export class Ledger {
  // Run under the existing service lock, before the normal writable open or recovery.
  static checkResume(file, initial, historyId) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const p = decode(db.prepare('SELECT data FROM project WHERE singleton=1').get());
      const base = decode(db.prepare('SELECT data FROM versions WHERE id=?').get(initial.versionId));
      check(p && p.projectId === initial.projectId && uuid(historyId) && p.historyId === historyId
        && base && base.sourceDigest === initial.sourceDigest && base.parent === null,
        'unknown_history', '工程历史与原始记录不匹配，请恢复原文件。');
    } finally { db.close(); }
  }

  #db;
  #views = new Map();
  #clock;
  #lease;
  constructor(file, { projectId, versionId, sourceDigest, generation = 1, recover = true,
    clock = Date.now, leaseMs = 15 * 60_000 }) {
    check(validId(projectId) && validId(versionId) && validDigest(sourceDigest) && integer(generation)
      && integer(leaseMs) && leaseMs > 0, 'invalid_project', 'Invalid project, base version or source digest');
    this.#clock = clock;
    this.#lease = leaseMs;
    this.#db = new DatabaseSync(file);
    try {
      this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;');
      this.#db.exec(schema);
      this.#transaction(() => {
        const p = this.#project();
        if (!p) {
          const initial = { versionId, sourceDigest, parent: null };
          this.#run('INSERT INTO versions VALUES (?,?)', versionId, json(initial));
          this.#run('INSERT INTO accepted VALUES (?,?,?)', generation, versionId, json({ generation, versionId, sourceDigest }));
          this.#run('INSERT INTO project VALUES (1,?)', json({ projectId, historyId: randomUUID(), versionId, generation,
            epoch: 0, batch: null, proposal: null, cursor: 0, importedVersion: versionId }));
        } else {
          check(projectId === p.projectId, 'wrong_project', 'This ledger belongs to a different project');
          if (recover) {
            this.#run('UPDATE captures SET active=0 WHERE active=1');
            this.#run("UPDATE receipts SET data=json_set(data,'$.pending',0,'$.rejected',json(?)) WHERE json_extract(data,'$.pending')=1",
              json({code:'interrupted',message:'验证被中断，请核对工程后重新验证'}));
          }
          if (recover && p.batch) {
            this.#release(p, 'restart');
            this.#save(p);
          }
        }
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() { this.#views.clear(); this.#db.close(); }
  #run(sql, ...args) { return this.#db.prepare(sql).run(...args); }
  #one(sql, ...args) { return this.#db.prepare(sql).get(...args); }
  #all(sql, ...args) { return this.#db.prepare(sql).all(...args); }
  #project() { return decode(this.#one('SELECT data FROM project')); }
  #save(p) { ++p.cursor; this.#run('UPDATE project SET data=?', json(p)); }
  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.#db.exec('COMMIT');
      return value;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }
  // Only the local service can supply the result of a build or file operation.
  // Record it against the caller's original request in the same transaction as the change.
  call({ actor, role }, q, completion) {
    check(validId(actor) && Object.hasOwn(ROLES, role) && q && typeof q.kind === 'string', 'forbidden', 'Expected an authenticated request');
    const read = Object.hasOwn(READS, q.kind);
    check(completion ? (role === 'agent' ? q.kind === 'verify' :
      role === 'creator' && ['import','export','authorize'].includes(q.kind)) :
      read ? READS[q.kind].includes(role) : ROLES[role].includes(q.kind),
      'forbidden', 'This role cannot perform that operation');
    if (!read || q.kind === 'operation') check(validId(q.opId), 'invalid_op', 'A stable opId is required');
    const result = this.#transaction(() => {
      const p = this.#project();
      check(q.projectId === undefined || q.projectId === p.projectId, 'wrong_project', 'Check the active project');
      if (p.batch && p.batch.expiresAt <= this.#clock()) {
        this.#release(p, 'expired');
        this.#save(p);
      }
      if (read && q.kind !== 'operation') return this.#read(p, actor, role, q);
      const previous = this.#one('SELECT digest,data FROM receipts WHERE actor=? AND id=?', actor, q.opId);
      const key = read ? null : digest(q);
      if (previous) {
        const receipt = decode(previous);
        check(receipt.role === role, 'forbidden', 'Receipt not available to this role');
        check(read || key === previous.digest, 'op_conflict', 'Operation ID already used for a different request');
        // Reserve even a temporarily busy operation key. Retrying exactly the
        // same command may now succeed, but changing the payload cannot.
        if (read || (receipt.pending ? completion?.begin : receipt.rejected?.code !== 'busy'))
          return this.#reply(p, q.opId, receipt, true);
      }
      if (read) return { opId: q.opId, outcome: 'unknown', stillCurrent: false };
      if (completion?.begin) {
        if (q.kind==='verify' && p.batch?.actor===actor && p.batch.batchId===q.batchId && p.batch.epoch===q.epoch) {
          check(!p.batch.verifying, 'busy', '这一批正在验证，请等待结果。');
          p.batch.verifying = q.opId;
          delete p.batch.verificationId;
          this.#save(p);
        }
        this.#run('INSERT OR REPLACE INTO receipts VALUES (?,?,?,?)', actor, q.opId, key, json({role,kind:q.kind,pending:true}));
        return {outcome:'pending',opId:q.opId,replayed:false};
      }
      if (q.kind==='verify' && p.batch?.verifying===q.opId && p.batch.actor===actor) {
        delete p.batch.verifying;
        this.#save(p);
      }
      // A failed domain check leaves no partial state but its terminal result
      // must survive reconnect. Infrastructure failures roll back the whole tx.
      this.#db.exec('SAVEPOINT operation');
      let receipt;
      try {
        if (completion?.error) {
          const {code,message,detail}=completion.error;
          throw new RequestError(code ?? 'verification_failed',message,detail);
        }
        const applied = this.#write(p, actor, completion?.action ?? q);
        this.#save(p);
        receipt = { role, kind: q.kind, applied };
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        this.#db.exec('ROLLBACK TO operation');
        receipt = { role, kind: q.kind, rejected: { code: error.code, message: error.message, detail: error.detail } };
      }
      this.#db.exec('RELEASE operation');
      if (previous) this.#run('UPDATE receipts SET data=? WHERE actor=? AND id=?', json(receipt), actor, q.opId);
      else this.#run('INSERT INTO receipts VALUES (?,?,?,?)', actor, q.opId, key, json(receipt));
      return this.#reply(p, q.opId, receipt, false);
    });
    if (result.rejected && q.kind !== 'operation') {
      const { code, message, detail } = result.rejected;
      throw Object.assign(new RequestError(code, message, detail), { replayed: result.replayed });
    }
    return result;
  }

  #reply(p, opId, receipt, replayed) {
    if (receipt.pending) return {opId,outcome:'pending',replayed};
    const { kind, applied, rejected } = receipt;
    if (rejected) return { opId, outcome: rejected.code === 'busy' ? 'busy' : 'rejected', rejected, replayed, stillCurrent: false };
    let stillCurrent = true, current;
    if (kind === 'capture') {
      const grant = this.#one('SELECT data,active FROM captures WHERE id=?', applied.recordingId);
      const same = grant && decode(grant).captureEpoch === applied.captureEpoch;
      return { projectId: p.projectId, opId, outcome: 'applied', replayed, applied,
        stillCurrent: !!(same && grant.active), recoverable: !!(same && !grant.active) };
    }
    if (applied.feedbackId && applied.head) {
      current = this.#item(p, applied.feedbackId);
      stillCurrent = current.head === applied.head && isDeepStrictEqual(current.impact, applied.impact);
      if (receipt.role === 'agent' && current.status === 'withdrawn') {
        // Replaying an earlier clarification cannot bypass current read restrictions.
        return { projectId: p.projectId, opId, outcome: 'applied', replayed, stillCurrent: false,
          applied: member(applied), current: { ...member(current), status: current.status } };
      }
    } else if (['claim', 'renew', 'verify'].includes(kind)) {
      stillCurrent = p.batch?.batchId === applied.batchId && p.batch.epoch === applied.epoch
        && (kind !== 'verify' || p.batch.verificationId === applied.verificationId);
    } else if (['submit', 'rate', 'import'].includes(kind)) {
      stillCurrent = p.proposal?.proposalId === applied.proposalId && p.proposal.reviewSeq === applied.reviewSeq;
    } else if (['adopt', 'rollback'].includes(kind)) {
      stillCurrent = p.generation === applied.generation;
    } else if (kind === 'evidence') {
      current = this.#item(p, applied.feedbackId);
      stillCurrent = current.noteId === applied.noteId && current.status !== 'withdrawn';
    }
    return { projectId: p.projectId, opId, outcome: 'applied', replayed, stillCurrent, applied, ...(current && { current }) };
  }

  #item(p, id) {
    check(uuid(id), 'invalid_id', 'Expected feedback UUID');
    const row = this.#one('SELECT number,data FROM feedback WHERE id=?', id);
    check(row, 'not_found', 'Feedback not found');
    return this.#view(p, row);
  }
  #view(p, row) {
    const item = decode(row);
    const current = item.status === 'claimed' || item.status === 'review';
    return { ...item, number: row.number, impact: current ? impact(p) : null,
      ...(item.status === 'review' && { rating: p.proposal.ratings[item.feedbackId] ?? null }) };
  }
  #version(versionId) {
    check(validId(versionId), 'invalid_version', 'Expected version identifier');
    const result = decode(this.#one('SELECT data FROM versions WHERE id=?', versionId));
    check(result, 'version_not_found', 'Unknown version in this project');
    return result;
  }
  #read(p, actor, role, q) {
    const { projectId, versionId, generation, historyId, cursor, batch, proposal } = p;
    switch (q.kind) {
      case 'status':
        return { projectId, historyId, versionId, generation, cursor, batch, proposal, importedVersion:p.importedVersion,
          versions: this.#all('SELECT data FROM accepted ORDER BY generation').map(decode) };
      case 'list': {
        const items = this.#all('SELECT number,data FROM feedback ORDER BY number').map(row => this.#view(p, row))
          .filter(item => (!q.open || item.status === 'open') && (role !== 'agent' || item.status !== 'withdrawn'));
        // One read transaction, one compact view per agent. No polling files or page tokens.
        if (role === 'agent') this.#views.set(actor, { versionId, generation,
          members: new Map(items.map(i=>[i.number,member(i)])) });
        return { projectId, historyId, versionId, generation, cursor, items };
      }
      case 'show': {
        const id = q.number === undefined ? q.feedbackId : this.#one('SELECT id FROM feedback WHERE number=?',q.number)?.id;
        check(id, 'not_found', 'Feedback unavailable');
        const item = this.#item(p, id);
        check(role !== 'agent' || item.status !== 'withdrawn', 'not_found', 'Feedback unavailable');
        if (!q.revisionId || q.revisionId === item.revisionId) return item;
        check(role !== 'agent' && uuid(q.revisionId), 'forbidden', 'Historical revision unavailable');
        const old = decode(this.#one('SELECT data FROM revisions WHERE feedback=? AND id=?', q.feedbackId, q.revisionId));
        check(old, 'not_found', 'No such revision');
        return this.#withEvidence(old);
      }
      case 'version': return this.#version(q.versionId);
      case 'verification': {
        check(validId(q.verificationId));
        const verified = decode(this.#one('SELECT data FROM verifications WHERE id=?', q.verificationId));
        check(verified, 'not_found', 'No such verification');
        return verified;
      }
      case 'history':
        if (q.feedbackId !== undefined) {
          check(uuid(q.feedbackId), 'invalid_id', 'Expected feedback UUID');
          const revisions = this.#all('SELECT data FROM revisions WHERE feedback=? ORDER BY rev', q.feedbackId).map(decode);
          // A revision can be reviewed more than once. lastReview can predate the current text.
          const reviews = this.#all(`SELECT m.value->>'revisionId' AS revisionId,
            p.data->>'targetVersion' AS targetVersion, p.data->>'decision' AS decision,
            json_extract(p.data, '$.ratings."' || (m.value->>'feedbackId') || '"') AS rating,
            json_extract(p.data, '$.notes."' || (m.value->>'feedbackId') || '"') AS note
            FROM proposals p, json_each(p.data, '$.members') m
            WHERE m.value->>'feedbackId'=? ORDER BY p.rowid`, q.feedbackId);
          return { revisions:revisions.map(r=>this.#withEvidence(r)), reviews };
        }
        return { versions: this.#all('SELECT data FROM accepted ORDER BY generation').map(decode),
          proposals: this.#all('SELECT data FROM proposals ORDER BY rowid').map(decode) };
    }
  }

  #write(p, actor, q) {
    switch (q.kind) {
      case 'add':
      case 'edit':
      case 'withdraw':
      case 'restore':
      case 'resolve':
        return this.#feedback(p, q);
      case 'capture': return this.#capture(p, q);
      case 'evidence': return this.#evidence(p, q);
      case 'claim': return this.#claim(p, actor, q);
      case 'renew':
      case 'release':
      case 'clarify':
      case 'verify':
      case 'submit':
        return this.#work(p, actor, q);
      case 'import':
        check(q.generation === p.generation, 'stale_base', 'Read the current generation');
        this.#available(p);
        this.#registerVersion(p, q);
        return this.#propose(p, { targetVersion: q.targetVersion, sourceDigest: q.sourceDigest, report: q.report });
      case 'rate':
      case 'adopt':
      case 'reject':
      case 'park':
        return this.#decide(p, q);
      case 'rollback': return this.#rollback(p, q);
      case 'authorize':
        if (q.allowed) return {actor:q.targetActor,allowed:true};
        // Revocation also relinquishes the active writer.
      case 'revoke': {
        check(validId(q.targetActor));
        this.#views.delete(q.targetActor);
        if (p.batch?.actor === q.targetActor) this.#release(p, 'revoked');
        return { actor: q.targetActor, allowed:false };
      }
      case 'exported':
        check(integer(q.generation) && validId(q.versionId)
          && this.#one('SELECT generation FROM accepted WHERE generation=? AND version=?', q.generation, q.versionId),
        'version_not_found', 'Export must refer to an accepted version');
        return { generation: q.generation, versionId: q.versionId, path:q.destination };

    }
  }

  #store(p, item, status, revision = false) {
    const { number, impact: _, rating, ...data } = item;
    data.status = status;
    data.head = randomUUID();
    if (number) this.#run('UPDATE feedback SET data=? WHERE id=?', json(data), item.feedbackId);
    else this.#run('INSERT INTO feedback(id,data) VALUES (?,?)', item.feedbackId, json(data));
    if (revision) {
      // Only the revision that created a note owns it. Text edits refer to that same note.
      const note = data.noteRevisionId === data.revisionId ? data.noteId : null;
      check(uuid(data.revisionId) && (!note || uuid(note)));
      check(!this.#one('SELECT id FROM revisions WHERE id=? OR note=?', data.revisionId, note),
        'id_conflict', 'Revision or note ID already in use');
      this.#run('INSERT INTO revisions VALUES (?,?,?,?,?)', data.revisionId, data.feedbackId, data.rev, note, json(data));
    }
    return this.#item(p, data.feedbackId);
  }

  #feedback(p, q) {
    const { feedbackId, kind } = q;
    check(uuid(feedbackId), 'invalid_id', 'Expected feedback UUID');
    let item;
    if (kind === 'add') {
      check(!this.#one('SELECT id FROM feedback WHERE id=?', feedbackId), 'id_conflict', 'Feedback ID already in use');
      this.#version(q.sourceVersion);
      item = { feedbackId, sourceVersion: q.sourceVersion, rev: 0 };
    } else {
      item = this.#item(p, feedbackId);
      check(item.head === q.head && (q.rev === undefined || item.rev === q.rev)
        && (q.status === undefined || item.status === q.status), 'stale_feedback', 'Feedback changed. Re-read before retrying.', member(item));
      check(isDeepStrictEqual(item.impact, q.impact), 'impact_changed', 'Confirm the affected batch or proposal', { impact: item.impact });
      if (kind === 'restore') {
        check(['withdrawn', 'parked', 'resolved', 'recheck'].includes(item.status), 'invalid_status', 'Item cannot be restored');
        return this.#store(p, item, 'open');
      }
      if (kind === 'resolve') {
        check(item.status === 'open' && q.generation === p.generation, 'stale_base', 'Confirm current accepted generation');
        return this.#store(p, item, 'resolved');
      }
      check(item.status !== 'withdrawn', 'invalid_status', 'Restore withdrawn feedback first');
      if (item.impact) {
        this.#release(p, 'invalidated');
        item = this.#item(p, feedbackId);
      }
      if (kind === 'withdraw') {
        return this.#store(p, item, 'withdrawn');
      }
    }
    check(nonempty(q.text), 'invalid_text', 'Expected 1–2048 characters of feedback');
    const anchor = q.anchor ?? null, noteId = q.noteId ?? null;
    if (anchor !== null) {
      target(anchor);
      check(uuid(noteId) && (anchor.versionId === undefined || anchor.versionId === item.sourceVersion)
        && (anchor.projectId === undefined || anchor.projectId === p.projectId), 'invalid_anchor', 'Expected the selected version and a new note ID');
    } else check(noteId === null, 'invalid_anchor', 'A global suggestion cannot have a note ID');
    const keep = anchor && item.anchor && sameCapture(anchor, item.anchor)
      && anchor.timeline === item.anchor.timeline && anchor.step === item.anchor.step
      && (!anchor.frameId || anchor.frameId === (item.evidence?.anchor.frameId ?? item.anchor.frameId));
    // A separate note can reuse a verified frame, never a client-supplied archive.
    let evidence = null;
    if (!keep && anchor?.source) {
      const { revisionId, feedbackId } = anchor.source;
      check(uuid(revisionId) && uuid(feedbackId), 'invalid_anchor');
      const ref = decode(this.#one('SELECT data FROM revisions WHERE id=? AND feedback=?',revisionId,feedbackId));
      evidence = ref && this.#withEvidence(ref).evidence;
      check(evidence && sameCapture(anchor, evidence.anchor)
        && anchor.timeline === evidence.anchor.timeline && anchor.step === evidence.anchor.step
        && anchor.frameId === evidence.anchor.frameId, 'invalid_anchor', 'Expected the original verified frame');
    }
    const { question, ...prior } = item;
    return this.#store(p, { ...prior, rev: item.rev + 1, revisionId: q.revisionId,
      text: q.text, ...(keep ? {} : { anchor, noteId, noteRevisionId: noteId ? q.revisionId : null, evidence })
    }, 'open', true);
  }

  #capture(p, q) {
    check(p.projectId === q.projectId && validId(q.recordingId) && validId(q.runId) && integer(q.captureId)
      && integer(q.through) && ['live', 'recovery'].includes(q.mode), 'invalid_capture', 'Invalid recording identity');
    this.#version(q.versionId);
    const old = this.#one('SELECT data,active FROM captures WHERE id=?', q.recordingId);
    const previous = decode(old);
    if (old) {
      check(q.mode === 'recovery' && sameCapture(previous, q), 'stale_capture', 'An existing recording cannot be started again');
      if (q.after !== undefined) {
        const extend = previous.mode === 'recovery' && q.through > previous.through;
        check((!old.active || extend) && q.after === previous.captureEpoch, 'stale_capture', 'Recovery already claimed');
      }
    } else check(q.after === undefined, 'stale_capture', 'Unknown recovery epoch');
    const grant = { ...captureIdentity(q), mode: q.mode, through: q.through, captureEpoch: (previous?.captureEpoch ?? 0) + 1 };
    this.#run('INSERT INTO captures VALUES (?,?,1) ON CONFLICT(id) DO UPDATE SET data=excluded.data,active=1',
      q.recordingId, json(grant));
    return grant;
  }

  #receipt(revisionId) {
    return decode(this.#one('SELECT data FROM evidence WHERE revision=?',revisionId)) ?? null;
  }
  #withEvidence(revision) {
    return { ...revision, evidence: this.#receipt(revision.noteRevisionId ?? null) ?? revision.evidence };
  }
  hasCapture(versionId) {
    return !!this.#one("SELECT 1 FROM captures WHERE data->>'$.versionId'=? LIMIT 1",versionId);
  }
  // Only the service may resolve this reference, then check the frame on disk.
  covering(anchor) {
    target(anchor);
    return decode(this.#one(`SELECT data FROM evidence WHERE through_step>=?
      AND data->>'$.anchor.recordingId'=? AND data->>'$.anchor.timeline'=?
      ORDER BY through_step,rowid LIMIT 1`,anchor.step,anchor.recordingId,anchor.timeline));
  }
  #evidence(p, q) {
    const { feedbackId, revisionId, noteId, anchor, digest: file } = q;
    const item = this.#item(p, feedbackId);
    check(uuid(revisionId) && uuid(noteId) && validDigest(file), 'invalid_evidence', 'Missing revision, note or digest');
    target(anchor, true);
    const source = decode(this.#one('SELECT data FROM revisions WHERE id=? AND feedback=? AND note=?', revisionId, feedbackId, noteId));
    const through = q.through ?? anchor.step;
    const reused = q.reuseFrom && this.#receipt(q.reuseFrom);
    const grant = reused ?? decode(this.#one('SELECT data FROM captures WHERE id=? AND active=1', anchor.recordingId));
    if (q.reuseFrom) {
      check(reused && reused.digest===file && reused.through===through && sameCapture(reused.anchor,anchor)
        && reused.anchor.timeline===anchor.timeline,'evidence_mismatch');
    } else {
      check(grant && grant.captureEpoch === q.captureEpoch && sameCapture(grant, anchor)
        && (grant.mode === 'live' || through <= grant.through), 'stale_capture', 'Reopen this recording on the current page');
    }
    check(source?.anchor && integer(through) && through >= anchor.step && ['recordingId', 'runId', 'captureId', 'timeline', 'step']
      .every(field => source.anchor[field] === anchor[field])
      && (source.anchor.frameId == null || source.anchor.frameId === anchor.frameId)
      && (anchor.projectId === undefined || anchor.projectId === p.projectId)
      && (anchor.versionId === undefined || anchor.versionId === source.sourceVersion),
    'evidence_mismatch', 'Archive does not match this feedback, note and frame');
    const existing = this.#receipt(revisionId) ?? source.evidence;
    if (existing) {
      check(existing.anchor.frameId===anchor.frameId && (file!==existing.digest || existing.through===through),
        'evidence_mismatch','Conflicting evidence for the original position');
      return existing;
    }
    const receipt = { feedbackId, revisionId, noteId, digest: file, through, anchor, captureEpoch: grant.captureEpoch, mode: grant.mode };
    this.#run('INSERT INTO evidence VALUES (?,?,?,?)',revisionId,file,through,json(receipt));
    if (item.noteId===noteId) {
      // Delivery changes neither the revision nor the active batch.
      this.#run("UPDATE feedback SET data=json_set(data,'$.evidence',json(?)) WHERE id=?",json(receipt),feedbackId);
    }
    return receipt;
  }

  #available(p) {
    check(!p.batch && !p.proposal, 'busy', 'A batch or a proposal is active',
      { impact: impact(p), retryAfterMs: p.batch ? Math.max(1, p.batch.expiresAt - this.#clock()) : 5000 });
  }
  #claim(p, actor, q) {
    this.#available(p);
    if (q.numbers) {
      const view = this.#views.get(actor);
      check(view && Array.isArray(q.numbers), 'missing_list', '请先执行 feedback list');
      const members=q.numbers.map(n=>view.members.get(n));
      check(members.every(Boolean),'stale_feedback','请核对反馈编号并重新读取列表');
      q={versionId:view.versionId,generation:view.generation,members};
    }
    check(q.generation === p.generation && q.versionId === p.versionId, 'stale_base', 'Baseline changed',
      { versionId: p.versionId, generation: p.generation });
    check(Array.isArray(q.members) && q.members.length > 0 && q.members.length <= 500 &&
      new Set(q.members.map(m => m?.feedbackId)).size === q.members.length, 'invalid_members', 'Expected 1–500 distinct members');
    const items = q.members.map(m => {
      const item = this.#item(p, m?.feedbackId);
      check(item.status === 'open' && m.head === item.head && m.revisionId === item.revisionId,
        'stale_feedback', 'Member changed. Run feedback list again.', member(item));
      return item;
    });
    const batch = p.batch = { batchId: randomUUID(), actor, epoch: ++p.epoch, generation: p.generation,
      versionId: p.versionId, expiresAt: this.#clock() + this.#lease, members: [] };
    batch.members = items.map(item => ({number:item.number,...member(this.#store(p, item, 'claimed'))}));
    return batch;
  }
  #members(p, slot) {
    return slot.members.map(m => {
      const item = this.#item(p, m.feedbackId);
      check(m.head === item.head && m.revisionId === item.revisionId, 'stale_feedback', 'Member changed', member(item));
      return item;
    });
  }
  #release(p, reason) {
    const slot = p.batch ?? p.proposal;
    if (!slot) return;
    if (p.proposal) {
      this.#finishProposal(p, reason);
      return;
    }
    const items = this.#members(p, slot);
    p.batch = null;
    for (const item of items) this.#store(p, item, 'open');
  }

  #work(p, actor, q) {
    const b = p.batch;
    check(b && (q.kind === 'verify' ? q.targetActor : actor) === b.actor && q.batchId === b.batchId && q.epoch === b.epoch
      && b.expiresAt > this.#clock() && b.generation === p.generation && b.versionId === p.versionId,
    'stale_lease', 'Lost lease. Check the current project and claim a fresh batch.', { impact: impact(p) });
    this.#members(p, b);
    switch (q.kind) {
      case 'renew':
        b.expiresAt = this.#clock() + this.#lease;
        return b;
      case 'release':
        this.#release(p, 'released');
        return { batchId: b.batchId, released: true };
      case 'clarify': {
        check(b.members.some(m => m.feedbackId === q.feedbackId) && nonempty(q.question),
          'invalid_question', 'Expected a batch member and a specific question');
        this.#release(p, 'clarify');
        const item = this.#item(p, q.feedbackId);
        return this.#store(p, { ...item, question: q.question }, 'clarify');
      }
      case 'verify': {
        const { targetActor, verificationId, sourceDigest, targetVersion, report } = q;
        check(validId(verificationId) && !this.#one('SELECT id FROM verifications WHERE id=?', verificationId),
          'id_conflict', 'Choose a fresh verification ID');
        this.#registerVersion(p, q);
        const verified = { verificationId, batchId: b.batchId, epoch: b.epoch, generation: b.generation,
          actor: targetActor, sourceDigest, targetVersion, report, members: b.members };
        this.#run('INSERT INTO verifications VALUES (?,?)', verificationId, json(verified));
        b.verificationId = verificationId;
        return verified;
      }
      case 'submit': {
        check(validId(q.verificationId));
        const verified = decode(this.#one('SELECT data FROM verifications WHERE id=?', q.verificationId));
        check(verified && b.verificationId === q.verificationId && verified.actor === actor && verified.batchId === b.batchId && verified.epoch === b.epoch
          && verified.generation === p.generation && isDeepStrictEqual(verified.members, b.members),
        'stale_verification', 'Run verification for this batch and candidate');
        p.batch = null;
        return this.#propose(p, verified);
      }
    }
  }
  #registerVersion(p, q) {
    const { targetVersion, sourceDigest, report } = q;
    check(validId(targetVersion) && !this.#one('SELECT id FROM versions WHERE id=?', targetVersion),
      'id_conflict', 'Choose a fresh candidate version');
    const members = p.batch?.members ?? [];
    check(validDigest(sourceDigest) && report?.ok === true &&
      (report.baseVersion === undefined || report.baseVersion === p.versionId) &&
      (report.items === undefined || Array.isArray(report.items) && report.items.length === members.length
        && members.every(m => report.items.filter(r => r?.feedbackId === m.feedbackId && r.revisionId === m.revisionId).length === 1)) &&
      (report.sourceDigest === undefined || report.sourceDigest === sourceDigest) &&
      (report.targetVersion === undefined || report.targetVersion === targetVersion),
    'verification_failed', 'A passing trusted report for this exact source and version is required');
    const version = { versionId: targetVersion, parent: p.versionId, sourceDigest, report };
    this.#run('INSERT INTO versions VALUES (?,?)', targetVersion, json(version));
  }

  #propose(p, verified) {
    const { targetVersion, sourceDigest, report } = verified;
    const proposal = p.proposal = { proposalId: randomUUID(), targetVersion, sourceDigest, report,
      verificationId: verified.verificationId ?? null, batchId: verified.batchId ?? null, versionId: p.versionId,
      generation: p.generation, members: [], ratings: {}, notes: {}, reviewSeq: 0 };
    const items = this.#members(p, { members: verified.members ?? [] });
    proposal.members = items.map(item => member(this.#store(p, item, 'review')));
    return proposal;
  }

  #decide(p, q) {
    const slot = p.proposal;
    check(slot && q.proposalId === slot.proposalId && q.reviewSeq === slot.reviewSeq
      && q.generation === p.generation && slot.generation === q.generation && q.targetVersion === slot.targetVersion,
    'stale_review', 'Proposal or evaluation changed. Confirm again.', { impact: impact(p), generation: p.generation });
    const items = this.#members(p, slot);
    if (q.kind === 'rate') {
      check(items.some(item => item.feedbackId === q.feedbackId) && [null, 'yes', 'more'].includes(q.rating)
        && (q.note == null || typeof q.note === 'string' && q.note.length <= 2048), 'invalid_rating', 'Unknown member or rating');
      slot.ratings[q.feedbackId] = q.rating;
      if (q.note?.trim()) slot.notes[q.feedbackId] = q.note;
      else delete slot.notes[q.feedbackId];
      ++slot.reviewSeq;
      return slot;
    }
    const version = this.#version(slot.targetVersion);
    check(version.sourceDigest === slot.sourceDigest && version.parent === p.versionId &&
      version.report?.ok === true && isDeepStrictEqual(version.report, slot.report),
    'verification_failed', 'Proposal no longer matches the verified artifact');
    if (q.kind === 'adopt') {
      check(!slot.report.testChanges?.length || q.acceptTestChanges === true,
        'test_changes_unconfirmed', '请确认本版的回归预期变更。');
      if (!slot.batchId) p.importedVersion = version.versionId;
      this.#accept(p, version, { proposalId: slot.proposalId });
    }
    this.#finishProposal(p, q.kind);
    return { proposalId: slot.proposalId, versionId: p.versionId, generation: p.generation };
  }

  #finishProposal(p, decision) {
    const slot = p.proposal;
    const items = this.#members(p, slot);
    this.#run('INSERT INTO proposals VALUES (?,?)', slot.proposalId, json({ ...slot, decision, time: this.#clock() }));
    p.proposal = null;
    for (const item of items) {
      const rating = slot.ratings[item.feedbackId] ?? null;
      const note = slot.notes[item.feedbackId] ?? null;
      if (rating || note) {
        item.lastReview = { revisionId: item.revisionId, proposalId: slot.proposalId, targetVersion: slot.targetVersion, rating, note, decision };
      }
      if (decision === 'park') this.#store(p, item, 'parked');
      else if (decision === 'adopt' && rating === 'yes') this.#store(p, item, 'resolved');
      // A review changes disposition, not the original text or its evidence.
      else this.#store(p, item, 'open');
    }
  }

  #accept(p, version, origin) {
    const { versionId, sourceDigest } = version;
    p.versionId = versionId;
    const generation = ++p.generation;
    this.#run('INSERT INTO accepted VALUES (?,?,?)', generation, versionId, json({ generation, versionId, sourceDigest, ...origin }));
  }
  #rollback(p, q) {
    const expected = q.generation === p.generation && isDeepStrictEqual(impact(p), q.impact);
    check(expected, 'stale_review', 'Review the current version and active work before rollback',
      { generation: p.generation, impact: impact(p) });
    check(integer(q.targetGeneration) && q.targetGeneration < p.generation && validId(q.targetVersion)
      && this.#one('SELECT generation FROM accepted WHERE generation=? AND version=?', q.targetGeneration, q.targetVersion),
    'version_not_found', 'Choose an earlier accepted version');
    this.#release(p, 'rollback');
    this.#accept(p, this.#version(q.targetVersion), { rollbackFrom: q.generation, targetGeneration: q.targetGeneration });
    // Without a proven dependency graph, conservatively recheck all resolved
    // feedback, never resurrect withdrawn or explicitly parked work.
    for (const row of this.#all("SELECT number,data FROM feedback WHERE json_extract(data,'$.status')='resolved'")) {
      this.#store(p, this.#view(p, row), 'recheck');
    }
    return { versionId: p.versionId, generation: p.generation };
  }
}
