import { canonicalIdentityJson } from '../identities.js';
import { pckMd5 } from '../pck-index.js';
import {
  PlaytestHeadChangedError, PlaytestWriteConflictError, playtestDigest, type PlaytestArchive, type PlaytestDatabase,
  type PlaytestWriteFence,
} from './archive.js';
import { PlaytestCaptureChangedError, validateCaptureLease, type PlaytestCaptureWriteLease } from './capture-writes.js';
import { PlaytestWriteUnconfirmedError } from './recording.js';

interface Commit { path: string; through: number; state?: string }
interface Owner {
  epoch: number;
  identity: string;
  worker: string;
  generation: number;
  active: number;
  path: string;
  through: number;
  frame: string | null;
  digest: string;
  revision: string | null;
  source_frame: string | null;
  source_digest: string | null;
  expired_epoch: number | null;
  expired_step: number | null;
  ready: number;
}
interface Operation {
  key: string;
  path: string;
  first: number;
  through: number;
  input: unknown;
  initial?: boolean;
  finish?: boolean;
}

const changed = () => new PlaytestCaptureChangedError('The playtest capture has changed');
const identity = (lease: PlaytestCaptureWriteLease) =>
  JSON.stringify([lease.generation, lease.runId, lease.captureId, lease.requestedPath, lease.parent, lease.cut]);
const frameDigest = (frame: unknown) => pckMd5(new TextEncoder().encode(canonicalIdentityJson(frame)));

/**
 * One serialized OPFS writer per open archive. The filename is a fresh instance
 * id on import. Copies never inherit ownership or admit the source's receipts.
 * The browser generation is only a local counter; epoch is allocated by SQLite.
 */
export class PlaytestCaptureLedger {
  private readonly worker = crypto.randomUUID();

  constructor(private readonly db: PlaytestDatabase, private readonly archive: PlaytestArchive,
    private readonly instance: string) {}

  private atomic<T>(operation: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = operation();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back. */ }
      throw error;
    }
  }

  private owner() {
    if (!this.db.one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='capture_owner'")) return;
    return this.db.one('SELECT * FROM capture_owner WHERE id=1 AND instance=?', this.instance) as unknown as Owner | undefined;
  }

  private head(path: string) {
    const row = this.db.one('SELECT through,state FROM paths WHERE id=?', path);
    if (!row || typeof row.through !== 'number') throw new PlaytestHeadChangedError('The recording path no longer exists');
    const through = row.through;
    const target = this.archive.frameTarget(path, through);
    return { through, state: row.state, frame: target.frameId ?? null, revision: this.archive.revision,
      digest: frameDigest(target.frame) };
  }

  /** Inspect only. A competing claim, edit or same-step replacement invalidates this snapshot. */
  baseline(lease: PlaytestCaptureWriteLease, resumeThrough?: number) {
    validateCaptureLease(lease);
    const path = resumeThrough !== undefined ? lease.destination : lease.parent ?? lease.requestedPath;
    if (!path) throw changed();
    const source = resumeThrough === undefined && lease.parent ? this.archive.frameTarget(path, lease.cut) : undefined;
    return { instance: this.instance, path, epoch: this.owner()?.epoch ?? 0, ...this.head(path),
      ...(source && { sourceId: source.frameId ?? null,
        sourceDigest: frameDigest(source.frame) }) };
  }

  /** A live user note changes the archive revision but leaves the recording baseline intact. */
  annotate<T>(write: () => T) {
    const owner = this.owner();
    const trusted = owner?.active && owner.worker === this.worker && owner.revision === this.archive.revision;
    const result = write();
    if (trusted) this.db.exec('UPDATE capture_owner SET revision=? WHERE id=1 AND worker=? AND epoch=?',
      this.archive.revision, this.worker, owner.epoch);
    return result;
  }

  /** After an uncertain write, renewal is separate from the historical receipt read. */
  claim(lease: PlaytestCaptureWriteLease, expected: ReturnType<PlaytestCaptureLedger['baseline']>, resumeThrough?: number) {
    validateCaptureLease(lease);
    return this.atomic(() => {
      const previous = this.owner();
      const resume = resumeThrough !== undefined;
      const head = this.baseline(lease, resumeThrough);
      const path = head.path;
      if (!expected || canonicalIdentityJson(head) !== canonicalIdentityJson(expected))
        throw new PlaytestHeadChangedError('The capture baseline changed before authorization');
      if (resume) {
        if (!previous?.active || previous.epoch !== lease.epoch || previous.identity !== identity(lease)
          || previous.path !== path || !previous.ready || previous.through !== resumeThrough
          || head.through !== resumeThrough || previous.frame !== head.frame || previous.digest !== head.digest
          || previous.revision !== head.revision || head.state !== 'recording')
          throw changed();
      } else {
        if (lease.epoch !== undefined || previous?.worker === this.worker && (previous.active || previous.generation >= lease.generation)
          || previous?.identity === identity(lease) || lease.parent && lease.destination !== undefined)
          throw changed();
        if (lease.parent ? lease.cut > head.through : lease.cut !== head.through || head.state !== 'recording')
          throw new PlaytestHeadChangedError('The capture baseline changed');
      }
      this.db.exec(`CREATE TABLE IF NOT EXISTS capture_owner (
        id INTEGER PRIMARY KEY CHECK(id=1), instance TEXT NOT NULL, epoch INTEGER NOT NULL,
        identity TEXT NOT NULL, worker TEXT NOT NULL, generation INTEGER NOT NULL, active INTEGER NOT NULL,
        path TEXT NOT NULL, through INTEGER NOT NULL, frame TEXT, digest TEXT NOT NULL, revision TEXT, ready INTEGER NOT NULL,
        source_frame TEXT, source_digest TEXT, expired_epoch INTEGER, expired_step INTEGER)`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS capture_receipts (
        instance TEXT NOT NULL, epoch INTEGER NOT NULL, operation TEXT NOT NULL, digest TEXT NOT NULL,
        result TEXT NOT NULL, UNIQUE(instance,epoch,operation))`);
      if (!previous) this.db.exec('DELETE FROM capture_receipts'); // Newly imported copy.
      const epoch = (previous?.epoch ?? 0) + 1;
      if (!Number.isSafeInteger(epoch)) throw changed();
      this.db.exec('INSERT OR REPLACE INTO capture_owner VALUES (1,?,?,?,?,?,1,?,?,?,?,?,?,?,?,?,?)',
        this.instance, epoch, identity(lease), this.worker, lease.generation, path, head.through, head.frame, head.digest, head.revision,
        resume || !lease.parent ? 1 : 0, head.sourceId ?? null, head.sourceDigest ?? null,
        previous?.expired_epoch ?? null, previous?.expired_step ?? null);
      return { ...lease, epoch };
    });
  }

  release(generation: number, epoch: number) {
    if (!Number.isSafeInteger(epoch) || !this.owner()) return;
    this.db.exec('UPDATE capture_owner SET active=0 WHERE id=1 AND instance=? AND worker=? AND generation=? AND epoch=?',
      this.instance, this.worker, generation, epoch);
  }

  private require(lease: PlaytestCaptureWriteLease, operation: Operation) {
    const owner = this.owner();
    if (!owner?.active || owner.worker !== this.worker || owner.epoch !== lease.epoch
      || owner.identity !== identity(lease) || owner.path !== operation.path) throw changed();
    if (operation.initial) {
      if (owner.ready || lease.destination !== undefined || lease.parent !== operation.path || lease.cut + 1 !== operation.first)
        throw changed();
    } else if (!owner.ready || lease.destination !== operation.path
      || owner.through !== (operation.finish ? operation.through : operation.first - 1)) throw changed();
    return owner;
  }

  /** Querying a receipt never sets the writer, destination or high-water mark. */
  async prepare(lease: PlaytestCaptureWriteLease, operation: Operation, receiptOnly: boolean):
    Promise<{ saved: Commit; fence?: never } | { saved?: never; fence: PlaytestWriteFence }> {
    validateCaptureLease(lease);
    const epoch = lease.epoch;
    if (!epoch || !Number.isSafeInteger(epoch)) throw changed();
    // Structured clone preserves optional undefined fields. Normalize those before
    // sorting keys so a receipt also matches the equivalent JSON after a restart.
    const input = JSON.parse(JSON.stringify(operation.input));
    const digest = await playtestDigest(new TextEncoder().encode(canonicalIdentityJson([
      this.instance, epoch, identity(lease), operation.path, operation.first, operation.through, input,
    ])));
    if (!operation.initial && lease.destination !== operation.path || operation.initial && lease.destination !== undefined)
      throw changed();
    const current = this.owner();
    if (!receiptOnly && (!current || current.epoch !== epoch || current.worker !== this.worker
      || current.identity !== identity(lease) || !current.active && !operation.finish)) throw changed();
    const saved = current && this.db.one(
      'SELECT digest,result FROM capture_receipts WHERE instance=? AND epoch=? AND operation=?',
      this.instance, epoch, operation.key);
    if (saved) {
      if (!receiptOnly && current!.through !== operation.through) throw changed();
      if (saved.digest !== digest) throw new PlaytestWriteConflictError('Capture operation content changed');
      const result = JSON.parse(String(saved.result)) as Commit;
      if (result.through !== operation.through || (result.path !== operation.path && result.path !== lease.requestedPath))
        throw new PlaytestWriteConflictError('Invalid stored capture receipt');
      return { saved: result };
    }
    if (receiptOnly) {
      // A durable pruning floor distinguishes an expired record from one that has
      // never existed, without replaying the operation or changing ownership.
      const floor = current;
      const expired = floor && typeof floor.expired_epoch === 'number' && typeof floor.expired_step === 'number'
        && (floor.expired_epoch > epoch || floor.expired_epoch === epoch && floor.expired_step >= operation.through);
      const pending = current?.epoch === epoch && current.identity === identity(lease) && current.active
        && (operation.initial ? !current.ready : current.path === operation.path
          && current.through === (operation.finish ? operation.through : operation.first - 1));
      throw new PlaytestWriteUnconfirmedError(expired ? 'Capture receipt expired' : pending
        ? 'Capture operation has not committed' : 'Unknown capture receipt');
    }
    const fence: PlaytestWriteFence = {
      before: () => {
        const owner = this.require(lease, operation);
        const head = this.head(owner.path);
        if (operation.initial) {
          const source = this.archive.frameTarget(owner.path, lease.cut);
          if ((source.frameId ?? null) !== owner.source_frame
            || frameDigest(source.frame) !== owner.source_digest)
            throw new PlaytestHeadChangedError('The capture source frame changed');
        }
        if (owner.through !== head.through || owner.frame !== head.frame || owner.digest !== head.digest
          || owner.revision !== head.revision)
          throw new PlaytestHeadChangedError('The capture HEAD changed');
      },
      after: result => {
        this.require(lease, operation);
        const path = result.path ?? (operation.initial ? lease.requestedPath : operation.path);
        const head = this.head(path);
        if (result.through !== operation.through || head.through !== result.through)
          throw new PlaytestHeadChangedError('The capture did not commit the expected range');
        this.db.exec('UPDATE capture_owner SET path=?,through=?,frame=?,digest=?,revision=?,ready=1,active=? WHERE id=1',
          path, head.through, head.frame, head.digest, head.revision, operation.finish ? 0 : 1);
        this.db.exec('INSERT INTO capture_receipts VALUES (?,?,?,?,?)', this.instance, epoch, operation.key, digest,
          JSON.stringify({ ...result, path, frameId: head.frame }));
        // Bound the retry history. Missing historical receipts can never authorize another write.
        const expired = this.db.one('SELECT rowid,epoch,result FROM capture_receipts ORDER BY rowid DESC LIMIT 1 OFFSET 256');
        if (expired) {
          this.db.exec('UPDATE capture_owner SET expired_epoch=?,expired_step=? WHERE id=1',
            Number(expired.epoch), JSON.parse(String(expired.result)).through);
          this.db.exec('DELETE FROM capture_receipts WHERE rowid <= ?', Number(expired.rowid));
        }
      },
    };
    return { fence };
  }
}
