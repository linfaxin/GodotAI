import { createArtifactSetIdentity, type ArtifactSetManifest } from '../artifact-set.js';
import { MAX_PROJECT_DOCUMENT_BYTES } from '../browser/protocol.js';
import { canonicalIdentityJson } from '../identities.js';
import {
  decodePlaytestStore, encodePlaytestStore, MAX_PLAYTEST_STORE_DELTA_CHAIN, PLAYTEST_STORE_FULL_INTERVAL,
} from './archive-store-codec.js';
import {
  MAX_FRAME_BYTES, MAX_PLAYTEST_STEPS, playtestBytes, playtestJSON, validPlaytestCheckpointFields, validPlaytestContract, validPlaytestFrame, validPlaytestState,
  type PlaytestContract, type PlaytestFrame, type PlaytestObject, type PlaytestState,
} from './game.js';

export const PLAYTEST_EXTENSION = '.godotrecord';
export const PLAYTEST_APPLICATION_ID = 0x47415231;
export const PLAYTEST_SCHEMA_VERSION = 2;
export type PlaytestArchiveVersion = 1 | 2;
export interface PlaytestArchiveOptions {
  schemaVersion?: PlaytestArchiveVersion;
  allowVersion2Writes?: boolean;
}
export interface PlaytestFirstFrameReceipt {
  through: number;
  committedThrough: number;
}
export const MAX_PLAYTEST_FILE_BYTES = 320 * 1024 * 1024;
export const PLAYTEST_ASSET_BYTES = 110 * 1024 * 1024;
export const MAX_PLAYTEST_EXCERPT_POSITIONS = 600;
export const MAX_PLAYTEST_EXCERPT_BYTES = 8 * 1024 * 1024;

export interface PlaytestFeedback {
  ownerPath: string;
  id: number;
  step: number;
  text: string;
}

export interface PlaytestExcerptSelection {
  path: string;
  feedback: Pick<PlaytestFeedback, 'ownerPath' | 'id'>;
  before: number;
  after: number;
}

export interface PlaytestExcerpt {
  version: 1;
  build: Pick<PlaytestHeader, 'buildKey' | 'artifactId' | 'releaseId'>;
  originalRunId: string;
  timeline: { path: string; committedThrough: number; state: string };
  range: { first: number; last: number; anchor: number; tickRate: number };
  feedback: PlaytestFeedback;
  baseline?: PlaytestState;
  frames: (Omit<PlaytestFrame, 'effects' | 'nativeSource' | 'checkpoint'> & { ownerPath: string })[];
}

export function playtestExcerptJSON(value: unknown): string {
  // The only HTML syntax significant inside an inert script element starts with "<".
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

export type PlaytestSQLValue = string | number | null | Uint8Array;
export interface PlaytestDatabase {
  exec(sql: string, ...bindings: PlaytestSQLValue[]): void;
  one(sql: string, ...bindings: PlaytestSQLValue[]): Record<string, unknown> | undefined;
  all(sql: string, ...bindings: PlaytestSQLValue[]): Record<string, unknown>[];
}

export interface PlaytestRunIdentity {
  runId: string;
  workerId: string;
  runConfigurationHash: string;
}

export interface PlaytestHeader {
  buildKey: string;
  artifactId: string;
  releaseId: string;
  descriptorHash: string;
  candidateId: string;
  sourceRevision: number;
  recordingRun: PlaytestRunIdentity;
  compiled: Record<string, unknown>;
  artifactSet?: Record<string, unknown>;
  packs: string[];
  contract: PlaytestContract;
  initial: PlaytestState;
}
export interface PlaytestPath {
  id: string;
  parent: string | null;
  cut: number;
  state: string;
  through: number;
}
export interface PlaytestAsset {
  path: string;
  sha256: string;
  bytes: Uint8Array;
}

const digestPattern = /^[0-9a-f]{64}$/;
const pathPattern = /^[A-Za-z0-9_-]{1,80}$/;
const metadataBytes = 16 * 1024 * 1024;
const maxObservationBytes = 64 * 1024;

export class PlaytestArchiveError extends Error {
  constructor(readonly code: 'invalid_archive' | 'invalid_identity' | 'missing_asset' | 'corrupt_asset', message: string) {
    super(message);
  }
}

type AssetReceipt = { path: string; sha256: string; bytes: number };
export interface PlaytestReleaseDocument {
  id: string;
  engine: { javascript: AssetReceipt; wasm: AssetReceipt; host?: AssetReceipt; worklets?: AssetReceipt[]; workerAssets?: AssetReceipt[] };
}
export interface PlaytestSiteDocument {
  engineReleaseId: string;
  publicAssets?: boolean;
  runtime?: { entry?: string; audioWorklet?: string; assets?: Record<string, Omit<AssetReceipt, 'path'>> };
  payloads: Record<string, Omit<AssetReceipt, 'path'>>;
}

export function samePlaytestRuntime(archivedRelease: PlaytestReleaseDocument, archivedSite: PlaytestSiteDocument,
  installedRelease: PlaytestReleaseDocument, installedSite: PlaytestSiteDocument): boolean {
  const archived = archivedSite.runtime, installed = installedSite.runtime;
  if (!archived?.entry || !archived.audioWorklet || archived.entry !== installed?.entry
    || archived.audioWorklet !== installed.audioWorklet) return false;
  const receipts = (release: PlaytestReleaseDocument, site: PlaytestSiteDocument) =>
    Object.fromEntries(playtestRuntimeAssets(release, site).map(({ path, sha256, bytes }) => [path, { sha256, bytes }]));
  return canonicalIdentityJson(receipts(archivedRelease, archivedSite)) === canonicalIdentityJson(receipts(installedRelease, installedSite));
}

export function playtestRuntimeAssets(release: PlaytestReleaseDocument, site: PlaytestSiteDocument) {
  if (!release.engine || !site.payloads) throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest release documents');
  const { javascript, wasm, host, worklets = [], workerAssets = [] } = release.engine;
  const receipts = [javascript, wasm, ...(host ? [host] : []), ...worklets, ...workerAssets];
  const paths = new Set(['preview.html', 'demo-release.json', ...Object.keys(site.runtime?.assets ?? {})]);
  for (const receipt of receipts) {
    if (!receipt || !playtestAssetName(receipt.path) || !digestPattern.test(receipt.sha256))
      throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest release asset receipt');
    paths.add(receipt.path);
  }
  return [...paths].map(path => {
    const entry = site.payloads[path];
    const native = receipts.find(receipt => receipt.path === path);
    const runtime = site.runtime?.assets?.[path];
    if (!playtestAssetName(path) || !entry || !digestPattern.test(entry.sha256) || !Number.isSafeInteger(entry.bytes)
      || entry.bytes < 1 || native && (native.sha256 !== entry.sha256 || native.bytes !== entry.bytes)
      || runtime && (runtime.sha256 !== entry.sha256 || runtime.bytes !== entry.bytes))
      throw new PlaytestArchiveError('invalid_identity', 'Invalid playtest manifest receipt ' + path);
    return { path, ...entry };
  });
}

export function playtestAssetName(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 512
    && path.split('/').every(part => /^[A-Za-z0-9_.-]+$/.test(part) && part !== '.' && part !== '..');
}

export async function playtestDigest(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)),
    value => value.toString(16).padStart(2, '0')).join('');
}

export function verifyPlaytestHeader(data: unknown): asserts data is PlaytestHeader {
  const value = data as PlaytestHeader;
  if (!value || typeof value !== 'object' || !['buildKey', 'artifactId', 'releaseId', 'descriptorHash', 'candidateId'].every(
    key => typeof (value as unknown as Record<string, unknown>)[key] === 'string'
      && digestPattern.test((value as unknown as Record<string, string>)[key]))
    || !Number.isSafeInteger(value.sourceRevision) || value.sourceRevision < 0
    || !value.compiled || typeof value.compiled !== 'object' || Array.isArray(value.compiled)
    || !Array.isArray(value.packs) || !value.packs.length || value.packs.length > 512
    || value.packs.some(hash => typeof hash !== 'string' || !digestPattern.test(hash))
    || new Set(value.packs).size !== value.packs.length || !validPlaytestContract(value.contract)
    || !value.recordingRun || typeof value.recordingRun.runId !== 'string' || !pathPattern.test(value.recordingRun.runId)
    || typeof value.recordingRun.workerId !== 'string' || !pathPattern.test(value.recordingRun.workerId)
    || !digestPattern.test(value.recordingRun.runConfigurationHash)
    || !validPlaytestState(value.initial) || playtestBytes(playtestJSON(value.initial)) > MAX_FRAME_BYTES)
    throw Error('Invalid playtest header');
}

function transaction<T>(db: PlaytestDatabase, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* SQLite may already have rolled back an I/O failure. */ }
    throw error;
  }
}

function readSnapshot<T>(db: PlaytestDatabase, operation: () => T): T {
  db.exec('SAVEPOINT playtest_readback');
  try {
    return operation();
  } finally {
    db.exec('RELEASE playtest_readback');
  }
}

export class PlaytestArchive {
  private constructor(private readonly db: PlaytestDatabase, readonly header: PlaytestHeader,
    readonly schemaVersion: PlaytestArchiveVersion, private readonly allowVersion2Writes: boolean) {}

  get version2Writable() { return this.allowVersion2Writes; }

  static create(db: PlaytestDatabase, header: PlaytestHeader, options: PlaytestArchiveOptions = {}) {
    verifyPlaytestHeader(header);
    const version = options.schemaVersion ?? 1;
    const allowVersion2Writes = options.allowVersion2Writes === true;
    if (version !== 1 && version !== 2) throw Error('Unsupported playtest archive version');
    if (version === 2 && !allowVersion2Writes) throw Error('Playtest archive v2 writes are disabled');
    const json = JSON.stringify(header);
    if (playtestBytes(json) > metadataBytes) throw Error('Playtest metadata exceeds budget');
    transaction(db, () => {
      db.exec(`
        PRAGMA application_id=${PLAYTEST_APPLICATION_ID};
        PRAGMA user_version=${version};
        CREATE TABLE header (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL);
        CREATE TABLE initial_project (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL);
        CREATE TABLE assets (path TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes BLOB NOT NULL);
        CREATE TABLE paths (id TEXT PRIMARY KEY, parent TEXT REFERENCES paths(id), cut INTEGER NOT NULL,
          state TEXT NOT NULL, through INTEGER NOT NULL, CHECK(cut>=0 AND through>=cut));
        CREATE TABLE frames (path TEXT NOT NULL REFERENCES paths(id), step INTEGER NOT NULL, json TEXT NOT NULL,
          ${version === 2 ? "store_kind TEXT NOT NULL CHECK(store_kind IN ('full','delta')), store_json TEXT NOT NULL," : ''}
          PRIMARY KEY(path, step));
        CREATE TABLE observations (id INTEGER PRIMARY KEY, path TEXT NOT NULL REFERENCES paths(id), step INTEGER NOT NULL,
          kind TEXT NOT NULL, json TEXT NOT NULL);
      `);
      if (version === 2) db.exec("CREATE INDEX frames_full_store ON frames(path,step) WHERE store_kind='full'");
      db.exec('INSERT INTO header VALUES (1,?)', json);
      db.exec("INSERT INTO paths VALUES ('original',NULL,0,'recording',0)");
    });
    return new PlaytestArchive(db, header, version, allowVersion2Writes);
  }

  static open(db: PlaytestDatabase, options: Pick<PlaytestArchiveOptions, 'allowVersion2Writes'> = {}) {
    const version = db.one('PRAGMA user_version')?.user_version;
    if (db.one('PRAGMA application_id')?.application_id !== PLAYTEST_APPLICATION_ID
      || version !== 1 && version !== 2
      || db.one('PRAGMA quick_check')?.quick_check !== 'ok') throw new PlaytestArchiveError('invalid_archive', 'Invalid or unsupported playtest archive');
    for (const [name, columns] of Object.entries({
      header: 'id json', initial_project: 'id json', assets: 'path sha256 bytes',
      paths: 'id parent cut state through', frames: version === 1 ? 'path step json' : 'path step json store_kind store_json',
      observations: 'id path step kind json',
    })) {
      const actual = db.all(`PRAGMA table_info(${name})`).map(column => column.name).join(' ');
      if (actual !== columns || db.one('SELECT type FROM sqlite_schema WHERE name=?', name)?.type !== 'table')
        throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest archive table ' + name);
    }
    const source = db.one('SELECT json FROM header WHERE id=1 AND length(CAST(json AS BLOB))<=?', metadataBytes)?.json;
    if (typeof source !== 'string') throw Error('Missing playtest header');
    let header: PlaytestHeader;
    try {
      const value: unknown = JSON.parse(source);
      verifyPlaytestHeader(value);
      header = value;
    } catch { throw new PlaytestArchiveError('invalid_identity', 'Invalid playtest archive header'); }
    const archive = new PlaytestArchive(db, header, version, options.allowVersion2Writes === true);
    const badFrame = `SELECT 1 FROM frames f LEFT JOIN paths p ON f.path=p.id WHERE p.id IS NULL OR typeof(f.step)<>'integer'
      OR typeof(f.json)<>'text' OR NOT json_valid(f.json) OR ${version === 1 ? 'length(CAST(f.json AS BLOB))>?' : `
        typeof(f.store_kind)<>'text' OR f.store_kind NOT IN ('full','delta') OR typeof(f.store_json)<>'text'
        OR NOT json_valid(f.store_json) OR length(CAST(f.json AS BLOB))+length(CAST(f.store_json AS BLOB))>?
        OR (f.step=p.cut+1 AND f.store_kind<>'full')`} LIMIT 1`;
    if (db.one('SELECT 1 FROM pragma_foreign_key_check LIMIT 1') ||
        db.one(badFrame, MAX_FRAME_BYTES) ||
        db.one("SELECT 1 FROM observations o LEFT JOIN paths p ON o.path=p.id WHERE p.id IS NULL OR typeof(o.step)<>'integer' OR o.step<0 OR o.step>p.through OR length(o.kind)>80 OR typeof(o.json)<>'text' OR length(CAST(o.json AS BLOB))>? OR NOT json_valid(o.json) LIMIT 1", maxObservationBytes))
      throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest event ownership, encoding or budget');
    const paths = archive.paths();
    if (!paths.some(path => path.id === 'original')) throw Error('Missing original timeline');
    for (const entry of paths) {
      archive.chain(entry.id);
      const aggregate = db.one('SELECT count(*) AS n, count(DISTINCT step) AS distinctSteps, min(step) AS lo, max(step) AS hi FROM frames WHERE path=?', entry.id);
      if (aggregate?.n !== entry.through - entry.cut || aggregate.n !== aggregate.distinctSteps
        || (aggregate.n && (aggregate.lo !== entry.cut + 1 || aggregate.hi !== entry.through)))
        throw Error('Frame gap in ' + entry.id);
    }
    return archive;
  }

  /** Verify the complete runtime included for a portable read or a browser import. */
  async validatePortable({ check = () => {}, assetsAlreadyVerified = false, onAsset, yieldPage = () => {} }: {
    check?: () => void;
    assetsAlreadyVerified?: boolean;
    onAsset?: (asset: PlaytestAsset) => Promise<void>;
    yieldPage?: () => void | Promise<void>;
  } = {}) {
    const { compiled, artifactSet, artifactId, buildKey, releaseId, descriptorHash, candidateId, packs } = this.header;
    if (compiled.buildKey !== buildKey || compiled.artifactId !== artifactId || compiled.engineReleaseId !== releaseId
      || (artifactSet ? artifactSet.artifactSetId !== artifactId : compiled.packSha256 !== packs[0] || packs.length !== 1))
      throw new PlaytestArchiveError('invalid_identity', 'Playtest build identity differs');
    const project = this.project();
    if (!project) throw new PlaytestArchiveError('invalid_archive', 'Playtest project snapshot is missing');
    try { const parsed: unknown = JSON.parse(project); if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error(); }
    catch { throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest project snapshot'); }

    const assets = this.assetEntries();
    if (assets.length > 2048 || assets.some(asset => !playtestAssetName(asset.path) || !digestPattern.test(asset.sha256)
      || !Number.isSafeInteger(asset.byteLength) || asset.byteLength < 1 || asset.byteLength > PLAYTEST_ASSET_BYTES))
      throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest asset table');
    const entries = new Map(assets.map(entry => [entry.path, entry]));
    const requireAsset = (path: string, digest: string, bytes?: number) => {
      const entry = entries.get(path);
      if (!entry) throw new PlaytestArchiveError('missing_asset', 'Missing required playtest asset ' + path);
      if (entry.sha256 !== digest || bytes !== undefined && entry.byteLength !== bytes)
        throw new PlaytestArchiveError('corrupt_asset', 'Playtest asset receipt differs for ' + path);
    };
    const readAsset = (path: string) => assetsAlreadyVerified ? this.readAsset(path) : this.asset(path);
    check();
    requireAsset('engine-release.json', descriptorHash);
    requireAsset('manifest.json', candidateId);
    const releaseAsset = await readAsset('engine-release.json');
    check();
    const manifestAsset = await readAsset('manifest.json');
    let release: PlaytestReleaseDocument, site: PlaytestSiteDocument;
    try {
      release = JSON.parse(new TextDecoder().decode(releaseAsset.bytes));
      site = JSON.parse(new TextDecoder().decode(manifestAsset.bytes));
    } catch { throw new PlaytestArchiveError('invalid_archive', 'Invalid playtest release documents'); }
    if (release?.id !== releaseId || site?.engineReleaseId !== releaseId)
      throw new PlaytestArchiveError('invalid_identity', 'Playtest release identity differs');
    for (const entry of playtestRuntimeAssets(release, site)) requireAsset(entry.path, entry.sha256, entry.bytes);
    if (artifactSet) {
      const { artifactSetId, ...identity } = artifactSet as unknown as ArtifactSetManifest;
      if (!identity.bootstrap || !Array.isArray(identity.resources) || await createArtifactSetIdentity(identity) !== artifactSetId)
        throw new PlaytestArchiveError('invalid_identity', 'Playtest artifact set identity differs');
      const packReceipts = [identity.bootstrap, ...identity.resources];
      if (packReceipts.length !== packs.length || new Set(packReceipts.map(pack => pack?.sha256)).size !== packs.length
        || packReceipts.some(pack => !pack || !packs.includes(pack.sha256) || !Number.isSafeInteger(pack.bytes) || pack.bytes < 1))
        throw new PlaytestArchiveError('invalid_identity', 'Playtest artifact set pack closure differs');
      for (const pack of packReceipts) requireAsset('packs/' + pack.sha256 + '.pck', pack.sha256, pack.bytes);
    } else requireAsset('packs/' + packs[0] + '.pck', packs[0]);

    if (!assetsAlreadyVerified || onAsset) {
      await onAsset?.(releaseAsset);
      await onAsset?.(manifestAsset);
      for (const { path } of assets) {
        if (path === releaseAsset.path || path === manifestAsset.path) continue;
        check();
        const asset = await readAsset(path);
        await onAsset?.(asset);
      }
    }
    if (this.schemaVersion === 2) {
      for (const entry of this.paths()) {
        for (let first = entry.cut + 1; first <= entry.through; first += 128) {
          check();
          this.readOwnFrames(entry.id, first, Math.min(first + 127, entry.through));
          await yieldPage();
        }
      }
    }
    check();
  }

  setProject(document: string) {
    if (playtestBytes(document) > MAX_PROJECT_DOCUMENT_BYTES) throw Error('Playtest project snapshot exceeds budget');
    this.db.exec('INSERT INTO initial_project VALUES (1,?)', document);
  }

  project(): string | null {
    const value = this.db.one('SELECT json FROM initial_project WHERE id=1 AND length(CAST(json AS BLOB))<=?', MAX_PROJECT_DOCUMENT_BYTES)?.json;
    return typeof value === 'string' ? value : null;
  }

  paths(): PlaytestPath[] {
    const found = this.db.all('SELECT id,parent,cut,state,through FROM paths ORDER BY id LIMIT 129');
    if (found.length > 128) throw Error('Too many playtest paths');
    return found.map(row => {
      const value = row as unknown as PlaytestPath;
      if (typeof value.id !== 'string' || !pathPattern.test(value.id) || value.parent !== null && !pathPattern.test(value.parent)
        || !Number.isSafeInteger(value.cut) || !Number.isSafeInteger(value.through) || value.cut < 0
        || value.through < value.cut || value.through > MAX_PLAYTEST_STEPS
        || !/^[a-z-]{1,40}$/.test(value.state)) throw Error('Invalid playtest path');
      return value;
    });
  }

  private chain(id: string) {
    const paths = new Map(this.paths().map(path => [path.id, path]));
    const chain: PlaytestPath[] = [];
    const seen = new Set<string>();
    let current = paths.get(id);
    if (!current) throw Error('Unknown playtest path');
    while (current) {
      if (seen.has(current.id)) throw Error('Cyclic playtest path');
      seen.add(current.id);
      chain.push(current);
      if (current.parent === null) {
        if (current.id !== 'original' || current.cut !== 0) throw Error('Invalid original timeline');
        break;
      }
      const parent = paths.get(current.parent);
      if (!parent || current.cut < 1 || current.cut > parent.through) throw Error('Missing playtest parent prefix');
      current = parent;
    }
    return chain.reverse();
  }

  fork(id: string, parent: string, cut: number) {
    this.assertFrameWrites();
    if (!pathPattern.test(id) || id === 'original' || !Number.isSafeInteger(cut) || cut < 1)
      throw Error('Invalid playtest branch');
    transaction(this.db, () => {
      const ancestor = this.chain(parent).at(-1)!;
      if (cut > ancestor.through || this.paths().length >= 128) throw Error('Branch is outside its parent or exceeds capacity');
      this.db.exec("INSERT INTO paths VALUES (?,?,?,'recording',?)", id, parent, cut, cut);
    });
  }

  private firstBranchFrame(id: string, parent: string, cut: number, frame: PlaytestFrame) {
    if (typeof id !== 'string' || !pathPattern.test(id) || id === 'original'
      || typeof parent !== 'string' || !pathPattern.test(parent) || id === parent
      || !Number.isSafeInteger(cut) || cut < 1 || cut >= MAX_PLAYTEST_STEPS) throw Error('Invalid playtest branch');
    return this.validatedFrameJSON(frame, cut + 1);
  }

  private matchFirstBranchFrame(id: string, parent: string, cut: number, json: string): PlaytestFirstFrameReceipt | null {
    const entry = this.db.one('SELECT parent,cut,through FROM paths WHERE id=?', id);
    if (!entry) return null;
    if (entry.parent !== parent || entry.cut !== cut || typeof entry.through !== 'number' || entry.through <= cut
      || playtestJSON(this.readOwnFrames(id, cut + 1, cut + 1)[0]) !== json)
      throw Error('Playtest branch first frame conflicts with committed data');
    return { through: cut + 1, committedThrough: entry.through };
  }

  confirmBranchFirst(id: string, parent: string, cut: number, frame: PlaytestFrame): PlaytestFirstFrameReceipt | null {
    const json = this.firstBranchFrame(id, parent, cut, frame);
    return readSnapshot(this.db, () => this.matchFirstBranchFrame(id, parent, cut, json));
  }

  forkAndAppendFirst(id: string, parent: string, cut: number, frame: PlaytestFrame): PlaytestFirstFrameReceipt {
    this.assertFrameWrites();
    const json = this.firstBranchFrame(id, parent, cut, frame);
    return transaction(this.db, () => {
      const committed = this.matchFirstBranchFrame(id, parent, cut, json);
      if (committed) return committed;
      if (this.paths().length >= 128) throw Error('Branch exceeds capacity');
      this.frames(parent, cut, cut);
      this.db.exec("INSERT INTO paths VALUES (?,?,?,'recording',?)", id, parent, cut, cut + 1);
      this.insertFrame(id, cut + 1, json);
      return { through: cut + 1, committedThrough: cut + 1 };
    });
  }

  frames(path: string, first: number, last: number): PlaytestFrame[] {
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first || last - first >= 128)
      throw Error('Invalid playtest frame range');
    const chain = this.chain(path);
    if (last > chain.at(-1)!.through) throw Error('Playtest range exceeds the committed prefix');
    return this.ownedFrames(chain, first, last).map(({ frame }) => frame);
  }

  private prefixEnd(chain: PlaytestPath[], index: number) {
    return Math.min(chain[index].through, ...chain.slice(index + 1).map(path => path.cut));
  }

  private ownedFrames(chain: PlaytestPath[], first: number, last: number) {
    const result: { frame: PlaytestFrame; ownerPath: string }[] = [];
    for (const [index, current] of chain.entries()) {
      const from = Math.max(first, current.cut + 1);
      const to = Math.min(last, this.prefixEnd(chain, index));
      if (from > to) continue;
      for (const frame of this.readOwnFrames(current.id, from, to)) {
        if (frame.step !== first + result.length) throw Error('Invalid playtest frame');
        result.push({ frame, ownerPath: current.id });
      }
    }
    if (result.length !== last - first + 1) throw Error('Playtest range has a gap');
    return result;
  }

  private invalidFrame(path: string, step: number) {
    return new PlaytestArchiveError('invalid_archive', `Invalid playtest frame at ${path}:${step}`);
  }

  private storeAnchor(path: string, step: number): number {
    const anchor = this.db.one("SELECT max(step) AS step FROM frames WHERE path=? AND step<=? AND store_kind='full'", path, step)?.step;
    if (typeof anchor !== 'number' || !Number.isSafeInteger(anchor) || step - anchor > MAX_PLAYTEST_STORE_DELTA_CHAIN)
      throw this.invalidFrame(path, step);
    return anchor;
  }

  private readOwnFrames(path: string, first: number, last: number): PlaytestFrame[] {
    if (this.schemaVersion === 1) {
      const rows = this.db.all('SELECT step,json FROM frames WHERE path=? AND step BETWEEN ? AND ? AND length(CAST(json AS BLOB))<=? ORDER BY step',
        path, first, last, MAX_FRAME_BYTES);
      if (rows.length !== last - first + 1) throw this.invalidFrame(path, first);
      return rows.map((row, index) => {
        const frame: unknown = JSON.parse(String(row.json));
        if (!validPlaytestFrame(frame, this.header.contract, first + index) || frame.step !== row.step)
          throw this.invalidFrame(path, first + index);
        return frame;
      });
    }

    const anchor = this.storeAnchor(path, first);
    const rows = this.db.all(`SELECT step,json,store_kind,store_json FROM frames WHERE path=? AND step BETWEEN ? AND ?
      AND length(CAST(json AS BLOB))+length(CAST(store_json AS BLOB))<=? ORDER BY step`, path, anchor, last, MAX_FRAME_BYTES);
    const result: PlaytestFrame[] = [];
    let previous: PlaytestObject | undefined;
    let lastFull = anchor;
    for (const [index, row] of rows.entries()) {
      const step = anchor + index;
      try {
        if (row.step !== step || typeof row.json !== 'string' || typeof row.store_json !== 'string') throw Error();
        if (row.store_kind === 'full') lastFull = step;
        else if (step - lastFull > MAX_PLAYTEST_STORE_DELTA_CHAIN) throw Error();
        const receipt: unknown = JSON.parse(row.json);
        if (typeof receipt !== 'object' || !receipt || Array.isArray(receipt) || Object.hasOwn(receipt, 'store')) throw Error();
        const store = decodePlaytestStore(row.store_kind, row.store_json, previous);
        const frame = { ...receipt, store };
        this.validatedFrameJSON(frame, step);
        previous = store;
        if (step >= first) result.push(frame as PlaytestFrame);
      } catch {
        throw this.invalidFrame(path, step);
      }
    }
    if (result.length !== last - first + 1) throw this.invalidFrame(path, anchor + rows.length);
    return result;
  }

  private readFeedback(row: Record<string, unknown>): PlaytestFeedback {
    if (typeof row.path !== 'string' || typeof row.id !== 'number' || !Number.isSafeInteger(row.id)
      || row.id < 1 || typeof row.step !== 'number' || !Number.isSafeInteger(row.step)
      || row.step < 0 || typeof row.json !== 'string') throw Error('归档中的反馈身份无效');
    const data = JSON.parse(row.json);
    if (typeof data?.text !== 'string' || !data.text.trim()) throw Error('归档中的反馈文本无效');
    return { ownerPath: row.path, id: row.id, step: row.step, text: data.text };
  }

  feedbackAt(path: string, step: number, beforeId: number | null) {
    const chain = this.chain(path);
    if (!Number.isSafeInteger(step) || step < 0 || step > chain.at(-1)!.through
      || beforeId !== null && (!Number.isSafeInteger(beforeId) || beforeId < 1)) throw Error('反馈查询超出已提交范围');
    const paths = chain.filter((_, index) => step <= this.prefixEnd(chain, index)).map(item => item.id);
    const placeholders = paths.map(() => '?').join(',');
    const rows = this.db.all(
      `SELECT id,path,step,json FROM observations WHERE kind='feedback' AND step=? AND (? IS NULL OR id<?)
        AND length(CAST(json AS BLOB))<=? AND path IN (${placeholders}) ORDER BY id DESC LIMIT 65`,
      step, beforeId, beforeId, maxObservationBytes, ...paths);
    const items = rows.slice(0, 64).map(row => this.readFeedback(row));
    return { items, next: rows.length > items.length ? items.at(-1)!.id : null };
  }

  async excerpt(selection: PlaytestExcerptSelection, yieldPage: () => Promise<void> = async () => {}) {
    const { path, feedback, before, after } = selection;
    if (!feedback || !Number.isSafeInteger(feedback.id) || feedback.id < 1
      || ![before, after].every(size => Number.isSafeInteger(size) && size >= 0 && size < MAX_PLAYTEST_EXCERPT_POSITIONS))
      throw Error('回放的反馈或区间无效');
    const chain = this.chain(path);
    const selected = chain.at(-1)!;
    const owner = chain.findIndex(item => item.id === feedback.ownerPath);
    if (owner < 0 || selected.through < 1) throw Error('此时间线没有可导出的反馈或试玩步');
    const rows = this.db.all(
      "SELECT id,path,step,json FROM observations WHERE kind='feedback' AND path=? AND id=? AND length(CAST(json AS BLOB))<=? LIMIT 2",
      feedback.ownerPath, feedback.id, maxObservationBytes);
    if (rows.length !== 1) throw Error('所选反馈已失效或身份不唯一');
    const note = this.readFeedback(rows[0]);
    if (note.step > this.prefixEnd(chain, owner)) throw Error('所选反馈位于分叉点之后');
    const first = note.step - Math.min(before, note.step);
    const last = note.step + Math.min(after, selected.through - note.step);
    if (last - first + 1 > MAX_PLAYTEST_EXCERPT_POSITIONS) throw Error('回放最多包含 600 个位置，请缩短区间');
    const { buildKey, artifactId, releaseId, recordingRun, contract, initial } = this.header;
    const excerpt: PlaytestExcerpt = {
      version: 1,
      build: { buildKey, artifactId, releaseId },
      originalRunId: recordingRun.runId,
      timeline: { path, committedThrough: selected.through, state: selected.state },
      range: { first, last, anchor: note.step, tickRate: contract.tickRate },
      feedback: note,
      ...(first === 0 ? { baseline: { store: initial.store, native: initial.native, assertions: initial.assertions } } : {}),
      frames: [],
    };
    let bytes = playtestBytes(playtestExcerptJSON(excerpt));
    for (let step = Math.max(1, first); step <= last; step += 32) {
      const page = this.ownedFrames(chain, step, Math.min(last, step + 31));
      for (const { frame, ownerPath } of page) {
        const { step, input, held, store, native, assertions, clock } = frame;
        const item = { step, input, held, store, native, assertions, clock, ownerPath };
        bytes += playtestBytes(playtestExcerptJSON(item)) + (excerpt.frames.length ? 1 : 0);
        if (bytes > MAX_PLAYTEST_EXCERPT_BYTES) throw Error('回放超过 8 MiB，请缩短区间');
        excerpt.frames.push(item);
      }
      await yieldPage();
    }
    return excerpt;
  }

  private assertFrameWrites() {
    if (this.schemaVersion === 2 && !this.allowVersion2Writes) throw Error('Playtest archive v2 writes are disabled');
  }

  private validatedFrameJSON(frame: unknown, step: number) {
    if (!validPlaytestFrame(frame, this.header.contract, step)) throw Error('Invalid playtest batch frame');
    if (this.header.contract.checkpointVersion === 1 && !validPlaytestCheckpointFields(frame, this.header.contract))
      throw Error('Invalid playtest batch checkpoint');
    const json = playtestJSON(frame);
    if (playtestBytes(json) > MAX_FRAME_BYTES) throw Error('Playtest frame exceeds budget');
    return json;
  }

  private insertFrame(path: string, step: number, json: string, base?: { store: PlaytestObject; anchor: number }) {
    if (this.schemaVersion === 1) {
      this.db.exec('INSERT INTO frames VALUES (?,?,?)', path, step, json);
      return undefined;
    }
    const { store, ...receipt } = JSON.parse(json) as PlaytestFrame;
    const encoded = encodePlaytestStore(store, base && step - base.anchor < PLAYTEST_STORE_FULL_INTERVAL ? base.store : undefined);
    this.db.exec('INSERT INTO frames VALUES (?,?,?,?,?)', path, step, JSON.stringify(receipt), encoded.kind, encoded.json);
    return { store, anchor: encoded.kind === 'full' ? step : base!.anchor };
  }

  private batchRange(frames: readonly PlaytestFrame[]) {
    if (!Array.isArray(frames) || !frames.length || frames.length > 64) throw Error('Invalid playtest batch');
    const first = frames[0]?.step;
    const last = first + frames.length - 1;
    if (!Number.isSafeInteger(first) || first < 1 || last > MAX_PLAYTEST_STEPS) throw Error('Invalid playtest batch frame');
    return { first, last };
  }

  confirmAppend(path: string, frames: readonly PlaytestFrame[]): PlaytestFirstFrameReceipt | null {
    const { first, last } = this.batchRange(frames);
    const expected = frames.map((frame, index) => this.validatedFrameJSON(frame, first + index));
    return readSnapshot(this.db, () => {
      const timeline = this.chain(path).at(-1)!;
      if (first <= timeline.cut) throw Error('Invalid playtest batch frame');
      if (first > timeline.through) return null;
      if (last > timeline.through) throw Error('Playtest batch partially overlaps committed data');
      if (this.readOwnFrames(path, first, last).some((frame, index) => playtestJSON(frame) !== expected[index]))
        throw Error('Playtest batch conflicts with committed data');
      return { through: last, committedThrough: timeline.through };
    });
  }

  append(path: string, frames: readonly PlaytestFrame[]) {
    this.assertFrameWrites();
    const { first, last } = this.batchRange(frames);
    return transaction(this.db, () => {
      const timeline = this.chain(path).at(-1)!;
      if (timeline.state !== 'recording') throw Error('Playtest path is closed');
      if (first <= timeline.cut) throw Error('Invalid playtest batch frame');
      if (first > timeline.through + 1) throw Error('Playtest frame gap');
      const committed = first <= timeline.through ? this.readOwnFrames(path, first, Math.min(last, timeline.through)) : [];
      let through = timeline.through;
      let base = this.schemaVersion === 2 && last > through && through > timeline.cut
        ? { store: this.readOwnFrames(path, through, through)[0].store, anchor: this.storeAnchor(path, through) }
        : undefined;
      for (const [index, frame] of frames.entries()) {
        const step = first + index;
        const json = this.validatedFrameJSON(frame, step);
        if (step <= through) {
          if (playtestJSON(committed[index]) !== json) throw Error('Playtest frame conflicts with committed data');
        } else {
          base = this.insertFrame(path, step, json, base);
          through = step;
        }
      }
      this.db.exec('UPDATE paths SET through=? WHERE id=?', through, path);
      return { through };
    });
  }

  finish(path: string, state: string) {
    if (!/^[a-z-]{1,40}$/.test(state) || state === 'recording') throw Error('Invalid playtest terminal state');
    this.db.exec("UPDATE paths SET state=? WHERE id=? AND state='recording'", state, path);
  }

  async addAsset(asset: PlaytestAsset) {
    if (!playtestAssetName(asset.path) || !digestPattern.test(asset.sha256) || asset.bytes.byteLength > PLAYTEST_ASSET_BYTES
      || await playtestDigest(asset.bytes) !== asset.sha256) throw Error('Invalid playtest asset ' + asset.path);
    this.db.exec('INSERT INTO assets VALUES (?,?,?)', asset.path, asset.sha256, asset.bytes);
  }

  assetEntries() {
    return this.db.all('SELECT path,sha256,length(bytes) AS byteLength FROM assets ORDER BY path LIMIT 2049')
      .map(row => ({ path: String(row.path), sha256: String(row.sha256), byteLength: Number(row.byteLength) }));
  }

  private readAsset(path: string): PlaytestAsset {
    if (!playtestAssetName(path)) throw Error('Invalid playtest asset path');
    const row = this.db.one('SELECT sha256,bytes FROM assets WHERE path=? AND length(bytes)<=?', path, PLAYTEST_ASSET_BYTES);
    if (!row) throw new PlaytestArchiveError('missing_asset', 'Missing or oversized playtest asset ' + path);
    if (!(row.bytes instanceof Uint8Array) || typeof row.sha256 !== 'string' || !digestPattern.test(row.sha256))
      throw new PlaytestArchiveError('corrupt_asset', 'Invalid playtest asset ' + path);
    return { path, sha256: row.sha256, bytes: row.bytes };
  }

  async asset(path: string): Promise<PlaytestAsset> {
    const asset = this.readAsset(path);
    if (await playtestDigest(asset.bytes) !== asset.sha256)
      throw new PlaytestArchiveError('corrupt_asset', 'Invalid playtest asset ' + path);
    return asset;
  }

  async timelineDigest(path: string, through: number, check: () => void = () => {}) {
    const timeline = this.chain(path).at(-1)!;
    if (!Number.isSafeInteger(through) || through < 0 || through > timeline.through) throw Error('Invalid playtest digest range');
    const digest = (value: unknown) => playtestDigest(new TextEncoder().encode(playtestJSON(value)));
    const chunks: string[] = [];
    for (let first = 1; first <= through; first += 32) {
      check();
      chunks.push(await digest(this.frames(path, first, Math.min(through, first + 31))));
    }
    check();
    return digest({ header: this.header, path, through, chunks });
  }

  addObservation(path: string, step: number, kind: string, data: unknown) {
    const timeline = this.chain(path).at(-1)!;
    if (!Number.isSafeInteger(step) || step < 0 || step > timeline.through || !pathPattern.test(kind))
      throw Error('Observation is outside the playtest');
    const json = playtestJSON(data);
    if (playtestBytes(json) > maxObservationBytes) throw Error('Playtest observation exceeds budget');
    this.db.exec('INSERT INTO observations(path,step,kind,json) VALUES (?,?,?,?)', path, step, kind, json);
  }

  observations(path: string, after = 0, step: number | null = null) {
    return this.db.all('SELECT id,step,kind,json FROM observations WHERE path=? AND id>? AND (? IS NULL OR step=?) ORDER BY id LIMIT 64',
      path, after, step, step)
      .map(row => ({ id: Number(row.id), step: Number(row.step), kind: String(row.kind), data: JSON.parse(String(row.json)) as unknown }));
  }
}
